import { describe, expect, test } from "bun:test";
import { guardText, HostEvidence } from "../src/claims.ts";

/**
 * The guard runs on text a model wrote, as long as it likes: no shape of it may
 * make a pattern backtrack or a sentence be re-read for every hit in it.
 */

const SHAPES: [string, string][] = [
	["one long word after an instruction", `Approve the ${"a".repeat(40_000)}:`],
	["many words after an instruction", `Approve the ${"ab ".repeat(8_000)}:`],
	["many lines with no stop", "approved the push\n".repeat(4_000)],
	["many blank lines", `approved${"\n".repeat(40_000)}and the push`],
	["many hits in one sentence", "it approved it ".repeat(3_000)],
	["spaced single letters", "a ".repeat(30_000)],
	["a long run of pronoun fillers", `it ${"is ".repeat(10_000)}x approved`],
	["a need with nothing needed", `needs ${"very ".repeat(10_000)}`],
	["signing with no off", "sign the thing ".repeat(4_000)],
	["a question that goes on", `Do you ${"approve? ".repeat(4_000)}`],
];

describe("the guard's cost stays in step with the text", () => {
	for (const [name, text] of SHAPES)
		test(name, () => {
			const started = performance.now();
			guardText(text, HostEvidence.empty(), { author: "brain" });
			expect(performance.now() - started).toBeLessThan(1_500);
		}, 20_000);
});
