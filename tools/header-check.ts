/**
 * The head of the lead's screen, in a real browser with real input, against the
 * built app: the tab row at several widths (what shows, what is in More, nothing
 * wider than the page), one page resized again and again (phone, ultra-wide,
 * narrow, zoomed) against a fresh load at each size, the first paint, More's
 * menu, the row's keys, lean in, Alt+Left/Right,
 * the breadcrumb and Escape (with the board, which needs `MFW_UI_SCAFFOLD=1`:
 * a second server), the pages production still shows old, and the phone.
 *
 *   bun run tools/header-check.ts [--chrome PATH] [--app DIR] [--out DIR] [--shots-only]
 *     [--only rows,resizes-plan,resizes-last,paint,interactions,production,phone,pictures,crumbs]
 *
 * The whole run is long, so a gate runs it as the six parts in `package.json`
 * (`check:header:layout`, `:resize-plan`, `:resize-last`, `:input`,
 * `:old-pages`, `:pictures`), each well under eight minutes; together they are every check.
 * `--only resizes` is both resize parts. A line is printed as each part, page load
 * and resize step starts, with the time since the start.
 *
 * after `MFW_BASE_PATH=/ bun run build` in apps/start. `--shots-only` takes the
 * screenshots and checks nothing, for the build before this change (`--app`).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ChromeBrowser } from "./screenshots/chrome.ts";
import {
	browserSignInScript,
	type DevServer,
	freePort,
	startDevServer,
	trpc,
} from "./screenshots/server.ts";

const ROOT = resolve(import.meta.dir, "..");
const option = (name: string) => {
	const i = process.argv.indexOf(name);
	return i > 0 ? process.argv[i + 1] : undefined;
};
const shotsOnly = process.argv.includes("--shots-only");
const appDir = resolve(option("--app") ?? join(ROOT, "apps", "start"));
const out = resolve(option("--out") ?? join(ROOT, ".work", "header", "after"));
const chrome =
	option("--chrome") ??
	spawnSync("sh", ["-c", "command -v google-chrome-stable google-chrome"], {
		encoding: "utf8",
	})
		.stdout.split("\n")[0]
		?.trim();
if (!chrome) throw new Error("no Chrome: pass --chrome PATH");

mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "header-check-"));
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

const started = Date.now();
/** What is being done now, so a slow stretch is never a silent one. */
const progress = (what: string) =>
	console.log(`.... ${((Date.now() - started) / 1000).toFixed(0)}s ${what}`);

let failed = 0;
let passed = 0;
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (ok) passed++;
	else failed++;
};

const NAME = "harbor";
const DESK = `/p/${NAME}`;

async function serve(scaffold: boolean): Promise<DevServer> {
	return startDevServer({
		appDir,
		port: await freePort(),
		built: true,
		logFile: join(work, `server-${scaffold ? "scaffold" : "prod"}.log`),
		env: {
			MFW_HOME: home,
			HOME: work,
			TZ: "UTC",
			MFW_UI_SCAFFOLD: scaffold ? "1" : "",
		},
	});
}

let b: ChromeBrowser;
let server: DevServer;

async function signIn() {
	await b.goto(`${server.base}/login`);
	const status = await b.eval<number>(browserSignInScript(server.base));
	if (status !== 200) throw new Error(`sign-in failed: HTTP ${status}`);
}

type Box = { x: number; y: number; w: number; h: number };
const boxOf = (selector: string) =>
	b.eval<Box | null>(`(() => {
		const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => {
			const r = e.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden";
		});
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: r.left, y: r.top, w: r.width, h: r.height };
	})()`);

/** A real pointer click in the middle of the first visible match. */
async function click(selector: string): Promise<boolean> {
	const r = await boxOf(selector);
	if (!r) return false;
	const [x, y] = [r.x + r.w / 2, r.y + r.h / 2];
	await b.mouse("mouseMoved", x, y);
	await b.mouse("mousePressed", x, y);
	await b.mouse("mouseReleased", x, y);
	return true;
}

async function until(expression: string, ms = 8_000): Promise<boolean> {
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		if (await b.eval<boolean>(expression).catch(() => false)) return true;
		await Bun.sleep(100);
	}
	return false;
}
const path = () => b.eval<string>("location.pathname + location.search");
const atPath = (want: string) =>
	until(`location.pathname + location.search === ${JSON.stringify(want)}`);

async function open(to: string) {
	progress(`load ${to}`);
	await b.goto(`${server.base}${to}`);
	await b.waitFor(".dk-screen__body", 20_000);
	await b.settle(500, 12_000);
}

