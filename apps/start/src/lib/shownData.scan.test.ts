import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/**
 * Display fields are cleaned where the data arrives (`shownData.ts`). A name
 * that is also a key keeps its bytes there, so every old page that PRINTS one
 * must pass it through `shown` (or the shared sanitiser). This reads the
 * source of every old page: a name, path or branch put into the page's text,
 * or into a tooltip or screen-reader label, with nothing cleaning it, fails.
 */

const SRC = join(import.meta.dir, "..");
const OLD = ["features", "components"];

/** Property names that hold someone else's text and are also keys. */
const KEYS = new Set([
	"name",
	"path",
	"paths",
	"oldPath",
	"newPath",
	"displayPath",
	"branch",
	"targetBranch",
	"integrationBranch",
	"upstream",
	"worktreeId",
	"filename",
	"fileName",
	"podId",
]);
/** Attributes a person reads or hears. */
const READ = new Set([
	"tip",
	"title",
	"aria-label",
	"alt",
	"label",
	"description",
	"placeholder",
	"text",
]);
const CLEANERS = new Set([
	"shown",
	"sanitizeLabel",
	"sanitizeData",
	"quoteData",
	"deskName",
]);

/** [file, expression, why it is not someone else's text]. */
const REVIEWED: [string, RegExp, string][] = [
	[
		"features/flow/TimelineCell.tsx",
		/^MARK_LOOK\[m\.kind\]\.name$/,
		"a name from the host's own table of timeline marks",
	],
];

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (name.endsWith(".tsx") && !name.endsWith(".test.tsx")) out.push(p);
	}
	return out;
}

/** The raw key reads inside `node` whose value can reach the page. */
function rawKeys(node: ts.Node, found: ts.Node[]): void {
	if (
		ts.isCallExpression(node) &&
		ts.isIdentifier(node.expression) &&
		CLEANERS.has(node.expression.text)
	)
		return;
	if (ts.isPropertyAccessExpression(node) && KEYS.has(node.name.text)) {
		found.push(node);
		return;
	}
	if (ts.isConditionalExpression(node)) {
		rawKeys(node.whenTrue, found);
		rawKeys(node.whenFalse, found);
	} else if (ts.isBinaryExpression(node)) {
		// `a && b` shows only b; `a ?? b` and `a || b` may show either.
		const op = node.operatorToken.kind;
		if (
			op === ts.SyntaxKind.QuestionQuestionToken ||
			op === ts.SyntaxKind.BarBarToken ||
			op === ts.SyntaxKind.PlusToken
		) {
			rawKeys(node.left, found);
			rawKeys(node.right, found);
		} else if (op === ts.SyntaxKind.AmpersandAmpersandToken)
			rawKeys(node.right, found);
	} else if (ts.isTemplateExpression(node)) {
		for (const span of node.templateSpans) rawKeys(span.expression, found);
	} else if (ts.isParenthesizedExpression(node))
		rawKeys(node.expression, found);
}

function scan(file: string, source: string): string[] {
	const tree = ts.createSourceFile(
		file,
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TSX,
	);
	const hits: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isJsxExpression(node) && node.expression) {
			const parent = node.parent;
			const printed =
				ts.isJsxElement(parent) ||
				ts.isJsxFragment(parent) ||
				(ts.isJsxAttribute(parent) && READ.has(parent.name.getText()));
			if (printed) {
				const found: ts.Node[] = [];
				rawKeys(node.expression, found);
				for (const f of found) hits.push(f.getText());
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(tree);
	return hits;
}

describe("old pages never print a raw name, path or branch", () => {
	test("the scan sees text, attributes and templates, and passes what is cleaned", () => {
		const bad = scan(
			"x.tsx",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: source text under test
			'const a = <p title={b.branch} aria-label={`Delete ${f.name}`}>{r.path ?? "x"}{ok && e.name}</p>;',
		);
		expect(bad).toEqual(["b.branch", "f.name", "r.path", "e.name"]);
		expect(
			scan(
				"x.tsx",
				"const a = <p key={b.name} value={f.path} to={href(w.branch)}>{shown(r.path)}{e.name ? 1 : 2}</p>;",
			),
		).toEqual([]);
	});

	const hits = OLD.flatMap((dir) => walk(join(SRC, dir))).flatMap((file) =>
		scan(file, readFileSync(file, "utf8")).map(
			(expr) => [relative(SRC, file), expr] as const,
		),
	);
	const reviewed = ([file, expr]: readonly [string, string]) =>
		REVIEWED.some(([f, e]) => f === file && e.test(expr));

	test("every printed name goes through the sanitiser", () => {
		expect(
			hits.filter((h) => !reviewed(h)).map(([f, e]) => `${f}: ${e}`),
		).toEqual([]);
	});

	test("every reviewed entry still matches something", () => {
		expect(
			REVIEWED.filter(
				([f, e]) => !hits.some(([file, expr]) => file === f && e.test(expr)),
			).map(([f, e]) => `${f}: ${e}`),
		).toEqual([]);
	});
});
