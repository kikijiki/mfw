import type { ProjectDb } from "@mfw/db/client";
import { runs } from "@mfw/db/schema";
import { and, desc, inArray, isNotNull, sql } from "drizzle-orm";
import type { InboxItem } from "../inbox.ts";
import { blockedLandings } from "../landing-block.ts";
import type { RunListFilter } from "../run-registry.ts";
import type { TaskRecord } from "../tasks/index.ts";
import {
	buildPlan,
	type PlanEnv,
	type PlanQuery,
	type PlanRun,
} from "./plan.ts";
import { reviewWaits } from "./review-waits.ts";
import { type DeskPlan, deskPlanSchema } from "./types.ts";

/** Runs that are still doing something (the registry's live states). */
const LIVE_STATES: NonNullable<RunListFilter["states"]> = [
	"starting",
	"running",
	"ended",
	"finalizing",
	"merging",
];
const FAILED_STATES = ["failed", "finalize_error"] as const;
/** Tasks whose failure is read; a board with more tasks failing than this shows the newest. */
const FAILED_READ_CAP = 300;

/** The slice of a project's services `lead.plan` reads, so a test can supply it. */
export interface PlanSource {
	name: string;
	handle: { db: ProjectDb };
	tasks: { store: { list(): readonly TaskRecord[] } };
	registry: {
		list(q: RunListFilter): Promise<
			{
				id: string;
				taskId: string | null;
				state: string;
				activity: string | null;
				label: string;
				model: string;
				startedAt: Date | number;
			}[]
		>;
	};
}

/** Tasks whose newest run (of any state) failed: one indexed read of failed rows, one of those tasks' runs. */
export async function failedTasks(db: ProjectDb): Promise<Set<string>> {
	// One row per task (its newest failure), so a task that fails over and
	// over cannot push another task's failure out of the cap.
	const newestFailure = sql<number>`max(${runs.startedAt})`;
	const failed = await db
		.select({ taskId: runs.taskId })
		.from(runs)
		.where(and(isNotNull(runs.taskId), inArray(runs.state, [...FAILED_STATES])))
		.groupBy(runs.taskId)
		.orderBy(desc(newestFailure))
		.limit(FAILED_READ_CAP);
	const ids = [...new Set(failed.flatMap((f) => (f.taskId ? [f.taskId] : [])))];
	if (ids.length === 0) return new Set();
	const rows = await db
		.select({ taskId: runs.taskId, state: runs.state })
		.from(runs)
		.where(inArray(runs.taskId, ids))
		.orderBy(desc(runs.startedAt), desc(runs.id));
	const newest = new Map<string, string>();
	for (const r of rows)
		if (r.taskId && !newest.has(r.taskId)) newest.set(r.taskId, r.state);
	return new Set(
		[...newest]
			.filter(([, s]) => (FAILED_STATES as readonly string[]).includes(s))
			.map(([id]) => id),
	);
}

/**
 * Reads the live runs, the failed ones and the held inbox items, then folds
 * the index into the plan. Never lists tasks and never reads a body.
 * `null` when `focus` / `around` names no card.
 */
export async function collectPlan(
	src: PlanSource,
	input: Omit<PlanQuery, "lens"> & { lens: PlanQuery["lens"] },
	items: readonly InboxItem[],
	now: number,
): Promise<DeskPlan | null> {
	const [live, failed, waits, blocked] = await Promise.all([
		src.registry.list({ states: LIVE_STATES, atWork: true }),
		failedTasks(src.handle.db),
		reviewWaits(src.handle.db),
		blockedLandings(src.handle.db),
	]);
	const stuck = new Set(blocked.map((b) => b.runId));
	const held = new Map<string, string>();
	for (const i of items) {
		if (i.project !== src.name || i.attention !== "act" || !i.taskId) continue;
		if (!held.has(i.taskId)) held.set(i.taskId, i.id);
	}
	const env: PlanEnv = {
		project: src.name,
		runs: live.map(
			(r): PlanRun => ({
				id: r.id,
				taskId: r.taskId,
				state: r.state,
				activity: r.activity,
				label: r.label,
				model: r.model,
				startedAt: +r.startedAt,
				waits: r.state === "finalizing" ? (waits.get(r.id) ?? null) : null,
				stuck: stuck.has(r.id),
			}),
		),
		failedTaskIds: failed,
		held,
		now,
	};
	const plan = buildPlan(src.tasks.store.list(), env, input);
	return plan ? deskPlanSchema.parse(plan) : null;
}
