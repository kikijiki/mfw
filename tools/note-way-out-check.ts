/**
 * A set-aside note is counted nowhere, and
 * a note whose approval is refused always has a way out, in a real browser on
 * the built app, with real mouse input. An environment note with a short commit
 * (the host refuses to record an approval of it) is put on a desk and:
 *
 *  - approving it says why, in the host's words, and the note stays;
 *  - "Keep refusing" clears it and the receipt says it was not written down;
 *  - on a second one, "Not now" takes it off the desk with nothing answered,
 *    a line on the desk leads to it in the Notes, marked set aside; opened from
 *    there it can be set aside again, and declined.
 *
 * At 1440x900 (a button) and 390x844 (hold to approve: a tap, then Confirm),
 * by day and by the Lamp. A 400 from the refused approval is expected; any
 * other console error or failed request fails the check.
 *
 *   MFW_BASE_PATH=/ bun run build   (in apps/start)
 *   bun run tools/note-way-out-check.ts --chrome PATH [--out DIR]
 *
 * Everything runs in a throwaway home.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PLAIN } from "../packages/daemon/src/lead/plain-errors.ts";
import { openProjectDb } from "../packages/db/src/client.ts";
import { brainActions } from "../packages/db/src/schema.ts";
import { storageScript } from "./screenshots/browser.ts";
import { ChromeBrowser } from "./screenshots/chrome.ts";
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
	console.error("usage: bun run tools/note-way-out-check.ts --chrome PATH");
	process.exit(2);
}
const ROOT = resolve(import.meta.dir, "..");
const out = resolve(arg("out") ?? join(ROOT, ".work", "note-way-out"));
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "note-way-out-run-"));
const home = join(work, "mfw-home");
mkdirSync(home, { recursive: true });

const which = (cmd: string) => {
	const path = Bun.which(cmd);
	return path ? dirname(path) : "";
};

let failed = 0;
/** Numbers the photographs taken where a button was missing. */
let failures = 0;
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

