import type { ProjectDb, ProjectDbHandle, ProjectDbTx } from "@mfw/db/client";
import { appendEvent, type EventBus, type StoredEvent } from "@mfw/db/eventlog";
import {
	brainActions,
	decisions,
	engineKv,
	events,
	mergeJobs,
	runGroups,
	runs,
} from "@mfw/db/schema";
import { and, desc, eq, inArray, like, notInArray } from "drizzle-orm";
import {
	competingGroupOf,
	judgePick,
	type PickTask,
	pickByApproval,
} from "./group-pick.ts";
import {
	isTerminalJob,
	mergeApprovalKey,
	readMergeApproval,
	TERMINAL_JOB_STATES,
} from "./merge-approval.ts";
import { LANDING_CARD_TOOLS, landsOnYes } from "./owner-authority.ts";

/**
 * AN OWNER'S PENDING DECISION BELONGS TO THE OWNER. Their pick of an attempt,
 * or their approval of a finished run, is theirs until its work lands or they
 * end it:
 *
 * - while it stands, no call of the lead's or an API token's may end it, cancel
 *   it or go around it (`standingDecision`);
 * - when anything else ends it, it is kept as ended, with why: nothing of the
 *   task then lands by itself (`MergeQueue.decide`), and the desk says so,
 *   until a result of the task lands or the owner closes the task.
 *
 * The owner's own acts that end one forget it first (`endedByOwner`), so what
 * they cancel is never taken for someone else's end. Their "no" on the card
 * about files the host runs is not one of those: it gives the merge up, and
 * the decision is kept as ended. Kept in the project's database, so a restart
 * changes nothing.
 */
export interface OwnerDecision {
	taskId: string;
	kind: "pick" | "approval";
	runId: string;
	/** A pick's attempt group. */
	groupId: string | null;
	/** Set once something other than the owner ended it: why. */
	ended: { why: string; at: number } | null;
}

type Reader = Pick<ProjectDb, "select">;

const PREFIX = "owner_decision:";
const keyOf = (taskId: string): string => `${PREFIX}${taskId}`;

function read(value: unknown): OwnerDecision | null {
	const v = value as Partial<OwnerDecision> | null | undefined;
	if (typeof v?.taskId !== "string" || typeof v.runId !== "string") return null;
	return {
		taskId: v.taskId,
		kind: v.kind === "pick" ? "pick" : "approval",
		runId: v.runId,
		groupId: typeof v.groupId === "string" ? v.groupId : null,
		ended:
			typeof v.ended?.why === "string"
				? { why: v.ended.why, at: Number(v.ended.at) || 0 }
				: null,
	};
}

export async function ownerDecision(
	db: Reader,
	taskId: string,
): Promise<OwnerDecision | null> {
	const [row] = await db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, keyOf(taskId)));
	return read(row?.value);
}

export async function ownerDecisions(db: Reader): Promise<OwnerDecision[]> {
	const rows = await db
		.select()
		.from(engineKv)
		.where(like(engineKv.key, `${PREFIX}%`));
	return rows.flatMap((row) => read(row.value) ?? []);
}

async function write(tx: ProjectDbTx, decision: OwnerDecision): Promise<void> {
	const value = { ...decision } as Record<string, unknown>;
	await tx
		.insert(engineKv)
		.values({ key: keyOf(decision.taskId), value, updatedAt: new Date() })
		.onConflictDoUpdate({
			target: engineKv.key,
			set: { value, updatedAt: new Date() },
		});
}

/** The owner picked or approved `runId`: their decision on the task now. */
export async function recordDecision(
	tx: ProjectDbTx,
	taskId: string,
	runId: string,
): Promise<void> {
	const group = await competingGroupOf(tx, runId);
	await write(tx, {
		taskId,
		kind: group ? "pick" : "approval",
		runId,
		groupId: group?.id ?? null,
		ended: null,
	});
}

/**
 * THE OWNER'S AUTHORITY, ATTACHED TO A RUN. Every answer of theirs that sends a
 * run to land or picks an attempt calls this in the transaction that gives the
 * run that authority: the approval that makes or renews its job, the pick, a
 * yes on a card (`owner-authority.ts`), their retry of a parked job. The run is
 * then their decision: no lead or token call ends it, and what comes after it
 * waits for them. An answer for an attempt picks it, unless another stands;
 * what the host lands with no answer of theirs never calls this.
 * Returns the event to publish when it picked.
 */
