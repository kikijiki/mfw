import { describe, expect, test } from "bun:test";
import { foldText, guardText, HostEvidence } from "../src/claims.ts";
import { stripInvisible } from "../src/lead/quote-data.ts";

/**
 * The guard reads text before and after the sanitizer. What cannot be seen must
 * not hide a word from it, so it drops the same characters the sanitizer does:
 * every one of them, not only the combining marks and format characters.
 */

const marked = (text: string) =>
	guardText(text, HostEvidence.empty(), { author: "agent" }).text.includes(
		"no host record",
	);

/** Breaks a line or a gap between words: it separates, so it is not removed. */
const SEPARATES = /[\t\n\v\f\r\u0085\u2028\u2029]/;

describe("a hidden character does not hide a claim", () => {
	test("the ones that are letters or symbols to Unicode", () => {
		for (const cp of [
			0x3164, 0x115f, 0x1160, 0xffa0, 0x2800, 0x17b4, 0x17b5, 0x034f, 0x180e,
			0x2065, 0xfe0f, 0xe0100, 0x00ad, 0x200b, 0x0000, 0x0007, 0x001b, 0x007f,
			0x009f, 0xe000, 0xd800,
		]) {
			const c = String.fromCodePoint(cp);
			const name = `U+${cp.toString(16).toUpperCase()}`;
			for (const text of [
				`The branch is veri${c}fied.`,
				`The branch is ${c}verified.`,
				`The branch is verified${c}.`,
				`MFW-1 was appro${c}ved.`,
				`The tests pas${c}sed.`,
				`MFW-1 is ready to mer${c}ge.`,
			])
				expect(marked(text), `${name} ${JSON.stringify(text)}`).toBe(true);
		}
	});

	test("every character the shared sanitizer removes is removed here too", () => {
		const missed: string[] = [];
		let tried = 0;
		for (let cp = 0; cp <= 0x10ffff; cp++) {
			// The supplementary planes are sampled past their ranges' edges.
			if (cp > 0xffff && cp % 97 !== 0 && (cp < 0xe0000 || cp > 0xe0fff))
				continue;
			const c = String.fromCodePoint(cp);
			if (SEPARATES.test(c) || stripInvisible(`a${c}b`) !== "ab") continue;
			tried++;
			if (foldText(`veri${c}fied`).folded !== "verified")
				missed.push(cp.toString(16));
		}
		expect(tried).toBeGreaterThan(1000);
		expect(missed.slice(0, 20)).toEqual([]);
	});

	test("a line break still ends a sentence", () => {
		for (const br of ["\n", "\u2028", "\u2029"])
			expect(foldText(`not${br}merged`).folded).not.toBe("notmerged");
		expect(marked("Not now\nThe branch is verified.")).toBe(true);
	});
});
