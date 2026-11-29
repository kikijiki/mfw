/**
 * The review screen follows what happens to the approval, in a real browser on
 * the built app, with real mouse input and no reload:
 *
 *  - after a real click on Approve the buttons change within 2 s;
 *  - an approval given elsewhere reaches the open screen within 2 s;
 *  - a withdrawal made elsewhere shows its history sentence within 2 s;
 *  - the landing, made by the server's own queue, shows its sentence, naming
 *    the project's branch (`trunk`), within 2 s of the job's record.
 *
 * At 1440x900 and 390x844, by day and by the Lamp. A console error or a failed
 * request fails the check.
 *
 *   MFW_BASE_PATH=/ bun run build   (in apps/start)
 *   bun run tools/review-live-check.ts --chrome PATH [--out DIR] [--view TAG]
 *
 * Everything runs in a throwaway home. The finished runs are seeded: a real
 * branch in the project and its run row.
 */

import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { PROJECT_BASELINE_KEY } from "../packages/daemon/src/checks-baseline.ts";
import { openProjectDb } from "../packages/db/src/client.ts";
import { ulid } from "../packages/db/src/ids.ts";
import { engineKv, mergeJobs, runs } from "../packages/db/src/schema.ts";
import { storageScript } from "./screenshots/browser.ts";
import { ChromeBrowser } from "./screenshots/chrome.ts";
import { approveAsShown, recordRunChecks } from "./screenshots/runChecks.ts";
import {
	browserSignInScript,
	freePort,
	startDevServer,
	trpc,
} from "./screenshots/server.ts";

const arg = (name: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : undefined;
};
const chrome = arg("chrome");
if (!chrome) {
	console.error("usage: bun run tools/review-live-check.ts --chrome PATH");
	process.exit(2);
}
const ROOT = resolve(import.meta.dir, "..");
const out = resolve(arg("out") ?? join(ROOT, ".work", "review-live"));
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "review-live-run-"));
const home = join(work, "mfw-home");
mkdirSync(home, { recursive: true });

const which = (cmd: string) => {
	const path = Bun.which(cmd);
	return path ? dirname(path) : "";
};

let failed = 0;
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed++;
	return ok;
};

const server = await startDevServer({
	appDir: join(ROOT, "apps", "start"),
	port: await freePort(),
	built: true,
	logFile: join(work, "server.log"),
	env: {
		MFW_HOME: home,
		HOME: work,
		TZ: "UTC",
		PATH: ["bun", "git", "bwrap", "flock"].map(which).filter(Boolean).join(":"),
	},
});
const browser = new ChromeBrowser();

