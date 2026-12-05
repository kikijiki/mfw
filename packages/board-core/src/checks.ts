import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { sameFolder } from "./checkout.ts";
import type { BoardConfig, BuiltinSeverity } from "./config.ts";
import { boardFiles, ConfinedDir, isRefusedPath } from "./confined.ts";
import { CoverageTableError, evaluateCoverage } from "./coverage.ts";
import {
	findOwnershipConflictsExempt,
	inertExemptionPairs,
	type OwnershipExemptions,
	ownsPath as ownsPathLike,
	parseOwnershipExemptions,
	validateOwnsPattern,
} from "./ownership.ts";
import { mayBeThere } from "./presence.ts";
import { evaluateRefs, grammarOf, type RefTarget } from "./refs.ts";
import { errorText, quoted } from "./refusal-text.ts";
import { whereThereAs } from "./repository-path.ts";
import { evaluateRules } from "./rules.ts";
import {
	type ScannedFile,
	type SkippedFile,
	scanFiles,
	scanRoot,
} from "./scan.ts";
import type { BoardDocument, BoardStore, ValidationIssue } from "./store.ts";
import {
	blockedAfterCompletion,
	effectiveDependencies,
	isLive,
	isTerminal,
	workflowIssues,
} from "./workflow.ts";

/**
 * Checks: every way the board can be wrong, as one issue shape. A check is a
 * named rule; running it yields zero or more `CheckIssue`s. The structural
 * built-ins here derive from the schema in `board.yaml` and need no config of
 * their own; configured rules (field assertions, external refs, coverage)
 * produce the same issues.
 */

export type CheckSeverity = "error" | "advisory";

export interface CheckIssue {
	/** The rule that produced it (a built-in id or a configured check id). */
	rule: string;
	severity: CheckSeverity;
	/** Subject: a document... */
	type?: string;
	id?: string | null;
	path?: string;
	/** ...or a line of an external file. */
	file?: string;
	line?: number;
	message: string;
	/** Other documents the issue involves (a dependency, the other side of a pair). */
	related?: string[];
}

export interface CheckRuleInfo {
	id: string;
	/** `builtin` rules derive from the schema; `field` rules come from a type's `rules:`. */
	kind: "builtin" | "field" | "refs" | "coverage";
	/** The type a `field` rule belongs to. */
	type?: string;
	severity: CheckSeverity | "configurable";
	/** What the rule reads: only the board directory, or something outside it. */
	reads: "board" | "external";
	description: string;
}

/** The built-in rules, in the order `check --list` shows them. */
export const BUILTIN_RULES: readonly CheckRuleInfo[] = [
	rule("document", "a document does not parse or breaks its field schema"),
	rule(
		"id",
		"duplicate id, id outside its grammar, or an inherited id with no source",
	),
	rule("reference", "a ref field points at a document that does not exist"),
	rule(
		"hierarchy",
		"parent/children disagree, a rule or depth limit is broken",
	),
	rule("cycle", "a dependency or acyclic-field cycle"),
	rule("owns-glob", "an ownership glob is not usable"),
	rule("exemptions", "the ownership exemptions file is missing or invalid"),
	{
		id: "unreachable",
		kind: "builtin",
		severity: "configurable",
		reads: "board",
		description:
			"a live document can never become ready (dangling or parked dependency, cycle)",
	},
	{
		id: "conflicts",
		kind: "builtin",
		severity: "configurable",
		reads: "board",
		description:
			"live documents whose file scopes overlap with nothing ordering them",
	},
	{
		id: "inert-exemption",
		kind: "builtin",
		severity: "advisory",
		reads: "board",
		description:
			"an exemption pair protects nothing because a document finished",
	},
];

