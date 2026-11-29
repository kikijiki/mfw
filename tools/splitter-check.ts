/**
 * The desk's divider in a real browser with real input, against the built app:
 * dragging with the mouse to the narrowest, the widest and between, the keys,
 * the reset, the reload, leaning in, window resizes, the tab row and the plan
 * while and after the width changes, easing and reduced motion, a peek and a
 * menu open at the press, and a touch screen.
 *
 *   bun run check:splitter [--chrome PATH] [--out DIR]
 *     [--only widths,keys,lean,window,midresize,reading,motion,overlays,touch,pictures]
 *
 * (`midresize`: the window resized, blurred or hidden under a held drag;
 * `reading`: the conversation's reading place across every change of width.
 * The drag's commit and style budgets on a ten-agent desk are the screenshot
 * suite's `plan-drag-perf`.)
 *
 * after `MFW_BASE_PATH=/ bun run build` in apps/start.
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
const appDir = join(ROOT, "apps", "start");
const out = resolve(option("--out") ?? join(ROOT, ".work", "splitter"));
const chrome =
	option("--chrome") ??
	spawnSync("sh", ["-c", "command -v google-chrome-stable google-chrome"], {
		encoding: "utf8",
	})
		.stdout.split("\n")[0]
		?.trim();
if (!chrome) throw new Error("no Chrome: pass --chrome PATH");

mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "splitter-check-"));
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

const NAME = "harbor";
const DESK = `/p/${NAME}`;
const KEY = "mfw:desk:lead-width";
const ALL_TABS = 10;

let b: ChromeBrowser;
let server: DevServer;

async function until(expression: string, ms = 8_000): Promise<boolean> {
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		if (await b.eval<boolean>(expression).catch(() => false)) return true;
		await Bun.sleep(100);
	}
	return false;
}

/** Two painted frames and a little more: past any frame the drag asked for. */
const frames = () =>
	b.eval(
		"new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => ok(1), 40))))",
	);

async function open(to: string) {
	await b.goto(`${server.base}${to}`);
	await b.waitFor(".dk-screen__body", 20_000);
	await b.settle(500, 12_000);
}

async function size(w: number, h = 900) {
	await b.setViewport(w, h, 1);
	await Bun.sleep(600);
}

const forget = () =>
	b.eval(
		`(localStorage.removeItem(${JSON.stringify(KEY)}), localStorage.removeItem("mfw:desk:lean"), 1)`,
	);

/** A fresh page at this size with nothing remembered. */
async function fresh(w: number, to = DESK) {
	await size(w);
	await forget();
	await open(to);
}

const shot = async (name: string) => {
	await b.settle(300, 6_000);
	await b.screenshot(join(out, `${name}.png`));
};

interface State {
	lead: number;
	screen: number;
	lean: boolean;
	now: string | null;
	min: string | null;
	max: string | null;
	text: string | null;
	disabled: string | null;
	tab: string | null;
	present: boolean;
	/** The divider's middle, and how wide the target is. */
	x: number;
	y: number;
	hit: number;
	/** What a click at the divider's middle lands on is the divider. */
	onTop: boolean;
	stored: string | null;
	storedLean: string | null;
	sideways: boolean;
	focused: boolean;
}
const state = () =>
	b.eval<State>(`(() => {
		const lead = document.querySelector('.dk-desk__lead').getBoundingClientRect();
		const screen = document.querySelector('.dk-screen').getBoundingClientRect();
		const s = document.querySelector('.dk-split');
		const r = s?.getBoundingClientRect();
		const x = r ? r.left + r.width / 2 : 0;
		const y = r ? r.top + r.height / 2 : 0;
		const wide = (el) => !!el && el.scrollWidth > innerWidth + 0.5;
		return {
			lead: Math.round(lead.width), screen: Math.round(screen.width),
			lean: document.querySelector('.dk-desk').dataset.lean === 'true',
			now: s?.getAttribute('aria-valuenow') ?? null,
			min: s?.getAttribute('aria-valuemin') ?? null,
			max: s?.getAttribute('aria-valuemax') ?? null,
			text: s?.getAttribute('aria-valuetext') ?? null,
			disabled: s?.getAttribute('aria-disabled') ?? null,
			tab: s?.getAttribute('tabindex') ?? null,
			present: !!s && r.width > 0,
			x, y, hit: r ? Math.round(r.width) : 0,
			onTop: !!s && r.width > 0 && document.elementFromPoint(x, y) === s,
			stored: localStorage.getItem(${JSON.stringify(KEY)}),
			storedLean: localStorage.getItem('mfw:desk:lean'),
			sideways: wide(document.scrollingElement) || wide(document.querySelector('.dk-desk')) || wide(document.querySelector('.dk-desk__main')) || screen.right > innerWidth + 0.5,
			focused: !!s && document.activeElement === s,
		};
	})()`);

/** In the page: the tabs, and More, that are not wholly inside the row. */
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
interface Row {
	shown: string[];
	more: boolean;
	cut: string[];
	/** Room left after the last thing in the row, and what the first tab not shown would need. */
	spare: number;
	next: number;
	selected: boolean;
}
const row = () =>
	b.eval<Row>(`(() => {
		const list = document.querySelector('.dk-screen__tabs [role="tablist"]');
		const area = document.querySelector('.dk-tabrow');
		const more = document.querySelector('.dk-tabrow > button.dk-tabrow__more:not([hidden])');
		const shown = [...list.querySelectorAll('[role="tab"]:not([hidden])')].map((t) => t.textContent);
		const hidden = [...document.querySelectorAll('.dk-tabrow__measure > span:not(.dk-tabrow__more)')]
			.find((s) => !shown.includes(s.textContent));
		return {
			shown, more: !!more, cut: ${CUT},
			spare: area.getBoundingClientRect().right - (more ?? list).getBoundingClientRect().right,
			next: hidden ? hidden.getBoundingClientRect().width + 3 : 0,
			selected: !!list.querySelector('[aria-selected="true"]'),
		};
	})()`);

