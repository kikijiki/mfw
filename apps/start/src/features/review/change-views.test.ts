import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import CHANGE_VIEWS from "./change-views.json";

const ROOT = join(import.meta.dir, "..", "..", "..", "..", "..");

interface Hit {
	file: string;
	expr: string;
}

/*
 * The change views draw most data as JSX, which the scan above cannot see. So
 * their JSX is parsed: every value drawn as a child, or put in an attribute a
 * person reads, that is NAMED like text must be handed to `components/Raw.tsx`
 * (as a prop of its own) or to a sanitizer, or be listed here.
 *
 * Blind spot, honestly: what a helper function returns, and a value drawn under
 * a name that says nothing about it. The rendered fuzz
 * (`apps/start/src/features/review/change-hostile-fuzz.test.tsx`) covers those
 * by drawing hostile data.
 */

/** Attributes whose text a person reads, or has read to them. */
const READ_ATTRS = new Set([
	"aria-label",
	"title",
	"tip",
	"alt",
	"placeholder",
	"description",
	"label",
]);
const READ_NAMES =
	/\b(title|question|message|name|branch|path|paths|detail|text|line|label|rationale|body|error|command|summary|note|notes|source|target|evidence|criterion|file|model|change|reason|subject|author|content|host|effort|role|owns|pattern|head|fix|a|b|base)\b/i;
const SANITIZERS =
	/^(showName|showRaw|sanitizeLabel|sanitizeData|quoteData|quoteBlock|dataLabel|dataTitle)$/;
/** Calls that hand on the text they are given. */
const SAME_TEXT = /^(trim|slice|toString|join|toUpperCase|toLowerCase)$/;

