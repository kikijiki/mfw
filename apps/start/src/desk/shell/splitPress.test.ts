/**
 * What a press on the divider does to the page, with fake elements and fake
 * events: the five things a drag promises that no render test can see (each
 * test here fails when its one line is taken out), and the ways a drag ends.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	closeWhenResizeStarts,
	endResizing,
	holdWhileResizing,
	isResizing,
	onResizeStart,
} from "./resizing";
import { pressDivider, sizingActions } from "./splitPress";

function events() {
	const on = new Map<string, Set<() => void>>();
	return {
		addEventListener: (type: string, run: () => void) => {
			on.set(type, (on.get(type) ?? new Set()).add(run));
		},
		removeEventListener: (type: string, run: () => void) => {
			on.get(type)?.delete(run);
		},
		fire: (type: string) => {
			for (const run of [...(on.get(type) ?? [])]) run();
		},
		listening: () => [...on.values()].reduce((n, set) => n + set.size, 0),
	};
}

function rig() {
	const log: string[] = [];
	const frames: (() => void)[] = [];
	let width = 1440;
	const win = events();
	const doc = Object.assign(events(), { visibilityState: "visible" });
	const handle = {
		dataset: {} as Record<string, string | undefined>,
		focus: () => log.push("focus"),
		setPointerCapture: (id: number) => log.push(`capture ${id}`),
		setAttribute: (name: string, value: string) =>
			log.push(`handle ${name}=${value}`),
	};
	const root = { dataset: {} as Record<string, string | undefined> };
	const grid = {
		style: {
			setProperty: (name: string, value: string) =>
				log.push(`grid ${name}=${value}`),
		},
	};
	const kept: [number, number][] = [];
	let lean = true;
	const drag = pressDivider({
		pointer: {
			pointerId: 7,
			clientX: 1000,
			preventDefault: () => log.push("prevent"),
		},
		handle,
		root,
		grid,
		startWidth: 500,
		windowWidth: () => width,
		requestFrame: (run) => frames.push(run),
		cancelFrame: () => {
			frames.length = 0;
		},
		win,
		doc,
		split: () => ({
			startResize: () => {
				lean = false;
				log.push("lean off");
			},
			resizeTo: (px, at) => {
				kept.push([px, at ?? 0]);
			},
		}),
		valueText: (px) => `${px}px`,
		done: () => log.push("done"),
	});
	return {
		log,
		drag,
		handle,
		root,
		win,
		doc,
		kept,
		lean: () => lean,
		frame: () => {
			for (const run of frames.splice(0)) run();
		},
		setWindow: (w: number) => {
			width = w;
		},
	};
}

describe("a press on the divider", () => {
	test("captures the pointer, so the drag keeps its moves and its release outside the 12px target", () => {
		const r = rig();
		expect(r.log).toContain("capture 7");
		expect(r.log[0]).toBe("prevent");
		r.drag.end();
	});

	test("says a resize began (what floats closes, what is expensive holds) and ended", () => {
		const seen: string[] = [];
		const stop = onResizeStart(() => seen.push("start"));
		const r = rig();
		expect(isResizing()).toBe(true);
		expect(seen).toEqual(["start"]);
		r.drag.end();
		expect(isResizing()).toBe(false);
		stop();
	});

	test("the first change of width turns leaning in off, once, and only a change", () => {
		const r = rig();
		expect(r.lean()).toBe(true);
		r.drag.move(1040);
		r.frame();
		r.drag.move(1080);
		r.frame();
		expect(r.log.filter((x) => x === "lean off")).toHaveLength(1);
		expect(r.lean()).toBe(false);
		r.drag.end();
		const still = rig();
		still.drag.end();
		expect(still.lean()).toBe(true);
	});

	test("each frame writes the width on the grid and the divider, never on the desk's root", () => {
		const r = rig();
		r.drag.move(1040);
		r.frame();
		expect(r.log).toContain("grid --dk-lead-w=540px");
		expect(r.log).toContain("handle aria-valuenow=540");
		expect(r.log).toContain("handle aria-valuetext=540px");
		expect(r.root.dataset.split).toBe("set");
		expect(r.root.dataset.resizing).toBe("");
		r.drag.end();
		expect(r.root.dataset.resizing).toBeUndefined();
		expect(r.handle.dataset.dragging).toBeUndefined();
		expect(r.kept).toEqual([[540, 1440]]);
	});

	test("a change of the window's width ends it, keeping what was drawn in the old window", () => {
		const r = rig();
		r.drag.move(1255);
		r.frame();
		r.setWindow(390);
		r.win.fire("resize");
		expect(r.kept).toEqual([[755, 1440]]);
		expect(isResizing()).toBe(false);
		expect(r.log.filter((x) => x === "done")).toHaveLength(1);
		expect(r.win.listening() + r.doc.listening()).toBe(0);
	});

	test("a resize that leaves the width alone (a touch keyboard, a URL bar) does not end it", () => {
		const r = rig();
		r.win.fire("resize");
		expect(isResizing()).toBe(true);
		r.drag.end();
	});

	test("losing the window (blur) or hiding the tab ends it; a visibility change that stays visible does not", () => {
		const a = rig();
		a.drag.move(1040);
		a.frame();
		a.win.fire("blur");
		expect(a.kept).toEqual([[540, 1440]]);
		expect(a.win.listening() + a.doc.listening()).toBe(0);
		const b = rig();
		b.doc.fire("visibilitychange");
		expect(isResizing()).toBe(true);
		b.doc.visibilityState = "hidden";
		b.doc.fire("visibilitychange");
		expect(isResizing()).toBe(false);
	});

	test("ended twice, by the release and then by anything else, it keeps one width once", () => {
		const r = rig();
		r.drag.move(1040);
		r.frame();
		r.drag.end();
		r.drag.end();
		r.win.fire("blur");
		expect(r.kept).toHaveLength(1);
		expect(r.log.filter((x) => x === "done")).toHaveLength(1);
		endResizing();
	});
});

describe("what listens for a resize", () => {
	test("an open peek closes when the drag starts; a closed one does not listen", () => {
		let closed = 0;
		expect(closeWhenResizeStarts(false, () => closed++)).toBeUndefined();
		const stop = closeWhenResizeStarts(true, () => closed++);
		const r = rig();
		expect(closed).toBe(1);
		r.drag.end();
		stop?.();
		const again = rig();
		expect(closed).toBe(1);
		again.drag.end();
	});

	test("the plan holds still while the divider moves and fits once at the end", () => {
		let reads = 0;
		const hold = holdWhileResizing(() => reads++);
		hold.measure();
		expect(reads).toBe(1);
		const r = rig();
		hold.measure();
		hold.measure();
		expect(reads).toBe(1);
		r.drag.end();
		expect(reads).toBe(2);
		hold.stop();
		const after = rig();
		after.drag.end();
		expect(reads).toBe(2);
	});

	test("the peek, the plan and the divider are wired to these", () => {
		const src = (path: string) =>
			readFileSync(join(import.meta.dir, path), "utf8");
		expect(src("../ui/Peek.tsx")).toMatch(
			/useEffect\(\s*\(\) => closeWhenResizeStarts\(open,/,
		);
		const plan = src("../plan/PlanScreen.tsx");
		expect(plan).toContain("holdWhileResizing(read)");
		expect(plan).toContain("new ResizeObserver(hold.measure)");
		expect(src("./Splitter.tsx")).toContain("pressDivider({");
		expect(src("./useDeskLayout.ts")).toContain("sizingActions({");
	});
});

describe("what sizing the panes does to the desk's choices", () => {
	function sizing(windowWidth: number) {
		const log: string[] = [];
		const stored = new Map<string, string>();
		const actions = sizingActions({
			stopEasing: () => log.push("no ease"),
			keepLean: (choice) => log.push(`lean ${choice}`),
			setFraction: (f) => log.push(`fraction ${f.toFixed(4)}`),
			storage: () => ({
				getItem: (k) => stored.get(k) ?? null,
				setItem: (k, v) => void stored.set(k, v),
				removeItem: (k) => void stored.delete(k),
			}),
			windowWidth: () => windowWidth,
		});
		return { log, stored, actions };
	}

	test("a drag's first change sits the desk back (leaning in off, kept) and stops any easing", () => {
		const s = sizing(1440);
		s.actions.startResize();
		expect(s.log).toEqual(["no ease", "lean out"]);
	});

	test("a width is kept as a share of the window it was drawn in, not of today's", () => {
		const s = sizing(390);
		s.actions.resizeTo(755, 1440);
		expect(s.stored.get("mfw:desk:lead-width")).toBe((755 / 1440).toFixed(6));
		expect(s.log).toEqual(["fraction 0.5243", "no ease", "lean out"]);
	});

	test("with no window given it is today's, and the width is clamped to what fits it", () => {
		const s = sizing(1440);
		s.actions.resizeTo(5000);
		expect(s.stored.get("mfw:desk:lead-width")).toBe((864 / 1440).toFixed(6));
	});

	test("a window with no divider keeps nothing: never a share above what could be drawn", () => {
		for (const w of [390, 820, 850]) {
			const s = sizing(w);
			s.actions.resizeTo(700, w);
			expect(s.stored.size).toBe(0);
			expect(s.log).toEqual([]);
		}
	});
});
