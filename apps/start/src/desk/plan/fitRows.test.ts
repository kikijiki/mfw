import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { layoutRoute, layoutToFit } from "./layoutRoute";

const six = [1, 3, 6, 2, 4, 5].map((n) => ({ id: `E-${n}`, bottom: 72 }));

/** The 1,300-card desk's epics as `lead.plan` gave them: every epic waits on every other. */
const ledger =
	"2>3 5>1 3>2 3>1 2>4 2>1 1>6 4>2 2>5 1>5 6>5 6>1 1>2 2>6 5>4 4>3 5>3 4>1 4>6 3>4 1>3 5>2 6>2 5>6 1>4 6>4 6>3 3>6 4>5 3>5"
		.split(" ")
		.map((pair) => {
			const [a, b] = pair.split(">");
			return { from: `E-${a}`, to: `E-${b}` };
		});

const wide = Number.POSITIVE_INFINITY;

describe("a drawing made to fit the pane", () => {
	test("rows are traded for columns until nothing hangs below the pane: the most rows that fit", () => {
		const tall = layoutRoute(six, [], { maxRows: 4 });
		expect(tall.rows).toBe(4);
		const fitted = layoutToFit(
			six,
			[],
			{ maxRows: 4 },
			{ width: wide, height: 260 },
		);
		expect(fitted.height).toBeLessThanOrEqual(260);
		expect(fitted.rows).toBe(2);
		expect(fitted.nodes).toHaveLength(6);
	});

	test("the ledger desk in its 739x288 pane at 1440x900 (zoom 0.85 at least): all six inside, across and down", () => {
		const pane = { width: 739 / 0.85, height: 288 / 0.85 };
		const fitted = layoutToFit(six, ledger, { maxRows: 4, padY: 12 }, pane);
		expect(fitted.nodes).toHaveLength(6);
		expect(fitted.height).toBeLessThanOrEqual(pane.height);
		expect(fitted.width).toBeLessThanOrEqual(pane.width);
	});

	test("a drawing that fits is the one asked for", () => {
		const natural = layoutRoute(six, ledger, { maxRows: 4 });
		expect(
			layoutToFit(
				six,
				ledger,
				{ maxRows: 4 },
				{ width: wide, height: natural.height + 1 },
			),
		).toEqual(natural);
	});

	test("when nothing fits, it is the shortest that is not too wide: the pane scrolls down, never across", () => {
		const fitted = layoutToFit(
			six,
			ledger,
			{ maxRows: 4 },
			{ width: 600, height: 10 },
		);
		const narrow = [4, 3, 2, 1]
			.map((maxRows) => layoutRoute(six, ledger, { maxRows }))
			.filter((l) => l.width <= 600);
		expect(fitted.width).toBeLessThanOrEqual(600);
		expect(fitted.height).toBe(Math.min(...narrow.map((l) => l.height)));
	});
});

describe("the epics tray", () => {
	const css = readFileSync(join(import.meta.dir, "plan.css"), "utf8");
	const px = (rule: RegExp) => Number(rule.exec(css)?.[1]);

	test("its box is exactly two rows and the gap between them: no row can be cut", () => {
		const row = px(/\.dk-path--tray \.dk-path__item \{[^}]*?height: (\d+)px/);
		const gap = px(/\.dk-path--tray \{[^}]*?gap: (\d+)px/);
		const box = px(/\.dk-path--tray \{[^}]*?max-height: (\d+)px/);
		expect(row).toBeGreaterThanOrEqual(44);
		expect(box).toBe(row * 2 + gap);
	});
});
