import type { ProjectDb } from "@mfw/db/client";
import { engineKv, events } from "@mfw/db/schema";
import { and, desc, eq, gt, gte, inArray, or, sql } from "drizzle-orm";
import type { GuardedWord } from "../claims.ts";
import { HostEvidence } from "../claims.ts";
import { loadHostEvidence } from "../claims-evidence.ts";
import { classifyEvent } from "../history.ts";
import { OWNER_SEEN_KEY, readOwnerSeen } from "./glance.ts";
import { Builder, numberWord } from "./narration.ts";
import { PLAIN } from "./plain-errors.ts";
import { sanitizeData } from "./quote-data.ts";
import {
	type Moment,
	type MomentKind,
	type Narration,
	type Seen,
	SINCE_LIMIT_DEFAULT,
	SINCE_LIMIT_MAX,
	type Since,
	type Span,
	sinceSchema,
} from "./types.ts";

/**
 * "Since you left" (LEAD-PLAN 3.9): what the audit stream recorded after the
 * owner's seen cursor, folded into a short story of moments.
 *
 *  - Routine events are dropped (`history.ts` NOISE and `classifyEvent`, the
 *    same rules the digest folds with). Events of one kind within one hour
 *    become one moment, so a busy night is a few lines, not a hundred.
 *  - Every sentence is the host's. The claim class of each span is chosen by
 *    the template here; a task title is only ever the text of a label span (a
 *    quoted, sanitised, capped name) and is never read back as anything.
 *  - What the lead did (`brain.action` applied) is told as a host fact ("I
 *    started an agent"): the host recorded that it happened. Why it did it is
 *    the lead's own word and is not told here.
 *  - The page is capped (`limit`, at most 60 moments, newest page first) and
 *    says how many older moments it left out. The read itself is capped too.
 *  - Deterministic: the same events, titles and zone give the same story.
 *
 * `markOwnerSeen` is the one write: the cursor only ever moves forward.
 */

/** With no cursor the story is "this week"; with one, nothing older than this either. */
export const SINCE_WINDOW_MS = 7 * 86_400_000;
/** Events read for one story. A flood older than this is "capped", not silently dropped. */
export const SINCE_READ_CAP = 5_000;
/** Labels named in one sentence before "and N more". */
const NAMED_MAX = 3;

/** The brain's own memory and nudges: not something the owner needs told. */
const QUIET_TOOLS = new Set(["set_plan", "note", "sleep", "notify_human"]);

/** What the lead did, in the lead's own words (host-written; unknown tools are not listed). */
const BRAIN_SENTENCE: Record<string, string> = {
	create_tasks: "I added tasks to the board",
	update_task: "I updated a task",
	reparent: "I moved a task under another",
	split_task: "I split a task in two",
	merge_tasks: "I combined tasks",
	set_status: "I changed a task's status",
	answer_question: "I answered an agent's question",
	spawn: "I started an agent",
	spawn_attempts: "I started several attempts side by side",
	select_winner: "I picked a winning attempt",
	request_review: "I asked for a review",
	steer: "I steered an agent",
	stop: "I stopped a run",
	pause: "I put myself on hold",
	resume: "I carried on",
	set_budget: "I changed a budget",
};

/** The slice of a project's services the story reads, so a test can supply it. */
export interface SinceSource {
	name: string;
	/** The branch the project's work lands on, for the sentences that name it. */
	integrationBranch: string;
	handle: { db: ProjectDb };
	tasks: { titles(ids: Iterable<string>): Map<string, string> };
	events: { latestSeq(): Promise<number> };
}

export interface SinceInput {
	now: number;
	limit?: number;
	/** Only moments whose `seq` is below this: the next older page. */
	before?: number;
	/** The caller's zone, minutes east of UTC, for the hour a moment falls in. */
	tzOffsetMin?: number;
}

/** One event as the fold reads it. */
export interface SinceEvent {
	seq: number;
	ts: number;
	type: string;
	taskId?: string | null;
	payload: unknown;
}

export interface Group {
	key: string;
	kind: MomentKind;
	tool: string | null;
	seq: number;
	at: number;
	until: number;
	hour: number;
	count: number;
	taskIds: string[];
	/** The host sentence every event of the group carries, else null. */
	detail: string | null;
	/** The branch a landing's merge record names; null for any other kind. */
	target: string | null;
}

