import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { INVISIBLE } from "@mfw/daemon/lead/invisible";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import { Quoted, Said, Stored } from "../components/Raw";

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
/**
 * Components of `components/Raw.tsx` whose `text` is drawn with every hidden
 * and reordering character written out (`rawParts`), so none reaches the page
 * unseen. The test below renders each with such text. Only one imported from
 * that module counts.
 */
const WRITES_OUT = new Set(["Said", "Stored", "Quoted"]);

/** The names a file imports from `components/Raw`. */
function rawImports(tree: ts.SourceFile): Set<string> {
	const names = new Set<string>();
	for (const st of tree.statements) {
		if (
			!ts.isImportDeclaration(st) ||
			!ts.isStringLiteral(st.moduleSpecifier) ||
			!/(^|\/)components\/Raw$|^\.\/Raw$/.test(st.moduleSpecifier.text)
		)
			continue;
		const bound = st.importClause?.namedBindings;
		if (bound && ts.isNamedImports(bound))
			for (const el of bound.elements)
				if (!el.propertyName) names.add(el.name.text);
	}
	return names;
}

/** Whether `attr` hands its text to one of `WRITES_OUT`. */
function writtenOut(attr: ts.JsxAttribute, imported: Set<string>): boolean {
	const tag = attr.parent.parent.tagName.getText();
	return (
		attr.name.getText() === "text" && WRITES_OUT.has(tag) && imported.has(tag)
	);
}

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
	const imported = rawImports(tree);
	const visit = (node: ts.Node): void => {
		if (ts.isJsxExpression(node) && node.expression) {
			const parent = node.parent;
			const printed =
				ts.isJsxElement(parent) ||
				ts.isJsxFragment(parent) ||
				(ts.isJsxAttribute(parent) &&
					READ.has(parent.name.getText()) &&
					!writtenOut(parent, imported));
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

	test("only the components that write hidden characters out are cleaners", () => {
		const use =
			"const a = <><Said text={c.name} /><Stored text={f.path} /></>;";
		expect(
			scan(
				"x.tsx",
				`import { Said, Stored } from "../../components/Raw";\n${use}`,
			),
		).toEqual([]);
		// The same names from anywhere else, or another attribute, are not.
		expect(
			scan("x.tsx", `import { Said, Stored } from "./words";\n${use}`),
		).toEqual(["c.name", "f.path"]);
		expect(
			scan(
				"x.tsx",
				'import { Said } from "../../components/Raw";\nconst a = <Said title={c.name} />;',
			),
		).toEqual(["c.name"]);
	});

	test("and each of them leaves no unseen character in what it draws", () => {
		const char = (code: number) => String.fromCodePoint(code);
		const hostile = `a${char(0x202e)}b${char(0x2066)}c${char(0x200b)}d${char(0xfeff)}e${char(0xa0)}f${char(0x1b)}g h`;
		for (const drawn of [Said, Stored, Quoted]) {
			const html = renderToStaticMarkup(
				createElement(drawn, { text: hostile }),
			);
			expect(
				Array.from(html).filter((c) => INVISIBLE.test(c) && c !== " "),
			).toEqual([]);
			expect(html).toContain("⟨U+202E⟩");
			expect(html).toContain("⟨U+00A0⟩");
		}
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
