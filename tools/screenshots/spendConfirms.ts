import { join } from "node:path";
import { openProjectDb, type ProjectDb } from "@mfw/db/client";
import { decisions, runGroups, runs, sessions } from "@mfw/db/schema";
import { and, eq, ne } from "drizzle-orm";
import { ChromeBrowser } from "./chrome.ts";
import { crossTheCap } from "./spendActions.ts";

/**
 * Every other button that starts a run, in real Chrome with real pointer input,
 * on a desk whose agent budget is at its limit: it asks, Cancel starts nothing,
 * and "Run anyway" sends the same start, confirmed, which the daemon takes.
 * Each action adds the one record its button needs (a session, a run group, a
 * lead decision) to the seeded desk.
 */

interface Ctx {
	base: string;
	project: string | null;
	/** The desk's repository, for the record a button needs. */
	repo: string | null;
}

type Result = Promise<{ skip: string } | undefined>;

/**
 * The brain's own start paths (an added attempt, a continued run) check for a
 * sandbox before they prepare a run. On a machine without a systemd user
 * manager that refusal is as far as a start can get, after the spending check.
 */
const NO_SANDBOX = /no systemd user manager/;

const ASKING = `[...document.querySelectorAll('[role=dialog], [role=alertdialog]')].find((d) => (d.textContent || '').includes('This budget is over its limit. Run anyway?'))`;

/** A real pointer click on an enabled button with exactly these words, inside `scope`. False when something covers it. */
async function click(b: ChromeBrowser, words: string, scope = "document") {
	const find = `[...((${scope}) ?? document.createElement('div')).querySelectorAll('button')].find((e) => (e.textContent || '').trim() === ${JSON.stringify(words)} && !e.disabled && e.getBoundingClientRect().width > 0)`;
	for (let i = 0; i < 60; i++) {
		if (await b.eval<boolean>(`!!(${find})`)) break;
		await Bun.sleep(250);
	}
	await b.eval(`(${find})?.scrollIntoView({ block: 'center' })`);
	await b.settle(500, 4_000);
	const at = await b.eval<{ x: number; y: number } | null>(`(() => {
		const el = ${find};
		if (!el) return null;
		const r = el.getBoundingClientRect();
		const x = r.left + r.width / 2, y = r.top + r.height / 2;
		const hit = document.elementFromPoint(x, y);
		return hit && el.contains(hit) ? { x: Math.round(x), y: Math.round(y) } : null;
	})()`);
	if (!at) return false;
	await b.mouse("mouseMoved", at.x, at.y);
	await b.mouse("mousePressed", at.x, at.y);
	await b.mouse("mouseReleased", at.x, at.y);
	await b.settle(500, 4_000);
	return true;
}

async function until(check: () => Promise<boolean>, ms = 15_000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return true;
		await Bun.sleep(250);
	}
	return check();
}

