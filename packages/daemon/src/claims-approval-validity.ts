/**
 * Whether an owner's recorded approval still stands for the CURRENT work. It is
 * derived from what the host holds now, so no writer has to remember to take a
 * record back: a rejection, an abandoned or re-queued merge, a newer run or
 * commit and a red main are all read where they already are.
 *
 * An approval is one run and one commit. Anything that cannot be shown to be
 * still that work counts as withdrawn.
 *
 * Pure: `claims-evidence.ts` reads the rows, and asks git about a revert.
 */

/** The owner's answer about one run's work, as its decision row has it. */
export interface ApprovalRecord {
	/** The decision row, which orders the answers. */
	seq: number;
	taskId: string | null;
	runId: string | null;
	/** False is a decline, which takes back what came before it. */
	approved: boolean;
	actor: string | null;
	/** The commit that was approved. */
	commit: string | null;
	/** The newest audit event when the owner answered: what came after is news. */
	eventSeq: number | null;
	/** When the row was written, in ms. */
	ts: number;
}

export interface ApprovalRun {
	id: string;
	taskId: string | null;
	kind: string;
	startedAt: number;
	verifiedSha: string | null;
}

export interface ApprovalJob {
	runId: string;
	state: string;
	targetBranch: string;
	branch: string;
	verifiedSha: string | null;
	rebasedSha: string | null;
}

export interface ApprovalEvent {
	seq: number;
	type: string;
	taskId: string | null;
	runId: string | null;
	payload: Record<string, unknown>;
}

export interface ApprovalFacts {
	runs: readonly ApprovalRun[];
	jobs: readonly ApprovalJob[];
	events: readonly ApprovalEvent[];
	/** The red-main breaker as it is now. */
	mainRed: { red: boolean; causeTaskId?: string };
}

/** The audit events that can take an approval back. */
export const APPROVAL_EVENT_TYPES = [
	"task.status_changed",
	"task.deleted",
	"merge.abandoned",
	"merge.completed",
	"main.red",
	"main.red_attributed",
	"main.red_escalated",
] as const;

/** Runs of these kinds make or replace a task's work. The others only read it. */
const WORK_KINDS: ReadonlySet<string> = new Set(["task", "repair", "import"]);

export type Withdrawal =
	| "declined"
	| "unbound"
	| "no_run"
	| "newer_run"
	| "not_queued"
	| "abandoned"
	| "cancelled"
	| "other_commit"
	| "task_moved"
	| "task_deleted"
	| "main_red"
	| "tip_moved"
	| "reverted"
	| "unchecked";

export interface Standing {
	record: ApprovalRecord & { runId: string; commit: string };
	job: ApprovalJob;
	/** The merge commit when the work has landed: still to be checked for a revert. */
	landed: { sha: string; target: string } | null;
}

const withdrawn = (why: Withdrawal) => ({ standing: false as const, why });

/** The newest answer about each run (or task, for one that names no run). */
export function latestAnswers(
	records: readonly ApprovalRecord[],
): ApprovalRecord[] {
	const latest = new Map<string, ApprovalRecord>();
	for (const r of [...records].sort((a, b) => a.seq - b.seq)) {
		const key = r.runId ?? `task:${r.taskId}`;
		if (r.approved || r.runId) latest.set(key, r);
		else
			for (const [k, v] of latest) if (v.taskId === r.taskId) latest.set(k, r);
	}
	return [...latest.values()];
}

/** What the database says about one answer. A revert is git's to tell. */
export function judgeApproval(
	record: ApprovalRecord,
	facts: ApprovalFacts,
): { standing: true; value: Standing } | ReturnType<typeof withdrawn> {
	if (!record.approved) return withdrawn("declined");
	const { runId, commit, eventSeq, actor } = record;
	if (!runId || !commit || eventSeq === null || !actor)
		return withdrawn("unbound");
	const run = facts.runs.find((r) => r.id === runId);
	if (!run) return withdrawn("no_run");
	const taskId = record.taskId ?? run.taskId;
	if (record.taskId && run.taskId && record.taskId !== run.taskId)
		return withdrawn("no_run");
	const newer = facts.runs.some(
		(r) =>
			r.id !== runId &&
			taskId !== null &&
			r.taskId === taskId &&
			WORK_KINDS.has(r.kind) &&
			(r.startedAt > run.startedAt || r.startedAt > record.ts),
	);
	if (newer) return withdrawn("newer_run");
	const job = facts.jobs.find((j) => j.runId === runId);
	if (!job) return withdrawn("not_queued");
	if (job.state === "abandoned") return withdrawn("abandoned");
	if (job.state === "cancelled") return withdrawn("cancelled");
	if (
		job.verifiedSha !== commit ||
		(job.rebasedSha !== null && job.rebasedSha !== commit) ||
		(run.verifiedSha !== null && run.verifiedSha !== commit)
	)
		return withdrawn("other_commit");

	const merge = facts.events.findLast(
		(e) => e.type === "merge.completed" && e.runId === runId,
	);
	const sha = merge?.payload.sha;
	const landed =
		merge && typeof sha === "string" && sha !== ""
			? {
					sha,
					target:
						typeof merge.payload.target === "string"
							? merge.payload.target
							: job.targetBranch,
					seq: merge.seq,
				}
			: null;

	for (const e of facts.events) {
		if (e.seq <= eventSeq) continue;
		if (e.type === "merge.abandoned" && e.runId === runId)
			return withdrawn("abandoned");
		if (taskId === null) continue;
		if (e.type.startsWith("main.red") && e.payload.causeTaskId === taskId)
			return withdrawn("main_red");
		if (e.taskId !== taskId) continue;
		if (e.type === "task.deleted") return withdrawn("task_deleted");
		if (e.type !== "task.status_changed") continue;
		// Only two moves leave the approved work what it was: it landed and the
		// task closed, or a closed task was filed away. Sent back to ready, held,
		// reopened, rejected or closed without landing all take it back.
		const { from, to } = e.payload;
		const closed = to === "done" && landed !== null && e.seq > landed.seq;
		const filed = from === "done" && to === "archived";
		if (!closed && !filed) return withdrawn("task_moved");
	}
	// The breaker can be put on a task that was not named when it tripped.
	if (landed && facts.mainRed.red && facts.mainRed.causeTaskId === taskId)
		return withdrawn("main_red");

	return {
		standing: true,
		value: {
			record: { ...record, taskId, runId, commit },
			job,
			landed: landed ? { sha: landed.sha, target: landed.target } : null,
		},
	};
}
