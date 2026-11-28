/**
 * A card whose title is one unbroken word of 100 characters, in a real browser
 * against the built app, at 1440 and 390: wherever the title is drawn, every
 * line of it must be inside the window and inside every box that clips it, so
 * neither its end nor the closing quotation mark is cut off.
 *
 * The plan, the task's page and the conversation are reached for real. A note,
 * a note slip, a quotation and a line of Home need an agent to exist, so their
 * markup (the components' own class names) is put into the real page, under the
 * real stylesheet.
 *
 *   bun run tools/long-word-check.ts [--chrome PATH] [--app DIR] [--out DIR]
 *
 * after `MFW_BASE_PATH=/ bun run build` in apps/start.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ChromeBrowser } from "./screenshots/chrome.ts";
import {
	browserSignInScript,
	freePort,
	startDevServer,
	trpc,
} from "./screenshots/server.ts";

const ROOT = resolve(import.meta.dir, "..");
const option = (name: string) => {
	const i = process.argv.indexOf(name);
	return i > 0 ? process.argv[i + 1] : undefined;
};
const appDir = resolve(option("--app") ?? join(ROOT, "apps", "start"));
const out = resolve(option("--out") ?? join(ROOT, ".work", "long-word"));
const chrome =
	option("--chrome") ??
	spawnSync("sh", ["-c", "command -v google-chrome-stable google-chrome"], {
		encoding: "utf8",
	})
		.stdout.split("\n")[0]
		?.trim();
if (!chrome) throw new Error("no Chrome: pass --chrome PATH");

const HEAD = "Zyx";
const WORD = `${HEAD}${"unbrokenword".repeat(9)}`.slice(0, 100);

mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "long-word-check-"));
const home = join(work, "mfw-home");
const repo = join(work, "repo");
mkdirSync(home, { recursive: true });
mkdirSync(repo, { recursive: true });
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
let passed = 0;
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (ok) passed++;
	else failed++;
};

const server = await startDevServer({
	appDir,
	port: await freePort(),
	built: true,
	logFile: join(work, "server.log"),
	env: { MFW_HOME: home, HOME: work, TZ: "UTC" },
});
const b = new ChromeBrowser();

/** Every visible run of the long word: how many, and which of them are cut. */
const MEASURE = `(() => {
	const found = [];
	const cut = [];
	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	const nameOf = (el) => el.tagName.toLowerCase() + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\\s+/).join(".") : "");
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (!node.textContent.includes(${JSON.stringify(HEAD)})) continue;
		const el = node.parentElement;
		// Not drawn, for a screen reader only, or the plan's board (its node names ellipsise by design).
		if (el.closest("script, style, .dk-sr, .dk-tabrow__measure, .dk-plan__canvas, .dk-plan__list")) continue;
		if (getComputedStyle(el).visibility === "hidden") continue;
		const range = document.createRange();
		range.selectNodeContents(node);
		const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
		if (rects.length === 0) continue;
		found.push(nameOf(el));
		let bad = rects.some((r) => r.left < -1 || r.right > innerWidth + 1) ? "the window" : "";
		for (let a = el; !bad && a && a !== document.body; a = a.parentElement) {
			const style = getComputedStyle(a);
			if (style.overflowX === "visible") continue;
			const box = a.getBoundingClientRect();
			if (rects.some((r) => r.left < box.left - 1 || r.right > box.right + 1)) bad = nameOf(a);
		}
		if (bad) cut.push(nameOf(el) + " cut by " + bad);
	}
	const wide = [...document.querySelectorAll(".dk-desk, .dk-lead__thread, .dk-screen__body")]
		.filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== "auto")
		.map(nameOf);
	return { found, cut, wide, page: document.scrollingElement.scrollWidth > innerWidth };
})()`;

interface Measured {
	found: string[];
	cut: string[];
	wide: string[];
	page: boolean;
}

async function measure(label: string, mustFind: string) {
	await b.settle(500, 10_000);
	const m = await b.eval<Measured>(MEASURE);
	console.log(
		`     ${label}: ${m.found.length} runs in ${[...new Set(m.found)].join(", ")}`,
	);
	check(
		m.found.some((f) => f.includes(mustFind)),
		`${label}: the title is on screen in ${mustFind || "some element"}`,
	);
	check(
		m.cut.length === 0,
		`${label}: no run of it is cut off ${m.cut.join(" | ")}`,
	);
	check(!m.page, `${label}: the page does not scroll sideways`);
	await b.screenshot(join(out, `${label.replace(/\W+/g, "-")}.png`));
}