async function drive(
	name: string,
	b: ChromeBrowser,
	db: ProjectDb,
	/** From the loaded page to the press of the button that starts the run. */
	start: () => Promise<boolean>,
	/** A refusal past the spending check that this machine cannot avoid: accepted, and said, in place of a run. */
	after?: RegExp,
) {
	// What the page really sends, to see that only the confirmed start says so.
	await b.eval(`(() => {
		window.__sent = [];
		window.__failed = [];
		const real = window.fetch.bind(window);
		window.fetch = async (input, init) => {
			if (init?.method === 'POST') window.__sent.push(String(init.body ?? ''));
			const res = await real(input, init);
			if (res.status >= 500) window.__failed.push(String(input) + ' ' + (await res.clone().text()).slice(0, 1500));
			return res;
		};
		return true;
	})()`);
	const confirmed = () =>
		b.eval<number>(
			`window.__sent.filter((s) => s.includes('"overBudget":true')).length`,
		);
	const done: string[] = [];
	const buttons = () =>
		b.eval<string>(
			`JSON.stringify([...document.querySelectorAll('[role=dialog], [role=alert]')].map((e) => (e.textContent || '').slice(0, 900)))`,
		);
	const pass = async (what: string, cond: boolean) => {
		if (!cond) throw new Error(`${name} FAILED: ${what} ${await buttons()}`);
		done.push(`  ok   ${what}`);
	};
	const count = async () =>
		(await db.select({ id: runs.id }).from(runs)).length;
	const asks = () => until(() => b.eval<boolean>(`!!(${ASKING})`));
	const before = await count();
	await pass("the start button is pressed", await start());
	await pass("it asks in the host's words", await asks());
	await pass("nothing started yet", (await count()) === before);
	await pass("Cancel is pressed", await click(b, "Cancel", ASKING));
	await pass(
		"the question closes",
		await until(() => b.eval<boolean>(`!(${ASKING})`)),
	);
	await pass("Cancel started nothing", (await count()) === before);
	await pass("the start button is pressed again", await start());
	await pass("and it asks again", await asks());
	await pass("no start so far said overBudget", (await confirmed()) === 0);
	await pass("Run anyway is pressed", await click(b, "Run anyway", ASKING));
	await pass(
		"one start is sent confirmed",
		await until(async () => (await confirmed()) === 1),
	);
	let later: string | null = null;
	await pass(
		"the daemon takes it past the limit",
		await until(async () => {
			if ((await count()) > before) return true;
			const text = await b.eval<string>(
				`[...document.querySelectorAll('[role=dialog]')].map((d) => d.textContent || '').join(' ')`,
			);
			later = after?.exec(text)?.[0] ?? null;
			return later !== null;
		}, 30_000),
	);
	await pass(
		"and the question is gone",
		await until(() => b.eval<boolean>(`!(${ASKING})`)),
	);
	if (later)
		done.push(
			`  note no run on this machine: past the limit it stopped at "${later}"`,
		);
	console.log(`${name}:\n${done.join("\n")}`);
	for (const f of await b.eval<string[]>("window.__failed"))
		console.log(`  server failure: ${f}`);
}

function confirmAction(
	name: string,
	act: (
		b: ChromeBrowser,
		ctx: Ctx & { project: string; db: ProjectDb },
	) => Promise<void>,
) {
	return async (b: unknown, ctx: Ctx): Result => {
		if (!(b instanceof ChromeBrowser)) return { skip: "needs headless Chrome" };
		const project = ctx.project;
		if (!project || !ctx.repo) throw new Error(`${name} needs a desk`);
		await crossTheCap(ctx.base, project);
		const handle = await openProjectDb(join(ctx.repo, ".mfw"));
		try {
			await act(b, { ...ctx, project, db: handle.db });
		} finally {
			handle.close();
		}
		return undefined;
	};
}

async function open(b: ChromeBrowser, url: string) {
	await b.goto(url);
	await b.settle(1_200, 15_000);
}