/** The start (ms) of the hour `ts` falls in, in a zone `offsetMin` minutes east of UTC. */
export function hourOf(ts: number, offsetMin: number): number {
	const shift = offsetMin * 60_000;
	return Math.floor((ts + shift) / 3_600_000) * 3_600_000 - shift;
}

/**
 * Pure: events (any order) to groups, one per hour and kind (and per tool, for
 * the lead's actions), in the order their first event happened. Counts are
 * tasks where the events name tasks (a task is told once however often it
 * moved), else events.
 */
export function foldMoments(
	rows: readonly SinceEvent[],
	offsetMin = 0,
): Group[] {
	const groups = new Map<string, Group>();
	const counted = new Map<string, number>();
	for (const e of [...rows].sort((a, b) => a.seq - b.seq)) {
		let kind: MomentKind;
		let tool: string | null = null;
		let taskId = e.taskId ?? undefined;
		let detail: string | null = null;
		let target: string | null = null;
		if (e.type === "brain.action") {
			const p = (e.payload ?? {}) as { tool?: unknown; status?: unknown };
			if (p.status !== "applied" || typeof p.tool !== "string") continue;
			if (QUIET_TOOLS.has(p.tool) || !(p.tool in BRAIN_SENTENCE)) continue;
			kind = "brain_action";
			tool = p.tool;
		} else {
			const c = classifyEvent(e);
			if (!c) continue;
			kind = c.kind;
			if (kind === "landing_cancelled") detail = c.detail ?? null;
			if (kind === "merged") {
				const named = (e.payload as { target?: unknown } | null)?.target;
				target = typeof named === "string" ? named : null;
			}
			// A failed run is told with its task when it has one; the digest's rule does not name it.
			if (kind !== "failed") taskId = c.taskId;
		}
		const hour = hourOf(e.ts, offsetMin);
		// Landings on different branches are told apart: one line names one branch.
		const key = `${hour}|${kind}|${tool ?? ""}|${target ?? ""}`;
		let g = groups.get(key);
		if (!g) {
			g = {
				key,
				kind,
				tool,
				seq: e.seq,
				at: e.ts,
				until: e.ts,
				hour,
				count: 0,
				taskIds: [],
				detail,
				target,
			};
			groups.set(key, g);
		}
		if (g.detail !== detail) g.detail = null;
		g.until = Math.max(g.until, e.ts);
		g.at = Math.min(g.at, e.ts);
		counted.set(key, (counted.get(key) ?? 0) + 1);
		if (taskId && !g.taskIds.includes(taskId)) g.taskIds.push(taskId);
	}
	for (const g of groups.values()) {
		const events = counted.get(g.key) ?? 1;
		// Task-scoped kinds count tasks; a failed run, a question or an action counts events.
		const byTask =
			g.taskIds.length > 0 &&
			(g.kind === "created" ||
				g.kind === "merged" ||
				g.kind === "done" ||
				g.kind === "blocked" ||
				g.kind === "review");
		g.count = byTask ? g.taskIds.length : events;
	}
	return [...groups.values()].sort((a, b) => a.seq - b.seq);
}

/** A branch name longer than this is cut in a sentence. */
const BRANCH_LABEL_MAX = 60;

/** The branch as data in quotation marks, or no name at all. */
function branchSpans(b: Builder, branch: unknown, first = false): Span[] {
	const name = sanitizeData(branch, BRANCH_LABEL_MAX);
	return name
		? [b.plain("“"), b.label(name), b.plain("”")]
		: [b.plain(first ? "The target branch" : "the target branch")];
}

const capFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const tasksWord = (n: number) => (n === 1 ? "task" : "tasks");

/** Up to three labels in quotation marks, then "and N more". Quote marks carry no class (connecting words). */
function nameSpans(
	b: Builder,
	ids: readonly string[],
	titles: ReadonlyMap<string, string>,
): Span[] {
	const out: Span[] = [];
	const shown = ids.slice(0, NAMED_MAX);
	shown.forEach((id, i) => {
		const sep =
			i === 0
				? ""
				: i === shown.length - 1 && ids.length === shown.length
					? " and "
					: ", ";
		if (sep) out.push(b.plain(sep));
		out.push(...b.quoted(titles.get(id) ?? "", `task:${id}`, false));
	});
	const more = ids.length - shown.length;
	if (more > 0) out.push(b.plain(` and ${numberWord(more)} more`));
	return out;
}

