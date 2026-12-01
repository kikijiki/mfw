import type { TaskStatus } from "@mfw/core/types";
import type { ProjectDb, ProjectDbTx } from "@mfw/db/client";
import { appendEvent, type StoredEvent } from "@mfw/db/eventlog";
import { events, groupIdOf, mergeJobs, runGroups, runs } from "@mfw/db/schema";
import { and, desc, eq, inArray } from "drizzle-orm";
import { PLAIN } from "./lead/plain-errors.ts";
import { isTerminalJob } from "./merge-approval.ts";

/**
 * The pick of a competing attempt group. THE COMMIT THAT LANDS FOR A GROUP IS
 * THE PICKED ONE OR NOTHING: while a pick stands, the review acts on the picked
 * attempt, and no other is approved or queued for the task by anyone. A person's
 * approval of an attempt of a group with no pick is itself the pick.
 *
 * A pick stands from the moment it is made until its work lands, the task is
 * sent back (rejected, or moved off review by anyone), or newer work replaces
 * it. It is read from the host's records each time it is asked, so no pass has
 * to have run for it to hold or to end.
 */

/** What the board says of the task; "unknown": its card cannot be read now,
 *  which ends nothing. Null: there is no such task. */
export type PickTask =
	| { status: TaskStatus; claimedByGroupId: string | null }
	| "unknown"
	| null;

export type PickVerdict =
	| { state: "stands" }
	| { state: "landed" }
	| { state: "over"; why: string };

type Reader = Pick<ProjectDb, "select">;
type Group = typeof runGroups.$inferSelect;

/** Statuses a task only reaches by being sent back from its pick. */
const SENT_BACK: ReadonlySet<unknown> = new Set([
	"ready",
	"backlog",
	"draft",
	"done",
	"archived",
]);

const SENT_BACK_WHY = "the task was sent back";

const membersOf = (db: Reader, group: Group) =>
	db
		.select({ id: runs.id, startedAt: runs.startedAt })
		.from(runs)
		.where(eq(runs.groupId, group.id));

/** Whether the task has been moved off its pick since the pick was made. */
async function sentBack(db: Reader, group: Group): Promise<boolean> {
	const rows = await db
		.select({ type: events.type, payload: events.payload, seq: events.seq })
		.from(events)
		.where(
			and(
				eq(events.taskId, group.taskId),
				inArray(events.type, ["run.group_changed", "task.status_changed"]),
			),
		)
		.orderBy(desc(events.seq));
	let moved = false;
	for (const row of rows) {
		const payload = row.payload as {
			to?: unknown;
			groupId?: unknown;
			status?: unknown;
		};
		if (row.type === "task.status_changed") {
			moved ||= SENT_BACK.has(payload.to);
		} else if (payload.groupId === group.id && payload.status === "selecting") {
			return moved;
		}
	}
	return false;
}

/** Where the pick of a group in `selecting` stands now. */
export async function judgePick(
	db: Reader,
	group: Group,
	task: PickTask,
): Promise<PickVerdict> {
	const over = (why: string): PickVerdict => ({ state: "over", why });
	const members = await membersOf(db, group);
	const jobs = members.length
		? await db
				.select({
					runId: mergeJobs.runId,
					state: mergeJobs.state,
					error: mergeJobs.error,
				})
				.from(mergeJobs)
				.where(
					inArray(
						mergeJobs.runId,
						members.map((m) => m.id),
					),
				)
		: [];
	const own = jobs.find((j) => j.runId === group.winnerRunId);
	if (own?.state === "merged") return { state: "landed" };
	if (jobs.some((j) => j.state === "merged"))
		return over("another attempt of the group landed");
	if (!members.some((m) => m.id === group.winnerRunId))
		return over("the picked attempt is gone");
	// A job that can still land: the queue withdraws it if it must.
	if (own && !isTerminalJob(own.state)) return { state: "stands" };
	const sentence = own?.error ?? SENT_BACK_WHY;
	if (await sentBack(db, group)) return over(sentence);
	const newest = Math.max(...members.map((m) => m.startedAt.getTime()));
	const later = await db
		.select({
			id: runs.id,
			groupId: runs.groupId,
			branch: runs.branch,
			startedAt: runs.startedAt,
		})
		.from(runs)
		.where(and(eq(runs.taskId, group.taskId), eq(runs.kind, "task")));
	if (
		later.some(
			(r) =>
				r.branch && groupIdOf(r) !== group.id && r.startedAt.getTime() > newest,
		)
	)
		return over("newer work replaced it");
	if (task === "unknown") return { state: "stands" };
	if (!task) return over("the task is gone");
	return task.status === "review" ||
		task.status === "blocked" ||
		task.claimedByGroupId === group.id
		? { state: "stands" }
		: over(sentence);
}

