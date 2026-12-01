import { basename, dirname } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { boardFiles, isRefusedPath, RefusedPathError } from "./confined.ts";
import {
	type CoverageRule,
	normalizeExternal,
	type RefsRule,
	rawExternalShape,
} from "./external-config.ts";
import { insidePath, SEQUENCE_NAME_RE } from "./paths.ts";
import {
	BOARD_CONFIG_SENTENCES,
	type BoardConfigReason,
	type RefusalFacts,
} from "./refusal-text.ts";
import {
	normalizeWorkflow,
	rawWorkflowShape,
	type TypeWorkflow, // workflow-config: optional per-type workflow
} from "./workflow-config.ts";

/**
 * `board.yaml`: the only thing that makes this engine project-specific. The
 * engine itself knows nothing about tasks, ADRs, or mfw — every document type,
 * its directory, its id strategy, and its fields are declared here. Two
 * projects with two different `board.yaml` files are two different boards,
 * sharing no code path that mentions either project's vocabulary.
 */

export const BOARD_CONFIG_VERSION = 1;

/** Every document carries these three keys regardless of its type; a type
 * cannot redeclare them as fields of its own. */
export const RESERVED_FIELD_NAMES = new Set(["mfw", "id", "rev"]);

const TYPE_NAME_RE = /^[a-z][a-z0-9_]*$/;
const FIELD_NAME_RE = /^[a-z][a-z0-9_]*$/;
const KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/;
/** A field `pattern` as the anchored regex it is documented to be: `^(?:p)$`
 * (already-anchored patterns behave unchanged). */
export function anchoredPattern(p: string): RegExp {
	return new RegExp(`^(?:${p})$`);
}

const SUFFIX_RE = /^[A-Z][A-Z0-9]*$/;

/**
 * board.yaml cannot be used. The message is mfw's own sentence. What the parser
 * or the check said names what the file holds, so it is a fact, shown only in
 * quotes (`errorText`, and the host's refusal view).
 */
export class BoardConfigError extends Error {
	readonly code = "MFW_BOARD_CONFIG";
	readonly facts: RefusalFacts;

	constructor(
		said: string,
		reason: BoardConfigReason = "setting",
		path?: string,
	) {
		super(BOARD_CONFIG_SENTENCES[reason]);
		this.name = "BoardConfigError";
		this.facts = { ...(path === undefined ? {} : { path }), said };
	}
}

// ---------------------------------------------------------------------------
// Field specs
// ---------------------------------------------------------------------------

export type FieldSpec =
	| {
			kind: "enum";
			values: readonly string[];
			list: boolean;
			optional: boolean;
			default?: string;
			requiredWhen?: RequiredWhen;
	  }
	| {
			kind: "ref";
			/** Normalized target: `"any"` (every declared type), or the non-empty
			 * list of declared type names the id may resolve in (a plain
			 * `ref: task` normalizes to `["task"]`). */
			ref: "any" | readonly string[];
			list: boolean;
			acyclic: boolean;
			optional: boolean;
			requiredWhen?: RequiredWhen;
	  }
	| {
			kind: "checklist";
			/** Always `true`: a checklist is an ordered list (of `{id, text, done}`
			 * items), so every "is this a list field" check applies unchanged. */
			list: true;
			optional: boolean;
			requiredWhen?: RequiredWhen;
	  }
	| {
			kind: "scalar";
			/** `json` is an escape hatch for a structured value this schema
			 * language has no shape for (an object, or a list of objects) — no
			 * validation beyond "it parsed as YAML", the author's problem to keep
			 * well-formed. Prefer a proper field kind when one fits. */
			type: "string" | "number" | "boolean" | "date" | "json";
			list: boolean;
			optional: boolean;
			default?: unknown;
			/** A regex (its source, anchored automatically) a `string` value must
			 * match; applied per element on a `list: true` field. `string` only -
			 * declaring it with another `type` is a config error. */
			pattern?: string;
			requiredWhen?: RequiredWhen;
			/** `type: json` list only: every row (an object) must carry these keys. */
			rows?: { required: readonly string[] };
	  };

/** `required_when`: the field is required only while another field of the
 * same document holds one of these values (otherwise it is optional). Keyed by
 * the other field's name; always normalized to a list of values. */
export type RequiredWhen = Record<
	string,
	readonly (string | number | boolean)[]
>;

export type IdSpec =
	| {
			strategy: "own-sequence";
			/** The id prefix: ids are always `<KEY>-<n>` (or `<KEY>-<SUFFIX>-<n>`),
			 * never a bare number. */
			key: string;
			suffix?: string;
			pad?: number;
			/** Share one counter and one max-scan across every type declaring the
			 * same `sequence` name, instead of one counter per type. */
			sequence?: string;
	  }
	| { strategy: "inherit"; from: string };

