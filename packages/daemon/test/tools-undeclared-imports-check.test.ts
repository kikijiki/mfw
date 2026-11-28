import { expect, test } from "bun:test";
import {
	importedPackages,
	isTestFile,
	undeclared,
} from "../../../tools/undeclared-imports-check.ts";

test("finds bare specifiers in every import form, type-only included", () => {
	const text = [
		`import type { Link } from "mdast";`,
		`import { visit } from "unist-util-visit";`,
		`import x from "@scope/pkg/sub/path";`,
		`export * from "re-export";`,
		`import "side-effect";`,
		// Spelled in two pieces so the checker does not read this fixture as an import of this file.
		`const m = await import(${JSON.stringify("dynamic-mod")});`,
		`import fs from "node:fs";`,
		`import { join } from "path";`,
		`import { a } from "./local";`,
		`import { b } from "~/lib/b";`,
	].join("\n");
	expect(importedPackages(text).sort()).toEqual([
		"@scope/pkg",
		"dynamic-mod",
		"mdast",
		"re-export",
		"side-effect",
		"unist-util-visit",
	]);
});

test("flags an import the package.json does not declare", () => {
	const text = `import type { Link } from "mdast";\nimport { v } from "unist-util-visit";`;
	const pkg = { dependencies: { "unist-util-visit": "^5" } };
	expect(undeclared(text, pkg)).toEqual(["mdast"]);
	expect(
		undeclared(text, { ...pkg, devDependencies: { "@types/mdast": "^4" } }),
	).toEqual([]);
	expect(undeclared(text, { ...pkg, devDependencies: { mdast: "1" } })).toEqual(
		[],
	);
	expect(
		undeclared(`import x from "@scope/pkg";`, {
			devDependencies: { "@types/scope__pkg": "1" },
		}),
	).toEqual([]);
	expect(undeclared(text, pkg, new Set(["mdast"]))).toEqual([]);
});

test("only a test file may use the root's development dependencies", () => {
	expect(
		[
			"packages/daemon/test/landing-inputs.test.ts",
			"packages/daemon/test/support/brain-unit.ts",
			"apps/start/src/lib/live.test.ts",
			"apps/start/src/desk/plan/hostile.test.tsx",
		].filter((f) => !isTestFile(f)),
	).toEqual([]);
	expect(
		[
			"packages/daemon/src/merge-queue.ts",
			"packages/daemon/src/latest/contest.ts",
			"tools/compile.ts",
		].filter(isTestFile),
	).toEqual([]);
});
