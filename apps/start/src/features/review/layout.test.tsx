import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The review screen is mostly shown inside the desk's panel, which can be a
 * third of the window. What decides its columns is therefore the panel's width:
 * a window breakpoint once left the code 40 px beside a picker as wide as the
 * longest file name. A real browser measures the result; this keeps the rules
 * it depends on from coming back out.
 */

const source = readFileSync(join(import.meta.dir, "ReviewPage.tsx"), "utf8");

describe("the review screen's columns", () => {
	test("follow the panel's width, never the window's", () => {
		expect(source).toContain('"@container h-full"');
		expect(source).toContain("@5xl:flex-row");
		expect(source).toContain("@5xl:w-80");
		expect(source).not.toMatch(
			/\b(sm|md|lg|xl|2xl):(flex-row|w-\d|self-start)/,
		);
	});

	test("the file picker cannot grow with its longest name", () => {
		const picker = source.slice(
			source.indexOf("// Narrow: a picker"),
			source.indexOf("return (\n\t\t<Panel"),
		);
		expect(picker).toContain("w-0 min-w-0 flex-1");
		// It stands above the change, in the change's own column.
		const main = source.indexOf('data-testid="review-main"');
		expect(main).toBeGreaterThan(0);
		expect(source.indexOf("{wide ? null : list}")).toBeGreaterThan(main);
	});
});