/** A value a `forbid` key may be compared against. */
export type RuleScalar = string | number | boolean;

/**
 * A per-type rule: one assertion over the items of one field. The items are
 * the elements of a list field, the rows of a `json` list (keyed by `id`), the
 * items of a checklist, or the single value of a scalar. A violating item is an
 * issue of the rule's severity; an `error` rule also refuses any write that
 * would introduce a new violation (see `BoardStore`).
 */
export interface FieldRule {
	id: string;
	field: string;
	/** Applies only while the document's fields hold these values (like `required_when`). */
	when?: RequiredWhen;
	severity: "error" | "advisory";
	/** Message template: `{id}` (item), `{text}` (item text, truncated), `{field}`, `{rule}`. */
	message?: string;
	/** `json` rows: the key whose value is the item's text (checklists: `text`). */
	key?: string;
	/** A row/item violates when any listed key holds any of its listed values. */
	forbid?: Record<string, readonly RuleScalar[]>;
	/** The item text must contain a match (`mustMatch`) / must not (`mustNotMatch`). */
	mustMatch?: string;
	mustNotMatch?: string;
	/** RegExp flags for the three patterns below (`i`, `m`, `s`). */
	flags: string;
	/** Matched text is removed with this before `mustMatch`/`mustNotMatch` applies. */
	strip?: string;
	/** An item whose ORIGINAL text matches this is exempt from `mustNotMatch`. */
	unless?: string;
}

/** Ids the built-in rules own; a configured rule cannot reuse them. */
export const BUILTIN_RULE_IDS: readonly string[] = [
	"document",
	"id",
	"reference",
	"hierarchy",
	"cycle",
	"owns-glob",
	"exemptions",
	"unreachable",
	"conflicts",
	"inert-exemption",
];

const RULE_ID_RE = /^[a-z][a-z0-9-]*$/;

export interface TypeSpec {
	layout: "flat" | "directory";
	/** Relative to the board root (the directory `board.yaml` lives in). */
	dir: string;
	/** Required for `layout: "directory"`; the file holding frontmatter+body. */
	primary?: string;
	/** Optional sibling file/dir names (a trailing `/` marks an opaque directory, e.g. attachments). Directory layout only. */
	siblings: readonly string[];
	id: IdSpec;
	/** A declared field slugified into the filename ONCE, at creation. There is
	 * no re-slugging on update: the path a document is created at is the path
	 * it keeps, even if this field's value changes later. Omit for a bare-id
	 * filename. */
	slugFrom?: string;
	fields: Record<string, FieldSpec>;
	/** Status classes / ready / transitions; see workflow-config.ts. */
	workflow?: TypeWorkflow;
	/** File scopes: `field` is a list-of-globs field naming the paths a document
	 * works in; `exemptions` is an optional YAML file (relative to the board
	 * root) of rulings that let two documents share files on purpose. */
	ownership?: { field: string; exemptions?: string };
	/** Assertions over this type's fields; see `FieldRule`. */
	rules?: readonly FieldRule[];
}

/** The parent/children relation: a single-ref `parent` field on child
 * documents with a stored list-ref inverse `children` on parent documents. */
export interface HierarchySpec {
	parent: string;
	children: string;
	rules?: HierarchyRule[];
	maxDepth?: number;
}

/** Which documents a hierarchy rule talks about: a type, optionally narrowed
 * to documents whose frontmatter fields hold given values (every `where` key
 * must hold one of its values), e.g. `{type: task, where: {kind: [subtask]}}`. */
export interface HierarchySelector {
	type: string;
	where?: Record<string, string[]>;
}

/** A child matching `child` may only sit under a parent matching one of
 * `parents` (an empty list: no parent at all). The first matching rule in
 * declared order applies; a document matching no rule may not have a parent. */
export interface HierarchyRule {
	child: HierarchySelector;
	parents: HierarchySelector[];
}

const whereHolds = (
	sel: HierarchySelector,
	fields: Record<string, unknown>,
): boolean =>
	Object.entries(sel.where ?? {}).every(([f, values]) =>
		values.includes(String(fields[f])),
	);

export const selectorMatches = (
	sel: HierarchySelector,
	typeName: string,
	fields: Record<string, unknown>,
): boolean => sel.type === typeName && whereHolds(sel, fields);

export function describeSelector(sel: HierarchySelector): string {
	const w = Object.entries(sel.where ?? {}).map(
		([f, v]) => `${f}=${v.join("|")}`,
	);
	return w.length > 0 ? `${sel.type}(${w.join(", ")})` : sel.type;
}

/** The rule governing a document of `typeName` with `fields`, if any. */
export const ruleFor = (
	rules: readonly HierarchyRule[],
	typeName: string,
	fields: Record<string, unknown>,
): HierarchyRule | undefined =>
	rules.find((r) => selectorMatches(r.child, typeName, fields));