/** The components' markup for what only an agent can bring about. */
const SPECIMENS = (quoted: string) => `(() => {
	const host = document.querySelector(".dk-lead__thread");
	const box = document.createElement("div");
	box.setAttribute("data-specimen", "");
	box.style.flex = "none";
	box.innerHTML = [
		'<p class="dk-narr">Next is <span class="dk-claim" data-claim="inference"><span class="dk-narr__label">${quoted}</span></span>.</p>',
		'<article class="dk-note dk-paper" data-kind="decide"><h3 class="dk-note__title">${quoted}</h3><p class="dk-note__body">About <q class="dk-said">${WORD}</q>.</p><figure class="dk-quote" data-by="agent"><figcaption>${quoted}</figcaption><blockquote>${quoted}</blockquote></figure><dl class="dk-facts"><div><dt>Card</dt><dd data-data="">${quoted}</dd></div></dl></article>',
		'<button type="button" class="dk-note dk-slip dk-paper" data-kind="decide"><span class="dk-slip__title">${quoted}</span><span class="dk-slip__go">Open</span></button>',
		'<ul class="dk-slips"><li><a class="dk-slip-line" href="#"><span></span><span class="dk-slip-line__name">harbor</span><span class="dk-slip-line__what">${quoted}</span></a></li></ul>',
		'<ul class="dk-nsheet__list"><li class="dk-nsheet__row"><span class="dk-nsheet__what"><span class="dk-nsheet__title">${quoted}</span><q class="dk-nsheet__about">${WORD}</q></span></li></ul>',
		'<div class="dk-receipt">Filed ${quoted}</div>',
	].join("");
	host.append(box);
	return true;
})()`;

try {
	await b.launch({ binary: chrome, env: { TZ: "UTC", LANG: "en_US.UTF-8" } });
	await b.goto(`${server.base}/login`);
	const status = await b.eval<number>(browserSignInScript(server.base));
	if (status !== 200) throw new Error(`sign-in failed: HTTP ${status}`);
	await trpc(server.base, "system.addProject", {
		name: "harbor",
		root: repo,
		integrationBranch: "main",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
	const task = await trpc<{ id: string }>(server.base, "tasks.create", {
		project: "harbor",
		title: WORD,
	});
	await trpc(server.base, "tasks.move", {
		project: "harbor",
		id: task.id,
		to: "ready",
	});
	for (const [w, h] of [
		[1440, 900],
		[390, 844],
	] as const) {
		await b.setViewport(w, h, 1);
		const open = async (to: string) => {
			await b.goto(`${server.base}${to}`);
			await b.waitFor(".dk-screen__body", 20_000);
			await b.settle(700, 12_000);
		};
		/** On the phone the lead's side is a sheet or a column of its own. */
		await open(`/p/harbor`);
		const node = await b.eval<{ x: number; y: number } | null>(
			`(() => { const el = [...document.querySelectorAll('[data-id="${task.id}"]')].find((e) => e.getBoundingClientRect().width > 0); if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
		);
		if (node) {
			await b.mouse("mouseMoved", node.x, node.y);
			await b.mouse("mousePressed", node.x, node.y);
			await b.mouse("mouseReleased", node.x, node.y);
			await b.waitFor(".dk-peek", 5_000);
		}
		if (await b.eval<boolean>(`!!document.querySelector('.dk-peek')`))
			await measure(`${w} plan peek`, "dk-");
		else console.log(`     ${w}: no peek opened from the plan`);
		await b.key(["Escape"]);
		await open(`/p/harbor/tasks/${task.id}`);
		await measure(`${w} task heading`, "");

		await open(`/p/harbor`);
		const typed = await b.eval<boolean>(
			`(() => { const i = document.querySelector('#dk-lead-input'); if (!i) return false; i.focus(); return true; })()`,
		);
		check(typed, `${w}: the talk box is there`);
		await b.type(`What about ${WORD}?`);
		await b.key(["Enter"]);
		await b.waitFor(".dk-you__text", 15_000);
		await b.waitFor(".dk-say", 20_000);
		await measure(`${w} conversation`, "");
		await b.eval(SPECIMENS(`“${WORD}”`));
		await b.eval(
			`document.querySelector('[data-specimen]').scrollIntoView({ block: "start" })`,
		);
		await measure(`${w} notes and quotes`, "dk-slip__title");
	}
	console.log(`\n${passed} checks passed, ${failed} failed. Pictures: ${out}`);
} finally {
	await b.close();
	await server.stop();
}
process.exit(failed > 0 ? 1 : 0);