async function size(w: number, h = 900) {
	await b.setViewport(w, h, 1);
	await Bun.sleep(700);
}

const shot = async (name: string) => {
	await b.settle(400, 8_000);
	await b.screenshot(join(out, `${name}.png`));
};

interface Row {
	shown: string[];
	more: boolean;
	selected: string;
	listScrolls: boolean;
	pageScrolls: boolean;
	/** Room left in the row after the last thing in it. */
	spare: number;
	sizes: Record<string, number>;
	lean: boolean;
	leanInside: boolean;
	/** Tabs (or More) that reach outside the row or the tab list. */
	cut: string[];
}
/** In the page: the names of the tabs, and More, that are not wholly inside the row. */
const CUT = `(() => {
	const area = document.querySelector('.dk-tabrow').getBoundingClientRect();
	const list = document.querySelector('.dk-screen__tabs [role="tablist"]').getBoundingClientRect();
	const outside = (el, box) => {
		const r = el.getBoundingClientRect();
		return r.left < box.left - 0.5 || r.right > box.right + 0.5;
	};
	const cut = [...document.querySelectorAll('.dk-screen__tabs [role="tab"]:not([hidden])')]
		.filter((t) => outside(t, list) || outside(t, area))
		.map((t) => t.textContent);
	const more = document.querySelector('.dk-tabrow > button.dk-tabrow__more:not([hidden])');
	if (more && outside(more, area)) cut.push('More');
	return cut;
})()`;
const row = () =>
	b.eval<Row>(`(() => {
		const list = document.querySelector('.dk-screen__tabs [role="tablist"]');
		const area = document.querySelector('.dk-tabrow');
		const more = document.querySelector('.dk-tabrow > button.dk-tabrow__more:not([hidden])');
		const lean = document.querySelector('.dk-screen__lean');
		const screen = document.querySelector('.dk-screen').getBoundingClientRect();
		const lr = lean.getBoundingClientRect();
		const end = (more ?? list).getBoundingClientRect().right;
		const sizes = {};
		for (const el of document.querySelectorAll('.dk-tabrow__measure > span'))
			sizes[el.textContent] = el.getBoundingClientRect().width;
		const hit = document.elementFromPoint(lr.left + lr.width / 2, lr.top + lr.height / 2);
		const root = document.scrollingElement;
		return {
			shown: [...list.querySelectorAll('[role="tab"]:not([hidden])')].map((t) => t.textContent),
			more: !!more,
			selected: list.querySelector('[aria-selected="true"]')?.textContent ?? "",
			listScrolls: list.scrollWidth > list.clientWidth + 1,
			pageScrolls: root.scrollWidth > innerWidth || document.querySelector('.dk-desk').scrollWidth > innerWidth,
			spare: area.getBoundingClientRect().right - end,
			sizes,
			lean: lr.width > 0 && lr.height > 0,
			leanInside: lr.left >= screen.left && lr.right <= screen.right + 0.5 && !!hit && lean.contains(hit),
			cut: ${CUT},
		};
	})()`);

const menuItems = () =>
	b.eval<string[]>(
		`[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((e) => e.textContent)`,
	);

const ALL = [
	"Plan",
	"Board",
	"Timeline",
	"Docs",
	"Repo",
	"Spending",
	"Since you left",
	"Triggers",
	"The lead’s notebook",
	"Desk settings",
];

