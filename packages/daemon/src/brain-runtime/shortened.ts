import { createHash } from "node:crypto";
import type { EditTaskPatch, TaskWithRefs } from "../task-service.ts";
import { criteriaOf, patchToEdit } from "./board-effects.ts";
import {
	AS_WRITTEN,
	CLIP,
	CLIP_ITEMS,
	clipText,
	HOST_CLIP_MARKS,
} from "./clip.ts";

/**
 * A read shortens what is long (`clip.ts`). A write made from that read must
 * not put the short copy where the long one was: the rest would be deleted
 * without anyone having meant to. So the HOST, whatever the model was told:
 *
 *  - never replaces a field that an acting read shortens. That is decided from
 *    what is stored at the time of the write (so it holds for a turn that
 *    remembers an earlier read, a held card approved later and a replay), and
 *    from what this turn's reads recorded;
 *  - takes edits of such a field only where they leave the unseen part alone:
 *    an append or prepend to the body, and for a list `add`, plus `remove` and
 *    `replace` of an entry that was shown whole, all applied to the STORED
 *    list. A title has no such edit;
 *  - never saves a value that carries one of its own marks.
 */

export type ShortField =
	| "title"
	| "body"
	| "spec"
	| "labels"
	| "owns"
	| "depends_on"
	| "acceptance"
	| "verification";

export interface Shortened {
	field: ShortField;
	unit: "characters" | "entries";
	/** How much is stored, and how much of it a read shows. */
	stored: number;
	shown: number;
	/** Entries that are listed but cut short, by their index. */
	cut?: number[];
}

/** The fields of a card a read can show; a field left out was not part of the read. */
export interface CardView {
	title?: string;
	body?: string;
	spec?: string | null;
	labels?: readonly string[];
	owns?: readonly string[];
	dependsOn?: readonly string[];
	criteria?: readonly unknown[];
	verification?: { checks?: readonly unknown[] } | null;
}

const same = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);

const wholeLabel = (s: unknown) =>
	clipText(s as string, CLIP.label) === (s as string);
const wholePath = (s: unknown) =>
	clipText(s as string, CLIP.path) === (s as string);
const wholeDeep = (v: unknown) => same(AS_WRITTEN.deep(v, CLIP.body), v);

type ListField =
	| "labels"
	| "owns"
	| "depends_on"
	| "acceptance"
	| "verification";

const LISTS: Record<
	ListField,
	{
		of: (c: CardView) => readonly unknown[] | undefined;
		/** Whether a read shows this entry as it is stored. */
		whole: (entry: unknown) => boolean;
	}
> = {
	labels: { of: (c) => c.labels, whole: wholeLabel },
	owns: { of: (c) => c.owns, whole: wholePath },
	depends_on: { of: (c) => c.dependsOn, whole: wholePath },
	acceptance: { of: (c) => c.criteria, whole: wholeDeep },
	verification: { of: (c) => c.verification?.checks, whole: wholeDeep },
};

const TEXTS = {
	title: CLIP.title,
	body: CLIP.body,
	spec: CLIP.body,
} as const;

/** Which of the given fields a read of this card shows shortened. */
export function shortenedFields(card: CardView): Shortened[] {
	const out: Shortened[] = [];
	for (const [field, cap] of Object.entries(TEXTS) as [
		keyof typeof TEXTS,
		number,
	][]) {
		const text = card[field];
		if (typeof text !== "string" || clipText(text, cap) === text) continue;
		out.push({
			field,
			unit: "characters",
			stored: Array.from(text).length,
			shown: cap,
		});
	}
	for (const [field, list] of Object.entries(LISTS) as [
		ListField,
		(typeof LISTS)[ListField],
	][]) {
		const entries = list.of(card);
		if (!entries) continue;
		const cut = entries
			.slice(0, CLIP_ITEMS)
			.flatMap((e, i) => (list.whole(e) ? [] : [i]));
		if (entries.length <= CLIP_ITEMS && cut.length === 0) continue;
		out.push({
			field,
			unit: "entries",
			stored: entries.length,
			shown: Math.min(entries.length, CLIP_ITEMS),
			...(cut.length ? { cut } : {}),
		});
	}
	return out;
}

/** What a read says about the fields it shortened, beside them. */
export const SHORTENED_NOTE =
	"Shown shortened: `shortened` says which fields, and what is stored. You cannot replace those fields. In update_task use body_append or body_prepend, or <list>_edit {add, remove: [index], replace: [{index, item}]} (acceptance_edit, checks_edit, labels_edit, owns_edit, depends_on_edit): they apply to what is stored, by 0-based index, and only to entries shown whole. A title cannot be edited in parts.";

