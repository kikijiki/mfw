import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/**
 * Reads the daemon's and the API's source for the places the owner's authority
 * is attached to a merge or a pick, so that a test can hold each to a record
 * (`owner-answers-recorded.test.ts`). Nothing here is listed by hand: a site is found
 * by what it writes.
 *
 * It reads the syntax of one file at a time. A table or a method held in a
 * simple alias is followed (`aliased`), a value held to a type (`as const`,
 * `satisfies`) is read as the value, and a quoted key as the key. It still does
 * not see one that reaches a write any other way: as an argument or a
 * parameter, inside an object or an array, returned by a function, assigned
 * after its declaration, chosen by a condition, kept in a field of a class,
 * exported again under another name, or looked up by a computed key; nor a
 * write whose values are built elsewhere (`.set(patch)`) or spread into the
 * object (`.set({ ...patch })`, which hides `state` and `winnerRunId`); nor the
 * `.set` of a half-built write held in a name of its own, nor a table or a
 * recorder reached through `.call` or `.apply`; nor SQL written as text. It
 * guards against a path added by accident, not one hidden on purpose.
 */

const PACKAGES = join(import.meta.dir, "../..");

export interface Parsed {
	/** Relative to `packages/`. */
	file: string;
	source: ts.SourceFile;
}

export function parse(globPattern: string): Parsed[] {
	return [...new Bun.Glob(globPattern).scanSync(PACKAGES)]
		.filter((file) => !/(^|\/)(node_modules|test)\//.test(file))
		.sort()
		.map((file) => ({
			file,
			source: ts.createSourceFile(
				file,
				readFileSync(join(PACKAGES, file), "utf8"),
				ts.ScriptTarget.Latest,
				true,
			),
		}));
}

export function each(node: ts.Node, visit: (node: ts.Node) => void): void {
	visit(node);
	ts.forEachChild(node, (child) => each(child, visit));
}

const textOf = (node: ts.Node) => node.getText();

/** Without the brackets and type assertions round it. */
function bare(node: ts.Expression): ts.Expression {
	return ts.isParenthesizedExpression(node) ||
		ts.isAsExpression(node) ||
		ts.isTypeAssertionExpression(node) ||
		ts.isNonNullExpression(node) ||
		ts.isSatisfiesExpression(node)
		? bare(node.expression)
		: node;
}

/** What declares a name where it is used: the nearest scope that has it. */
function declarationOf(use: ts.Identifier): ts.Node | null {
	const named = (name: ts.BindingName): ts.Node | null => {
		if (ts.isIdentifier(name))
			return name.text === use.text ? name.parent : null;
		for (const element of name.elements) {
			if (!ts.isBindingElement(element)) continue;
			const found = named(element.name);
			if (found) return found;
		}
		return null;
	};
	const among = (list: ts.VariableDeclarationList) => {
		for (const d of list.declarations) {
			const found = named(d.name);
			if (found) return found;
		}
		return null;
	};
	const inStatement = (s: ts.Statement): ts.Node | null => {
		if (ts.isVariableStatement(s)) return among(s.declarationList);
		if (
			(ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) &&
			s.name?.text === use.text
		)
			return s;
		if (!ts.isImportDeclaration(s)) return null;
		const bindings = s.importClause?.namedBindings;
		if (!bindings || !ts.isNamedImports(bindings)) return null;
		return bindings.elements.find((e) => e.name.text === use.text) ?? null;
	};
	for (let n: ts.Node | undefined = use.parent; n; n = n.parent) {
		let found: ts.Node | null = null;
		if (ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n))
			for (const s of n.statements) found ??= inStatement(s);
		else if (ts.isCaseClause(n) || ts.isDefaultClause(n))
			for (const s of n.statements) found ??= inStatement(s);
		else if (ts.isFunctionLike(n))
			for (const p of n.parameters) found ??= named(p.name);
		else if (
			(ts.isForStatement(n) ||
				ts.isForOfStatement(n) ||
				ts.isForInStatement(n)) &&
			n.initializer &&
			ts.isVariableDeclarationList(n.initializer)
		)
			found = among(n.initializer);
		else if (ts.isCatchClause(n) && n.variableDeclaration)
			found = named(n.variableDeclaration.name);
		if (found) return found;
	}
	return null;
}

