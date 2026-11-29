import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import {
	deskNameKey,
	normaliseStoredNames,
	unopenableName,
} from "../src/lead/desk-name.ts";
import {
	cap,
	hasInvisible,
	quoteName,
	sanitizeData,
	sanitizeLabel,
	sanitizeName,
	sliceWhole,
} from "../src/lead/quote-data.ts";

const scratch: string[] = [];
afterEach(async () => {
	for (const path of scratch.splice(0))
		await rm(path, { recursive: true, force: true });
});

const FAMILY = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
const HEART_ON_FIRE = "❤\ufe0f\u200d\u{1F525}";
const SCOTLAND =
	"\u{1F3F4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}";
const KEYCAP = "7\ufe0f\u20e3";
const PERSIAN = "می\u200cخواهم";

describe("a desk's name has one spelling", () => {
	test("runs of white space are one space, with none at either end", () => {
		for (const raw of [
			"two words ",
			" two words",
			"two\u00a0words\u00a0",
			"two\t\twords\n",
			"two \u2003 words\u3000",
		])
			expect(deskNameKey(raw)).toBe("two words");
	});

	test("nothing and dots can't be opened; a name with a dot in it can", () => {
		for (const raw of ["", " ", ".", "..", " ... ", "．．"])
			expect(unopenableName(raw)).toBe(true);
		for (const raw of [".mfw", "a..b", "v1.2", "- ."])
			expect(unopenableName(raw)).toBe(false);
	});

	test("stored names are normalised, and a clean one keeps its spelling when another collides", () => {
		const out = normaliseStoredNames(
			[
				{ name: "harbor " },
				{ name: "harbor" },
				{ name: "\u00a0harbor" },
				{ name: ".." },
				{ name: "  " },
				{ name: "same" },
				{ name: "same" },
			],
			() => "folder",
		).map((e) => e.name);
		expect(out).toEqual([
			"harbor-2",
			"harbor",
			"harbor-3",
			"folder",
			"folder-2",
			"same",
			"same",
		]);
	});

	test("config.json's names load normalised", async () => {
		const home = await mkdtemp(join(tmpdir(), "mfw-desk-name-"));
		scratch.push(home);
		await writeFile(
			join(home, "config.json"),
			JSON.stringify({
				projects: [
					{ name: " north\u00a0 wind\t", root: "/repo/a" },
					{ name: "..", root: "/repo/dotted" },
				],
			}),
		);
		expect((await loadConfig(home)).projects.map((p) => p.name)).toEqual([
			"north wind",
			"dotted",
		]);
	});
});

describe("a name keeps the joiners that are part of what is read", () => {
	const kept = [FAMILY, HEART_ON_FIRE, SCOTLAND, KEYCAP, PERSIAN];

	test("whole sequences pass every one-line cleanup unchanged", () => {
		for (const s of kept) {
			expect(hasInvisible(s)).toBe(false);
			expect(sanitizeName(s)).toBe(s);
			expect(quoteName(s, 200)).toBe(s);
		}
	});

	test("only a name does: other people's text loses every one", () => {
		for (const s of kept) {
			for (const out of [sanitizeLabel(s), sanitizeData(s, 200)])
				expect(out).not.toMatch(/\u200c|\u200d|\ufe0f|[\u{e0020}-\u{e007f}]/u);
		}
	});

	test("the same characters anywhere else in a name are removed", () => {
		expect(sanitizeName("ver\u200cified")).toBe("verified");
		expect(sanitizeName("a\u200db\ufe0f")).toBe("ab");
		expect(quoteName("1\ufe0f x\u{e0041}\u{e007f}", 50)).toBe("1 x");
		expect(sanitizeName(`${FAMILY}\u200d\u202e`)).toBe(FAMILY);
	});

	test("a joiner needs an emoji drawn as one on both sides: the text signs are not", () => {
		for (const raw of [
			"pay\u{a9}\u{200d}\u{a9}pal",
			"pay\u{ae}\u{200d}\u{ae}pal",
			"\u{a9}\u{200d}\u{1F525}",
			"\u{1F525}\u{200d}\u{a9}",
			// A heart with no selector is drawn as text too.
			"\u{2764}\u{200d}\u{1F525}",
			"\u{1F3F3}\u{200d}\u{1F308}",
		]) {
			expect(hasInvisible(raw)).toBe(true);
			expect(sanitizeName(raw)).not.toContain("\u{200d}");
		}
		for (const raw of [
			// A kiss with two skin tones: four emoji, the longest in use.
			"\u{1F469}\u{1F3FD}\u{200d}\u{2764}\u{fe0f}\u{200d}\u{1F48B}\u{200d}\u{1F468}\u{1F3FF}",
			"\u{1F408}\u{200d}\u{2B1B}",
			"\u{261d}\u{1F3FD}\u{200d}\u{1F525}",
		]) {
			expect(hasInvisible(raw)).toBe(false);
			expect(sanitizeName(raw)).toBe(raw);
		}
	});

	test("a joined emoji is at most eight: a longer chain keeps none of its joiners", () => {
		const chain = (n: number) => Array(n).fill("\u{1F468}").join("\u{200d}");
		expect(sanitizeName(chain(8))).toBe(chain(8));
		for (const n of [9, 30]) {
			expect(hasInvisible(chain(n))).toBe(true);
			expect(sanitizeName(chain(n))).toBe("\u{1F468}".repeat(n));
		}
		// Two sequences side by side are two, not one long one.
		const two = `${chain(5)} ${chain(5)}`;
		expect(sanitizeName(two)).toBe(two);
		expect(sanitizeName(`${chain(5)}${chain(5)}`)).toBe(
			`${chain(5)}${chain(5)}`,
		);
	});

	test("a cut never leaves a joiner, half a keycap or half a flag", () => {
		for (const s of kept) {
			const line = `ab${s}cd`;
			for (let n = 0; n <= Array.from(line).length; n++) {
				for (const out of [sliceWhole(line, n), cap(line, n + 1)]) {
					expect(hasInvisible(out)).toBe(false);
					expect(Array.from(out).length).toBeLessThanOrEqual(n + 1);
				}
			}
		}
		expect(cap(`ab${FAMILY}`, 5)).toBe("ab…");
		expect(cap("abcdef", 4)).toBe("abc…");
	});

	test("an ordinary cut is still by code points, even inside a cluster", () => {
		expect(sliceWhole("éé", 3)).toBe("ée");
		expect(sliceWhole("\u{1F1EE}\u{1F1F9}", 1)).toBe("\u{1F1EE}");
	});
});