/** Built-in rules plus every configured rule of `config`. */
export function ruleCatalog(config: BoardConfig): CheckRuleInfo[] {
	const out: CheckRuleInfo[] = [...BUILTIN_RULES];
	for (const [typeName, t] of Object.entries(config.types)) {
		for (const r of t.rules ?? []) {
			out.push({
				id: r.id,
				kind: "field",
				type: typeName,
				severity: r.severity,
				reads: "board",
				description:
					r.message ??
					`${typeName}.${r.field}: ${r.forbid ? `forbids ${JSON.stringify(r.forbid)}` : r.mustMatch !== undefined ? `must match /${r.mustMatch}/` : `must not match /${r.mustNotMatch}/`}${r.when ? ` when ${JSON.stringify(r.when)}` : ""}`,
			});
		}
	}
	for (const c of config.coverage ?? []) {
		out.push({
			id: c.id,
			kind: "coverage",
			severity: c.severity,
			reads: c.root ? "external" : "board",
			description: `every open row of ${c.source} is closed by exactly ${c.closedBy.exactly} ${c.closedBy.type} via ${c.closedBy.field}${c.waivers ? ` (or waived in ${c.waivers.file})` : ""}`,
		});
	}
	for (const r of config.refs ?? []) {
		out.push({
			id: r.id,
			kind: "refs",
			severity: r.severity,
			reads: "external",
			description:
				r.message ??
				`/${r.pattern}/ in ${r.root}:${r.paths.join(",")} must name a ${r.to}${r.status ? ` that is ${r.status.join("|")}` : ""}`,
		});
	}
	return out;
}

function rule(id: string, description: string): CheckRuleInfo {
	return {
		id,
		kind: "builtin",
		severity: "error",
		reads: "board",
		description,
	};
}

const VALIDATION_RULE: Record<ValidationIssue["kind"], string> = {
	document: "document",
	id: "id",
	reference: "reference",
	hierarchy: "hierarchy",
	cycle: "cycle",
};

function fromValidation(v: ValidationIssue): CheckIssue {
	return {
		rule: VALIDATION_RULE[v.kind],
		severity: "error",
		type: v.type,
		id: v.id,
		path: v.path,
		message: v.message,
	};
}

function statusOf(config: BoardConfig, doc: BoardDocument): string {
	const field = config.types[doc.type]?.workflow?.statusField ?? "status";
	const v = doc.fields[field];
	return typeof v === "string" ? v : "";
}

/** Every document of every type. */
export async function listAllDocuments(
	store: BoardStore,
	config: BoardConfig,
): Promise<BoardDocument[]> {
	const out: BoardDocument[] = [];
	for (const t of Object.keys(config.types)) {
		out.push(...(await store.listDocuments(t)));
	}
	return out;
}

/** True when some type declares status classes (so liveness rules mean something). */
export function hasStatusClasses(config: BoardConfig): boolean {
	return Object.values(config.types).some((t) => {
		const c = t.workflow?.classes;
		return (
			c !== undefined &&
			c.terminal.length + c.live.length + c.parked.length + c.queued.length > 0
		);
	});
}

/**
 * The exemptions file a type's `ownership.exemptions` points at (relative to the
 * board root), parsed against that type's ids; undefined when none is declared.
 * Throws on a missing or invalid file.
 */
export async function loadOwnershipExemptions(
	root: string,
	config: BoardConfig,
	typeName: string,
	docs: readonly BoardDocument[],
): Promise<OwnershipExemptions | undefined> {
	const file = config.types[typeName]?.ownership?.exemptions;
	if (!file) return undefined;
	const path = join(root, file);
	try {
		const raw = parseYaml(await boardFiles(root).readText(path));
		const ids = new Set(
			docs.filter((d) => d.type === typeName).map((d) => d.id),
		);
		return parseOwnershipExemptions(raw, ids);
	} catch (e) {
		if (isRefusedPath(e)) throw new Error(errorText(e));
		throw new Error(`${path}: ${e instanceof Error ? e.message : String(e)}`);
	}
}

export interface ConflictReport {
	found: { a: string; b: string; patterns: [string, string][] }[];
	inert: { cards: [string, string]; ruling?: string }[];
	liveCount: number;
}

/** Unordered file-scope overlaps among live documents of `types`, after exemptions. */
export async function ownershipConflicts(
	root: string,
	config: BoardConfig,
	docs: readonly BoardDocument[],
	types: readonly string[],
): Promise<ConflictReport> {
	const deps = effectiveDependencies(config, docs);
	const report: ConflictReport = { found: [], inert: [], liveCount: 0 };
	for (const t of types) {
		const field = config.types[t]?.ownership?.field as string;
		const ex = await loadOwnershipExemptions(root, config, t, docs);
		const mine = docs.filter((d) => d.type === t);
		const live = mine.filter((d) => isLive(config, t, statusOf(config, d)));
		report.liveCount += live.length;
		const nodes = live.map((d) => ({
			id: d.id,
			owns: (d.fields[field] as string[] | undefined) ?? [],
			dependsOn: deps.get(d.id) ?? [],
		}));
		report.found.push(...findOwnershipConflictsExempt(nodes, ex));
		if (ex) {
			const open = new Set(
				mine
					.filter((d) => !isTerminal(config, t, statusOf(config, d)))
					.map((d) => d.id),
			);
			report.inert.push(...inertExemptionPairs(ex, open));
		}
	}
	return report;
}