/** What an initializer names, if it only names something: `x`, `a.b`, `f.bind(a)`. */
function namedBy(init: ts.Expression): ts.Expression | null {
	const node = bare(init);
	if (
		ts.isIdentifier(node) ||
		ts.isPropertyAccessExpression(node) ||
		(ts.isElementAccessExpression(node) &&
			ts.isStringLiteral(node.argumentExpression))
	)
		return node;
	return ts.isCallExpression(node) &&
		ts.isPropertyAccessExpression(node.expression) &&
		node.expression.name.text === "bind"
		? node.expression.expression
		: null;
}

/**
 * `node` as text, with simple aliases put back: a name declared only as
 * another name or member reads as what it names, through any number of steps
 * (`const jobs = mergeJobs`, `const go = queue.retry.bind(queue)`,
 * `const { mergeQueue: q } = svc`, `import { writeApproval as w }`).
 */
export function aliased(
	node: ts.Expression,
	seen = new Set<ts.Node>(),
): string {
	const e = bare(node);
	if (ts.isPropertyAccessExpression(e))
		return `${aliased(e.expression, seen)}.${e.name.text}`;
	if (
		ts.isElementAccessExpression(e) &&
		ts.isStringLiteral(e.argumentExpression)
	)
		return `${aliased(e.expression, seen)}.${e.argumentExpression.text}`;
	if (!ts.isIdentifier(e)) return textOf(e);
	const decl = declarationOf(e);
	if (!decl || seen.has(decl)) return e.text;
	const next = new Set(seen).add(decl);
	if (ts.isImportSpecifier(decl)) return decl.propertyName?.text ?? e.text;
	if (ts.isVariableDeclaration(decl)) {
		const target = decl.initializer ? namedBy(decl.initializer) : null;
		return target ? aliased(target, next) : e.text;
	}
	if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
		const key = decl.propertyName ? textOf(decl.propertyName) : e.text;
		const from = decl.parent.parent;
		return ts.isVariableDeclaration(from) && from.initializer
			? `${aliased(from.initializer, next)}.${key}`
			: key;
	}
	return e.text;
}

/** The last name of what a call is aimed at: `schema.mergeJobs` is `mergeJobs`. */
export const tableOf = (node: ts.Node | undefined): string =>
	node
		? (aliased(node as ts.Expression)
				.split(".")
				.pop() as string)
		: "";

/** `a.b.c(...)`'s `a.b.c`, or the name of a bare call, aliases put back. */
export const calleeOf = (call: ts.CallExpression) => aliased(call.expression);

/** The call `node` is, or the one a name was declared to hold. */
function callBehind(node: ts.Expression): ts.CallExpression | null {
	const e = bare(node);
	if (ts.isCallExpression(e)) return e;
	if (!ts.isIdentifier(e)) return null;
	const decl = declarationOf(e);
	return decl && ts.isVariableDeclaration(decl) && decl.initializer
		? callBehind(decl.initializer)
		: null;
}

/** The method or function a node is in: the innermost one that has a name. */
export function enclosingName(node: ts.Node): string {
	for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
		if (
			(ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) &&
			n.name &&
			ts.isIdentifier(n.name)
		)
			return n.name.text;
		if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
			const named = n.parent;
			if (ts.isVariableDeclaration(named) && ts.isIdentifier(named.name))
				return named.name.text;
			if (ts.isPropertyAssignment(named) && ts.isIdentifier(named.name))
				return named.name.text;
		}
	}
	return "(module)";
}