/** The row is right for the width it has now: nothing cut, and as many as fit. */
async function rowRight(label: string) {
	const r = await row();
	check(
		r.cut.length === 0 && r.selected,
		`${label}: no tab is cut off and the lit one is in the row (${r.shown.length} shown${r.more ? " + More" : ""}${r.cut.length ? `, cut: ${r.cut.join(", ")}` : ""})`,
	);
	check(
		r.more ? r.spare < r.next : r.shown.length === ALL_TABS,
		`${label}: as many tabs as fit (${r.spare.toFixed(1)}px spare, next needs ${r.next.toFixed(1)})`,
	);
	return r;
}

/** The drawn plan: the zoom, and where every node is inside the canvas. */
const planDrawing = () =>
	b.eval<string>(`(() => {
		const c = document.querySelector('.dk-plan__canvas');
		const at = c.getBoundingClientRect();
		const nodes = [...c.querySelectorAll('svg [data-id]')].map((n) => {
			const r = n.getBoundingClientRect();
			return n.dataset.id + ':' + Math.round(r.left - at.left) + ',' + Math.round(r.top - at.top) + ',' + Math.round(r.width);
		});
		const svg = c.querySelector('svg');
		return [document.querySelector('.dk-plan__zv')?.textContent, svg?.getAttribute('width'), svg?.getAttribute('viewBox'), ...nodes.sort()].join('|');
	})()`);

/** Samples the tab row in every painted frame until `stopSampling`. */
const startSampling = () =>
	b.eval(`(() => {
		window.__seen = []; window.__sampling = true;
		const sample = () => {
			if (!window.__sampling) return;
			window.__seen.push({ cut: ${CUT}, tabs: document.querySelectorAll('.dk-screen__tabs [role="tab"]:not([hidden])').length });
			requestAnimationFrame(() => setTimeout(sample, 0));
		};
		requestAnimationFrame(() => setTimeout(sample, 0));
		return 1;
	})()`);
const stopSampling = () =>
	b.eval<{ cut: string[]; tabs: number }[]>(
		"(window.__sampling = false, window.__seen)",
	);

/** Press on the divider, move to `x` in steps with the button held, and (unless told not to) let go. */
async function drag(x: number, { steps = 12, release = true } = {}) {
	const s = await state();
	await b.mouse("mouseMoved", s.x, s.y);
	await b.mouse("mousePressed", s.x, s.y);
	for (let i = 1; i <= steps; i++) {
		await b.mouse("mouseMoved", s.x + ((x - s.x) * i) / steps, s.y, {
			held: true,
		});
		await Bun.sleep(30);
	}
	await frames();
	if (release) {
		await b.mouse("mouseReleased", x, s.y);
		await frames();
		await Bun.sleep(300);
	}
	return s;
}
/** Drag so that the conversation ends `lead` px wide. */
async function dragToWidth(lead: number) {
	const s = await state();
	await drag(s.x + (lead - s.lead));
}

async function click(selector: string): Promise<boolean> {
	const r = await b.eval<{ x: number; y: number } | null>(`(() => {
		const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.getBoundingClientRect().width > 0);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
	})()`);
	if (!r) return false;
	await b.mouse("mouseMoved", r.x, r.y);
	await b.mouse("mousePressed", r.x, r.y);
	await b.mouse("mouseReleased", r.x, r.y);
	await frames();
	return true;
}

/** `defaultLeadWidth` (split.ts), written out again so the check is its own: max(300, min(max(380, 41% of W-56), W-570)). */
const expectedDefault = (w: number, max: number) =>
	Math.min(
		max,
		Math.max(
			300,
			Math.min(Math.round(Math.max(380, 0.41 * (w - 56))), w - 570),
		),
	);
const expectedMax = (w: number) => Math.min(Math.floor(0.6 * w), w - 90 - 480);