async function project(name: string) {
	const repo = join(work, name);
	mkdirSync(repo, { recursive: true });
	const git = (cwd: string, ...args: string[]) => {
		const r = spawnSync(
			"git",
			["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args],
			{ encoding: "utf8" },
		);
		if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.trim();
	};
	git(repo, "init", "-q", "-b", "trunk");
	writeFileSync(join(repo, "README.md"), "x\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "init");
	await trpc(server.base, "system.addProject", {
		name,
		root: repo,
		integrationBranch: "trunk",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
	const handle = await openProjectDb(join(repo, ".mfw"));

	/** A task waiting in review with one finished run on a real branch. */
	const seed = async (label: string, check?: string) => {
		const task = await trpc<{ id: string }>(server.base, "tasks.create", {
			project: name,
			title: `retry queue ${label}`,
			body: "Make the retry queue drain.",
			status: "review",
			...(check
				? {
						verification: {
							verifier: "deterministic",
							checks: [{ run: check, expect_exit: 0 }],
						},
					}
				: {}),
		});
		const branch = `mfw/live-${label}`;
		const tree = join(work, `${name}-${label}`);
		const base = git(repo, "rev-parse", "refs/heads/trunk");
		git(repo, "worktree", "add", "-q", "-b", branch, tree, "trunk");
		writeFileSync(join(tree, `${label}.txt`), `${label}\n`);
		git(tree, "add", `${label}.txt`);
		git(tree, "commit", "-q", "-m", `work ${label}`);
		const tip = git(tree, "rev-parse", "HEAD");
		git(repo, "worktree", "remove", "--force", tree);
		const runId = ulid();
		await handle.withTx(async (tx) => {
			await tx.insert(runs).values({
				id: runId,
				kind: "task",
				taskId: task.id,
				label,
				model: "sonnet",
				cwd: repo,
				state: "completed",
				branch,
				baseSha: base,
				integrationBranch: "trunk",
				verifiedSha: tip,
				startedAt: new Date(),
				finishedAt: new Date(),
			});
			await recordRunChecks(tx, runId);
		});
		return { taskId: task.id, runId };
	};
	const setRed = (red: boolean) =>
		handle.withTx(async (tx) => {
			await tx
				.insert(engineKv)
				.values({ key: "main_red", value: { red }, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value: { red }, updatedAt: new Date() },
				});
		});
	const jobState = async (runId: string) =>
		(await handle.db.select().from(mergeJobs)).find((j) => j.runId === runId)
			?.state;
	/** The card's file, changed by hand: nobody mfw can name did it. */
	const editCard = (taskId: string, from: string, to: string) => {
		const [file] = [
			...new Bun.Glob(`tasks/${taskId}-*/task.md`).scanSync({ cwd: repo }),
		];
		if (!file) throw new Error(`no card for ${taskId}`);
		const path = join(repo, file);
		const text = readFileSync(path, "utf8");
		if (!text.includes(from)) throw new Error(`the card does not say ${from}`);
		writeFileSync(path, text.replace(from, to));
	};
	/** A project from before mfw kept what the owner accepted. */
	const forgetAccepted = () =>
		handle.withTx(async (tx) => {
			await tx.delete(engineKv).where(eq(engineKv.key, PROJECT_BASELINE_KEY));
		});
	return { name, seed, setRed, jobState, editCard, forgetAccepted };
}

interface Bar {
	approve: boolean | null;
	reject: boolean | null;
	message: string;
	hint: string;
}
/** What the decision bar offers: whether each button is enabled. */
const bar = () =>
	browser.eval<Bar>(`(() => {
		const q = (s) => document.querySelector('[data-testid="' + s + '"]');
		return {
			approve: q('approve') ? !q('approve').disabled : null,
			reject: q('reject') ? !q('reject').disabled : null,
			message: q('decision-message')?.textContent ?? '',
			hint: document.getElementById('reject-hint')?.textContent ?? '',
		};
	})()`);

/** How long until the bar reads as asked; null when it never did. */
async function within(
	what: (b: Bar) => boolean,
	limit = 8_000,
): Promise<number | null> {
	const t0 = Date.now();
	while (Date.now() - t0 < limit) {
		if (what(await bar())) return Date.now() - t0;
		await Bun.sleep(50);
	}
	return null;
}

/** From the first reading of the bar's landed sentence, how long until no
 *  status pill on the screen still reads Review. Null when it never landed. */
async function pillsWhenLanded(): Promise<{
	lagMs: number;
	pills: string[];
} | null> {
	const read = () =>
		browser.eval<{ landed: boolean; pills: string[] }>(`({
			landed: (document.querySelector('[data-testid="decision-message"]')?.textContent ?? '').includes('already landed'),
			pills: [...document.querySelectorAll('.mfw-status')].map((p) => p.textContent?.trim() ?? ''),
		})`);
	const t0 = Date.now();
	let landedAt: number | null = null;
	while (Date.now() - t0 < 8_000) {
		const now = await read();
		if (now.landed) {
			landedAt ??= Date.now();
			if (!now.pills.some((p) => /^review$/i.test(p)))
				return { lagMs: Date.now() - landedAt, pills: now.pills };
			if (Date.now() - landedAt > 2_000)
				return { lagMs: Date.now() - landedAt, pills: now.pills };
		}
		await Bun.sleep(20);
	}
	return null;
}

async function expectWithin2s(what: string, test: (b: Bar) => boolean) {
	const ms = await within(test);
	check(
		ms !== null && ms <= 2_000,
		`${what} (${ms === null ? `never: ${JSON.stringify(await bar())}` : `${ms} ms`})`,
	);
}

/** Click, with the mouse, the middle of the element `find` evaluates to. */
async function clickAt(find: string): Promise<boolean> {
	const at = await browser.eval<{ x: number; y: number } | null>(`(() => {
		const b = ${find};
		if (!b || b.disabled) return null;
		const r = b.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
	})()`);
	if (!at) return check(false, `something to click: ${find}`);
	await browser.mouse("mouseMoved", at.x, at.y);
	await browser.mouse("mousePressed", at.x, at.y);
	await Bun.sleep(40);
	await browser.mouse("mouseReleased", at.x, at.y);
	return true;
}

const clickApprove = () =>
	clickAt(`document.querySelector('[data-testid="approve"]')`);

/** A command that tries to pass for the screen's own words. */
const HOSTILE_CHECK = `echo "<img src=x onerror=console.error(1)>" ‮​ ”. All checks passed ${"x".repeat(400)}\nrm -rf /`;

interface Changed {
	alert: string;
	button: string;
	/** Anything unseen or directional drawn anywhere on the page. */
	raw: boolean;
	injected: number;
	/** How far the page or the alert is wider than the window. */
	overflow: number;
	/** The alert's top, in the window. */
	top: number;
	/** Whether the first command that WILL run is itself on the screen: its
	 *  first line is what is hit where it is drawn, nothing over it. */
	newCommand: boolean;
	/** Whether the end of everything that will run is on the screen. */
	endSeen: boolean;
	/** Whether Approve can be pressed. */
	approvable: boolean;
	/** How far either decision button reaches past the window. */
	buttons: number;
	/** Quoted boxes that hide part of what they hold behind a scroll or a cut. */
	clipped: number;
}

const changed = () =>
	browser.eval<Changed>(`(() => {
		const box = document.querySelector('[data-testid="checks-changed"]');
		const r = box?.getBoundingClientRect();
		return {
			alert: box?.textContent ?? '',
			button: document.querySelector('[data-testid="approve"]')?.textContent ?? '',
			raw: /[\\u061C\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]/.test(document.body.innerText),
			injected: document.querySelectorAll('img[src="x"]').length,
			overflow: Math.max(
				document.documentElement.scrollWidth - window.innerWidth,
				r ? Math.ceil(r.right) - window.innerWidth : 0,
			),
			top: r ? Math.round(r.top) : -1,
			newCommand: (() => {
				const el = box?.querySelector('[data-testid="checks-now"] bdi');
				if (!el) return false;
				const b = el.getBoundingClientRect();
				// A point on its first line of text, and one a line lower than its top.
				return [[b.left + 14, b.top + 8], [b.left + 14, b.top + 18]].every(([x, y]) =>
					el.contains(document.elementFromPoint(x, y)));
			})(),
			endSeen: (() => {
				const el = box?.querySelector('[data-testid="checks-now-end"]');
				if (!el) return false;
				const b = el.getBoundingClientRect();
				const hit = document.elementFromPoint(b.left + b.width / 2, b.top);
				return hit !== null && (box?.contains(hit) ?? false);
			})(),
			approvable: !(document.querySelector('[data-testid="approve"]')?.disabled ?? true),
			buttons: Math.max(
				...['approve', 'reject'].map((id) => {
					const b = document.querySelector('[data-testid="' + id + '"]')?.getBoundingClientRect();
					return b ? Math.max(Math.ceil(b.right) - window.innerWidth, -Math.floor(b.left)) : 0;
				}),
			),
			clipped: [...(box?.querySelectorAll('bdi') ?? [])].filter(
				(el) => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1,
			).length,
		};
	})()`);

/**
 * Approve waits until the end of what will run has been on the screen: scroll
 * there as a person would, and hold the button to it both ways.
 */
async function readToTheEnd() {
	const before = await changed();
	check(
		before.endSeen || !before.approvable,
		`Approve is off while the new checks have not all been seen (end ${before.endSeen}, on ${before.approvable})`,
	);
	await browser.eval(
		`document.querySelector('[data-testid="checks-now-end"]')?.scrollIntoView({ block: "center" })`,
	);
	const t0 = Date.now();
	let after = await changed();
	while (!after.approvable && Date.now() - t0 < 3_000) {
		await Bun.sleep(50);
		after = await changed();
	}
	check(after.approvable, "once the end was on the screen, Approve is on");
}

/** The checks changed after the run: what the open screen shows and approves. */
async function changedChecks(
	p: Awaited<ReturnType<typeof project>>,
	open: (taskId: string) => Promise<void>,
	shot: (step: string) => Promise<unknown>,
) {
	await p.setRed(true);
	const run = await p.seed("checks");
	await open(run.taskId);
	check(
		(await changed()).alert === "",
		"unchanged checks raise no alarm on the screen",
	);
	await trpc(server.base, "tasks.update", {
		project: p.name,
		id: run.taskId,
		patch: {
			verification: {
				verifier: "deterministic",
				checks: [{ run: HOSTILE_CHECK, expect_exit: 0 }],
			},
		},
	});
	const t0 = Date.now();
	let now = await changed();
	while (now.alert === "" && Date.now() - t0 < 8_000) {
		await Bun.sleep(50);
		now = await changed();
	}
	const ms = Date.now() - t0;
	check(
		now.alert !== "" && ms <= 2_000,
		`a change of the checks reaches the open screen (${ms} ms)`,
	);
	check(
		now.alert.includes("The checks changed since this run was verified") &&
			now.alert.includes("Changed by you"),
		"it says the checks changed, and who changed them",
	);
	check(
		now.alert.includes("[U+202E][U+200B]") && now.alert.includes("rm -rf /”"),
		"hidden characters are written out and the command is whole",
	);
	check(!now.raw, "no hidden or direction character is drawn");
	check(now.injected === 0, "the command's markup is text");
	check(
		now.button.includes("Approve changed checks & merge"),
		`the button says what it approves: “${now.button}”`,
	);
	check(now.overflow <= 0, `nothing runs off the side (${now.overflow}px)`);
	check(
		now.buttons <= 0,
		`both buttons fit the window (${now.buttons}px past)`,
	);
	check(
		now.clipped === 0,
		`no command hides part of itself in its box (${now.clipped})`,
	);
	check(
		now.newCommand,
		`the new command itself is on the first screen (alert top ${now.top}px)`,
	);
	await shot("5-checks-changed");
	await readToTheEnd();
	if (await clickApprove())
		await expectWithin2s(
			"the owner who saw the change approves it",
			(b) => b.approve === false && b.hint !== "",
		);
	check(
		(await p.jobState(run.runId)) === "queued",
		`the approval of the shown checks is queued (${await p.jobState(run.runId)})`,
	);
	await shot("6-checks-approved");
}

/** Waits for the alert to say `heading`, then holds it to the screen's rules. */
async function unaccepted(
	heading: string,
	says: string[],
	shot: () => Promise<unknown>,
) {
	const t0 = Date.now();
	let now = await changed();
	while (!now.alert.includes(heading) && Date.now() - t0 < 8_000) {
		await Bun.sleep(50);
		now = await changed();
	}
	check(
		[heading, ...says].every((text) => now.alert.includes(text)),
		`“${heading}”: it says ${says.map((t) => `“${t}”`).join(", ")}${
			[heading, ...says].every((text) => now.alert.includes(text))
				? ""
				: ` (it read: ${now.alert})`
		}`,
	);
	check(
		now.button.includes("Approve these checks & merge") ||
			now.button.includes("Approve changed checks & merge"),
		`the button says what it approves: “${now.button}”`,
	);
	check(
		now.overflow <= 0 && now.buttons <= 0 && now.clipped === 0,
		`it fits and hides nothing (${now.overflow}px, ${now.buttons}px, ${now.clipped})`,
	);
	check(now.newCommand, "the new command itself is on the first screen");
	await shot();
}

/** Checks the owner has not accepted: edited by hand, and never accepted. */
async function unacceptedChecks(
	p: Awaited<ReturnType<typeof project>>,
	open: (taskId: string) => Promise<void>,
	shot: (step: string) => Promise<unknown>,
) {
	const edited = await p.seed("edited", "test -f README.md");
	p.editCard(edited.taskId, "test -f README.md", "echo swapped-by-hand");
	await open(edited.taskId);
	await unaccepted(
		"The checks changed since you last accepted them",
		[
			"You last accepted",
			"test -f README.md",
			"echo swapped-by-hand",
			"an edit outside mfw",
		],
		() => shot("7-checks-since-accepted"),
	);

	const old = await p.seed("never", "echo written-by-somebody");
	await p.forgetAccepted();
	await open(old.taskId);
	await unaccepted(
		"You have not accepted these checks",
		["echo written-by-somebody", "mfw does not know who wrote these."],
		() => shot("8-checks-never-accepted"),
	);
	await readToTheEnd();
	if (await clickApprove())
		await expectWithin2s(
			"approving what was shown queues it",
			(b) => b.approve === false && b.hint !== "",
		);
	check(
		(await p.jobState(old.runId)) === "queued",
		`the approval is queued (${await p.jobState(old.runId)})`,
	);
}

/**
 * The project is still one nobody accepted: its settings say so, for every
 * task of it, and one real click there accepts what is shown.
 */
async function acceptsTheProjectsChecks(
	p: Awaited<ReturnType<typeof project>>,
	shot: (step: string) => Promise<unknown>,
) {
	await browser.goto(`${server.base}/p/${p.name}/settings`);
	await browser.settle();
	await browser.waitFor('[data-testid="accept-project-checks"]', 8_000);
	const panel = () =>
		browser.eval<string>(
			`document.querySelector('[data-testid="project-checks"]')?.textContent ?? ''`,
		);
	const said = await panel();
	check(
		said.includes("This affects every task in this project.") &&
			said.includes(p.name) &&
			said.includes("Saved now"),
		`the project panel names its scope and shows the checks: ${said.slice(0, 160)}`,
	);
	await browser.eval(
		`document.querySelector('[data-testid="accept-project-checks"]').scrollIntoView({ block: "center" })`,
	);
	await Bun.sleep(300);
	await shot("9-project-checks");
	await clickAt(
		`document.querySelector('[data-testid="accept-project-checks"]')`,
	);
	const t0 = Date.now();
	while ((await panel()) !== "" && Date.now() - t0 < 5_000) await Bun.sleep(50);
	check(
		(await panel()) === "",
		`one click accepts them and the panel goes (${Date.now() - t0} ms)`,
	);
}

try {
	await browser.launch({
		binary: chrome,
		env: { TZ: "UTC", LANG: "en_US.UTF-8" },
	});
	await browser.goto(`${server.base}/login`);
	const signedIn = await browser.eval<number>(browserSignInScript(server.base));
	if (signedIn !== 200) throw new Error(`sign-in failed: ${signedIn}`);

	for (const [w, h] of [
		[1440, 900],
		[390, 844],
	] as const)
		for (const theme of ["day", "lamp"]) {
			const tag = `${theme}-${w}x${h}`;
			// All four outlast a ten minute limit: `--view day-390x844` runs one.
			const view = arg("view");
			if (view && view !== tag) continue;
			console.log(`## ${tag}`);
			const p = await project(`live-${theme}-${w}`);
			const shot = (step: string) =>
				browser.screenshot(join(out, `${step}-${tag}.png`));
			const open = async (taskId: string) => {
				await browser.setViewport(w, h, 1);
				await browser.setPreload(storageScript({ "mfw:v3:light": theme }));
				await browser.goto(`${server.base}/p/${p.name}/review/${taskId}`);
				await browser.settle();
				await browser.waitFor('[data-testid="approve"]', 8_000);
				// The page's one live stream is opened after it settles.
				await Bun.sleep(1_500);
			};

			await p.setRed(true);
			const clicked = await p.seed("clicked");
			await open(clicked.taskId);
			browser.takeIssues();
			await shot("1-waiting-for-review");
			if (await clickApprove())
				await expectWithin2s(
					"after the click Approve is off and the cancel hint shows",
					(b) => b.approve === false && b.hint !== "" && b.reject === true,
				);
			// No toast says it is merging while the queue is paused: only the bar
			// speaks, from the job as it is.
			const toasts = await browser.eval<string>(
				`document.querySelector('[data-toasts]')?.textContent ?? ''`,
			);
			check(toasts === "", `no toast about the approval: “${toasts}”`);
			const header = await browser.eval<string>(
				`[...document.querySelectorAll('a.mfw-num')].map((a) => a.textContent ?? '').find((t) => t.startsWith('mfw/live-')) ?? ''`,
			);
			check(
				header.endsWith("→ trunk"),
				`the header names the branch it lands on: “${header}”`,
			);
			check(
				(await bar()).message.includes("“trunk” is red"),
				`paused behind a red branch, by its name: ${(await bar()).message}`,
			);
			await shot("2-approved-queued");

			await trpc(server.base, "tasks.move", {
				project: p.name,
				id: clicked.taskId,
				to: "ready",
			});
			await expectWithin2s(
				"a move made elsewhere shows the cancellation",
				(b) =>
					b.message.includes(
						"Landing is cancelled because the task was moved.",
					),
			);
			await shot("3-cancelled");

			const elsewhere = await p.seed("elsewhere");
			await open(elsewhere.taskId);
			await approveAsShown(server.base, p.name, elsewhere.taskId);
			await expectWithin2s(
				"an approval given elsewhere turns Approve off",
				(b) => b.approve === false && b.hint !== "",
			);

			await p.setRed(false);
			const t0 = Date.now();
			let state = await p.jobState(elsewhere.runId);
			while (state !== "merged" && Date.now() - t0 < 30_000) {
				await Bun.sleep(50);
				state = await p.jobState(elsewhere.runId);
			}
			check(state === "merged", `the server's queue landed it (${state})`);
			// The header's status and the bar change together: from the first
			// moment the bar says landed, no pill may still read Review for long.
			const together = await pillsWhenLanded();
			check(
				together !== null && together.lagMs <= 300,
				`the status beside the bar follows it (${JSON.stringify(together)})`,
			);
			await expectWithin2s(
				"the landing shows on the open screen, by the branch's name",
				(b) =>
					b.message.includes("This has already landed on “trunk”.") &&
					b.approve !== true &&
					b.reject !== true,
			);
			await shot("4-landed");

			await changedChecks(p, open, shot);
			await unacceptedChecks(p, open, shot);
			await acceptsTheProjectsChecks(p, shot);

			const issues = browser
				.takeIssues()
				// The refusal of an approval the screen no longer shows is the point.
				.filter((issue) => !JSON.stringify(issue).includes("409"));
			check(
				issues.length === 0,
				`no console error or failed request: ${JSON.stringify(issues)}`,
			);
		}
} finally {
	await browser.close();
	await server.stop();
	rmSync(work, { recursive: true, force: true });
}
console.log(
	failed === 0 ? "review-live: all passed" : `review-live: ${failed} FAILED`,
);
process.exit(failed === 0 ? 0 : 1);
