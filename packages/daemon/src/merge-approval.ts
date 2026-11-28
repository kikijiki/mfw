import type { TaskStatus } from "@mfw/core/types";
import type { MergeJobState, RunKind } from "@mfw/db/schema";
import { type Actor, isOwner } from "./auth/actor.ts";
import { type CardSeal, readStoredSeal, sameCard } from "./card-seal.ts";
import { type LandingChecks, readLandingChecks } from "./landing-checks.ts";
import type { VerificationPlan } from "./tasks/types.ts";

/**
 * What an approval to merge rests on, and whether it still does.
 *
 * A merge job is a promise to land one commit later. Everything it rests on can
 * be withdrawn while it waits, so the queue asks `approvalStillHolds` again
 * with fresh facts, last of all inside the section that moves the branch.
 * Operations that withdraw the work also cancel the job at once
 * (`MergeQueue.cancelForTask`); this predicate is what holds when one of them
 * was missed (a hand edit of the board, a crash between two writes).
 */

/** Who decided that this commit may land. */
export type ApprovedBy = "owner:review" | "owner:select_winner" | "auto";

/** The `engine_kv` row written with the job. */
export type MergeApproval = {
	by: ApprovedBy;
	runId: string;
	/** The commit the decision covers; the queue's own re-verified rebase moves it. */
	commit: string | null;
	/** The run row carried this commit as verified when the decision was made. */
	verified: boolean;
	at: number;
	/** The task card as it stood then; null when the task had none. */
	card: CardSeal | null;
	/**
	 * What the task asked for then (`task-substance.ts`): title, description,
	 * spec and acceptance criteria. It follows the owner's own edits and no
	 * one else's. Null for a task that had no card, and for an approval
	 * recorded before this was kept: the card's seal alone then speaks.
	 */
	substance: string | null;
	/**
	 * The checks in force when the decision was made: what the queue runs,
	 * whatever the task and the project ask for by then. Only a person
	 * approving again replaces it. Null for an approval recorded before the
	 * checks were kept, which therefore lands nothing.
	 */
	checks: LandingChecks | null;
	/**
	 * The project check policies in force when it was given
	 * (`check-policy.ts`): once any other is in force, it is withdrawn.
	 */
	policies: string[];
	/**
	 * The owner approved this job on the review screen, naming its checks: it
	 * no longer lands unattended, however it was first queued.
	 */
	ownerReviewed?: boolean;
};

export const mergeApprovalKey = (runId: string): string =>
	`merge_approval:${runId}`;

export function readMergeApproval(value: unknown): MergeApproval | null {
	const v = value as Partial<MergeApproval> | null | undefined;
	if (!v || typeof v.runId !== "string") return null;
	if (
		v.by !== "owner:review" &&
		v.by !== "owner:select_winner" &&
		v.by !== "auto"
	)
		return null;
	return {
		by: v.by,
		runId: v.runId,
		commit: typeof v.commit === "string" ? v.commit : null,
		verified: v.verified === true,
		at: typeof v.at === "number" ? v.at : 0,
		card: readStoredSeal(v.card),
		substance: typeof v.substance === "string" ? v.substance : null,
		checks: readLandingChecks(v.checks),
		policies: Array.isArray(v.policies)
			? v.policies.filter((p): p is string => typeof p === "string")
			: [],
		ownerReviewed: v.ownerReviewed === true,
	};
}

/** Why a job was cancelled. Codes only; every sentence about one is written here. */
export const CANCEL_CAUSES = [
	"rejected",
	"moved",
	"archived",
	"discarded",
	"deleted",
	"new_run",
	"abandoned",
	"run_gone",
	"claim_lost",
	"commit_changed",
	"verification_lost",
	"card_changed",
	"card_unreadable",
	"changed_by_token",
	"changed_by_lead",
	"changed_elsewhere",
	"checks_changed",
	"checks_unrecorded",
	"needs_owner",
] as const;
export type CancelCause = (typeof CANCEL_CAUSES)[number];

export type CancelActor = "human" | "token" | "brain" | "host";