async function widths() {
	for (const w of [1280, 1440, 1600, 1920]) {
		await fresh(w);
		const max = expectedMax(w);
		const before = await state();
		check(
			before.present && before.onTop && before.hit === 12 && before.tab === "0",
			`${w}: the divider is there, on top, 12px wide and a tab stop`,
		);
		check(
			before.min === "300" &&
				before.max === String(max) &&
				before.lead === expectedDefault(w, max) &&
				before.now === String(before.lead) &&
				before.stored === null,
			`${w}: default ${before.lead}px of 300..${before.max}, nothing stored`,
		);
		await rowRight(`${w} default`);
		await shot(`desk-${w}-default`);

		// to the narrowest, watched frame by frame
		await startSampling();
		await drag(0, { steps: 30, release: false });
		const held = await state();
		check(
			held.lead === 300 && held.now === "300" && !held.sideways,
			`${w}: held at the narrow end: 300px (${held.lead}, value ${held.now})`,
		);
		await rowRight(`${w} during the drag, narrow end`);
		await b.mouse("mouseReleased", 0, held.y);
		await frames();
		const narrow = await state();
		check(
			narrow.lead === 300 &&
				!narrow.lean &&
				narrow.storedLean === "out" &&
				Math.abs(Number(narrow.stored) * w - 300) < 0.01,
			`${w}: released: 300px kept as a share of the window (${narrow.stored}), sitting back`,
		);

		// to the widest: the screen shrinks, the tab row must keep up in every frame
		await drag(w, { steps: 40, release: false });
		const wideHeld = await state();
		check(
			wideHeld.lead === max &&
				wideHeld.now === String(max) &&
				wideHeld.screen >= 480 &&
				wideHeld.lead <= 0.6 * w &&
				!wideHeld.sideways,
			`${w}: held at the wide end: ${wideHeld.lead}px (limit ${max}), screen ${wideHeld.screen}px, no sideways scroll`,
		);
		await rowRight(`${w} during the drag, wide end`);
		await shot(`desk-${w}-dragging-max`);
		await b.mouse("mouseReleased", w - 5, wideHeld.y);
		await frames();
		const seen = await stopSampling();
		const counts = [...new Set(seen.map((f) => f.tabs))];
		check(
			seen.length > 20 && seen.every((f) => f.cut.length === 0),
			`${w}: ${seen.length} painted frames through the drags, none with a cut-off tab (tab counts seen: ${counts.join(", ")})`,
		);
		await rowRight(`${w} after, wide end`);
		await shot(`desk-${w}-max`);

		// the middle
		const middle = Math.round((300 + max) / 2);
		await dragToWidth(middle);
		const mid = await state();
		check(
			Math.abs(mid.lead - middle) <= 1 &&
				mid.now === String(mid.lead) &&
				mid.text === `Conversation ${mid.lead} pixels wide` &&
				!mid.sideways,
			`${w}: dragged to the middle: ${mid.lead}px (asked ${middle})`,
		);
		await rowRight(`${w} after, middle`);

		// reload keeps it
		await open(DESK);
		const again = await state();
		check(
			again.lead === mid.lead && again.now === String(mid.lead),
			`${w}: a reload keeps ${mid.lead}px (got ${again.lead})`,
		);

		// no render of the shell or the plan per move, and the plan holds, then fits once
		await dragToWidth(max);
		await b.settle(500, 8_000);
		const s = await state();
		await b.mouse("mousePressed", s.x, s.y);
		await b.mouse("mouseMoved", s.x - 20, s.y, { held: true });
		await frames();
		const drawnAtStart = await planDrawing();
		await b.eval(`(() => {
			window.__props = ['.dk-desk', '.dk-desk__main', '.dk-plan'].map((sel) => {
				const el = document.querySelector(sel);
				const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
				return { el, key, was: el[key] };
			});
			return window.__props.every((p) => !!p.was);
		})()`);
		for (let i = 2; i <= 24; i++) {
			await b.mouse("mouseMoved", s.x - 20 * i, s.y, { held: true });
			await Bun.sleep(30);
		}
		await frames();
		const rendered = await b.eval<boolean[]>(
			"window.__props.map((p) => p.el[p.key] !== p.was)",
		);
		check(
			rendered.every((r) => !r),
			`${w}: 23 more moves rendered neither the shell nor the plan (shell, row, plan: ${rendered.join(", ")})`,
		);
		check(
			(await planDrawing()) === drawnAtStart,
			`${w}: the plan holds still while the divider moves`,
		);
		await b.mouse("mouseReleased", s.x - 480, s.y);
		await frames();
		await b.settle(500, 8_000);
		const refit = await planDrawing();
		await open(DESK);
		const asFresh = await planDrawing();
		check(
			refit === asFresh && refit.split("|").length > 6,
			`${w}: after the drag the plan is drawn exactly as a fresh load at that width draws it (${refit.split("|").length - 3} nodes)`,
		);
		await shot(`desk-${w}-after-drag`);
	}
}

async function keys() {
	await fresh(1440);
	const start = await state();
	// reached by Tab: it is between the conversation and the screen
	await b.eval(
		"document.querySelector('.dk-screen__tabs [role=\"tab\"]').focus()",
	);
	await b.key(["Shift", "Tab"]);
	check(
		(await state()).focused,
		"keys: Shift+Tab from the first screen tab reaches the divider",
	);
	await shot("focus-1440");
	const step = async (chord: string[], want: number, what: string) => {
		await b.key(chord);
		await frames();
		await Bun.sleep(250);
		const s = await state();
		check(
			s.lead === want && s.now === String(want) && s.focused && !s.sideways,
			`keys: ${what} gives ${want}px (got ${s.lead}, value ${s.now})`,
		);
		return s;
	};
	await step(["ArrowRight"], start.lead + 16, "Right");
	await step(["ArrowLeft"], start.lead, "Left");
	await step(["Shift", "ArrowRight"], start.lead + 64, "Shift+Right");
	await step(["Shift", "ArrowLeft"], start.lead, "Shift+Left");
	await step(["Home"], 300, "Home");
	await rowRight("keys: at Home");
	await step(["ArrowLeft"], 300, "Left at the narrowest");
	await step(["End"], 864, "End");
	await rowRight("keys: at End");
	await step(["ArrowRight"], 864, "Right at the widest");
	await open(DESK);
	check(
		(await state()).lead === 864,
		"keys: a reload keeps the keyboard's width",
	);
	await b.eval("document.querySelector('.dk-split').focus()");
	await step(["Enter"], start.lead, "Enter (reset)");
	check((await state()).stored === null, "keys: the reset forgets the width");

	// the bar: quiet at rest and after a mouse drag, a 3px bar on hover and for the keyboard
	const bar = () =>
		b.eval<string>(
			"getComputedStyle(document.querySelector('.dk-split'), '::before').width",
		);
	await open(DESK);
	await b.mouse("mouseMoved", 5, 5);
	await frames();
	check((await bar()) === "1px", `the line: 1px at rest (${await bar()})`);
	const at = await state();
	await b.mouse("mouseMoved", at.x, at.y);
	await frames();
	check(
		(await bar()) === "3px" &&
			(await b.eval<string>(
				"getComputedStyle(document.querySelector('.dk-split')).cursor",
			)) === "col-resize",
		"the line: a 3px bar with the resize cursor under the pointer",
	);
	await dragToWidth(640);
	await b.mouse("mouseMoved", 5, 5);
	await frames();
	check(
		(await bar()) === "1px" && (await state()).focused,
		`the line: quiet again after a mouse drag, though it keeps the focus (${await bar()})`,
	);
	await b.key(["ArrowRight"]);
	await frames();
	check(
		(await bar()) === "3px",
		`the line: a key then shows the focus bar (${await bar()})`,
	);

	// double-click resets
	await dragToWidth(700);
	check((await state()).lead === 700, "double-click: first dragged to 700px");
	const s = await state();
	for (const clicks of [1, 2]) {
		await b.mouse("mousePressed", s.x, s.y, { clicks });
		await b.mouse("mouseReleased", s.x, s.y, { clicks });
	}
	await frames();
	await Bun.sleep(300);
	const after = await state();
	check(
		after.lead === start.lead && after.stored === null,
		`double-click resets to the default (${after.lead}px)`,
	);

	// a single click resizes nothing and stores nothing
	await click(".dk-split");
	await Bun.sleep(700);
	const clicked = await state();
	check(
		clicked.lead === start.lead && clicked.stored === null,
		"a single click changes nothing",
	);

	// Alt+arrows are still history's with the divider focused
	await open(DESK);
	await click('.dk-screen__tabs [role="tab"]:nth-child(2)');
	await until(`location.pathname.endsWith('/board')`);
	await b.eval("document.querySelector('.dk-split').focus()");
	await b.key(["Alt", "ArrowLeft"]);
	check(
		await until(`location.pathname === '${DESK}'`),
		"keys: Alt+Left on the divider still goes back",
	);
}

