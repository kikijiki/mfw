import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The structural guard behind the lead's trust rules. Text that an agent, the
 * repository or a person wrote must reach a visible string only through the
 * shared sanitizer (`lead/quote-data.ts`: quoteData, quoteBlock, sanitizeData)
 * or `quote()`. This scans the lead's code, the inbox's card inputs and the
 * desk's UI for template literals that interpolate a value NAMED like text
 * (title, question, message, name, branch, path, provider, reason, detail,
 * text, label, key, ...) without one of those wrappers, and for the same
 * values joined with `+`.
 *
 * Two cheap dataflow steps run on top of the name check:
 *  - a template that interpolates ANY field of a value whose name marks it as
 *    outside data (ROOTS: item, args, call, facts, row, quote ...) is flagged,
 *    whatever the field is called (`${args.x}`);
 *  - a local assigned from a flagged expression (`const s = item.detail`) is an
 *    alias, and interpolating the alias is flagged too.
 *
 * Remaining blind spots, honestly: a value passed through a helper function and
 * interpolated under an innocent name; text built with `.join()`/`.concat()`/
 * `.replace()` and no template; values read from a map by a computed key; and
 * anything outside the three trees (the legacy pages, the API routers other
 * than lead.ts). The fuzz test (`hostile-fuzz.test.ts`) covers the first two
 * by running the builders on hostile input; the legacy pages are on the
 * deletion list.
 *
 * Every hit must be listed in REVIEWED with the reason it is safe. A new hit
 * fails the test until someone reads it; a listed line that no longer exists
 * fails too, so the list cannot rot.
 */

const ROOT = join(import.meta.dir, "..", "..", "..");
const DIRS = ["packages/daemon/src/lead", "apps/start/src/desk"];
const FILES = ["packages/daemon/src/inbox.ts"];

const walk = (d: string): string[] =>
	readdirSync(d).flatMap((n) => {
		const p = join(d, n);
		if (statSync(p).isDirectory()) return walk(p);
		return /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
	});

const NAMES =
	/\b(title|question|message|name|branch|path|paths|provider|reason|detail|text|label|key|rationale|destination|body|error|command|summary|note|source|target|harness|slug|id)\b/i;
/** `taskTitle` and `item.defId` are split into words first, so a camel-cased name is read as what it names. */
const named = (expr: string) =>
	NAMES.test(expr.replace(/([a-z])([A-Z])/g, "$1 $2"));
