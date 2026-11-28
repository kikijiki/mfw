import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { CompiledSandbox } from "../src/containment/compile-bwrap.ts";
import { collectProbe } from "../src/containment/probe-collect.ts";
import type { ProbePlan } from "../src/containment/probe-run.ts";
import { expectation } from "./support/probe-observations.ts";

/**
 * Whoever can hand the probe its child, or its reading of the child's limits,
 * can invent a pass. Production code has no way to: held here by behaviour and
 * by who imports what. `probe-live.test.ts` holds the same for `attestSandbox`
 * against a real sandbox.
 */

const ROOT = resolve(import.meta.dir, "../../..");

/** Every source file that ships: not a test, and not in a test folder. */
const shipped = ["packages", "apps", "tools"].flatMap((top) =>
	[...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: join(ROOT, top) })]
		.map((f) => `${top}/${f}`)
		.filter(
			(f) =>
				!/(?:^|\/)(?:node_modules|dist|\.output|test|tests)\//.test(f) &&
				!/\.(?:test|test-only)\.tsx?$/.test(f),
		),
);

const importers = (what: RegExp) =>
	shipped.filter((f) => {
		const source = readFileSync(join(ROOT, f), "utf8");
		return [
			...source.matchAll(
				/(?:from\s*|import\s*\(\s*|require\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm,
			),
		].some((m) => what.test(m[1] as string));
	});

describe("the probe's stand-ins are out of production's reach", () => {
	test("the scan reads the sources", () => {
		expect(shipped.length).toBeGreaterThan(400);
		expect(shipped).toContain(
			relative(
				ROOT,
				join(ROOT, "packages/daemon/src/containment/probe-run.ts"),
			),
		);
	});

	test("only collectProbe's own file imports the core that takes them", () => {
		expect(importers(/probe-collect-core/)).toEqual([
			"packages/daemon/src/containment/probe-collect.ts",
		]);
	});

	test("no shipped file imports a test-only file", () => {
		expect(importers(/\.test-only(?:\.ts)?$/)).toEqual([]);
	});

	test("collectProbe passes the host's own, and takes nothing for either", () => {
		const source = readFileSync(
			join(ROOT, "packages/daemon/src/containment/probe-collect.ts"),
			"utf8",
		);
		expect(source).toContain(
			"{ launch: launchSandbox, readCgroup: readHostCgroup }",
		);
		expect(source).not.toMatch(/\.\.\.\s*opts|\bProbeSeams\b/);
	});

	test("a stand-in sent along with the options is never called", async () => {
		let called = 0;
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const items = await collectProbe(
				{ env: {}, argv: [] } as unknown as CompiledSandbox,
				{ spec: {}, expectation: expectation() } as unknown as ProbePlan,
				{
					scope: "none",
					timeoutMs: 2_000,
					launch: () => {
						called++;
						throw new Error("stand-in");
					},
					readCgroup: () => {
						called++;
						return null;
					},
				} as never,
			);
			expect(called).toBe(0);
			expect(items.filter((i) => i.status !== "fail")).toEqual([]);
			expect(items[0]?.detail).not.toContain("stand-in");
		} finally {
			warn.mockRestore();
		}
	});
});