async function lean() {
	await fresh(1440);
	const start = await state();
	await dragToWidth(620);
	await click(".dk-screen__lean");
	await Bun.sleep(500);
	let s = await state();
	check(
		s.lean && s.lead === 300 && s.now === "300" && !s.sideways,
		`lean: on is the 300px preset (${s.lead})`,
	);
	await rowRight("lean on");
	await click(".dk-screen__lean");
	await Bun.sleep(500);
	s = await state();
	check(
		!s.lean && s.lead === 620,
		`lean: off returns to the saved 620px (${s.lead})`,
	);
	await b.eval("document.activeElement?.blur()");
	await b.key(["\\"]);
	await Bun.sleep(500);
	await open(`${DESK}/board`);
	s = await state();
	check(
		s.lean && s.lead === 300,
		"lean: the choice stays across a tab change and a reload",
	);

	// pressing without moving, and pushing into the end, leave leaning on
	await click(".dk-split");
	await Bun.sleep(700);
	await drag(0);
	await b.eval("document.querySelector('.dk-split').focus()");
	await b.key(["ArrowLeft"]);
	await b.key(["Home"]);
	await Bun.sleep(300);
	s = await state();
	check(
		s.lean && s.lead === 300 && s.storedLean === "in",
		"lean: a click, a push past the narrow end, Left and Home change nothing",
	);

	await b.key(["ArrowRight"]);
	await Bun.sleep(400);
	s = await state();
	check(
		!s.lean && s.lead === 316 && s.storedLean === "out",
		`lean: Right while leaning in turns it off at 316px (${s.lead})`,
	);

	await click(".dk-screen__lean");
	await Bun.sleep(400);
	await dragToWidth(500);
	s = await state();
	check(
		!s.lean && s.lead === 500 && s.storedLean === "out",
		`lean: a drag while leaning in turns it off at the dragged width (${s.lead})`,
	);
	await click(".dk-screen__lean");
	await Bun.sleep(400);
	await click(".dk-screen__lean");
	await Bun.sleep(400);
	check(
		(await state()).lead === 500,
		"lean: and that width is what sitting back returns to",
	);

	await click(".dk-screen__lean");
	await Bun.sleep(400);
	await b.eval("document.querySelector('.dk-split').focus()");
	await b.key(["Enter"]);
	await Bun.sleep(400);
	s = await state();
	check(
		!s.lean && s.lead === start.lead && s.stored === null,
		"lean: a reset while leaning in sits back at the default",
	);

	// a width set on the plan is a manual choice: a run does not lean in over it
	await fresh(1440);
	await dragToWidth(520);
	await open(`${DESK}/runs/none`);
	s = await state();
	check(
		!s.lean && s.lead === 520,
		"lean: after sizing the panes, a run's screen does not lean in by itself",
	);
	await forget();
	await open(`${DESK}/runs/none`);
	check(
		(await state()).lean,
		"lean: with nothing chosen a run's screen still leans in below 1600",
	);
}

