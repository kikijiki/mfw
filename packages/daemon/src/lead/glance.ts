import type { ProjectDb } from "@mfw/db/client";
import { engineKv, events } from "@mfw/db/schema";
import { spendTotals } from "@mfw/db/spend";
import { and, desc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import type { BrainSummary } from "../brain-view.ts";
import { summarizeBrain } from "../brain-view.ts";
import { guardText } from "../claims.ts";
import { loadHostEvidence } from "../claims-evidence.ts";
import type { InboxItem } from "../inbox.ts";
import { blockedLandings } from "../landing-block.ts";
import { startOfLocalDay } from "../project-summary.ts";
import type { RunListFilter } from "../run-registry.ts";
import { guardHostText } from "./host-text.ts";
import {
	buildNarration,
	cleanTitle,
	greeting,
	LABEL_MAX,
	type NarrationFacts,
	noteTitle,
} from "./narration.ts";
import { compareNotes, isWaiting } from "./note-order.ts";
import { sanitizeBlock, sanitizeData } from "./quote-data.ts";
import { reviewWaits } from "./review-waits.ts";
import { LOGIN_WAIT_NOTE_MS, runPhase } from "./run-phase.ts";
import {
	type CountedBudget,
	fullestUsdBudget,
	holdsOf,
	localDayNumber,
	localDayStart,
	type TzInput,
} from "./spend.ts";
import { type Glance, glanceSchema } from "./types.ts";

/**
 * `lead.glance` (LEAD-PLAN 3.3): everything the desk's first screen needs in
 * one read. Counts and the one note are host facts; the narration is a
 * template over them (`narration.ts`).
 *
 * Scale: a real board has ~1,300 cards and up to ten agents at once, so
 * nothing here lists tasks. It reads the in-memory graph (ids, titles,
 * statuses, edges: no bodies), the active runs, a few indexed event counts,
 * and one task per active run for its parent.
 */

/** engine_kv key holding the owner's seen cursor as `{ seq: number }` (written by the since-you-left WP). */
export const OWNER_SEEN_KEY = "owner_seen_seq";

/** Inbox kinds an override sentence already states. */
const OVERRIDE_KINDS = new Set([
	"main_red",
	"auth_hold",
	"egress_budget",
	"brain_stuck",
	"brain_breaker",
]);

/** A cursor older than this is not "since you left" any more; counts stop at it. */
const SINCE_WINDOW_MS = 7 * 86_400_000;
/** A supervisor pass older than this means the daemon's loop is wedged. */
const LOOP_STALE_MS = 5 * 60_000;
/** Runs read for the "areas" line; beyond this the line says "across N areas" anyway. */
const AREA_RUN_CAP = 60;

const ACTIVE_RUN_STATES: NonNullable<RunListFilter["states"]> = [
	"starting",
	"running",
	"ended",
	"finalizing",
	"merging",
];

/** The slice of a project's services the glance reads, so a test can supply it. */
export interface GlanceSource {
	name: string;
	integrationBranch: string;
	handle: { db: ProjectDb };
	tasks: {
		graph(): Promise<{
			nodes: { id: string; title: string; status: string }[];
			/** from = the dependent, to = what it depends on. */
			edges: { from: string; to: string }[];
		}>;
		titles(ids: Iterable<string>): Map<string, string>;
		get(id: string): Promise<{ parentId: string | null } | null>;
	};
	registry: {
		list(q: RunListFilter): Promise<
			{
				id: string;
				kind: string;
				taskId: string | null;
				state: string;
			}[]
		>;
	};
	brainRuntime: {
		view(): Promise<
			Parameters<typeof summarizeBrain>[0] & {
				/** With the run that has the login, to name its task. */
				waitingForLogin?: { runId?: string | null } | null;
			}
		>;
		chat: { view(): Promise<{ pending: number }> };
		directions: { list(): Promise<{ status: string }[]> };
	};
	budgets: {
		list(): Promise<
			({
				unit: string;
				window: string;
				windowStart?: number;
				scope?: string;
			} & CountedBudget)[]
		>;
	};
	events: { latestSeq(): Promise<number> };
	supervisor?: { stats: { lastPassAt: number } };
}

export interface GlanceInput {
	/** This project's inbox items, after the machine's act budget was applied. */
	items: readonly InboxItem[];
	now: number;
	/** The hour (0-23) for the greeting; the server's local hour when absent. */
	localHour?: number;
	/** The owner's clock: "today" starts at their midnight. The server's own midnight when absent. */
	tz?: TzInput;
}

/** Pure: the one note, and how many act items sit behind it. Held-back items are never the note. */
export function pickNote(items: readonly InboxItem[]): {
	note: InboxItem | null;
	folded: number;
} {
	const act = items.filter((i) => i.attention === "act" && isWaiting(i));
	const candidates = act.filter((i) => !i.heldBack).sort(compareNotes);
	const note = candidates[0] ?? null;
	return { note, folded: note ? act.length - 1 : act.length };
}

/** The owner's seen cursor and when it was written (when they last looked); `{ seq: 0, at: null }` when absent. */
export async function readOwnerSeen(
	db: ProjectDb,
): Promise<{ seq: number; at: number | null }> {
	const [row] = await db
		.select({ value: engineKv.value, updatedAt: engineKv.updatedAt })
		.from(engineKv)
		.where(eq(engineKv.key, OWNER_SEEN_KEY));
	const seq = (row?.value as { seq?: unknown } | undefined)?.seq;
	if (typeof seq !== "number" || !Number.isInteger(seq) || seq <= 0)
		return { seq: 0, at: null };
	const at = row?.updatedAt instanceof Date ? row.updatedAt.getTime() : null;
	return { seq, at: at !== null && Number.isFinite(at) ? at : null };
}

export async function readOwnerSeenSeq(db: ProjectDb): Promise<number> {
	return (await readOwnerSeen(db)).seq;
}

async function landedSince(db: ProjectDb, cursor: number, since: Date) {
	const where = and(
		eq(events.type, "merge.completed"),
		gt(events.seq, cursor),
		gte(events.ts, since),
	);
	const [count] = await db
		.select({
			n: sql<number>`count(distinct ${events.taskId})`,
			first: sql<number>`min(${events.ts})`,
			last: sql<number>`max(${events.ts})`,
		})
		.from(events)
		.where(where);
	const [last] = await db
		.select({ taskId: events.taskId })
		.from(events)
		.where(where)
		.orderBy(desc(events.seq))
		.limit(1);
	return {
		count: Number(count?.n ?? 0),
		lastTaskId: last?.taskId ?? null,
		firstTs: count?.first == null ? null : Number(count.first),
		lastTs: count?.last == null ? null : Number(count.last),
	};
}

/** Failed runs count while they are recent (24 h) and nothing has landed on their task since. */
const FAILED_WINDOW_MS = 86_400_000;
const FAILED_READ_CAP = 200;

async function unresolvedFailures(db: ProjectDb, cursor: number, now: number) {
	const failed = await db
		.select({ seq: events.seq, taskId: events.taskId })
		.from(events)
		.where(
			and(
				eq(events.type, "run.state_changed"),
				gt(events.seq, cursor),
				gte(events.ts, new Date(now - FAILED_WINDOW_MS)),
				inArray(sql`json_extract(${events.payload}, '$.to')`, [
					"failed",
					"finalize_error",
				]),
			),
		)
		.limit(FAILED_READ_CAP);
	if (failed.length === 0) return 0;
	const taskIds = [
		...new Set(failed.flatMap((f) => (f.taskId ? [f.taskId] : []))),
	];
	const later = new Map<string, number>();
	if (taskIds.length > 0) {
		for (const m of await db
			.select({ taskId: events.taskId, seq: sql<number>`max(${events.seq})` })
			.from(events)
			.where(
				and(
					eq(events.type, "merge.completed"),
					inArray(events.taskId, taskIds),
				),
			)
			.groupBy(events.taskId))
			if (m.taskId) later.set(m.taskId, Number(m.seq));
	}
	return failed.filter((f) => !f.taskId || (later.get(f.taskId) ?? 0) < f.seq)
		.length;
}

/** Whether every landing fell in the owner's small hours, within 16 hours of now. */
function wasOvernight(
	first: number | null,
	last: number | null,
	now: number,
	hourShift: number,
): boolean {
	if (first === null || last === null || now - first > 16 * 3_600_000)
		return false;
	const hourOf = (ts: number) =>
		(new Date(ts).getHours() + hourShift + 24) % 24;
	return hourOf(first) < 7 && hourOf(last) < 7;
}

export async function collectGlance(
	src: GlanceSource,
	input: GlanceInput,
): Promise<Glance> {
	const { now } = input;
	const db = src.handle.db;
	const since = new Date(now - SINCE_WINDOW_MS);

	const [
		brainView,
		chat,
		directions,
		runRows,
		graph,
		latestSeq,
		seen,
		budgets,
	] = await Promise.all([
		src.brainRuntime.view(),
		src.brainRuntime.chat.view(),
		src.brainRuntime.directions.list(),
		src.registry.list({ states: ACTIVE_RUN_STATES, atWork: true }),
		src.tasks.graph(),
		src.events.latestSeq(),
		readOwnerSeen(db),
		src.budgets.list(),
	]);
	const cursor = seen.seq;
	const brain: BrainSummary = summarizeBrain(brainView);
	const [landed, failedSince] = await Promise.all([
		landedSince(db, cursor, since),
		unresolvedFailures(db, cursor, now),
	]);

	const items = input.items.filter((i) => i.project === src.name);
	const act = items.filter((i) => i.attention === "act" && isWaiting(i));
	const heldBack = act.filter((i) => i.heldBack).length;
	const { note, folded } = pickNote(items);
	const has = (kind: InboxItem["kind"]) => items.some((i) => i.kind === kind);
	const authHold = items.find((i) => i.kind === "auth_hold");
	const stuckItem = has("brain_stuck");
	const breakerOpen = has("brain_breaker");

	// Every run that is not over, and of those the ones with an agent at work:
	// a run being started, wrapped up or landed, and a review that waits for
	// the Codex login, are said as what they are.
	const open = runRows.filter((r) => r.kind !== "brain");
	const waits = await reviewWaits(
		db,
		open.filter((r) => r.state === "finalizing").map((r) => r.id),
	);
	// Work whose landing keeps failing is said as that, never as queued.
	const stuck = await blockedLandings(db);
	const stuckRuns = new Set(stuck.map((b) => b.runId));
	const phased = open.map((r) => ({
		run: r,
		phase: runPhase({
			state: r.state,
			waits: waits.get(r.id),
			stuck: stuckRuns.has(r.id),
		}),
	}));
	const inPhase = (phase: ReturnType<typeof runPhase>) =>
		phased.filter((p) => p.phase === phase).map((p) => p.run);
	// Agents at work, grouped by the parent epic of their task.
	const runs = inPhase("working");
	const reviews = inPhase("review_wait");
	const reviewSoleId =
		reviews.length === 1 ? (reviews[0]?.taskId ?? null) : null;
	const reviewHolders = new Set(
		reviews.flatMap((r) => waits.get(r.id)?.holder ?? []),
	);
	const oldestWait = Math.min(
		...reviews.flatMap((r) => waits.get(r.id)?.since ?? []),
	);
	const unfinished = {
		starting: inPhase("starting").length,
		wrapping: inPhase("wrapping").length,
		merging: inPhase("merging").length,
	};
	const unfinishedCount =
		unfinished.starting +
		unfinished.wrapping +
		unfinished.merging +
		inPhase("stuck").length;
	const taskIds = [
		...new Set(runs.flatMap((r) => (r.taskId ? [r.taskId] : []))),
	];
	const parentOf = new Map<string, string | null>();
	await Promise.all(
		taskIds.slice(0, AREA_RUN_CAP).map(async (id) => {
			parentOf.set(id, (await src.tasks.get(id))?.parentId ?? null);
		}),
	);
	const parentIds = [
		...new Set([...parentOf.values()].flatMap((p) => (p ? [p] : []))),
	];
	const wanted = new Set<string>([...taskIds, ...parentIds]);
	// What a waiting lead waits for, when that is one of this desk's runs.
	const heldBy = brainView.waitingForLogin?.runId;
	const holderTask = open.find((r) => r.id === heldBy)?.taskId ?? null;
	if (holderTask) wanted.add(holderTask);
	if (reviewSoleId) wanted.add(reviewSoleId);
	if (landed.lastTaskId) wanted.add(landed.lastTaskId);
	const titles = src.tasks.titles(wanted);
	const byArea = new Map<string | null, number>();
	for (const r of runs) {
		const parent = r.taskId ? (parentOf.get(r.taskId) ?? null) : null;
		const name = parent ? (titles.get(parent) ?? null) : null;
		byArea.set(name, (byArea.get(name) ?? 0) + 1);
	}
	const areas = [...byArea]
		.map(([name, count]) => ({ name, count }))
		.sort(
			(a, b) =>
				b.count - a.count || String(a.name).localeCompare(String(b.name)),
		);
	const soleId = runs.length === 1 ? (runs[0]?.taskId ?? null) : null;
	const soleTitle = soleId ? titles.get(soleId) : undefined;

	// Tasks waiting for work in flight to land: dependents of a task an agent is on.
	const liveTasks = new Set(open.flatMap((r) => (r.taskId ? [r.taskId] : [])));
	const status = new Map(graph.nodes.map((n) => [n.id, n.status]));
	const waitingIds = new Set<string>();
	for (const e of graph.edges) {
		const s = status.get(e.from);
		if (
			liveTasks.has(e.to) &&
			!liveTasks.has(e.from) &&
			s &&
			s !== "done" &&
			s !== "archived" &&
			s !== "draft"
		)
			waitingIds.add(e.from);
	}
	const openTasks = graph.nodes.filter((n) => n.status !== "archived").length;

	const holderTitle = holderTask ? titles.get(holderTask) : undefined;
	const evidence = await loadHostEvidence(
		db,
		[...titles.values(), note?.title ?? "", note?.detail ?? ""],
		[],
	);
	const stats = src.supervisor?.stats;
	const serverHour = new Date(now).getHours();
	const hourShift =
		input.localHour === undefined ? 0 : input.localHour - serverHour;
	// While red, the branch named is the one the red is about.
	const redNote = items.find((i) => i.kind === "main_red");
	const facts: NarrationFacts = {
		branch: redNote?.onBranch ?? src.integrationBranch,
		mainRed: redNote !== undefined,
		authHold: authHold ? authHold.id.replace(/^auth_hold:/, "") : null,
		egressBudget: has("egress_budget"),
		healthCritical:
			!!stats && stats.lastPassAt > 0 && now - stats.lastPassAt > LOOP_STALE_MS,
		brainFailed:
			brain.state === "failed" || stuckItem
				? Math.max(brain.failures, 1)
				: null,
		breaker: breakerOpen,
		paused: brain.state === "paused",
		empty: openTasks === 0,
		working: runs.length,
		reviewWaits: {
			count: reviews.length,
			holder: reviewHolders.size === 1 ? ([...reviewHolders][0] ?? null) : null,
			sole: reviewSoleId
				? { title: titles.get(reviewSoleId) ?? "a task", taskId: reviewSoleId }
				: null,
			overdue: reviews.length > 0 && now - oldestWait >= LOGIN_WAIT_NOTE_MS,
		},
		unfinished,
		areas,
		sole: soleId ? { title: soleTitle ?? "a task", taskId: soleId } : null,
		waiting: waitingIds.size,
		stuck: stuck.length,
		landed: {
			overnight: wasOvernight(landed.firstTs, landed.lastTs, now, hourShift),
			anchored: cursor > 0,
			count: landed.count,
			first:
				landed.count === 1 && landed.lastTaskId
					? {
							title: titles.get(landed.lastTaskId) ?? "a task",
							taskId: landed.lastTaskId,
						}
					: null,
		},
		failedSince,
		needsYou: act.length,
		note: note
			? {
					title: noteTitle(note.kind, note.title),
					duplicatesOverride: OVERRIDE_KINDS.has(note.kind),
					ref:
						/^(task|run):/.test(note.ref) || note.ref === "brain"
							? note.ref
							: null,
					critical: note.severity === "critical",
					pause: note.kind === "budget",
					stuck: note.id.startsWith("host_grant:landing_blocked:"),
				}
			: null,
		folded,
	};
	const { narration, meeting } = buildNarration(facts, evidence);

	const midnight = input.tz
		? new Date(localDayStart(input.tz, localDayNumber(input.tz, now)))
		: startOfLocalDay(now);
	const [today, agent, brainSpend] = await Promise.all([
		spendTotals(db, { since: midnight }),
		spendTotals(db, { since: midnight, kind: "agent" }),
		spendTotals(db, { since: midnight, kind: "brain" }),
	]);
	// The same pick the spend screen makes, so the two never show different budgets.
	const fullest = fullestUsdBudget(budgets);

	const guard = (t: string) =>
		guardText(t, evidence, { author: "records" }).text;
	const hour = input.localHour ?? new Date(now).getHours();
	return glanceSchema.parse({
		asOf: now,
		latestSeq,
		cursor,
		cursorAt: seen.at,
		greeting: greeting(hour),
		narration,
		meeting,
		counts: {
			working: runs.length,
			reviewsWaiting: reviews.length,
			unfinished: unfinishedCount,
			needsYou: act.length,
			heldBack,
			landedSince: landed.count,
			failedSince,
		},
		presence: {
			brain: brain.waitingForLogin
				? {
						...brain,
						waitingForLogin: {
							...brain.waitingForLogin,
							task: holderTitle
								? {
										id: holderTask as string,
										title: sanitizeData(holderTitle, LABEL_MAX),
									}
								: null,
						},
					}
				: brain,
			liveRuns: runs.length,
			reviewsWaiting: reviews.length,
			actItems: act.length,
			chatPending: chat.pending,
			directionsOpen: directions.filter((d) => d.status === "drafting").length,
			breakerOpen,
			stuckItem,
			spendPause: act.some((i) => i.kind === "budget"),
		},
		note: note
			? {
					id: note.id,
					kind: note.kind,
					severity: note.severity,
					title: guardHostText(
						cleanTitle(noteTitle(note.kind, note.title)),
						note.hostText?.title,
						guard,
						(piece) => sanitizeData(piece, LABEL_MAX),
					),
					detail: guardHostText(
						sanitizeBlock(note.detail, 2000),
						note.hostText?.detail,
						guard,
						(piece) => sanitizeBlock(piece, 2000),
					),
					ref: note.ref,
					ts: note.ts,
				}
			: null,
		folded,
		spend: {
			todayUsd: today.usd,
			...(today.estimatedUsd > 0
				? { todayEstimatedUsd: today.estimatedUsd }
				: {}),
			agentUsd: agent.usd,
			brainUsd: brainSpend.usd,
			budget: fullest
				? {
						limitUsd: fullest.limit,
						// Everything counted against the cap: the host's measurement plus the agents' booked figures.
						usedUsd: fullest.totalUsd,
						hostUsd: fullest.hostUsd,
						...(fullest.estimatedUsd
							? { estimatedUsd: fullest.estimatedUsd }
							: {}),
						reportedUsd: fullest.reportedUsd,
						runningUsd: fullest.runningUsd,
						beyondUsd: fullest.beyondUsd,
						fraction: fullest.fraction,
						window: fullest.window,
						windowStart: fullest.windowStart,
						scope: fullest.scope === "machine" ? "machine" : "project",
					}
				: null,
			pauses: budgets.reduce((n, b) => n + (b.pauses ?? 0), 0),
			holds: holdsOf(budgets),
			claim: "agent-reported",
		},
	});
}
