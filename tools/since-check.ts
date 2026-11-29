/**
 * The since screen and the server's seen cursor, in two real browsers.
 *
 * The built app runs in a throwaway home with a real project. Two headless
 * Chromes, each its own profile and each signed in as the owner (two devices of
 * one person), open the desk:
 *
 *  1. an old per-device marker in one browser's localStorage is imported ONCE
 *     (the server had no cursor) and its key deleted;
 *  2. opening the since screen only reads: the cursor stays where it was;
 *  3. real mouse input on "I'm caught up" in one browser moves the server
 *     cursor to the newest event and the button says "Caught up";
 *  4. the OTHER browser, without touching anything, re-reads: its story becomes
 *     "Nothing since you left." and its "you left here" line moves to now;
 *  5. the cursor never moves backwards (a stale mark changes nothing) and a
 *     seq beyond the newest event is a 400.
 *
 *   bun run tools/since-check.ts   (after `MFW_BASE_PATH=/ bun run build` in apps/start)
 *
 * `--chrome PATH` names the browser (default: `google-chrome` on PATH).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { ulid } from "@mfw/db/ids";
import { sessions } from "@mfw/db/schema";
import { storageScript } from "./screenshots/browser.ts";
import { ChromeBrowser } from "./screenshots/chrome.ts";
import {
	browserSignInScript,
	freePort,
	startDevServer,
	TrpcError,
	trpc,
} from "./screenshots/server.ts";

const ROOT = resolve(import.meta.dir, "..");
mkdirSync(join(ROOT, ".work"), { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "since-check-"));
const home = join(work, "mfw-home");
const repo = join(work, "repo");
mkdirSync(home, { recursive: true });
mkdirSync(repo, { recursive: true });

const arg = process.argv.indexOf("--chrome");
const chrome =
	arg > 0
		? (process.argv[arg + 1] as string)
		: spawnSync("sh", ["-c", "command -v google-chrome"], {
				encoding: "utf8",
			}).stdout.trim();
if (!chrome) throw new Error("no Chrome: pass --chrome PATH");

const git = (...args: string[]) =>
	spawnSync(
		"git",
		[
			"-C",
			repo,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.com",
			...args,
		],
		{ encoding: "utf8" },
	);
git("init", "-q", "-b", "main");
writeFileSync(join(repo, "README.md"), "x\n");
git("add", ".");
git("commit", "-q", "-m", "init");

let failed = 0;
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed++;
};

const NAME = "since-check";
const OLD_KEY = `mfw:v2:history:seen:${NAME}`;

const port = await freePort();
const server = await startDevServer({
	appDir: join(ROOT, "apps", "start"),
	port,
	built: true,
	logFile: join(work, "server.log"),
	env: { MFW_HOME: home, HOME: work, TZ: "UTC" },
});
const browsers: ChromeBrowser[] = [];

async function device(storage: Record<string, string> = {}) {
	const b = new ChromeBrowser();
	browsers.push(b);
	await b.launch({ binary: chrome, env: { TZ: "UTC", LANG: "en_US.UTF-8" } });
	await b.goto(`${server.base}/login`);
	const status = await b.eval<number>(browserSignInScript(server.base));
	if (status !== 200) throw new Error(`sign-in failed: HTTP ${status}`);
	await b.setViewport(1440, 900, 1);
	if (Object.keys(storage).length > 0)
		await b.setPreload(storageScript(storage));
	return b;
}

/** A real click: the mouse goes where the element is, through the browser's input pipeline. */
async function click(b: ChromeBrowser, selector: string): Promise<boolean> {
	const at = await b.eval<{ x: number; y: number } | null>(`(() => {
		const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => {
			const r = e.getBoundingClientRect();
			return r.width > 0 && r.height > 0;
		});
		if (!el) return null;
		el.scrollIntoView({ block: "center" });
		const r = el.getBoundingClientRect();
		return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
	})()`);
	if (!at) return false;
	await b.mouse("mouseMoved", at.x, at.y);
	await b.mouse("mousePressed", at.x, at.y);
	await b.mouse("mouseReleased", at.x, at.y);
	return true;
}

const text = (b: ChromeBrowser, selector: string) =>
	b.eval<string>(
		`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ""`,
	);

async function until(
	what: string,
	test: () => Promise<boolean>,
	ms = 30_000,
): Promise<boolean> {
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		if (await test().catch(() => false)) return true;
		await Bun.sleep(250);
	}
	console.log(`     (gave up waiting for: ${what})`);
	return false;
}

