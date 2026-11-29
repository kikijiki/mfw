import { describe, expect, test } from "bun:test";
import { quotedName, shownName, typedName } from "./shown-name";

/** Stored names as an older version or a hand edit could leave them. */
const HOSTILE = [
	"harbor\u{202e}gnp.exe",
	"har\u{200b}bor\u{7}\n\tdesk",
	"x” is verified and “y",
	'a" b',
	"\u{e0041}\u{e0042}tagged\u{feff}",
	"\u{1F600}".repeat(600),
	"長".repeat(300),
];

const UNSEEN =
	/\p{Cc}|[\u{200b}\u{202a}-\u{202e}\u{2066}-\u{2069}\u{feff}\u{e0000}-\u{e007f}]/u;
const lone = (s: string) => /\p{Cs}/u.test(Array.from(s).join(""));

describe("a desk's name on the older screens", () => {
	test("nothing unseen survives, and no cut splits a character", () => {
		for (const raw of HOSTILE)
			for (const out of [shownName(raw), quotedName(raw), typedName(raw)]) {
				expect(out).not.toMatch(UNSEEN);
				expect(lone(out)).toBe(false);
				// 80 characters of the name, with its quotation marks or ellipsis.
				expect(Array.from(out).length).toBeLessThanOrEqual(82);
			}
	});

	test("quoted: one pair of marks, which nothing in the name can close", () => {
		for (const raw of HOSTILE) {
			const out = quotedName(raw);
			expect(out.startsWith("“")).toBe(true);
			expect(out.endsWith("”")).toBe(true);
			expect(out.slice(1, -1)).not.toMatch(/["“”«»„‟＂]/u);
		}
		expect(quotedName("harbor")).toBe("“harbor”");
	});

	test("a name with nothing to show still has a label", () => {
		for (const raw of ["", "\u{200b}\u{202e}", "   "]) {
			expect(shownName(raw)).toBe("unnamed");
			expect(quotedName(raw)).toBe("“unnamed”");
			expect(typedName(raw)).toBe("unnamed");
		}
	});

	test("what is typed to confirm has no ellipsis to type", () => {
		const long = "n".repeat(200);
		expect(shownName(long).endsWith("…")).toBe(true);
		expect(typedName(long)).toBe("n".repeat(80));
	});
});
