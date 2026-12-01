import type { ProjectDb } from "@mfw/db/client";
import { events, runs } from "@mfw/db/schema";
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { parseAgentEvents } from "../agents/events.ts";
import { brainIntents } from "../brain-view.ts";
import { HostEvidence } from "../claims.ts";
import { loadHostEvidence } from "../claims-evidence.ts";
import type { InboxItem } from "../inbox.ts";
import { blockedLandings } from "../landing-block.ts";
import { isCancelCause } from "../merge-approval.ts";
import { FILED_BY } from "../new-check-task.ts";
import type { RunListFilter } from "../run-registry.ts";
import type { TaskRecord } from "../tasks/index.ts";
import type { PlanRun } from "./plan.ts";
import { failedTasks } from "./plan-source.ts";
import { reviewWaits } from "./review-waits.ts";
import {
	buildBody,
	buildTask,
	type TaskHistoryInput,
	type TaskRunInput,
	type TaskStepInput,
} from "./task.ts";
import {
	type DeskTask,
	deskTaskSchema,
	TASK_HISTORY_DEFAULT,
	TASK_HISTORY_MAX,
	TASK_RUNS_DEFAULT,
	TASK_RUNS_MAX,
	TASK_STEPS_MAX,
	type TaskBody,
	taskBodySchema,
} from "./types.ts";

/** What the card's history list is made of. */
const HISTORY_EVENTS = [
	"task.created",
	"task.status_changed",
	"merge.cancelled",
	"merge.moved_while_landing",
] as const;

/**
 * The readers behind `lead.task` and `lead.taskBody`. One indexed read per
 * source: the task index (in memory), the live runs, this card's run rows and
 * events, and the tail of the newest live run's transcript. No other card's
 * body or run is read.
 */

const LIVE_STATES: NonNullable<RunListFilter["states"]> = [
	"starting",
	"running",
	"ended",
	"finalizing",
	"merging",
];
/** The tail of a transcript read for the steps: enough for six tool calls, never the whole file. */
const TAIL_BYTES = 256 * 1024;

export interface TaskSource {
	name: string;
	handle: { db: ProjectDb };
	tasks: {
		store: {
			get(id: string): TaskRecord | undefined;
			list(): readonly TaskRecord[];
		};
		getSpec(id: string): Promise<{ body: string; exists: boolean } | null>;
	};
	registry: {
		list(q: RunListFilter): Promise<
			{
				id: string;
				taskId: string | null;
				state: string;
				activity: string | null;
				activityDetail: unknown;
				label: string;
				model: string;
				startedAt: Date | number;
				usageLive?: Record<string, number> | null;
			}[]
		>;
		readOutput(
			runId: string,
			file: "events.jsonl" | "raw.log",
			offset?: number,
		): Promise<{ chunk: string; size: number; complete: boolean }>;
	};
}

export interface TaskQuery {
	id: string;
	historyLimit?: number | undefined;
	runsLimit?: number | undefined;
}

const clampTo = (n: number | undefined, dflt: number, max: number): number =>
	Math.min(Math.max(Math.trunc(n ?? dflt), 1), max);

const str = (v: unknown): string | null =>
	typeof v === "string" && v !== "" ? v : null;

const num = (v: unknown): number | null =>
	typeof v === "number" && Number.isFinite(v) ? v : null;

/**
 * Who a `task.created` event says made the card. Only a card the owner made
 * through mfw is theirs: of any other that says nothing, nobody is named.
 */
function creatorOf(p: Record<string, unknown>): string | null {
	const key = str(p.createdBy);
	if (key?.startsWith("brain:")) return "brain";
	// The host's own filing.
	if (key?.startsWith(FILED_BY)) return "scheduler";
	return str(p.source) === "human" ? "human" : null;
}

/** One line of what a tool call was given: the field a person would read first, else the start of its JSON. */
function describeInput(input: unknown): string {
	if (typeof input === "string") return input;
	if (input && typeof input === "object") {
		const o = input as Record<string, unknown>;
		for (const k of [
			"command",
			"cmd",
			"file_path",
			"path",
			"pattern",
			"query",
			"url",
			"description",
		]) {
			const v = o[k];
			if (typeof v === "string" && v !== "") return v;
			if (Array.isArray(v) && v.every((x) => typeof x === "string"))
				return v.join(" ");
		}
		try {
			return JSON.stringify(input).slice(0, 400);
		} catch {
			return "";
		}
	}
	return "";
}