export async function ownerAnswered(
	tx: ProjectDbTx,
	runId: string,
): Promise<StoredEvent | null> {
	const [run] = await tx
		.select({ taskId: runs.taskId, kind: runs.kind })
		.from(runs)
		.where(eq(runs.id, runId));
	// A repair is the host's own fix: nothing of it is the owner's pick.
	if (!run?.taskId || run.kind !== "task") return null;
	// An answer that comes after the landing decides nothing: a record of it
	// would hold every later result of the task for good.
	const [landed] = await tx
		.select({ id: mergeJobs.id })
		.from(mergeJobs)
		.where(and(eq(mergeJobs.runId, runId), eq(mergeJobs.state, "merged")));
	if (landed) return null;
	const group = await competingGroupOf(tx, runId);
	let event: StoredEvent | null = null;
	if (group) {
		const taken = group.status === "selecting" || group.status === "merged";
		// Another attempt stands: this answer picks nothing over it.
		if (taken && group.winnerRunId !== runId) return null;
		event = (await pickByApproval(tx, runId))?.event ?? null;
	}
	await recordDecision(tx, run.taskId, runId);
	return event;
}

/** Something other than the owner ended their decision on `runId`. */
export async function endDecision(
	tx: ProjectDbTx,
	taskId: string,
	runId: string,
	why: string,
): Promise<void> {
	const held = await ownerDecision(tx, taskId);
	if (held?.runId !== runId || held.ended) return;
	await write(tx, { ...held, ended: { why, at: Date.now() } });
}

/** The task landed or is gone: nothing of a decision is left to keep. */
export async function forgetDecision(
	tx: ProjectDbTx,
	taskId: string,
): Promise<void> {
	await tx.delete(engineKv).where(eq(engineKv.key, keyOf(taskId)));
}

/**
 * Runs an act of the owner's own that ends their decisions on `taskIds`. Each
 * is forgotten first, so nothing the act cancels is taken for someone else's
 * end; one already ended by someone else stays, unless the act `closes` the
 * task. `keeps` says which to put back after: all of them when the act fails.
 */
export async function endedByOwner<T>(
	handle: ProjectDbHandle,
	taskIds: readonly string[],
	act: () => Promise<T>,
	opts: {
		closes?: boolean;
		keeps?: (decision: OwnerDecision, result: T) => boolean | Promise<boolean>;
	} = {},
): Promise<T> {
	const forgotten: OwnerDecision[] = [];
	for (const taskId of taskIds) {
		const held = await ownerDecision(handle.db, taskId);
		if (!held || (held.ended && !opts.closes)) continue;
		await handle.withTx((tx) => forgetDecision(tx, taskId));
		forgotten.push(held);
	}
	const putBack = (which: OwnerDecision[]) =>
		handle.withTx(async (tx) => {
			for (const decision of which)
				if (!(await ownerDecision(tx, decision.taskId)))
					await write(tx, decision);
		});
	let result: T;
	try {
		result = await act();
	} catch (e) {
		await putBack(forgotten);
		throw e;
	}
	const kept: OwnerDecision[] = [];
	for (const decision of forgotten)
		if (await opts.keeps?.(decision, result)) kept.push(decision);
	await putBack(kept);
	return result;
}

/**
 * Whether a decision still waits: a pick, until the pick is over
 * (`group-pick.ts`); an approval, while its job may land.
 */
export async function decisionStands(
	db: Reader,
	held: OwnerDecision,
	task: PickTask,
): Promise<boolean> {
	if (held.groupId) {
		const [group] = await db
			.select()
			.from(runGroups)
			.where(eq(runGroups.id, held.groupId));
		return (
			group?.status === "selecting" &&
			group.winnerRunId === held.runId &&
			(await judgePick(db, group, task)).state !== "over"
		);
	}
	if (held.ended) return false;
	const [job] = await db
		.select({ state: mergeJobs.state })
		.from(mergeJobs)
		.where(eq(mergeJobs.runId, held.runId));
	return job !== undefined && !isTerminalJob(job.state);
}

/** The owner's decision on the task while it still waits. Null: nothing of the owner's does. */
export async function standingDecision(
	db: Reader,
	taskId: string,
	task: PickTask,
): Promise<OwnerDecision | null> {
	const held = await ownerDecision(db, taskId);
	return held && (await decisionStands(db, held, task)) ? held : null;
}

/**
 * At boot: the owner's decisions made before they were recorded, as by an
 * earlier version. A decision is any answer of theirs that sent a run to land
 * or picked an attempt, while it still waits: an approval on the review screen
 * (also one renewed over a job the host had queued), their yes on a card, their
 * retry of a parked job, their pick. Whatever the job was marked, a run
 * the host queued with no answer of theirs is none of these. Where they made
 * more than one on a task, the later is theirs, and the pick moves to it.
 */
