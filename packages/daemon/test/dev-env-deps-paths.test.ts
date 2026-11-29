/**
 * The paths the kept dependencies' record lists are copied into a clone, and
 * deleted there when the copy fails. Only paths inside the tree are believed.
 * Every bad path here stays inside this test's own temp folder.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	depsDir,
	loadDeps,
	seedDeps,
} from "../src/containment/dev-env-deps.ts";

const FINGERPRINT = "a".repeat(64);
const LOCK_KEY = "b".repeat(64);

let base: string;
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "mfw-deps-paths-")));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function recorded(outputs: string[]) {
	const dir = depsDir(join(base, "home"), "/project", FINGERPRINT, LOCK_KEY);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "deps.json"),
		JSON.stringify({
			version: 1,
			fingerprint: FINGERPRINT,
			lockKey: LOCK_KEY,
			commit: "c".repeat(40),
			outputs,
			egress: { allowed: [], denied: [] },
			builtAt: "2026-01-01T00:00:00.000Z",
		}),
	);
	return loadDeps(join(base, "home"), "/project", FINGERPRINT, LOCK_KEY);
}

const OUTSIDE = [
	"../escape",
	"a/../../escape",
	"/etc",
	"",
	".",
	"..",
	"a//b",
	"a/./b",
	"a/",
];

describe("the record of kept dependencies", () => {
	test("is believed when every output is a path inside the tree", async () => {
		const entry = await recorded(["node_modules", "apps/web/node_modules"]);
		expect(entry?.outputs).toEqual(["node_modules", "apps/web/node_modules"]);
	});

	test.each(OUTSIDE)("is not believed with the output %p", async (bad) => {
		expect(await recorded(["node_modules", bad])).toBeNull();
	});
});

describe("seeding a clone", () => {
	test("refuses an output outside the tree, and writes nothing there", async () => {
		const tree = join(base, "clones/tree");
		const kept = join(base, "kept/tree");
		mkdirSync(tree, { recursive: true });
		mkdirSync(kept, { recursive: true });
		// What a climbing path would copy from, and where it would put it.
		mkdirSync(join(base, "kept/escape"));
		writeFileSync(join(base, "kept/escape/f"), "x");
		await expect(
			seedDeps(tree, {
				dir: kept,
				outputs: ["../escape"],
				egress: { allowed: [], denied: [] },
			}),
		).rejects.toThrow(/not a path inside the tree/);
		expect(existsSync(join(dirname(tree), "escape"))).toBe(false);
	});
});
