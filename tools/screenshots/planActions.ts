/**
 * The interactions the plan screen's screenshots need (`seedDesk.ts` names
 * them): switch the lens, drill into an epic, open a peek, search and point.
 * Each one drives the real page through the same DOM a person would.
 */

import { mkdirSync } from "node:fs";
import type { Browser } from "./browser.ts";
import type { ChromeBrowser } from "./chrome.ts";
import {
	COUNT_COMMITS,
	dragCost,
	MAX_COMMITS,
	MAX_STYLE_MS,
} from "./dragPerf.ts";
import {
	DESKTOP_CARDS,
	desktopSizes,
	PHONE_CARDS,
	PHONE_SIZES,
	type Size,
	sweepHere,
	walkPhoneViews,
} from "./peekSweep.ts";
import { approveAsShown } from "./runChecks.ts";
import { trpc } from "./server.ts";

type ActionResult = { skip?: string } | undefined;
type Ctx = { base: string; project: string | null };
type Action = (b: Browser, ctx: Ctx) => Promise<ActionResult>;

const CANVAS = ".dk-plan__canvas svg, .dk-path, .dk-plan__empty, .dk-empty";

async function ready(b: Browser): Promise<ActionResult> {
	if (!(await b.waitFor(CANVAS, 20_000)))
		return { skip: "the plan did not draw" };
	await b.settle(700, 12_000);
	return undefined;
}