export interface StandingPick {
	groupId: string;
	runId: string;
}

/**
 * The task's pick, while nothing but it may land: one that stands, or one that
 * has landed and whose group is not closed yet.
 */
export async function standingPick(
	db: Reader,
	taskId: string,
	task: PickTask,
): Promise<StandingPick | null> {
	const groups = await db
		.select()
		.from(runGroups)
		.where(
			and(
				eq(runGroups.taskId, taskId),
				eq(runGroups.kind, "competing"),
				eq(runGroups.status, "selecting"),
			),
		)
		.orderBy(desc(runGroups.createdAt));
	for (const group of groups) {
		if (!group.winnerRunId) continue;
		if ((await judgePick(db, group, task)).state !== "over")
			return { groupId: group.id, runId: group.winnerRunId };
	}
	return null;
}

/** The competing group `runId` is an attempt of, when it is one. */
export async function competingGroupOf(
	db: Reader,
	runId: string,
): Promise<Group | null> {
	const [run] = await db
		.select({ id: runs.id, groupId: runs.groupId, kind: runs.kind })
		.from(runs)
		.where(eq(runs.id, runId));
	// A repair run is the host's own fix, never an attempt.
	if (!run?.groupId || run.kind !== "task") return null;
	const [group] = await db
		.select()
		.from(runGroups)
		.where(eq(runGroups.id, run.groupId));
	return group?.kind === "competing" ? group : null;
}

/**
 * Why `runId` may not be approved or queued for `taskId` now; null: it may.
 * `byPerson`: a person's own approval or pick, which an attempt with no pick
 * behind it needs.
 */
export async function pickRefusal(
	db: Reader,
	taskId: string,
	runId: string,
	task: PickTask,
	byPerson: boolean,
): Promise<string | null> {
	const [run] = await db
		.select({ kind: runs.kind })
		.from(runs)
		.where(eq(runs.id, runId));
	if (run?.kind === "repair") return null;
	const pick = await standingPick(db, taskId, task);
	if (pick && pick.runId !== runId) return PLAIN.otherAttemptPicked;
	const group = await competingGroupOf(db, runId);
	if (!group) return null;
	const members = await membersOf(db, group);
	const landed = await db
		.select({ runId: mergeJobs.runId })
		.from(mergeJobs)
		.where(
			and(
				inArray(
					mergeJobs.runId,
					members.map((m) => m.id),
				),
				eq(mergeJobs.state, "merged"),
			),
		);
	if (landed.some((j) => j.runId !== runId)) return PLAIN.otherAttemptLanded;
	const picked =
		group.winnerRunId === runId &&
		(group.status === "selecting" || group.status === "merged");
	return picked || byPerson ? null : PLAIN.attemptNotPicked;
}

/**
 * Record a person's approval of an attempt as its group's pick, in the same
 * write that makes the job. Returns the event to publish, or null where the
 * run is no attempt or is the pick already.
 */
export async function pickByApproval(
	tx: ProjectDbTx,
	runId: string,
): Promise<{ groupId: string; event: StoredEvent } | null> {
	const group = await competingGroupOf(tx, runId);
	if (!group) return null;
	if (
		group.winnerRunId === runId &&
		(group.status === "selecting" || group.status === "merged")
	)
		return null;
	await tx
		.update(runGroups)
		.set({ status: "selecting", winnerRunId: runId, closedAt: null })
		.where(eq(runGroups.id, group.id));
	const event = await appendEvent(tx, {
		type: "run.group_changed",
		taskId: group.taskId,
		payload: { groupId: group.id, status: "selecting", winnerRunId: runId },
	});
	return { groupId: group.id, event };
}