export function spendConfirms() {
	return {
		confirmOverride: confirmAction("confirm-override", async (b, ctx) => {
			const all = await ctx.db.select().from(runs);
			const stopped = all.find(
				(r) => r.kind === "task" && r.taskId && r.workspacePath,
			);
			if (!stopped?.taskId)
				throw new Error("the desk has no task run with a workspace");
			// As the lead's stop left it.
			await ctx.db
				.update(runs)
				.set({
					state: "interrupted",
					outcome: "interrupted",
					finishedAt: new Date(),
				})
				.where(eq(runs.id, stopped.id));
			const [row] = await ctx.db
				.insert(decisions)
				.values({
					ts: new Date(),
					role: "brain",
					kind: "act",
					taskId: stopped.taskId,
					subjectRunId: stopped.id,
					model: "seeded",
					status: "ok",
					action: "stop",
					reason: "It looked stuck.",
					input: { runId: stopped.id, rationale: "It looked stuck." },
					output: { status: "applied", result: {} },
					finishedAt: new Date(),
				})
				.returning({ id: decisions.id });
			await open(b, `${ctx.base}/p/${ctx.project}/n/decision:${row?.id}`);
			const form = `[...document.querySelectorAll('[role=dialog]')].find((d) => d.querySelector('textarea'))`;
			if (!(await click(b, "Override")))
				throw new Error("no 'Override' on the decision");
			if (!(await until(() => b.eval<boolean>(`!!(${form})`))))
				throw new Error("the override dialog never opened");
			await b.eval(`(${form}).querySelector('textarea').focus()`);
			await b.type("It was nearly done");
			await drive(
				"confirm-override",
				b,
				ctx.db,
				() => click(b, "Override", form),
				NO_SANDBOX,
			);
		}),

		confirmImport: confirmAction("confirm-import", async (b, ctx) => {
			await open(b, `${ctx.base}/p/${ctx.project}/settings`);
			if (!(await click(b, "Import from repo")))
				throw new Error("no 'Import from repo' on the desk's settings");
			await drive("confirm-import", b, ctx.db, () => click(b, "Start import"));
		}),

		confirmPlan: confirmAction("confirm-plan", async (b, ctx) => {
			await open(b, `${ctx.base}/p/${ctx.project}/settings`);
			if (!(await click(b, "Plan a goal")))
				throw new Error("no 'Plan a goal' on the desk's settings");
			await b.eval(`document.querySelector('[role=dialog] textarea').focus()`);
			await b.type("Add a health page");
			await drive("confirm-plan", b, ctx.db, () => click(b, "Start planning"));
		}),

		confirmSession: confirmAction("confirm-session", async (b, ctx) => {
			await ctx.db.insert(sessions).values({
				id: "01SHOTSSESSION000000000000",
				source: "verification",
				sourceKey: "shots",
				title: "A check keeps failing",
				context: "Look at why the check fails.",
				createdAt: new Date(),
			});
			await open(b, `${ctx.base}/`);
			await drive("confirm-session", b, ctx.db, () =>
				click(b, "Start session"),
			);
		}),

		confirmAddAttempt: confirmAction("confirm-add-attempt", async (b, ctx) => {
			// A group with no attempt offers nothing, and the daemon closes one
			// whose attempts have all finished: a seeded live run becomes the
			// first attempt, on its own task.
			const first = (await ctx.db.select().from(runs)).find(
				(r) => r.kind === "task" && r.state === "ended",
			);
			if (!first?.taskId) throw new Error("the desk has no live task run");
			// The other seeded live runs fill the desk's worker slots: they end.
			await ctx.db
				.update(runs)
				.set({
					state: "interrupted",
					outcome: "interrupted",
					finishedAt: new Date(),
				})
				.where(and(eq(runs.state, "ended"), ne(runs.id, first.id)));
			const groupId = "01SHOTSGROUP00000000000000";
			await ctx.db.insert(runGroups).values({
				id: groupId,
				taskId: first.taskId,
				kind: "competing",
				selection: "human",
				status: "open",
				createdAt: new Date(),
			});
			await ctx.db
				.update(runs)
				.set({ groupId, role: "attempt" })
				.where(eq(runs.id, first.id));
			await open(b, `${ctx.base}/p/${ctx.project}/n/group:${groupId}`);
			if (!(await click(b, "Add attempt…")))
				throw new Error(
					`no 'Add attempt…' on the group: ${await b.eval<string>("(document.querySelector('.dk-screen, main') ?? document.body).innerText.slice(0, 1500) + ' | ' + [...document.querySelectorAll('button')].map((e) => e.textContent.trim()).join(' / ')")}`,
				);
			await drive(
				"confirm-add-attempt",
				b,
				ctx.db,
				() =>
					click(
						b,
						"Add attempt",
						`[...document.querySelectorAll('[role=dialog]')].at(-1)`,
					),
				NO_SANDBOX,
			);
		}),
	};
}
