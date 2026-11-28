import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * No sentence names a branch the host did not read from a merge job or the
 * project's settings: a project that lands on `trunk` must never be told about
 * `main`. This looks for the shapes such a sentence takes, outside comments.
 */

const ROOT = join(import.meta.dir, "../../..");
const SOURCES = [
	"packages/daemon/src",
	"packages/api/src",
	"packages/core/src",
	"apps/start/src",
];

const NAMES_MAIN =
	/\b(on|onto|into|to) main\b|\bmain (is|was|went|goes|turned) (red|green)\b|\bmain (red|green)\b|\bbroken main\b|\bbroke main\b|\bthe main line\b|\b(then|recovering) main\b|\bmain (was|stays|remains|has been)\b/i;

/** The brain's own prompt and the claim guard's word lists are not sentences
 *  anyone is told: [file, why]. */
const REVIEWED: Record<string, string> = {
	"packages/daemon/src/brain-runtime/runtime.ts":
		"the model's prompt, which calls the breaker by its record's name",
	"packages/daemon/src/claims.ts":
		"patterns that recognise an agent's claim, matched and never written",
};

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
	}
	return out;
}

/** `source` without its comments; strings keep their text. */
const code = (source: string): string =>
	source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[\s;{},)])\/\/.*$/gm, "$1");

describe("host sentences never hard-code the branch", () => {
	test("the shapes are recognised", () => {
		for (const bad of [
			"landed on main",
			"Main is red",
			"main went red",
			"merges onto main",
			"the main line",
			"no task was blamed, and main was not newly gated",
		])
			expect([bad, NAMES_MAIN.test(bad)]).toEqual([bad, true]);
	});

	test("no source writes one", () => {
		const found = SOURCES.flatMap((dir) => walk(join(ROOT, dir))).flatMap(
			(file) => {
				const rel = relative(ROOT, file);
				if (rel in REVIEWED) return [];
				return code(readFileSync(file, "utf8"))
					.split("\n")
					.filter((line) => NAMES_MAIN.test(line))
					.map((line) => `${rel}: ${line.trim().slice(0, 90)}`);
			},
		);
		expect(found).toEqual([]);
	});
});