/** The row's own promises, at whatever size the window is now. */
async function rowChecks(label: string) {
	const r = await row();
	let inMore: string[] = [];
	if (r.more) {
		await click(".dk-tabrow > button.dk-tabrow__more:not([hidden])");
		await until(`!!document.querySelector('[role="menu"]')`);
		inMore = await menuItems();
		const menu = await boxOf('[role="menu"]');
		const button = await boxOf(
			".dk-tabrow > button.dk-tabrow__more:not([hidden])",
		);
		check(
			!!menu &&
				!!button &&
				menu.y >= button.y + button.h - 1 &&
				menu.y <= button.y + button.h + 14 &&
				Math.abs(menu.x + menu.w - (button.x + button.w)) <= 8,
			`${label}: the More menu hangs directly under More`,
		);
		await b.key(["Escape"]);
		await until(`!document.querySelector('[role="menu"]')`);
	}
	console.log(
		`     ${label}: ${r.shown.length} tabs shown, ${inMore.length} in More${inMore.length ? ` (${inMore.join(", ")})` : ""}`,
	);
	check(
		[...r.shown, ...inMore].sort().join("|") === [...ALL].sort().join("|"),
		`${label}: every page is in the row or in More, once`,
	);
	check(
		r.more === inMore.length > 0,
		`${label}: More only with something in it`,
	);
	check(
		r.shown.includes(r.selected),
		`${label}: the selected tab is in the row`,
	);
	check(
		!r.listScrolls && r.cut.length === 0,
		`${label}: nothing in the row is cut off${r.cut.length ? ` (cut: ${r.cut.join(", ")})` : ""}`,
	);
	check(!r.pageScrolls, `${label}: the page does not scroll sideways`);
	check(r.lean && r.leanInside, `${label}: lean in is visible and clickable`);
	if (r.more) {
		const next = inMore[0] ?? "";
		const moreWidth = r.sizes.More ?? 0;
		// With every last one gone into More there is no room for the next one.
		check(
			r.spare < (r.sizes[next] ?? 0) + 3 && moreWidth > 0,
			`${label}: as many as fit (${r.spare.toFixed(1)}px spare, the next, ${next}, needs ${((r.sizes[next] ?? 0) + 3).toFixed(1)})`,
		);
	}
	return { ...r, inMore };
}

async function wideAndNarrow() {
	for (const w of [1280, 1440, 1600, 1920]) {
		await size(w);
		await open(DESK);
		for (const lean of [false, true]) {
			const pressed = await b.eval<string>(
				`document.querySelector('.dk-screen__lean').getAttribute('aria-pressed')`,
			);
			if ((pressed === "true") !== lean) await click(".dk-screen__lean");
			await Bun.sleep(900);
			const label = `${w} ${lean ? "lean on" : "lean off"}`;
			await rowChecks(label);
			await shot(`desk-${w}-${lean ? "lean" : "sit"}`);
		}
		await click(".dk-screen__lean");
		await Bun.sleep(900);
	}
	for (const w of [1100, 960, 860, 821]) {
		await size(w);
		await open(DESK);
		await rowChecks(`${w} (forced overflow)`);
		await shot(`desk-${w}-narrow`);
		await open(`${DESK}/settings`);
		const r = await rowChecks(`${w} on the LAST page`);
		check(
			r.selected === "Desk settings",
			`${w}: the last page's tab is brought into the row`,
		);
	}
}

interface Step {
	name: string;
	w: number;
	h?: number;
	/** Browser zoom: fewer CSS pixels in the same window, more device pixels each. */
	dpr?: number;
}
/** One page, never reloaded, through these windows in this order. */
const SEQUENCE: Step[] = [
	{ name: "start", w: 1280 },
	{ name: "to the phone", w: 390, h: 844 },
	{ name: "back to the desktop", w: 1280 },
	{ name: "ultra-wide", w: 2560 },
	{ name: "narrow", w: 900 },
	{ name: "wide again", w: 1920 },
	{ name: "at the breakpoint (phone)", w: 820 },
	{ name: "one above it", w: 821 },
	{ name: "phone again", w: 390, h: 844 },
	{ name: "straight to ultra-wide", w: 2560 },
	{ name: "zoom 150% of 1920", w: 1280, h: 600, dpr: 1.5 },
	{ name: "zoom 200% of 1920", w: 960, h: 450, dpr: 2 },
	{ name: "zoom 300% of 1920 (phone)", w: 640, h: 300, dpr: 3 },
	{ name: "zoom back to 100%", w: 1920 },
	{ name: "devtools opens", w: 1100 },
	{ name: "devtools closes", w: 1440 },
];

async function resize(step: Step) {
	await b.setViewport(step.w, step.h ?? 900, step.dpr ?? 1);
	await Bun.sleep(900);
}

/** After any run of resizes the row must be what a fresh load at that size gives. */
const RESIZE_PAGES = {
	plan: ["plan", DESK],
	last: ["last tab", `${DESK}/settings`],
} as const;