/** Why a document may not sit under `parent`, or null if the rules allow it. */
export function parentRuleProblem(
	rules: readonly HierarchyRule[],
	child: { type: string; fields: Record<string, unknown> },
	parent: { type: string; fields: Record<string, unknown> },
): string | null {
	const rule = ruleFor(rules, child.type, child.fields);
	const who = `a '${child.type}'${
		rule ? ` matching ${describeSelector(rule.child)}` : ""
	}`;
	if (!rule || rule.parents.length === 0) {
		return `${who} may not have a parent`;
	}
	if (
		rule.parents.some((p) => selectorMatches(p, parent.type, parent.fields))
	) {
		return null;
	}
	return `${who} may only have a parent matching ${rule.parents.map(describeSelector).join(" or ")} (got a '${parent.type}' with ${JSON.stringify(parent.fields)})`;
}

/** How `check` treats the built-in rules whose severity is a board policy.
 * Structural rules (schema, ids, references, hierarchy, cycles, globs) are
 * always errors; these two are the board's call. Default: `error`. */
export type BuiltinSeverity = "error" | "advisory" | "off";

export interface BuiltinsSpec {
	/** A live document that can never become ready (dangling/parked dependency). */
	unreachable?: BuiltinSeverity;
	/** Live documents whose file scopes overlap with nothing ordering them. */
	conflicts?: BuiltinSeverity;
}