/** The function node `enclosingName` found. */
export function enclosingFunction(node: ts.Node): ts.Node | null {
	for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
		if (
			(ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) &&
			n.name &&
			ts.isIdentifier(n.name)
		)
			return n;
		if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
			const named = n.parent;
			if (
				(ts.isVariableDeclaration(named) || ts.isPropertyAssignment(named)) &&
				ts.isIdentifier(named.name)
			)
				return n;
		}
	}
	return null;
}

/** The callback of the `withTx(...)` this node is written inside, if any. */
export function transactionOf(node: ts.Node): ts.Node | null {
	for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
		if (
			(ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
			ts.isCallExpression(n.parent) &&
			/\bwithTx$/.test(calleeOf(n.parent))
		)
			return n;
	}
	return null;
}

export const callsIn = (node: ts.Node, name: RegExp): ts.CallExpression[] => {
	const found: ts.CallExpression[] = [];
	each(node, (n) => {
		if (ts.isCallExpression(n) && name.test(calleeOf(n))) found.push(n);
	});
	return found;
};

export type Kind =
	/** Puts a merge job in the queue to land. */
	| "makes a job"
	/** Moves a job to `queued`, or to a state a caller gives. */
	| "releases a job"
	/** Writes what a job's approval says. */
	| "writes an approval"
	/** Writes the owner's approval of files this machine runs. */
	| "writes a host approval"
	/** Names the winner of an attempt group. */
	| "names a winner";

export interface Site {
	/** `daemon/src/merge-queue.ts#enqueue`, with what it does. */
	key: string;
	kind: Kind;
	file: string;
	fn: string;
	node: ts.Node;
}

/** A property's key as written: `state`, `"state"` or `["state"]`. */
const keyOf = (name: ts.PropertyName | undefined): string | null => {
	if (!name) return null;
	if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
	return ts.isComputedPropertyName(name) &&
		ts.isStringLiteralLike(name.expression)
		? name.expression.text
		: null;
};

/** An object literal argument's property, by name. */
const property = (arg: ts.Expression | undefined, name: string) => {
	if (!arg || !ts.isObjectLiteralExpression(arg)) return undefined;
	return arg.properties.find((p) => keyOf(p.name) === name);
};

/** The value written there, when it is a literal or `null`; null: anything else. */
const literal = (p: ts.ObjectLiteralElementLike): string | null => {
	if (!ts.isPropertyAssignment(p)) return null;
	const value = bare(p.initializer);
	if (ts.isStringLiteralLike(value)) return value.text;
	return value.kind === ts.SyntaxKind.NullKeyword ? "null" : null;
};

/** Every write of the kinds above. */
export function sites(parsed: Parsed[]): Site[] {
	const out: Site[] = [];
	for (const { file, source } of parsed)
		each(source, (node) => {
			if (!ts.isCallExpression(node)) return;
			const add = (kind: Kind) =>
				out.push({
					key: `${file}#${enclosingName(node)}: ${kind}`,
					kind,
					file,
					fn: enclosingName(node),
					node,
				});
			const callee = calleeOf(node);
			const name = callee.split(".").pop();
			if (
				/\.insert$/.test(callee) &&
				tableOf(node.arguments[0]) === "mergeJobs"
			)
				add("makes a job");
			// `x.update(mergeJobs).set({ state })`
			const updated =
				ts.isPropertyAccessExpression(node.expression) &&
				node.expression.name.text === "set"
					? callBehind(node.expression.expression)
					: null;
			if (
				updated &&
				/\.update$/.test(calleeOf(updated)) &&
				tableOf(updated.arguments[0]) === "mergeJobs"
			) {
				const state = property(node.arguments[0], "state");
				// A literal other than "queued" is not a release.
				if (state && (literal(state) ?? "queued") === "queued")
					add("releases a job");
			}
			if (name === "writeApproval") add("writes an approval");
			if (name === "recordHostMergeApproval") add("writes a host approval");
			if (
				/(^|\.)(set|setGroup)$/.test(callee) &&
				(() => {
					const w = property(
						node.arguments[node.arguments.length - 1],
						"winnerRunId",
					);
					return w !== undefined && literal(w) !== "null";
				})()
			)
				add("names a winner");
			if (name === "pickByApproval") add("names a winner");
		});
	return out;
}

