import type { ProjectDb } from "@mfw/db/client";
import { spendLedger } from "@mfw/db/schema";
import { ChromeBrowser } from "./chrome.ts";
import { mintToken, trpc, trpcRaw } from "./server.ts";

/**
 * Real HTTP over the built daemon for `lead.spend`: the checks the in-process
 * tests cannot make. Run by the `spend-http` section (`MFW_SHOTS_DESK=1
 * MFW_SHOTS_SPEND_BULK=1`). A failed check throws, so the run reports it; every
 * pass is printed. The budget it changes (to show no budget and an over-the-cap
 * budget) is put back before the action ends, in a `finally`.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;

/**
 * 100,000 ledger rows over the last six days on one desk, none in the future.
 * Their account keys match no agent budget. The `brain` rows among them still
 * count toward the machine-wide lead budget, which takes every desk's lead
 * spending whatever the key: with this seed that budget is far past its cap on
 * every desk.
 */
export async function seedBulkLedger(db: ProjectDb, now: number) {
	const rows = 100_000;
	const base = now - 6 * DAY;
	const batch: (typeof spendLedger.$inferInsert)[] = [];
	for (let i = 0; i < rows; i++) {
		batch.push({
			id: `bulk-${i}`,
			ts: new Date(base + Math.floor((i / rows) * 6 * DAY)),
			kind: i % 9 === 0 ? "brain" : "agent",
			accountKey: `bulk-cli@ep${i % 12}`,
			runId: `bulk-run-${i}`,
			taskId: `BULK-${i % 1300}`,
			usd: (i % 50) / 100,
			tokensIn: 10,
			tokensOut: 5,
			estimated: false,
			source: i % 9 === 0 ? "brain_usage" : "run_usage",
		});
		if (batch.length >= 1000)
			await db.insert(spendLedger).values(batch.splice(0));
	}
	if (batch.length) await db.insert(spendLedger).values(batch);
}

/** The shortest budget window of 7 to 60 days that, at `now`, started at least five days ago. */
function openWindow(now: number): string {
	for (let days = 7; days <= 60; days++)
		if (now % (days * DAY) >= 5 * DAY) return `${days}d`;
	throw new Error("no budget window has been open for five days");
}

interface SpendOut {
	scope: string;
	days: {
		date: string;
		startMs: number;
		endMs: number;
		bookedUsd: number;
		rows: number;
	}[];
	totals: {
		bookedUsd: number;
		rows: number;
		hostUsd: number;
		todayBookedUsd: number;
	};
	budget: {
		id: string;
		usedUsd: number;
		hostUsd: number;
		reportedUsd: number;
		runningUsd: number;
		limitUsd: number;
		fraction: number;
	} | null;
	budgets: unknown[];
	projection: unknown;
	byProject: { project: string; usd: number }[] | null;
	byTask: { items: { title: string | null; taskId: string }[] };
	byAgent: { items: { key: string }[] };
}

const out: string[] = [];
const ok = (name: string, cond: boolean, detail = "") => {
	if (!cond) throw new Error(`spend-http FAILED: ${name} ${detail}`);
	out.push(`  ok   ${name}`);
};

/** A real pointer click on the first visible element of `selector` whose text includes `text`. */
async function realClick(b: ChromeBrowser, selector: string, text: string) {
	const at = await b.eval<{ x: number; y: number } | null>(`(() => {
		const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => {
			const r = e.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && (e.textContent || e.getAttribute('aria-label') || '').includes(${JSON.stringify(text)});
		});
		if (!el) return null;
		el.scrollIntoView({ block: 'center', inline: 'center' });
		const r = el.getBoundingClientRect();
		return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
	})()`);
	if (!at) return false;
	await b.mouse("mouseMoved", at.x - 3, at.y);
	await b.mouse("mouseMoved", at.x, at.y);
	await b.mouse("mousePressed", at.x, at.y);
	await b.mouse("mouseReleased", at.x, at.y);
	await b.settle(500, 4_000);
	return true;
}

const pathOf = (b: ChromeBrowser) => b.eval<string>("location.pathname");