async function windowSizes() {
	await fresh(1920);
	await dragToWidth(800);
	const stored = (await state()).stored;
	for (const [w, want] of [
		[1440, 600],
		[1280, 533],
		[1000, 417],
		[960, 390],
		[871, 301],
		[1920, 800],
	] as const) {
		await size(w);
		await frames();
		const s = await state();
		check(
			s.lead === want &&
				s.now === String(want) &&
				s.max === String(expectedMax(w)) &&
				s.screen >= 480 &&
				s.stored === stored &&
				!s.sideways,
			`window ${w}: the saved share is ${s.lead}px (want ${want}), screen ${s.screen}px, storage untouched`,
		);
		await rowRight(`window ${w}`);
	}
	// a share that no longer fits is clamped, and comes back when it fits again
	await dragToWidth(1152);
	const widest = (await state()).stored;
	await size(960);
	let s = await state();
	check(
		s.lead === 390 && s.stored === widest,
		`window 960: 60% saved is clamped to ${s.lead}px (want 390)`,
	);
	await size(1920);
	check((await state()).lead === 1152, "window 1920 again: back to 1152px");

	for (const w of [870, 850, 821]) {
		await size(w);
		await open(DESK);
		s = await state();
		check(
			s.disabled === "true" && s.tab === null && s.now === null && !s.onTop,
			`window ${w}: no room, so the divider is disabled and not a tab stop`,
		);
		check(
			s.lead === 300 && s.stored === widest && !s.sideways,
			`window ${w}: no room to share, so the conversation is its narrowest (${s.lead}px)`,
		);
		const at = s.x;
		await drag(at + 200);
		check((await state()).lead === 300, `window ${w}: dragging does nothing`);
		await shot(`desk-${w}-disabled`);
	}
	await size(900);
	await forget();
	await open(DESK);
	s = await state();
	check(
		s.lead === 330 && s.max === "330" && s.screen >= 480,
		`window 900: the default gives way so the screen keeps 480px (${s.lead} / ${s.screen})`,
	);

	// the default is one continuous function of the window: one page, every width from the phone's edge up
	await size(821);
	await open(DESK);
	const widthNow = () =>
		b.eval<number>(
			"Math.round(document.querySelector('.dk-desk__lead').getBoundingClientRect().width)",
		);
	let was = await widthNow();
	let worst = { at: 821, jump: 0 };
	const off: string[] = [];
	for (let w = 822; w <= 1100; w++) {
		await b.setViewport(w, 900, 1);
		await frames();
		const lead = await widthNow();
		if (Math.abs(lead - was) > worst.jump)
			worst = { at: w, jump: Math.abs(lead - was) };
		const want = expectedDefault(w, Math.max(300, expectedMax(w)));
		if (Math.abs(lead - want) > 1) off.push(`${w}: ${lead} (want ${want})`);
		was = lead;
	}
	check(
		worst.jump <= 1 && off.length === 0,
		`default width, every window from 821 to 1100: never moves more than 1px per pixel (worst ${worst.jump}px at ${worst.at}) and is the formula's (${off.slice(0, 4).join(", ") || "all"})`,
	);

	await size(800);
	await open(DESK);
	const phone = await b.eval<{
		split: boolean;
		sideways: boolean;
		lead: number;
	}>(
		`({ split: !!document.querySelector('.dk-split'), sideways: document.scrollingElement.scrollWidth > innerWidth, lead: Math.round(document.querySelector('.dk-desk__lead').getBoundingClientRect().width) })`,
	);
	check(
		!phone.split && !phone.sideways && phone.lead === 800,
		`800 (phone layout): no divider, the conversation is the page (${phone.lead}px)`,
	);
	await shot("phone-800");

	// the window becomes a phone's in the middle of a drag
	await fresh(1440);
	const d = await drag(700, { release: false });
	await size(390, 844);
	await b.mouse("mouseReleased", 700, d.y);
	await size(1440);
	const stuck = await b.eval<boolean>(
		"'resizing' in document.querySelector('.dk-desk').dataset",
	);
	check(
		!stuck,
		"a drag cut off by the phone layout ends: nothing stays in 'resizing'",
	);
	await rowRight("after the cut-off drag");
	await dragToWidth(500);
	check((await state()).lead === 500, "and the next drag works");
}

/** The window resized under a held drag, to each of these: what is kept is what was drawn, as a share of the window it was drawn in. */
async function midResize() {
	for (const target of [1000, 850, 390]) {
		await fresh(1440);
		const from = await state();
		const x = from.x + (755 - from.lead);
		await drag(x, { release: false });
		check(
			(await state()).lead === 755,
			`mid-drag resize to ${target}: dragged to 755px and held`,
		);
		await size(target, target === 390 ? 844 : 900);
		const during = await b.eval<{
			resizing: boolean;
			stored: string | null;
			sideways: boolean;
		}>(
			`({ resizing: 'resizing' in document.querySelector('.dk-desk').dataset, stored: localStorage.getItem(${JSON.stringify(KEY)}), sideways: document.scrollingElement.scrollWidth > innerWidth })`,
		);
		check(
			!during.resizing &&
				Math.abs(Number(during.stored) * 1440 - 755) < 0.01 &&
				!during.sideways,
			`mid-drag resize to ${target}: the drag ended at once, keeping 755/1440 (stored ${during.stored})`,
		);
		// the button is still down: moving and letting go change nothing now
		await b.mouse("mouseMoved", 200, from.y, { held: true });
		await b.mouse("mouseReleased", 200, from.y);
		await frames();
		await size(1440);
		const back = await state();
		check(
			back.lead === 755 && Number(back.stored) < 1,
			`mid-drag resize to ${target}: back at 1440 the conversation is ${back.lead}px`,
		);
	}
	for (const [what, act] of [
		["the window loses the focus", "window.dispatchEvent(new Event('blur'))"],
		[
			"the tab is hidden",
			"(Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }), document.dispatchEvent(new Event('visibilitychange')), delete document.visibilityState, 1)",
		],
	] as const) {
		await fresh(1440);
		const from = await state();
		await drag(from.x + (640 - from.lead), { release: false });
		await b.eval(`(${act}, 1)`);
		await frames();
		await b.mouse("mouseMoved", from.x + 300, from.y, { held: true });
		await frames();
		const s = await state();
		check(
			s.lead === 640 && Math.abs(Number(s.stored) * 1440 - 640) < 0.01,
			`${what} mid-drag: the drag ends at 640px and later moves do nothing (${s.lead})`,
		);
		await b.mouse("mouseReleased", from.x + 300, from.y);
	}
}

