import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	API_SHARD_FILES,
	chosenShards,
	discoverTests,
	SHARD_FILES,
	testArgs,
	testEnvironment,
	testShards,
	validateTestHome,
} from "../../../tools/root-test.ts";

describe("root test runner isolation", () => {
	test("discovers only the canonical packages and apps trees", () => {
		const root = "/repo";
		expect(testArgs(root)).toEqual([
			"test",
			"--path-ignore-patterns",
			"**/worktrees/**",
			join(root, "packages"),
			join(root, "apps"),
		]);
	});

	test("shards the suite into stable, bounded processes", () => {
		const files = ["/r/c.test.ts", "/r/a.test.ts", "/r/b.test.ts"];
		// Dealt out in turn from the sorted names.
		expect(testShards(files, 2)).toEqual([
			["/r/a.test.ts", "/r/c.test.ts"],
			["/r/b.test.ts"],
		]);
		expect(testArgs("/r", ["/r/a.test.ts"])).toEqual([
			"test",
			"--path-ignore-patterns",
			"**/worktrees/**",
			"/r/a.test.ts",
		]);
	});

	test("every file is in exactly one shard, no shard is over size, and the groups stay apart", () => {
		const groups = [
			"/r/apps/start/src",
			"/r/packages/api/test",
			"/r/packages/x/test",
		];
		const groupOf = (file: string) =>
			groups.findIndex((g) => file.startsWith(g));
		for (const [size, apiSize] of [
			[1, 1],
			[3, 2],
			[SHARD_FILES, API_SHARD_FILES],
		] as const)
			for (let n = 0; n <= 3 * size * groups.length + 2; n++) {
				const files = Array.from(
					{ length: n },
					(_, i) => `${groups[i % groups.length]}/${i}.test.ts`,
				);
				const shards = testShards(files, size, apiSize);
				expect(shards.flat().sort()).toEqual([...files].sort());
				for (const shard of shards) {
					expect(shard.length).toBeGreaterThan(0);
					const [group, ...others] = new Set(shard.map(groupOf));
					expect(others).toEqual([]);
					expect(shard.length).toBeLessThanOrEqual(
						group === 1 ? apiSize : size,
					);
				}
			}
	});

	test("the API's files go fewer to a shard, neighbours by name spread", () => {
		const files = ["a", "b", "c", "d", "e"].map(
			(n) => `/r/packages/api/test/${n}.test.ts`,
		);
		expect(testShards(files, 20, 3).map((s) => s.map((f) => f.at(-9)))).toEqual(
			[
				["a", "c", "e"],
				["b", "d"],
			],
		);
	});

	test("the shards of this repository hold each of its test files once", async () => {
		const repo = resolve(import.meta.dir, "../../..");
		// Found here by another walk than the runner's.
		const there: string[] = [];
		const walk = (dir: string) => {
			for (const e of readdirSync(dir, { withFileTypes: true })) {
				if (e.name === "node_modules" || e.name === "worktrees") continue;
				if (e.name.startsWith(".")) continue;
				const path = join(dir, e.name);
				if (e.isDirectory()) walk(path);
				else if (/\.test\.tsx?$/.test(e.name)) there.push(path);
			}
		};
		for (const tree of ["packages", "apps"]) walk(join(repo, tree));
		const run = testShards(await discoverTests(repo)).flat();
		expect(there.length).toBeGreaterThan(500);
		expect(run.sort()).toEqual(there.sort());
	});

	test("--shard runs one shard of the same split, and nothing else is taken", () => {
		expect(chosenShards([], 3)).toEqual([0, 1, 2]);
		expect(chosenShards(["--shard", "1"], 3)).toEqual([0]);
		expect(chosenShards(["--shard", "3"], 3)).toEqual([2]);
		for (const argv of [
			["--shard"],
			["--shard", "0"],
			["--shard", "4"],
			["--shard", "1.5"],
			["--shard", "1", "2"],
			["--shards", "1"],
			["packages"],
		])
			expect(() => chosenShards(argv, 3)).toThrow();
	});

	test("overrides ambient daemon state with invocation-specific isolation", () => {
		const env = testEnvironment("/tmp/mfw-test-one", "mfw-test-socket", {
			MFW_HOME: "/operator/home",
			MFW_TMUX_SOCKET: "mfw",
			KEEP_ME: "yes",
		});
		expect(env).toMatchObject({
			MFW_HOME: "/tmp/mfw-test-one",
			MFW_TMUX_SOCKET: "mfw-test-socket",
			KEEP_ME: "yes",
		});
	});

	test("cleanup validation accepts only an explicit prefixed temp child", () => {
		expect(validateTestHome("/tmp/mfw-test-abc", "/tmp")).toBe(
			"/tmp/mfw-test-abc",
		);
		for (const unsafe of ["/tmp", "/", "/tmp/not-mfw", "/else/mfw-test-abc"]) {
			expect(() => validateTestHome(unsafe, "/tmp")).toThrow(
				"refusing to clean unvalidated test home",
			);
		}
	});
});