/** The path, once it satisfies `want` (a navigation takes a moment); the last path seen when it never does. */
async function pathWhen(
	b: ChromeBrowser,
	want: (path: string) => boolean,
	ms = 4_000,
) {
	const end = Date.now() + ms;
	let path = await pathOf(b);
	while (!want(path) && Date.now() < end) {
		await Bun.sleep(100);
		path = await pathOf(b);
	}
	return path;
}
const isSpend = (p: string) => p.endsWith("/spend");

type Ctx = { base: string; project: string | null };

/**
 * A real crossing on the seeded daemon: the Claude cap is set just under what
 * the desks' ledgers already count, over HTTP as the settings page does it, and
 * the daemon opens its own pause. `runShare: 1` keeps it to the budget's pause.
 */
export async function crossTheCap(
	base: string,
	project: string,
): Promise<number> {
	const list = () =>
		trpc<{ id: string; used: number; window: string; limit: number }[]>(
			base,
			"budgets.list",
			{ project },
			"query",
		);
	const set = (window: string, limitUsd: number) =>
		trpc(base, "budgets.set", {
			project,
			scope: "machine",
			kind: "agent",
			key: "claude-cli",
			entry: { window, limitUsd, runShare: 1 },
		});
	const window = openWindow(Date.now());
	// First count everything the window holds, under a cap nothing reaches.
	await set(window, 1_000_000);
	const used =
		(await list()).find((b) => b.id === "agent:claude-cli")?.used ?? 0;
	if (used <= 0) throw new Error("the seeded ledger holds no Claude spend");
	const limit = Math.max(1, Math.floor(used * 0.9));
	await set(window, limit);
	return limit;
}

const NOTE = `[...document.querySelectorAll('.dk-note')].find((n) => /spending limit is reached/i.test(n.textContent || ''))`;

/**
 * No sheet over the desk. An open one traps focus, so what is typed at the
 * note behind it goes nowhere. (The pause can reach the desk by itself while
 * the Notes sheet is open to look for it.)
 */
async function sheetClosed(b: ChromeBrowser): Promise<boolean> {
	for (let i = 0; i < 20; i++) {
		if (await b.eval<boolean>(`!document.querySelector('.dk-sheet')`)) {
			await b.settle(600, 4_000);
			return true;
		}
		await b.key(["Escape"]);
		await Bun.sleep(250);
	}
	return false;
}

/**
 * What of the pause's note is in view as the page stands: each figure, the
 * line on what the raise does and the amount field must be wholly inside the
 * window and the note, above the buttons, with nothing lying over them. It
 * scrolls nothing.
 */
async function sees(
	b: ChromeBrowser,
	pass: (name: string, cond: boolean, detail?: string) => void,
): Promise<void> {
	const parts = await b.eval<
		{ what: string; seen: boolean; box: string }[]
	>(`(() => {
		const note = ${NOTE};
		const acts = note.querySelector('.dk-note__actions').getBoundingClientRect();
		const paper = note.getBoundingClientRect();
		const wanted = [
			...[...note.querySelector('.dk-facts').children].map((e) => [e.textContent, e]),
			['the raise preview', note.querySelector('.dk-raise')],
			['the amount field', note.querySelector('input[inputmode="decimal"]')],
		];
		return wanted.map(([what, el]) => {
			if (!el) return { what, seen: false, box: 'absent' };
			const r = el.getBoundingClientRect();
			const inside = r.height > 0 && r.top >= 0 && r.left >= 0 && r.right <= window.innerWidth + 1 && r.right <= paper.right + 1 && r.bottom <= Math.min(acts.top, window.innerHeight) + 1;
			const uncovered = [r.top + 2, r.bottom - 2].every((y) => {
				const hit = document.elementFromPoint(r.left + r.width / 2, y);
				return !!hit && (el.contains(hit) || hit.contains(el));
			});
			return { what, seen: inside && uncovered, box: [r.top, r.bottom, r.left, r.right, 'acts', acts.top, 'h', window.innerHeight].map((v) => typeof v === 'number' ? Math.round(v) : v).join(' ') };
		});
	})()`);
	const width = await b.eval<string>("innerWidth + 'x' + innerHeight");
	pass(
		`the note shows two figures at least, the preview and the field (${width})`,
		parts.length >= 4,
		JSON.stringify(parts),
	);
	for (const part of parts)
		pass(
			`in view without scrolling at ${width}: ${part.what}`,
			part.seen,
			part.box,
		);
}