/**
 * The reader's place in the conversation across every change of width. The
 * desk's own thread is filled with long messages (no lead runs in this check);
 * the line at the top of the view is marked by its first character and must
 * stay at its height.
 */
async function reading() {
	await fresh(1440);
	await b.waitFor(".dk-lead__thread .dk-narr", 20_000);
	await b.eval(`(() => {
		const thread = document.querySelector('.dk-lead__thread');
		const words = 'the retry queue keeps its order while the backoff policy spreads each attempt out and the dead letters wait for someone to read them ';
		for (let i = 0; i < 40; i++) {
			const d = document.createElement('div');
			d.className = 'dk-item dk-say';
			d.innerHTML = '<p class="dk-narr dk-reply"></p>';
			d.firstChild.textContent = 'Message ' + i + ': ' + words.repeat(1 + (i % 3));
			thread.append(d);
		}
		return 1;
	})()`);
	await Bun.sleep(400);
	/** Mark the first line fully under the fade; returns its words. */
	const markLine = () =>
		b.eval<string>(`(() => {
			const thread = document.querySelector('.dk-lead__thread');
			const view = thread.getBoundingClientRect();
			for (const p of thread.querySelectorAll('.dk-reply')) {
				const text = p.firstChild;
				const all = document.createRange();
				all.selectNodeContents(text);
				const line = [...all.getClientRects()].find((r) => r.top >= view.top + 42);
				if (!line) continue;
				const hit = document.caretPositionFromPoint(line.left + 1, line.top + line.height / 2);
				const range = document.createRange();
				range.setStart(hit.offsetNode, hit.offset);
				range.setEnd(hit.offsetNode, hit.offset + 1);
				window.__line = range;
				return hit.offsetNode.textContent.slice(hit.offset, hit.offset + 30);
			}
			return '';
		})()`);
	const lineAt = () =>
		b.eval<number>(
			"window.__line.getBoundingClientRect().top - document.querySelector('.dk-lead__thread').getBoundingClientRect().top",
		);
	const fromEnd = () =>
		b.eval<number>(
			"(() => { const t = document.querySelector('.dk-lead__thread'); return t.scrollHeight - t.scrollTop - t.clientHeight; })()",
		);
	const scrollTo = async (js: string) => {
		await b.eval(
			`(() => { const t = document.querySelector('.dk-lead__thread'); t.scrollTop = ${js}; return 1; })()`,
		);
		await frames();
		await Bun.sleep(150);
	};

	const changes: [string, () => Promise<unknown>][] = [
		["drag to the narrowest", () => dragToWidth(300)],
		["drag to the widest", () => dragToWidth(864)],
		["drag to the middle", () => dragToWidth(520)],
		["lean in", () => click(".dk-screen__lean")],
		["sit back", () => click(".dk-screen__lean")],
		["a narrower window", () => size(1100)],
		["the wide window again", () => size(1440)],
	];
	for (const place of ["t.scrollHeight * 0.45", "t.scrollHeight * 0.7"]) {
		await scrollTo(place);
		const said = await markLine();
		const start = await lineAt();
		let worst = 0;
		const seen: string[] = [];
		for (const [what, act] of changes) {
			await act();
			await Bun.sleep(500);
			const at = await lineAt();
			worst = Math.max(worst, Math.abs(at - start));
			seen.push(`${what} ${Math.round(at - start)}`);
		}
		check(
			said !== "" && worst <= 3,
			`reading "${said}…" at ${Math.round(start)}px: it stays there through every change of width (worst ${worst.toFixed(1)}px: ${seen.join(", ")})`,
		);
	}
	await shot("reading-1440");

	// pinned to the end: watched in every frame of a drag over the whole range
	await dragToWidth(520);
	await scrollTo("t.scrollHeight");
	await b.eval(`(() => {
		window.__ends = []; window.__sampling = true;
		const t = document.querySelector('.dk-lead__thread');
		const sample = () => {
			if (!window.__sampling) return;
			window.__ends.push(t.scrollHeight - t.scrollTop - t.clientHeight);
			requestAnimationFrame(() => setTimeout(sample, 0));
		};
		requestAnimationFrame(() => setTimeout(sample, 0));
		return 1;
	})()`);
	await dragToWidth(300);
	await dragToWidth(864);
	await dragToWidth(420);
	const ends = await b.eval<number[]>(
		"(window.__sampling = false, window.__ends)",
	);
	const worstEnd = Math.max(...ends);
	check(
		ends.length > 20 && worstEnd <= 1.5,
		`pinned to the end: at the end in all ${ends.length} painted frames of the drags (worst ${worstEnd.toFixed(1)}px off)`,
	);
	for (const [what, act] of changes) {
		await act();
		await Bun.sleep(500);
		const off = await fromEnd();
		check(
			off <= 1.5,
			`pinned to the end: after ${what}, still there (${off}px)`,
		);
	}
}