async function resizes(which: keyof typeof RESIZE_PAGES) {
	{
		const [page, to] = RESIZE_PAGES[which];
		const fresh = new Map<string, Row>();
		for (const [i, step] of SEQUENCE.entries()) {
			progress(
				`resize ${page}: fresh load ${i + 1}/${SEQUENCE.length} (${step.w})`,
			);
			await resize(step);
			await open(to);
			fresh.set(step.name, await row());
		}
		await resize(SEQUENCE[0] as Step);
		await open(to);
		await b.eval("window.__sameDocument = true");
		for (const [i, step] of SEQUENCE.entries()) {
			progress(`resize ${page}: step ${i + 1}/${SEQUENCE.length} (${step.w})`);
			if (i > 0) await resize(step);
			const label = `resize ${page}, ${i + 1}. ${step.name} (${step.w})`;
			const want = fresh.get(step.name) as Row;
			const got = await row();
			if (step.w <= 820) {
				check(
					got.shown.length === ALL.length && !got.more,
					`${label}: the phone shows all ten, no More (${got.shown.length} shown)`,
				);
				const inView = await b.eval<boolean>(`(() => {
					const list = document.querySelector('.dk-screen__tabs [role="tablist"]').getBoundingClientRect();
					const a = document.querySelector('.dk-screen__tabs [aria-selected="true"]').getBoundingClientRect();
					return a.left >= list.left - 1 && a.right <= list.right + 1;
				})()`);
				check(inView, `${label}: the selected tab is in view`);
			} else {
				check(
					got.shown.join("|") === want.shown.join("|") &&
						got.more === want.more,
					`${label}: the same row as a fresh load (${got.shown.length} shown${got.more ? " + More" : ""}; fresh ${want.shown.length}${want.more ? " + More" : ""})`,
				);
				await rowChecks(label);
				if (step.w === 2560)
					check(
						!got.more && got.shown.length === ALL.length,
						`${label}: everything fits, so More is gone`,
					);
				if (step.w <= 1100)
					check(got.more, `${label}: tabs overflow, so More is there`);
			}
			await shot(
				`resize-${page.replace(" ", "-")}-${String(i + 1).padStart(2, "0")}-${step.w}`,
			);
		}
		check(
			await b.eval<boolean>("window.__sameDocument === true"),
			`resize ${page}: all of it in one page, never reloaded`,
		);
	}
	await size(1440);
}

/** Runs from the first byte: what each painted frame showed of the tab row. */
const SAMPLER = `
	window.__frames = [];
	const sample = () => {
		const list = document.querySelector('.dk-screen__tabs [role="tablist"]');
		if (list && innerWidth > 0) {
			const seen = getComputedStyle(list).visibility !== 'hidden';
			const body = document.querySelector('.dk-screen__body');
			window.__frames.push({
				seen,
				cut: seen ? ${CUT} : [],
				tabs: list.querySelectorAll('[role="tab"]:not([hidden])').length,
				bodyTop: body ? Math.round(body.getBoundingClientRect().top) : null,
			});
		}
		if (window.__frames.length < 400) requestAnimationFrame(() => setTimeout(sample, 0));
	};
	requestAnimationFrame(() => setTimeout(sample, 0));
`;

/** No flash of a row that does not fit, before the first measure or at any load. */
async function firstPaint() {
	for (const w of [1280, 821]) {
		await size(w);
		// What the server's HTML paints, before any script has run.
		await b.setScripts(false);
		await b.goto(`${server.base}${DESK}`);
		await Bun.sleep(700);
		const served = await b.eval<{
			row: boolean;
			seen: boolean;
			cut: string[];
		}>(`(() => {
			const list = document.querySelector('.dk-screen__tabs [role="tablist"]');
			if (!list) return { row: false, seen: false, cut: [] };
			const seen = getComputedStyle(list).visibility !== 'hidden';
			return { row: true, seen, cut: seen ? ${CUT} : [] };
		})()`);
		await b.screenshot(join(out, `first-paint-served-${w}.png`));
		await b.setScripts(true);
		check(
			served.cut.length === 0,
			`${w}: the server's own paint shows no cut-off tabs (${JSON.stringify(served)})`,
		);

		await b.setPreload(SAMPLER);
		await open(DESK);
		await Bun.sleep(600);
		const frames =
			await b.eval<
				{ seen: boolean; cut: string[]; tabs: number; bodyTop: number | null }[]
			>("window.__frames");
		await b.setPreload("");
		const seen = frames.filter((f) => f.seen);
		const counts = [...new Set(seen.map((f) => f.tabs))];
		const tops = [...new Set(frames.map((f) => f.bodyTop))];
		console.log(
			`     ${w}: ${frames.length} frames sampled, ${seen.length} with the row visible; tab counts seen ${counts.join(", ")}; body tops ${tops.join(", ")}`,
		);
		check(
			seen.length > 0 && seen.every((f) => f.cut.length === 0),
			`${w}: no loaded frame shows a cut-off tab`,
		);
		check(
			counts.length === 1,
			`${w}: the row never visibly changes how many tabs it has (${counts.join(" then ")})`,
		);
		check(tops.length === 1, `${w}: the screen under the row does not jump`);
	}
	await size(1440);
}

