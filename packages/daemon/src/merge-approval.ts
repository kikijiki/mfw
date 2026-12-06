import type { TaskStatus } from "@mfw/core/types";
import type { MergeJobState, RunKind } from "@mfw/db/schema";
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
	/**
	 * A person picked this attempt while its task waited in review with no
	 * claim, as it does when no reviewer could be given the attempts whole. The
	 * job travels as a review's does. It is no review: the pick showed no
	 * checks, so it lands only under the rule for an unattended landing.
	 */
	waitsInReview?: boolean;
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
		waitsInReview: v.waitsInReview === true,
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
	"other_attempt",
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

/** The causes read off the task's card: of a board mfw does not believe they
 *  show nothing. */
const CARD_CAUSES: ReadonlySet<CancelCause> = new Set([
	"deleted",
	"moved",
	"archived",
	"claim_lost",
	"card_changed",
	"card_unreadable",
]);

export const readOffCard = (cause: CancelCause): boolean =>
	CARD_CAUSES.has(cause);

export type CancelActor = "human" | "token" | "brain" | "host";

/**
 * Who changed what a task asks for. The owner's edits keep an approval; so
 * does the host's reviewer ticking a criterion it found met. Anyone else's
 * withdraws it, and an author nobody named is one of those.
 */
export type ContentAuthor = "owner" | "reviewer" | "token" | "lead" | "unnamed";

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

const CHECKS_CHANGED = "the project’s checks changed after it was given";

const BECAUSE: Record<
	Exclude<CancelCause, ChangeCause | "checks_changed">,
	string
> = {
	// Of a landing nobody approved too: no "again".
	checks_unrecorded:
		"it was lined up before mfw kept the checks a landing covers",
	rejected: "you rejected it",
	moved: "the task was moved",
	archived: "the task was archived",
	discarded: "the work was discarded",
	deleted: "the task was deleted",
	new_run: "a newer run replaced the approved one",
	other_attempt: "another attempt was picked for the task",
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
	return cause === "checks_changed"
		? withdrawn(CHECKS_CHANGED)
		: `Landing is cancelled because ${BECAUSE[cause]}.`;
}

const withdrawn = (why: string): string =>
	`Approval withdrawn because ${why}. Approve again to land it.`;

const isChangeCause = (cause: CancelCause): cause is ChangeCause =>
	Object.hasOwn(CHANGED_BY, cause);

/**
 * Whether the cancelled work goes to the owner's review rather than back to
 * be run. One that needs the owner waits where they will see it. One lined up
 * before its checks were kept is finished and verified at its commit: the
 * owner looks at it there, and no agent runs again.
 */
export const goesToReview = (cause: CancelCause): boolean =>
	cause === "needs_owner" || cause === "checks_unrecorded";

/**
 * The status a closed job's claim gives its task back in. One rule for the
 * hook that closes it (`onCancelled` in `boot.ts`) and for the note that says
 * beforehand what an answer will do to the task.
 */
export const claimGivenBackAs = (
	status: TaskStatus,
	toReview: boolean,
): TaskStatus =>
	toReview ? "review" : status === "in_progress" ? "ready" : status;

/** What the queue records when a job's source is not the commit it may land. */
export const MOVED_TIP_REFUSAL =
	"the tip moved since it was verified; re-run the task so it is verified again";

export function pinRefusal(tip: string, verified: string | null): string {
	return verified
		? `the branch tip ${tip.slice(0, 12)} is not the commit that was verified (${verified.slice(0, 12)}): it must be verified again before it can merge`
		: `this job has no verified commit recorded (tip ${tip.slice(0, 12)}): send the task back to ready to run it again`;
}

/** Ends the reason of a park that used the last of the job's tries. */
export const GIVEN_UP = "; mfw will not try this again by itself";

const COMMIT = "(?:[0-9a-f]{1,12}|\\(unreadable\\))";
const OWN_REFUSAL = new RegExp(
	`^(?:${MOVED_TIP_REFUSAL}|the branch tip ${COMMIT} is not the commit that was verified \\(${COMMIT}\\): it must be verified again before it can merge|this job has no verified commit recorded \\(tip ${COMMIT}\\): send the task back to ready to run it again)(?:${GIVEN_UP}(?:; the brain decides)?)?$`,
);

/**
 * What a screen says where a job's recorded reason is the queue's own refusal
 * of a commit it may not land, word for word: those are mfw's words and commit
 * names, so they are not shown as text from the project. Null for any other.
 */
export const ownRefusalSaid = (reason: string): string | null =>
	OWN_REFUSAL.test(reason)
		? "The run’s branch no longer holds the commit that was checked and shown, so mfw did not take it in."
		: null;

/** What the review card of a task whose landing was cancelled says. */
export const returnedSentence = (cause: CancelCause): string =>
	cause === "checks_unrecorded"
		? "It was lined up to land before mfw kept the checks a landing covers, so it is not on the branch. The agent does not run again: look at the changes, and approve them to land this work."
		: `${cancelSentence(cause)} It waits for you to look before it lands.`;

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
	/** Another attempt of the run's group is picked, or has landed
	 *  (`pickRefusal`). */
	otherAttempt?: boolean;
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
	if (evidence.otherAttempt) return no("other_attempt");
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
	const travelsInReview =
		approval.by === "owner:review" || approval.waitsInReview === true;
	const holds = travelsInReview ? inReview : underClaim;
	// The status reads right, but was the card left alone? An edit made and
	// undone while nobody looked leaves only the seal to say so.
	// The seal speaks for the card; the substance also for the spec beside it.
	if (holds)
		return sameCard(approval.card, task.card) &&
			(approval.substance === null || approval.substance === task.substance)
			? unattended()
			: no("card_changed");
	if (task.status === "archived") return no("archived");
	if (!travelsInReview && !claimedByRun) return no("claim_lost");
	return no("moved");
}