function severityOf(
	config: BoardConfig,
	rule: "unreachable" | "conflicts",
): BuiltinSeverity {
	return config.builtins?.[rule] ?? "error";
}

/** Violations of every configured field rule, over `docs`. */
export function fieldRuleIssues(
	config: BoardConfig,
	docs: readonly BoardDocument[],
): CheckIssue[] {
	const out: CheckIssue[] = [];
	for (const d of docs) {
		const type = config.types[d.type];
		if (!type?.rules?.length) continue;
		for (const v of evaluateRules(type, d.fields)) {
			out.push({
				rule: v.rule,
				severity: v.severity,
				type: d.type,
				id: d.id,
				path: d.path,
				message: v.message,
			});
		}
	}
	return out;
}

export interface CollectOptions {
	/** Run only these rules; undefined runs every rule. */
	rules?: ReadonlySet<string>;
	/** Skip rules that read outside the board directory. */
	boardOnly?: boolean;
	/** Keep only issues keyed by a document: skips `refs` rules, whose issues
	 * name a file and line, never a document (what `check --under` reports). */
	documentsOnly?: boolean;
	/** The board's documents, when the caller already listed them (read-only
	 * checks share one listing); default: list them here. */
	docs?: readonly BoardDocument[];
	/** `name -> path` overrides for `roots` (relative paths resolve against `cwd`). */
	rootOverrides?: Readonly<Record<string, string>>;
	/** Receives, per `refs` rule run, how much it scanned and matched. */
	stats?: CheckStat[];
	/** Where relative overrides resolve (default: the process cwd). */
	cwd?: string;
	/** Environment for `MFW_BOARD_ROOT_<NAME>` overrides (default: `process.env`). */
	env?: Readonly<Record<string, string | undefined>>;
	/** The person's own record for this board; none: nothing is recorded. */
	owner?: RootSettings;
	/** Told when a root is read from somewhere the board does not itself mean. */
	onRoot?: (name: string, dir: string, from: string) => void;
}

/**
 * What the person running the checks has said, in their own settings outside
 * any repository, about where one board's roots are on this computer.
 */
export interface RootSettings {
	/** What is recorded for this board's root `name`, with board.yaml's value then. */
	recorded(name: string): { path: string; declared: string } | undefined;
	/** Another board that `dir`, or this checkout of it, is recorded for. */
	recordedForAnother(dir: string): string | undefined;
	/** `MFW_BOARD`, in the same environment, names this board. */
	envNamesBoard: boolean;
	/** The command that records `folder` for this board's root `name`. */
	recordCommand(name: string, folder: string): string;
}

export type CheckStat =
	| {
			kind: "refs";
			rule: string;
			files: number;
			matches: number;
			skipped: number;
	  }
	| {
			kind: "coverage";
			rule: string;
			rows: number;
			open: number;
			waived: number;
			covered: number;
	  };

/** A check could not run (a missing root, an unreadable file): not a violation. */
export class CheckEnvironmentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CheckEnvironmentError";
	}
}

const realOr = (path: string): string => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

const insideOf = (base: string, path: string): boolean => {
	const rel = relative(base, path);
	return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
};

/**
 * The folder a `roots` entry written in board.yaml may not leave: the git work
 * tree the board is in, else the board folder itself. A home folder or `/` that
 * happens to be a repository is not a project.
 */
function boardProject(boardRoot: string): string {
	const board = realOr(resolve(boardRoot));
	const tooWide = new Set(["/", realOr(homedir())]);
	for (let at = board; ; at = dirname(at)) {
		// A `.git` that cannot be looked at must not widen this to what is above.
		if (mayBeThere(join(at, ".git"))) return tooWide.has(at) ? board : at;
		if (dirname(at) === at) return board;
	}
}

interface LocatedRoot {
	/** The folder as it is shown. */
	dir: string;
	/** Where it was when it was judged, unless the person running this chose it. */
	judged?: string;
}