async function interactions() {
	await size(1280);
	await open(DESK);
	// choosing from More
	await click(".dk-tabrow > button.dk-tabrow__more:not([hidden])");
	await until(`!!document.querySelector('[role="menu"]')`);
	await shot("more-open-1280");
	const wanted = (await menuItems()).at(-1) ?? "";
	await b.eval(
		`(() => { const el = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].at(-1); el.setAttribute('data-pick', ''); })()`,
	);
	await click("[data-pick]");
	check(
		await atPath(`${DESK}/settings`),
		`More: choosing "${wanted}" opens it`,
	);
	await Bun.sleep(500);
	check(
		(await row()).selected === wanted,
		"More: it is now a lit tab in the row",
	);

	// the tab row's keys, from the keyboard
	await open(DESK);
	await b.eval(
		`document.querySelector('.dk-screen__tabs [role="tab"][aria-selected="true"]').focus()`,
	);
	const focused = () =>
		b.eval<string>("document.activeElement?.textContent ?? ''");
	await b.key(["ArrowRight"]);
	check(
		(await atPath(`${DESK}/board`)) && (await focused()) === "Board",
		"keys: Right moves to the next tab and selects it",
	);
	await b.key(["End"]);
	await Bun.sleep(500);
	const lastShown = (await row()).shown.at(-1) ?? "";
	check(
		(await focused()) === lastShown,
		`keys: End goes to the last tab in the row (${lastShown})`,
	);
	await b.key(["ArrowRight"]);
	check(
		(await focused()).startsWith("More"),
		"keys: Right from the last tab reaches More",
	);
	await b.key(["ArrowDown"]);
	check(
		await until(`!!document.querySelector('[role="menu"]')`),
		"keys: Down opens More's menu",
	);
	await b.key(["Escape"]);
	await until(`!document.querySelector('[role="menu"]')`);
	await Bun.sleep(500);
	check(
		(await focused()).startsWith("More"),
		`keys: Escape returns to More (focus is on "${await focused()}")`,
	);
	await b.key(["Home"]);
	check(
		(await atPath(DESK)) && (await focused()) === "Plan",
		"keys: Home goes to the first tab",
	);
	await b.key(["ArrowLeft"]);
	check(
		(await focused()).startsWith("More"),
		"keys: Left from the first tab wraps to More",
	);

	// Alt+Left / Alt+Right, with no buttons for them anywhere
	await open(DESK);
	await click('.dk-screen__tabs [role="tab"]:nth-child(2)');
	await atPath(`${DESK}/board`);
	await b.key(["Alt", "ArrowLeft"]);
	check(await atPath(DESK), "Alt+Left goes back");
	await b.key(["Alt", "ArrowRight"]);
	check(await atPath(`${DESK}/board`), "Alt+Right goes forward");
	check(
		await b.eval<boolean>(
			`!document.querySelector('.dk-screen [aria-label="Back"], .dk-screen [aria-label="Forward"], .dk-screen__nav, .dk-plan__kicker')`,
		),
		"no Back or Forward button and no screen menu in the DOM",
	);

	// lean: the button, its state, the key, and the choice staying across tabs
	await size(1440);
	await open(DESK);
	const width = async () => (await boxOf(".dk-screen"))?.w ?? 0;
	const pressed = () =>
		b.eval<string>(
			`document.querySelector('.dk-screen__lean').getAttribute('aria-pressed')`,
		);
	if ((await pressed()) === "true") await click(".dk-screen__lean");
	await Bun.sleep(900);
	const sitting = await width();
	await click(".dk-screen__lean");
	await Bun.sleep(900);
	check(
		(await pressed()) === "true" && (await width()) > sitting + 100,
		`lean: the button widens the screen (${Math.round(sitting)} to ${Math.round(await width())}) and is pressed`,
	);
	await click('.dk-screen__tabs [role="tab"]:nth-child(2)');
	await Bun.sleep(900);
	check(
		(await pressed()) === "true",
		"lean: the choice stays across a tab change",
	);
	await open(`${DESK}/spend`);
	await Bun.sleep(700);
	check((await pressed()) === "true", "lean: and across a reload");
	await b.eval("document.activeElement?.blur()");
	await b.key(["\\"]);
	await Bun.sleep(900);
	check((await pressed()) === "false", "lean: \\ sits back");

	// the plan's own controls are all that the removed menu offered
	await open(DESK);
	await b.eval(
		`(() => { const el = [...document.querySelectorAll('.dk-plan__bar button, .dk-plan__bar [role="radio"], .dk-plan__bar label')].find((e) => e.textContent.trim() === 'Epics'); el.setAttribute('data-epics', ''); })()`,
	);
	await click("[data-epics]");
	check(
		await atPath(`${DESK}?lens=epics`),
		"the lens control opens the epics, in the URL",
	);
}

