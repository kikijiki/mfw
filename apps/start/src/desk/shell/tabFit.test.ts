import { describe, expect, test } from "bun:test";
import {
	fitTabs,
	nextMeasure,
	revealScroll,
	rowFit,
	tabKeyTarget,
} from "./tabFit";

/** Ten tabs of 80px, a 70px "More" and the row's 3px gap. */
const widths = Array.from({ length: 10 }, () => 80);
const fit = (available: number, active = 0, w: number[] = widths) =>
	fitTabs({ widths: w, moreWidth: 70, gap: 3, available, active });
/** What the shown tabs (and More, when there is one) take. */
const used = (r: { shown: number[]; overflow: number[] }, w = widths) =>
	r.shown.reduce((n, i) => n + (w[i] ?? 0), 0) +
	(r.overflow.length > 0 ? 70 : 0) +
	3 * (r.shown.length - 1 + (r.overflow.length > 0 ? 1 : 0));
const all = widths.map((_, i) => i);

describe("fitTabs: which tabs show and which go to More", () => {
	test("everything fits exactly: every tab, no More", () => {
		const need = 10 * 80 + 9 * 3;
		expect(fit(need)).toEqual({ shown: all, overflow: [] });
		// one pixel less and the last ones go
		expect(fit(need - 1).overflow.length).toBeGreaterThan(0);
	});

	test("only the LAST tabs overflow, as many as fit stay, with room for More", () => {
		const r = fit(600);
		// 6 * 83 + 70 = 568 fits; a seventh would need 651
		expect(r.shown).toEqual([0, 1, 2, 3, 4, 5]);
		expect(r.overflow).toEqual([6, 7, 8, 9]);
		expect(used(r)).toBeLessThanOrEqual(600);
	});

	test("an active tab that would overflow takes the last visible place; the rest stay in order", () => {
		const r = fit(600, 8);
		expect(r.shown).toEqual([0, 1, 2, 3, 4, 8]);
		expect(r.overflow).toEqual([5, 6, 7, 9]);
	});

	test("a wide active tab displaces as many as it needs", () => {
		const w = [...widths];
		w[9] = 200;
		const r = fit(600, 9, w);
		// 3 * 83 + 203 = 452 fits in the 530 left of More; a fourth would need 535
		expect(r.shown).toEqual([0, 1, 2, 9]);
		expect(used(r, w)).toBeLessThanOrEqual(600);
	});

	test("the active tab is never hidden, and every tab is in exactly one place, at every width", () => {
		const mixed = [48, 57, 76, 52, 54, 80, 108, 74, 146, 108];
		for (let available = 0; available <= 1100; available += 7)
			for (let active = 0; active < mixed.length; active++) {
				const r = fit(available, active, mixed);
				expect(r.shown).toContain(active);
				expect([...r.shown, ...r.overflow].sort((a, b) => a - b)).toEqual(all);
				// whatever is shown fits, unless the active tab alone is already too wide
				if (available > 0 && r.shown.length > 1)
					expect(used(r, mixed)).toBeLessThanOrEqual(available);
			}
	});

	test("hardly any room: the active tab alone, the rest in More", () => {
		expect(fit(40, 3)).toEqual({
			shown: [3],
			overflow: all.filter((i) => i !== 3),
		});
	});

	test("not measured yet (no width, or a width missing): show everything rather than hide on a guess", () => {
		expect(fit(0).overflow).toEqual([]);
		expect(fit(500, 0, [80, 0, 80]).overflow).toEqual([]);
	});

	test("no active tab (-1) is the plain prefix", () => {
		expect(fit(600, -1).shown).toEqual([0, 1, 2, 3, 4, 5]);
	});
});