/** One moment's sentence. Every word outside a label span is a template's. */
export function momentSpans(
	b: Builder,
	g: Pick<Group, "kind" | "tool" | "count" | "taskIds"> &
		Partial<Pick<Group, "detail" | "target">>,
	titles: ReadonlyMap<string, string>,
	/** The project's own landing branch. */
	branch: string | null = null,
): Span[] {
	const { kind, count: n, taskIds: ids } = g;
	const one = ids.length === 1 ? ids[0] : undefined;
	/**
	 * "“T” <rest>." for one task; "Three tasks <rest>: “A”, “B” and “C”." for
	 * several. `word` is the reserved word of `rest`, which the records behind
	 * this kind of moment establish.
	 */
	const taskLine = (
		rest: string,
		plural: string,
		...word: GuardedWord[]
	): Span[] =>
		n === 1 && one !== undefined
			? [
					...b.quoted(titles.get(one) ?? "", `task:${one}`, true),
					b.recorded(` ${rest}`, ...word),
					b.plain("."),
				]
			: [
					b.recorded(
						`${capFirst(numberWord(n))} ${tasksWord(n)} ${plural}`,
						...word,
					),
					...(ids.length > 0
						? [b.plain(": "), ...nameSpans(b, ids, titles)]
						: []),
					b.plain("."),
				];
	switch (kind) {
		case "merged": {
			const on = branchSpans(b, g.target);
			return n === 1 && one !== undefined
				? [
						...b.quoted(titles.get(one) ?? "", `task:${one}`, true),
						b.recorded(" landed on ", "landed"),
						...on,
						b.plain("."),
					]
				: [
						b.recorded(
							`${capFirst(numberWord(n))} ${tasksWord(n)} landed on `,
							"landed",
						),
						...on,
						...(ids.length > 0
							? [b.plain(": "), ...nameSpans(b, ids, titles)]
							: []),
						b.plain("."),
					];
		}
		case "done":
			return taskLine(
				"was marked finished",
				"were marked finished",
				"finished",
			);
		case "review":
			return taskLine("went to review", "went to review");
		case "blocked":
			return taskLine("got blocked", "got blocked");
		case "created":
			return n === 1 && one !== undefined
				? [
						b.host("A task was added: "),
						...b.quoted(titles.get(one) ?? "", `task:${one}`),
						b.plain("."),
					]
				: [
						b.host(`${capFirst(numberWord(n))} tasks were added`),
						...(ids.length > 0
							? [b.plain(": "), ...nameSpans(b, ids, titles)]
							: []),
						b.plain("."),
					];
		case "failed":
			if (n === 1)
				return one !== undefined
					? [
							b.host("A run on "),
							...b.quoted(titles.get(one) ?? "", `task:${one}`, true),
							b.host(" failed"),
							b.plain("."),
						]
					: [b.host("A run failed"), b.plain(".")];
			return [
				b.host(`${capFirst(numberWord(n))} runs failed`),
				...(ids.length > 0
					? [b.plain(": "), ...nameSpans(b, ids, titles)]
					: []),
				b.plain("."),
			];
		case "clarify":
			return [
				b.host(
					n === 1
						? "An agent asked a question"
						: `${capFirst(numberWord(n))} questions were raised`,
				),
				b.plain("."),
			];
		case "landing_cancelled":
			return n === 1 && one !== undefined
				? [
						b.host((g.detail ?? PLAIN.cancelledUnknown).replace(/\.$/, "")),
						b.plain(": "),
						...b.quoted(titles.get(one) ?? "", `task:${one}`, false),
						b.plain("."),
					]
				: [
						b.host(`${capFirst(numberWord(n))} landings were cancelled`),
						...(ids.length > 0
							? [b.plain(": "), ...nameSpans(b, ids, titles)]
							: []),
						b.plain("."),
					];
		case "moved_while_landing":
			return taskLine(
				"was moved while its work was landing, so it is closed",
				"were moved while their work was landing, so they are closed",
			);
		case "main_red":
			return [
				...branchSpans(b, branch, true),
				b.host(" went red"),
				b.plain(", so merges were on hold."),
			];
		case "rate_limited":
			return [
				b.host(
					n === 1
						? "Dispatch was held by a rate limit"
						: `Dispatch was held by a rate limit ${numberWord(n)} times`,
				),
				b.plain("."),
			];
		case "brain_action": {
			const base = BRAIN_SENTENCE[g.tool ?? ""] ?? "I took an action";
			return [
				b.host(base),
				...(one !== undefined && n === 1
					? [
							b.plain(" on "),
							...b.quoted(titles.get(one) ?? "", `task:${one}`, false),
						]
					: []),
				...(n > 1 ? [b.plain(`, ${numberWord(n)} times`)] : []),
				b.plain("."),
			];
		}
	}
}

