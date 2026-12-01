import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A review with checks to read before it is approved flows in the desk's panel
 * at every height (`mfw-review-checks`), as every review does on a short screen
 * (`mfw-review-scroll`): the decision bar is never pinned over what has to be
 * read. The two are written out separately in `shell.css`, since a media query
 * cannot be joined to a class; this holds them to the same rules.
 */

const css = readFileSync(
	join(import.meta.dir, "../../desk/shell/shell.css"),
	"utf8",
);

const MEDIA = "@media (max-height: 879px) {";

/** Rules as `[selector, declarations]`, with the white space gone. */
function rulesOf(text: string): [string, string][] {
	return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [
		(m[1] ?? "").trim().replace(/\s+/g, " "),
		(m[2] ?? "").replace(/\s+/g, " ").trim(),
	]);
}

/** What stands between the braces of the block that opens at `open`. */
function inside(open: number): string {
	let depth = 0;
	for (let i = open; i < css.length; i++) {
		if (css[i] === "{") depth++;
		if (css[i] === "}" && --depth === 0) return css.slice(open + 1, i);
	}
	throw new Error("a block is not closed");
}

describe("the review that flows", () => {
	const mediaAt = css.indexOf(MEDIA);
	const short = rulesOf(inside(mediaAt + MEDIA.length - 1));
	const marked = css.indexOf(".dk-scaffold:has(.mfw-review-checks) {");
	const checks = rulesOf(
		css.slice(marked, css.indexOf("/* ---- a laptop and narrower")),
	);

	test("on a short screen, and for checks to read at any height, by the same rules", () => {
		// After the first, so that the selectors never fall in specificity.
		expect(marked).toBeGreaterThan(mediaAt);
		expect(short).toHaveLength(3);
		expect(checks).toHaveLength(3);
		for (const [i, [selector, declarations]] of short.entries()) {
			expect(checks[i]?.[1]).toBe(declarations);
			// The same rule for the other review.
			if (i < 2)
				expect(checks[i]?.[0]).toBe(
					selector.replaceAll("mfw-review-scroll", "mfw-review-checks"),
				);
		}
		// The bar is the one thing neither pins.
		expect(short[2]?.[1]).toBe("position: static;");
		expect(checks[2]?.[0]).toBe(
			".dk-scaffold:has(.mfw-review-checks) .mfw-decision-bar",
		);
	});

	test("the page marks the review that has checks to read, and only that one", () => {
		const page = readFileSync(join(import.meta.dir, "ReviewPage.tsx"), "utf8");
		expect(page).toMatch(/changedPlan !== null \? " mfw-review-checks" : ""/);
		expect(page.match(/mfw-review-checks/g)?.length).toBeGreaterThanOrEqual(1);
		const bar = readFileSync(join(import.meta.dir, "DecisionBar.tsx"), "utf8");
		expect(bar).toContain("mfw-decision-bar");
	});
});