async function allowList() {
	await size(1440);
	for (const [name, to] of [
		["home", "/"],
		["capacity", "/fleet"],
		["settings", "/settings"],
		["desk-settings", `${DESK}/settings`],
		["run", `${DESK}/runs/none`],
		["review", `${DESK}/review/HAR-1`],
		["compare", `${DESK}/n/group:none`],
		["decision", `${DESK}/n/decision:1`],
		["node", `${DESK}/n/merge:1`],
	] as const) {
		await open(to);
		const counts = await b.eval<{
			rows: number;
			lean: number;
			head: number;
			crumbs: number;
			scaffold: string | null;
		}>(`(() => ({
			rows: document.querySelectorAll('.dk-screen__tabs [role="tablist"]').length,
			lean: document.querySelectorAll('.dk-screen__lean').length,
			head: document.querySelectorAll('.dk-screen__head').length,
			crumbs: document.querySelectorAll('.dk-screen__crumb').length,
			scaffold: document.querySelector('[data-scaffold]')?.getAttribute('data-scaffold') ?? null,
		}))()`);
		const detail = ["run", "review", "compare", "decision", "node"].includes(
			name,
		);
		check(
			counts.rows === 1 &&
				counts.lean === 1 &&
				counts.head === 1 &&
				counts.crumbs === (detail ? 1 : 0) &&
				counts.scaffold === name,
			`production ${name}: one tab row, one lean in, one head, ${detail ? "one breadcrumb" : "no breadcrumb"} (${JSON.stringify(counts)})`,
		);
		await b.settle(600, 10_000);
		// The old page draws no way back of its own: no left arrow, no "Back", no link back to the board in its header.
		const backs = await b.eval<string[]>(`(() => {
			const old = document.querySelector('.dk-scaffold');
			return [...old.querySelectorAll('a, button')].filter((el) => {
				const words = (el.getAttribute('aria-label') || el.textContent || '').trim();
				return !!el.querySelector('svg.lucide-arrow-left, svg.lucide-chevron-left, svg.lucide-move-left') ||
					/^(←|back\\b)/i.test(words) || el.textContent.includes('←');
			}).map((el) => (el.getAttribute('aria-label') || el.textContent).trim() + (el.querySelector('svg') ? ' [icon]' : ''));
		})()`);
		check(
			backs.length === 0,
			`production ${name}: no back control of the old page's own (${JSON.stringify(backs)})`,
		);
		await shot(`prod-${name}-1440`);
	}
}

const crumbText = () =>
	b.eval<string>(
		`document.querySelector('.dk-screen__crumb')?.textContent ?? ''`,
	);
const crumbName = () =>
	b.eval<string>(
		`document.querySelector('.dk-screen__crumb')?.getAttribute('aria-label') ?? ''`,
	);