/**
 * Who changed what a task asks for. The owner's edits keep an approval; so
 * does the host's reviewer ticking a criterion it found met. Anyone else's
 * withdraws it, and an author nobody named is one of those.
 */
export type ContentAuthor = "owner" | "reviewer" | "token" | "lead" | "unnamed";

/** Whose a change is, from who is acting (`actorOf`) and nothing typed in. */
export const contentAuthorOf = (actor: Actor): ContentAuthor =>
	isOwner(actor) ? "owner" : actor.kind === "token" ? "token" : "lead";

export const keepsApproval = (author: ContentAuthor): boolean =>
	author === "owner" || author === "reviewer";

export const CHANGE_CAUSE = {
	token: "changed_by_token",
	lead: "changed_by_lead",
	unnamed: "changed_elsewhere",
} as const satisfies Partial<Record<ContentAuthor, CancelCause>>;

type ChangeCause = (typeof CHANGE_CAUSE)[keyof typeof CHANGE_CAUSE];

const CHANGED_BY: Record<ChangeCause, string> = {
	changed_by_token: "an API token",
	changed_by_lead: "the lead",
	changed_elsewhere: "someone other than you",
};

type ChecksCause = "checks_changed" | "checks_unrecorded";

const WITHDRAWN: Record<ChecksCause, string> = {
	checks_changed: "the project’s checks changed after it was given",
	checks_unrecorded: "it was given before mfw kept the checks it covers",
};

const BECAUSE: Record<
	Exclude<CancelCause, ChangeCause | ChecksCause>,
	string
> = {
	rejected: "you rejected it",
	moved: "the task was moved",
	archived: "the task was archived",
	discarded: "the work was discarded",
	deleted: "the task was deleted",
	new_run: "a newer run replaced the approved one",
	abandoned: "you abandoned it",
	run_gone: "the approved run is gone",
	claim_lost: "the task no longer belongs to the approved run",
	commit_changed: "the commit is not the one that was approved",
	verification_lost: "the approved commit no longer counts as checked",
	card_changed: "the task’s card was edited outside mfw after the approval",
	card_unreadable: "the task’s card cannot be read",
	needs_owner:
		"it can no longer happen without you: review the work and its checks, and approve it",
};

/** The one sentence a cancelled job is described by, everywhere. */
export function cancelSentence(cause: CancelCause): string {
	if (isChangeCause(cause))
		return withdrawn(`the task was changed by ${CHANGED_BY[cause]}`);
	return isChecksCause(cause)
		? withdrawn(WITHDRAWN[cause])
		: `Landing is cancelled because ${BECAUSE[cause]}.`;
}

const withdrawn = (why: string): string =>
	`Approval withdrawn because ${why}. Approve again to land it.`;

const isChangeCause = (cause: CancelCause): cause is ChangeCause =>
	Object.hasOwn(CHANGED_BY, cause);

const isChecksCause = (cause: CancelCause): cause is ChecksCause =>
	Object.hasOwn(WITHDRAWN, cause);

export const isCancelCause = (value: unknown): value is CancelCause =>
	(CANCEL_CAUSES as readonly unknown[]).includes(value);

/** The cause a cancelled job's stored sentence stands for; null for any other text. */
export const causeOfSentence = (sentence: unknown): CancelCause | null =>
	CANCEL_CAUSES.find((cause) => cancelSentence(cause) === sentence) ?? null;

/** States a job never leaves: no write moves a job out of one. */
export const TERMINAL_JOB_STATES = [
	"merged",
	"abandoned",
	"cancelled",
] as const satisfies readonly MergeJobState[];

export const isTerminalJob = (state: MergeJobState): boolean =>
	(TERMINAL_JOB_STATES as readonly MergeJobState[]).includes(state);

/** The board's side of an approval, as it is now. */
export interface ApprovalTask {
	status: TaskStatus;
	claimedByGroupId: string | null;
	/** The card's file as it is now. */
	card: CardSeal | null;
	/** What the task asks for now, as `MergeApproval.substance` records it. */
	substance: string | null;
	/** The checks in force for it now: what a new approval would carry. */
	checks: LandingChecks;
	/** The task's own part of them, without the project's. */
	taskPlan: VerificationPlan | null;
}