/** The last `n` tool calls of a transcript chunk, oldest first, each with its result when it has one. */
export function stepsOf(chunk: string, n = TASK_STEPS_MAX): TaskStepInput[] {
	const evs = parseAgentEvents(chunk);
	const results = new Map<string, boolean>();
	for (const e of evs) if (e.type === "tool_result") results.set(e.id, e.ok);
	const calls: TaskStepInput[] = [];
	for (const e of evs) {
		if (e.type !== "tool_call") continue;
		const at = Date.parse(e.ts);
		calls.push({
			at: Number.isFinite(at) ? at : null,
			name: e.name,
			detail: describeInput(e.input).slice(0, 400),
			ok: results.has(e.id) ? (results.get(e.id) ?? null) : null,
		});
	}
	return calls.slice(-n);
}

async function stepsFor(
	src: TaskSource,
	runId: string,
): Promise<TaskStepInput[]> {
	try {
		const probe = await src.registry.readOutput(
			runId,
			"events.jsonl",
			Number.MAX_SAFE_INTEGER,
		);
		const from = Math.max(0, probe.size - TAIL_BYTES);
		const { chunk } = await src.registry.readOutput(
			runId,
			"events.jsonl",
			from,
		);
		// A tail starts mid-line: drop the torn first line.
		const text = from > 0 ? chunk.slice(chunk.indexOf("\n") + 1) : chunk;
		return stepsOf(text);
	} catch {
		// A pruned run has no transcript: no steps, and nothing is invented.
		return [];
	}
}