async function crumbs(ids: string[]) {
	const id = ids[0] as string;
	const filtered = `/_scaffold${DESK}/board?q=Retry`;
	for (const [w, h] of [
		[1440, 900],
		[390, 844],
	] as const) {
		await size(w, h);
		await open(filtered);
		const start = await path();
		check(
			(await crumbText()) === "",
			`${w}: the board itself has no breadcrumb`,
		);
		await b.waitFor(`[data-task="${id}"]`, 15_000);
		await click(`[data-task="${id}"] a[href*="/tasks/"]`);
		const moved = await until(`!!document.querySelector('.dk-screen__crumb')`);
		console.log(
			`     ${w}: choosing a card on the board gives ${await path()}`,
		);
		check(
			await until(
				w >= 1280
					? `location.pathname.startsWith('/_scaffold/') && !!document.querySelector('.dk-scaffold [data-task="${id}"]') && !document.querySelector('.dk-rebuilding') && document.querySelector('.dk-scaffold__page').textContent.includes('Definition')`
					: `!!document.querySelector('.dk-task__title')`,
				15_000,
			),
			`${w}: the chosen task is on screen`,
		);
		check(
			moved && (await crumbText()) === "← Board",
			`${w}: a task chosen on the board shows "← Board"`,
		);
		const r = await boxOf(".dk-screen__crumb");
		check(
			!!r && r.x >= 0 && r.x + r.w <= w && (w > 820 || r.h >= 44),
			`${w}: the breadcrumb is on screen${w <= 820 ? " and 44px tall" : ""}`,
		);
		await shot(`crumb-board-task-${w}`);
		await click(".dk-screen__crumb");
		check(
			await atPath(start),
			`${w}: one click returns to the board with its filter (${start})`,
		);
		check(
			await until(`!document.querySelector('.dk-screen__crumb')`),
			`${w}: and the breadcrumb is gone`,
		);

		// the same task by its link
		await open(`${DESK}/tasks/${id}`);
		check(
			(await crumbText()) === "← Board" &&
				(await crumbName()) === "Back to Board",
			`${w}: deep link: the breadcrumb names the parent, Board`,
		);
		await shot(`crumb-deeplink-${w}`);
		await click(".dk-screen__crumb");
		check(
			await until(`location.pathname.endsWith('${DESK}/board')`),
			`${w}: deep link: it goes to the board`,
		);
	}

	await size(1440);
	// from the plan, through the card's peek
	await open(`${DESK}?lens=now`);
	await b.waitFor(`.dk-plan__canvas [data-id="${id}"]`, 15_000);
	const plan = await path();
	await click(`.dk-plan__canvas [data-id="${id}"]`);
	await b.waitFor(".dk-peek", 6_000);
	await b.key(["Escape"]);
	await until(`!document.querySelector('.dk-peek')`);
	check((await path()) === plan, "Escape on the plan only closes the peek");
	await click(`.dk-plan__canvas [data-id="${id}"]`);
	await b.waitFor(".dk-peek", 6_000);
	await click(`.dk-peek a[href*="/tasks/"]`);
	await until(`location.pathname.includes('/tasks/')`);
	await b.waitFor(".dk-task__title", 10_000);
	check(
		(await crumbText()) === "← The plan" &&
			(await crumbName()) === "Back to the plan",
		"from the plan: “← The plan”",
	);
	await shot("crumb-plan-task-1440");
	const task = await path();

	// Escape: not from a text field, not through a menu, then it goes back
	await b.eval(`document.querySelector('#dk-lead-input')?.focus()`);
	await b.key(["Escape"]);
	await Bun.sleep(500);
	check((await path()) === task, "Escape in the talk box does not go back");
	await b.eval("document.activeElement?.blur()");
	await click(".dk-tabrow > button.dk-tabrow__more:not([hidden])");
	if (await until(`!!document.querySelector('[role="menu"]')`, 2_000)) {
		await b.key(["Escape"]);
		await Bun.sleep(500);
		check(
			(await path()) === task &&
				(await b.eval<boolean>(`!document.querySelector('[role="menu"]')`)),
			"Escape with the More menu open closes the menu only",
		);
	} else check(false, "Escape: the More menu did not open at 1440");
	await b.eval("document.activeElement?.blur()");
	await Bun.sleep(300);
	await b.key(["Escape"]);
	check(await atPath(plan), "Escape then goes back to the plan");

	// keyboard: the breadcrumb is a Tab stop and Enter follows it
	await open(`${DESK}/tasks/${id}`);
	await b.eval(`document.querySelector('.dk-screen__lean').focus()`);
	await b.key(["Tab"]);
	check(
		await b.eval<boolean>(
			"document.activeElement?.classList.contains('dk-screen__crumb') ?? false",
		),
		"the breadcrumb is the next Tab stop after lean in",
	);
	await shot("crumb-focus-1440");
	await b.key(["Enter"]);
	check(
		await until(`location.pathname.endsWith('/board')`),
		"Enter on the breadcrumb goes back",
	);
}