/** Bring the pause's note to the front: it may wait behind the desk's other notes. */
async function frontPauseNote(b: ChromeBrowser): Promise<boolean> {
	const shown = async () =>
		(await b.eval<boolean>(`!!(${NOTE})`)) && (await sheetClosed(b));
	// A deadline, not a count of tries: the daemon opens the pause and the list is
	// read again on its own time, and one early miss is not an answer.
	const end = Date.now() + 30_000;
	for (let i = 0; Date.now() < end; i++) {
		if (await shown()) return true;
		await Bun.sleep(250);
		if (i < 8) continue;
		for (const opener of ["can wait", "held back"]) {
			if (await realClick(b, ".dk-lead__held", opener)) break;
		}
		if (await realClick(b, "button, a", "spending limit is reached"))
			await b.settle(600, 4_000);
		else await sheetClosed(b);
	}
	if (await shown()) return true;
	console.log(
		"the pause's note did not come to the desk; on screen:",
		await b.eval<string>(`JSON.stringify({
			path: location.pathname,
			notes: [...document.querySelectorAll('.dk-note')].map((n) => (n.textContent || '').slice(0, 90)),
			folded: [...document.querySelectorAll('.dk-lead__held')].map((n) => n.textContent),
			sheet: !!document.querySelector('.dk-sheet'),
		})`),
	);
	return false;
}

