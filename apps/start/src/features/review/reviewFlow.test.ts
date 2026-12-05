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

// In `em`, a media query counts in the browser's default font: under 880 px of
// height at 16 px, and under 1320 px at 24 px, where the headers are that much
// taller. In px, a tall narrow window with large type kept the bar pinned and
// left the review no room at all.
const MEDIA = "@media (max-height: 54.9375em) {";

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

	test("what is short follows the browser's font, and is 880 px at its default", () => {
		expect(mediaAt).toBeGreaterThan(0);
		expect(54.9375 * 16).toBe(879);
		expect(css).not.toContain("(max-height: 879px)");
	});

	// Too narrow for both, the answer to give takes a row of its own: squeezed
	// beside Reject its words spilled out of the button and out of the panel.
	test("nothing in the bar or the panel's tabs is squeezed past its width", () => {
		const bar = readFileSync(join(import.meta.dir, "DecisionBar.tsx"), "utf8");
		const approve = bar.slice(
			bar.indexOf("// Its words stay on one line"),
			bar.indexOf('data-testid="approve"'),
		);
		// `basis-auto`: it asks for the width of its words on one line. `shrink`:
		// the button's own style holds it at that width otherwise.
		expect(approve).toContain("min-w-0 shrink grow basis-auto");
		expect(approve).not.toContain(" flex-1");
		// "Show the files" goes under the message when there is no room beside it.
		const message = bar.slice(
			bar.indexOf("{decision.message ? ("),
			bar.indexOf("Show the files"),
		);
		expect(message).toContain("flex w-full min-w-0 flex-wrap");
		expect(message).toContain("min-w-0 max-w-fit grow basis-32");
		const tabs = readFileSync(
			join(import.meta.dir, "../inspector/Inspector.tsx"),
			"utf8",
		);
		expect(tabs).toMatch(
			/role="tablist"\s+className="flex shrink-0 flex-wrap /,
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