export interface BoardConfig {
	mfw: number;
	types: Record<string, TypeSpec>;
	hierarchy?: HierarchySpec;
	builtins?: BuiltinsSpec;
	/** Named directories outside the board that `refs` rules read; paths are
	 * relative to the directory of `board.yaml`. */
	roots?: Record<string, string>;
	/** Patterns in external files that must name live board documents. */
	refs?: readonly RefsRule[];
	/** Tables whose open rows each document set must cover. */
	coverage?: readonly CoverageRule[];
	/** Top-level `x-...` keys of `board.yaml`: kept verbatim, never validated
	 * here. An extension (e.g. `x-mfw`) declares what it means; the
	 * engine only guarantees the REST of the file is well-formed. */
	extensions?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Raw (on-disk) shape
// ---------------------------------------------------------------------------

const rawRequiredWhen = z
	.record(
		z.string().regex(FIELD_NAME_RE),
		z.union([
			z.union([z.string(), z.number(), z.boolean()]),
			z.array(z.union([z.string(), z.number(), z.boolean()])).min(1),
		]),
	)
	.refine((r) => Object.keys(r).length > 0, "must name at least one field");

const rawEnumFieldSchema = z
	.object({
		values: z.array(z.string().min(1)).min(1),
		list: z.boolean().optional(),
		default: z.string().optional(),
		optional: z.boolean().optional(),
		required_when: rawRequiredWhen.optional(),
	})
	.strict();

const rawRefFieldSchema = z
	.object({
		ref: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
		list: z.boolean().optional(),
		acyclic: z.boolean().optional(),
		optional: z.boolean().optional(),
		required_when: rawRequiredWhen.optional(),
	})
	.strict();

const rawScalarFieldSchema = z
	.object({
		type: z
			.enum(["string", "number", "boolean", "date", "json", "checklist"])
			.optional(),
		list: z.boolean().optional(),
		optional: z.boolean().optional(),
		default: z.unknown().optional(),
		required_when: rawRequiredWhen.optional(),
		rows: z
			.object({ required: z.array(z.string().min(1)).min(1) })
			.strict()
			.optional(),
		pattern: z
			.string()
			.refine((p) => {
				try {
					anchoredPattern(p);
					return true;
				} catch {
					return false;
				}
			}, "must be a valid regex")
			.optional(),
	})
	.strict();

const rawFieldSchema = z.union([
	rawEnumFieldSchema,
	rawRefFieldSchema,
	rawScalarFieldSchema,
]);

const rawIdSchema = z.discriminatedUnion("strategy", [
	z
		.object({
			strategy: z.literal("own-sequence"),
			/** Required: ids are always `<KEY>-<n>`, like Jira, never bare numbers. */
			key: z.string().regex(KEY_RE, "must be 2-10 uppercase alphanumerics"),
			suffix: z.string().regex(SUFFIX_RE).optional(),
			/** Zero-pad the generated number to at least this many digits
			 * (e.g. `pad: 4` -> WH-0001). Overflow past the width just widens,
			 * never truncates. */
			pad: z.number().int().min(1).max(10).optional(),
			/** Share one counter and max-scan across every type with this same
			 * name, instead of one counter per type. */
			sequence: z
				.string()
				.regex(
					SEQUENCE_NAME_RE,
					"must be a name (letters, digits, '.', '_', '-'; no '..' and no '/'): it names the counter file",
				)
				.optional(),
		})
		.strict(),
	z
		.object({
			strategy: z.literal("inherit"),
			from: z.string().min(1),
		})
		.strict(),
]);

const rawRuleScalar = z.union([z.string(), z.number(), z.boolean()]);

const rawRuleSchema = z
	.object({
		id: z.string().regex(RULE_ID_RE, "must be lowercase letters, digits, '-'"),
		field: z.string().regex(FIELD_NAME_RE),
		when: rawRequiredWhen.optional(),
		severity: z.enum(["error", "advisory"]).optional(),
		message: z.string().min(1).optional(),
		key: z.string().regex(FIELD_NAME_RE).optional(),
		forbid: z
			.record(
				z.string().regex(FIELD_NAME_RE),
				z.union([rawRuleScalar, z.array(rawRuleScalar).min(1)]),
			)
			.optional(),
		must_match: z.string().min(1).optional(),
		must_not_match: z.string().min(1).optional(),
		flags: z
			.string()
			.regex(/^[ims]*$/, "flags may contain i, m, s")
			.optional(),
		strip: z.string().min(1).optional(),
		unless: z.string().min(1).optional(),
	})
	.strict();

const rawTypeSchema = z
	.object({
		layout: z.enum(["flat", "directory"]),
		dir: insidePath({ rootItself: true }),
		primary: insidePath().optional(),
		siblings: z.array(insidePath()).optional(),
		id: rawIdSchema,
		slugFrom: z.string().regex(FIELD_NAME_RE).optional(),
		fields: z
			.record(z.string().regex(FIELD_NAME_RE), rawFieldSchema)
			.default({}),
		...rawWorkflowShape, // workflow-config.ts
		rules: z.array(rawRuleSchema).optional(),
		ownership: z
			.object({
				field: z.string().regex(FIELD_NAME_RE),
				exemptions: insidePath().optional(),
			})
			.strict()
			.optional(),
	})
	.strict();

const rawSelectorSchema = z.union([
	z.string().min(1),
	z
		.object({
			type: z.string().min(1),
			where: z
				.record(
					z.string().regex(FIELD_NAME_RE),
					z.union([z.string(), z.array(z.string()).min(1)]),
				)
				.optional(),
		})
		.strict(),
]);

const rawHierarchySchema = z
	.object({
		parent: z.string().regex(FIELD_NAME_RE),
		children: z.string().regex(FIELD_NAME_RE),
		rules: z
			.array(
				z
					.object({
						child: rawSelectorSchema,
						parents: z.array(rawSelectorSchema),
					})
					.strict(),
			)
			.optional(),
		maxDepth: z.number().int().positive().optional(),
	})
	.strict();

const rawBuiltinSeverity = z.enum(["error", "advisory", "off"]);

const rawConfigSchema = z
	.object({
		mfw: z.literal(BOARD_CONFIG_VERSION),
		types: z.record(z.string().regex(TYPE_NAME_RE), rawTypeSchema),
		hierarchy: rawHierarchySchema.optional(),
		...rawExternalShape, // external-config.ts
		builtins: z
			.object({
				unreachable: rawBuiltinSeverity.optional(),
				conflicts: rawBuiltinSeverity.optional(),
			})
			.strict()
			.optional(),
	})
	.strict();

function formatIssues(error: z.ZodError): string {
	return error.issues
		.map((i) =>
			i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message,
		)
		.join("; ");
}

function normalizeRequiredWhen(
	raw: z.infer<typeof rawRequiredWhen> | undefined,
): RequiredWhen | undefined {
	if (!raw) return undefined;
	return Object.fromEntries(
		Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v : [v]]),
	);
}

function normalizeField(raw: z.infer<typeof rawFieldSchema>): FieldSpec {
	const requiredWhen = normalizeRequiredWhen(raw.required_when);
	if ("values" in raw) {
		return {
			kind: "enum",
			values: raw.values,
			list: raw.list ?? false,
			optional: raw.optional ?? false,
			default: raw.default,
			requiredWhen,
		};
	}
	if ("ref" in raw) {
		return {
			kind: "ref",
			ref:
				raw.ref === "any"
					? "any"
					: typeof raw.ref === "string"
						? [raw.ref]
						: raw.ref,
			list: raw.list ?? false,
			acyclic: raw.acyclic ?? false,
			optional: raw.optional ?? false,
			requiredWhen,
		};
	}
	if (raw.type === "checklist") {
		return {
			kind: "checklist",
			list: true,
			optional: raw.optional ?? false,
			requiredWhen,
		};
	}
	return {
		kind: "scalar",
		type: raw.type ?? "string",
		list: raw.list ?? false,
		optional: raw.optional ?? false,
		default: raw.default,
		pattern: raw.pattern,
		requiredWhen,
		rows: raw.rows,
	};
}