const seen = () =>
	trpc<{ seq: number; at: number | null; latestSeq: number }>(
		server.base,
		"lead.seen",
		{ project: NAME },
		"query",
	);

try {
	await trpc(server.base, "system.addProject", {
		name: NAME,
		root: repo,
		integrationBranch: "main",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
	// Real host events: every task created and moved is an audit record.
	const ids: string[] = [];
	for (const title of [
		"Retry queue",
		"Backoff policy",
		"Dead letters",
		"Metrics",
	]) {
		const t = await trpc<{ id: string }>(server.base, "tasks.create", {
			project: NAME,
			title,
		});
		ids.push(t.id);
	}
	for (const id of ids.slice(0, 2)) {
		await trpc(server.base, "tasks.move", { project: NAME, id, to: "ready" });
	}
	await Bun.sleep(500);
	const start = await seen();
	check(start.seq === 0, `no cursor to begin with (seq ${start.seq})`);
	check(
		start.latestSeq >= 4,
		`the host recorded events (latest ${start.latestSeq})`,
	);
	const old = 2;

	// 1. an old per-device marker is imported once, then its key is deleted.
	const bob = await device({ [OLD_KEY]: String(old) });
	await bob.goto(`${server.base}/p/${NAME}`);
	check(
		await until("the desk's narration", () => bob.waitFor(".dk-narr", 20_000)),
		"device B: the desk opens",
	);
	check(
		await until(
			"the old marker imported",
			async () => (await seen()).seq === old,
		),
		`device B: the old marker (${old}) became the server's cursor`,
	);
	check(
		await until(
			"the old key deleted",
			async () =>
				(await bob.eval<string | null>(
					`localStorage.getItem(${JSON.stringify(OLD_KEY)})`,
				)) === null,
			10_000,
		),
		"device B: the old localStorage key is deleted",
	);
	check(
		await until("you left here", () => bob.waitFor(".dk-leftmark", 15_000)),
		"device B: the conversation shows 'you left here' from the server cursor",
	);
	await bob.goto(`${server.base}/p/${NAME}`);
	await bob.settle(600, 10_000);
	check(
		(await seen()).seq === old,
		"a second load imports nothing more (the cursor is the same)",
	);

	// 2. opening the since screen only reads.
	const alice = await device();
	await alice.goto(`${server.base}/p/${NAME}/since`);
	await bob.goto(`${server.base}/p/${NAME}/since`);
	for (const [who, b] of [
		["A", alice],
		["B", bob],
	] as const) {
		check(
			await until("moments", () => b.waitFor(".dk-since__moment", 25_000)),
			`device ${who}: the since screen shows its moments`,
		);
	}
	const marked = (await seen()).seq;
	await Bun.sleep(4_000);
	check(
		(await seen()).seq === marked && marked === old,
		`opening the screen and glancing at the desk did not move the cursor (still ${marked})`,
	);
	const story = await text(alice, ".dk-since__moments");
	check(
		/\d\d:\d\d/.test(story) && /you left here/.test(story),
		"device A: times, and where the story starts",
	);
	check(
		(await alice.eval<boolean>(
			`!!document.querySelector('.dk-claim[data-claim="host-observed"]')`,
		)) === true,
		"device A: the host's claims are drawn with the seen mark",
	);

	// 3. a real click on "I'm caught up" in A.
	const before = await seen();
	// B is watched from the moment of the click, in parallel: the live signal must reach it long before the 15 s poll could.
	const pressedAt = Date.now();
	const bobSees = until(
		"B's story is empty",
		async () =>
			(await text(bob, ".dk-empty")).includes("Nothing since you left."),
		20_000,
	).then((ok) => ({ ok, ms: Date.now() - pressedAt }));
	check(
		await click(alice, ".dk-since__actions .dk-btn[data-variant=primary]"),
		"device A: pressed 'I'm caught up' with the mouse",
	);
	check(
		await until(
			"the server cursor moved",
			async () => (await seen()).seq === before.latestSeq,
			10_000,
		),
		`the server cursor is at the newest event (${before.latestSeq})`,
	);
	check(
		await until(
			"button says Caught up",
			async () =>
				(
					await text(alice, ".dk-since__actions .dk-btn[data-variant=primary]")
				).trim() === "Caught up",
			10_000,
		),
		"device A: the button says 'Caught up' at once, and the story it just read stays",
	);
	check(
		(await alice.eval<number>(
			`document.querySelectorAll('.dk-since__moment').length`,
		)) > 0,
		"device A: the story it just read is still on screen",
	);

	// 4. B, untouched, re-reads on its own: live, not by the poll.
	const seenByBob = await bobSees;
	check(
		seenByBob.ok,
		"device B (not touched): its story became 'Nothing since you left.'",
	);
	check(
		seenByBob.ms < 2_500,
		`device B heard it live, in ${seenByBob.ms} ms (under 2500, far inside the 15 s poll)`,
	);
	// the marker line sits in the desk's conversation: the screen and the lead's side agree
	const mark = await text(bob, ".dk-leftmark");
	check(
		/you left here, today \d\d:\d\d/.test(mark),
		`device B: the 'you left here' line moved to now (${mark.trim()})`,
	);
	const aliceMark = await text(alice, ".dk-leftmark");
	check(
		/you left here, today \d\d:\d\d/.test(aliceMark),
		`device A: the same line (${aliceMark.trim()})`,
	);

	// 5. never backwards, never beyond.
	const now = await seen();
	const stale = await trpc<{ seq: number; moved: boolean }>(
		server.base,
		"lead.markSeen",
		{
			project: NAME,
			seq: 1,
		},
	);
	check(
		stale.seq === now.seq && !stale.moved,
		`a stale mark (1) leaves the cursor at ${now.seq}`,
	);
	let code = "";
	try {
		await trpc(server.base, "lead.markSeen", {
			project: NAME,
			seq: now.latestSeq + 5,
		});
	} catch (e) {
		code = e instanceof TrpcError ? e.message : String(e);
	}
	check(
		code !== "",
		`a seq beyond the newest event is refused (${code.slice(0, 60)})`,
	);
	check((await seen()).seq === now.seq, "and the cursor stayed");

	// 6. Back and Forward, and a deep link, with real input.
	const here = () => bob.eval<string>("location.pathname");
	await bob.goto(`${server.base}/p/${NAME}/since`);
	check(
		await until("deep link draws the since screen", () =>
			bob.waitFor(".dk-since", 20_000),
		),
		"a deep link to /p/<project>/since opens the since screen",
	);
	check(
		(await text(bob, '[role="tab"][aria-selected="true"]')).trim() ===
			"Since you left",
		"the folder tab that is lit is Since you left",
	);
	// The row stays unseen until it has measured what fits: a click before
	// that lands on what is under it.
	check(
		await until("the tab row is measured", () =>
			bob.eval<boolean>(
				`!document.querySelector('.dk-screen__tabs .dk-tabrow[data-measured="false"]')`,
			),
		),
		"the folder tabs are drawn",
	);
	check(
		await click(bob, '.dk-screen__tabs [role="tab"]:nth-child(1)'),
		"clicked the Plan tab with the mouse",
	);
	check(
		await until(
			"plan url",
			async () => (await here()) === `/p/${NAME}`,
			10_000,
		),
		"the URL is the plan's",
	);
	await bob.key(["Alt", "ArrowLeft"]);
	check(
		(await until(
			"back at since",
			async () => (await here()) === `/p/${NAME}/since`,
			10_000,
		)) && (await bob.waitFor(".dk-since", 10_000)),
		"Alt+Left returns to the since screen",
	);
	await bob.eval("history.forward()");
	check(
		await until(
			"forward to plan",
			async () => (await here()) === `/p/${NAME}`,
			10_000,
		),
		"the browser's Forward goes to the plan again",
	);
	await bob.eval("history.back()");
	check(
		(await until(
			"back again",
			async () => (await here()) === `/p/${NAME}/since`,
			10_000,
		)) && (await bob.waitFor(".dk-since", 10_000)),
		"the browser's Back returns to the since screen",
	);
	check((await seen()).seq === now.seq, "none of that moved the cursor");

	// 7. the room's Home with an open escalation.
	const db = await openProjectDb(join(repo, ".mfw"));
	await db.db.insert(sessions).values({
		id: ulid(),
		source: "blocked",
		sourceKey: "since-check-hostile",
		title: 'Stuck: <img src=x onerror="window.__pwned=1"> \u201cdone\u201d',
		context: "brief",
		createdAt: new Date(),
	});
	db.close();
	await bob.goto(`${server.base}/`);
	check(
		await until("escalations", () =>
			bob.waitFor('section[aria-label="Escalations"]', 25_000),
		),
		"the room's Home shows the open escalation",
	);
	check(
		(await text(bob, 'section[aria-label="Escalations"]')).includes(
			"<img src=x",
		),
		"its hostile title is shown as text, not run",
	);
	check(
		(await bob.eval<boolean>("window.__pwned === undefined")) &&
			(await bob.eval<number>(
				`document.querySelectorAll('section[aria-label="Escalations"] img').length`,
			)) === 0,
		"no element came out of the title and no handler ran",
	);
	check(
		(await text(bob, ".dk-scaffold__stamp")).includes("Old view"),
		"it is stamped as the temporary old view",
	);

	// 8. a phone: the deep link opens the sheet; touch, and the keyboard's smaller view.
	for (const title of ["Late one", "Later one"])
		await trpc(server.base, "tasks.create", { project: NAME, title });
	const phone = await device();
	await phone.setViewport(390, 844, 2);
	await phone.goto(`${server.base}/p/${NAME}/since`);
	check(
		await until(
			"phone sheet",
			async () =>
				(await phone.eval<boolean>(
					`document.querySelector('.dk-screen')?.getAttribute('data-open') === 'true'`,
				)) && (await phone.waitFor(".dk-since__moment", 500)),
			25_000,
		),
		"phone: the since screen opens as a sheet from a deep link, with its moments",
	);
	const tapAt = async (selector: string) => {
		const at = await phone.eval<{ x: number; y: number } | null>(`(() => {
			const el = document.querySelector(${JSON.stringify(selector)});
			if (!el) return null;
			el.scrollIntoView({ block: "center" });
			const r = el.getBoundingClientRect();
			return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		})()`);
		if (!at) return false;
		await phone.touch("touchStart", at.x, at.y);
		await phone.touch("touchEnd", at.x, at.y);
		return true;
	};
	// the keyboard is up: the view is 336 px shorter; the button must still be reachable
	await phone.setViewport(390, 508, 2);
	await phone.settle(500, 5_000);
	const reach = await phone.eval<{
		top: number;
		bottom: number;
		h: number;
	} | null>(`(() => {
		const el = document.querySelector('.dk-since__actions .dk-btn[data-variant=primary]');
		if (!el) return null;
		el.scrollIntoView({ block: "center" });
		const r = el.getBoundingClientRect();
		return { top: r.top, bottom: r.bottom, h: window.innerHeight };
	})()`);
	check(
		reach !== null &&
			reach.top >= 0 &&
			reach.bottom <= reach.h + 1 &&
			reach.h < 600,
		`phone with a 508 px view: "I'm caught up" scrolls fully into view (${reach?.top.toFixed(0)}..${reach?.bottom.toFixed(0)} of ${reach?.h})`,
	);
	const target = await phone.eval<number>(
		`document.querySelector('.dk-since__actions .dk-btn[data-variant=primary]')?.getBoundingClientRect().height ?? 0`,
	);
	check(
		target >= 40,
		`phone: the button is a comfortable touch target (${target.toFixed(0)} px high)`,
	);
	const phoneBefore = await seen();
	check(
		await tapAt(".dk-since__actions .dk-btn[data-variant=primary]"),
		"phone: tapped 'I'm caught up' with a real touch",
	);
	check(
		await until(
			"phone mark",
			async () => (await seen()).seq === phoneBefore.latestSeq,
			10_000,
		),
		"phone: the touch moved the server cursor to the newest event",
	);
	check(
		await until(
			"phone says Caught up",
			async () =>
				(await text(phone, ".dk-since__status")).includes("start from here"),
			8_000,
		),
		"phone: the screen says so in place",
	);
	// and the desk on the desktop saw it live
	await phone.setViewport(390, 844, 2);

	// console and network
	for (const [who, b] of [
		["A", alice],
		["B", bob],
		["phone", phone],
	] as const) {
		const issues = b
			.takeIssues()
			.filter((i) => i.kind !== "console" || !/favicon/.test(i.text));
		check(
			issues.length === 0,
			`device ${who}: no console error, failed request or exception${
				issues.length
					? ` — ${issues
							.map((i) => i.text)
							.slice(0, 3)
							.join(" | ")}`
					: ""
			}`,
		);
	}
} finally {
	for (const b of browsers) await b.close().catch(() => {});
	await server.stop();
	rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