interface ApprovalEvidence {
	/** Null for a job queued before approvals were recorded. */
	approval: MergeApproval | null;
	/** The project check policies in force now (`CheckPolicy.inForce`). */
	policies: readonly string[];
	/** Null when the run row is gone. */
	run: {
		kind: RunKind;
		verifiedSha: string | null;
		/** The claim holder this run stands for: its attempt group, else itself. */
		holder: string;
	} | null;
	/** A task run with a branch, started after this job was queued. */
	newerRunId: string | null;
	/** The task's card is there and cannot be read, so nothing is known of it. */
	cardUnreadable?: boolean;
	/** The digest of the project checks the owner last accepted, if any. */
	acceptedPolicy?: string | null;
	/**
	 * Why this task may not land without the owner (`automatic-landing.ts`),
	 * read for every approval no person gave on the review screen. Null: it may.
	 */
	automatic?: string | null;
}

export type ApprovalVerdict =
	| { holds: true }
	| { holds: false; cause: CancelCause };

const no = (cause: CancelCause): ApprovalVerdict => ({ holds: false, cause });

/** Statuses a claimed task keeps while its run waits to merge. */
const CLAIMED_STATUSES: ReadonlySet<TaskStatus> = new Set([
	"in_progress",
	"ready",
]);

/**
 * May this job still land? Pure: the caller reads the facts, as late as it can.
 *
 * `task` is null when the board has no such task. A repair run's job answers
 * only for its commit: it is the host's own fix for a red main, filed under the
 * task that broke it, which is closed by then.
 */
export function approvalStillHolds(
	job: { runId: string; taskId: string | null; verifiedSha: string | null },
	task: ApprovalTask | null,
	evidence: ApprovalEvidence,
): ApprovalVerdict {
	const { approval, run, newerRunId, policies } = evidence;
	if (!run) return no("run_gone");
	if (approval) {
		if (approval.runId !== job.runId) return no("run_gone");
		if (approval.commit !== job.verifiedSha) return no("commit_changed");
		if (approval.verified && run.verifiedSha !== job.verifiedSha)
			return no("verification_lost");
	}
	// No record of the checks it covers: there is nothing the queue may run.
	if (!approval?.checks) return no("checks_unrecorded");
	// A person approved a set they were shown: a set that replaced it, unless
	// the owner has accepted that one too, never runs on their approval. An
	// unattended job is not bound to one: it runs what is saved and accepted
	// when it lands (`automatic-landing.ts`).
	const attended = approval.by === "owner:review" || approval.ownerReviewed;
	if (
		attended &&
		!policies.every(
			(p) => approval.policies.includes(p) || p === evidence.acceptedPolicy,
		)
	)
		return no("checks_changed");
	// Every landing the owner did not click on the review screen, last.
	const unattended = (): ApprovalVerdict =>
		approval.by !== "owner:review" &&
		!approval.ownerReviewed &&
		evidence.automatic
			? no("needs_owner")
			: { holds: true };
	if (job.taskId === null || run.kind === "repair") return unattended();
	if (evidence.cardUnreadable) return no("card_unreadable");
	if (!task) return no("deleted");
	if (newerRunId !== null) return no("new_run");

	const claimedByRun = task.claimedByGroupId === run.holder;
	// A person's review: the task waits in review, and only this run may hold it
	// (a retry of a parked job takes the claim back).
	const inReview =
		task.status === "review" &&
		(task.claimedByGroupId === null || claimedByRun);
	// Every other approval travels with the run's claim on the task.
	const underClaim = claimedByRun && CLAIMED_STATUSES.has(task.status);
	const holds = approval.by === "owner:review" ? inReview : underClaim;
	// The status reads right, but was the card left alone? An edit made and
	// undone while nobody looked leaves only the seal to say so.
	// The seal speaks for the card; the substance also for the spec beside it.
	if (holds)
		return sameCard(approval.card, task.card) &&
			(approval.substance === null || approval.substance === task.substance)
			? unattended()
			: no("card_changed");
	if (task.status === "archived") return no("archived");
	if (approval.by !== "owner:review" && !claimedByRun) return no("claim_lost");
	return no("moved");
}