function compileRulePattern(
	where: string,
	what: string,
	p: string,
	flags: string,
) {
	try {
		return new RegExp(p, flags);
	} catch (e) {
		throw new BoardConfigError(
			`${where}: ${what} is not a valid regular expression: ${e instanceof Error ? e.message : String(e)}`,
		);
	}
}

function normalizeRules(
	typeName: string,
	raw: readonly z.infer<typeof rawRuleSchema>[],
	fields: Record<string, FieldSpec>,
): FieldRule[] {
	const out: FieldRule[] = [];
	for (const r of raw) {
		const where = `type '${typeName}' rule '${r.id}'`;
		if (BUILTIN_RULE_IDS.includes(r.id)) {
			throw new BoardConfigError(
				`${where}: '${r.id}' is a built-in rule id; pick another`,
			);
		}
		const field = fields[r.field];
		if (!field) {
			throw new BoardConfigError(
				`${where}: field '${r.field}' is not a declared field of this type`,
			);
		}
		for (const other of Object.keys(r.when ?? {})) {
			if (!(other in fields)) {
				throw new BoardConfigError(
					`${where}: when names '${other}', which is not a declared field of this type`,
				);
			}
		}
		const kinds = [r.forbid, r.must_match, r.must_not_match].filter(
			(x) => x !== undefined,
		).length;
		if (kinds !== 1) {
			throw new BoardConfigError(
				`${where}: give exactly one of forbid, must_match, must_not_match`,
			);
		}
		const isRows =
			field.kind === "scalar" && field.type === "json" && field.list;
		const isChecklist = field.kind === "checklist";
		if (r.forbid !== undefined && !isRows && !isChecklist) {
			throw new BoardConfigError(
				`${where}: forbid applies to rows of a 'type: json' list or to a checklist, but '${r.field}' is neither`,
			);
		}
		if (r.key !== undefined && !isRows) {
			throw new BoardConfigError(
				`${where}: key only applies to a 'type: json' list field`,
			);
		}
		if (r.must_match !== undefined || r.must_not_match !== undefined) {
			if (isRows && r.key === undefined) {
				throw new BoardConfigError(
					`${where}: rows of '${r.field}' need a 'key' naming the row key to match`,
				);
			}
			const textual =
				isRows ||
				isChecklist ||
				field.kind === "enum" ||
				(field.kind === "scalar" && field.type === "string");
			if (!textual) {
				throw new BoardConfigError(
					`${where}: '${r.field}' has no text to match`,
				);
			}
		} else if (
			r.strip !== undefined ||
			r.unless !== undefined ||
			r.flags !== undefined
		) {
			throw new BoardConfigError(
				`${where}: strip, unless and flags only apply with must_match / must_not_match`,
			);
		}
		if (r.unless !== undefined && r.must_not_match === undefined) {
			throw new BoardConfigError(
				`${where}: unless only applies to must_not_match`,
			);
		}
		const flags = r.flags ?? "";
		for (const [what, p] of [
			["must_match", r.must_match],
			["must_not_match", r.must_not_match],
			["strip", r.strip],
			["unless", r.unless],
		] as const) {
			if (p !== undefined) compileRulePattern(where, what, p, flags);
		}
		out.push({
			id: r.id,
			field: r.field,
			...(r.when ? { when: normalizeRequiredWhen(r.when) } : {}),
			severity: r.severity ?? "error",
			...(r.message !== undefined ? { message: r.message } : {}),
			...(r.key !== undefined ? { key: r.key } : {}),
			...(r.forbid
				? {
						forbid: Object.fromEntries(
							Object.entries(r.forbid).map(([k, v]) => [
								k,
								Array.isArray(v) ? v : [v],
							]),
						),
					}
				: {}),
			...(r.must_match !== undefined ? { mustMatch: r.must_match } : {}),
			...(r.must_not_match !== undefined
				? { mustNotMatch: r.must_not_match }
				: {}),
			flags,
			...(r.strip !== undefined ? { strip: r.strip } : {}),
			...(r.unless !== undefined ? { unless: r.unless } : {}),
		});
	}
	return out;
}

/**
 * Separate the top-level `x-...` keys (extensions this engine does not
 * interpret) from the schema's own keys. Only the latter are strict-checked,
 * so `x-foo: ...` is accepted while any other unknown key still fails.
 */
function splitExtensions(raw: unknown): {
	core: unknown;
	extensions: Record<string, unknown>;
} {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { core: raw, extensions: {} };
	}
	const core: Record<string, unknown> = {};
	const extensions: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (key.startsWith("x-")) extensions[key] = value;
		else core[key] = value;
	}
	return { core, extensions };
}