/**
 * Why a root is not read: mfw's own sentence, then every value on a line of its
 * own in a quote frame, then what to do. Only mfw's words and a command made of
 * plain paths stand outside the frames.
 */
function rootRefusal(
	sentence: string,
	values: readonly (readonly [string, string])[],
	steps: readonly string[],
): CheckEnvironmentError {
	return new CheckEnvironmentError(
		[
			sentence,
			...values.map(([label, value]) => `  ${label}: ${quoted(value)}`),
			...steps,
		].join("\n"),
	);
}

const recordCommand = (opts: CollectOptions, name: string, folder: string) =>
	opts.owner?.recordCommand(name, folder) ??
	`mfw-board roots set ${name} <folder>`;

/**
 * A root that is not there. A command is offered only where it replaces no
 * record, or where the record itself names the folder that is gone, and it
 * names no folder: there is none to name.
 */
function noDirectory(
	opts: CollectOptions,
	name: string,
	dir: string,
): CheckEnvironmentError {
	const kept = opts.owner?.recorded(name);
	const gone = kept !== undefined && sameFolder(kept.path, dir);
	const command = `  ${recordCommand(opts, name, "<folder>")}`;
	return rootRefusal(
		`refs root '${name}' is not a directory.`,
		[
			["the root", dir],
			...(kept && !gone ? [["you recorded", kept.path] as const] : []),
		],
		gone
			? [
					"You recorded that folder. Record where it is now, which replaces what you recorded:",
					command,
				]
			: kept
				? [
						`Use --root ${name}=<path> for one run with a folder that is there. Your record for this board stays as it is.`,
					]
				: [
						`Set it under 'roots' in board.yaml, use --root ${name}=<path> for one run, or record your folder:`,
						command,
					],
	);
}

/**
 * Where root `name` is on this machine. board.yaml is repository content: what
 * it names is read only inside the board's own repository, or where the person
 * has recorded for this board and this root. `--root` and
 * `MFW_BOARD_ROOT_<NAME>` are said for one run; neither can hand a board the
 * folder that was meant for another.
 */