/** Most pressing first, for the summary. */
const SUMMARY_ORDER: readonly MomentKind[] = [
	"main_red",
	"landing_cancelled",
	"moved_while_landing",
	"failed",
	"blocked",
	"review",
	"merged",
	"done",
	"created",
	"clarify",
	"rate_limited",
	"brain_action",
];

const SUMMARY_CLAUSE: Record<MomentKind, (n: number) => string> = {
	// The branch is named in front of it, as data.
	main_red: () => " went red",
	failed: (n) => `${numberWord(n)} ${n === 1 ? "run" : "runs"} failed`,
	blocked: (n) => `${numberWord(n)} got blocked`,
	review: (n) => `${numberWord(n)} went to review`,
	merged: (n) => `${numberWord(n)} ${tasksWord(n)} landed`,
	done: (n) => `${numberWord(n)} ${tasksWord(n)} marked finished`,
	created: (n) => `${numberWord(n)} ${tasksWord(n)} added`,
	clarify: (n) =>
		`${numberWord(n)} ${n === 1 ? "question" : "questions"} raised`,
	rate_limited: () => "dispatch was held",
	landing_cancelled: (n) =>
		`${numberWord(n)} ${n === 1 ? "landing" : "landings"} cancelled`,
	moved_while_landing: (n) =>
		`${numberWord(n)} ${tasksWord(n)} moved while landing`,
	brain_action: (n) => `I acted ${numberWord(n)} ${n === 1 ? "time" : "times"}`,
};

/** The reserved word a summary clause says, from the records of that kind. */
const SUMMARY_WORD: Partial<Record<MomentKind, GuardedWord>> = {
	merged: "landed",
	done: "finished",
};

/** The one line above the story: counts of what the host recorded, or the empty line. */
export function summarize(
	b: Builder,
	groups: readonly Pick<Group, "kind" | "count">[],
	anchored: boolean,
	branch: string | null = null,
): Narration {
	if (groups.length === 0)
		return {
			spans: [
				b.plain(
					anchored ? "Nothing since you left." : "Nothing in the last week.",
				),
			],
			tone: "quiet",
			overrides: [],
		};
	const total = new Map<MomentKind, number>();
	for (const g of groups) total.set(g.kind, (total.get(g.kind) ?? 0) + g.count);
	const kinds = SUMMARY_ORDER.filter((k) => total.has(k));
	const shown = kinds.slice(0, 3);
	const spans: Span[] = [
		b.plain(anchored ? "Since you last looked: " : "This week: "),
	];
	shown.forEach((k, i) => {
		if (i > 0)
			spans.push(
				b.plain(
					i === shown.length - 1 && kinds.length === shown.length
						? " and "
						: ", ",
				),
			);
		const word = SUMMARY_WORD[k];
		if (k === "main_red") spans.push(...branchSpans(b, branch));
		spans.push(
			b.recorded(SUMMARY_CLAUSE[k](total.get(k) ?? 1), ...(word ? [word] : [])),
		);
	});
	if (kinds.length > shown.length) spans.push(b.plain(", and more"));
	spans.push(b.plain("."));
	const attention = total.has("main_red") || total.has("failed");
	return { spans, tone: attention ? "attention" : "calm", overrides: [] };
}