/** Parse and fully validate a `board.yaml` document already read into memory. */
export function parseBoardConfig(raw: unknown): BoardConfig {
	const split = splitExtensions(raw);
	const parsed = rawConfigSchema.safeParse(split.core);
	if (!parsed.success) {
		for (const issue of parsed.error.issues) {
			const found = issue.code === "custom" ? issue.params : undefined;
			if (!found?.refused) continue;
			throw new RefusedPathError(found.refused, "board-setting", {
				root: `board.yaml ${issue.path.join(".")}`,
				path: String(found.value),
			});
		}
		throw new BoardConfigError(`board.yaml: ${formatIssues(parsed.error)}`);
	}

	const types: Record<string, TypeSpec> = {};
	for (const [typeName, rawType] of Object.entries(parsed.data.types)) {
		if (rawType.layout === "directory" && !rawType.primary) {
			throw new BoardConfigError(
				`type '${typeName}': layout "directory" requires 'primary'`,
			);
		}
		if (rawType.layout === "flat" && rawType.primary) {
			throw new BoardConfigError(
				`type '${typeName}': 'primary' only applies to layout "directory"`,
			);
		}
		if (rawType.layout === "flat" && rawType.siblings) {
			throw new BoardConfigError(
				`type '${typeName}': 'siblings' only applies to layout "directory"`,
			);
		}
		const fields: Record<string, FieldSpec> = {};
		for (const [fieldName, rawField] of Object.entries(rawType.fields)) {
			if (RESERVED_FIELD_NAMES.has(fieldName)) {
				throw new BoardConfigError(
					`type '${typeName}': field '${fieldName}' is reserved ` +
						"(mfw/id/rev are implicit on every document)",
				);
			}
			if (
				"type" in rawField &&
				rawField.type === "checklist" &&
				(rawField.list !== undefined ||
					rawField.default !== undefined ||
					rawField.pattern !== undefined ||
					rawField.rows !== undefined)
			) {
				throw new BoardConfigError(
					`type '${typeName}' field '${fieldName}': a 'type: checklist' field takes only 'optional' and 'required_when'`,
				);
			}
			const field = normalizeField(rawField);
			if (
				field.kind === "scalar" &&
				field.pattern !== undefined &&
				field.type !== "string"
			) {
				throw new BoardConfigError(
					`type '${typeName}' field '${fieldName}': 'pattern' only applies to type: string (got '${field.type}')`,
				);
			}
			if (field.kind === "ref" && Array.isArray(field.ref)) {
				if (field.ref.includes("any")) {
					throw new BoardConfigError(
						`type '${typeName}' field '${fieldName}': "any" cannot be mixed into a list of ref types`,
					);
				}
			}
			if (field.kind === "scalar" && field.rows !== undefined) {
				if (field.type !== "json" || !field.list) {
					throw new BoardConfigError(
						`type '${typeName}' field '${fieldName}': 'rows' only applies to a 'type: json' list field`,
					);
				}
			}
			fields[fieldName] = field;
		}
		for (const [fieldName, field] of Object.entries(fields)) {
			if (!field.requiredWhen) continue;
			const where = `type '${typeName}' field '${fieldName}'`;
			for (const other of Object.keys(field.requiredWhen)) {
				if (other === fieldName || !(other in fields)) {
					throw new BoardConfigError(
						`${where}: required_when names '${other}', which is not another declared field of this type`,
					);
				}
			}
			if (
				(field.kind === "enum" || field.kind === "scalar") &&
				field.default !== undefined
			) {
				throw new BoardConfigError(
					`${where}: required_when cannot be combined with a default (the default would always satisfy it)`,
				);
			}
		}
		if (rawType.slugFrom && !(rawType.slugFrom in fields)) {
			throw new BoardConfigError(
				`type '${typeName}': slugFrom '${rawType.slugFrom}' is not a declared field`,
			);
		}
		const wf = normalizeWorkflow(
			typeName,
			rawType,
			fields,
			parsed.data.hierarchy,
		); // workflow-config.ts
		if (!wf.ok) throw new BoardConfigError(wf.error);
		const rules = normalizeRules(typeName, rawType.rules ?? [], fields);
		types[typeName] = {
			layout: rawType.layout,
			dir: rawType.dir,
			primary: rawType.primary,
			siblings: rawType.siblings ?? [],
			id: rawType.id,
			slugFrom: rawType.slugFrom,
			fields,
			...(wf.workflow ? { workflow: wf.workflow } : {}),
			...(rawType.ownership ? { ownership: rawType.ownership } : {}),
			...(rules.length > 0 ? { rules } : {}),
		};
		const own = rawType.ownership;
		if (own) {
			const f = fields[own.field];
			if (f?.kind !== "scalar" || f.type !== "string" || !f.list) {
				throw new BoardConfigError(
					`type '${typeName}': ownership.field '${own.field}' must be a list of strings (a path-glob list field)`,
				);
			}
		}
	}

	// Rule ids are board-wide: `check --rule` and `--override` name them.
	const ruleOwner = new Map<string, string>();
	for (const [typeName, spec] of Object.entries(types)) {
		for (const r of spec.rules ?? []) {
			const first = ruleOwner.get(r.id);
			if (first !== undefined) {
				throw new BoardConfigError(
					first === typeName
						? `type '${typeName}': rule id '${r.id}' is declared twice`
						: `rule id '${r.id}' is used by types '${first}' and '${typeName}'; rule ids are board-wide`,
				);
			}
			ruleOwner.set(r.id, typeName);
		}
	}

	const external = normalizeExternal(parsed.data, types);
	if (!external.ok) throw new BoardConfigError(external.error);
	for (const [kind, list] of [
		["refs", external.external.refs],
		["coverage", external.external.coverage],
	] as const) {
		for (const r of list) {
			if (BUILTIN_RULE_IDS.includes(r.id)) {
				throw new BoardConfigError(
					`${kind} '${r.id}': '${r.id}' is a built-in rule id; pick another`,
				);
			}
			const first = ruleOwner.get(r.id);
			if (first !== undefined) {
				throw new BoardConfigError(
					`rule id '${r.id}' is used by ${kind} and by ${first === "refs" || first === "coverage" ? first : `type '${first}'`}; rule ids are board-wide`,
				);
			}
			ruleOwner.set(r.id, kind);
		}
	}

	// Types sharing a `sequence` share one id space, so they must agree on the
	// id grammar (`pad` is formatting only and may differ).
	const sequenceOwner = new Map<
		string,
		{ type: string; key?: string; suffix?: string }
	>();
	for (const [typeName, spec] of Object.entries(types)) {
		if (spec.id.strategy !== "own-sequence" || !spec.id.sequence) continue;
		const first = sequenceOwner.get(spec.id.sequence);
		if (!first) {
			sequenceOwner.set(spec.id.sequence, {
				type: typeName,
				key: spec.id.key,
				suffix: spec.id.suffix,
			});
		} else if (first.key !== spec.id.key || first.suffix !== spec.id.suffix) {
			throw new BoardConfigError(
				`type '${typeName}': id.sequence '${spec.id.sequence}' is shared with type '${first.type}', so both must declare the same id.key and id.suffix`,
			);
		}
	}

	// Cross-type validation: nothing above could check that a `ref`/`inherit`
	// target actually exists, since types are parsed one at a time.
	for (const [typeName, spec] of Object.entries(types)) {
		if (spec.id.strategy === "inherit" && !(spec.id.from in types)) {
			throw new BoardConfigError(
				`type '${typeName}': id.from '${spec.id.from}' is not a declared type`,
			);
		}
		for (const [fieldName, field] of Object.entries(spec.fields)) {
			if (field.kind !== "ref") continue;
			for (const target of field.ref === "any" ? [] : field.ref) {
				if (!(target in types)) {
					throw new BoardConfigError(
						`type '${typeName}' field '${fieldName}': ref '${target}' is not a declared type`,
					);
				}
			}
			if (
				field.acyclic &&
				!(
					field.list &&
					field.ref !== "any" &&
					field.ref.length === 1 &&
					field.ref[0] === typeName
				)
			) {
				throw new BoardConfigError(
					`type '${typeName}' field '${fieldName}': 'acyclic' only applies to a ` +
						`self-referential list ref (ref: ${typeName}, list: true)`,
				);
			}
		}
	}

	const hierarchy = parsed.data.hierarchy
		? validateHierarchy(parsed.data.hierarchy, types)
		: undefined;
	const builtins = parsed.data.builtins as BuiltinsSpec | undefined;
	return {
		mfw: parsed.data.mfw,
		types,
		...(hierarchy ? { hierarchy } : {}),
		...(builtins ? { builtins } : {}),
		...(Object.keys(external.external.roots).length > 0
			? { roots: external.external.roots }
			: {}),
		...(external.external.refs.length > 0
			? { refs: external.external.refs }
			: {}),
		...(external.external.coverage.length > 0
			? { coverage: external.external.coverage }
			: {}),
		...(Object.keys(split.extensions).length > 0
			? { extensions: split.extensions }
			: {}),
	};
}