/** Everything `lead.task` shows, or null when no card has this id. */
export async function collectTask(
	src: TaskSource,
	input: TaskQuery,
	items: readonly InboxItem[],
	now: number,
): Promise<DeskTask | null> {
	const rec = src.tasks.store.get(input.id);
	if (!rec) return null;
	const db = src.handle.db;
	const historyLimit = clampTo(
		input.historyLimit,
		TASK_HISTORY_DEFAULT,
		TASK_HISTORY_MAX,
	);
	const runsLimit = clampTo(input.runsLimit, TASK_RUNS_DEFAULT, TASK_RUNS_MAX);

	const [
		liveAll,
		failed,
		runRows,
		totals,
		verifyRows,
		histRows,
		histTotal,
		evidence,
	] = await Promise.all([
		src.registry.list({ states: LIVE_STATES, atWork: true }),
		failedTasks(db),
		db
			.select()
			.from(runs)
			.where(eq(runs.taskId, rec.id))
			.orderBy(desc(runs.startedAt), desc(runs.id))
			.limit(runsLimit),
		db
			.select({
				total: count(),
				failed: sql<number>`coalesce(sum(${runs.state} in ('failed', 'finalize_error')), 0)`,
			})
			.from(runs)
			.where(eq(runs.taskId, rec.id)),
		db
			.select({
				runId: events.runId,
				payload: events.payload,
				seq: events.seq,
			})
			.from(events)
			.where(and(eq(events.taskId, rec.id), eq(events.type, "verify.check")))
			.orderBy(desc(events.seq))
			.limit(200),
		db
			.select()
			.from(events)
			.where(
				and(
					eq(events.taskId, rec.id),
					inArray(events.type, [...HISTORY_EVENTS]),
				),
			)
			.orderBy(desc(events.seq))
			.limit(historyLimit),
		db
			.select({ total: count() })
			.from(events)
			.where(
				and(
					eq(events.taskId, rec.id),
					inArray(events.type, [...HISTORY_EVENTS]),
				),
			),
		// A failed read fails closed: no evidence, so no strong word is backed.
		loadHostEvidence(db, [], [{ kind: "task", id: rec.id }]).catch(() =>
			HostEvidence.empty(),
		),
	]);

	const held = new Map<string, string>();
	for (const i of items) {
		if (i.project !== src.name || i.attention !== "act" || !i.taskId) continue;
		if (!held.has(i.taskId)) held.set(i.taskId, i.id);
	}
	const waits = await reviewWaits(db);
	const stuck = new Set((await blockedLandings(db)).map((b) => b.runId));
	// Only a run at work waits: a held one's last step is history.
	const atWork = new Set(liveAll.map((r) => r.id));
	const waitOf = (r: { id: string; state: string }) =>
		r.state === "finalizing" && atWork.has(r.id)
			? (waits.get(r.id) ?? null)
			: null;
	const live: PlanRun[] = liveAll.map((r) => ({
		id: r.id,
		taskId: r.taskId,
		state: r.state,
		activity: r.activity,
		label: r.label,
		model: r.model,
		startedAt: +r.startedAt,
		waits: waitOf(r),
		stuck: stuck.has(r.id),
	}));

	const mine = liveAll
		.filter((r) => r.taskId === rec.id)
		.sort((a, b) => +b.startedAt - +a.startedAt);
	const questionOf = (detail: unknown): string | null =>
		detail && typeof detail === "object"
			? str((detail as { question?: unknown }).question)
			: null;
	const liveRuns: TaskRunInput[] = mine.map((r) => ({
		id: r.id,
		label: r.label,
		model: r.model,
		state: r.state,
		activity: r.activity,
		startedAt: +r.startedAt,
		finishedAt: null,
		costUsd: num(r.usageLive?.costUsd),
		question: questionOf(r.activityDetail),
		waits: waitOf(r)?.holder ?? null,
		stuck: stuck.has(r.id),
	}));
	const rows: TaskRunInput[] = runRows.map((r) => ({
		waits: waitOf(r)?.holder ?? null,
		id: r.id,
		label: r.label,
		model: r.model,
		state: r.state,
		activity: r.activity,
		startedAt: r.startedAt.getTime(),
		finishedAt: r.finishedAt ? r.finishedAt.getTime() : null,
		costUsd: num(r.usage?.costUsd) ?? num(r.usageLive?.costUsd),
		question: null,
	}));

	// The newest run that has check results, and only its rows.
	const verifyRun = verifyRows.find((v) => v.runId)?.runId ?? null;
	const checks = verifyRows
		.filter((v) => v.runId === verifyRun)
		.reverse()
		.flatMap((v) => {
			const p = v.payload as Record<string, unknown>;
			const check = str(p.check);
			if (!check || typeof p.passed !== "boolean") return [];
			const detail = str(p.detail);
			return [{ check, passed: p.passed, ...(detail ? { detail } : {}) }];
		});

	const history: TaskHistoryInput[] = histRows.map((h) => {
		const p = h.payload as Record<string, unknown>;
		const row = { seq: h.seq, at: h.ts.getTime() };
		if (h.type === "merge.cancelled") {
			return {
				...row,
				kind: "landing_cancelled",
				from: null,
				to: null,
				actor: str(p.by) === "host" ? "scheduler" : str(p.by),
				reason: null,
				cause: isCancelCause(p.cause) ? p.cause : null,
			};
		}
		if (h.type === "merge.moved_while_landing") {
			return {
				...row,
				kind: "moved_while_landing",
				from: null,
				to: str(p.from),
				actor: "scheduler",
				reason: null,
				cause: null,
			};
		}
		const created = h.type === "task.created";
		return {
			...row,
			cause: null,
			kind: created ? "created" : "moved",
			from: created ? null : str(p.from),
			to: created ? null : str(p.to),
			actor: created ? creatorOf(p) : str(p.actor),
			reason: created ? null : str(p.reason),
		};
	});

	// The newest word on the card's landing: only a cancellation is told here.
	const [lastMerge] = await db
		.select({ type: events.type, runId: events.runId, payload: events.payload })
		.from(events)
		.where(
			and(
				eq(events.taskId, rec.id),
				inArray(events.type, [
					"merge.cancelled",
					"merge.completed",
					"merge.parked",
					"merge.retried",
				]),
			),
		)
		.orderBy(desc(events.seq))
		.limit(1);
	const cause =
		lastMerge?.type === "merge.cancelled"
			? (lastMerge.payload as { cause?: unknown }).cause
			: null;

	const newest = mine[0];
	const [stepRows, intents, spec] = await Promise.all([
		newest ? stepsFor(src, newest.id) : Promise.resolve([]),
		brainIntents(db).catch(() => []),
		src.tasks.getSpec(rec.id).catch(() => null),
	]);
	const intent = intents.find((i) => i.taskId === rec.id);

	const task = buildTask({
		now,
		rec,
		records: src.tasks.store.list(),
		live,
		failedTaskIds: failed,
		held,
		runs: {
			rows,
			total: totals[0]?.total ?? 0,
			failed: Number(totals[0]?.failed ?? 0),
			live: liveRuns,
		},
		verify: { runId: verifyRun, checks },
		evidence,
		steps: { runId: newest?.id ?? null, rows: stepRows },
		history: { rows: history, total: histTotal[0]?.total ?? 0 },
		cancelledLanding: isCancelCause(cause)
			? { cause, runId: lastMerge?.runId ?? null }
			: null,
		intent: intent
			? { rationale: intent.rationale, at: intent.at.getTime() }
			: null,
		hasBody: rec.file.body.trim() !== "" || spec?.exists === true,
		historyLimit,
		runsLimit,
	});
	return deskTaskSchema.parse(task);
}

/** The card's body and spec, cleaned and cut. Null when no card has this id. */
export async function collectTaskBody(
	src: TaskSource,
	id: string,
): Promise<TaskBody | null> {
	const rec = src.tasks.store.get(id);
	if (!rec) return null;
	const spec = await src.tasks.getSpec(id).catch(() => null);
	return taskBodySchema.parse(
		buildBody({ body: rec.file.body, spec: spec?.body ?? "" }),
	);
}