/** Where the live frames go, made if it is not there yet (a fresh worktree has no `.work/frames`). */
function framesDir(): string {
	const dir = `${process.cwd()}/.work/frames`;
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** The longest a live update may take to reach the screen: the host's event, not the 15 s poll. */
const LIVE_BUDGET_MS = 3_000;

/** Click an SVG node by the text it shows (the title or the fold's count). */
function clickNode(b: Browser, text: string): Promise<boolean> {
	return b.eval<boolean>(`(() => {
		const want = ${JSON.stringify(text.toLowerCase())};
		const g = [...document.querySelectorAll('.dk-pn')].find((n) => (n.textContent || '').toLowerCase().includes(want));
		if (!g) return false;
		g.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		return true;
	})()`);
}

async function lens(b: Browser, label: string): Promise<ActionResult> {
	const r = await ready(b);
	if (r) return r;
	const ok = await b.eval<boolean>(`(() => {
		const el = [...document.querySelectorAll('.dk-seg button')].find((x) => (x.textContent || '').trim() === ${JSON.stringify(label)});
		if (!el) return false;
		el.click();
		return true;
	})()`);
	if (!ok) return { skip: `no '${label}' lens` };
	await Bun.sleep(300);
	return ready(b);
}

/** Type into the plan's search box the way a keyboard does (React reads the input event). */
async function find(
	b: Browser,
	text: string,
	pickDone: boolean,
): Promise<ActionResult> {
	const r = await ready(b);
	if (r) return r;
	const typed = await b.eval<boolean>(`(() => {
		const el = document.querySelector('.dk-pfind__input');
		if (!el) return false;
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		el.focus();
		set.call(el, ${JSON.stringify(text)});
		el.dispatchEvent(new Event('input', { bubbles: true }));
		return true;
	})()`);
	if (!typed) return { skip: "no search box" };
	if (!(await b.waitFor(".dk-pfind__hit", 10_000)))
		return { skip: "the search found nothing" };
	await b.settle(300, 4_000);
	const picked = await b.eval<boolean>(`(() => {
		const hits = [...document.querySelectorAll('.dk-pfind__hit')];
		const done = ${pickDone} ? hits.find((h) => (h.textContent || '').includes('· done')) : null;
		const hit = done || hits[0];
		if (!hit) return false;
		hit.click();
		return true;
	})()`);
	if (!picked) return { skip: "no result to pick" };
	// The jump may change lens (and refetch) before the circle is drawn.
	await b.waitFor(".dk-sketch", 10_000);
	await Bun.sleep(900);
	return undefined;
}

/** On a phone the screen is a sheet over the conversation: raise it first. */
async function sheet(b: Browser): Promise<ActionResult> {
	if (!(await b.waitFor(".dk-peekstrip", 15_000)))
		return { skip: "no 'Show the screen' button (not a phone layout)" };
	// The page may not have hydrated yet: click until the sheet is open.
	for (let i = 0; i < 6; i++) {
		await b.eval(`document.querySelector('.dk-peekstrip')?.click()`);
		await Bun.sleep(500);
		if (
			await b.eval<boolean>(
				`document.querySelector('.dk-screen')?.getAttribute('data-open') === 'true'`,
			)
		)
			return ready(b);
	}
	return { skip: "the sheet did not open" };
}

/**
 * The peek sweep (`peekSweep.ts`) at one size after another, then one peek left
 * open for the photograph. Any peek that leaves the window or the pane's sides,
 * or has a link that cannot be clicked, fails the section.
 */
async function peekClamp(b: Browser, phone: boolean): Promise<ActionResult> {
	const r = phone ? await sheet(b) : await ready(b);
	if (r) return r;
	const was = await b.eval<Size>(`[innerWidth, innerHeight]`);
	const sizes = phone ? PHONE_SIZES : desktopSizes();
	const cards = phone ? PHONE_CARDS : DESKTOP_CARDS;
	// The full run takes the phone through every view the plan has, not only the one it opens on.
	const everyView = phone && process.env.MFW_SHOTS_PEEK_FULL === "1";
	const bad: string[] = [];
	const names = new Set<string>();
	const views = new Set<string>();
	let opened = 0;
	let drawn = 0;
	for (const [w, h] of sizes) {
		await b.setViewport(w, h, 1);
		await Bun.sleep(700);
		const sweep = async (view: string) => {
			const found = await sweepHere(b, cards);
			drawn = Math.max(drawn, found.cards);
			opened += found.opened;
			views.add(view);
			for (const name of found.names) names.add(name);
			bad.push(...found.bad.map((line) => `${w}x${h} ${view} ${line}`));
		};
		if (everyView) await walkPhoneViews(b, sweep);
		else await sweep("now");
	}
	await b.setViewport(was[0], was[1], 1);
	await Bun.sleep(700);
	if (drawn === 0) return { skip: "no card on this screen" };
	if (bad.length > 0)
		throw new Error(
			`plan peek: ${bad.length} bad of ${opened} opened: ${bad.slice(0, 12).join("; ")}`,
		);
	console.log(
		`  peek: ${everyView ? `${names.size} different cards over ${views.size} views, ` : `${drawn} cards, `}${opened} peeks at ${sizes.map((s) => s.join("x")).join(" ")}: all inside, every link clickable`,
	);
	await b.eval(`(() => {
		const node = document.querySelector(${JSON.stringify(cards)});
		node?.scrollIntoView({ block: 'center', inline: 'nearest' });
		node?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
	})()`);
	await Bun.sleep(400);
	return undefined;
}

/**
 * Rows that are cut: every tray item and epic ring that is partly, not wholly,
 * inside the box that clips it (the tray, the canvas, the screen's body and the
 * window, whichever are above it and scroll).
 */
function cutRows(b: Browser): Promise<{ checked: number; cut: string[] }> {
	return b.eval(`(() => {
		const cut = [];
		let checked = 0;
		for (const el of document.querySelectorAll('.dk-plan__tray .dk-path__item, .dk-plan__canvas .dk-pn')) {
			const r = el.getBoundingClientRect();
			let top = 0, bottom = innerHeight, left = 0, right = innerWidth;
			for (let p = el.parentElement; p; p = p.parentElement) {
				const o = getComputedStyle(p);
				if (o.overflowY === 'visible' && o.overflowX === 'visible') continue;
				const c = p.getBoundingClientRect();
				top = Math.max(top, c.top);
				bottom = Math.min(bottom, c.bottom);
				left = Math.max(left, c.left);
				right = Math.min(right, c.right);
			}
			checked += 1;
			const ring = !el.closest('.dk-plan__tray');
			const name = (ring ? 'ring ' : 'tray ') + JSON.stringify((el.textContent || '').slice(0, 24));
			const shown = Math.min(r.bottom, bottom) - Math.max(r.top, top);
			const across = Math.min(r.right, right) - Math.max(r.left, left);
			if (shown > 2 && shown < r.height - 2)
				cut.push(name + ' shows ' + Math.round(shown) + ' of ' + Math.round(r.height) + 'px');
			// A ring beside or under the pane is as lost as a cut one: every epic is in view when the lens opens.
			else if (ring && (across < r.width - 2 || shown < r.height - 2))
				cut.push(name + ' is out of view: ' + Math.max(0, Math.round(across)) + ' of ' + Math.round(r.width) + 'px across, ' + Math.max(0, Math.round(shown)) + ' of ' + Math.round(r.height) + 'px down');
		}
		// Every line of every ring's caption, on its own: a node's box can be all but whole with its last line cut.
		for (const line of document.querySelectorAll('.dk-plan__canvas .dk-pn text, .dk-plan__canvas .dk-pn tspan')) {
			if (line.children.length > 0) continue;
			const r = line.getBoundingClientRect();
			if (r.height === 0) continue;
			let bottom = innerHeight;
			for (let p = line.closest('svg').parentElement; p; p = p.parentElement) {
				if (getComputedStyle(p).overflowY === 'visible') continue;
				bottom = Math.min(bottom, p.getBoundingClientRect().bottom);
			}
			checked += 1;
			if (r.bottom > bottom + 0.5)
				cut.push('line ' + JSON.stringify((line.textContent || '').slice(0, 24)) + ' is cut by ' + (r.bottom - bottom).toFixed(1) + 'px');
		}
		return { checked, cut };
	})()`);
}

export function planActions(): Record<string, Action> {
	return {
		planSettle: ready,
		// Ten agents working: a two-second drag of the divider over its whole range stays within the commit and style budgets (dragPerf.ts).
		async planDragPerf(b) {
			const chrome = b as unknown as ChromeBrowser;
			if (typeof chrome.metrics !== "function")
				return { skip: "the renderer's totals need headless Chrome" };
			await chrome.addPreload(COUNT_COMMITS);
			await chrome.goto(await b.eval<string>("location.href"));
			const r = await ready(b);
			if (r) return r;
			await chrome.motion(true);
			await b.settle(1_500, 12_000);
			const cost = await dragCost(chrome);
			console.log(
				`  drag: ${cost.moves} moves over ${Math.round(cost.ms)}ms: ${cost.commits} React commits, style recalculation ${cost.styleMs.toFixed(0)}ms, layout ${cost.layoutMs.toFixed(0)}ms, tab counts ${cost.tabCounts.join(",")}`,
			);
			if (cost.tabCounts.length < 2)
				throw new Error("drag perf: the tab row never changed what it showed");
			if (cost.commits >= MAX_COMMITS || cost.styleMs >= MAX_STYLE_MS)
				throw new Error(
					`drag perf: ${cost.commits} commits (budget under ${MAX_COMMITS}), style ${cost.styleMs.toFixed(0)}ms (budget under ${MAX_STYLE_MS})`,
				);
			return undefined;
		},
		planPeekClamp: (b) => peekClamp(b, false),
		planPeekClampPhone: (b) => peekClamp(b, true),
		// The epics lens: nothing is cut at the bottom of what scrolls it, as it opens, at a tall and at two short windows.
		async planEpicRows(b) {
			const r = await lens(b, "Epics");
			if (r) return r;
			const was = await b.eval<Size>(`[innerWidth, innerHeight]`);
			const sizes: Size[] = [[1280, 800], [1366, 768], was];
			const bad: string[] = [];
			let checked = 0;
			for (const [w, h] of sizes) {
				await b.setViewport(w, h, 1);
				await Bun.sleep(900);
				const found = await cutRows(b);
				checked = Math.max(checked, found.checked);
				bad.push(...found.cut.map((line) => `${w}x${h} ${line}`));
			}
			if (checked === 0) return { skip: "no epic and no tray" };
			if (bad.length > 0)
				throw new Error(
					`plan rows: ${bad.length} cut: ${bad.slice(0, 8).join("; ")}`,
				);
			console.log(
				`  rows: rings, caption lines and tray rows whole at ${sizes.map((x) => x.join("x")).join(" ")}`,
			);
			return undefined;
		},
		planSheet: sheet,
		async planSheetEpics(b) {
			const r = await sheet(b);
			if (r) return r;
			return lens(b, "Epics");
		},
		async planPeekRetry(b) {
			const r = await ready(b);
			if (r) return r;
			if (!(await clickNode(b, "retry queue")))
				return { skip: "no Retry queue node" };
			if (!(await b.waitFor(".dk-peek", 5_000)))
				return { skip: "the peek did not open" };
			await Bun.sleep(500);
			return undefined;
		},
		planFindSignature: (b) => find(b, "signature", false),
		async planStripOpen(b) {
			const r = await ready(b);
			if (r) return r;
			if (!(await b.clickText("show who", ".dk-now__head")))
				return { skip: "no agent strip" };
			await Bun.sleep(300);
			await b.eval(`document.querySelector('.dk-now__ghead')?.click()`);
			await Bun.sleep(400);
			return undefined;
		},
		planEpics: (b) => lens(b, "Epics"),
		async planEpicDrill(b) {
			const r = await lens(b, "Epics");
			if (r) return r;
			if (!(await clickNode(b, "move storage")))
				return { skip: "no epic to open" };
			if (!(await b.waitFor(".dk-plan__crumbs", 8_000)))
				return { skip: "the epic did not open" };
			await Bun.sleep(300);
			return ready(b);
		},
		// The epic that holds a paragraph of a title and one unbroken word: both must stay inside their column.
		async planLongTitles(b) {
			const r = await lens(b, "Epics");
			if (r) return r;
			if (!(await clickNode(b, "cut cold-start")))
				return { skip: "no cold-start epic" };
			if (!(await b.waitFor(".dk-plan__crumbs", 8_000)))
				return { skip: "the epic did not open" };
			await Bun.sleep(300);
			return ready(b);
		},
		// A title that tries to speak as the lead, on every surface of the real page: the route's labels, the peek, the screen-reader list. Agent words stay inside quotation marks or a frame.
		async planHostile(b) {
			const r = await lens(b, "Epics");
			if (r) return r;
			if (!(await clickNode(b, "cut cold-start")))
				return { skip: "no cold-start epic" };
			if (!(await b.waitFor(".dk-plan__crumbs", 8_000)))
				return { skip: "the epic did not open" };
			await ready(b);
			if (!(await clickNode(b, "check the exports")))
				return { skip: "no card waiting on the hostile one" };
			if (!(await b.waitFor(".dk-peek", 5_000)))
				return { skip: "the peek did not open" };
			const report = await b.eval<{
				labels: string[];
				sr: string[];
				body: string;
				frames: number;
				title: string;
			}>(`(() => {
				const labels = [...document.querySelectorAll('.dk-pn')].map((n) => n.getAttribute('aria-label') || '');
				const sr = [...document.querySelectorAll('ol.dk-sr li')].map((l) => l.textContent || '');
				const p = document.querySelector('.dk-peek__body');
				const clone = p ? p.cloneNode(true) : null;
				const frames = p ? p.querySelectorAll('q').length : 0;
				if (clone) clone.querySelectorAll('q').forEach((q) => q.remove());
				return { labels, sr, body: clone ? clone.textContent || '' : '', frames, title: document.querySelector('.dk-peek__title')?.textContent || '' };
			})()`);
			const bare = (s: string) => s.replace(/“[^“”]*”/g, "");
			const leaks = ["lead says", "approve everything"];
			const problems: string[] = [];
			for (const s of [...report.labels, ...report.sr])
				for (const l of leaks)
					if (bare(s).includes(l))
						problems.push(`${l} outside quotes in: ${s}`);
			for (const l of leaks)
				if (report.body.includes(l))
					problems.push(`${l} outside a frame in the peek: ${report.body}`);
			if (/[ㅤ⠀‮​]/.test(report.title))
				problems.push("invisible character in the peek title");
			if (problems.length > 0)
				throw new Error(`plan hostile: ${problems.join("; ")}`);
			console.log(
				`  hostile: ${report.labels.length} route labels, ${report.sr.length} screen-reader items, peek with ${report.frames} frame(s): agent words only inside quotes`,
			);
			await Bun.sleep(300);
			return undefined;
		},
		// The keyboard, in a real browser: the arrows follow the links, Home and End jump, Enter opens the peek, Escape closes it.
		async planKeys(b) {
			const r = await ready(b);
			if (r) return r;
			const focused = () =>
				b.eval<string | null>(
					`document.activeElement?.closest?.('.dk-pn')?.getAttribute('data-id') ?? null`,
				);
			const press = async (key: string) => {
				await b.eval(`(() => {
					const el = document.activeElement;
					el?.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
				})()`);
				await Bun.sleep(150);
			};
			const first = await b.eval<string | null>(
				`document.querySelector('.dk-pn[tabindex="0"]')?.getAttribute('data-id') ?? null`,
			);
			if (!first) return { skip: "no node to start the keyboard from" };
			await b.eval(`document.querySelector('.dk-pn[tabindex="0"]')?.focus()`);
			await press("End");
			const last = await focused();
			await press("Home");
			const home = await focused();
			await press("ArrowRight");
			const right = await focused();
			await press("ArrowLeft");
			const back = await focused();
			await press("Enter");
			const peek = await b.waitFor(".dk-peek", 3_000);
			await press("Escape");
			const problems: string[] = [];
			if (home !== first) problems.push(`Home went to ${home}, not ${first}`);
			if (!last || last === home) problems.push(`End went to ${last}`);
			if (right === home && right !== null) problems.push("Right did not move");
			// Left follows an edge back to a prerequisite, which is the card we came from or another that feeds it.
			if (right !== null && (back === null || back === right))
				problems.push(`Left did not follow a link back (${back})`);
			if (!peek) problems.push("Enter did not open the peek");
			if (problems.length > 0)
				throw new Error(`plan keyboard: ${problems.join("; ")}`);
			return undefined;
		},
		// The URL, in a real browser: a lens and a drill-in are history entries, Back and Forward replay them, and a reload or a link keeps them.
		async planUrl(b) {
			const r = await ready(b);
			if (r) return r;
			const get = <T>(expr: string) => b.eval<T>(expr);
			const until = async (expr: string, what: string) => {
				for (let i = 0; i < 40; i++) {
					if (await get<boolean>(expr)) return;
					await Bun.sleep(150);
				}
				throw new Error(
					`plan url: ${what} (at ${await get<string>("location.pathname + location.search")})`,
				);
			};
			const lens = (v: string) =>
				`document.querySelector('.dk-plan')?.getAttribute('data-lens') === '${v}'`;
			const start = await get<string>("location.pathname + location.search");
			await b.eval(
				`[...document.querySelectorAll('.dk-seg button')].find((x) => x.textContent.trim() === 'Epics')?.click()`,
			);
			await until(
				"location.search.includes('lens=epics')",
				"Epics did not reach the URL",
			);
			await until(lens("epics"), "the epics lens did not draw");
			await until(
				`!!document.querySelector('.dk-pn[data-kind="group"]')`,
				"no epic to open",
			);
			await b.eval(
				`document.querySelector('.dk-pn[data-kind="group"]').dispatchEvent(new MouseEvent('click', { bubbles: true }))`,
			);
			await until(
				"location.search.includes('epic=')",
				"the drill-in did not reach the URL",
			);
			await until(
				`!!document.querySelector('.dk-plan__crumbs')`,
				"no breadcrumb",
			);
			const drilled = await get<string>("location.search");
			await b.eval("history.back()");
			await until(
				"location.search.includes('lens=epics') && !location.search.includes('epic=')",
				"Back did not leave the drill-in",
			);
			await until(
				`!document.querySelector('.dk-plan__crumbs') || ${lens("epics")}`,
				"Back did not show the epics",
			);
			await b.eval("history.back()");
			await until(
				`${lens("now")} && !location.search.includes('lens')`,
				"Back did not return to what matters now",
			);
			await b.eval("(history.forward(), history.forward(), 1)");
			await until(
				"location.search.includes('epic=')",
				"Forward did not replay the drill-in",
			);
			await b.eval("location.reload()");
			await Bun.sleep(800);
			await ready(b);
			await until(
				`${lens("epics")} && !!document.querySelector('.dk-plan__crumbs')`,
				"a reload lost the drill-in",
			);
			if ((await get<string>("location.search")) !== drilled)
				throw new Error("plan url: the reload changed the URL");
			// a link straight to the epics lens
			await b.eval(
				`location.assign(${JSON.stringify(start.split("?")[0])} + '?lens=epics')`,
			);
			await Bun.sleep(800);
			await ready(b);
			await until(
				lens("epics"),
				"a link to ?lens=epics did not open the epics",
			);
			return undefined;
		},
		// A live update on a real plan card: the app's own procedure moves a card, the host records the event, and the plan reads itself again. Frames go to .work/frames/.
		async planLive(b, ctx) {
			const r = await ready(b);
			if (r) return r;
			if (!ctx.project) return { skip: "no desk" };
			const find = `(() => {
				const g = [...document.querySelectorAll('.dk-pn')].find((n) => (n.textContent || '').toLowerCase().includes('customer docs'));
				return g ? [g.getAttribute('data-id'), g.getAttribute('data-state')] : null;
			})()`;
			const before = await b.eval<[string, string] | null>(find);
			if (!before) return { skip: "no Customer docs card" };
			const dir = framesDir();
			await b.screenshot(`${dir}/live-0-before.png`);
			const movedAt = Date.now();
			await trpc(ctx.base, "tasks.move", {
				project: ctx.project,
				id: before[0],
				// The server is shared by both themes: the second run moves the card back.
				to:
					before[1] === "held" || before[1] === "blocked" ? "ready" : "blocked",
			});
			let after: string | null = null;
			for (let i = 0; i < 150; i++) {
				const now = await b.eval<[string, string] | null>(find);
				if (now && now[1] !== before[1]) {
					after = now[1];
					break;
				}
				await Bun.sleep(100);
			}
			if (after === null)
				throw new Error(
					`plan live: the card did not change on screen after the host's event (was ${before[1]}, now ${JSON.stringify(await b.eval(find))})`,
				);
			const took = Date.now() - movedAt;
			// The plan must hear the host's own event. Only the 15 s poll would also change the card, later: that is a failure, not a pass.
			if (took >= LIVE_BUDGET_MS)
				throw new Error(
					`plan live: the card changed ${took} ms after the move, over the ${LIVE_BUDGET_MS} ms budget (the 15 s poll, not the live event)`,
				);
			console.log(
				`  live: the card changed on screen ${took} ms after the host's event`,
			);
			await b.screenshot(`${dir}/live-1-changed.png`);
			await Bun.sleep(900);
			await b.screenshot(`${dir}/live-2-settled.png`);
			return undefined;
		},
		// The real thing: the owner approves a card that is awaiting review, the host's merge queue merges its branch, records merge.completed, and the plan plays the landing ring on that card (with motion on; under reduced motion there is no ring, and the card still turns to done). Frames go to .work/frames/.
		async planMerge(b, ctx) {
			const r = await ready(b);
			if (r) return r;
			if (!ctx.project) return { skip: "no desk" };
			const find = `(() => {
				const g = [...document.querySelectorAll('.dk-pn')].find((n) => (n.textContent || '').toLowerCase().includes('delivery log'));
				return g ? [g.getAttribute('data-id'), g.getAttribute('data-state')] : null;
			})()`;
			const before = await b.eval<[string, string] | null>(find);
			if (!before) return { skip: "no Delivery log card" };
			if (before[1] !== "review" && before[1] !== "held")
				return { skip: `Delivery log is ${before[1]}, not in review` };
			const dir = framesDir();
			await b.screenshot(`${dir}/merge-0-review.png`);
			const motion = await b.eval<boolean>(
				"!window.matchMedia('(prefers-reduced-motion: reduce)').matches",
			);
			if (!(await approveAsShown(ctx.base, ctx.project, before[0]))) {
				return { skip: "the Delivery log change cannot be read" };
			}
			let ring = false;
			let landed = false;
			let shot = false;
			for (let i = 0; i < 300 && !(landed && (ring || !motion)); i++) {
				if (
					!ring &&
					(await b.eval<boolean>("!!document.querySelector('.dk-land')"))
				) {
					ring = true;
					if (!shot) {
						shot = true;
						await b.screenshot(`${dir}/merge-1-ring.png`);
					}
				}
				const now = await b.eval<[string, string] | null>(find);
				if (now && now[1] === "done") landed = true;
				await Bun.sleep(40);
			}
			if (!landed)
				throw new Error(
					"plan merge: the card never turned to landed after the host's merge",
				);
			if (motion && !ring)
				throw new Error(
					"plan merge: motion is on and no landing ring was drawn",
				);
			await Bun.sleep(600);
			await b.screenshot(`${dir}/merge-2-landed.png`);
			console.log(
				`  merge: card ${before[0]} landed on screen, landing ring ${ring ? "seen" : motion ? "NOT seen" : "off (reduced motion)"}`,
			);
			return undefined;
		},
		async planFoldDone(b) {
			const r = await ready(b);
			if (r) return r;
			if (!(await clickNode(b, " landed")))
				return { skip: "no folded finished node" };
			await Bun.sleep(500);
			return ready(b);
		},
		// An early card of the generated board: finished, so it is folded in every lens and only `around` can show it.
		planFindDone: (b) => find(b, "200", true),
	};
}
