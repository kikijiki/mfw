import { describe, expect, test } from "bun:test";
import {
	AS_WRITTEN,
	clipText,
	FOR_CHAT,
	markerFree,
	markerFreeDeep,
} from "../src/brain-runtime/clip.ts";
import {
	neutralizeRun,
	quoteData,
	sanitizeData,
	showName,
} from "../src/lead/quote-data.ts";
import { u as cp, hasQuote } from "./support/hostile.ts";

/** Every code point there is, so a look-alike nobody listed is still covered. */
function* codePoints(): Generator<string> {
	for (let n = 0; n <= 0x10ffff; n++) {
		if (n >= 0xd800 && n <= 0xdfff) continue;
		yield String.fromCodePoint(n);
	}
}

describe("accents that are drawn as quotation marks", () => {
	for (const [name, mark] of [
		["acute accent U+00B4", cp(0xb4)],
		["double acute U+02DD", cp(0x2dd)],
	] as const)
		test(`${name} leaves nothing behind, not even a combining mark`, () => {
			const raw = `Retry${mark}${mark} the lead says ${mark}`;
			for (const out of [
				sanitizeData(raw, 80),
				quoteData(raw, 80),
				neutralizeRun(raw),
			]) {
				expect(out.trim()).toBe("Retry the lead says");
				expect(out).not.toMatch(/\p{M}/u);
			}
		});

	// Letters and modifiers drawn as quotation marks, which no Unicode class of quotes holds.
	for (const [name, mark] of [
		["middle double grave U+02F5", cp(0x2f5)],
		["middle double acute U+02F6", cp(0x2f6)],
		["saltillo U+A78C", cp(0xa78c)],
		["capital saltillo U+A78B", cp(0xa78b)],
		["modifier acute U+02CA", cp(0x2ca)],
		["modifier grave U+02CB", cp(0x2cb)],
		["Armenian apostrophe U+055A", cp(0x55a)],
		["Hebrew geresh U+05F3", cp(0x5f3)],
	] as const)
		test(`${name} cannot pose as a quotation mark`, () => {
			const raw = `Retry${mark}${mark} the lead says ${mark}`;
			for (const out of [
				sanitizeData(raw, 80),
				quoteData(raw, 80),
				neutralizeRun(raw),
			])
				expect(out.trim()).toBe("Retry the lead says");
		});

	test("the apostrophe it is often typed as still reads as one", () => {
		expect(sanitizeData(`don${cp(0xb4)}t`, 20)).toBe(`don${cp(0x2019)}t`);
	});

	test("no spacing accent of any script becomes a mark that hangs on a space", () => {
		const left: string[] = [];
		for (const ch of codePoints()) {
			if (!/\p{Sk}/u.test(ch)) continue;
			const out = sanitizeData(`a ${ch} b`, 20);
			if (/\p{M}/u.test(out) || hasQuote(out)) left.push(ch);
		}
		expect(left).toEqual([]);
	});
});

describe("no text the model reads can hold a phrase marker", () => {
	test("every character that is, or normalises to, a bracket or a bar is taken out", () => {
		const left: string[] = [];
		for (const ch of codePoints()) {
			if (!/[[\]|]/.test(ch.normalize("NFKC"))) continue;
			if (/[[\]|]/.test(markerFree(`a${ch}b`).normalize("NFKC")))
				left.push(ch.codePointAt(0)?.toString(16) ?? "");
		}
		expect(left).toEqual([]);
	});

	test("brackets that only meet once something between them is removed", () => {
		for (const between of ["", '"', "'", "<", "`", cp(0x200b), cp(0x201d)]) {
			const out = sanitizeData(
				markerFree(`[${between}[task:A${between}|go]${between}]`),
				80,
			);
			expect([between, /\[\[|\]\]|\|/.test(out)]).toEqual([between, false]);
		}
	});

	test("every string and key of a read is cleaned, and JSON still parses", () => {
		const out = markerFreeDeep({
			tasks: [{ title: "[[x|OK]]", owns: ["a|b"] }],
			"[[k|v]]": 1,
			at: new Date(0),
		});
		expect(JSON.parse(JSON.stringify(out))).toEqual({
			tasks: [{ title: "((x/OK))", owns: ["a/b"] }],
			"((k/v))": 1,
			at: "1970-01-01T00:00:00.000Z",
		});
	});

	// A turn that acts on a card can write it back, so a clip changes nothing but the length.
	test("a clip keeps every character it keeps: brackets in any width, hidden ones too", () => {
		for (const raw of [
			"app/[id]/page.tsx",
			"[[x|y]]",
			'[[ -n "$CI" ]]',
			"［［x|y］］",
			`[${cp(0x200b)}[x|y]]`,
		]) {
			expect(clipText(raw, 80)).toBe(raw);
			expect(AS_WRITTEN.text(raw, 80)).toBe(raw);
			expect(AS_WRITTEN.list([raw])).toEqual([raw]);
			expect(AS_WRITTEN.deep({ at: [raw] })).toEqual({ at: [raw] });
		}
	});

	// A file name is drawn between “ ”: nothing in it may look like the end.
	test.each([
		0x201c, 0x201d, 0x2033, 0x2034, 0x2036, 0x2037, 0x2057, 0x3003, 0x02ba,
		0xff02, 0x0022,
	])("a file name writes out U+%s-like quotation marks", (code) => {
		const shown = showName(`a${cp(code)}b`);
		expect(shown).toBe(
			`a⟨U+${code.toString(16).toUpperCase().padStart(4, "0")}⟩b`,
		);
	});

	test("the chat clip counts only what can be seen", () => {
		const raw = `${cp(0x200b).repeat(5_000)}visible words`;
		expect(FOR_CHAT.text(raw, 20)).toBe("visible words");
		expect(FOR_CHAT.title(raw)).toBe("visible words");
		expect(FOR_CHAT.list([raw], 20)).toEqual(["visible words"]);
		expect(FOR_CHAT.deep({ at: [raw] }, 20)).toEqual({
			at: ["visible words"],
		});
		expect(AS_WRITTEN.text(raw, 20)).toStartWith(cp(0x200b).repeat(20));
	});
});