function locateRoot(
	config: BoardConfig,
	boardRoot: string,
	name: string,
	opts: CollectOptions,
): LocatedRoot {
	const cwd = opts.cwd ?? process.cwd();
	const env = opts.env ?? process.env;
	const declared = config.roots?.[name];
	if (declared === undefined) {
		throw new CheckEnvironmentError(`root '${name}' is not declared`);
	}
	const dir = resolve(boardRoot, declared);
	const project = boardProject(boardRoot);
	let judged: string | undefined;
	let unusable: unknown;
	try {
		judged = whereThereAs(dir, "check-root-path") ?? undefined;
	} catch (e) {
		// A run's own folder, or your record, still stands in for it.
		unusable = e;
	}
	const leads =
		judged ?? join(realOr(resolve(boardRoot)), relative(boardRoot, dir));
	const stays = insideOf(project, leads);
	const kept = opts.owner?.recorded(name);
	// A record answers what board.yaml said when it was made, and nothing else.
	const record = kept?.declared === declared ? kept : undefined;

	const flag = opts.rootOverrides?.[name];
	const variable = `MFW_BOARD_ROOT_${name.toUpperCase().replaceAll("-", "_")}`;
	const override = flag ?? (env[variable] || undefined);
	if (override !== undefined) {
		const chosen = resolve(cwd, override);
		/** What this board itself means by the root. */
		const own = [
			...(record ? [record.path] : []),
			...(stays && judged ? [judged] : []),
		];
		if (own.some((folder) => sameFolder(folder, chosen))) {
			return { dir: chosen };
		}
		// A variable is applied only where this board has nothing of its own on
		// record, and MFW_BOARD says it is for this board. No refusal here may
		// offer a command that would replace a record.
		if (flag === undefined && kept) {
			throw rootRefusal(
				`mfw-board will not apply ${variable}: its folder is not one this board uses, and a variable does not take the place of this board's own record for '${name}'. It may be left over from another board.`,
				[
					["the variable says", chosen],
					["you recorded", kept.path],
				],
				[`Unset it. For one run in that folder use --root ${name}=<path>.`],
			);
		}
		if (flag === undefined && !opts.owner?.envNamesBoard) {
			throw rootRefusal(
				`mfw-board will not apply ${variable}: a variable like this does not say which board it is for, and its folder is not one this board uses. It may be left over from another board.`,
				[["the variable says", chosen]],
				[
					`Unset it. For one run use --root ${name}=<path>. To keep a folder for this board:`,
					`  ${recordCommand(opts, name, chosen)}`,
					"(In a script, the variable is applied when MFW_BOARD names this board too.)",
				],
			);
		}
		// Either way, never a folder you recorded for another board.
		const other = opts.owner?.recordedForAnother(chosen);
		if (other !== undefined) {
			const said = flag !== undefined ? "--root" : variable;
			throw rootRefusal(
				`mfw-board will not apply ${said} to '${name}': that folder is recorded for another board, and this board does not use it.`,
				[
					[flag !== undefined ? "--root says" : "the variable says", chosen],
					["recorded for", other],
					...(kept ? [["you recorded", kept.path] as const] : []),
				],
				[
					...(flag !== undefined ? [] : [`Unset ${variable}.`]),
					...(kept
						? ["Your record for this board stays as it is."]
						: [
								"If this board should read it too, record it for this board:",
								`  ${recordCommand(opts, name, chosen)}`,
							]),
				],
			);
		}
		opts.onRoot?.(name, chosen, flag !== undefined ? "--root" : variable);
		return { dir: chosen };
	}
	if (record) return { dir: record.path, judged: record.path };
	if (unusable) {
		throw new CheckEnvironmentError(
			[
				`root '${name}': ${errorText(unusable)}`,
				`For one run only: --root ${name}=<path>. To keep a folder for this board:`,
				`  ${recordCommand(opts, name, "<folder>")}`,
			].join("\n"),
		);
	}
	if (kept) {
		throw rootRefusal(
			`mfw-board will not read the check root '${name}': board.yaml now names another folder than when you recorded yours, so it is not clear which you mean.`,
			[
				["board.yaml says now", declared],
				["it said then", kept.declared],
				["you recorded", kept.path],
			],
			[
				"Record the folder you mean, which replaces what you recorded:",
				`  ${recordCommand(opts, name, leads)}`,
			],
		);
	}
	if (!stays) {
		throw rootRefusal(
			`mfw-board will not read the check root '${name}' that board.yaml names: it is outside the board's repository, and you have not recorded it for this board.`,
			[
				["board.yaml says", declared],
				["which is", leads],
				["the board's repository", project],
			],
			[
				// A command that names a folder which is not there would only fail.
				judged === undefined
					? "There is no folder there. Record the folder you mean, once (kept in your own settings, outside every repository):"
					: "If that is the folder you mean, record it once (kept in your own settings, outside every repository):",
				`  ${recordCommand(opts, name, judged ?? "<folder>")}`,
				`For one run only: --root ${name}=<path>`,
			],
		);
	}
	return { dir, ...(judged ? { judged } : {}) };
}

/** A path as the user would type it from `cwd`: relative when that stays close, else absolute. */
function displayPath(abs: string, cwd: string = process.cwd()): string {
	const rel = relative(cwd, abs);
	const ups = rel.split("/").filter((x) => x === "..").length;
	return ups > 2 || isAbsolute(rel) ? abs : rel;
}

