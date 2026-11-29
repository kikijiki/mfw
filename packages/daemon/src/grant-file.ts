import { isMap, LineCounter, parseDocument } from "yaml";
import { z } from "zod";
import { jsonErrorPosition, type TextPosition } from "./json-position.ts";

/**
 * Reading `workload-secret-grants.json`, which the owner edits by hand. A file
 * that cannot be used never stops anything from starting: it grants nothing,
 * and the problem says where. One bad entry is left out alone when what the
 * others say is certain; otherwise none of them is used.
 */

export const SecretGrantSchema = z.object({
	id: z.string().regex(/^[A-Za-z0-9._-]+$/),
	projectId: z.string().min(1),
	/**
	 * The repository's canonical path (`project-binding.ts`). A grant without
	 * it, or naming another, grants nothing: the id alone can be copied.
	 */
	root: z.string().min(1).optional(),
	/** `null` grants any task, but a run must still select this grant by id. */
	taskIds: z.array(z.string().min(1)).nullable(),
	environment: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
	source: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("secret"), id: z.string().min(1) }),
		z.object({ kind: z.literal("provider"), id: z.string().min(1) }),
	]),
});

export type WorkloadSecretGrant = z.infer<typeof SecretGrantSchema>;

export interface GrantFileProblem {
	/** `entries`: the named ones are left out, the others work. Anything else: no grant works. */
	kind: "unreadable" | "syntax" | "repeated" | "shape" | "entries";
	at: TextPosition | null;
	/** The keys of the entries left out: the owner's text. */
	entries: string[];
}

export interface GrantFile {
	grants: Record<string, WorkloadSecretGrant>;
	problem: GrantFileProblem | null;
}

const none = (
	kind: GrantFileProblem["kind"],
	at: TextPosition | null = null,
): GrantFile => ({ grants: {}, problem: { kind, at, entries: [] } });

export const unreadableGrantFile = (): GrantFile => none("unreadable");

const object = (value: unknown): Record<string, unknown> | null =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;

export function readGrantFile(raw: string): GrantFile {
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return none("syntax", jsonErrorPosition(raw));
	}
	// `JSON.parse` keeps the last of two equal keys without a word, and which
	// one the owner meant is not known.
	const lineCounter = new LineCounter();
	const document = parseDocument(raw, { lineCounter });
	const where = (offset: number): TextPosition => {
		const { line, col } = lineCounter.linePos(offset);
		return { line, column: col };
	};
	const repeated = document.errors.find((e) => e.code === "DUPLICATE_KEY");
	if (repeated) return none("repeated", where(repeated.pos[0]));
	const file = object(json);
	const listed = object(file?.grants);
	if (file?.version !== 1 || !listed) return none("shape");

	const grants: Record<string, WorkloadSecretGrant> = {};
	const bad: [key: string, claims: unknown][] = [];
	for (const [key, value] of Object.entries(listed)) {
		const parsed = SecretGrantSchema.safeParse(value);
		// Assigned to a plain object, "__proto__" would name no entry at all: it
		// is left out aloud rather than lost without a word.
		if (parsed.success && parsed.data.id === key && key !== "__proto__")
			grants[key] = parsed.data;
		else bad.push([key, object(value)?.id]);
	}
	if (bad.length === 0) return { grants, problem: null };
	const node = document.get("grants");
	const first = isMap(node)
		? node.items.find(
				(item) =>
					String((item.key as { value?: unknown }).value) === bad[0]?.[0],
			)
		: undefined;
	const offset = (first?.key as { range?: [number] } | undefined)?.range?.[0];
	const at = offset === undefined ? null : where(offset);
	// A left-out entry that calls itself by another entry's id puts that one in
	// doubt too.
	if (
		bad.some(
			([key, claims]) =>
				typeof claims === "string" && claims !== key && claims in listed,
		)
	)
		return none("repeated", at);
	return {
		grants,
		problem: { kind: "entries", at, entries: bad.map(([key]) => key) },
	};
}

/** What is wrong, in mfw's words: it states a position and never the file's text. */
export function grantProblemSentence(problem: GrantFileProblem): string {
	const at = problem.at
		? ` (line ${problem.at.line}, column ${problem.at.column})`
		: "";
	switch (problem.kind) {
		case "unreadable":
			return "The secret grant file cannot be read, so no run gets a secret from it.";
		case "syntax":
			return `The secret grant file is not valid JSON${at}, so no run gets a secret from it.`;
		case "repeated":
			return `The secret grant file names something twice${at}, so which entry is meant is not known and no run gets a secret from it.`;
		case "shape":
			return 'The secret grant file does not have the form {"version": 1, "grants": {…}}, so no run gets a secret from it.';
		case "entries":
			return `${problem.entries.length} entry(ies) of the secret grant file are not valid${at} and grant nothing. The other entries work.`;
	}
}