/** Names that mean "a value that came from outside": a card's input, a held call's arguments, a fact row. */
const ROOTS = /^(item|args|call|facts|row|note|quote|issue|input|raw)\b/;
/** An assignment that is a comparison, a count or a choice between fixed words does not carry text. */
const NOT_TEXT =
	/===|!==|\?\s|\.length|\bNumber\(|\bMath\.|\bnum\(|\bstrings\(|\bArray\./;
const SAFE =
	/^(quoteData|sanitizeData|quoteBlock|providerName|budgetName|deskName|plural|numberWord|amount|dollars|when|cap)\(/;

interface Hit {
	file: string;
	expr: string;
}

/** The hits in one file's text. */
export function scanText(file: string, text: string): Hit[] {
	const hits: Hit[] = [];
	// aliases: `const s = <a flagged expression>`
	const aliases = new Set<string>();
	for (const m of text.matchAll(
		/\b(?:const|let)\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*([^;\n]+)/g,
	)) {
		const rhs = (m[2] ?? "").trim();
		if (SAFE.test(rhs) || NOT_TEXT.test(rhs)) continue;
		if (named(rhs) || ROOTS.test(rhs)) aliases.add(m[1] ?? "");
	}
	const flagged = (expr: string): boolean => {
		if (SAFE.test(expr)) return false;
		if (named(expr)) return true;
		const root = /^[(!]*\s*([A-Za-z_]\w*)/.exec(expr)?.[1] ?? "";
		return ROOTS.test(root) || aliases.has(root);
	};
	for (const m of text.matchAll(/`(?:[^`\\]|\\.)*`/gs)) {
		for (const e of m[0].matchAll(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
			const expr = (e[1] ?? "").replace(/\s+/g, " ").trim();
			if (flagged(expr)) hits.push({ file, expr });
		}
	}
	for (const line of text.split("\n")) {
		if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
		for (const m of line.matchAll(
			/(?:["'`]\s*\+\s*([A-Za-z_][\w.?()[\]]*))|(?:([A-Za-z_][\w.?()[\]]*)\s*\+\s*["'`])/g,
		)) {
			const expr = m[1] ?? m[2] ?? "";
			if (flagged(expr)) hits.push({ file, expr: `+ ${expr}` });
		}
	}
	return hits;
}

export function scan(): Hit[] {
	const all = [
		...DIRS.flatMap((d) => walk(join(ROOT, d))),
		...FILES.map((f) => join(ROOT, f)),
	];
	return all.flatMap((f) =>
		scanText(relative(ROOT, f), readFileSync(f, "utf8")),
	);
}

/** [file, expression, why it is safe]. The file is matched as a prefix, the expression exactly or by pattern. */
const REVIEWED: [string, string | RegExp, string][] = [
	[
		"packages/daemon/src/lead/narration.ts",
		"sp.text",
		"joins spans that were sanitised and guarded when they were built",
	],
	[
		"packages/daemon/src/lead/glance.ts",
		"events.taskId",
		"a column reference inside a SQL template, never drawn",
	],
	[
		"packages/daemon/src/lead/narration.ts",
		/^(f\.sole\.taskId|first\.taskId)$/,
		"a task id inside a `task:<id>` ref, which Builder.span drops unless NODE_REF accepts it",
	],

	[
		"packages/daemon/src/lead/plan.ts",
		/^(scopeId \?\? "root"|goalId)$/,
		"host node ids used as keys and refs",
	],
	[
		"packages/daemon/src/lead/plan.ts",
		/^(cut|cls|dep)$/,
		"`cut` is the surrogate-safe cut of a label that clip() already sanitised; `cls` and `dep` are a fold class and a node id used in keys",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		/^args\.\w+ (===|!==) .* \? /,
		"a choice between two fixed phrases, made by a flag in the call",
	],
	["apps/start/src/desk/lead/presence.ts", "input.actItems", "a number"],
	[
		"apps/start/src/desk/lead/roomLine.ts",
		/^stuck\.length === 1/,
		"a choice between two fixed phrases",
	],
	[
		"apps/start/src/desk/shell/screen.ts",
		"base",
		"the app's mount path from the build, not text",
	],
	[
		"packages/daemon/src/lead/plan.ts",
		"id",
		"a host node id inside a ref that NODE_REF validates",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		"name",
		"the result of budgetName(): sanitised and set in quotation marks",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		/^target \?/,
		"a boolean choosing a fixed phrase",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		"source",
		"matched against /^[a-z][a-z0-9._-]{0,23}$/ or replaced by 'unknown'",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		"envReachStatement(source)",
		"same checked source; the sentence is the host's",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		"String(f.path)",
		"builds the text handed to quote(), which sanitises and guards it",
	],
	[
		"packages/daemon/src/lead/quote-data.ts",
		"text",
		"the sanitizer itself, working on already-sanitised text",
	],
	[
		"apps/start/src/desk/lead/LeadSide.tsx",
		"name",
		"deskName() of the owner's own project name, never agent text",
	],
	[
		"apps/start/src/desk/lead/NotesSheet.tsx",
		"name",
		"deskName() of the owner's own project name, never agent text",
	],
	[
		"apps/start/src/desk/lead/roomLine.ts",
		/^joinNames\(/,
		"desk names are the owner's project names",
	],
	[
		"apps/start/src/desk/shell/deskStrip.ts",
		"name",
		"the owner's project name",
	],
	[
		"apps/start/src/desk/shell/Chrome.tsx",
		"t.label",
		"the strip's own words for a desk's state (host templates)",
	],
	[
		"apps/start/src/desk/shell/Chrome.tsx",
		/^view\.needsTotal/,
		"a count choosing 'note' or 'notes'",
	],
	[
		"apps/start/src/desk/lead/DeskNote.tsx",
		/^q\.(label|text)$/,
		"a React key, not drawn",
	],
	[
		"apps/start/src/desk/lead/DeskNote.tsx",
		/^(o|primary)\.label$/,
		"an option label of the server's card: every one is a host literal (lead-cards.test.ts)",
	],
	[
		"apps/start/src/desk/lead/DeskNote.tsx",
		"title",
		"card.title, already built from sanitised pieces, spoken once to assistive tech",
	],
	[
		"apps/start/src/desk/shell/",
		/^(path|key|id|screen\.id|id\.slice\(.*\))$/,
		"route parameters, URLs and DOM ids: addresses, not sentences",
	],
	[
		"apps/start/src/desk/ui/",
		/^(id|t\.name)$/,
		"DOM ids and the catalog's own fixed names",
	],
	[
		"apps/start/src/desk/ui/catalogTokens.ts",
		"name",
		"the catalog's own fixed token names",
	],
	[
		"packages/daemon/src/inbox.ts",
		/.*/,
		"the legacy item.title / detail / fix strings, built from host data and from agent data (task titles, run labels). Nothing in the desk draws them: cards read them only through quote() (sanitised, guarded) and narration only through cleanTitle(); Home draws them as React text",
	],

	// ---- the conversation (apps/start/src/desk/lead: chatRows, Conversation): every drawn string goes through the sanitizer (sanitizeBlock, sanitizeData, quoteData) ----
	[
		"apps/start/src/desk/lead/chatRows.ts",
		/^(row|direction|receipt)\.id$/,
		"list keys of the thread's items, never drawn",
	],
	[
		"apps/start/src/desk/lead/Talk.tsx",
		"remaining",
		"a count of characters left under the limit: a number",
	],
	[
		"apps/start/src/desk/lead/Conversation.tsx",
		"c.id",
		"React keys of an answer's citations (the drawn label is citationLink's sanitised one)",
	],

	// ---- the plan screen (apps/start/src/desk/plan): every agent-written string goes through data.tsx (quoteData) ----
	[
		"apps/start/src/desk/plan/data.tsx",
		"dataTitle(raw, max)",
		"this IS the sanitizer call: `said` wraps dataTitle (quoteData) in quotation marks, and the data has none",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		"said(g.name, 60)",
		"`said` is the data.tsx wrapper over quoteData, inside quotation marks",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		"name",
		"nodeSentence: `name` is said(node.title) (sanitised, in quotation marks) or a fold's host-written count",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		/^(w|t)$/,
		"wrapTitle's words (cut from a title that nodeName already sanitised, by code point) and formatDuration's host-written 'working, 38m'",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		"n === 1 ? one : many",
		"picks between two host-written words of a plural",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		'plan.scope?.id ?? "root"',
		"a host node id inside a fold's key, never drawn as text",
	],
	[
		"apps/start/src/desk/plan/PhonePath.tsx",
		/^nodes\.length( === 1 \? "step" : "steps")?$/,
		"a count and a host-written plural word",
	],
	[
		"apps/start/src/desk/plan/PhonePath.tsx",
		"n.id",
		"a host node id, shown beside 'card' as the card's number and used as a React key",
	],
	[
		"apps/start/src/desk/plan/NodePeek.tsx",
		"node.id",
		"a host node id inside a `task:<id>` board ref (a link address, not text)",
	],
	[
		"apps/start/src/desk/plan/PlanFind.tsx",
		"id",
		"the combobox's own React useId(): DOM ids for aria-controls and focus, never data",
	],
	[
		"apps/start/src/desk/plan/PlanScreen.tsx",
		/^(CSS\.escape\(id\)|n\.id)$/,
		"a host node id used as a DOM selector (escaped) or a React key, never drawn as text",
	],
	[
		"apps/start/src/desk/plan/RouteSvg.tsx",
		/^(id|clip|useId\(\)\.replace\(\/\[\^a-z0-9\]\/gi, ""\))$/,
		"the SVG clip path's generated DOM id (React useId, letters and digits only) and its url() reference",
	],
	[
		"apps/start/src/desk/plan/RouteSvg.tsx",
		/^(a|p)\.(x|y)( [+-] \d+)?$/,
		"layout coordinates (numbers) inside SVG path data and transforms",
	],
	[
		"apps/start/src/desk/plan/testing.ts",
		"id",
		"test builders: a node id inside a fixture's fold id and run id; never rendered by the app",
	],
];

describe("no unreviewed text interpolation in the lead's code", () => {
	const hits = scan();
	const reviewed = (h: Hit) =>
		REVIEWED.find(
			([file, expr]) =>
				h.file.startsWith(file) &&
				(typeof expr === "string" ? h.expr === expr : expr.test(h.expr)),
		);

	test("every interpolation of a text-like value is reviewed", () => {
		const open = hits
			.filter((h) => !reviewed(h))
			.map((h) => `${h.file}: ${h.expr}`);
		expect(open).toEqual([]);
	});

	test("every reviewed entry still matches something (the list does not rot)", () => {
		const stale = REVIEWED.filter(
			([file, expr]) =>
				!hits.some(
					(h) =>
						h.file.startsWith(file) &&
						(typeof expr === "string" ? h.expr === expr : expr.test(h.expr)),
				),
		).map(([file, expr]) => `${file}: ${String(expr)}`);
		expect(stale).toEqual([]);
	});

	test("the scan reads the three trees", () => {
		expect(hits.length).toBeGreaterThan(40);
		expect(new Set(hits.map((h) => h.file.split("/")[0]))).toEqual(
			new Set(["packages", "apps"]),
		);
	});

	test("it catches what it exists to catch", () => {
		// A fixture of the very bug of round two: a title interpolated inside quotes with no sanitizer.
		const D = "$";
		const bad = `const t = \`has a question about \u201C${D}{taskTitle}\u201D\`;`;
		const found = [...bad.matchAll(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g)].filter(
			(e) => named(e[1] ?? "") && !SAFE.test((e[1] ?? "").trim()),
		);
		expect(found.length).toBe(1);
		const ok = `const t = \`has a question about \u201C${D}{quoteData(taskTitle, 60)}\u201D\`;`;
		expect(
			[...ok.matchAll(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g)].filter(
				(e) => named(e[1] ?? "") && !SAFE.test((e[1] ?? "").trim()),
			).length,
		).toBe(0);
	});
});

describe("the scan sees an alias, an unknown field, a join and a bare variable", () => {
	const D = "$";
	const hit = (src: string) => scanText("fixture.ts", src).length;
	test("what it must catch", () => {
		expect(
			hit(`const s = item.detail;\nconst t = \`x ${D}{s}\`;`),
		).toBeGreaterThan(0);
		expect(hit(`const t = \`x ${D}{args.x}\`;`)).toBeGreaterThan(0);
		expect(hit(`const t = \`x ${D}{String(args.title)}\`;`)).toBeGreaterThan(0);
		expect(hit(`const t = \`x ${D}{item.title}\`;`)).toBeGreaterThan(0);
		expect(hit(`const t = "Task: " + item.title;`)).toBeGreaterThan(0);
		expect(hit(`const t = \`x ${D}{facts.whatever}\`;`)).toBeGreaterThan(0);
	});
	test("what it must let through", () => {
		expect(hit(`const t = \`x ${D}{quoteData(args.x, 40)}\`;`)).toBe(0);
		expect(hit(`const n = items.length;\nconst t = \`x ${D}{n}\`;`)).toBe(0);
		expect(hit(`const t = \`x ${D}{count} things\`;`)).toBe(0);
	});
});

describe("every mutation on the desk says its own failure", () => {
	const files = walk(join(ROOT, "apps/start/src/desk")).map(
		(f) => [relative(ROOT, f), readFileSync(f, "utf8")] as const,
	);
	test("each mutationOptions call opts out of the app's red toast", () => {
		const open: string[] = [];
		for (const [file, text] of files) {
			for (const m of text.matchAll(/\.mutationOptions\(/g)) {
				const after = text.slice(m.index, (m.index ?? 0) + 260);
				if (!/toast:\s*false|NO_TOAST|\.\.\.said/.test(after)) open.push(file);
			}
		}
		expect(open).toEqual([]);
	});
	test("nothing on the desk prints a server message through humanizeError", () => {
		const users = files
			.filter(([, text]) => /\bhumanizeError\b/.test(text))
			.map(([file]) => file);
		expect(users).toEqual([]);
	});
});

describe("the scan covers the conversation", () => {
	test("the thread's files are inside the scanned trees, so moving one cannot take it out of the guard", () => {
		const files = [
			"apps/start/src/desk/lead/Conversation.tsx",
			"apps/start/src/desk/lead/Talk.tsx",
			"apps/start/src/desk/lead/chatRows.ts",
			"apps/start/src/desk/lead/citationLink.ts",
			"apps/start/src/desk/lead/answerBadges.ts",
			"apps/start/src/desk/lead/quickReplies.ts",
			"apps/start/src/desk/lead/deskError.ts",
			"apps/start/src/desk/lead/receiptStore.ts",
			"apps/start/src/desk/lead/talkRules.ts",
			"apps/start/src/desk/lead/useChat.ts",
			"apps/start/src/desk/lead/directions.ts",
			"apps/start/src/desk/lead/testing.ts",
			"apps/start/src/desk/ui/follow.ts",
			"apps/start/src/desk/ui/VirtualList.tsx",
		];
		const scanned = DIRS.flatMap((d) => walk(join(ROOT, d))).map((f) =>
			relative(ROOT, f),
		);
		for (const f of files) expect(scanned).toContain(f);
	});
});