/** Violations of every `refs` rule selected by `opts`. Reads each file once per root. */
export async function refsIssues(
	config: BoardConfig,
	docs: readonly BoardDocument[],
	boardRoot: string,
	opts: CollectOptions = {},
): Promise<CheckIssue[]> {
	const rules = (config.refs ?? []).filter(
		(r) => !opts.rules || opts.rules.has(r.id),
	);
	if (rules.length === 0) return [];
	const issues: CheckIssue[] = [];
	const scans = new Map<
		string,
		{ files: ScannedFile[]; skipped: SkippedFile[] }
	>();
	const byRoot = new Map<string, typeof rules>();
	const dirs = new Map<string, string>();
	for (const r of rules) byRoot.set(r.root, [...(byRoot.get(r.root) ?? []), r]);
	for (const [name, group] of byRoot) {
		const { dir, judged } = locateRoot(config, boardRoot, name, opts);
		dirs.set(name, dir);
		const st = await stat(dir).catch(() => null);
		if (!st?.isDirectory()) throw noDirectory(opts, name, dir);
		scans.set(
			name,
			await scanRoot(dir, [...new Set(group.flatMap((r) => [...r.paths]))], {
				maxBytes: Math.max(...group.map((r) => r.maxBytes)),
				files: scanFiles(dir, judged),
			}),
		);
	}
	for (const r of rules) {
		const scan = scans.get(r.root) as {
			files: ScannedFile[];
			skipped: SkippedFile[];
		};
		const dir = dirs.get(r.root) as string;
		const shown = (p: string) => displayPath(join(dir, p), opts.cwd);
		const matches = (p: string) => r.paths.some((g) => ownsPathLike(g, p));
		const target = config.types[r.to];
		const targets = new Map<string, RefTarget>();
		for (const d of docs) {
			if (d.type === r.to)
				targets.set(d.id, { id: d.id, status: statusOf(config, d) });
		}
		const grammar =
			target?.id.strategy === "own-sequence"
				? grammarOf(target.id.key, target.id.suffix)
				: null;
		const files = scan.files.filter((f) => matches(f.path));
		const result = evaluateRefs(r, files, targets, grammar);
		opts.stats?.push({
			kind: "refs",
			rule: r.id,
			files: files.length,
			matches: result.matches,
			skipped: scan.skipped.filter((x) => matches(x.path)).length,
		});
		if (files.length === 0) {
			issues.push({
				rule: r.id,
				severity: "advisory",
				message: `no file under root '${r.root}' matched paths ${r.paths.join(", ")}: the rule checked nothing`,
			});
		}
		for (const f of result.findings) {
			issues.push({
				rule: r.id,
				severity: r.severity,
				file: shown(f.file),
				line: f.line,
				related: [f.id],
				message: r.message
					? r.message.replaceAll("{id}", f.id).replaceAll("{detail}", f.message)
					: f.message,
			});
		}
		for (const s of scan.skipped.filter((x) => matches(x.path))) {
			issues.push({
				rule: r.id,
				severity: "advisory",
				file: shown(s.path),
				message: `not scanned (${s.reason}${s.reason === "too-large" ? `, over ${r.maxBytes} bytes` : ""})`,
			});
		}
	}
	return issues;
}

/** Violations of every `coverage` rule selected by `opts`. */
export async function coverageIssues(
	config: BoardConfig,
	docs: readonly BoardDocument[],
	boardRoot: string,
	opts: CollectOptions = {},
): Promise<CheckIssue[]> {
	const issues: CheckIssue[] = [];
	for (const c of config.coverage ?? []) {
		if (opts.rules && !opts.rules.has(c.id)) continue;
		if (opts.boardOnly && c.root) continue;
		const located = c.root ? locateRoot(config, boardRoot, c.root, opts) : null;
		const base = located?.dir ?? boardRoot;
		// A table is read from inside its base folder, wherever links in it lead.
		const files = located
			? new ConfinedDir(base, {
					area: "check-root",
					links: "inside",
					...(located.judged ? { pinned: () => located.judged as string } : {}),
				})
			: boardFiles(base);
		const read = async (file: string) => {
			const path = resolve(base, file);
			try {
				return { path, text: await files.readText(path) };
			} catch (e) {
				const why = isRefusedPath(e)
					? errorText(e)
					: `cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`;
				throw new CheckEnvironmentError(`coverage '${c.id}': ${why}`);
			}
		};
		const source = await read(c.source);
		const waivers = c.waivers ? await read(c.waivers.file) : undefined;
		let result: ReturnType<typeof evaluateCoverage>;
		try {
			result = evaluateCoverage(
				c,
				source.text,
				waivers?.text,
				docs.map((d) => ({
					type: d.type,
					id: d.id,
					status: statusOf(config, d),
					fields: d.fields,
					path: d.path,
				})),
			);
		} catch (e) {
			if (e instanceof CoverageTableError)
				throw new CheckEnvironmentError(e.message);
			throw e;
		}
		opts.stats?.push({
			kind: "coverage",
			rule: c.id,
			rows: result.rows,
			open: result.open,
			waived: result.waived,
			covered: result.covered,
		});
		for (const f of result.findings) {
			const table = f.table === "waivers" ? waivers : source;
			issues.push({
				rule: c.id,
				severity: f.kind === "stale-waiver" ? "advisory" : c.severity,
				...(f.doc
					? { type: f.doc.type, id: f.doc.id, path: f.doc.path }
					: {
							file: displayPath(table?.path ?? source.path, opts.cwd),
							...(f.line !== undefined ? { line: f.line } : {}),
						}),
				related: f.closers ?? [f.id],
				message: f.message,
			});
		}
	}
	return issues;
}

