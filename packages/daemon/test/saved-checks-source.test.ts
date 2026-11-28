import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import type { ProjectConfig } from "../src/boot.ts";

/**
 * One source of a project's saved checks, `SavedChecks` (`check-policy.ts`),
 * which reads the config file on every call. A copy taken when a project
 * attached once outlived the owner retiring a check: the regression sweep went
 * on running it, blamed finished tasks and stopped every merge. So no copy can
 * be taken: the daemon is not handed the checks at boot, and a module that
 * starts reading them from somewhere else fails here.
 */

// TYPE LEVEL: boot cannot be given a project's checks, so nothing wired there
// can keep them. Adding either field back stops `tsc` on this line.
type AtBoot = Extract<keyof ProjectConfig, "mergeChecks" | "checkPrefix">;
const NOT_AT_BOOT: [AtBoot] extends [never] ? true : never = true;

const ROOT = join(import.meta.dir, "..", "..", "..");
const SOURCES = ["packages/daemon/src", "packages/api/src"].flatMap((dir) =>
	[...new Bun.Glob("**/*.{ts,tsx}").scanSync(join(ROOT, dir))]
		.filter((file) => !/\.test\.tsx?$/.test(file))
		.map((file) => join(dir, file)),
);

const parse = (path: string) =>
	ts.createSourceFile(
		path,
		readFileSync(join(ROOT, path), "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);

const walk = (node: ts.Node, visit: (n: ts.Node) => void) => {
	visit(node);
	node.forEachChild((child) => walk(child, visit));
};

const filesWhere = (matches: (node: ts.Node) => boolean) =>
	SOURCES.filter((path) => {
		let found = false;
		walk(parse(path), (node) => {
			found ||= matches(node);
		});
		return found;
	})
		.map((path) => relative("packages", path))
		.sort();

const FIELDS = new Set(["mergeChecks", "checkPrefix"]);

/** Reading either field off a value: `x.mergeChecks`, `x["checkPrefix"]` or
 *  `const { mergeChecks } = x`. */
const readsAField = (node: ts.Node): boolean =>
	(ts.isPropertyAccessExpression(node) && FIELDS.has(node.name.text)) ||
	(ts.isElementAccessExpression(node) &&
		ts.isStringLiteral(node.argumentExpression) &&
		FIELDS.has(node.argumentExpression.text)) ||
	(ts.isBindingElement(node) &&
		ts.isObjectBindingPattern(node.parent) &&
		FIELDS.has((node.propertyName ?? node.name).getText()));

/** Every module that reads one, and what it reads it from. */
const READERS: Record<string, string> = {
	"daemon/src/automatic-landing.ts":
		"its caller's fresh reading, and the accepted baseline",
	"daemon/src/boot.ts": "the agent's prompt, from a reading made then",
	"daemon/src/check-policy.ts": "THE source: the config file entry",
	"daemon/src/checks-on-main.ts":
		"its caller's fresh reading, and the accepted baseline",
	"daemon/src/maintenance.ts": "readings made inside the sweep and the reopen",
	"daemon/src/merge-queue.ts":
		"`checkPolicy.standing()` of the moment, and the accepted baseline",
	"daemon/src/run-checks.ts": "a standing handed to it, and the baseline",
	"daemon/src/settings.ts": "the settings view and the patch, over the file",
	"daemon/src/verifier.ts": "the options of one verification",
};

/** Anything typed as a project's checks and kept on an object. */
const keepsChecks = (node: ts.Node): boolean =>
	(ts.isPropertyDeclaration(node) ||
		(ts.isParameter(node) &&
			ts.isConstructorDeclaration(node.parent) &&
			(node.modifiers?.length ?? 0) > 0)) &&
	/\b(ProjectChecks|LandingChecks)\b/.test(node.type?.getText() ?? "");

describe("one source of the saved checks", () => {
	test("boot is not handed a project's checks", () => {
		expect(NOT_AT_BOOT).toBe(true);
	});

	test("only the listed modules read a project's checks off a value", () => {
		expect(filesWhere(readsAField)).toEqual(Object.keys(READERS).sort());
	});

	test("no object keeps a copy of them", () => {
		expect(filesWhere(keepsChecks)).toEqual([]);
	});

	test("the config file entry is turned into checks in one module", () => {
		const turns = filesWhere(
			(node) =>
				ts.isCallExpression(node) &&
				node.expression.getText() === "projectChecksOf",
		);
		expect(turns).toEqual(["daemon/src/check-policy.ts"]);
	});

	test("the accessors that served a startup copy are gone", () => {
		for (const path of SOURCES) {
			const text = readFileSync(join(ROOT, path), "utf8");
			for (const gone of [
				"effectiveVerification",
				"projectMergeChecks",
				"checkPolicy.booted",
			])
				expect([path, gone, text.includes(gone)]).toEqual([path, gone, false]);
		}
	});

	test("it sees a new reader of a kept entry", () => {
		const sample = ts.createSourceFile(
			"sample.ts",
			"const { mergeChecks } = cfg; cfg.checkPrefix; class A { private readonly c: ProjectChecks; }",
			ts.ScriptTarget.Latest,
			true,
		);
		let reads = 0;
		let kept = 0;
		walk(sample, (node) => {
			if (readsAField(node)) reads++;
			if (keepsChecks(node)) kept++;
		});
		expect([reads, kept]).toEqual([2, 1]);
	});
});
