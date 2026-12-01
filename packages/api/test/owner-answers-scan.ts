import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/**
 * Reads the daemon's and the API's source for the places the owner's authority
 * is attached to a merge or a pick, so that a test can hold each to a record
 * (`owner-answers-recorded.test.ts`). Nothing here is listed by hand: a site is found
 * by what it writes.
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

/** `a.b.c(...)`'s `a.b.c`, or the name of a bare call. */
export const calleeOf = (call: ts.CallExpression) => textOf(call.expression);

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

const isCall = (node: ts.Node, name: RegExp): node is ts.CallExpression =>
	ts.isCallExpression(node) && name.test(calleeOf(node));

/** An object literal argument's property, by name. */
const property = (arg: ts.Expression | undefined, name: string) => {
	if (!arg || !ts.isObjectLiteralExpression(arg)) return undefined;
	return arg.properties.find(
		(p) => p.name && ts.isIdentifier(p.name) && p.name.text === name,
	);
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
			if (
				/\.insert$/.test(callee) &&
				textOf(node.arguments[0] ?? node) === "mergeJobs"
			)
				add("makes a job");
			// `x.update(mergeJobs).set({ state })`
			if (
				ts.isPropertyAccessExpression(node.expression) &&
				node.expression.name.text === "set" &&
				isCall(node.expression.expression, /\.update$/) &&
				textOf(
					(node.expression.expression as ts.CallExpression).arguments[0] ??
						node,
				) === "mergeJobs"
			) {
				const state = property(node.arguments[0], "state");
				const value = state
					? ts.isPropertyAssignment(state)
						? textOf(state.initializer)
						: "state"
					: null;
				// A literal other than "queued" is not a release.
				if (value !== null && (value === '"queued"' || !/^"/.test(value)))
					add("releases a job");
			}
			if (callee === "writeApproval") add("writes an approval");
			if (callee === "recordHostMergeApproval") add("writes a host approval");
			if (
				/(^|\.)(set|setGroup)$/.test(callee) &&
				(() => {
					const w = property(
						node.arguments[node.arguments.length - 1],
						"winnerRunId",
					);
					return (
						w !== undefined &&
						!(ts.isPropertyAssignment(w) && textOf(w.initializer) === "null")
					);
				})()
			)
				add("names a winner");
			if (callee === "pickByApproval") add("names a winner");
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
				textOf(
					(
						(node.expression as ts.PropertyAccessExpression)
							.expression as ts.CallExpression
					).arguments[0] ?? node,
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
