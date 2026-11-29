import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { appRouter } from "@mfw/api";
import { actorOf, isOwner, requireOwner } from "@mfw/daemon/auth/actor";
import ts from "typescript";

/**
 * WHO is acting comes from the authenticated principal, through `actorOf`, and
 * from nowhere else. Three structural checks, so that a later change cannot
 * bring back a typed-in identity:
 *
 * 1. No router, HTTP route or MCP source names the owner or a person in a
 *    string, outside the comparisons and entries reviewed below.
 * 2. No procedure's input has a field that says who is calling.
 * 3. In the daemon, no object says `by:` / `actor:` the owner as a literal
 *    outside the reviewed records, and nothing builds a principal.
 *
 * And the runtime half: only an object `actorOf` made is the owner.
 */

const ROOT = join(import.meta.dir, "../../../..");

/** Words that name a person as the one acting. */
const IDENTITY =
	/^(human|owner|operator|local-operator|user|person|admin)(:.*)?$/;

/** Property names that say who acts. */
const WHO =
	/^(by|actor|actorId|principal|who|author|authorId|decidedBy|approvedBy|armedBy|requestedBy|resolvedBy|asOwner|isOwner|ownerApproved|operator|caller)$/;

function sources(dir: string): string[] {
	return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
		const path = `${dir}/${e.name}`;
		if (e.isDirectory()) return e.name === "test" ? [] : sources(path);
		return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)
			? [path]
			: [];
	});
}

const parse = (name: string, text: string) =>
	ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);

interface Hit {
	file: string;
	/** The line, trimmed: what a reviewed entry is matched against. */
	line: string;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
	visit(node);
	node.forEachChild((child) => walk(child, visit));
}

function lineOf(source: ts.SourceFile, node: ts.Node): string {
	const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
	return (source.text.split("\n")[line] ?? "").trim();
}

/** `x.kind === "owner"` and `case "owner":` on a principal read an identity. */
function readsAPrincipal(node: ts.Node): boolean {
	const parent = node.parent;
	if (ts.isCaseClause(parent))
		return /principal\.kind\b/.test(parent.parent.parent.expression.getText());
	if (
		ts.isBinaryExpression(parent) &&
		[
			ts.SyntaxKind.EqualsEqualsEqualsToken,
			ts.SyntaxKind.ExclamationEqualsEqualsToken,
		].includes(parent.operatorToken.kind)
	)
		return /principal(\?)?\.kind$/.test(parent.left.getText());
	return false;
}

function identityStrings(file: string, text: string): Hit[] {
	const source = parse(file, text);
	const hits: Hit[] = [];
	walk(source, (n) => {
		const value =
			ts.isStringLiteralLike(n) || ts.isTemplateHead(n) ? n.text : null;
		if (value === null || !IDENTITY.test(value)) return;
		if (readsAPrincipal(n)) return;
		hits.push({ file, line: lineOf(source, n) });
	});
	return hits;
}

/** `[file, the whole line, why it grants nobody anything]`. */
type Reviewed = [string, string, string];

const API_REVIEWED: Reviewed[] = [
	[
		"packages/api/src/router/settings.ts",
		'changeReview: z.enum(["off", "assisted", "human"]),',
		"a setting's value (who reviews changes), not who is calling",
	],
	[
		"packages/api/src/router/system.ts",
		'changeReview: z.enum(["off", "assisted", "human"]),',
		"the same setting's value",
	],
	[
		"packages/api/src/live-stream.ts",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the source line as written
		"return `owner:${principal.sessionId}`;",
		"a stream's key, built inside the principal's own case",
	],
	[
		"packages/api/src/router/runs.ts",
		'originRef: "human:ui",',
		"where a run came from, in procedures that first call requireOwner (checked below)",
	],
];

/** A field that says whose authority it is, written as a literal. */
const GATE_REVIEWED: Reviewed[] = [
	[
		"packages/api/src/router/tasks.ts",
		'ownerApproved: "review",',
		"which owner gate was answered, after requireOwner in the same procedure (checked below)",
	],
];

/** Records the daemon writes only after `requireOwner`, and read-side labels. */
const DAEMON_REVIEWED: Reviewed[] = [
	[
		"packages/daemon/src/brain-runtime/executor.ts",
		'by: "human",',
		"the label of the owner's hold in the hold store; its callers (holdAsHuman, an override, a resume) call requireOwner",
	],
	[
		"packages/daemon/src/brain-runtime/actions.ts",
		'const resolution = { by: "owner", approved, reason, at: nowMs };',
		"written by answerHeld, which resolveHeld reaches only after requireOwner",
	],
	[
		"packages/daemon/src/task-service.ts",
		'payload: { from: c.from, to: c.to, actor: "human" },',
		"a card moved in the board's files on this machine: the scan, no request and no principal (as before BUD4)",
	],
	[
		"packages/daemon/src/run-checks.ts",
		'? { by: "owner", at: null }',
		"a view of who changed the project's checks: shown as the owner only where the accepted baseline, which moves by the owner's actions alone, matches the file",
	],
	[
		"packages/daemon/src/story.ts",
		'? { answer: item.answer, answeredBy: "human" as const }',
		"a view of a stored answer, which only requireOwner or the lead could write",
	],
];