async function motion() {
	const probe = () =>
		b.eval<string>(
			"getComputedStyle(document.querySelector('.dk-desk__main')).transitionDuration",
		);
	/** The conversation's width in every frame for 300ms after `act`. */
	const watch = async (act: () => Promise<unknown>) => {
		await b.eval(`(() => {
			window.__w = [];
			const t0 = performance.now();
			const tick = () => {
				window.__w.push(Math.round(document.querySelector('.dk-desk__lead').getBoundingClientRect().width));
				if (performance.now() - t0 < 900) requestAnimationFrame(tick);
			};
			// the width before the act, read now: an instant jump can beat the first frame
			tick();
			return 1;
		})()`);
		await act();
		await Bun.sleep(1000);
		return [...new Set(await b.eval<number[]>("window.__w"))];
	};
	for (const allowed of [true, false]) {
		const name = allowed ? "motion allowed" : "reduced motion";
		await b.motion(allowed);
		await fresh(1440);
		await dragToWidth(700);
		await Bun.sleep(400);
		check((await probe()) === "0s", `${name}: at rest nothing transitions`);
		const leaning = await watch(() => click(".dk-screen__lean"));
		check(
			allowed ? leaning.length > 2 : leaning.length === 2,
			`${name}: leaning in ${allowed ? "eases" : "jumps"} (widths seen: ${leaning.length})`,
		);
		const back = await watch(() => click(".dk-screen__lean"));
		check(
			allowed ? back.length > 2 : back.length === 2,
			`${name}: sitting back ${allowed ? "eases" : "jumps"} (widths seen: ${back.length})`,
		);
		await b.eval("document.querySelector('.dk-split').focus()");
		const reset = await watch(() => b.key(["Enter"]));
		check(
			allowed ? reset.length > 2 : reset.length === 2,
			`${name}: a reset ${allowed ? "eases" : "jumps"} (widths seen: ${reset.length})`,
		);
		if (allowed) {
			await click(".dk-screen__lean");
			const during = await b.eval<string>(
				"getComputedStyle(document.querySelector('.dk-desk__main')).transitionDuration",
			);
			check(during === "0.12s", `${name}: the easing is 120ms (${during})`);
			// a drag that starts while the easing is still on
			await click(".dk-screen__lean");
			const s = await state();
			await b.mouse("mousePressed", s.x, s.y);
			await b.mouse("mouseMoved", s.x + 40, s.y, { held: true });
			await frames();
			check(
				(await probe()) === "0s",
				`${name}: nothing transitions during a drag`,
			);
			await b.mouse("mouseReleased", s.x + 40, s.y);
		} else {
			const s = await state();
			await b.mouse("mousePressed", s.x, s.y);
			await b.mouse("mouseMoved", s.x + 40, s.y, { held: true });
			await frames();
			check(
				(await probe()) === "0s",
				`${name}: nothing transitions during a drag`,
			);
			await b.mouse("mouseReleased", s.x + 40, s.y);
		}
		const keyed = await watch(async () => {
			await b.eval("document.querySelector('.dk-split').focus()");
			await b.key(["Shift", "ArrowRight"]);
		});
		check(
			keyed.length === 2,
			`${name}: a key step moves at once, without easing (widths seen: ${keyed.length})`,
		);
		// the app's own setting wins over the system's
		if (allowed) {
			await b.eval(
				"document.documentElement.setAttribute('data-motion', 'reduce')",
			);
			const quiet = await watch(() => click(".dk-screen__lean"));
			check(
				quiet.length === 2,
				`the app's reduce setting: leaning in jumps (widths seen: ${quiet.length})`,
			);
		}
	}
	await b.motion(false);
}

async function overlays(ids: string[]) {
	await fresh(1440);
	const id = ids[0] as string;
	await b.waitFor(`.dk-plan__canvas [data-id="${id}"]`, 15_000);
	await click(`.dk-plan__canvas [data-id="${id}"]`);
	check(
		await until("!!document.querySelector('.dk-peek')"),
		"a card's peek is open",
	);
	const s = await state();
	await b.mouse("mouseMoved", s.x, s.y);
	await b.mouse("mousePressed", s.x, s.y);
	await b.mouse("mouseMoved", s.x + 30, s.y, { held: true });
	await frames();
	check(
		await until("!document.querySelector('.dk-peek')", 2_000),
		"the peek closes when the drag starts",
	);
	await b.mouse("mouseMoved", s.x + 90, s.y, { held: true });
	await frames();
	check(
		(await state()).lead === s.lead + 90,
		"and the drag goes on under the closed peek",
	);
	await b.mouse("mouseReleased", s.x + 90, s.y);
	await Bun.sleep(500);

	await size(1100);
	await open(DESK);
	await click(".dk-tabrow > button.dk-tabrow__more:not([hidden])");
	check(
		await until(`!!document.querySelector('[role="menu"]')`),
		"the More menu is open",
	);
	const m = await state();
	await b.mouse("mousePressed", m.x, m.y);
	await b.mouse("mouseReleased", m.x, m.y);
	check(
		await until(`!document.querySelector('[role="menu"]')`, 2_000),
		"a press on the divider closes the menu",
	);
	await Bun.sleep(500);
	await dragToWidth(350);
	check((await state()).lead === 350, "and the next drag works");
}