/** The tools of the cards the host itself raises, from `insert(brainActions)`. */
export function cardTools(
	parsed: Parsed[],
	/** `NAME = "value"` constants, across the source. */
	constants: Map<string, string>,
): { tools: string[]; fromActCall: boolean; unresolved: string[] } {
	const tools: string[] = [];
	const unresolved: string[] = [];
	let fromActCall = false;
	for (const { file, source } of parsed)
		each(source, (node) => {
			if (
				!ts.isCallExpression(node) ||
				!/\.values$/.test(calleeOf(node)) ||
				!ts.isCallExpression(
					(node.expression as ts.PropertyAccessExpression).expression,
				) ||
				!/\.insert$/.test(
					calleeOf(
						(node.expression as ts.PropertyAccessExpression)
							.expression as ts.CallExpression,
					),
				) ||
				tableOf(
					(
						(node.expression as ts.PropertyAccessExpression)
							.expression as ts.CallExpression
					).arguments[0],
				) !== "brainActions"
			)
				return;
			const tool = node.arguments[0]
				? (node.arguments[0] as ts.ObjectLiteralExpression).properties?.find(
						(p) => p.name && ts.isIdentifier(p.name) && p.name.text === "tool",
					)
				: undefined;
			if (!tool) unresolved.push(`${file}: no tool`);
			else if (ts.isShorthandPropertyAssignment(tool)) fromActCall = true;
			else if (ts.isPropertyAssignment(tool)) {
				const text = textOf(tool.initializer);
				const value = /^"[^"]*"$/.test(text)
					? text.slice(1, -1)
					: constants.get(text);
				if (value) tools.push(value);
				else unresolved.push(`${file}: tool ${text}`);
			}
		});
	return { tools, fromActCall, unresolved };
}

/** Every `const NAME = "string"` at the top of a module. */
export function stringConstants(parsed: Parsed[]): Map<string, string> {
	const found = new Map<string, string>();
	for (const { source } of parsed)
		source.forEachChild((node) => {
			if (!ts.isVariableStatement(node)) return;
			for (const d of node.declarationList.declarations)
				if (
					ts.isIdentifier(d.name) &&
					d.initializer &&
					ts.isStringLiteral(d.initializer)
				)
					found.set(d.name.text, d.initializer.text);
		});
	return found;
}

export interface Route {
	/** `router/review.ts: mergeJob.retry -> mergeQueue.retry` */
	key: string;
	call: ts.CallExpression;
}

/**
 * Every call a mutation of the API makes into the merge queue or the lead's
 * actions, by where the route is declared in its router.
 */
export function routes(parsed: Parsed[]): Route[] {
	const out: Route[] = [];
	for (const { file, source } of parsed)
		each(source, (node) => {
			if (!ts.isCallExpression(node)) return;
			const m =
				/(?:^|\.)(mergeQueue|brainRuntime\.actions|brainRuntime\.executor)\.(\w+)$/.exec(
					calleeOf(node),
				);
			if (!m) return;
			// Only inside a `.mutation(...)`: reads change nothing.
			let mutation: ts.Node | null = null;
			const path: string[] = [];
			for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
				if (
					mutation === null &&
					ts.isCallExpression(n) &&
					/\.mutation$/.test(calleeOf(n))
				)
					mutation = n;
				if (mutation && ts.isPropertyAssignment(n) && ts.isIdentifier(n.name))
					path.unshift(n.name.text);
			}
			if (!mutation) return;
			out.push({
				key: `${file.replace("api/src/", "")}: ${path.join(".")} -> ${m[1]}.${m[2]}`,
				call: node,
			});
		});
	return out;
}