/** `lead.since`. */
export async function collectSince(
	src: SinceSource,
	input: SinceInput,
): Promise<Since> {
	const db = src.handle.db;
	const limit = Math.min(
		Math.max(Math.trunc(input.limit ?? SINCE_LIMIT_DEFAULT), 1),
		SINCE_LIMIT_MAX,
	);
	const [seen, latestSeq] = await Promise.all([
		readOwnerSeen(db),
		src.events.latestSeq(),
	]);
	const anchored = seen.seq > 0;
	const to = sql`json_extract(${events.payload}, '$.to')`;
	const rows = await db
		.select({
			seq: events.seq,
			ts: events.ts,
			type: events.type,
			taskId: events.taskId,
			payload: events.payload,
		})
		.from(events)
		.where(
			and(
				gt(events.seq, seen.seq),
				gte(events.ts, new Date(input.now - SINCE_WINDOW_MS)),
				or(
					inArray(events.type, [
						"task.created",
						"merge.completed",
						"merge.cancelled",
						"merge.moved_while_landing",
						"main.red",
						"rate_limit.hit",
						"clarify.raised",
					]),
					and(
						eq(events.type, "task.status_changed"),
						inArray(to, ["done", "blocked", "review"]),
					),
					and(
						eq(events.type, "run.state_changed"),
						inArray(to, ["failed", "finalize_error"]),
					),
					and(
						eq(events.type, "brain.action"),
						sql`json_extract(${events.payload}, '$.status') = 'applied'`,
					),
				),
			),
		)
		// Newest first, so a flood loses its oldest end, never its newest.
		.orderBy(desc(events.seq))
		.limit(SINCE_READ_CAP + 1);
	const capped = rows.length > SINCE_READ_CAP;
	const groups = foldMoments(
		rows.slice(0, SINCE_READ_CAP).map((r) => ({ ...r, ts: r.ts.getTime() })),
		input.tzOffsetMin ?? 0,
	);

	const eligible =
		input.before === undefined
			? groups
			: groups.filter((g) => g.seq < (input.before as number));
	const page = eligible.slice(Math.max(0, eligible.length - limit));
	const notShown = eligible.length - page.length;

	const ids = [...new Set(page.flatMap((g) => g.taskIds))];
	const titles =
		ids.length > 0 ? src.tasks.titles(ids) : new Map<string, string>();
	const evidence = await loadHostEvidence(db, [], []).catch(() =>
		HostEvidence.empty(),
	);
	const b = new Builder(evidence);

	const moments: Moment[] = page.map((g) => ({
		seq: g.seq,
		at: g.at,
		until: g.until,
		hour: g.hour,
		kind: g.kind,
		count: g.count,
		spans: momentSpans(b, g, titles, src.integrationBranch),
	}));
	return sinceSchema.parse({
		asOf: input.now,
		sinceSeq: seen.seq,
		latestSeq,
		cursorAt: seen.at,
		anchored,
		// The summary counts the whole story, not only this page.
		summary: summarize(b, groups, anchored, src.integrationBranch),
		moments,
		notShown,
		nextBefore: notShown > 0 ? (page[0]?.seq ?? null) : null,
		capped,
	});
}

/** `lead.seen`. */
export async function readSeen(src: SinceSource): Promise<Seen> {
	const [seen, latestSeq] = await Promise.all([
		readOwnerSeen(src.handle.db),
		src.events.latestSeq(),
	]);
	return { seq: seen.seq, at: seen.at, latestSeq };
}

export class SeenBeyondLatestError extends Error {
	override readonly name = "SeenBeyondLatestError";
	constructor(
		readonly seq: number,
		readonly latestSeq: number,
	) {
		super(`seq ${seq} is beyond the latest event, ${latestSeq}`);
	}
}

/**
 * Move the owner's cursor to `seq`. It never moves backwards: the write is one
 * statement that replaces the row only when the stored cursor is at or below
 * the new one (an unreadable stored value counts as 0), so two devices racing
 * cannot lose a later mark to an earlier one. A `seq` past the newest event is
 * refused (`SeenBeyondLatestError`): the owner cannot have seen what has not
 * happened, and a cursor ahead of the log would hide the next events.
 * A lower mark changes nothing, the time included. An equal mark keeps the
 * cursor and refreshes the time (the owner looked again). `seq` 0 is a no-op.
 */
export async function markOwnerSeen(
	src: SinceSource,
	seq: number,
	now: number,
): Promise<{ seq: number; at: number | null; moved: boolean }> {
	const db = src.handle.db;
	const latestSeq = await src.events.latestSeq();
	if (!Number.isInteger(seq) || seq < 0)
		throw new RangeError("seq must be a whole number, 0 or more");
	if (seq > latestSeq) throw new SeenBeyondLatestError(seq, latestSeq);
	const before = await readOwnerSeen(db);
	if (seq === 0) return { seq: before.seq, at: before.at, moved: false };
	const stored = sql`CASE WHEN json_type(${engineKv.value}, '$.seq') = 'integer' THEN json_extract(${engineKv.value}, '$.seq') ELSE 0 END`;
	await db
		.insert(engineKv)
		.values({ key: OWNER_SEEN_KEY, value: { seq }, updatedAt: new Date(now) })
		.onConflictDoUpdate({
			target: engineKv.key,
			set: { value: { seq }, updatedAt: new Date(now) },
			setWhere: sql`${stored} <= ${seq}`,
		});
	const after = await readOwnerSeen(db);
	return { seq: after.seq, at: after.at, moved: after.seq > before.seq };
}