async function touch(ids: string[]) {
	await b.touchDevice(1280, 900, 1);
	await open(DESK);
	await forget();
	await open(`${DESK}/settings`);
	const s = await state();
	check(s.present, "touch, 1280: the divider is there");
	const swipe = async (x: number, y: number, dx: number, dy: number) => {
		await b.touch("touchStart", x, y);
		for (let i = 1; i <= 12; i++) {
			await b.touch("touchMove", x + (dx * i) / 12, y + (dy * i) / 12);
			await Bun.sleep(30);
		}
		await b.touch("touchEnd", x + dx, y + dy);
		await frames();
		await Bun.sleep(500);
	};
	await swipe(s.x, s.y, 120, 6);
	const dragged = await state();
	check(
		dragged.lead === s.lead + 120 && !dragged.sideways,
		`touch: a finger drags the divider (${s.lead} to ${dragged.lead})`,
	);
	// the pages still scroll under a finger
	await b.waitFor(".dk-scaffold__page", 10_000);
	await b.settle(600, 10_000);
	const area = await b.eval<{
		x: number;
		y: number;
		room: number;
	} | null>(`(() => {
		const el = [...document.querySelectorAll('.dk-screen__body, .dk-screen__body *')]
			.find((e) => e.scrollHeight > e.clientHeight + 100 && /auto|scroll/.test(getComputedStyle(e).overflowY));
		if (!el) return null;
		el.setAttribute('data-scrolls', '');
		const r = el.getBoundingClientRect();
		return { x: r.left + r.width / 2, y: r.top + r.height * 0.7, room: el.scrollHeight - el.clientHeight };
	})()`);
	check(!!area, "touch: there is a page that scrolls");
	if (area) {
		await swipe(area.x, area.y, 0, -250);
		const top = await b.eval<number>(
			"document.querySelector('[data-scrolls]').scrollTop",
		);
		check(
			top > 50,
			`touch: a finger still scrolls the page (${Math.round(top)}px)`,
		);
		check(
			(await state()).lead === dragged.lead,
			"touch: and scrolling resizes nothing",
		);
	}
	await shot("touch-1280");
	// a peek under a finger's drag: a touch drag raises no click, which is what the popover itself waits for
	await open(DESK);
	const card = ids[0] as string;
	await b.waitFor(`.dk-plan__canvas [data-id="${card}"]`, 15_000);
	await b.settle(500, 8_000);
	const at = await b.eval<{ x: number; y: number }>(`(() => {
		const r = document.querySelector('.dk-plan__canvas [data-id="${card}"]').getBoundingClientRect();
		return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
	})()`);
	await b.touch("touchStart", at.x, at.y);
	await b.touch("touchEnd", at.x, at.y);
	check(
		await until("!!document.querySelector('.dk-peek')", 4_000),
		"touch: a tap on a card opens its peek",
	);
	await Bun.sleep(600);
	const d = await state();
	await swipe(d.x, d.y, -60, 4);
	check(
		await until("!document.querySelector('.dk-peek')", 2_000),
		"touch: a finger's drag of the divider closes the peek",
	);
	check((await state()).lead === d.lead - 60, "touch: and sizes the panes");
	await b.touchDevice(390, 844, 2);
	await open(DESK);
	check(
		await b.eval<boolean>("!document.querySelector('.dk-split')"),
		"touch, 390: the phone has no divider",
	);
}

/** Comparison pictures at three widths, light and Lamp. */
async function pictures() {
	for (const light of ["day", "lamp"]) {
		await b.setPreload(
			`try { localStorage.setItem('mfw:light', '${light}'); } catch {}`,
		);
		for (const w of [1280, 1440, 1920]) {
			await fresh(w);
			const lamp = () =>
				b.eval<boolean>("document.documentElement.dataset.light === 'lamp'");
			if ((await lamp()) !== (light === "lamp"))
				await click(".dk-chrome__wide--lamp");
			check(
				(await lamp()) === (light === "lamp"),
				`pictures ${w}: taken in the ${light} light`,
			);
			await shot(`picture-${w}-${light}-default`);
			const s = await state();
			await b.mouse("mouseMoved", s.x, s.y);
			await Bun.sleep(300);
			await shot(`picture-${w}-${light}-hover`);
			await dragToWidth(Number(s.max));
			await b.mouse("mouseMoved", 5, 5);
			await shot(`picture-${w}-${light}-widest`);
		}
	}
	await b.setPreload("");
}

try {
	server = await startDevServer({
		appDir,
		port: await freePort(),
		built: true,
		logFile: join(work, "server.log"),
		env: { MFW_HOME: home, HOME: work, TZ: "UTC", MFW_UI_SCAFFOLD: "" },
	});
	b = new ChromeBrowser();
	await b.launch({ binary: chrome, env: { TZ: "UTC", LANG: "en_US.UTF-8" } });
	await b.goto(`${server.base}/login`);
	const status = await b.eval<number>(browserSignInScript(server.base));
	if (status !== 200) throw new Error(`sign-in failed: HTTP ${status}`);
	await trpc(server.base, "system.addProject", {
		name: NAME,
		root: repo,
		integrationBranch: "main",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
	// A chain with two branches: a route wider than a narrow screen.
	const ids: string[] = [];
	for (const [title, after] of [
		["Retry queue", []],
		["Backoff policy", [0]],
		["Dead letters", [1]],
		["Metrics", [2]],
		["Alert rules", [3]],
		["Runbook", [4]],
		["Idempotency keys", [0]],
		["Signature checks", [6]],
	] as const) {
		const t = await trpc<{ id: string }>(server.base, "tasks.create", {
			project: NAME,
			title,
			dependsOn: after.map((i) => ids[i] as string),
		});
		ids.push(t.id);
	}
	for (const id of ids)
		await trpc(server.base, "tasks.move", { project: NAME, id, to: "ready" });
	b.takeIssues();

	const only = option("--only")?.split(",");
	for (const [name, run] of [
		["widths", widths],
		["keys", keys],
		["lean", lean],
		["window", windowSizes],
		["midresize", midResize],
		["reading", reading],
		["motion", motion],
		["overlays", () => overlays(ids)],
		["touch", () => touch(ids)],
		["pictures", pictures],
	] as const) {
		if (only && !only.includes(name)) continue;
		await run();
		const issues = b
			.takeIssues()
			// `/runs/none` is opened on purpose (a screen that leans in by itself): its one query, for a run that does not exist, fails and the client logs it
			.filter((i) => !/runs\.entries/.test(i.text));
		check(
			issues.length === 0,
			`${name}: no console errors, page exceptions or failed requests (${issues.map((i) => i.text).join(" / ")})`,
		);
	}
	console.log(`\n${passed} checks passed, ${failed} failed. Pictures: ${out}`);
} finally {
	await b?.close();
	await server?.stop();
}
process.exit(failed > 0 ? 1 : 0);
