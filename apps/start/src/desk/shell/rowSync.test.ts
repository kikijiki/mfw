import { describe, expect, test } from "bun:test";
import { createRowSync, paintRow } from "./rowSync";
import type { TabFit } from "./tabFit";

const fit = (shown: number[], overflow: number[]): TabFit => ({
	shown,
	overflow,
});

describe("painting the row", () => {
	const els = () => ({
		tabs: [{ hidden: false }, { hidden: false }, { hidden: false }],
		more: { hidden: false },
	});

	test("what overflows is hidden, what fits is shown, and More is there only with something in it", () => {
		const e = els();
		paintRow(e.tabs, e.more, fit([0, 2], [1]));
		expect(e.tabs.map((t) => t.hidden)).toEqual([false, true, false]);
		expect(e.more.hidden).toBe(false);
		paintRow(e.tabs, e.more, fit([0, 1, 2], []));
		expect(e.tabs.map((t) => t.hidden)).toEqual([false, false, false]);
		expect(e.more.hidden).toBe(true);
	});

	test("with no fit (the phone, or not measured) every tab shows and there is no More", () => {
		const e = els();
		paintRow(e.tabs, e.more, fit([0], [1, 2]));
		paintRow(e.tabs, e.more, null);
		expect(e.tabs.every((t) => !t.hidden)).toBe(true);
		expect(e.more.hidden).toBe(true);
	});

	test("a tab or More that is not in the page yet is skipped", () => {
		expect(() =>
			paintRow([null, { hidden: false }], null, fit([1], [0])),
		).not.toThrow();
	});
});

describe("a drag never renders the row; the DOM follows each frame, React only when the set changes", () => {
	function rig() {
		const log: string[] = [];
		let resizing = false;
		let now: TabFit | null = null;
		const sync = createRowSync({
			current: () => now,
			paint: (f) => log.push(`paint ${f ? f.overflow.join() : "all"}`),
			commit: () => log.push("commit"),
			resizing: () => resizing,
		});
		return {
			log,
			sync,
			resize: (on: boolean) => {
				resizing = on;
			},
			measured: (f: TabFit | null) => {
				now = f;
				sync.measured();
			},
		};
	}

	test("each reading paints at once (this frame); React hears only of a change of set", () => {
		const r = rig();
		r.measured(fit([0, 1], [2]));
		r.measured(fit([0, 1], [2]));
		r.measured(fit([0], [1, 2]));
		expect(r.log).toEqual([
			"paint 2",
			"commit",
			"paint 2",
			"paint 1,2",
			"commit",
		]);
	});

	test("while the divider is dragged, any number of changes paint and commit nothing; the end commits once", () => {
		const r = rig();
		r.measured(fit([0, 1, 2], []));
		r.log.length = 0;
		r.resize(true);
		for (const hidden of [[2], [1, 2], [2], [], [2], [1, 2]])
			r.measured(fit([0], hidden));
		expect(r.log.filter((x) => x === "commit")).toEqual([]);
		expect(r.log.filter((x) => x.startsWith("paint"))).toHaveLength(6);
		r.resize(false);
		r.sync.settled();
		expect(r.log.filter((x) => x === "commit")).toHaveLength(1);
	});

	test("a drag that ends where it began commits nothing", () => {
		const r = rig();
		r.measured(fit([0, 1], [2]));
		r.log.length = 0;
		r.resize(true);
		r.measured(fit([0], [1, 2]));
		r.measured(fit([0, 1], [2]));
		r.resize(false);
		r.sync.settled();
		expect(r.log.filter((x) => x === "commit")).toEqual([]);
	});

	test("what a render drew is what later readings are compared with", () => {
		const r = rig();
		r.measured(fit([0, 1], [2]));
		// the selection moved: a render drew another set, with no reading in between
		r.sync.rendered(fit([0, 2], [1]));
		r.log.length = 0;
		r.measured(fit([0, 2], [1]));
		expect(r.log).toEqual(["paint 1"]);
	});
});