describe("the row over a sequence of resizes", () => {
	/** What the browser reports at a pane this wide. */
	const at = (available: number) => ({ widths, more: 70, available });
	/** What it reports for a copy that is detached or not laid out. */
	const nothing = { widths: widths.map(() => 0), more: 0, available: 0 };

	/** Feed the readings in as they would arrive; what the row shows after each. */
	function run(
		steps: { phone?: boolean; read: ReturnType<typeof at>; active?: number }[],
	) {
		let measure: ReturnType<typeof nextMeasure> = null;
		return steps.map(({ phone = false, read, active = 0 }) => {
			measure = nextMeasure(measure, read);
			const fitted = rowFit({ measure, phone, count: 10, active });
			return fitted && [fitted.shown.length, fitted.overflow.length];
		});
	}

	test("desktop, phone, desktop, ultra-wide, narrow, wide: More comes and goes with the room", () => {
		expect(
			run([
				{ read: at(700) },
				{ phone: true, read: at(390) },
				{ read: at(700) },
				{ read: at(1400) },
				{ read: at(400) },
				{ read: at(1400) },
			]),
			// null: the phone, every tab and no More
		).toEqual([[7, 3], null, [7, 3], [10, 0], [3, 7], [10, 0]]);
	});

	test("a reading of nothing (a detached or unlaid copy) never replaces a real one", () => {
		expect(
			run([
				{ read: at(700) },
				{ phone: true, read: nothing },
				// back on the desktop before the next real reading arrives
				{ read: nothing },
				{ read: at(400) },
			]),
		).toEqual([[7, 3], null, [7, 3], [3, 7]]);
		expect(nextMeasure(null, nothing)).toBeNull();
		const real = at(700);
		expect(nextMeasure(real, { ...real, available: 0 })).toBe(real);
		expect(nextMeasure(real, { ...real, widths: [80, 0] })).toBe(real);
	});

	test("the same reading again keeps the same object (no re-render loop)", () => {
		const first = nextMeasure(null, at(700));
		expect(nextMeasure(first, at(700))).toBe(first);
		expect(nextMeasure(first, at(701))).not.toBe(first);
		// zoom: the same pane, other label widths
		expect(
			nextMeasure(first, { ...at(700), widths: widths.map((w) => w + 0.5) }),
		).not.toBe(first);
	});

	test("the active tab stays in the row at every step", () => {
		let measure = nextMeasure(null, at(1400));
		for (const available of [700, 90, 400, 1400, 250, 826, 827]) {
			measure = nextMeasure(measure, at(available));
			const fitted = rowFit({ measure, phone: false, count: 10, active: 9 });
			expect(fitted?.shown).toContain(9);
		}
	});

	test("nothing measured yet, or measured for another set of tabs: not fitted", () => {
		expect(
			rowFit({ measure: null, phone: false, count: 10, active: 0 }),
		).toBeNull();
		expect(
			rowFit({ measure: at(700), phone: false, count: 2, active: 0 }),
		).toBeNull();
	});
});

describe("tabKeyTarget: the tab row's keys", () => {
	test("arrows move and wrap, Home and End jump to the ends", () => {
		expect(tabKeyTarget("ArrowRight", 0, 3, false)).toBe(1);
		expect(tabKeyTarget("ArrowRight", 2, 3, false)).toBe(0);
		expect(tabKeyTarget("ArrowLeft", 0, 3, false)).toBe(2);
		expect(tabKeyTarget("Home", 2, 3, false)).toBe(0);
		expect(tabKeyTarget("End", 0, 3, false)).toBe(2);
		expect(tabKeyTarget("Enter", 0, 3, false)).toBeNull();
		expect(tabKeyTarget("ArrowDown", 0, 3, false)).toBeNull();
	});

	test("with More after the tabs, the arrows pass through it; End is still the last tab", () => {
		expect(tabKeyTarget("ArrowRight", 2, 3, true)).toBe("more");
		expect(tabKeyTarget("ArrowLeft", 0, 3, true)).toBe("more");
		expect(tabKeyTarget("End", 0, 3, true)).toBe(2);
		// from More itself (index === count)
		expect(tabKeyTarget("ArrowRight", 3, 3, true)).toBe(0);
		expect(tabKeyTarget("ArrowLeft", 3, 3, true)).toBe(2);
		expect(tabKeyTarget("Home", 3, 3, true)).toBe(0);
		expect(tabKeyTarget("End", 3, 3, true)).toBe(2);
	});
});

describe("revealScroll: the phone's row keeps the selected tab in view", () => {
	test("already in view: stays", () => {
		expect(revealScroll(0, 300, 100, 80, 28)).toBe(0);
	});
	test("beyond the right edge: scrolls so it clears the fade", () => {
		expect(revealScroll(0, 300, 500, 80, 28)).toBe(308);
	});
	test("beyond the left edge: scrolls back, never below zero", () => {
		expect(revealScroll(400, 300, 100, 80, 28)).toBe(72);
		expect(revealScroll(400, 300, 0, 80, 28)).toBe(0);
	});
});