/** What one turn was shown of one card's field. */
export interface SeenField {
	/** Set when that read shortened it. */
	shortened: Shortened | null;
	/** Of the stored value at the time of that read. */
	hash: string;
}
export type SeenCard = Map<ShortField, SeenField>;

const storedValue = (card: CardView, field: ShortField): unknown =>
	field in LISTS ? LISTS[field as ListField].of(card) : card[field as "title"];

const hashOf = (value: unknown) =>
	createHash("sha256")
		.update(JSON.stringify(value ?? null))
		.digest("hex");

/** Add one read of a card to what its turn has seen; a later read of a field replaces an earlier one. */
export function recordSeen(
	seen: SeenCard,
	card: CardView,
	shortened: readonly Shortened[],
): void {
	for (const field of [...Object.keys(TEXTS), ...Object.keys(LISTS)]) {
		const f = field as ShortField;
		const value = storedValue(card, f);
		if (value === undefined) continue;
		seen.set(f, {
			shortened: shortened.find((s) => s.field === f) ?? null,
			hash: hashOf(value),
		});
	}
}

export interface WriteRefusal {
	code:
		| "shortened_field"
		| "invalid_edit"
		| "list_changed"
		| "list_full"
		| "spec_unsupported";
	message: string;
	fix?: { kind: "ui"; text: string };
}

export class ShortenedWriteError extends Error {
	constructor(readonly refusal: WriteRefusal) {
		super(refusal.message);
		this.name = "ShortenedWriteError";
	}
}

const WHY =
	"That field was shown shortened, so I can't replace it; append or edit named items instead";

const EDIT_KEY: Record<ListField, string> = {
	labels: "labels_edit",
	owns: "owns_edit",
	depends_on: "depends_on_edit",
	acceptance: "acceptance_edit",
	verification: "checks_edit",
};

function howTo(field: ShortField): string {
	if (field === "body") return "Use patch.body_append or patch.body_prepend.";
	if (field in EDIT_KEY)
		return `Use patch.${EDIT_KEY[field as ListField]}: {add, remove: [index], replace: [{index, item}]}.`;
	return "It has no partial edit: leave it as it is, and ask the owner if it must change.";
}

const measure = (s: Shortened) =>
	`you were shown ${s.shown} of ${s.stored} ${s.unit}${s.cut ? `, and entries ${s.cut.slice(0, 10).join(", ")} cut short` : ""}`;

/** Why this field may not be replaced whole, or null. */
export function replaceRefusal(
	card: CardView,
	seen: SeenCard | undefined,
	field: ShortField,
	id: string,
): WriteRefusal | null {
	const why =
		shortenedFields(card).find((s) => s.field === field) ??
		seen?.get(field)?.shortened;
	if (!why) return null;
	return {
		code: "shortened_field",
		message: `${WHY} (${id} ${field}: ${measure(why)}). Nothing was changed.`,
		fix: { kind: "ui", text: howTo(field) },
	};
}

/** The first string anywhere in `value` that carries one of the host's own marks. */
function markedString(value: unknown): string | null {
	if (typeof value === "string")
		return HOST_CLIP_MARKS.some((m) => m.test(value)) ? value : null;
	if (!value || typeof value !== "object") return null;
	for (const v of Object.values(value)) {
		const found = markedString(v);
		if (found !== null) return found;
	}
	return null;
}