async function phone() {
	await size(390, 844);
	for (const [name, to] of [
		["plan", DESK],
		["last", `${DESK}/settings`],
		["since", `${DESK}/since`],
	] as const) {
		await open(to);
		if (name === "plan") await click(".dk-peekstrip");
		await Bun.sleep(900);
		const r = await b.eval<{
			tabs: number;
			more: boolean;
			scrolls: boolean;
			activeIn: boolean;
			fadeStart: string;
			fadeEnd: string;
			scrollLeft: number;
			lean: boolean;
			page: boolean;
		}>(`(() => {
			const list = document.querySelector('.dk-screen__tabs [role="tablist"]');
			const a = list.querySelector('[aria-selected="true"]').getBoundingClientRect();
			const l = list.getBoundingClientRect();
			const lean = document.querySelector('.dk-screen__lean');
			return {
				tabs: list.querySelectorAll('[role="tab"]:not([hidden])').length,
				more: !!document.querySelector('.dk-tabrow > .dk-tabrow__more:not([hidden])'),
				scrolls: list.scrollWidth > list.clientWidth,
				activeIn: a.left >= l.left - 1 && a.right <= l.right + 1,
				fadeStart: list.dataset.fadeStart ?? "",
				fadeEnd: list.dataset.fadeEnd ?? "",
				scrollLeft: Math.round(list.scrollLeft),
				lean: getComputedStyle(lean).display !== "none",
				page: document.scrollingElement.scrollWidth > innerWidth,
			};
		})()`);
		console.log(`     390 ${name}: ${JSON.stringify(r)}`);
		check(
			r.tabs === 10 && !r.more && r.scrolls,
			`390 ${name}: all ten tabs in a scrolling row, no More`,
		);
		check(r.activeIn, `390 ${name}: the selected tab is in view`);
		check(
			r.fadeStart === String(r.scrollLeft > 1) &&
				(name === "last" ? r.fadeStart === "true" : true),
			`390 ${name}: the row fades where tabs are beyond the edge`,
		);
		check(!r.lean && !r.page, `390 ${name}: no lean in, no sideways page`);
		await shot(`phone-${name}-390`);
	}
}

/** The comparison pictures: the plan and a task, light and Lamp, desktop and phone. */
async function pictures(ids: string[]) {
	for (const light of ["day", "lamp"]) {
		await b.setPreload(
			`try { localStorage.setItem('mfw:desk:lean', 'out'); localStorage.setItem('mfw:light', '${light}'); } catch {}`,
		);
		for (const [w, h] of [
			[1440, 900],
			[390, 844],
		] as const) {
			await size(w, h);
			await open(DESK);
			const isLamp = await b.eval<boolean>(
				`document.documentElement.dataset.light === 'lamp'`,
			);
			if (isLamp !== (light === "lamp") && w > 820)
				await click(".dk-chrome__wide--lamp");
			if (w <= 820) await click(".dk-peekstrip");
			await Bun.sleep(900);
			await shot(`glance-${w}-${light}`);
			await open(`${DESK}/tasks/${ids[0]}`);
			await shot(`task-${w}-${light}`);
		}
	}
}

try {
	server = await serve(false);
	b = new ChromeBrowser();
	await b.launch({ binary: chrome, env: { TZ: "UTC", LANG: "en_US.UTF-8" } });
	await signIn();
	await trpc(server.base, "system.addProject", {
		name: NAME,
		root: repo,
		integrationBranch: "main",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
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
	for (const id of ids)
		await trpc(server.base, "tasks.move", { project: NAME, id, to: "ready" });

	if (shotsOnly) {
		for (const w of [1280, 1440, 1600, 1920]) {
			await size(w);
			await open(DESK);
			await shot(`desk-${w}-sit`);
			await click(".dk-screen__lean");
			await Bun.sleep(900);
			await shot(`desk-${w}-lean`);
			await click(".dk-screen__lean");
		}
		await size(390, 844);
		await open(`${DESK}/settings`);
		await shot("phone-last-390");
		await pictures(ids);
	} else {
		const only = option("--only")
			?.split(",")
			.flatMap((n) =>
				n === "resizes" ? ["resizes-plan", "resizes-last"] : [n],
			);
		const parts = [
			["rows", wideAndNarrow],
			["resizes-plan", () => resizes("plan")],
			["resizes-last", () => resizes("last")],
			["paint", firstPaint],
			["interactions", interactions],
			["production", allowList],
			["phone", phone],
			["pictures", () => pictures(ids)],
		] as const;
		const known: string[] = [...parts.map(([name]) => name), "crumbs"];
		const unknown = only?.filter((n) => !known.includes(n)) ?? [];
		check(unknown.length === 0, `--only names parts that exist (${unknown})`);
		for (const [name, run] of parts)
			if (!only || only.includes(name)) {
				progress(`part ${name}`);
				await run();
			}
		const issues = b.takeIssues().filter((i) => i.kind === "exception");
		check(
			issues.length === 0,
			`no page exceptions (${issues.map((i) => i.text).join(" / ")})`,
		);
		if (!only || only.includes("crumbs")) {
			progress("part crumbs (a second server, with the board)");
			await server.stop();
			server = await serve(true);
			await b.setPreload("");
			await signIn();
			await crumbs(ids);
		}
	}
	console.log(`\n${passed} checks passed, ${failed} failed. Pictures: ${out}`);
} finally {
	await b?.close();
	await server?.stop();
}
process.exit(failed > 0 ? 1 : 0);