async function desk(name: string) {
	const repo = join(work, name);
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) =>
		spawnSync("git", [
			"-C",
			repo,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.com",
			...args,
		]);
	git("init", "-q", "-b", "main");
	writeFileSync(join(repo, "README.md"), "x\n");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	await trpc(server.base, "system.addProject", {
		name,
		root: repo,
		integrationBranch: "main",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
	const db = await openProjectDb(join(repo, ".mfw"));
	return async (id: string) => {
		await db.db.insert(brainActions).values({
			id,
			idemKey: id,
			sessionId: "dev-env",
			turnRunId: "t",
			tool: "env_allow",
			args: {
				project: name,
				commit: "5e1d0c4a9b3f1c27",
				source: "mise",
				files: [],
				configHash: "x",
			},
			status: "held",
			effects: null,
			createdAt: new Date(),
		});
	};
}

interface Note {
	requestId?: string;
	deferred?: boolean;
	attention: string;
}
const notes = async (project: string) =>
	(
		await trpc<{ items: (Note & { project: string })[] }>(
			server.base,
			"inbox.list",
			undefined,
			"query",
		)
	).items.filter((i) => i.project === project);

/** Click the first visible button with exactly these words, with the mouse, at its middle. */
async function press(words: string, within = "body"): Promise<boolean> {
	const find = `(() => {
		const b = [...document.querySelectorAll(${JSON.stringify(within)} + ' button')]
			.find((e) => e.textContent.trim() === ${JSON.stringify(words)} && e.getClientRects().length > 0);
		if (!b) return null;
		b.scrollIntoView({ block: 'center' });
		const r = b.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
	})()`;
	const t0 = Date.now();
	while (Date.now() - t0 < 6_000) {
		const first = await browser.eval<{ x: number; y: number } | null>(find);
		if (first) {
			await Bun.sleep(350);
			const at = await browser.eval<{ x: number; y: number } | null>(find);
			if (!at) continue;
			await browser.mouse("mouseMoved", at.x, at.y);
			await browser.mouse("mousePressed", at.x, at.y);
			await Bun.sleep(40);
			await browser.mouse("mouseReleased", at.x, at.y);
			await Bun.sleep(300);
			return true;
		}
		await Bun.sleep(150);
	}
	failures += 1;
	await browser.screenshot(join(out, `failure-${failures}.png`));
	const seen = await browser.eval<string>(
		`location.pathname + ' :: ' + document.body.innerText.slice(0, 600).replace(/\\s+/g, ' ')`,
	);
	return check(false, `no button "${words}" on ${seen}`);
}

const text = (selector: string) =>
	browser.eval<string>(
		`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent).join(' | ')`,
	);

async function until(what: () => Promise<boolean>): Promise<boolean> {
	const t0 = Date.now();
	while (Date.now() - t0 < 8_000) {
		if (await what()) return true;
		await Bun.sleep(200);
	}
	return false;
}

const noteGone = () =>
	until(
		async () =>
			(await browser.eval<number>(
				`document.querySelectorAll('.dk-note').length`,
			)) === 0,
	);

const RECEIPT_UNWRITTEN =
	"Declined. I couldn’t write it down. Runs here stay refused until you allow an environment from the terminal (mfw env allow).";

/** Go somewhere the way an owner does: by a link on the page, with no reload. */
async function follow(selector: string): Promise<void> {
	const there = await browser.waitFor(selector, 8_000);
	if (!check(there, `a link ${selector}`)) return;
	await browser.eval(
		`(() => { document.querySelector(${JSON.stringify(selector)}).click(); return 1; })()`,
	);
	await browser.settle(400, 5_000);
}

/** Words that say something waits for the owner, wherever the desk could say them. */
const WAITING_WORDS =
	/(is|are) waiting|waits? for you|waiting for you|for you\b|question for you|from you, whenever/i;
const saysWaiting = (words: string) =>
	WAITING_WORDS.test(words.replace(/Nothing (is waiting|waits for you)/g, ""));

/** With the only note set aside, nothing the daemon serves counts it. */
async function daemonCountsNone(name: string): Promise<void> {
	const read = <T>(procedure: string, input?: unknown) =>
		trpc<T>(server.base, procedure, input, "query");
	const inbox = await read<{ counts: { total: number }; items: Note[] }>(
		"inbox.list",
	);
	check(
		inbox.counts.total === 0 && inbox.items.length === 1,
		`inbox totals: ${JSON.stringify(inbox.counts)} with ${inbox.items.length} listed`,
	);
	const glance = await read<{
		counts: { needsYou: number; heldBack: number };
		presence: { actItems: number };
		note: unknown;
		narration: { spans: { text: string }[] };
	}>("lead.glance", { project: name, tzOffsetMinutes: 0 });
	const narration = glance.narration.spans.map((s) => s.text).join("");
	check(
		glance.counts.needsYou === 0 &&
			glance.counts.heldBack === 0 &&
			glance.presence.actItems === 0 &&
			glance.note === null,
		`lead.glance counts: ${JSON.stringify(glance.counts)}`,
	);
	check(
		!saysWaiting(narration) && !/need.*from you/i.test(narration),
		`lead.glance narration: ${narration}`,
	);
	const headlines =
		await read<{ project: string; needsYou: number }[]>("inbox.headlines");
	check(
		headlines.find((h) => h.project === name)?.needsYou === 0,
		"the headline does not count it",
	);
	const summaries =
		await read<{ project: string; needsYou: number }[]>("projects.summary");
	check(
		summaries.find((s) => s.project === name)?.needsYou === 0,
		"the project summary does not count it",
	);
}

/** What the page itself shows and reads out about waiting, outside the notes sheet. */
const screenCounts = () =>
	browser.eval<{
		pile: string;
		title: string;
		ring: number;
		said: string;
	}>(`(() => ({
		pile: document.querySelector('.dk-pile')?.textContent ?? '',
		title: document.title,
		ring: document.querySelectorAll('.dk-miniface[data-s="waiting"]').length,
		said: [...document.querySelectorAll('.dk-desktab, .dk-peekstrip, .dk-lead__text, .dk-narr, .dk-slips, .dk-lead__held--plain')]
			.map((e) => e.textContent).join(' | '),
	}))()`);

async function screenCountsNone(where: string): Promise<void> {
	await until(async () => (await screenCounts()).pile === "");
	const c = await screenCounts();
	check(
		c.pile === "" && !/^\(\d+\)/.test(c.title) && c.ring === 0,
		`${where}: no pile, no number in the tab title, no waiting ring (${JSON.stringify([c.pile, c.title, c.ring])})`,
	);
	check(!saysWaiting(c.said), `${where}: no words say it waits: ${c.said}`);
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
			const name = `way-${theme}-${w}`;
			console.log(`## ${tag}`);
			const put = await desk(name);
			const shot = (step: string) =>
				browser.screenshot(join(out, `${step}-${tag}.png`));
			const open = async () => {
				await browser.setViewport(w, h, 1);
				await browser.setPreload(storageScript({ "mfw:v3:light": theme }));
				await browser.goto(`${server.base}/p/${name}`);
				await browser.settle();
				await browser.waitFor(".dk-note", 8_000);
			};

			await put(`A-${tag}`);
			await open();
			browser.takeIssues();
			await shot("1-note");
			await press("Allow this environment", ".dk-note");
			// On a phone the button is held; a tap offers Confirm instead.
			if (w < 800) {
				await shot("2-hint");
				await press("Confirm", ".dk-note");
			}
			const said = await until(
				async () => (await text(".dk-note__error")) !== "",
			);
			check(
				said && (await text(".dk-note__error")) === PLAIN.cardIncomplete,
				`approval refused in the host's words: ${await text(".dk-note__error")}`,
			);
			await shot("3-refused");
			await press("Keep refusing", ".dk-note");
			check(await noteGone(), "Keep refusing clears the note");
			check(
				(await text(".dk-receipt")).includes(RECEIPT_UNWRITTEN),
				`the receipt says it was not written down: ${await text(".dk-receipt")}`,
			);
			check(
				(await notes(name)).length === 0,
				"the daemon holds no note any more",
			);
			await shot("4-declined");

			await put(`B-${tag}`);
			await open();
			await press("Not now", ".dk-note");
			check(await noteGone(), "Not now takes the note off the desk");
			const [aside] = await notes(name);
			check(
				aside?.deferred === true && aside.attention === "know",
				"the daemon lists it as set aside",
			);
			await daemonCountsNone(name);
			await screenCountsNone("the desk");
			await shot("5-set-aside");
			await press("You set one note aside. Show it");
			check(
				(await text(".dk-nsheet__tag")) === "set aside",
				`the notes mark it: ${await text(".dk-nsheet__tag")}`,
			);
			const sheet = await browser.eval<string>(
				`document.querySelector('[role="dialog"]')?.textContent ?? ''`,
			);
			check(
				sheet.includes("Nothing is waiting") &&
					sheet.includes("Nothing needs a decision from you right now.") &&
					!saysWaiting(sheet) &&
					!sheet.includes("needs a decision from you, on every desk"),
				`the sheet's heading counts nothing: ${sheet}`,
			);
			check(
				(await text('[role="dialog"] h3')) === "Set aside" &&
					sheet.includes(
						"Bring one back to count it with your other notes again",
					),
				`its own section says how to bring it back: ${await text('[role="dialog"] h3')}`,
			);
			await shot("6-notes");
			await press("Close the notes");
			await follow("a.dk-desktab--home");
			// The room is read once it is there: its desks listed.
			check(
				await browser.waitFor(".dk-slips li", 10_000),
				"the room lists the desks",
			);
			await screenCountsNone("home");
			check(
				(await text(".dk-lead__text")).includes("Nothing waits for you"),
				`the room says so: ${await text(".dk-lead__text")}`,
			);
			await shot("7-home");
			await follow(`.dk-slips a[href$="/p/${name}"]`);
			// On a phone a desk's link opens its screen over the conversation.
			if (w < 800) await follow(".dk-screen__strip");
			await browser.waitFor(".dk-lead__held", 10_000);
			await press("You set one note aside. Show it");
			await press("Bring back", ".dk-nsheet__row");
			check(
				await browser.waitFor(".dk-note", 6_000),
				"brought back from the notes, it is on the desk",
			);
			check(
				(await text(".dk-receipt")).includes(
					"Brought back. It is waiting for you again.",
				),
				`and the desk says so: ${await text(".dk-receipt")}`,
			);
			const [back] = await notes(name);
			check(
				back !== undefined && !back.deferred && back.attention === "act",
				"the daemon counts it as waiting again",
			);
			await shot("7b-brought-back");
			await press("Not now", ".dk-note");
			check(
				await noteGone(),
				"set aside again, it leaves although it was chosen from the notes",
			);
			await press("You set one note aside. Show it");
			await press("Bring back", ".dk-nsheet__row");
			await browser.waitFor(".dk-note", 6_000);
			await press("Keep refusing", ".dk-note");
			check(await noteGone(), "it can still be declined");
			check((await notes(name)).length === 0, "and is then gone");
			for (const i of browser.takeIssues()) {
				const expected =
					i.text.includes("brain.resolveDecision") && i.text.includes("400");
				if (!expected) check(false, `${i.kind}: ${i.text}`);
			}
		}
} finally {
	await browser.close();
	await server.stop();
	rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `${failed} check(s) FAILED` : "all checks passed");
console.log(`screenshots: ${out}`);
process.exit(failed ? 1 : 0);