/** How many of the host's marks the strings in `value` carry. */
function markCount(value: unknown): number {
	if (typeof value === "string")
		return HOST_CLIP_MARKS.reduce(
			(n, m) =>
				n + [...value.matchAll(new RegExp(m.source, `${m.flags}g`))].length,
			0,
		);
	if (!value || typeof value !== "object") return 0;
	return Object.values(value).reduce((n: number, v) => n + markCount(v), 0);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === "object" && !Array.isArray(v);

/**
 * An `update_task` call without the values whose marks are the card's own
 * words: a field a read shows WHOLE, or an entry shown whole, may be rewritten
 * with as many marks as it already stores, and no more. What is left is what
 * `markRefusal` looks at. An append, a prepend and an added entry are new text,
 * so a mark in one is always refused.
 */
export function withoutStoredMarks(
	args: Record<string, unknown>,
	card: CardView,
): Record<string, unknown> {
	if (!isRecord(args.patch)) return args;
	const patch: Record<string, unknown> = { ...args.patch };
	const short = shortenedFields(card);
	for (const field of [
		"title",
		"body",
		...(Object.keys(LISTS) as ListField[]),
	] as ShortField[]) {
		if (patch[field] === undefined) continue;
		if (short.some((s) => s.field === field)) continue;
		// `verification` is written as the whole plan, and stored as one.
		const value =
			field === "verification" ? card.verification : storedValue(card, field);
		if (markCount(patch[field]) <= markCount(value)) delete patch[field];
	}
	for (const [field, key] of Object.entries(EDIT_KEY) as [
		ListField,
		string,
	][]) {
		const edit = patch[key];
		if (!isRecord(edit) || !Array.isArray(edit.replace)) continue;
		const stored = LISTS[field].of(card) ?? [];
		patch[key] = {
			...edit,
			replace: edit.replace.filter((r: unknown) => {
				if (!isRecord(r) || typeof r.index !== "number") return true;
				const old = stored[r.index];
				return !(
					old !== undefined &&
					LISTS[field].whole(old) &&
					markCount(r.item) <= markCount(old)
				);
			}),
		};
	}
	return { ...args, patch };
}

/** The refusal for a call that would save a mark the host puts where it cut. */
export function markRefusal(
	args: Record<string, unknown>,
): WriteRefusal | null {
	const { rationale: _r, alternatives: _a, confidence: _c, ...rest } = args;
	if (markedString(rest) === null) return null;
	return {
		code: "shortened_field",
		message:
			"A value carries the mark mfw puts where it shortened a read ('… [clipped]', '… [title clipped]' or '… N more'). That mark is never saved, because the text behind it would be lost. Nothing was changed.",
		fix: {
			kind: "ui",
			text: "Do not copy shortened text. To change a long field, append to it or edit named entries.",
		},
	};
}

/**
 * Whether `value` is the stored text cut short and ended with an ellipsis, as
 * the wake digest cuts the values it quotes (`digest.ts`), where no read of the
 * card shortened anything.
 */
function isCutCopy(value: unknown, stored: string): boolean {
	if (typeof value !== "string" || value === stored) return false;
	if (!value.endsWith("…")) return false;
	const head = value.slice(0, -1);
	return (
		head.length > 0 && stored.length > head.length && stored.startsWith(head)
	);
}

interface ListEdit<T> {
	add?: T[];
	remove?: number[];
	replace?: { index: number; item: T }[];
}

function editList<T>(
	card: CardView,
	seen: SeenCard | undefined,
	id: string,
	field: ListField,
	edit: ListEdit<unknown>,
	/** An added entry, or one that takes a stored entry's place. */
	build: (item: unknown, old: T | null) => T,
): T[] {
	const list = LISTS[field];
	const stored = (list.of(card) ?? []) as readonly T[];
	const removed = edit.remove ?? [];
	const replaced = edit.replace ?? [];
	const named = [...removed, ...replaced.map((r) => r.index)];
	const key = `patch.${EDIT_KEY[field]}`;
	const refuse = (refusal: WriteRefusal): never => {
		throw new ShortenedWriteError(refusal);
	};
	if (named.length > 0) {
		const read = seen?.get(field);
		if (read && read.hash !== hashOf(list.of(card)))
			refuse({
				code: "list_changed",
				message: `${key}: ${id}'s ${field} changed since you read it, so its indexes may name other entries. Nothing was changed.`,
				fix: { kind: "ui", text: "Read the task again, then edit by index." },
			});
	}
	if (new Set(named).size !== named.length)
		refuse({
			code: "invalid_edit",
			message: `${key}: names the same entry twice`,
		});
	for (const i of named) {
		if (i >= stored.length)
			refuse({
				code: "invalid_edit",
				message: `${key}: there is no entry ${i}; ${id} has ${stored.length}, counted from 0`,
			});
		if (i >= CLIP_ITEMS || !list.whole(stored[i]))
			refuse({
				code: "shortened_field",
				message: `That entry was not shown whole, so I can't replace or remove it (${id} ${field} entry ${i}). Nothing was changed.`,
				fix: {
					kind: "ui",
					text: "Edit only entries shown whole, or add a new one; ask the owner about the others.",
				},
			});
	}
	const kept = stored.flatMap((old, i) => {
		if (removed.includes(i)) return [];
		const swap = replaced.find((r) => r.index === i);
		return [swap ? build(swap.item, old) : old];
	});
	const out = [...kept, ...(edit.add ?? []).map((item) => build(item, null))];
	// A list already past its limit may still be edited, as long as it does not grow.
	const limit = LIST_LIMIT[field];
	if (out.length > stored.length && out.length > limit)
		refuse({
			code: "list_full",
			message: `${key}: ${id}'s ${field} would hold ${out.length} entries, and an edit may make it at most ${limit}. Nothing was changed.`,
			fix: {
				kind: "ui",
				text: "Remove or replace entries in the same edit, or ask the owner to trim the list.",
			},
		});
	return out;
}

/** The most entries an edit may grow each list to: what a whole replacement takes (`owns`, `depends_on`), else what a read shows. */
const LIST_LIMIT: Record<ListField, number> = {
	owns: 50,
	depends_on: 50,
	labels: CLIP_ITEMS,
	acceptance: CLIP_ITEMS,
	verification: CLIP_ITEMS,
};

const PARA = "\n\n";

/** `first` and `second` as two paragraphs, neither of them changed. */
function joined(first: string, second: string): string {
	if (!first) return second;
	if (!second) return first;
	const breaks =
		(/\n*$/.exec(first)?.[0].length ?? 0) +
		(/^\n*/.exec(second)?.[0].length ?? 0);
	return `${first}${PARA.slice(Math.min(breaks, PARA.length))}${second}`;
}

const WHOLE_AND_EDIT: [string, string[]][] = [
	["body", ["body_append", "body_prepend"]],
	["labels", ["labels_edit"]],
	["owns", ["owns_edit"]],
	["depends_on", ["depends_on_edit"]],
	["acceptance", ["acceptance_edit"]],
	["verification", ["checks_edit"]],
];

/**
 * An `update_task` patch against the card as it is stored: the edit the daemon
 * would make, or why it may not be made. The validator and the effect both use
 * it, so what is checked is what is written.
 */
export function resolveUpdate(
	card: TaskWithRefs,
	patch: Record<string, unknown>,
	seen?: SeenCard,
): { ok: true; edit: EditTaskPatch } | { ok: false; refusal: WriteRefusal } {
	const view: CardView = card;
	// The spec is a file of its own that an edit does not write: saying "applied" would be untrue.
	if (patch.spec !== undefined)
		return {
			ok: false,
			refusal: {
				code: "spec_unsupported",
				message:
					"patch.spec: update_task cannot change a card's spec. Nothing was changed.",
				fix: {
					kind: "ui",
					text: "Put the text in the card's body with patch.body_append, or ask the owner to edit the spec.",
				},
			},
		};
	for (const [whole, edits] of WHOLE_AND_EDIT) {
		const other = edits.find((k) => patch[k] !== undefined);
		if (patch[whole] !== undefined && other)
			return {
				ok: false,
				refusal: {
					code: "invalid_edit",
					message: `patch.${whole} and patch.${other} cannot both be given`,
				},
			};
	}
	for (const field of [
		"title",
		"body",
		"labels",
		"owns",
		"depends_on",
		"acceptance",
		"verification",
	] as const) {
		if (patch[field] === undefined) continue;
		const refusal = replaceRefusal(view, seen, field, card.id);
		if (refusal) return { ok: false, refusal };
	}
	for (const field of ["title", "body"] as const) {
		if (isCutCopy(patch[field], card[field]))
			return {
				ok: false,
				refusal: {
					code: "shortened_field",
					message: `patch.${field} is the start of what ${card.id} stores, ending in '…': a shortened copy, so I can't replace the ${field} with it. Nothing was changed.`,
					fix: { kind: "ui", text: howTo(field) },
				},
			};
	}
	const edit = patchToEdit(patch);
	try {
		const append = patch.body_append as string | undefined;
		const prepend = patch.body_prepend as string | undefined;
		if (append !== undefined || prepend !== undefined)
			edit.body = joined(joined(prepend ?? "", card.body), append ?? "");
		const listEdit = (key: string) =>
			patch[key] as ListEdit<unknown> | undefined;
		const strings = (field: "labels" | "owns" | "depends_on") => {
			const e = listEdit(EDIT_KEY[field]);
			return e
				? editList<string>(view, seen, card.id, field, e, (s) => s as string)
				: undefined;
		};
		const labels = strings("labels");
		if (labels) edit.labels = labels;
		const owns = strings("owns");
		if (owns) edit.owns = owns;
		const dependsOn = strings("depends_on");
		if (dependsOn) edit.dependsOn = dependsOn;
		const acceptance = listEdit("acceptance_edit");
		if (acceptance)
			edit.criteria = editList<{
				id?: string;
				text: string;
				checked: boolean;
			}>(view, seen, card.id, "acceptance", acceptance, (item, old) => {
				const r = item as Record<string, unknown>;
				const made = criteriaOf([r])?.[0] ?? { text: "", checked: false };
				// A reworded entry stays that entry, ticked or not unless the call says.
				return old
					? {
							...old,
							text: made.text,
							checked:
								r.done === undefined && r.checked === undefined
									? old.checked
									: made.checked,
						}
					: made;
			});
		const checks = listEdit("checks_edit");
		if (checks)
			edit.verification = {
				verifier: card.verification?.verifier ?? "deterministic",
				checks: editList(
					view,
					seen,
					card.id,
					"verification",
					checks,
					(item) => item,
				),
			} as EditTaskPatch["verification"];
	} catch (e) {
		if (e instanceof ShortenedWriteError)
			return { ok: false, refusal: e.refusal };
		throw e;
	}
	return { ok: true, edit };
}