const unreviewed = (hits: Hit[], reviewed: Reviewed[]) =>
	hits.filter((h) => !reviewed.some(([f, l]) => f === h.file && l === h.line));

const stale = (hits: Hit[], reviewed: Reviewed[]) =>
	reviewed.filter(([f, l]) => !hits.some((h) => h.file === f && h.line === l));

const SURFACE = [
	...sources("packages/api/src"),
	...sources("packages/mcp/src"),
	...sources("apps/start/src/server"),
	...sources("apps/start/src/routes/api"),
	...sources("packages/cli/src"),
];

const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

describe("no route names who is acting", () => {
	test("the scan sees the routers, the HTTP routes, MCP and the CLI", () => {
		for (const file of [
			"packages/api/src/router/runs.ts",
			"apps/start/src/server/trpc-handler.ts",
			"apps/start/src/routes/api/trpc.$.ts",
			"packages/mcp/src/tools.ts",
			"packages/cli/src/main.ts",
		])
			expect(SURFACE).toContain(file);
	});

	test("no person is named in a string, outside the reviewed lines", () => {
		const hits = SURFACE.flatMap((f) => identityStrings(f, read(f)));
		expect(unreviewed(hits, API_REVIEWED)).toEqual([]);
		expect(stale(hits, API_REVIEWED)).toEqual([]);
	});

	test("the scan catches the ways it was done before", () => {
		for (const bad of [
			'engine.startTask(id, { actor: "human" });',
			'engine.startAction(p, { by: "owner" });',
			'tasks.move(id, to, "human", reason);',
			'triggers.arm(id, { by: "operator" });',
			'coordinator.apply(x, { actor: "local-operator" });',
			'log.info({ actor: ctx.x ?? "human" });',
		])
			expect(identityStrings("x.ts", bad)).toHaveLength(1);
		expect(
			identityStrings("x.ts", 'if (ctx.principal.kind === "owner") a();'),
		).toEqual([]);
		// Comparing anything else with a person's name is not reading a principal.
		expect(
			identityStrings("x.ts", 'if (input.kind === "owner") a();'),
		).toHaveLength(1);
	});

	test("what says who acts is never written as a literal in a route", () => {
		const literal: Hit[] = [];
		for (const file of SURFACE) {
			const source = parse(file, read(file));
			walk(source, (n) => {
				if (!ts.isPropertyAssignment(n)) return;
				if (!WHO.test(n.name.getText())) return;
				if (
					ts.isStringLiteralLike(n.initializer) ||
					n.initializer.kind === ts.SyntaxKind.TrueKeyword
				)
					literal.push({ file, line: lineOf(source, n) });
			});
		}
		expect(unreviewed(literal, GATE_REVIEWED)).toEqual([]);
		expect(stale(literal, GATE_REVIEWED)).toEqual([]);
	});

	test("every owner-named literal that stays is in a procedure that requires the owner", () => {
		for (const [file, line] of [
			...API_REVIEWED.filter(([, l]) => l.includes("human:ui")),
			...GATE_REVIEWED,
		]) {
			const source = parse(file, read(file));
			let checked = 0;
			walk(source, (n) => {
				if (!ts.isStringLiteralLike(n) || lineOf(source, n) !== line) return;
				// The procedure: the nearest enclosing `name: <builder chain>`.
				let at: ts.Node = n;
				while (
					at.parent &&
					!(
						ts.isPropertyAssignment(at) &&
						/\.(mutation|query)\(/.test(at.initializer.getText())
					)
				)
					at = at.parent;
				expect(at.getText()).toContain("requireOwner(actorOf(ctx.principal))");
				checked++;
			});
			expect(checked).toBeGreaterThan(0);
		}
	});
});

/** Every field name anywhere in a zod schema. */
function fieldsOf(schema: unknown, seen = new Set<unknown>()): string[] {
	if (!schema || typeof schema !== "object" || seen.has(schema)) return [];
	seen.add(schema);
	const def = (schema as { _zod?: { def?: Record<string, unknown> } })._zod
		?.def;
	if (!def) return [];
	const out: string[] = [];
	if (def.type === "object") {
		const shape = def.shape as Record<string, unknown>;
		for (const [name, child] of Object.entries(shape))
			out.push(name, ...fieldsOf(child, seen));
	}
	for (const key of [
		"innerType",
		"element",
		"in",
		"out",
		"left",
		"right",
		"valueType",
		"schema",
	])
		out.push(...fieldsOf(def[key], seen));
	for (const option of (def.options as unknown[] | undefined) ?? [])
		out.push(...fieldsOf(option, seen));
	if (typeof def.getter === "function")
		out.push(...fieldsOf((def.getter as () => unknown)(), seen));
	return out;
}

describe("no input says who is calling", () => {
	const procedures = (
		appRouter as unknown as {
			_def: { procedures: Record<string, { _def: { inputs: unknown[] } }> };
		}
	)._def.procedures;

	test("no procedure takes a field that names the caller", () => {
		const bad = Object.entries(procedures).flatMap(([path, p]) =>
			p._def.inputs
				.flatMap((input) => fieldsOf(input))
				.filter((name) => WHO.test(name))
				.map((name) => `${path}: ${name}`),
		);
		expect(bad).toEqual([]);
	});

	test("the walk reaches nested and optional fields", () => {
		const fields = fieldsOf(procedures["tasks.update"]?._def.inputs.at(-1));
		expect(fields).toContain("patch");
		expect(fields).toContain("title");
		expect(Object.keys(procedures).length).toBeGreaterThan(200);
	});
});

describe("the daemon takes the owner only from an actor", () => {
	const daemon = sources("packages/daemon/src");

	test("no `by` or `actor` is a literal owner outside the reviewed records", () => {
		const hits: Hit[] = [];
		for (const file of daemon) {
			const source = parse(file, read(file));
			walk(source, (n) => {
				if (!ts.isPropertyAssignment(n) || !WHO.test(n.name.getText())) return;
				let value: ts.Expression = n.initializer;
				while (ts.isAsExpression(value)) value = value.expression;
				if (ts.isStringLiteralLike(value) && /^(human|owner)$/.test(value.text))
					hits.push({ file, line: lineOf(source, n) });
			});
		}
		expect(unreviewed(hits, DAEMON_REVIEWED)).toEqual([]);
	});

	test("only the auth service and the in-process caller build a principal", () => {
		const builders: string[] = [];
		for (const file of [...daemon, ...SURFACE]) {
			const source = parse(file, read(file));
			walk(source, (n) => {
				if (
					ts.isPropertyAssignment(n) &&
					n.name.getText() === "kind" &&
					ts.isStringLiteralLike(n.initializer) &&
					/^(internal|owner)$/.test(n.initializer.text) &&
					ts.isObjectLiteralExpression(n.parent) &&
					n.parent.properties.some((p) => p.name?.getText() === "id")
				)
					builders.push(relative(ROOT, join(ROOT, file)));
			});
		}
		expect([...new Set(builders)].sort()).toEqual([
			"packages/api/src/root.ts",
			"packages/daemon/src/auth/service.ts",
		]);
	});

	test("nothing in the daemon mints an actor, and nothing ships an in-process caller", () => {
		const minting = daemon.filter(
			(f) =>
				f !== "packages/daemon/src/auth/actor.ts" &&
				/\bactorOf\s*\(/.test(read(f)),
		);
		expect(minting).toEqual([]);
		const inProcess = [...daemon, ...SURFACE].filter(
			(f) =>
				!["packages/api/src/root.ts", "packages/api/src/index.ts"].includes(
					f,
				) && /\bcreateCaller\s*\(|import[^;]*\bcreateCaller\b/.test(read(f)),
		);
		expect(inProcess).toEqual([]);
	});
});

describe("only what actorOf made is the owner", () => {
	test("a look-alike, a copy, a token and the lead are not", () => {
		const owner = actorOf({ kind: "owner", id: "o", sessionId: "s" });
		expect(isOwner(owner)).toBe(true);
		for (const other of [
			{ kind: "owner" },
			{ ...owner },
			JSON.parse(JSON.stringify(owner)),
			"owner",
			undefined,
			actorOf({
				kind: "token",
				id: "token:t",
				tokenId: "t",
				name: "ci",
				scopes: ["runs:act", "board:write"],
				project: null,
				projectRef: null,
			}),
			actorOf({
				kind: "brain",
				id: "b",
				runId: "r",
				project: "p",
				sessionId: "s",
			}),
		]) {
			expect(isOwner(other)).toBe(false);
			expect(() => requireOwner(other as never)).toThrow("only the owner");
		}
	});

	test("an actor cannot be turned into another", () => {
		const token = actorOf({
			kind: "token",
			id: "token:t",
			tokenId: "t",
			name: "ci",
			scopes: [],
			project: null,
			projectRef: null,
		});
		expect(() => {
			(token as { kind: string }).kind = "owner";
		}).toThrow();
		expect(isOwner(token)).toBe(false);
	});
});