export async function adoptOwnerDecisions(
	handle: ProjectDbHandle,
	bus: EventBus,
	pickTask: (taskId: string) => Promise<PickTask>,
): Promise<void> {
	const found: { taskId: string; runId: string; at: number }[] = [];
	const waiting = await handle.db
		.select({
			id: mergeJobs.id,
			runId: mergeJobs.runId,
			taskId: mergeJobs.taskId,
		})
		.from(mergeJobs)
		.where(notInArray(mergeJobs.state, [...TERMINAL_JOB_STATES]));
	const retried = await handle.db
		.select({ runId: events.runId, ts: events.ts })
		.from(events)
		.where(eq(events.type, "merge.retried"));
	for (const job of waiting) {
		if (!job.taskId) continue;
		const [row] = await handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, mergeApprovalKey(job.runId)));
		const approval = readMergeApproval(row?.value);
		if (approval && (approval.by !== "auto" || approval.ownerReviewed))
			found.push({ taskId: job.taskId, runId: job.runId, at: approval.at });
		// Only the owner's retry writes this event: the host's own goes by `retryParked`.
		for (const event of retried)
			if (event.runId === job.runId)
				found.push({
					taskId: job.taskId,
					runId: job.runId,
					at: event.ts.getTime(),
				});
	}
	// Their yes on a card that sends a run to land (`owner-authority.ts`).
	const cards = await handle.db
		.select()
		.from(brainActions)
		.where(inArray(brainActions.tool, [...LANDING_CARD_TOOLS]));
	for (const card of cards) {
		const answer = (
			card.effects as {
				resolution?: { by?: unknown; approved?: unknown; at?: unknown };
			} | null
		)?.resolution;
		if (answer?.by !== "owner" || answer.approved !== true) continue;
		const runId = landsOnYes(card.tool, card);
		if (!runId) continue;
		const [run] = await handle.db
			.select({ taskId: runs.taskId })
			.from(runs)
			.where(eq(runs.id, runId));
		if (!run?.taskId) continue;
		// Only what still waits is theirs now: a job that can land, or a pick that stands.
		const job = waiting.find((j) => j.runId === runId);
		const group = job ? null : await competingGroupOf(handle.db, runId);
		const picked =
			group?.status === "selecting" &&
			group.winnerRunId === runId &&
			(await judgePick(handle.db, group, await pickTask(run.taskId))).state ===
				"stands";
		if (job || picked)
			found.push({
				taskId: run.taskId,
				runId,
				at: Number(answer.at) || 0,
			});
	}
	const picked = await handle.db
		.select()
		.from(runGroups)
		.where(
			and(eq(runGroups.kind, "competing"), eq(runGroups.status, "selecting")),
		);
	for (const group of picked) {
		const winner = group.winnerRunId;
		if (!winner) continue;
		const [byOwner] = await handle.db
			.select({ id: decisions.id })
			.from(decisions)
			.where(
				and(
					eq(decisions.role, "human"),
					eq(decisions.action, "select_winner"),
					eq(decisions.subjectRunId, winner),
				),
			);
		if (!byOwner) continue;
		// A pick that ended before now holds nothing.
		const verdict = await judgePick(
			handle.db,
			group,
			await pickTask(group.taskId),
		);
		if (verdict.state !== "stands") continue;
		const changes = await handle.db
			.select({ ts: events.ts, payload: events.payload })
			.from(events)
			.where(
				and(
					eq(events.taskId, group.taskId),
					eq(events.type, "run.group_changed"),
				),
			)
			.orderBy(desc(events.seq));
		const made = changes.find((e) => {
			const p = e.payload as { groupId?: unknown; status?: unknown };
			return p.groupId === group.id && p.status === "selecting";
		});
		found.push({
			taskId: group.taskId,
			runId: winner,
			at: made?.ts.getTime() ?? 0,
		});
	}
	for (const latest of found.sort((a, b) => b.at - a.at)) {
		if (await ownerDecision(handle.db, latest.taskId)) continue;
		const [run] = await handle.db
			.select({ kind: runs.kind })
			.from(runs)
			.where(eq(runs.id, latest.runId));
		if (run?.kind !== "task") continue;
		const published = await handle.withTx(async (tx) => {
			const group = await competingGroupOf(tx, latest.runId);
			const moved =
				group &&
				(group.status === "open" || group.status === "selecting") &&
				(group.winnerRunId !== latest.runId || group.status === "open");
			if (moved)
				await tx
					.update(runGroups)
					.set({ status: "selecting", winnerRunId: latest.runId })
					.where(eq(runGroups.id, group.id));
			await recordDecision(tx, latest.taskId, latest.runId);
			return moved
				? await appendEvent(tx, {
						type: "run.group_changed",
						taskId: group.taskId,
						payload: {
							groupId: group.id,
							status: "selecting",
							winnerRunId: latest.runId,
						},
					})
				: null;
		});
		if (published) bus.publish([published]);
	}
}