export function spendActions() {
	return {
		/** The desk with a spending pause's note on it. */
		async spendPauseNote(
			b: unknown,
			ctx: Ctx,
		): Promise<{ skip: string } | undefined> {
			if (!(b instanceof ChromeBrowser))
				return { skip: "needs headless Chrome" };
			const project = ctx.project ?? "relay";
			await crossTheCap(ctx.base, project);
			await b.goto(`${ctx.base}/p/${project}`);
			await b.settle(1_200, 15_000);
			if (!(await frontPauseNote(b)))
				throw new Error("the spending pause's note never came to the desk");
			await b.settle(900, 8_000);
			return undefined;
		},

		/** The spending screen while a pause waits. */
		async spendPauseScreen(
			b: unknown,
			ctx: Ctx,
		): Promise<{ skip: string } | undefined> {
			if (!(b instanceof ChromeBrowser))
				return { skip: "needs headless Chrome" };
			const project = ctx.project ?? "relay";
			await crossTheCap(ctx.base, project);
			await b.goto(`${ctx.base}/p/${project}/spend`);
			if (!(await b.waitFor(".dk-spend__paused", 15_000)))
				throw new Error("the spending screen never said a pause waits");
			await b.settle(900, 8_000);
			return undefined;
		},

		/**
		 * Real Chrome, real input on the note: a raise of nothing is refused in
		 * place, Enter in the field spends nothing, and the button raises the
		 * limit by exactly what was typed.
		 */
		async spendPauseBrowser(
			b: unknown,
			ctx: Ctx,
		): Promise<{ skip: string } | undefined> {
			if (!(b instanceof ChromeBrowser))
				return { skip: "needs headless Chrome" };
			const project = ctx.project ?? "relay";
			const limit = await crossTheCap(ctx.base, project);
			await b.goto(`${ctx.base}/p/${project}`);
			await b.settle(1_200, 15_000);
			const done: string[] = [];
			const pass = (name: string, cond: boolean, detail = "") => {
				if (!cond)
					throw new Error(`spend-pause-browser FAILED: ${name} ${detail}`);
				done.push(`  ok   ${name}`);
			};
			pass("the note came to the desk", await frontPauseNote(b));
			await b.settle(900, 6_000);
			// As the owner first meets it, with NOTHING scrolled by this check, at
			// either size: who measured what, what the raise does and the whole
			// amount field are on the screen, above the buttons, uncovered.
			await sees(b, pass);
			const limitNow = async () =>
				(
					await trpc<{ id: string; limit: number }[]>(
						ctx.base,
						"budgets.list",
						{ project },
						"query",
					)
				).find((x) => x.id === "agent:claude-cli")?.limit;
			const field = `(${NOTE})?.querySelector('input[inputmode="decimal"]')`;
			const retype = async (text: string) => {
				const at = await b.eval<{ x: number; y: number }>(`(() => {
					const el = ${field};
					el.scrollIntoView({ block: 'center' });
					const r = el.getBoundingClientRect();
					return { x: Math.round(r.right - 6), y: Math.round(r.top + r.height / 2) };
				})()`);
				await b.mouse("mousePressed", at.x, at.y);
				await b.mouse("mouseReleased", at.x, at.y);
				// Selected, so what is typed replaces it.
				await b.eval(`(${field}).select()`);
				await b.type(text);
				pass(
					`typing "${text}" reached the field`,
					(await b.eval<string>(`${field}?.value ?? ''`)) === text,
					await b.eval<string>(
						`(document.activeElement?.tagName ?? '') + ' ' + (${field}?.value ?? '')`,
					),
				);
			};
			/** Press the raise the way this size asks: a click, or held on a phone. */
			const raise = async () => {
				const at = await b.eval<{
					x: number;
					y: number;
					hold: boolean;
				}>(`(() => {
					const note = ${NOTE};
					const el = [...note.querySelectorAll('button')].find((e) => /Raise the limit/.test(e.textContent || ''));
					el.scrollIntoView({ block: 'center' });
					const r = el.getBoundingClientRect();
					return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), hold: !!el.closest('.dk-hold') || el.classList.contains('dk-hold') };
				})()`);
				await b.mouse("mouseMoved", at.x, at.y);
				await b.mouse("mousePressed", at.x, at.y);
				if (at.hold) await Bun.sleep(1_800);
				await b.mouse("mouseReleased", at.x, at.y);
				await b.settle(1_200, 10_000);
			};
			pass(
				"the field holds the host's suggestion",
				(await b.eval<string>(`${field}?.value ?? ''`)) ===
					String(Math.max(1, Math.ceil(limit / 2))),
			);
			await retype("0");
			await raise();
			const after = await b.eval<string>(`(() => {
				const note = ${NOTE};
				const button = note && [...note.querySelectorAll('button')].find((e) => /Raise the limit/.test(e.textContent || ''));
				const r = button?.getBoundingClientRect();
				const hit = r && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
				return JSON.stringify({
					note: !!note,
					field: ${field}?.value ?? null,
					button: button?.textContent ?? null,
					y: r ? Math.round(r.top) : null,
					covered: !!button && !!hit && !button.contains(hit),
					hit: hit ? hit.tagName + '.' + hit.className : null,
					alert: note?.querySelector('[role=alert]')?.textContent ?? null,
				});
			})()`);
			pass(
				"a raise of nothing is refused in place",
				await b.eval<boolean>(
					`/Write how much to add/.test((${NOTE})?.textContent || '')`,
				),
				after,
			);
			pass("and changed nothing", (await limitNow()) === limit);
			await retype("500");
			const preview = await b.eval<string>(
				`(${NOTE})?.querySelector('.dk-raise')?.textContent ?? ''`,
			);
			pass(
				"the line under the field says the new limit and what happens to the setting",
				preview ===
					`Raising by $500 makes it $${limit + 500}. Your setting goes up from $${limit} to $${limit + 500}.`,
				preview,
			);
			await b.key(["Enter"]);
			await b.settle(900, 6_000);
			pass("Enter in the field raises nothing", (await limitNow()) === limit);
			await raise();
			pass(
				"the button raises by what was typed",
				(await limitNow()) === limit + 500,
				`${await limitNow()} from ${limit}`,
			);
			let gone = false;
			for (let i = 0; i < 40 && !gone; i++) {
				await Bun.sleep(250);
				gone = await b.eval<boolean>(`!(${NOTE})`);
			}
			pass("the note leaves the desk", gone);
			pass(
				"no sideways scroll",
				(await b.eval<number>(
					"document.documentElement.scrollWidth - window.innerWidth",
				)) <= 1,
			);
			console.log(`spend-pause-browser:\n${done.join("\n")}`);
			return undefined;
		},

		/**
		 * Real Chrome, real input: Run on a desk whose agent budget is at its
		 * limit asks first, and Cancel starts nothing. (The confirmed start is
		 * covered on a booted daemon: `spend-caps-starts.test.ts`.)
		 */
		async spendRunConfirm(
			b: unknown,
			ctx: Ctx,
		): Promise<{ skip: string } | undefined> {
			if (!(b instanceof ChromeBrowser))
				return { skip: "needs headless Chrome" };
			const project = ctx.project ?? "relay";
			await crossTheCap(ctx.base, project);
			const [ready] = (
				await trpc<{ items: { id: string }[] }>(
					ctx.base,
					"tasks.list",
					{ project, status: ["ready"], limit: 1 },
					"query",
				)
			).items;
			if (!ready) throw new Error("the seeded desk has no ready task");
			const runCount = async () =>
				(
					await trpc<unknown[]>(
						ctx.base,
						"runs.list",
						{ project, taskId: ready.id },
						"query",
					)
				).length;
			const before = await runCount();
			// The page that still holds Run (`READ_REBUILT`: the task's old page).
			await b.goto(`${ctx.base}/_scaffold/p/${project}/tasks/${ready.id}`);
			await b.settle(1_200, 15_000);
			const done: string[] = [];
			const pass = (name: string, cond: boolean, detail = "") => {
				if (!cond)
					throw new Error(`spend-run-confirm FAILED: ${name} ${detail}`);
				done.push(`  ok   ${name}`);
			};
			// The page's own read of the task takes a moment.
			for (let i = 0; i < 60; i++) {
				if (
					await b.eval<boolean>(
						`[...document.querySelectorAll('button')].some((e) => e.textContent?.trim() === 'Run' && !e.disabled)`,
					)
				)
					break;
				await Bun.sleep(250);
			}
			pass(
				"Run is pressed",
				await realClick(b, "button", "Run"),
				await b.eval<string>(
					`JSON.stringify({ path: location.pathname, buttons: [...document.querySelectorAll('button')].map((e) => (e.textContent || e.getAttribute('aria-label') || '') + (e.disabled ? ' (off: ' + e.title + ')' : '')).slice(0, 40) })`,
				),
			);
			const dialog = `(document.querySelector('[role=alertdialog], [role=dialog]')?.textContent ?? '')`;
			let said = "";
			for (let i = 0; i < 40 && !said.includes("Run anyway"); i++) {
				await Bun.sleep(250);
				said = await b.eval<string>(dialog);
			}
			pass(
				"the dialog asks in these words",
				said.includes("This budget is over its limit. Run anyway?"),
				said,
			);
			pass(
				"and no error toast calls it a failure",
				await b.eval<boolean>(
					`!/Run task failed/.test(document.body.textContent || '')`,
				),
			);
			await b.settle(600, 4_000);
			pass("Cancel is pressed", await realClick(b, "button", "Cancel"));
			pass("the dialog closes", (await b.eval<string>(dialog)) === "");
			pass("Cancel started nothing", (await runCount()) === before);
			pass("Run is pressed again", await realClick(b, "button", "Run"));
			for (let i = 0; i < 40; i++) {
				await Bun.sleep(250);
				if ((await b.eval<string>(dialog)).includes("Run anyway")) break;
			}
			pass(
				"and it asks again",
				(await b.eval<string>(dialog)).includes("Run anyway?"),
			);
			console.log(`spend-run-confirm:\n${done.join("\n")}`);
			return undefined;
		},

		/**
		 * Real Chrome, real input: the deep link, layout without sideways scroll,
		 * text contrast, the keyboard on the period menu, motion preference, and
		 * the Spending tab with Back and Forward. Run it under both themes, both
		 * sizes and both motion preferences (`MFW_SHOTS_MOTION=1`).
		 */
		async spendBrowser(
			b: unknown,
			ctx: { project: string | null },
		): Promise<{ skip: string } | undefined> {
			if (!(b instanceof ChromeBrowser))
				return { skip: "needs headless Chrome" };
			const project = ctx.project ?? "relay";
			const notes: string[] = [];
			const pass = (name: string, cond: boolean, detail = "") => {
				if (!cond) throw new Error(`spend-browser FAILED: ${name} ${detail}`);
				notes.push(`  ok   ${name}`);
			};
			const reduce = await b.eval<boolean>(
				"matchMedia('(prefers-reduced-motion: reduce)').matches",
			);
			notes.push(
				`  (motion preference: ${reduce ? "reduce" : "no-preference"})`,
			);

			// the deep link: this page was opened by its address
			pass(
				"deep link: the spending screen is the page",
				await b.waitFor(".dk-spend", 5_000),
			);
			pass(
				"deep link: the Spending folder tab is the selected one",
				await b.eval<boolean>(
					`[...document.querySelectorAll('[role=tab]')].some((t) => t.getAttribute('aria-selected') === 'true' && t.textContent.trim() === 'Spending')`,
				),
			);
			pass(
				"deep link: the path is the desk's spend path",
				(await pathOf(b)).endsWith(`/p/${project}/spend`),
				await pathOf(b),
			);

			// layout
			const overflow = await b.eval<number>(
				"document.documentElement.scrollWidth - window.innerWidth",
			);
			pass("no sideways scroll", overflow <= 1, `${overflow}px`);
			const bars = await b.eval<number>(
				"document.querySelectorAll('.dk-spend__chart .dk-spend__bar').length",
			);
			pass("bars are drawn from the seeded ledger", bars >= 1, `${bars}`);

			// contrast of the words against what is behind them
			const ratio = await b.eval<number>(`(() => {
				const rgb = (c) => (c.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
				const lum = ([r, g, bl]) => {
					const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
					return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(bl);
				};
				const ground = (el) => {
					for (let e = el; e; e = e.parentElement) {
						const c = getComputedStyle(e).backgroundColor;
						const m = c.match(/[\\d.]+/g) || [];
						if (c.startsWith('rgb') && (m.length < 4 || Number(m[3]) > 0.5)) return rgb(c);
					}
					return [255, 255, 255];
				};
				let worst = 21;
				for (const sel of ['.dk-spend__line', '.dk-spend__what', '.dk-spend__booked', '.dk-spend__title']) {
					const el = document.querySelector(sel);
					if (!el) continue;
					const a = lum(rgb(getComputedStyle(el).color)), g = lum(ground(el));
					worst = Math.min(worst, (Math.max(a, g) + 0.05) / (Math.min(a, g) + 0.05));
				}
				return worst;
			})()`);
			pass("text contrast is at least 4.5 : 1", ratio >= 4.5, ratio.toFixed(2));

			// the keyboard: Tab to the period button, Enter, Down, Enter
			let reached = false;
			for (let i = 0; i < 80 && !reached; i++) {
				await b.key(["Tab"]);
				reached = await b.eval<boolean>(
					"document.activeElement?.classList.contains('dk-spend__kicker') ?? false",
				);
			}
			pass("keyboard: Tab reaches the period button", reached);
			await b.key(["Enter"]);
			await b.settle(400, 3_000);
			pass(
				"keyboard: Enter opens the menu",
				await b.waitFor("[role=menu]", 2_000),
			);
			await b.key(["ArrowDown"]);
			await b.key(["Enter"]);
			await b.settle(600, 4_000);
			const head = await b.eval<string>(
				"document.querySelector('.dk-spend__kicker')?.textContent ?? ''",
			);
			pass("keyboard: the choice is made", head.includes("14 days"), head);
			pass(
				"keyboard: focus is back on the period button",
				await b.eval<boolean>(
					"document.activeElement?.classList.contains('dk-spend__kicker') ?? false",
				),
			);

			// motion: nothing in the screen animates, whatever the preference
			const moving = await b.eval<number>(
				"document.getAnimations().filter((a) => a.effect?.target?.closest?.('.dk-spend')).length",
			);
			pass("nothing on the screen is animating", moving === 0, `${moving}`);

			// the folder tab, then history by its keys (there are no buttons for it)
			pass(
				"the Plan tab is clicked with the pointer",
				await realClick(b, "[role=tab]", "Plan"),
			);
			{
				const p = await pathWhen(b, (x) => !isSpend(x));
				pass("...and opens the plan", !isSpend(p), p);
			}
			pass(
				"the Spending tab is clicked with the pointer",
				await realClick(b, "[role=tab]", "Spending"),
			);
			{
				const p = await pathWhen(b, isSpend);
				pass("...and opens the spending screen", isSpend(p), p);
				await b.waitFor(".dk-spend", 5_000);
			}
			await b.key(["Alt", "ArrowLeft"]);
			{
				const p = await pathWhen(b, (x) => !isSpend(x));
				pass("Alt+Left goes back to the plan", !isSpend(p), p);
			}
			await b.key(["Alt", "ArrowRight"]);
			{
				const p = await pathWhen(b, isSpend);
				pass("Alt+Right comes back to the spending screen", isSpend(p), p);
				await b.waitFor(".dk-spend", 5_000);
			}
			await b.eval("history.back()");
			{
				const p = await pathWhen(b, (x) => !isSpend(x));
				pass("the browser's own Back leaves it too", !isSpend(p), p);
			}
			await b.eval("history.forward()");
			{
				const p = await pathWhen(b, isSpend);
				pass("...and Forward returns", isSpend(p), p);
			}
			console.log(
				`spend-browser (${b.constructor.name}):\n${notes.join("\n")}`,
			);
			return undefined;
		},

		async spendHttp(
			_b: unknown,
			ctx: { base: string; project: string | null },
		): Promise<undefined> {
			const base = ctx.base;
			const project = ctx.project ?? "relay";
			const spend = (input: Record<string, unknown>) =>
				trpc<SpendOut>(base, "lead.spend", input, "query");
			const tz = (m: number) => ({ tzOffsetMinutes: m });

			// --- who may call it ---
			const anon = await fetch(
				`${base}/api/trpc/lead.spend?input=${encodeURIComponent(
					JSON.stringify({ json: { project, days: 7, ...tz(0) } }),
				)}`,
			);
			ok("no credentials: 401", anon.status === 401, `got ${anon.status}`);
			const token = await mintToken(base, project);
			const tok = await trpcRaw(
				base,
				"lead.spend",
				{ project, days: 7, ...tz(0) },
				{ kind: "query", bearer: token },
			);
			ok(
				"a token with every read scope: 403",
				tok.status === 403,
				`got ${tok.status}`,
			);
			const roomTok = await trpcRaw(
				base,
				"lead.spend",
				{ room: true, days: 7, ...tz(0) },
				{ kind: "query", bearer: token },
			);
			ok(
				"a token asking for the room: 403",
				roomTok.status === 403,
				`got ${roomTok.status}`,
			);

			// --- the owner, at three offsets ---
			for (const m of [-600, 0, 540]) {
				const v = await spend({ project, days: 7, ...tz(m) });
				ok(
					`offset ${m}: seven days, each starts at the owner's midnight`,
					v.days.length === 7 &&
						v.days.every(
							(d) =>
								(d.startMs + m * 60_000) % DAY === 0 &&
								d.endMs - d.startMs === DAY,
						),
					JSON.stringify(v.days[0]),
				);
				ok(
					`offset ${m}: the days' rows add up to the total`,
					v.days.reduce((n, d) => n + d.rows, 0) === v.totals.rows,
				);
			}

			// --- a week with a clock change in it (spring forward 3 days ago: a 23-hour day) ---
			const now = Date.now();
			const dst = await spend({
				project,
				days: 7,
				tzOffsetMinutes: 60,
				before: { untilMs: now - 3 * DAY, tzOffsetMinutes: 0 },
			});
			const lens = dst.days.map((d) => (d.endMs - d.startMs) / HOUR);
			ok(
				"a clock change in the week: one 23-hour day, the rest 24",
				lens.filter((l) => l === 23).length === 1 &&
					lens.filter((l) => l === 24).length === 6,
				JSON.stringify(lens),
			);

			// --- no ledger rows ---
			const blank = await spend({ project: "blank", days: 7, ...tz(0) }).catch(
				() => null,
			);
			if (blank) {
				ok(
					"a desk with no ledger rows: honest zeros, no projection",
					blank.totals.rows === 0 &&
						blank.totals.bookedUsd === 0 &&
						blank.projection === null,
				);
			}

			// --- the room sums every desk ---
			const room = await spend({ room: true, days: 7, ...tz(0) });
			ok(
				"the room has per-desk rows",
				Array.isArray(room.byProject) && room.byProject.length >= 2,
			);
			const names = (room.byProject ?? []).map((p) => p.project);
			let sum = 0;
			for (const n of names)
				sum += (await spend({ project: n, days: 7, ...tz(0) })).totals
					.bookedUsd;
			ok(
				"the room's total is the desks' totals added",
				Math.abs(sum - room.totals.bookedUsd) < 1e-6,
				`${sum} vs ${room.totals.bookedUsd}`,
			);
			ok(
				"an unknown desk is not found",
				(
					await trpcRaw(
						base,
						"lead.spend",
						{ project: "no-such-desk", days: 7, ...tz(0) },
						{ kind: "query" },
					)
				).status === 404,
			);

			// --- the budget, as the owner reads it, and what happens to it ---
			const original = await trpc<
				{
					id: string;
					scope: string;
					key: string;
					kind: string;
					window: string;
					limit: number;
					unit: string;
					warnAt: number | null;
				}[]
			>(base, "budgets.list", { project }, "query");
			const machine = original.filter(
				(b) => b.scope === "machine" && b.unit === "usd",
			);
			const claude = machine.find((b) => b.id === "agent:claude-cli");
			try {
				// A budget's window is counted from the epoch, so the seeded "7d" one starts over every Thursday and is then empty. These checks need spend inside it: a length whose window has been open five days or more.
				const window = openWindow(Date.now());
				if (claude)
					await trpc(base, "budgets.set", {
						project,
						scope: "machine",
						kind: "agent",
						key: "claude-cli",
						entry: { window, limitUsd: claude.limit },
					});
				const v = await spend({ project, days: 7, ...tz(0) });
				ok(
					"a real budget: the cap counts the agents' own figures (not 0)",
					v.budget !== null &&
						v.budget.reportedUsd > 0 &&
						v.budget.hostUsd === 0 &&
						Math.abs(
							v.budget.usedUsd - (v.budget.reportedUsd + v.budget.runningUsd),
						) < 1e-6,
					JSON.stringify(v.budget),
				);
				ok(
					"its fraction is the total over the limit",
					v.budget !== null &&
						Math.abs(v.budget.fraction - v.budget.usedUsd / v.budget.limitUsd) <
							1e-9,
				);
				if (claude && v.budget) {
					// over the cap: lower the limit under what was booked
					const limit = Math.max(0.01, Math.floor(v.budget.usedUsd * 50) / 100);
					await trpc(base, "budgets.set", {
						project,
						scope: "machine",
						kind: "agent",
						key: "claude-cli",
						entry: { window, limitUsd: limit },
					});
					const over = await spend({ project, days: 7, ...tz(0) });
					ok(
						"over the cap: a fraction above one",
						over.budget !== null && over.budget.fraction > 1,
						JSON.stringify(over.budget),
					);
				}
				// no budget at all
				for (const b of machine)
					await trpc(base, "budgets.set", {
						project,
						scope: "machine",
						kind: b.kind,
						key: b.key,
						entry: null,
					});
				const none = await spend({ project, days: 7, ...tz(0) });
				ok(
					"no budget: none returned, never 0 percent",
					none.budget === null && none.budgets.length === 0,
				);
			} finally {
				for (const b of machine)
					await trpc(base, "budgets.set", {
						project,
						scope: "machine",
						kind: b.kind,
						key: b.key,
						entry: {
							window: b.window,
							limitUsd: b.limit,
							...(b.warnAt ? { warnAt: b.warnAt } : {}),
						},
					});
			}

			// --- 100,000 rows over HTTP ---
			if (process.env.MFW_SHOTS_SPEND_BULK === "1") {
				const times: number[] = [];
				let last: SpendOut | null = null;
				for (let i = 0; i < 6; i++) {
					const t0 = performance.now();
					last = await spend({ project: "ledger-engine", days: 7, ...tz(540) });
					times.push(performance.now() - t0);
				}
				const best = Math.min(...times);
				out.push(
					`  time lead.spend over HTTP, 100k rows: best ${best.toFixed(1)} ms of ${times.map((t) => t.toFixed(0)).join(", ")}`,
				);
				ok(
					"100,000 rows are read (more than 99,000 in the window)",
					(last?.totals.rows ?? 0) > 99_000,
					`${last?.totals.rows}`,
				);
				// The read itself is under 100 ms in process (daemon test); the round trip through the daemon's HTTP stack adds its own, so this bound is looser and the number is printed above.
				ok(
					"100,000 rows over HTTP in under 150 ms (best of six, round trip included)",
					best < 150,
					`${best.toFixed(1)} ms`,
				);
			}
			console.log(`spend-http:\n${out.join("\n")}`);
			return undefined;
		},
	};
}
