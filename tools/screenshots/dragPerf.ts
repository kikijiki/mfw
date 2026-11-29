/**
 * What a drag of the desk's divider costs on a busy desk, measured in the real
 * built app: how many times React committed, and how long the renderer spent
 * recalculating style and laying out, over a two-second drag with the mouse that
 * runs the whole range of the divider (so the tab row changes what it shows).
 */

import type { ChromeBrowser } from "./chrome.ts";

/** The budgets, from the work package that set them. */
export const MAX_COMMITS = 10;
export const MAX_STYLE_MS = 150;
const DRAG_MS = 2_000;

/** A stand-in for React's devtools hook: a production build reports every commit to it. Install before the page loads. */
export const COUNT_COMMITS = `
	window.__commits = 0;
	window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
		supportsFiber: true,
		renderers: new Map(),
		inject() { return 1; },
		checkDCE() {},
		onCommitFiberRoot() { window.__commits++; },
		onCommitFiberUnmount() {},
		onPostCommitFiberRoot() {},
		onScheduleFiberRoot() {},
	};
`;

interface DragCost {
	commits: number;
	styleMs: number;
	layoutMs: number;
	moves: number;
	ms: number;
	/** The tab counts the row showed on the way. */
	tabCounts: number[];
}

/** Drag from where the divider is to the widest, to the narrowest and back, in `DRAG_MS`. The page must have been loaded under `COUNT_COMMITS`. */
export async function dragCost(b: ChromeBrowser): Promise<DragCost> {
	const s = await b.eval<{ x: number; y: number; w: number }>(`(() => {
		const r = document.querySelector('.dk-split').getBoundingClientRect();
		return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: innerWidth };
	})()`);
	await b.eval(`(() => {
		window.__tabCounts = new Set();
		window.__watching = true;
		const tick = () => {
			if (!window.__watching) return;
			window.__tabCounts.add(document.querySelectorAll('.dk-screen__tabs [role="tab"]:not([hidden])').length);
			requestAnimationFrame(tick);
		};
		tick();
		return 1;
	})()`);
	await b.mouse("mouseMoved", s.x, s.y);
	await b.mouse("mousePressed", s.x, s.y);
	const commits0 = await b.eval<number>("window.__commits");
	const before = await b.metrics();
	const t0 = performance.now();
	// out to the wide end, over to the narrow end, and back: three legs of equal time
	const stops = [s.x, s.w - 20, 20, s.x];
	let moves = 0;
	for (;;) {
		const t = (performance.now() - t0) / DRAG_MS;
		if (t >= 1) break;
		const leg = Math.min(2, Math.floor(t * 3));
		const part = t * 3 - leg;
		const from = stops[leg] as number;
		const to = stops[leg + 1] as number;
		await b.mouse("mouseMoved", from + (to - from) * part, s.y, { held: true });
		moves++;
		await Bun.sleep(12);
	}
	const ms = performance.now() - t0;
	const after = await b.metrics();
	const commits = (await b.eval<number>("window.__commits")) - commits0;
	await b.mouse("mouseReleased", s.x, s.y);
	const tabCounts = await b.eval<number[]>(
		"(window.__watching = false, [...window.__tabCounts])",
	);
	const delta = (k: string) => ((after[k] ?? 0) - (before[k] ?? 0)) * 1000;
	return {
		commits,
		styleMs: delta("RecalcStyleDuration"),
		layoutMs: delta("LayoutDuration"),
		moves,
		ms,
		tabCounts,
	};
}