/** Does a ref field's declared target cover the named type? */
export function refCovers(
	ref: "any" | readonly string[],
	typeName: string,
): boolean {
	return ref === "any" || ref.includes(typeName);
}

function validateHierarchy(
	raw: z.infer<typeof rawHierarchySchema>,
	types: Record<string, TypeSpec>,
): HierarchySpec {
	const { parent, children } = raw;
	if (parent === children) {
		throw new BoardConfigError(
			"hierarchy: 'parent' and 'children' must be different fields",
		);
	}
	const participating: string[] = [];
	for (const [typeName, spec] of Object.entries(types)) {
		const p = spec.fields[parent];
		const c = spec.fields[children];
		if (!p && !c) continue;
		participating.push(typeName);
		if (!p || !c) {
			throw new BoardConfigError(
				`hierarchy: type '${typeName}' declares '${p ? parent : children}' but not '${p ? children : parent}' (a hierarchy type declares both)`,
			);
		}
		if (p.kind !== "ref" || p.list) {
			throw new BoardConfigError(
				`hierarchy: type '${typeName}' field '${parent}' must be a single (non-list) ref`,
			);
		}
		if (c.kind !== "ref" || !c.list) {
			throw new BoardConfigError(
				`hierarchy: type '${typeName}' field '${children}' must be a list ref`,
			);
		}
	}
	if (participating.length === 0) {
		throw new BoardConfigError(
			`hierarchy: no type declares the '${parent}'/'${children}' fields`,
		);
	}
	const refOf = (typeName: string, field: string) =>
		(types[typeName]?.fields[field] as Extract<FieldSpec, { kind: "ref" }>).ref;
	const selector = (
		raw: string | { type: string; where?: Record<string, string | string[]> },
	): HierarchySelector => {
		const sel = typeof raw === "string" ? { type: raw } : raw;
		if (!(sel.type in types)) {
			throw new BoardConfigError(
				`hierarchy: rule type '${sel.type}' is not a declared type`,
			);
		}
		if (!participating.includes(sel.type)) {
			throw new BoardConfigError(
				`hierarchy: rule type '${sel.type}' does not declare the '${parent}'/'${children}' fields`,
			);
		}
		const where: Record<string, string[]> = {};
		for (const [f, v] of Object.entries(sel.where ?? {})) {
			const spec = types[sel.type]?.fields[f];
			const ok =
				spec !== undefined &&
				!spec.list &&
				(spec.kind === "enum" ||
					(spec.kind === "scalar" && spec.type === "string"));
			if (!ok) {
				throw new BoardConfigError(
					`hierarchy: rule on '${sel.type}': 'where' field '${f}' must be a single-valued enum or string field`,
				);
			}
			const values = Array.isArray(v) ? v : [v];
			if (spec.kind === "enum") {
				for (const x of values) {
					if (!spec.values.includes(x)) {
						throw new BoardConfigError(
							`hierarchy: rule on '${sel.type}': '${x}' is not a value of '${f}'`,
						);
					}
				}
			}
			where[f] = values;
		}
		return Object.keys(where).length > 0
			? { type: sel.type, where }
			: { type: sel.type };
	};
	const rules: HierarchyRule[] = [];
	const seen = new Set<string>();
	for (const r of raw.rules ?? []) {
		const child = selector(r.child);
		const key = describeSelector(child);
		if (seen.has(key)) {
			throw new BoardConfigError(
				`hierarchy: more than one rule for child '${key}'`,
			);
		}
		seen.add(key);
		const parents = r.parents.map(selector);
		for (const p of parents) {
			if (!refCovers(refOf(child.type, parent), p.type)) {
				throw new BoardConfigError(
					`hierarchy: type '${child.type}' field '${parent}' does not accept '${p.type}' as a target, but a rule allows it`,
				);
			}
			if (!refCovers(refOf(p.type, children), child.type)) {
				throw new BoardConfigError(
					`hierarchy: type '${p.type}' field '${children}' does not accept '${child.type}' as a target, but a rule allows it as a child`,
				);
			}
		}
		rules.push({ child, parents });
	}
	return {
		parent,
		children,
		...(raw.rules ? { rules } : {}),
		...(raw.maxDepth !== undefined ? { maxDepth: raw.maxDepth } : {}),
	};
}

export async function loadBoardConfig(path: string): Promise<BoardConfig> {
	let text: string;
	try {
		// The board folder is the folder this file is in: a board.yaml that is a
		// link out of it is not read (a parse error would quote what it holds).
		text = await boardFiles(dirname(path)).readText(basename(path));
	} catch (e) {
		if (isRefusedPath(e)) throw e;
		throw new BoardConfigError((e as Error).message, "unreadable", path);
	}
	let raw: unknown;
	try {
		raw = parseYaml(text);
	} catch (e) {
		// The first line says what and where; the rest is the file's own lines.
		const first = (e as Error).message.split("\n", 1)[0] ?? "";
		throw new BoardConfigError(first.replace(/:$/, ""), "not-yaml", path);
	}
	return parseBoardConfig(raw);
}
