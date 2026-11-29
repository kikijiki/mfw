import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Peek } from "./Peek";
import { peekPadding } from "./peekFit";

/** The room kept at every edge, and a peek's width. */
const PEEK_MARGIN = 12;
const PEEK_WIDTH = 290;

/** The box a peek is placed in: the window less the padding. */
function box(
	pane: { left: number; right: number } | null,
	view: { width: number; height: number },
) {
	const p = peekPadding(pane, view);
	return {
		left: p.left,
		right: view.width - p.right,
		top: p.top,
		bottom: view.height - p.bottom,
	};
}

describe("the box a peek is kept in", () => {
	test("side to side it is the pane; top to bottom it is the whole window", () => {
		expect(
			box({ left: 600, right: 1340 }, { width: 1366, height: 657 }),
		).toEqual({ left: 612, right: 1328, top: 12, bottom: 645 });
	});

	test("no pane: the window, less the margin", () => {
		expect(box(null, { width: 390, height: 844 })).toEqual({
			left: 12,
			right: 378,
			top: 12,
			bottom: 832,
		});
	});

	test("a pane that runs past the window's edges never takes the peek with it", () => {
		expect(
			box({ left: -40, right: 1500 }, { width: 1280, height: 720 }),
		).toEqual({ left: 12, right: 1268, top: 12, bottom: 708 });
	});

	test("at the bottom it stops inside the lead's screen, with the pane's own margin", () => {
		// 1280x800: the screen ends 24px above the window, and a peek reached 3px below it
		const p = peekPadding(
			{ left: 580, right: 1250 },
			{ width: 1280, height: 800 },
			776,
		);
		expect(800 - p.bottom).toBe(764);
		expect(p.top).toBe(PEEK_MARGIN);
	});

	test("a screen that runs past the window, or ends too high to hold a peek, leaves the window as the limit", () => {
		const view = { width: 1280, height: 800 };
		for (const floor of [800, 900, 4000, null])
			expect(peekPadding(null, view, floor).bottom).toBe(PEEK_MARGIN);
		expect(peekPadding(null, view, 200).bottom).toBe(PEEK_MARGIN);
		expect(peekPadding(null, view, 0).bottom).toBe(PEEK_MARGIN);
		expect(800 - peekPadding(null, view, 600).bottom).toBe(588);
	});

	test("a pane too narrow for a peek does not squeeze it: the window is used", () => {
		const b = box({ left: 900, right: 1100 }, { width: 1280, height: 720 });
		expect(b).toEqual({ left: 12, right: 1268, top: 12, bottom: 708 });
	});

	test("both axes, every size: inside the window, and wide enough for the peek", () => {
		for (const width of [320, 390, 1280, 1366, 1440, 1536, 1920])
			for (const height of [400, 657, 720, 730, 768, 800, 844])
				for (let left = -100; left < width; left += 97)
					for (const span of [0, 200, 340, 700, 2000]) {
						const b = box({ left, right: left + span }, { width, height });
						expect(b.top).toBe(PEEK_MARGIN);
						expect(b.bottom).toBe(height - PEEK_MARGIN);
						expect(b.left).toBeGreaterThanOrEqual(PEEK_MARGIN);
						expect(b.right).toBeLessThanOrEqual(width - PEEK_MARGIN);
						expect(b.right - b.left).toBeGreaterThanOrEqual(
							Math.min(PEEK_WIDTH, width - 2 * PEEK_MARGIN),
						);
					}
	});
});

describe("a peek with less room than it needs", () => {
	const css = readFileSync(join(import.meta.dir, "primitives.css"), "utf8");
	const rule = (selector: string) =>
		new RegExp(`(?:^|\\n)${selector.replace(".", "\\.")} \\{([^}]*)\\}`).exec(
			css,
		)?.[1] ?? "";

	test("is no taller than the room it was placed in", () => {
		expect(rule(".dk-peek")).toContain(
			"max-height: var(--radix-popover-content-available-height",
		);
		expect(rule(".dk-peek")).toContain("flex-direction: column");
	});

	test("scrolls its words, and keeps its actions", () => {
		expect(rule(".dk-peek__scroll")).toContain("overflow-y: auto");
		expect(rule(".dk-peek__scroll")).toContain("min-height: 0");
		expect(rule(".dk-peek__actions")).toContain("flex-shrink: 0");
		const html = renderToStaticMarkup(
			<Peek
				open
				onOpenChange={() => {}}
				portal={false}
				title="A card"
				actions={<a href="/x">More</a>}
			>
				Words.
			</Peek>,
		);
		const scroll = html.indexOf('class="dk-peek__scroll"');
		expect(scroll).toBeGreaterThan(-1);
		// The title and the words are in the part that scrolls; the actions come after it closes.
		expect(html).toMatch(
			/<div class="dk-peek__scroll"><h4 class="dk-peek__title">A card<\/h4><p class="dk-peek__body">Words.<\/p><\/div><div class="dk-peek__actions">/,
		);
	});
});