function scanJsx(file: string, source: string): Hit[] {
	const tree = ts.createSourceFile(
		file,
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TSX,
	);
	const hits: Hit[] = [];
	const flag = (node: ts.Node, name: string) => {
		const words = name.replace(/([a-z])([A-Z])/g, "$1 $2");
		if (READ_NAMES.test(words)) {
			hits.push({ file, expr: node.getText(tree).replace(/\s+/g, " ") });
		}
	};
	/** The values `node` can put on the screen. */
	const drawn = (node: ts.Expression): void => {
		if (ts.isIdentifier(node)) flag(node, node.text);
		else if (ts.isPropertyAccessExpression(node)) flag(node, node.name.text);
		else if (ts.isElementAccessExpression(node)) drawn(node.expression);
		else if (
			ts.isParenthesizedExpression(node) ||
			ts.isNonNullExpression(node) ||
			ts.isAsExpression(node)
		) {
			drawn(node.expression);
		} else if (ts.isConditionalExpression(node)) {
			drawn(node.whenTrue);
			drawn(node.whenFalse);
		} else if (ts.isBinaryExpression(node)) {
			const op = node.operatorToken.kind;
			if (op === ts.SyntaxKind.AmpersandAmpersandToken) drawn(node.right);
			else if (
				op === ts.SyntaxKind.BarBarToken ||
				op === ts.SyntaxKind.QuestionQuestionToken ||
				op === ts.SyntaxKind.PlusToken
			) {
				drawn(node.left);
				drawn(node.right);
			}
		} else if (ts.isTemplateExpression(node)) {
			for (const span of node.templateSpans) drawn(span.expression);
		} else if (ts.isCallExpression(node)) {
			const callee = node.expression;
			if (ts.isIdentifier(callee)) {
				if (SANITIZERS.test(callee.text)) return;
				if (callee.text === "String") node.arguments.forEach(drawn);
			} else if (ts.isPropertyAccessExpression(callee)) {
				if (callee.name.text === "stringify") node.arguments.forEach(drawn);
				else if (SAME_TEXT.test(callee.name.text)) drawn(callee.expression);
			}
		}
	};
	const visit = (node: ts.Node) => {
		if (ts.isJsxExpression(node) && node.expression) {
			const parent = node.parent;
			if (
				ts.isJsxElement(parent) ||
				ts.isJsxFragment(parent) ||
				(ts.isJsxAttribute(parent) && READ_ATTRS.has(parent.name.getText(tree)))
			) {
				drawn(node.expression);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(tree);
	return hits;
}

/** [file, expression, why it is safe to draw as it is]. */
const REVIEWED_JSX: [string, string | RegExp, string][] = [
	[
		"apps/start/src/components/Raw.tsx",
		"part.text",
		"this IS the written-out text: a part of rawParts",
	],
	[
		"apps/start/src/features/review/ChangeFiles.tsx",
		"label",
		"a button's and a row's host-written words ('Next part', 'Before')",
	],
	[
		"apps/start/src/features/review/ChangeState.tsx",
		"title",
		"ChangeAlert's heading: every caller passes a literal of the host's",
	],
	[
		"apps/start/src/features/review/DecisionBar.tsx",
		"decision.message",
		"a sentence decisionFor chose from the host's own; a branch in it went through alreadyLandedSentence",
	],
	[
		"apps/start/src/features/review/DiffView.tsx",
		/^(modeNote|moveNote|binaryNote|line|read\.note)$/,
		"elements the component or its caller built from host words, a line number, and one of readEndings' fixed sentences",
	],
	["apps/start/src/features/files/FileDiffView.tsx", "line", "a line number"],
	[
		"apps/start/src/features/tasks/CloseUnmerged.tsx",
		/^(line|words\?\.title)$/,
		"closeUnmergedWords' own sentences: the card id through sanitizeData, the branch through quoteData",
	],
	[
		"apps/start/src/features/triggers/ArmReview.tsx",
		"file.role",
		"one of the pin schema's three words: entry, source, config",
	],
	[
		"apps/start/src/features/review/ReviewPage.tsx",
		"task.data?.title",
		"the title prop of ReviewTitle, which sanitises it",
	],
	[
		"apps/start/src/features/review/ReviewPage.tsx",
		"assessment.evidenceClass",
		"one of three fixed words of the schema",
	],
	[
		"apps/start/src/features/review/VerdictHistory.tsx",
		/^(title|f\.line)$/,
		"the panel's host title with two counts, and a line number",
	],
	[
		"apps/start/src/features/inspector/GroupCompare.tsx",
		"label",
		"a row heading of the host's own",
	],
	[
		"apps/start/src/features/repo/parts.tsx",
		/^(b\.(title|label)|body|row\.label)$/,
		"branchBadges' host words, an element built above from sanitised parts, and a status word of the host's",
	],
];

describe("the change views draw no raw text in JSX", () => {
	const hits = CHANGE_VIEWS.flatMap((f) =>
		scanJsx(f, readFileSync(join(ROOT, f), "utf8")),
	);
	const reviewed = (h: Hit) =>
		REVIEWED_JSX.find(
			([file, expr]) =>
				h.file === file &&
				(typeof expr === "string" ? h.expr === expr : expr.test(h.expr)),
		);

	test("every drawn value named like text is reviewed", () => {
		expect(
			hits.filter((h) => !reviewed(h)).map((h) => `${h.file}: ${h.expr}`),
		).toEqual([]);
	});

	test("every reviewed entry still matches something", () => {
		expect(
			REVIEWED_JSX.filter(
				([file, expr]) =>
					!hits.some(
						(h) =>
							h.file === file &&
							(typeof expr === "string" ? h.expr === expr : expr.test(h.expr)),
					),
			).map(([file, expr]) => `${file}: ${String(expr)}`),
		).toEqual([]);
	});

	test("it catches what it exists to catch", () => {
		const found = (jsx: string) =>
			scanJsx("x.tsx", `const x = (${jsx});`).length;
		for (const raw of [
			"<span>{file.path}</span>",
			"<pre>{line || ' '}</pre>",
			"<span>{a.host ? <b>on {a.host}</b> : null}</span>",
			"<Tip tip={c.detail} />",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: JSX source under test
			"<i aria-label={`Open ${file.path}`} />",
			"<>{open ? row.subject : null}</>",
			"<pre>{JSON.stringify(report.notes)}</pre>",
		]) {
			expect([raw, found(raw) > 0]).toEqual([raw, true]);
		}
		for (const ok of [
			"<Raw text={file.path} />",
			"<span><Said text={c.detail} /></span>",
			"<option>{showRaw(file.path)}</option>",
			"<span>{files.length}</span>",
			"<span>{count} files</span>",
			"<input value={draft.body} />",
		]) {
			expect([ok, found(ok)]).toEqual([ok, 0]);
		}
	});
});