/** Every rule, evaluated: the built-ins, the board's field rules, refs and coverage. */
export async function collectIssues(
	store: BoardStore,
	config: BoardConfig,
	root: string,
	opts: CollectOptions = {},
): Promise<CheckIssue[]> {
	const docs = opts.docs ?? (await listAllDocuments(store, config));
	const issues = await builtinIssues(store, config, root, docs);
	issues.push(...fieldRuleIssues(config, docs));
	if (!opts.boardOnly && !opts.documentsOnly)
		issues.push(...(await refsIssues(config, docs, root, opts)));
	issues.push(...(await coverageIssues(config, docs, root, opts)));
	return issues;
}

/**
 * Every built-in rule, evaluated. Rules that do not apply to this board (no
 * status classes, no ownership) are skipped silently: a board opts into the
 * features whose rules it wants.
 */
export async function builtinIssues(
	store: BoardStore,
	config: BoardConfig,
	root: string,
	listed?: readonly BoardDocument[],
): Promise<CheckIssue[]> {
	const issues: CheckIssue[] = (await store.validate()).map(fromValidation);
	const docs = listed ?? (await listAllDocuments(store, config));

	// Workflow cycles: only types that declare a workflow take part, so ids are
	// unique across the documents it is given.
	const wfDocs = docs.filter((d) => config.types[d.type]?.workflow);
	if (wfDocs.length > 0) {
		issues.push(...workflowIssues(config, wfDocs).map(fromValidation));
	}

	// File scopes: every glob usable, every exemptions file valid.
	const ownershipTypes: string[] = [];
	for (const [name, t] of Object.entries(config.types)) {
		if (!t.ownership) continue;
		ownershipTypes.push(name);
		for (const d of docs.filter((x) => x.type === name)) {
			const globs = (d.fields[t.ownership.field] as string[] | undefined) ?? [];
			for (const g of globs) {
				const bad = validateOwnsPattern(g);
				if (bad) {
					issues.push({
						rule: "owns-glob",
						severity: "error",
						type: name,
						id: d.id,
						path: d.path,
						message: `${t.ownership.field} '${g}': ${bad}`,
					});
				}
			}
		}
	}

	const conflictSeverity = severityOf(config, "conflicts");
	let conflictTypes = ownershipTypes;
	for (const name of ownershipTypes) {
		try {
			await loadOwnershipExemptions(root, config, name, docs);
		} catch (e) {
			issues.push({
				rule: "exemptions",
				severity: "error",
				type: name,
				id: null,
				path: config.types[name]?.ownership?.exemptions ?? "",
				message: e instanceof Error ? e.message : String(e),
			});
			conflictTypes = conflictTypes.filter((t) => t !== name);
		}
	}
	if (conflictSeverity !== "off" && conflictTypes.length > 0) {
		const report = await ownershipConflicts(root, config, docs, conflictTypes);
		for (const c of report.found) {
			const first = docs.find((d) => d.id === c.a);
			issues.push({
				rule: "conflicts",
				severity: conflictSeverity,
				type: first?.type,
				id: c.a,
				path: first?.path,
				related: [c.b],
				message: `file scopes overlap with ${c.b} and nothing orders them: ${c.patterns.map(([pa, pb]) => `${pa} ~ ${pb}`).join(", ")}`,
			});
		}
		for (const p of report.inert) {
			issues.push({
				rule: "inert-exemption",
				severity: "advisory",
				id: p.cards[0],
				related: [p.cards[1]],
				message: `exemption pair ${p.cards[0]} <-> ${p.cards[1]} protects nothing (a document has finished); delete it`,
			});
		}
	}

	const unreachableSeverity = severityOf(config, "unreachable");
	if (unreachableSeverity !== "off" && hasStatusClasses(config)) {
		const blocked = blockedAfterCompletion(config, docs);
		const byId = new Map(docs.map((d) => [d.id, d] as const));
		for (const id of [...blocked.keys()].sort()) {
			const deps = blocked.get(id) ?? [];
			const d = byId.get(id);
			issues.push({
				rule: "unreachable",
				severity: unreachableSeverity,
				type: d?.type,
				id,
				path: d?.path,
				related: deps,
				message: `can never become ready: unresolved dependencies ${deps.join(",") || "-"}`,
			});
		}
	}
	return issues;
}
