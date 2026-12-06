import type { ProjectDbHandle, ProjectDbTx } from "@mfw/db/client";
import { appendEvent, type EventBus } from "@mfw/db/eventlog";
import { ulid } from "@mfw/db/ids";
import {
	brainActions,
	engineKv,
	events,
	groupIdOf,
	type MergeJobState,
	mergeJobs,
	runs,
} from "@mfw/db/schema";
import {
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	like,
	lt,
	ne,
	notInArray,
	or,
	type SQL,
} from "drizzle-orm";
import { type Actor, requireOwner } from "./auth/actor.ts";
import { automaticLanding, type LandingDecision } from "./automatic-landing.ts";
import { readProtectedBoardPaths } from "./board-layout.ts";
import { CardLedger } from "./card-ledger.ts";
import { ChangeNotApprovableError } from "./change-not-approvable.ts";
import {
	type CheckPolicy,
	combinedWith,
	policyDigest,
	stableJson,
} from "./check-policy.ts";
import {
	acceptedProject,
	approvedBaseline,
	type Check,
	changedBaseline,
	checkKey,
	checksOf,
	createdBaseline,
	type Inherited,
	missing,
	noTaskBaseline,
	ownerSetProject,
	PROJECT_BASELINE_KEY,
	type ProjectBaseline,
	planOf,
	projectAccepted,
	readProjectBaseline,
	readTaskBaseline,
	seenBaseline,
	type TaskBaseline,
	taskBaselineKey,
} from "./checks-baseline.ts";
import {
	forgetRetiredProofs,
	notePassedOn,
	passedOn,
	passedOnKey,
	projectCheckSet,
	recordLandedChecks,
	taskCheckSet,
} from "./checks-on-main.ts";
import { git } from "./git.ts";
import { pickRefusal } from "./group-pick.ts";
import { quarantineRef } from "./host-git/fetch.ts";
import {
	ensureLandingRepo,
	type LandingIdentity,
	type LandingRepo,
	landingMerge,
	landingRestorePaths,
} from "./host-git/landing.ts";
import { isRunWorkspacePath } from "./host-git/legacy-guard.ts";
import { hardenedPush } from "./host-git/push.ts";
import { repoConfigRefusal } from "./host-git/repo-config.ts";
import {
	blockedLandings,
	folderState,
	type LandingBlock,
	landingFailures,
	noteLandingFailure,
	restLandingBlock,
	retryDue,
} from "./landing-block.ts";
import { combinedPlan, type LandingChecks } from "./landing-checks.ts";
import { LandingGate } from "./landing-gate.ts";
import { alreadyLandedSentence, PLAIN } from "./lead/plain-errors.ts";
import { type LandingNow, type QueuePause, recovery } from "./lead/red-hold.ts";
import type { Logger } from "./log.ts";
import { ESCALATE_AFTER_SWEEPS } from "./maintenance.ts";
import {
	type ApprovalTask,
	type ApprovalVerdict,
	type ApprovedBy,
	approvalStillHolds,
	type CancelActor,
	type CancelCause,
	CHANGE_CAUSE,
	type ContentAuthor,
	cancelSentence,
	causeOfSentence,
	GIVEN_UP,
	isTerminalJob,
	keepsApproval,
	type MergeApproval,
	MOVED_TIP_REFUSAL,
	mergeApprovalKey,
	pinRefusal,
	readMergeApproval,
	readOffCard,
	TERMINAL_JOB_STATES,
} from "./merge-approval.ts";
import {
	HOST_MERGE_TOOL,
	type HostExecutedChange,
	type HostMergeHold,
	hostExecutedChange,
	hostMergeApprovalKey,
	landedDependencyPaths,
	recordDependencyChange,
	recordHostMergeApproval,
	shownPaths,
} from "./merge-gate.ts";
import {
	checkoutHold,
	landingBranch,
	redHold,
	releaseCheckoutHold,
} from "./merge-holds.ts";
import {
	endDecision,
	endedByOwner,
	forgetDecision,
	ownerAnswered,
	ownerDecision,
} from "./owner-decision.ts";
import {
	type ChangedBy,
	type CheckLine,
	type CheckPlanView,
	type CheckStanding,
	checkLines,
	checkPlanView,
	checksChangedSentence,
	planHash,
	type RunChecks,
	readRunChecks,
	runChecksKey,
	startingRunChecks,
	TASK_CHECK_KEPT_FAILED,
	WAITS,
} from "./run-checks.ts";
import { planWithout, stopKey } from "./stopped-checks.ts";
import type { VerificationPlan } from "./tasks/types.ts";
import {
	CardUnsettledError,
	orUnreadable,
	UnreadableCardError,
} from "./unreadable-card.ts";

/**
 * One FIFO worker per project, one in-flight job, merging into the recorded
 * integration branch in the host-owned landing repository (`host-git/landing.ts`):
 * no work tree, no repository config, so no hook, filter or merge driver can
 * run. The ref then moves by compare-and-swap. Job flow:
 *
 *   queued → merging → merged
 *               │(conflict)
 *               ▼
 *           rebasing → reverifying → merging(retry, once) → merged
 *               │(conflict)   │(fail)        │(conflict again)
 *               └──────────► parked ──requeued by retryParked()──► queued
 *                                │
 *                        (parkRetries ≥ MAX_PARK_RETRIES)
 *                                ▼
 *                        onParked (settle merge_parked: the brain decides)
 *                                │  │
 *                        (retry) │  │ (abandon / sendToReady)
 *                                ▼  ▼
 *                            queued  abandoned
 *
 * A merge commit that changes host-executed files stops at `held` on an
 * ask-first card (`merge-gate.ts`), on both the first and the rebased attempt.
 * Approval requeues it; the retry lands only the content that was approved.
 *
 * An approval can be withdrawn while its job waits (`merge-approval.ts`).
 * A job in any state that is not terminal then ends in `cancelled`: at once
 * through `cancelForTask`/`cancelForRun`, and in any case at the checks before
 * a job is worked on, before a parked job is retried, and last inside the
 * landing section (`landing-gate.ts`), where the branch moves. No write moves
 * a job out of a terminal state.
 *
 * Git says what landed. A job whose pinned commit is on its target is recorded
 * `merged` before anything may cancel, requeue or judge it (`settle`), whatever
 * failed after the ref moved and whether or not the queue is paused. The record
 * is written first and leaves a `landing_open:<runId>` row until the task is
 * closed; `reconcile` (every tick, every board scan, boot) finishes the rest.
 *
 * Red-main pauses the queue: jobs stay queued instead of bouncing to review.
 * Each state change commits before the next action, so a crash resumes
 * deterministically (reconcile resets in-flight jobs to queued).
 *
 * A park is usually a stale conflict (target moved while the job queued), so
 * `park()` retries automatically, bounded by `MAX_PARK_RETRIES`, before calling
 * `onParked` to escalate. Retries reuse the same run, workspace and branch;
 * nothing is discarded. `retryParked()` runs off the maintenance cadence,
 * which is enough backoff.
 *
 * After escalation the operator can `retry`, `abandon` or `sendToReady`;
 * `abandoned` is the terminal state of the latter two. `retry` stays available
 * because a human may have merged the conflicting change since the last pass.
 */

/** Parks a job survives before `park()` stops retrying and escalates. */
const MAX_PARK_RETRIES = ESCALATE_AFTER_SWEEPS;
/** Unexpected errors in a row before a job is set aside. */
const MAX_UNEXPECTED_ERRORS = 3;
/** The park reason of such a job: the host's words; the error is in the log. */
const SET_ASIDE =
	"mfw hit an unexpected error several times in a row while landing this, and set it aside";

/**
 * How long a run may be `merging` with no job before the queue takes it for
 * lost: the state is written a moment before the job is.
 */
const JOB_DUE_MS = 5 * 60_000;

export interface MergeJobView {
	id: number;
	runId: string;
	taskId: string | null;
	branch: string;
	targetBranch: string;
	workspacePath: string | null;
	attempt: number;
	parkRetries: number;
}

export interface MergeQueueDeps {
	/**
	 * The other repository this machine's records give a job's run to
	 * (`claimedByAnother`), or null. Such a job is never settled, merged or
	 * pushed: a copy would publish to the remote it shares with the original.
	 * Nothing else holds finished work, and `heldJobs` names every one held.
	 */
	heldElsewhere?: (runId: string) => Promise<{ root: string | null } | null>;
	/** A run folder a project recorded, or null when it is not this repository's. */
	ownRunPath?: (path: string | null) => string | null;
	handle: ProjectDbHandle;
	bus: EventBus;
	projectRoot: string;
	log: Logger;
	/** The clock a refused landing's next try is timed by (`landing-block.ts`).
	 *  Absent: the machine's. */
	now?: () => number;
	/** Shared with the board's writer, so an approval follows the daemon's own
	 *  card writes. Absent (no real board) = a ledger of the queue's own. */
	ledger?: CardLedger;
	/**
	 * The paths this project's approved dev environment covers, read when a
	 * merge is judged: changing one is ask-first, and invalidates the approval.
	 */
	envProtectedPaths?: () =>
		| readonly string[]
		| ((path: string) => boolean)
		| Promise<readonly string[] | ((path: string) => boolean)>;
	/**
	 * The task's status, claim and card seal as the board holds them now, or
	 * null when it has no such task. What an approval is sealed to and
	 * re-checked against. It must not write the board.
	 */
	approvalTask: (taskId: string) => Promise<ApprovalTask | null>;
	/**
	 * Whether the files `approvalTask` reads are the board the daemon believes.
	 * False (a suspended board, another branch checked out) means a card that
	 * reads as moved or gone proves nothing, so nothing is cancelled for what
	 * it reads. Absent = the board is always believed.
	 */
	boardTrusted?: () => Promise<boolean>;
	/**
	 * The project's part of the checks: which policies are in force now, for
	 * the re-check of an approval, and what a job with no task carries.
	 */
	checkPolicy: Pick<CheckPolicy, "inForce" | "change" | "standing">;
	/**
	 * An approval that needed no person was not given: the run's checks are no
	 * longer the ones it may be approved under (`run-checks.ts`). Puts the
	 * work in front of the owner. Nothing was queued.
	 */
	onChecksHeld?: (
		held: { runId: string; taskId: string },
		sentence: string,
		/** Held for a decision of the owner's, not for its checks. */
		ownersDecision?: boolean,
	) => Promise<void>;
	/**
	 * After a job is cancelled: close its run and release what only the job
	 * held. Failures only log; the job is already cancelled.
	 */
	onCancelled?: (
		job: CancelledJob,
		cause: CancelCause,
		actor: CancelActor,
	) => Promise<void>;
	/**
	 * A run left `merging` with no job to end it: close it and hand its work to
	 * a person. Nothing is merged.
	 */
	onStranded?: (runId: string, taskId: string | null) => Promise<void>;
	/**
	 * Run the approved checks on the rebased branch. `checks` is the snapshot
	 * the approval carries and all there is to run (`landing-verify.ts`): the
	 * queue never asks what the task or the project requires now. `crashed`
	 * mirrors `VerificationResult.crashed`: a check process died to a signal,
	 * so `!passed` alone does not mean the rebase broke anything.
	 */
	reverify: (
		job: MergeJobView,
		/** The target's tip as a commit id: a ref could move before the gate reads it. */
		baseSha: string,
		/** The exact rebased commit to check; a pass pins the job to it. */
		tipSha: string,
		checks: LandingChecks,
	) => Promise<{ passed: boolean; detail?: string; crashed?: boolean }>;
	/**
	 * Run the approved checks on the merge commit itself (after the board
	 * restore) before it lands, in a disposable host-owned clone. Absent
	 * (workspace projects) means no pre-landing verification. A failure parks
	 * the job as `reverify`.
	 */
	verifyMerge?: (
		job: MergeJobView,
		mergeSha: string,
		checks: LandingChecks,
	) => Promise<{ passed: boolean; detail?: string; crashed?: boolean }>;
	/**
	 * Rebase a clone run's quarantine ref onto `onto` in a host-owned scratch
	 * clone, moving the ref to the result on success. Absent (workspace
	 * projects) means a clone run's conflict parks without a rebase.
	 * `publishing` is told the result before the ref moves to it.
	 */
	rebaseClone?: (
		job: MergeJobView,
		onto: string,
		publishing: (tip: string) => Promise<void>,
	) => Promise<
		| { ok: true }
		| { ok: false; kind: "conflict"; paths: string[]; detail: string }
		| { ok: false; kind: "error"; detail: string }
	>;
	/** Post-merge tail of the owning run's journal (release task → done, etc.). */
	onMerged: (job: MergeJobView, sha: string) => Promise<void>;
	/** Parked tail: settle `merge_parked` for the brain (task back to ready, run terminal, workspace preserved, job abandoned). */
	onParked: (
		job: MergeJobView,
		reason: string,
		kind: "conflict" | "reverify",
	) => Promise<void>;
	/**
	 * Restore the task's claim before `retry` re-queues a parked job:
	 * `onParked` released it, and `onMerged`/`onParked` only update status
	 * when the claim matches the runId.
	 */
	reclaimTask?: (job: MergeJobView) => Promise<void>;
	/** Move the task to `ready`; the job is abandoned as in `abandon`. */
	sendTaskToReady?: (job: MergeJobView) => Promise<void>;
	/**
	 * The paths a landed merge changed, before `merge.completed` is recorded;
	 * null when they could not be listed. Armed triggers touching them disarm.
	 */
	onLandedPaths?: (paths: readonly string[] | null) => Promise<unknown>;
	/** Publish the target branch after each merge lands. Absent or disabled
	 *  leaves the branch local, which is the default. */
	push?: PushSettings;
	/** Where the host-owned landing repositories live. Default: the daemon home. */
	landingRoot?: string;
	/**
	 * Live self-repair setting. A callback because the queue is built before the
	 * scheduler and the setting can change without a restart. When enabled, a
	 * non-escalated `main_red` admits its repair run (or the cause task's job
	 * before a run is recorded); other jobs stay queued.
	 */
	selfRepairMainRed?: () => boolean;
	/** Told what the owner wrote or accepted as checks, so that one they had
	 *  stopped requiring is an ordinary one again. */
	ownerRequires?: (checks: readonly Check[]) => Promise<void>;
}

/** The checks saved now that `ran` does not hold. */
const addedSince = (ran: LandingChecks, saved: LandingChecks) =>
	missing(checksOf(saved.plan), checksOf(ran.plan));

interface CancelledJob {
	id: number;
	runId: string;
	taskId: string | null;
	targetBranch: string;
}

/** A refused withdrawal of work that is already on the integration branch. */
export class AlreadyLandedError extends Error {
	constructor(
		readonly taskId: string,
		targetBranch: string,
	) {
		super(alreadyLandedSentence(targetBranch));
		this.name = "AlreadyLandedError";
	}
}

/** A refused stop of a run that has nothing left to run: its work waits to land. */
export class RunAwaitingLandingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RunAwaitingLandingError";
	}
}

/** The row that says a recorded landing still has its task to close. */
const landingKey = (runId: string): string => `landing_open:${runId}`;

type OpenLanding = {
	jobId: number;
	sha: string;
	/** Whether `merge.completed` is recorded. */
	announced: boolean;
};

/** A repeat approval of a job whose task no longer reads as it was approved. */
class ApprovalOutdatedError extends Error {
	constructor() {
		super(PLAIN.approvalOutdated);
		this.name = "ApprovalOutdatedError";
	}
}

/** The checks a person was shown are not the ones their approval would run. */
export class ChecksMovedError extends Error {
	constructor() {
		super(PLAIN.checksMoved);
		this.name = "ChecksMovedError";
	}
}

/** An approval that names no checks, for checks nobody has accepted. */
export class ChecksUnreadError extends Error {
	constructor() {
		super(PLAIN.checksUnread);
		this.name = "ChecksUnreadError";
	}
}

/** The project's checks as the owner is shown them, to accept or not. */
export interface ProjectChecksView {
	/** The saved checks look for nothing but a difference, or for nothing. */
	onlyDefault: boolean;
	/** `changed` / `never`: the saved checks are not accepted. */
	state: "accepted" | "changed" | "never";
	/** Names the saved checks shown: accepting takes it back. */
	hash: string;
	now: CheckLine[];
	/** The accepted ones, when they are not the saved ones. */
	was: CheckLine[] | null;
	/** Who changed them; empty when nothing changed. */
	changes: { by: ChangedBy; at: number | null }[];
	/** Merges waiting for the owner's one answer about the project. */
	waiting: number;
	/** The accepted check prefix is not the saved one: old and new cannot run
	 *  side by side. */
	prefixChanged: boolean;
}

/** What became of a request to queue a run's work. */
export type Enqueued =
	| { queued: true }
	/** Held for the owner, who is told `why`: nothing was queued. */
	| { queued: false; why: string };

/** Why a job waits, and the standing it was judged on: once that changes, it
 *  is judged again. */
type LandingWait = { key: string; why: keyof typeof WAITS };

/** See `MergeQueue.waitingOn`. */
export type JobWait = LandingWait["why"] | "held_elsewhere";

/** What stops the queue taking a queued job now (`MergeQueue.notRunning`). */
export type NotNow =
	/** `branch`: where mfw lands, which is not checked out. */
	| { at: "checkout"; branch: string }
	/** A red that does not let it through, and the branch it is about, when its
	 *  record names it. */
	| { at: "red"; branch: string | null }
	/** Another repository holds its run. */
	| { at: "elsewhere" }
	| { at: "project"; why: LandingWait["why"] }
	/** Its refused landing is not due another try. */
	| { at: "backoff" };

const waitKeyOf = (runId: string): string => `landing_wait:${runId}`;

/** The row behind the note that a landing ran checks no longer saved. */
export const CHECKS_KEPT_KEY = "checks_kept:";

/** What a pass runs beyond what is saved, and so what a failure may mean. */
type Kept = Extract<LandingDecision, { ask: null }>["kept"];
const NOTHING_KEPT: Kept = { project: [], task: [] };

/** The job was cancelled (or ended) under the worker: it stops where it is. */
class JobEndedError extends Error {}

/** The filter of every state write: a job that has ended is never written. */
const stillOpen = () => notInArray(mergeJobs.state, [...TERMINAL_JOB_STATES]);

export interface PushSettings {
	enabled: boolean;
	remote: string;
	/** The owner-approved destination, from the daemon home. Never read from the repository. */
	url?: string;
	/** Allow `url` to be a local path, whose receive hooks then run on this host. */
	allowLocalUrl?: boolean;
}

const IN_FLIGHT = ["merging", "rebasing", "reverifying"] as const;
/** Say that a waiting job's state changed, in the transaction that changed it. */
const progress = (
	tx: ProjectDbTx,
	job: { runId: string; taskId?: string | null },
	state: "queued" | "merging" | "rebasing" | "reverifying" | "closed",
) =>
	appendEvent(tx, {
		type: "merge.progress",
		taskId: job.taskId ?? undefined,
		runId: job.runId,
		payload: { state },
	});

/** Waiting, with nothing but its approval between it and the branch. */
const WAITING = ["queued", "held"] as const;

async function writeApproval(
	tx: ProjectDbTx,
	record: MergeApproval,
): Promise<void> {
	await tx
		.insert(engineKv)
		.values({
			key: mergeApprovalKey(record.runId),
			value: record,
			updatedAt: new Date(),
		})
		.onConflictDoUpdate({
			target: engineKv.key,
			set: { value: record, updatedAt: new Date() },
		});
}

/** How the landing section ended. */
type LandResult = "merged" | "deferred" | "cancelled" | "paused";

/** How a pass over one job ended. */
type Outcome = LandResult | "parked" | "held" | "waiting" | "unjudged";

/** `engine_kv` row behind the `push_refused` inbox item; gone once a push succeeds. */
export const PUSH_REFUSED_KEY = "push_refused";

export class MergeQueue {
	/** Shared with everything that withdraws work (`TaskService`, lifecycle). */
	readonly gate = new LandingGate();

	private readonly ledger: CardLedger;

	/** Errors in a row, by job, that nothing expected. */
	private readonly unexpected = new Map<number, number>();
	/** When a job was last put back without landing, in turns of this counter. */
	private readonly putBackAt = new Map<number, number>();
	private turn = 0;
	/** Jobs this process is working on now; any other in-flight one is orphaned. */
	private readonly working = new Set<number>();
	/** Landings being closed now: closing one can scan the board, which reconciles. */
	private readonly finishing = new Set<number>();

	/** Mutable so settings can flip publishing without a restart; affects only
	 *  what happens after a merge. */
	private push: PushSettings;

	constructor(private readonly deps: MergeQueueDeps) {
		this.ledger = deps.ledger ?? new CardLedger(deps.handle);
		this.push = deps.push ?? { enabled: false, remote: "origin" };
	}

	get pushOnMerge(): boolean {
		return this.push.enabled;
	}

	setPushOnMerge(on: boolean): void {
		this.push = { ...this.push, enabled: on };
	}

	private landing(): Promise<LandingRepo> {
		return ensureLandingRepo(this.deps.projectRoot, this.deps.landingRoot);
	}

	/**
	 * Idempotent by runId (UNIQUE). The job is pinned to the commit the verifier
	 * passed. A run with no checks has none, so it is pinned to its tip as read
	 * here; `requireVerified` (set whenever the run has checks) refuses that.
	 */
	async enqueue(job: {
		runId: string;
		taskId?: string | null;
		branch: string;
		targetBranch: string;
		requireVerified?: boolean;
		/** A person's decision on this run (never the brain's): see `ownerApproval`. */
		ownerApproved?: "review" | "select_winner";
		/**
		 * The owner said yes to a card that named this run (`owner-authority.ts`):
		 * what its content approves was recorded with the card, so the click is
		 * not read again as approving what is in the run now.
		 */
		cardApproved?: true;
		/**
		 * With a review: the hash of the checks the person was shown
		 * (`CheckPlanView.hash`). Required once they are not the ones the run
		 * was verified under.
		 */
		seenChecks?: string;
		/** The commit the person was shown: the job pins it, or is not made. */
		reviewedCommit?: string;
		/** See `MergeApproval.waitsInReview`. */
		waitsInReview?: boolean;
	}): Promise<Enqueued> {
		const [run] = await this.deps.handle.db
			.select({ verifiedSha: runs.verifiedSha })
			.from(runs)
			.where(eq(runs.id, job.runId));
		const verified = run?.verifiedSha ?? null;
		if (!verified && job.requireVerified) {
			throw new Error(
				`run ${job.runId} has no verified commit recorded, so it cannot be queued to merge`,
			);
		}
		// An unverified job whose tip cannot be read is queued with no pin, which
		// lands nothing: `tryMerge` merges the pinned commit alone.
		const pinned = verified ?? (await this.sourceTip(job).catch(() => null));
		if (job.reviewedCommit && pinned !== job.reviewedCommit) {
			throw new ChangeNotApprovableError(PLAIN.changeMoved);
		}
		const approved =
			job.ownerApproved && pinned && !job.cardApproved
				? await this.ownerApproval(job.runId, pinned)
				: null;
		const by: ApprovedBy = job.ownerApproved
			? `owner:${job.ownerApproved}`
			: "auto";
		const queued: Awaited<ReturnType<typeof progress>>[] = [];
		let policies: string[] = [];
		const insert = async (task: ApprovalTask | null, run?: LandingChecks) => {
			const checks = run ?? task?.checks ?? (await this.projectOnlyChecks());
			return this.deps.handle.withTx(async (tx) => {
				const [existing] = await tx
					.select()
					.from(mergeJobs)
					.where(eq(mergeJobs.runId, job.runId));
				if (
					existing &&
					(existing.state === "cancelled" || existing.state === "abandoned")
				) {
					// A replay of the host's own enqueue never revives a withdrawn
					// job; a person's new approval replaces it with a new job.
					if (!job.ownerApproved) return existing;
					await tx.delete(mergeJobs).where(eq(mergeJobs.id, existing.id));
				}
				const inserted = await tx
					.insert(mergeJobs)
					.values({
						runId: job.runId,
						taskId: job.taskId ?? null,
						branch: job.branch,
						targetBranch: job.targetBranch,
						verifiedSha: pinned,
						enqueuedAt: new Date(),
						updatedAt: new Date(),
					})
					.onConflictDoNothing()
					.returning({ id: mergeJobs.id });
				// Only with a new job: one already waiting on a card needs that card's answer.
				if (inserted.length === 0) return null;
				queued.push(await progress(tx, job, "queued"));
				if (job.ownerApproved) {
					const pick = await ownerAnswered(tx, job.runId);
					if (pick) {
						queued.push(pick);
						picked = true;
					}
				}
				const record: MergeApproval = {
					by,
					runId: job.runId,
					commit: pinned,
					verified: verified !== null,
					at: Date.now(),
					card: task?.card ?? null,
					substance: task?.substance ?? null,
					checks,
					policies,
					ownerReviewed: reviewed,
					waitsInReview: job.waitsInReview === true,
				};
				await writeApproval(tx, record);
				if (approved && pinned) {
					await recordHostMergeApproval(
						tx,
						job.runId,
						approved.fingerprint,
						by,
						pinned,
					);
				}
				return null;
			});
		};
		// A review is a person looking at the checks; every other approval,
		// the pick of a winner included, rests on nobody having changed them.
		const reviewed = job.ownerApproved === "review";
		let held: string | null = null;
		/** Set when this approval is what picked the attempt. */
		let picked = false;
		const untrustedBoard = (id: string) =>
			new CardUnsettledError(id, "the board on disk is not believed");
		const record = async () => {
			// Only the picked attempt of a group gets a job, whoever asks. A replay
			// of an enqueue that has its job asks for nothing new.
			const boardTrustedNow = async () =>
				!this.deps.boardTrusted || (await this.deps.boardTrusted());
			if (job.ownerApproved && job.taskId && !(await boardTrustedNow()))
				throw untrustedBoard(job.taskId);
			if (job.taskId && !(await this.alreadyQueued(job))) {
				const trusted = await boardTrustedNow();
				const refused = await pickRefusal(
					this.deps.handle.db,
					job.taskId,
					job.runId,
					trusted ? await orUnreadable(this.readTask(job.taskId)) : "unknown",
					job.ownerApproved !== undefined,
				);
				if (refused) throw new ChangeNotApprovableError(refused);
			}
			if (reviewed && job.taskId) {
				await this.ledger.exclusive(async () => {
					if (!(await boardTrustedNow()))
						throw untrustedBoard(job.taskId as string);
					const task = await this.readTask(job.taskId as string);
					if (task)
						await this.assertSeen(
							job.runId,
							job.taskId as string,
							task,
							job.seenChecks,
						);
				});
			}
			if (job.ownerApproved) {
				await this.renewApproval(
					job.runId,
					`owner:${job.ownerApproved}`,
					reviewed ? job.seenChecks : undefined,
				);
			}
			// No daemon write may fall between reading the card and keeping its seal.
			const dead = await this.ledger.exclusive(async () => {
				const trusted = await boardTrustedNow();
				if (job.ownerApproved && job.taskId && !trusted)
					throw untrustedBoard(job.taskId);
				policies = await this.deps.checkPolicy.inForce();
				const task =
					job.taskId && trusted ? await this.readTask(job.taskId) : null;
				// What an unattended landing would run now.
				let unattended: LandingDecision | null = null;
				// A task that is gone is not judged: its job cannot land.
				const judged = task !== null || !job.taskId;
				if (judged && !(await this.alreadyQueued(job))) {
					// Judged on the reading the approval is sealed to.
					if (reviewed) {
						if (task)
							await this.assertSeen(
								job.runId,
								job.taskId as string,
								task,
								job.seenChecks,
								policies,
							);
					} else {
						unattended = await this.decide(
							job.taskId,
							task,
							job.runId,
							job.ownerApproved !== undefined,
						);
						// A question about this task alone goes to the owner now; one
						// about the project waits in the queue for their one answer.
						if (unattended.ask?.scope === "task" && task) {
							held =
								unattended.ask.why === "owners_decision"
									? PLAIN.waitsOnYourDecision
									: checksChangedSentence(
											checkPlanView(
												await this.standing(
													job.runId,
													job.taskId as string,
													task,
												),
												policies,
											),
										);
							return null;
						}
					}
				}
				const withdrawn = await insert(
					task,
					unattended?.ask === null ? unattended.run : undefined,
				);
				// The owner named the checks on their screen: these ones.
				if (
					reviewed &&
					task &&
					job.seenChecks === planHash(task.checks, policies)
				)
					await this.acceptShown(job.taskId as string, task);
				return withdrawn;
			});
			this.deps.bus.publish(queued.splice(0));
			// The replayed step marked its run `merging` again: close it again.
			if (dead)
				await this.afterCancel(
					dead,
					dead.state === "abandoned" ? "abandoned" : "run_gone",
					"host",
				);
		};
		// Nor a change to what the task asks for: it waits its turn.
		await (job.taskId ? this.gate.serial(job.taskId, record) : record());
		if (picked) await this.cancelOtherAttempts(job.runId);
		if (held === null) return { queued: true };
		this.deps.log.warn(
			{ runId: job.runId, taskId: job.taskId },
			"the run's checks changed: held for the owner",
		);
		// Outside the task's gate: putting it in review writes the card.
		await this.deps.onChecksHeld?.(
			{ runId: job.runId, taskId: job.taskId as string },
			held,
			held === PLAIN.waitsOnYourDecision,
		);
		return { queued: false, why: held };
	}

	/** A replay of an enqueue that already queued, or already ended, its job. */
	private async alreadyQueued(job: {
		runId: string;
		ownerApproved?: unknown;
	}): Promise<boolean> {
		const row = await this.jobByRun(job.runId);
		if (!row) return false;
		return !(
			job.ownerApproved &&
			(row.state === "cancelled" || row.state === "abandoned")
		);
	}

	/**
	 * A person approves the checks they were shown and no others. With none
	 * named, only the checks the run was verified under, unchanged, pass.
	 */
	private async assertSeen(
		runId: string,
		taskId: string,
		task: ApprovalTask,
		seen: string | undefined,
		policies?: string[],
	): Promise<void> {
		const inForce = policies ?? (await this.deps.checkPolicy.inForce());
		if (seen !== undefined) {
			if (seen !== planHash(task.checks, inForce)) throw new ChecksMovedError();
			return;
		}
		const now = await this.standing(runId, taskId, task);
		if (checkPlanView(now, inForce).changed) throw new ChecksUnreadError();
	}

	// ---------- the checks a run is judged by (`run-checks.ts`) and the
	// owner's baseline for them (`checks-baseline.ts`) ----------

	/** The record a new run of `taskId` starts with; null when it has none. */
	async startingChecks(taskId: string): Promise<RunChecks | null> {
		const at = Date.now();
		const task = await this.readTask(taskId);
		return task ? startingRunChecks(task, at) : null;
	}

	async runChecks(runId: string): Promise<RunChecks | null> {
		const [row] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, runChecksKey(runId)));
		return readRunChecks(row?.value);
	}

	/** The task's floor; a task with no row has none yet. */
	async taskBaseline(taskId: string): Promise<TaskBaseline> {
		return (await this.storedBaseline(taskId)) ?? noTaskBaseline();
	}

	private async storedBaseline(taskId: string): Promise<TaskBaseline | null> {
		const [row] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, taskBaselineKey(taskId)));
		return row ? readTaskBaseline(row.value) : null;
	}

	/**
	 * The task as the board holds it now, with the checks an approval given now
	 * would carry: the project's as the config file holds them, which a landing
	 * runs whatever this daemon booted with.
	 */
	private async readTask(taskId: string): Promise<ApprovalTask | null> {
		const task = await this.deps.approvalTask(taskId);
		if (!task) return null;
		const { fileChecks } = await this.deps.checkPolicy.standing();
		return { ...task, checks: combinedWith(fileChecks, task.taskPlan) };
	}

	/**
	 * The rule for a landing without a click (`automatic-landing.ts`), now. For
	 * the landing of `runId` that the owner did not give (`byOwner`, by default
	 * as its stored approval says), a task with a decision of theirs asks them
	 * (`owner-decision.ts`): whatever run it is, none goes around it.
	 */
	private async decide(
		taskId: string | null | undefined,
		task: ApprovalTask | null,
		runId?: string,
		byOwner?: boolean,
	): Promise<LandingDecision> {
		if (taskId && runId && (await this.waitsOnOwner(taskId, runId, byOwner)))
			return { ask: { scope: "task", why: "owners_decision" } };
		return automaticLanding({
			projectBaseline: await this.projectBaseline(),
			saved: (await this.deps.checkPolicy.standing()).fileChecks,
			task:
				taskId && task
					? {
							plan: task.taskPlan,
							baseline:
								(await this.storedBaseline(taskId)) ??
								seenBaseline(task.taskPlan),
						}
					: null,
		});
	}

	private async waitsOnOwner(
		taskId: string,
		runId: string,
		byOwner: boolean | undefined,
	): Promise<boolean> {
		const decided = await ownerDecision(this.deps.handle.db, taskId);
		if (!decided) return false;
		// What they decided on, while that stands, is theirs however its job was
		// marked: only what comes after it waits.
		if (decided.runId === runId && decided.ended === null) return false;
		const approval = await this.approvalRecord(runId);
		if (
			byOwner ??
			(approval !== null && (approval.by !== "auto" || approval.ownerReviewed))
		)
			return false;
		// The host's own repair is no result of the task's work.
		const [run] = await this.deps.handle.db
			.select({ kind: runs.kind })
			.from(runs)
			.where(eq(runs.id, runId));
		return run?.kind !== "repair";
	}

	async projectBaseline(): Promise<ProjectBaseline | null> {
		const [row] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, PROJECT_BASELINE_KEY));
		return readProjectBaseline(row?.value);
	}

	/** Read and rewrite one stored value in one transaction. */
	private async updateStored<T extends object>(
		key: string,
		next: (stored: unknown) => T | null,
	): Promise<void> {
		await this.deps.handle.withTx(async (tx) => {
			const [row] = await tx
				.select()
				.from(engineKv)
				.where(eq(engineKv.key, key));
			const made = next(row?.value);
			if (made === null || stableJson(made) === stableJson(row?.value)) return;
			const value = made as Record<string, unknown>;
			await tx
				.insert(engineKv)
				.values({ key, value, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value, updatedAt: new Date() },
				});
		});
	}

	/** `unseen`: what a task with no row starts from. */
	private updateTaskBaseline(
		taskId: string,
		unseen: () => TaskBaseline,
		next: (baseline: TaskBaseline) => TaskBaseline,
	): Promise<void> {
		return this.updateStored(taskBaselineKey(taskId), (stored) =>
			next(stored === undefined ? unseen() : readTaskBaseline(stored)),
		);
	}

	private updateProjectBaseline(
		next: (baseline: ProjectBaseline | null) => ProjectBaseline | null,
	): Promise<void> {
		return this.updateStored(PROJECT_BASELINE_KEY, (stored) =>
			next(readProjectBaseline(stored)),
		);
	}

	/**
	 * The owner added the project, or otherwise stands behind the checks this
	 * daemon runs. Nothing is accepted while the config file asks for others.
	 */
	async ownerAcceptsProjectChecks(): Promise<void> {
		const { fileChecks } = await this.deps.checkPolicy.standing();
		await this.updateProjectBaseline(() => acceptedProject(fileChecks));
	}

	/**
	 * The daemon created a task: it starts with a baseline of its own.
	 * `inherited`: the checks the owner had accepted on the tasks it was made
	 * from.
	 */
	async taskCreated(
		taskId: string,
		by: ContentAuthor,
		plan: VerificationPlan | null,
		inherited?: Inherited,
	): Promise<void> {
		const created = createdBaseline(by, plan, Date.now(), inherited);
		await this.updateStored(taskBaselineKey(taskId), () => created);
	}

	/** A card with no row of its own was read: what it holds is its floor. */
	async taskChecksSeen(
		taskId: string,
		plan: VerificationPlan | null,
	): Promise<void> {
		// Asked of every card at every load: a transaction only with news.
		if (await this.storedBaseline(taskId)) return;
		await this.updateStored(taskBaselineKey(taskId), (stored) =>
			stored === undefined ? seenBaseline(plan) : null,
		);
	}

	/** A task is gone: its floor passes to no card that takes its number. */
	async taskRemoved(taskId: string): Promise<void> {
		await this.deps.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, taskBaselineKey(taskId))),
		);
	}

	/** The owner took the command `key` names off this task (`stopKey`): it
	 *  leaves the floor, whether or not the card still held it. */
	async retireTaskCheck(taskId: string, key: string): Promise<void> {
		await this.updateStored(taskBaselineKey(taskId), (stored) => {
			if (stored === undefined) return null;
			const baseline = readTaskBaseline(stored);
			if (baseline.unreadable) return null;
			const gone = new Set(
				baseline.required.filter((c) => stopKey(c) === key).map(checkKey),
			);
			return {
				...baseline,
				required: baseline.required.filter((c) => !gone.has(checkKey(c))),
				unvouched: baseline.unvouched.filter((k) => !gone.has(k)),
			};
		});
	}

	/**
	 * The OWNER stops requiring the command `key` names: it leaves the project's
	 * checks, accepted (here) and saved (`saveProject` writes the settings
	 * without it), and every approval still waiting. Nothing else changes in any
	 * of them, and nothing is accepted by it that was not accepted before.
	 */
	async ownerStopsCheck(
		by: Actor,
		key: string,
		saveProject: () => Promise<unknown>,
	): Promise<void> {
		requireOwner(by);
		const drop = new Set([key]);
		// First: until the file follows, what runs is both, which is stricter.
		await this.updateProjectBaseline((baseline) => {
			if (!baseline) return null;
			const checks = {
				...baseline.checks,
				mergeChecks: planWithout(baseline.checks.mergeChecks, drop),
			};
			return { ...baseline, checks, digest: policyDigest(checks) };
		});
		await this.projectSettingsChange("owner", saveProject);
		await this.ledger.exclusive(async () => {
			const waiting = await this.deps.handle.db
				.select({ runId: mergeJobs.runId })
				.from(mergeJobs)
				.where(inArray(mergeJobs.state, [...WAITING]));
			for (const { runId } of waiting) {
				const approval = await this.approvalRecord(runId);
				const plan = approval?.checks?.plan;
				if (!approval?.checks || !plan) continue;
				const rest = planWithout(plan, drop);
				if (rest === plan) continue;
				const checks = { ...approval.checks, plan: rest };
				await this.deps.handle.withTx((tx) =>
					writeApproval(tx, { ...approval, checks }),
				);
			}
		});
	}

	/** A write through the daemon changed a task's own checks. */
	async taskChecksChanged(
		taskId: string,
		by: ContentAuthor,
		from: VerificationPlan | null,
		to: VerificationPlan | null,
	): Promise<void> {
		const at = Date.now();
		await this.updateTaskBaseline(
			taskId,
			() => seenBaseline(from),
			(baseline) => changedBaseline(baseline, { at, by, from, to }),
		);
	}

	/**
	 * The owner approved the plan they were shown: it is the TASK's floor now.
	 * Never the project's, which has its own action.
	 */
	private async acceptShown(taskId: string, task: ApprovalTask): Promise<void> {
		await this.updateTaskBaseline(taskId, noTaskBaseline, (baseline) =>
			approvedBaseline(baseline, task.taskPlan),
		);
		await this.deps.ownerRequires?.(checksOf(task.taskPlan));
	}

	/** Everything a person's view of a run's checks is built from, read now. */
	private async standing(
		runId: string,
		taskId: string,
		task: ApprovalTask,
	): Promise<CheckStanding> {
		return {
			record: await this.runChecks(runId),
			taskPlan: task.taskPlan,
			taskBaseline:
				(await this.storedBaseline(taskId)) ?? seenBaseline(task.taskPlan),
			projectBaseline: await this.projectBaseline(),
			policy: await this.deps.checkPolicy.standing(),
		};
	}

	// ---------- the project's checks, accepted only by their own action ----------

	async projectChecks(): Promise<ProjectChecksView> {
		const now = await this.deps.checkPolicy.standing();
		const baseline = await this.projectBaseline();
		const accepted = projectAccepted(baseline, now.file);
		const lines = (checks: typeof now.fileChecks) =>
			checkLines({
				plan: combinedPlan(checks.mergeChecks, null),
				prefix: checks.checkPrefix,
			});
		const queued = await this.deps.handle.db
			.select({ runId: mergeJobs.runId, taskId: mergeJobs.taskId })
			.from(mergeJobs)
			.where(eq(mergeJobs.state, "queued"));
		let waiting = 0;
		for (const job of queued) if (await this.stillWaits(job)) waiting++;
		return {
			onlyDefault: checksOf(now.fileChecks.mergeChecks).every(
				(c) => "diff_against_base" in c,
			),
			state: accepted ? "accepted" : baseline ? "changed" : "never",
			hash: now.file,
			now: lines(now.fileChecks),
			was: !accepted && baseline ? lines(baseline.checks) : null,
			// With nothing accepted before, nothing was changed from anything.
			changes:
				accepted || !baseline
					? []
					: baseline.changes.length
						? baseline.changes.map((c) => ({ by: c.by, at: c.at }))
						: [{ by: "outside", at: null }],
			waiting,
			prefixChanged:
				baseline !== null &&
				baseline.checks.checkPrefix !== now.fileChecks.checkPrefix,
		};
	}

	/**
	 * The owner accepts the project's saved checks, naming the ones shown. This
	 * covers every task of the project, so nothing else calls it; every merge
	 * waiting for it is judged again.
	 */
	async acceptProjectChecks(by: Actor, seen: string): Promise<void> {
		// The one thing that moves what is accepted without a settings save.
		requireOwner(by);
		const now = await this.deps.checkPolicy.standing();
		if (seen !== now.file) throw new ChecksMovedError();
		await this.updateProjectBaseline(() => acceptedProject(now.fileChecks));
		await this.deps.ownerRequires?.(checksOf(now.fileChecks.mergeChecks));
		await this.checksRetired();
	}

	/**
	 * Checks may have been retired, or the project's, saved or accepted, may be
	 * others now. That one which is gone ever passed is forgotten at once. A red
	 * branch is not touched: only the sweep and the owner's own stop of a check
	 * end that (`Maintenance`).
	 */
	async checksRetired(): Promise<void> {
		try {
			const { fileChecks } = await this.deps.checkPolicy.standing();
			const project = await projectCheckSet(this.deps.handle.db, fileChecks);
			await forgetRetiredProofs(this.deps.handle, project);
		} catch (err) {
			// The next sweep does the same.
			this.deps.log.warn({ err }, "could not follow the new project checks");
		}
	}

	/** A verification of this run passed, having run exactly `ran`. */
	async recordVerifiedChecks(runId: string, ran: LandingChecks): Promise<void> {
		await this.updateStored(runChecksKey(runId), (stored) => {
			const record = readRunChecks(stored);
			return record ? { ...record, verified: ran } : null;
		});
	}

	/** What a person is shown before approving this run; null with no such task. */
	async checkPlan(
		runId: string,
		taskId: string,
	): Promise<CheckPlanView | null> {
		let task: ApprovalTask | null;
		try {
			task = await this.readTask(taskId);
		} catch (e) {
			if (!(e instanceof UnreadableCardError)) throw e;
			return null;
		}
		if (!task) return null;
		return checkPlanView(
			await this.standing(runId, taskId, task),
			await this.deps.checkPolicy.inForce(),
		);
	}

	/**
	 * The sentence a task waiting for the owner is described by when the checks
	 * of its newest run's work are why, or its approval was withdrawn; null
	 * when neither.
	 */
	async changedChecksNotice(taskId: string): Promise<string | null> {
		const newest = await this.newestWork(taskId);
		if (!newest) return null;
		const withdrawn = newest.cancelled
			? cancelSentence(newest.cancelled)
			: null;
		// A run from before records: the withdrawal is all there is to report.
		const view = (await this.runChecks(newest.runId))
			? await this.checkPlan(newest.runId, taskId)
			: null;
		const checks = view?.changed ? checksChangedSentence(view) : null;
		return [withdrawn, checks].filter(Boolean).join(" ") || null;
	}

	/** Why the newest work of a task in review was handed back from the queue;
	 *  null when it was not. */
	async returnedFromQueue(taskId: string): Promise<CancelCause | null> {
		return (await this.newestWork(taskId))?.cancelled ?? null;
	}

	/** The task's newest run with work, and why its merge job was cancelled. */
	private async newestWork(
		taskId: string,
	): Promise<{ runId: string; cancelled: CancelCause | null } | null> {
		const [newest] = await this.deps.handle.db
			.select({ id: runs.id })
			.from(runs)
			.where(and(eq(runs.taskId, taskId), isNotNull(runs.branch)))
			.orderBy(desc(runs.startedAt))
			.limit(1);
		if (!newest) return null;
		const job = await this.jobByRun(newest.id);
		return {
			runId: newest.id,
			cancelled: job?.state === "cancelled" ? causeOfSentence(job.error) : null,
		};
	}

	/** What a job with no task carries: the project's saved checks alone. */
	private async projectOnlyChecks(): Promise<LandingChecks> {
		const { fileChecks } = await this.deps.checkPolicy.standing();
		return combinedWith(fileChecks, null);
	}

	/** The checks the approval of this run carries; null when it carries none. */
	private async approvedChecks(runId: string): Promise<LandingChecks | null> {
		const [record] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, mergeApprovalKey(runId)));
		return readMergeApproval(record?.value)?.checks ?? null;
	}

	/**
	 * The daemon is changing the project's checks. Only the owner's change can
	 * move what is accepted. An approval a person gave under a set this replaces
	 * with one the owner has not accepted is withdrawn.
	 */
	async projectSettingsChange<T>(
		by: ContentAuthor,
		write: () => Promise<T>,
		/** Which of the project's checks this change writes. */
		wrote = { mergeChecks: false, checkPrefix: false },
	): Promise<T> {
		const out = await this.deps.checkPolicy.change(
			write,
			async (_before, _now, standing) => {
				const at = Date.now();
				const { fileChecks } = standing.now;
				await this.updateProjectBaseline((baseline) => {
					if (by === "owner")
						return ownerSetProject(baseline, {
							before: standing.before.file,
							fileChecks,
							wroteAll:
								wrote.mergeChecks &&
								(fileChecks.checkPrefix === null || wrote.checkPrefix),
						});
					return baseline && standing.before.file !== standing.now.file
						? { ...baseline, changes: [...baseline.changes, { at, by }] }
						: baseline;
				});
			},
		);
		if (by === "owner" && wrote.mergeChecks) {
			const { fileChecks } = await this.deps.checkPolicy.standing();
			await this.deps.ownerRequires?.(checksOf(fileChecks.mergeChecks));
		}
		await this.checksRetired();
		await this.cancelWithdrawn();
		return out;
	}

	/**
	 * A person approving a job that is still waiting approves it anew: the
	 * seal and the checks are taken as they are now, provided everything else the
	 * first approval rested on still holds, what the task asks for included.
	 * Otherwise that approval is withdrawn and this one is refused
	 * (`ApprovalOutdatedError`): the person may not have seen the change.
	 */
	private async renewApproval(
		runId: string,
		by: ApprovedBy,
		seen?: string,
	): Promise<void> {
		const row = await this.jobByRun(runId);
		if (!row || isTerminalJob(row.state)) return;
		const stale = await this.ledger.exclusive(async () => {
			const facts = await this.approvalFacts(row);
			// Nothing is known of the card: the approval is refused, not ended.
			if (facts.unsettled) throw facts.unsettled;
			if (
				row.taskId &&
				this.deps.boardTrusted &&
				!(await this.deps.boardTrusted())
			)
				throw new CardUnsettledError(
					row.taskId,
					"the board on disk is not believed",
				);
			const { approval, task, run } = facts;
			if (seen !== undefined && task && row.taskId)
				await this.assertSeen(runId, row.taskId, task, seen, [
					...facts.evidence.policies,
				]);
			// An approval recorded before the substance was kept can only be
			// matched on the card's content.
			const sameContent =
				!approval ||
				approval.substance !== null ||
				(approval.card !== null && approval.card.hash === task?.card?.hash);
			const renewed: MergeApproval = {
				// The same approval renewed: how it travels with the task stays.
				by: approval?.by ?? by,
				runId,
				commit: approval ? approval.commit : row.verifiedSha,
				verified: approval
					? approval.verified
					: run !== null && run.verifiedSha === row.verifiedSha,
				at: Date.now(),
				card: task?.card ?? null,
				substance: approval?.substance ?? task?.substance ?? null,
				// The person approves what is in force now: that is what runs.
				checks: task?.checks ?? (await this.projectOnlyChecks()),
				policies: [...facts.evidence.policies],
				ownerReviewed:
					approval?.ownerReviewed === true || by === "owner:review",
				waitsInReview: approval?.waitsInReview === true,
			};
			const verdict = approvalStillHolds(row, task, {
				...facts.evidence,
				// Judged where the branch moves, against what is renewed here.
				automatic: null,
				// A policy changed behind the first approval's back is not taken in
				// unseen. One recorded with no checks accepted none.
				approval: approval?.checks
					? { ...renewed, policies: approval.policies }
					: renewed,
			});
			if (!sameContent) return "card_changed" as const;
			if (!verdict.holds) return verdict.cause;
			// The owner's answer, over a job the host may have queued: theirs now,
			// in the write that renews it.
			const answered = await this.deps.handle.withTx(async (tx) => {
				await writeApproval(tx, {
					...renewed,
					substance: task?.substance ?? null,
				});
				return ownerAnswered(tx, runId);
			});
			if (answered) this.deps.bus.publish([answered]);
			return null;
		});
		if (stale === null) return;
		// Outside the ledger: closing the run writes the card.
		await this.cancel(row, stale, "human");
		throw new ApprovalOutdatedError();
	}

	private async jobByRun(runId: string) {
		const [row] = await this.deps.handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.runId, runId));
		return row ?? null;
	}

	/**
	 * What a person's decision on this run covers: the protected content of the
	 * pinned commit, so the gate does not ask again for it and accepts nothing
	 * else. Null (no protected file, or it cannot be read) records nothing, and
	 * the gate then decides on its own.
	 */
	private async ownerApproval(
		runId: string,
		pinned: string,
	): Promise<HostExecutedChange | null> {
		const [run] = await this.deps.handle.db
			.select({ baseSha: runs.baseSha })
			.from(runs)
			.where(eq(runs.id, runId));
		if (!run?.baseSha) return null;
		const change = await hostExecutedChange(
			this.deps.projectRoot,
			run.baseSha,
			pinned,
			(await this.deps.envProtectedPaths?.()) ?? [],
		).catch(() => null);
		// Nothing a person did not see is approved by their click.
		return change?.unlisted ? null : change;
	}

	/** What holds the whole queue now; null: nothing does. */
	async paused(): Promise<QueuePause | null> {
		const { handle, projectRoot } = this.deps;
		if (await checkoutHold(handle.db, projectRoot)) return { by: "checkout" };
		const red = await redHold(handle.db);
		return red ? { by: "red", branch: red.branch ?? null } : null;
	}

	private async mainRed(): Promise<{
		red: boolean;
		causeTaskId?: string;
		escalated: boolean;
		repairRunId?: string;
		branch?: string;
	}> {
		const value = await redHold(this.deps.handle.db);
		return {
			red: value !== null,
			causeTaskId: value?.causeTaskId,
			escalated: value?.escalated === true,
			repairRunId: value?.repairRunId,
			branch: value?.branch,
		};
	}

	async depth(): Promise<number> {
		return (
			await this.deps.handle.db
				.select({ id: mergeJobs.id })
				.from(mergeJobs)
				.where(inArray(mergeJobs.state, ["queued", ...IN_FLIGHT]))
		).length;
	}

	/**
	 * The job for one run in any state (including `parked`); callers decide
	 * whether it is actionable.
	 */
	async byRun(runId: string): Promise<{
		state: MergeJobState;
		error: string | null;
		targetBranch: string;
	} | null> {
		const [row] = await this.deps.handle.db
			.select({
				state: mergeJobs.state,
				error: mergeJobs.error,
				targetBranch: mergeJobs.targetBranch,
			})
			.from(mergeJobs)
			.where(eq(mergeJobs.runId, runId));
		return row ?? null;
	}

	/** Whether the run's landing is recorded and its task still to be closed. */
	async closing(runId: string): Promise<boolean> {
		return (await this.openLanding(runId)) !== null;
	}

	/**
	 * Tasks whose branch is queued or mid-merge; review and inbox must not offer
	 * them again. `parked` is excluded: it hands the task back for a new decision.
	 */
	async activeByTask(): Promise<{ taskId: string; state: MergeJobState }[]> {
		const rows = await this.deps.handle.db
			.select({ taskId: mergeJobs.taskId, state: mergeJobs.state })
			.from(mergeJobs)
			.where(inArray(mergeJobs.state, ["queued", "held", ...IN_FLIGHT]));
		return rows.filter(
			(r): r is { taskId: string; state: MergeJobState } => r.taskId != null,
		);
	}

	// ---------- approval: re-check and cancellation ----------

	/** Whether this job may still land, from facts read now; null: its card does
	 *  not read just now, so nothing is known. */
	async approvalOf(jobId: number): Promise<ApprovalVerdict | null> {
		const [job] = await this.deps.handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.id, jobId));
		if (!job) return { holds: false, cause: "run_gone" };
		// The seal kept and the card as it is, read with no daemon write between.
		const { task, evidence, unsettled } = await this.ledger.exclusive(() =>
			this.approvalFacts(job),
		);
		return unsettled ? null : approvalStillHolds(job, task, evidence);
	}

	/** Call it holding the ledger. */
	private async approvalFacts(job: {
		runId: string;
		taskId: string | null;
		enqueuedAt: Date;
	}) {
		// Before the record: a settings change that lands in between leaves the
		// record accepting more than was read, never less.
		const policies = await this.deps.checkPolicy.inForce();
		const [run] = await this.deps.handle.db
			.select()
			.from(runs)
			.where(eq(runs.id, job.runId));
		// A task run started after the approval replaces what was approved.
		const newerRunId = job.taskId
			? await this.newerRun(job.taskId, job.runId, job.enqueuedAt)
			: null;
		const [record] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, mergeApprovalKey(job.runId)));
		const approval = readMergeApproval(record?.value);
		let cardUnreadable = false;
		let unsettled: CardUnsettledError | null = null;
		let task: ApprovalTask | null = null;
		try {
			if (job.taskId) task = await this.readTask(job.taskId);
		} catch (e) {
			if (e instanceof CardUnsettledError) unsettled = e;
			if (!(e instanceof UnreadableCardError)) throw e;
			this.deps.log.warn(
				{ taskId: job.taskId, reason: e.reason },
				"a task card cannot be read",
			);
			cardUnreadable = true;
		}
		const otherAttempt =
			job.taskId !== null &&
			(await pickRefusal(
				this.deps.handle.db,
				job.taskId,
				job.runId,
				cardUnreadable ? "unknown" : task,
				true,
			)) !== null;
		// What the rule asks about this task alone. A question about the project
		// withdraws nothing: the job waits for its answer (`process`).
		const asked =
			approval?.checks && !cardUnreadable && task
				? (await this.decide(job.taskId, task, job.runId)).ask
				: null;
		return {
			approval,
			task,
			unsettled,
			run: run ?? null,
			evidence: {
				approval,
				policies,
				cardUnreadable,
				automatic: asked?.scope === "task" ? asked.why : null,
				acceptedPolicy: (await this.projectBaseline())?.digest ?? null,
				run: run
					? {
							kind: run.kind,
							verifiedSha: run.verifiedSha,
							holder: groupIdOf(run),
						}
					: null,
				newerRunId,
				otherAttempt,
			},
		};
	}

	/**
	 * Cancel every job of the other attempts of `runId`'s group that could still
	 * land: `runId` is picked.
	 */
	async cancelOtherAttempts(runId: string): Promise<number> {
		const [run] = await this.deps.handle.db
			.select({ groupId: runs.groupId })
			.from(runs)
			.where(eq(runs.id, runId));
		if (!run?.groupId) return 0;
		const rows = await this.deps.handle.db
			.select({
				id: mergeJobs.id,
				runId: mergeJobs.runId,
				taskId: mergeJobs.taskId,
				targetBranch: mergeJobs.targetBranch,
				kind: runs.kind,
			})
			.from(mergeJobs)
			.innerJoin(runs, eq(runs.id, mergeJobs.runId))
			.where(
				and(
					eq(runs.groupId, run.groupId),
					ne(mergeJobs.runId, runId),
					stillOpen(),
				),
			);
		let cancelled = 0;
		await this.forEachJob(rows, async (row) => {
			if (row.kind === "repair") return;
			if (await this.cancel(row, "other_attempt", "host")) cancelled++;
		});
		return cancelled;
	}

	/** A task run with a branch, started after `since`, other than `runId`. */
	private async newerRun(
		taskId: string,
		runId: string,
		since: Date,
	): Promise<string | null> {
		const [newer] = await this.deps.handle.db
			.select({ id: runs.id })
			.from(runs)
			.where(
				and(
					eq(runs.taskId, taskId),
					eq(runs.kind, "task"),
					isNotNull(runs.branch),
					ne(runs.id, runId),
					gt(runs.startedAt, since),
				),
			)
			.limit(1);
		return newer?.id ?? null;
	}

	/**
	 * Tasks whose landing is not over: a job that could still land, held or
	 * parked ones included, or one that landed and has its task still to close.
	 */
	async openTaskIds(): Promise<string[]> {
		const unclosed = (await this.openLandings()).map((open) => open.jobId);
		const rows = await this.deps.handle.db
			.selectDistinct({ taskId: mergeJobs.taskId })
			.from(mergeJobs)
			.where(or(stillOpen(), inArray(mergeJobs.id, unclosed)));
		return rows.flatMap((r) => (r.taskId ? [r.taskId] : []));
	}

	private async openLandings(): Promise<OpenLanding[]> {
		const rows = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(like(engineKv.key, `${landingKey("")}%`));
		return rows.flatMap((row) => {
			const open = row.value as Partial<OpenLanding> | null;
			return typeof open?.jobId === "number" ? [open as OpenLanding] : [];
		});
	}

	/**
	 * Cancel every job of this task that could still land. A repair run's job is
	 * the host's own fix, not the task's approved work, so it is left alone.
	 * `keepHolder` spares the jobs of the group now claiming the task.
	 */
	async cancelForTask(
		taskId: string,
		cause: CancelCause,
		actor: CancelActor,
		opts: { keepHolder?: string } = {},
	): Promise<number> {
		const rows = await this.deps.handle.db
			.select({
				id: mergeJobs.id,
				runId: mergeJobs.runId,
				taskId: mergeJobs.taskId,
				targetBranch: mergeJobs.targetBranch,
				kind: runs.kind,
				groupId: runs.groupId,
			})
			.from(mergeJobs)
			.leftJoin(runs, eq(runs.id, mergeJobs.runId))
			.where(and(eq(mergeJobs.taskId, taskId), stillOpen()));
		let cancelled = 0;
		await this.forEachJob(rows, async (row) => {
			if (row.kind === "repair") return;
			if (
				opts.keepHolder !== undefined &&
				opts.keepHolder === groupIdOf({ id: row.runId, groupId: row.groupId })
			)
				return;
			if (await this.cancel(row, cause, actor)) cancelled++;
		});
		return cancelled;
	}

	/**
	 * `each` for every job, whatever one of them throws; the first error is
	 * thrown once all have had their turn, so no caller takes it for success.
	 */
	private async forEachJob<T>(
		jobs: readonly T[],
		each: (job: T) => Promise<void>,
	): Promise<void> {
		let failed: { error: unknown } | null = null;
		for (const job of jobs) {
			try {
				await each(job);
			} catch (error) {
				this.deps.log.error({ err: error }, "a merge job's turn failed");
				failed ??= { error };
			}
		}
		if (failed) throw failed.error;
	}

	/**
	 * A write changed what a task asks for, from `before` to `after`. By the
	 * owner, an approval that matched `before` now covers `after`; one that did
	 * not stays as it was, so a change made unseen is never blessed. By anyone
	 * else, the approval is withdrawn. A write that never gets here (a crash)
	 * leaves the approval on `before`, which no longer matches. Call it
	 * holding the task's gate.
	 */
	async contentChanged(
		taskId: string,
		author: ContentAuthor,
		before: string | null,
		after: string | null,
	): Promise<void> {
		if (before === after) return;
		if (!keepsApproval(author)) {
			await this.cancelForTask(
				taskId,
				CHANGE_CAUSE[author as keyof typeof CHANGE_CAUSE],
				author === "token" ? "human" : author === "lead" ? "brain" : "host",
			);
			return;
		}
		const rows = await this.deps.handle.db
			.select({ runId: mergeJobs.runId })
			.from(mergeJobs)
			.where(and(eq(mergeJobs.taskId, taskId), stillOpen()));
		await this.forEachJob(rows, async ({ runId }) => {
			await this.ledger.exclusive(() =>
				this.deps.handle.withTx(async (tx) => {
					const [row] = await tx
						.select()
						.from(engineKv)
						.where(eq(engineKv.key, mergeApprovalKey(runId)));
					const approval = readMergeApproval(row?.value);
					if (!approval || approval.substance === null) return;
					if (approval.substance !== before) return;
					await writeApproval(tx, { ...approval, substance: after });
				}),
			);
		});
	}

	/**
	 * Cancel the job of one run, if it could still land: its work discarded.
	 * Refused (`AlreadyLandedError`) when git shows it landed unrecorded.
	 */
	async cancelForRun(
		runId: string,
		cause: CancelCause,
		actor: CancelActor,
	): Promise<boolean> {
		const [row] = await this.deps.handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.runId, runId));
		if (!row) return false;
		const run = async () => {
			const landed = await this.settle(row.id);
			if (landed !== null)
				throw new AlreadyLandedError(row.taskId ?? runId, landed);
			return this.cancel(row, cause, actor);
		};
		return row.taskId ? this.gate.change(row.taskId, run) : run();
	}

	/**
	 * The scan's second look at a card edited outside the daemon: cancel what no
	 * longer holds, waiting out a landing in progress.
	 */
	async recheckTask(taskId: string): Promise<void> {
		const rows = await this.deps.handle.db
			.select()
			.from(mergeJobs)
			.where(and(eq(mergeJobs.taskId, taskId), stillOpen()));
		await this.forEachJob(rows, async (row) => {
			await this.gate.serial(taskId, () =>
				this.cancelIfWithdrawn(row, "human"),
			);
		});
	}

	/**
	 * Record whatever of this task's work git shows on its target, and close it.
	 * Resolves with that branch when this call found something not yet recorded
	 * or closed, for the caller to refuse the withdrawal it was about to make.
	 */
	async settleLanded(taskId: string): Promise<string | null> {
		const rows = await this.deps.handle.db
			.select({ id: mergeJobs.id })
			.from(mergeJobs)
			.where(eq(mergeJobs.taskId, taskId));
		let landed: string | null = null;
		await this.forEachJob(rows, async (row) => {
			landed = (await this.settle(row.id)) ?? landed;
		});
		return landed;
	}

	/**
	 * Refuse a rejection of work that already landed: no change to the task can
	 * take it off the branch. Git is asked first, then the record of the task's
	 * newest run with a branch, the one the review screen shows.
	 */
	async assertNotLanded(taskId: string): Promise<void> {
		const found = await this.settleLanded(taskId);
		if (found !== null) throw new AlreadyLandedError(taskId, found);
		const [newest] = await this.deps.handle.db
			.select({ id: runs.id })
			.from(runs)
			.where(and(eq(runs.taskId, taskId), isNotNull(runs.branch)))
			.orderBy(desc(runs.startedAt))
			.limit(1);
		if (!newest) return;
		const [job] = await this.deps.handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.runId, newest.id));
		if (job?.state === "merged")
			throw new AlreadyLandedError(taskId, job.targetBranch);
	}

	/** Refuse to stop a run whose finished work is approved and waiting to land. */
	async assertStoppable(runId: string): Promise<void> {
		const [job] = await this.deps.handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.runId, runId));
		if (!job || isTerminalJob(job.state)) return;
		if (job.taskId) this.gate.assertNotLanding(job.taskId);
		const landed = await this.settle(job.id);
		if (landed !== null)
			throw new AlreadyLandedError(job.taskId ?? runId, landed);
		const [record] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, mergeApprovalKey(runId)));
		throw new RunAwaitingLandingError(
			readMergeApproval(record?.value)?.by === "owner:review"
				? PLAIN.awaitingLanding
				: PLAIN.awaitingLandingClaimed,
		);
	}

	/**
	 * The one writer of `cancelled`: the state, the end of its approvals and of
	 * any card it waits on, and the event, in one transaction. It waits out a
	 * landing of the task, and writes nothing for a job that has ended or whose
	 * commit git shows on the target (that one is recorded `merged` instead).
	 */
	private async cancel(
		job: CancelledJob,
		cause: CancelCause,
		actor: CancelActor,
	): Promise<boolean> {
		const run = () => this.cancelHeld(job, cause, actor);
		return job.taskId ? this.gate.serial(job.taskId, run) : run();
	}

	private async cancelHeld(
		job: CancelledJob,
		cause: CancelCause,
		actor: CancelActor,
	): Promise<boolean> {
		const row = await this.jobRow(job.id);
		if (!row || isTerminalJob(row.state)) return false;
		// A held job's landing is never recorded here, so ending it is the one
		// way out of it even when git shows the commit on this target.
		if (
			!(await this.deps.heldElsewhere?.(row.runId)) &&
			(await this.landedAs(row)) !== null
		) {
			await this.settle(job.id);
			return false;
		}
		const reason = cancelSentence(cause);
		const stored = await this.deps.handle.withTx(async (tx) => {
			const ended = await tx
				.update(mergeJobs)
				.set({ state: "cancelled", error: reason, updatedAt: new Date() })
				.where(and(eq(mergeJobs.id, job.id), stillOpen()))
				.returning({ id: mergeJobs.id });
			if (ended.length === 0) return null;
			const out = await this.dropApprovals(tx, job, {
				code: "merge_cancelled",
				message: reason,
			});
			// Anything but the owner ending their decision: theirs is forgotten
			// before their own act cancels anything.
			if (job.taskId) await endDecision(tx, job.taskId, job.runId, reason);
			out.push(
				await appendEvent(tx, {
					type: "merge.cancelled",
					taskId: job.taskId ?? undefined,
					runId: job.runId,
					payload: { target: job.targetBranch, cause, by: actor, reason },
				}),
			);
			return out;
		});
		if (!stored) return false;
		this.deps.bus.publish(stored);
		this.deps.log.warn(
			{ job: job.id, runId: job.runId, cause, actor },
			"merge job cancelled",
		);
		await this.afterCancel(job, cause, actor);
		return true;
	}

	/** A job that has ended keeps no approval, and no card still asks about it. */
	private async dropApprovals(
		tx: ProjectDbTx,
		job: CancelledJob,
		rejection: { code: string; message: string },
	) {
		await tx
			.delete(engineKv)
			.where(
				inArray(engineKv.key, [
					hostMergeApprovalKey(job.runId),
					mergeApprovalKey(job.runId),
				]),
			);
		const out = [];
		const cards = await tx
			.select()
			.from(brainActions)
			.where(
				and(
					eq(brainActions.tool, HOST_MERGE_TOOL),
					eq(brainActions.status, "held"),
				),
			);
		for (const card of cards) {
			const hold = (card.effects as { hostMerge?: HostMergeHold } | null)
				?.hostMerge;
			if (hold?.jobId !== job.id) continue;
			await tx
				.update(brainActions)
				.set({ status: "rejected", rejection })
				.where(eq(brainActions.id, card.id));
			out.push(
				await appendEvent(tx, {
					type: "brain.action",
					runId: job.runId,
					...(job.taskId ? { taskId: job.taskId } : {}),
					payload: {
						actionId: card.id,
						tool: HOST_MERGE_TOOL,
						status: "rejected",
						sessionId: card.sessionId,
					},
				}),
			);
		}
		return out;
	}

	// ---------- what git says landed ----------

	private async jobRow(jobId: number) {
		const [row] = await this.deps.handle.db
			.select({
				id: mergeJobs.id,
				runId: mergeJobs.runId,
				taskId: mergeJobs.taskId,
				branch: mergeJobs.branch,
				targetBranch: mergeJobs.targetBranch,
				attempt: mergeJobs.attempt,
				parkRetries: mergeJobs.parkRetries,
				state: mergeJobs.state,
				verifiedSha: mergeJobs.verifiedSha,
				workspacePath: runs.workspacePath,
				baseSha: runs.baseSha,
			})
			.from(mergeJobs)
			.leftJoin(runs, eq(runs.id, mergeJobs.runId))
			.where(eq(mergeJobs.id, jobId));
		return row ?? null;
	}

	/** The commit `rev` names, or null when there is none. */
	private async commitAt(rev: string): Promise<string | null> {
		const r = await git(
			["rev-parse", "--verify", "-q", `${rev}^{commit}`],
			this.deps.projectRoot,
		);
		if (r.exitCode === 0) return r.stdout.trim();
		if (r.exitCode === 1) return null;
		throw new Error(`git rev-parse failed: ${r.stderr}`);
	}

	/** Throws when git cannot say: an unknown answer must never read as "no". */
	private async isAncestor(commit: string, of: string): Promise<boolean> {
		const r = await git(
			["merge-base", "--is-ancestor", commit, of],
			this.deps.projectRoot,
		);
		if (r.exitCode === 0) return true;
		if (r.exitCode === 1) return false;
		throw new Error(`git merge-base failed: ${r.stderr}`);
	}

	/**
	 * The commit on the target that took the job's pinned commit in, or null
	 * when it is not there. A pin the run started from (it committed nothing)
	 * was there all along and is not a landing.
	 */
	private async landedAs(job: {
		targetBranch: string;
		verifiedSha: string | null;
		baseSha: string | null;
	}): Promise<string | null> {
		const pin = job.verifiedSha;
		if (!pin || !(await this.commitAt(pin))) return null;
		const tip = await this.commitAt(`refs/heads/${job.targetBranch}`);
		if (!tip || !(await this.isAncestor(pin, tip))) return null;
		if (
			job.baseSha &&
			(await this.commitAt(job.baseSha)) &&
			(await this.isAncestor(pin, job.baseSha))
		)
			return null;
		const since = await git(
			[
				"rev-list",
				"--parents",
				"--ancestry-path",
				"--topo-order",
				"--reverse",
				`${pin}..${tip}`,
			],
			this.deps.projectRoot,
		);
		if (since.exitCode !== 0)
			throw new Error(`git rev-list failed: ${since.stderr}`);
		const merge = since.stdout
			.split("\n")
			.map((line) => line.split(" "))
			.find(([, ...parents]) => parents.includes(pin));
		return merge?.[0] ?? pin;
	}

	private async openLanding(runId: string): Promise<OpenLanding | null> {
		const [row] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, landingKey(runId)));
		return (row?.value as OpenLanding | undefined) ?? null;
	}

	/**
	 * Bring one job's record up to what git says. Cheap, and takes no lock, when
	 * there is nothing to do. Resolves with the target branch when this call
	 * recorded a landing or had its task still to close, else null.
	 */
	private async settle(jobId: number): Promise<string | null> {
		const seen = await this.jobRow(jobId);
		if (!seen || (await this.deps.heldElsewhere?.(seen.runId))) return null;
		const unsettled =
			seen.state === "merged"
				? (await this.openLanding(seen.runId)) !== null
				: !isTerminalJob(seen.state) && (await this.landedAs(seen)) !== null;
		if (!unsettled) return null;
		const run = () => this.settleHeld(jobId);
		return seen.taskId ? this.gate.land(seen.taskId, run) : run();
	}

	private async settleHeld(jobId: number): Promise<string | null> {
		// Read again: the landing this waited for may have settled it.
		const row = await this.jobRow(jobId);
		if (!row || this.finishing.has(jobId)) return null;
		let recorded = false;
		if (!isTerminalJob(row.state)) {
			const sha = await this.landedAs(row);
			if (sha === null) return null;
			recorded = await this.recordLanded(row, sha);
		}
		if (!(await this.openLanding(row.runId))) return null;
		// A card that cannot be read says nothing about the status.
		const status = async () =>
			row.taskId
				? ((await this.deps.approvalTask(row.taskId).catch(() => null))
						?.status ?? null)
				: null;
		const before = await status();
		try {
			await this.finishLanding(row);
		} catch (err) {
			this.deps.log.error(
				{ err, job: jobId },
				"merge landed; closing it failed and will be tried again",
			);
			return row.targetBranch;
		}
		return recorded || (before !== "done" && (await status()) === "done")
			? row.targetBranch
			: null;
	}

	/**
	 * Write that the job landed: the first thing done once the branch has moved,
	 * in one transaction that also leaves the landing open. False for a job that
	 * had already ended.
	 */
	private async recordLanded(job: CancelledJob, sha: string): Promise<boolean> {
		const stored = await this.deps.handle.withTx(async (tx) => {
			const ended = await tx
				.update(mergeJobs)
				.set({ state: "merged", error: null, updatedAt: new Date() })
				.where(and(eq(mergeJobs.id, job.id), stillOpen()))
				.returning({ id: mergeJobs.id });
			if (ended.length === 0) return null;
			// An approval covers one landing.
			const out = await this.dropApprovals(tx, job, {
				code: "merge_landed",
				message: "The work is already on the target branch.",
			});
			// The task's work landed: nothing of the owner's waits on it.
			const [run] = await tx
				.select({ kind: runs.kind })
				.from(runs)
				.where(eq(runs.id, job.runId));
			if (job.taskId && run?.kind !== "repair")
				await forgetDecision(tx, job.taskId);
			const value: OpenLanding = { jobId: job.id, sha, announced: false };
			await tx
				.insert(engineKv)
				.values({ key: landingKey(job.runId), value, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value, updatedAt: new Date() },
				});
			return out;
		});
		if (!stored) return false;
		this.deps.bus.publish(stored);
		return true;
	}

	/**
	 * Everything after the record: say so once, close the task, then drop the
	 * open-landing row. A failure leaves the row, and `reconcile` repeats it.
	 * Call it holding the task's gate.
	 */
	private async finishLanding(
		job: MergeJobView,
		baseSha?: string,
	): Promise<void> {
		const open = await this.openLanding(job.runId);
		if (!open || this.finishing.has(job.id)) return;
		this.finishing.add(job.id);
		try {
			if (!open.announced) await this.announce(job, open, baseSha);
			await this.noteLanded(job, open.sha);
			// `onMerged` runs before the push: it moves the task to `done`, itself a
			// board commit, and pushing first left the remote one commit behind. If
			// it throws, the next merge or `publishBranch` sweep carries both.
			await this.deps.onMerged(job, open.sha);
			const closed = await this.deps.handle.withTx(async (tx) => {
				await tx
					.delete(engineKv)
					.where(
						inArray(engineKv.key, [
							landingKey(job.runId),
							passedOnKey(job.runId),
						]),
					);
				return progress(tx, job, "closed");
			});
			// An open screen reads the job and the task again, together.
			this.deps.bus.publish([closed]);
		} finally {
			this.finishing.delete(job.id);
		}
	}

	private async announce(
		job: MergeJobView,
		open: OpenLanding,
		baseSha?: string,
	): Promise<void> {
		const { sha } = open;
		const base = baseSha ?? (await this.commitAt(`${sha}^1`)) ?? sha;
		await this.reportLandedPaths(job, base, sha);
		const dependencyPaths = await this.landedDependencies(job, base, sha);
		const stored = await this.deps.handle.withTx(async (tx) => {
			if (dependencyPaths.length > 0) {
				await recordDependencyChange(tx, {
					sha,
					runId: job.runId,
					taskId: job.taskId,
					branch: job.branch,
					target: job.targetBranch,
					paths: dependencyPaths,
					at: Date.now(),
				});
			}
			await tx
				.update(engineKv)
				.set({ value: { ...open, announced: true }, updatedAt: new Date() })
				.where(eq(engineKv.key, landingKey(job.runId)));
			return appendEvent(tx, {
				type: "merge.completed",
				taskId: job.taskId ?? undefined,
				runId: job.runId,
				payload: { sha, target: job.targetBranch },
			});
		});
		this.deps.bus.publish([stored]);
	}

	/**
	 * Make the records follow git, whether or not the queue is paused: finish
	 * every open landing, record every waiting job whose commit is on its
	 * target, and requeue in-flight jobs nothing is working on.
	 */
	async reconcile(): Promise<void> {
		await this.followGit();
		await this.cancelWithdrawn();
	}

	/** The part of `reconcile` every tick needs: it judges its own job itself. */
	private async followGit(): Promise<void> {
		await this.settleAll();
		await this.closeStrandedRuns(false);
		await this.requeueOrphans();
	}

	private async settleAll(): Promise<void> {
		const waiting = await this.deps.handle.db
			.select({ id: mergeJobs.id })
			.from(mergeJobs)
			.where(stillOpen());
		const ids = new Set([
			...(await this.openLandings()).map((open) => open.jobId),
			...waiting.map((row) => row.id),
		]);
		for (const id of ids) {
			try {
				await this.settle(id);
			} catch (err) {
				this.deps.log.error({ err, job: id }, "could not reconcile merge job");
			}
		}
	}

	/** An in-flight job may be redone only when git shows nothing of it landed. */
	private async mayRequeue(jobId: number): Promise<boolean> {
		try {
			const row = await this.jobRow(jobId);
			return (
				row !== null &&
				(IN_FLIGHT as readonly string[]).includes(row.state) &&
				(await this.landedAs(row)) === null
			);
		} catch (err) {
			this.deps.log.error({ err, job: jobId }, "cannot tell if a job landed");
			return false;
		}
	}

	private async requeue(jobId: number, error?: string): Promise<boolean> {
		return this.backToQueue(
			and(eq(mergeJobs.id, jobId), inArray(mergeJobs.state, [...IN_FLIGHT])),
			error === undefined ? {} : { error },
		);
	}

	/** Queue the one job `where` selects, if it does; true when it did. */
	private async backToQueue(
		where: SQL | undefined,
		patch: { error?: string | null },
	): Promise<boolean> {
		const said = await this.deps.handle.withTx(async (tx) => {
			const [written] = await tx
				.update(mergeJobs)
				.set({ state: "queued", updatedAt: new Date(), ...patch })
				.where(where)
				.returning({ runId: mergeJobs.runId, taskId: mergeJobs.taskId });
			return written ? progress(tx, written, "queued") : null;
		});
		if (!said) return false;
		this.deps.bus.publish([said]);
		return true;
	}

	private async requeueOrphans(): Promise<number> {
		const rows = await this.deps.handle.db
			.select({ id: mergeJobs.id })
			.from(mergeJobs)
			.where(inArray(mergeJobs.state, [...IN_FLIGHT]));
		let count = 0;
		for (const { id } of rows) {
			try {
				if (this.working.has(id) || !(await this.mayRequeue(id))) continue;
				if (this.working.has(id)) continue;
				if (await this.requeue(id)) count++;
			} catch (err) {
				this.deps.log.error({ err, job: id }, "could not requeue a merge job");
			}
		}
		return count;
	}

	private async afterCancel(
		job: CancelledJob,
		cause: CancelCause,
		actor: CancelActor,
	): Promise<void> {
		try {
			await this.deps.onCancelled?.(
				{
					id: job.id,
					runId: job.runId,
					taskId: job.taskId,
					targetBranch: job.targetBranch,
				},
				cause,
				actor,
			);
		} catch (err) {
			this.deps.log.error(
				{ err, job: job.id },
				"cancelled merge job: closing its run failed",
			);
		}
	}

	/**
	 * Cancels the job when its approval no longer holds. "unjudged": that
	 * cannot be told now, because its card does not read or the board it was
	 * read from is not believed. Such a job lands nothing and ends nothing.
	 */
	private async cancelIfWithdrawn(
		job: CancelledJob,
		actor: CancelActor = "host",
	): Promise<"holds" | "cancelled" | "unjudged"> {
		// Judged and cancelled in one turn: an owner's edit half written, with
		// the approval not yet following it, is never what is judged.
		const judge = async () => {
			// A job another repository was given is not the host's to withdraw:
			// it stays until a person ends it (`heldJobs`).
			if (actor === "host" && (await this.deps.heldElsewhere?.(job.runId)))
				return "holds";
			const verdict = await this.approvalOf(job.id);
			if (verdict === null) return "unjudged";
			if (verdict.holds) return "holds";
			if (
				readOffCard(verdict.cause) &&
				this.deps.boardTrusted &&
				!(await this.deps.boardTrusted())
			)
				return "unjudged";
			return (await this.cancel(job, verdict.cause, actor))
				? "cancelled"
				: "holds";
		};
		return job.taskId ? this.gate.serial(job.taskId, judge) : judge();
	}

	/**
	 * Cancel the waiting jobs whose approval no longer holds. Needs no green
	 * main: a task moved or edited while the daemon was down shows no queued
	 * merge for as long as the queue stays paused. Parked jobs are judged by
	 * their retry (`retryParked`).
	 */
	private async cancelWithdrawn(): Promise<void> {
		if (this.deps.boardTrusted && !(await this.deps.boardTrusted())) return;
		const rows = await this.deps.handle.db
			.select({
				id: mergeJobs.id,
				runId: mergeJobs.runId,
				taskId: mergeJobs.taskId,
				targetBranch: mergeJobs.targetBranch,
			})
			.from(mergeJobs)
			.where(inArray(mergeJobs.state, [...WAITING]));
		for (const row of rows) {
			const sweep = async () => {
				const state = (await this.jobRow(row.id))?.state;
				if (this.working.has(row.id)) return;
				if (!(WAITING as readonly unknown[]).includes(state)) return;
				await this.cancelIfWithdrawn(row);
			};
			try {
				await (row.taskId ? this.gate.serial(row.taskId, sweep) : sweep());
			} catch (err) {
				this.deps.log.error(
					{ err, job: row.id },
					"could not re-check a waiting merge job",
				);
			}
		}
	}

	/**
	 * Process at most one queued job to completion; callers loop until "idle".
	 */
	async tick(): Promise<
		"idle" | "paused" | "merged" | "parked" | "deferred" | "held" | "cancelled"
	> {
		// First, and also while paused: what landed is recorded whatever main is.
		await this.followGit();
		// Started with another checkout than where work lands: nothing lands
		// until it is back.
		if (await releaseCheckoutHold(this.deps.handle, this.deps.projectRoot))
			return "paused";
		// A job found waiting for the owner's answer is passed over in the same
		// pass: it never keeps another from landing. So is one that cannot be
		// judged now, which stays queued as it is.
		const unjudged = new Set<number>();
		for (;;) {
			const job = await this.nextJob(unjudged);
			if (!job) {
				if (unjudged.size > 0) return "deferred";
				// Under a red branch, nothing ready is paused, not drained.
				return (await this.mainRed()).red ? "paused" : "idle";
			}
			this.working.add(job.id);
			try {
				const outcome = await this.process(job);
				this.unexpected.delete(job.id);
				// Landed, over, or waiting on the owner with a note of its own: it
				// is not stuck at landing now. A park speaks for itself only once
				// its retries are spent (`park`).
				if (!["deferred", "paused", "parked", "unjudged"].includes(outcome))
					await restLandingBlock(this.deps.handle, job.id);
				if (outcome === "waiting") continue;
				if (outcome === "unjudged") {
					unjudged.add(job.id);
					this.putBack(job.id);
					continue;
				}
				if (outcome === "deferred") this.putBack(job.id);
				else this.putBackAt.delete(job.id);
				return outcome;
			} catch (e) {
				if (e instanceof JobEndedError) return "cancelled";
				return await this.failedUnexpectedly(job, e);
			} finally {
				this.working.delete(job.id);
			}
		}
	}

	/** Where the owner's answer would change things, as one value. */
	private async waitStanding(taskId: string | null): Promise<string> {
		return stableJson([
			(await this.deps.checkPolicy.standing()).file,
			(await this.projectBaseline())?.digest ?? null,
			taskId ? (await this.storedBaseline(taskId))?.required : null,
		]);
	}

	/** Leave the job queued until what it waits on changes, and say why. */
	private async wait(
		job: MergeJobView,
		why: LandingWait["why"],
	): Promise<void> {
		const value: LandingWait = {
			key: await this.waitStanding(job.taskId),
			why,
		};
		await this.updateStored(waitKeyOf(job.runId), () => value);
		await this.setState(job.id, "queued", { error: WAITS[why] });
		this.deps.log.warn(
			{ job: job.id, runId: job.runId, why },
			"merge waits for the owner's answer about the project",
		);
	}

	/** Why the job waits, while nothing it waits on has changed; null: it does
	 *  not. */
	private async stillWaits(job: {
		runId: string;
		taskId: string | null;
	}): Promise<LandingWait["why"] | null> {
		const [row] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, waitKeyOf(job.runId)));
		const held = row?.value as LandingWait | undefined;
		if (!held?.key) return null;
		return held.key === (await this.waitStanding(job.taskId)) ? held.why : null;
	}

	/** Behind every job that has not been put back, and those put back before. */
	private putBack(jobId: number): void {
		this.putBackAt.set(jobId, ++this.turn);
	}

	/**
	 * An error nothing expected, in one job's own work. It goes to the back of
	 * the queue, so it never keeps another from landing, and after
	 * `MAX_UNEXPECTED_ERRORS` in a row it is parked with a note.
	 */
	private async failedUnexpectedly(
		job: MergeJobView,
		error: unknown,
	): Promise<"deferred" | "parked"> {
		const inARow = (this.unexpected.get(job.id) ?? 0) + 1;
		this.unexpected.set(job.id, inARow);
		this.putBack(job.id);
		this.deps.log.error(
			{ err: error, job: job.id, runId: job.runId, inARow },
			"merge job failed unexpectedly",
		);
		try {
			const parking =
				inARow >= MAX_UNEXPECTED_ERRORS &&
				(await this.showsNothingLanded(job.id));
			// A park counts its own try (`park`).
			if (!parking)
				await noteLandingFailure(this.deps.handle, job, {
					said: gitSaid(error),
					seen: null,
					at: this.now(),
				});
			if (parking) {
				this.unexpected.delete(job.id);
				const [row] = await this.deps.handle.db
					.select({ parkRetries: mergeJobs.parkRetries })
					.from(mergeJobs)
					.where(eq(mergeJobs.id, job.id));
				await this.park(
					{ ...job, parkRetries: row?.parkRetries ?? job.parkRetries },
					SET_ASIDE,
					"reverify",
				);
				return "parked";
			}
			// Requeue so an in-flight job is not stuck until restart: a merge holds
			// no state until its ref moves. Once it has moved nothing requeues, and
			// the next `reconcile` records what git shows.
			if (await this.mayRequeue(job.id))
				await this.requeue(
					job.id,
					error instanceof Error ? error.message : String(error),
				);
		} catch (e) {
			if (!(e instanceof JobEndedError))
				this.deps.log.error(
					{ err: e, job: job.id },
					"could not set a failing merge job aside",
				);
		}
		return "deferred";
	}

	/** True only when git says so: an unknown answer is not a "no". */
	private async showsNothingLanded(jobId: number): Promise<boolean> {
		const row = await this.jobRow(jobId);
		return (
			row !== null &&
			!isTerminalJob(row.state) &&
			(await this.landedAs(row)) === null
		);
	}

	private async nextJob(
		passed?: ReadonlySet<number>,
	): Promise<MergeJobView | null> {
		const rows = await this.deps.handle.db
			.select({
				id: mergeJobs.id,
				runId: mergeJobs.runId,
				taskId: mergeJobs.taskId,
				branch: mergeJobs.branch,
				targetBranch: mergeJobs.targetBranch,
				attempt: mergeJobs.attempt,
				parkRetries: mergeJobs.parkRetries,
				workspacePath: runs.workspacePath,
			})
			.from(mergeJobs)
			.leftJoin(runs, eq(runs.id, mergeJobs.runId))
			.where(eq(mergeJobs.state, "queued"))
			.orderBy(asc(mergeJobs.enqueuedAt));
		// First in, first out, except that a job put back waits for the others,
		// and one the rule stops is passed over: so under a red branch what it
		// lets through is taken ahead of older work, which cannot deadlock it.
		const at = (job: { id: number }) => this.putBackAt.get(job.id) ?? 0;
		const notNow = await this.runRule();
		for (const job of rows.sort((a, b) => at(a) - at(b)))
			if (!passed?.has(job.id) && !(await notNow(job))) return this.bound(job);
		return null;
	}

	/**
	 * WHETHER A QUEUED JOB RUNS NOW, AND WHAT STOPS IT. The dequeue takes a job
	 * on null only, and every note that says why a job is not running says what
	 * this gives, so the two cannot differ. What holds every job is read once.
	 */
	private async runRule(): Promise<
		(job: {
			id: number;
			runId: string;
			taskId: string | null;
			targetBranch: string;
		}) => Promise<NotNow | null>
	> {
		const { db } = this.deps.handle;
		const checkout = await checkoutHold(db, this.deps.projectRoot);
		const red = await this.mainRed();
		const failed = new Map(
			(await landingFailures(db)).map((b) => [b.jobId, b]),
		);
		const folder = this.folderOnce();
		return async (job) => {
			if (checkout) return { at: "checkout", branch: checkout.branch };
			if (red.red && !(await this.redAdmits(red, job)))
				return { at: "red", branch: red.branch ?? null };
			if (await this.deps.heldElsewhere?.(job.runId))
				return { at: "elsewhere" };
			const why = await this.stillWaits(job);
			if (why) return { at: "project", why };
			const due = await this.dueAgain(failed.get(job.id), () =>
				folder(job.targetBranch),
			);
			return due ? null : { at: "backoff" };
		};
	}

	/** What stops the queue taking the run's queued job now; null: it takes it
	 *  in its turn, or has none queued. */
	async notRunning(runId: string): Promise<NotNow | null> {
		const [job] = await this.deps.handle.db
			.select()
			.from(mergeJobs)
			.where(and(eq(mergeJobs.runId, runId), eq(mergeJobs.state, "queued")));
		return job ? (await this.runRule())(job) : null;
	}

	private async dueAgain(
		failed: LandingBlock | undefined,
		folder: () => Promise<string>,
	): Promise<boolean> {
		return failed === undefined || retryDue(failed, this.now(), folder);
	}

	/** `folderState` of a branch, read once however many jobs wait on it. */
	private folderOnce(): (target: string) => Promise<string> {
		const read = new Map<string, Promise<string>>();
		return (target) => {
			const state =
				read.get(target) ?? folderState(this.deps.projectRoot, target);
			read.set(target, state);
			return state;
		};
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/** The job as it may be worked on: its rebase never runs in another's folder. */
	private bound(job: MergeJobView): MergeJobView {
		return this.deps.ownRunPath
			? { ...job, workspacePath: this.deps.ownRunPath(job.workspacePath) }
			: job;
	}

	/** The jobs still open that this queue will not work on, for the desk to say. */
	async heldJobs(): Promise<
		{ jobId: number; runId: string; sha: string | null; root: string | null }[]
	> {
		const rows = await this.deps.handle.db
			.select({
				jobId: mergeJobs.id,
				runId: mergeJobs.runId,
				sha: mergeJobs.verifiedSha,
			})
			.from(mergeJobs)
			.where(stillOpen())
			.orderBy(asc(mergeJobs.enqueuedAt));
		const held = [];
		for (const row of rows) {
			const claim = await this.deps.heldElsewhere?.(row.runId);
			if (claim) held.push({ ...row, root: claim.root });
		}
		return held;
	}

	/** Whether no person approved this job on the review screen. */
	private async unattended(runId: string): Promise<boolean> {
		const approval = await this.approvalRecord(runId);
		return (
			approval !== null &&
			approval.by !== "owner:review" &&
			!approval.ownerReviewed
		);
	}

	private async approvalRecord(runId: string): Promise<MergeApproval | null> {
		const [record] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, mergeApprovalKey(runId)));
		return readMergeApproval(record?.value);
	}

	/**
	 * A person's approval runs what they approved. When the owner has since
	 * replaced the project's checks (any other replacement withdraws it), the
	 * saved ones run instead: a replaced set never lands anything. And a check
	 * added since, by the owner (anyone else's edit of a task withdraws the
	 * approval), runs too: it can only make the landing stricter. One taken off
	 * the task still runs for this merge.
	 */
	private async followSavedChecks(job: MergeJobView): Promise<void> {
		await this.ledger.exclusive(async () => {
			const approval = await this.approvalRecord(job.runId);
			if (!approval?.checks) return;
			const inForce = await this.deps.checkPolicy.inForce();
			const saved = await this.savedFor(job.taskId);
			const replaced = !inForce.every((p) => approval.policies.includes(p));
			const added = addedSince(approval.checks, saved);
			if (!replaced && added.length === 0) return;
			const checks = replaced
				? saved
				: {
						...approval.checks,
						plan: planOf([...checksOf(approval.checks.plan), ...added]),
					};
			await this.deps.handle.withTx((tx) =>
				writeApproval(tx, {
					...approval,
					checks,
					policies: replaced ? inForce : approval.policies,
				}),
			);
		});
	}

	/** The checks saved now for a job: its task's, or the project's alone. */
	private async savedFor(taskId: string | null): Promise<LandingChecks> {
		const task = taskId ? await this.readTask(taskId) : null;
		return task?.checks ?? (await this.projectOnlyChecks());
	}

	/**
	 * For a job nobody approved by hand: what this pass runs, taken into its
	 * approval, or that it has to wait for the owner's answer.
	 */
	private async unattendedPass(
		job: MergeJobView,
	): Promise<Kept | "waiting" | "cancelled"> {
		if (!(await this.unattended(job.runId))) {
			await this.followSavedChecks(job);
			return NOTHING_KEPT;
		}
		const decision = await this.ledger.exclusive(async () => {
			const task = job.taskId ? await this.readTask(job.taskId) : null;
			const now = await this.decide(job.taskId, task, job.runId);
			if (now.ask === null)
				await this.deps.handle.withTx(async (tx) => {
					const [row] = await tx
						.select()
						.from(engineKv)
						.where(eq(engineKv.key, mergeApprovalKey(job.runId)));
					const approval = readMergeApproval(row?.value);
					if (approval && stableJson(approval.checks) !== stableJson(now.run))
						await writeApproval(tx, { ...approval, checks: now.run });
				});
			return now;
		});
		if (decision.ask?.scope === "task") {
			await this.cancel(job, "needs_owner", "host");
			return "cancelled";
		}
		if (decision.ask) {
			await this.wait(job, decision.ask.why);
			return "waiting";
		}
		await this.deps.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, waitKeyOf(job.runId))),
		);
		return decision.kept;
	}

	private async setState(
		id: number,
		state: (typeof IN_FLIGHT)[number] | "queued",
		patch: Partial<{
			attempt: number;
			error: string | null;
			parkRetries: number;
		}> = {},
		/** The owner's own answer puts it there: theirs from that write on. */
		answeredBy?: "owner",
	): Promise<void> {
		const said = await this.deps.handle.withTx(async (tx) => {
			const [written] = await tx
				.update(mergeJobs)
				.set({ state, updatedAt: new Date(), ...patch })
				.where(and(eq(mergeJobs.id, id), stillOpen()))
				.returning({ runId: mergeJobs.runId, taskId: mergeJobs.taskId });
			if (!written) return null;
			const said = [await progress(tx, written, state)];
			if (answeredBy === "owner") {
				const pick = await ownerAnswered(tx, written.runId);
				if (pick) said.push(pick);
			}
			return said;
		});
		if (!said) throw new JobEndedError();
		this.deps.bus.publish(said);
	}

	/** The target's tip. `finishMerged` moves the ref by compare-and-swap from it. */
	private async targetTip(target: string): Promise<string> {
		const base = await git(
			["rev-parse", "--verify", `refs/heads/${target}^{commit}`],
			this.deps.projectRoot,
		);
		if (base.exitCode !== 0)
			throw new Error(`target branch ${target} missing: ${base.stderr}`);
		return base.stdout.trim();
	}

	private async process(job: MergeJobView): Promise<Outcome> {
		const log = this.deps.log.child({ job: job.id, branch: job.branch });
		let baseSha: string;
		try {
			baseSha = await this.targetTip(job.targetBranch);
		} catch (e) {
			// Target unreadable or its config refused: park loudly rather than spin.
			log.error({ err: e }, "merge preparation failed");
			await this.park(job, `merge: ${(e as Error).message}`, "conflict");
			return "parked";
		}

		// Landed since the pass began: recorded, not judged and not merged again.
		if ((await this.settle(job.id)) !== null) return "merged";

		// A withdrawn job is ended before any of its work is merged or rebased.
		const { verifiedSha } = await this.pinOf(job.id);
		const judged = await this.cancelIfWithdrawn(job);
		if (judged === "cancelled") return "cancelled";
		if (judged === "unjudged") return "unjudged";
		const kept = await this.unattendedPass(job);
		if (typeof kept === "string") return kept;
		// What this pass checks with, and what the landing section holds it to.
		const checks = await this.approvedChecks(job.runId);
		if (!checks) {
			await this.cancel(job, "checks_unrecorded", "host");
			return "cancelled";
		}

		// Before anything else touches the branch: a rebase must not launder a
		// commit nobody verified. A tip the queue's own rebase produced is the one
		// exception, and it is verified again before it can land.
		const tip = await this.sourceTip(job);
		// The commit was approved and its refs are gone (discarded): no retry
		// can bring them back.
		if (!tip && verifiedSha) {
			await this.cancel(job, "run_gone", "host");
			return "cancelled";
		}
		if (tip) {
			const pin = await this.pinOf(job.id);
			if (tip !== pin.verifiedSha) {
				if (tip === pin.rebasedSha) {
					return this.verifyRebasedAndLand(job, baseSha, tip, checks, kept);
				}
				await this.park(
					job,
					pin.verifiedSha && checks.plan === null
						? MOVED_TIP_REFUSAL
						: pinRefusal(tip, pin.verifiedSha),
					"reverify",
				);
				return "parked";
			}
		}

		await this.setState(job.id, "merging");
		const first = await this.tryMerge(job, baseSha);
		if (first) {
			const sha = await this.restoreBoard(job, baseSha, first.sha);
			const gate = await this.ownerAllows(job, baseSha, sha);
			if (gate !== "allowed") return gate;
			const failed = await this.mergeCommitFails(job, sha, checks, kept);
			if (failed) return failed;
			return this.finishMerged(
				job,
				baseSha,
				sha,
				first.candidate,
				checks,
				kept,
			);
		}

		// Conflict: rebase the run onto the target, re-verify, retry once. A
		// workspace run rebases in its own workspace; a clone run rebases in a
		// host-owned scratch clone of its quarantine ref.
		if ((await this.mergeSource(job)) !== job.branch) {
			if (!this.deps.rebaseClone) {
				await this.park(
					job,
					"merge conflict in a clone run and no scratch rebase is available",
					"conflict",
				);
				return "parked";
			}
			await this.setState(job.id, "rebasing");
			const rebased = await this.deps.rebaseClone(job, baseSha, (tip) =>
				this.recordRebased(job.id, tip),
			);
			if (!rebased.ok) {
				await this.park(
					job,
					rebased.kind === "conflict"
						? rebased.paths.length > 0
							? `rebase conflict in ${rebased.paths.join(", ")}`
							: `rebase conflict: ${rebased.detail}`
						: `rebase of the clone run failed: ${rebased.detail}`,
					"conflict",
				);
				return "parked";
			}
		} else {
			if (!job.workspacePath || isRunWorkspacePath(job.workspacePath)) {
				await this.park(
					job,
					job.workspacePath
						? "merge conflict, and the host holds no imported result of this run to rebase"
						: "merge conflict and no run workspace to rebase",
					"conflict",
				);
				return "parked";
			}
			await this.setState(job.id, "rebasing");
			const rebase = await git(["rebase", job.targetBranch], job.workspacePath);
			if (rebase.exitCode !== 0) {
				// Read conflicting paths before aborting; git's own advice is useless
				// to the operator.
				const paths = await this.conflictingPaths(job.workspacePath);
				await git(["rebase", "--abort"], job.workspacePath);
				await this.park(
					job,
					paths.length > 0
						? `rebase conflict in ${paths.join(", ")}`
						: `rebase conflict: ${tail(rebase.stderr)}`,
					"conflict",
				);
				return "parked";
			}
		}

		const rebased = await this.sourceTip(job);
		if (!rebased) {
			await this.park(job, "the rebased branch cannot be read", "conflict");
			return "parked";
		}
		await this.recordRebased(job.id, rebased);
		return this.verifyRebasedAndLand(job, baseSha, rebased, checks, kept);
	}

	/** Recorded first, so a crash or a failed check retries the verification of
	 *  this tip instead of refusing the queue's own rebase. */
	private async recordRebased(jobId: number, tip: string): Promise<void> {
		await this.deps.handle.db
			.update(mergeJobs)
			.set({ rebasedSha: tip, updatedAt: new Date() })
			.where(eq(mergeJobs.id, jobId));
	}

	/** The commit a job may land, and the tip its own rebase left to verify. */
	private async pinOf(
		jobId: number,
	): Promise<{ verifiedSha: string | null; rebasedSha: string | null }> {
		const [row] = await this.deps.handle.db
			.select({
				verifiedSha: mergeJobs.verifiedSha,
				rebasedSha: mergeJobs.rebasedSha,
			})
			.from(mergeJobs)
			.where(eq(mergeJobs.id, jobId));
		return row ?? { verifiedSha: null, rebasedSha: null };
	}

	/**
	 * The commit the job's source points at now; null when there is none. Throws
	 * when git cannot say: a job is cancelled on null.
	 */
	private async sourceTip(job: {
		runId: string;
		branch: string;
	}): Promise<string | null> {
		return this.commitAt(await this.mergeSource(job));
	}

	/**
	 * A rebased tip is a new commit: it lands only after the checks pass on that
	 * exact SHA and the branch still points at it. The pin then moves to it.
	 */
	private async verifyRebasedAndLand(
		job: MergeJobView,
		baseSha: string,
		rebased: string,
		checks: LandingChecks,
		kept: Kept,
	): Promise<Outcome> {
		await this.setState(job.id, "reverifying");
		const verdict = await this.deps.reverify(job, baseSha, rebased, checks);
		if (!verdict.passed) {
			const asked = verdict.crashed
				? null
				: await this.keptFailed(job, kept, checks, (saved) =>
						this.deps.reverify(job, baseSha, rebased, saved),
					);
			if (asked) return asked;
			// A crashed re-verify says nothing about the rebase; word it so a human
			// is not told the rebase broke something.
			await this.park(
				job,
				verdict.crashed
					? `a DoD check was killed by a signal twice in a row during re-verify; not evidence the rebase conflicts: ${verdict.detail ?? ""}`
					: `re-verify failed after rebase: ${verdict.detail ?? ""}`,
				"reverify",
				verdict.crashed === true,
			);
			return "parked";
		}
		const after = await this.sourceTip(job);
		if (after !== rebased) {
			await this.park(
				job,
				pinRefusal(after ?? "(unreadable)", rebased),
				"reverify",
			);
			return "parked";
		}
		await this.deps.handle.withTx(async (tx) => {
			const moved = await tx
				.update(mergeJobs)
				.set({ verifiedSha: rebased, rebasedSha: null, updatedAt: new Date() })
				.where(and(eq(mergeJobs.id, job.id), stillOpen()))
				.returning({ id: mergeJobs.id });
			if (moved.length === 0) throw new JobEndedError();
			await tx
				.update(runs)
				.set({ verifiedSha: rebased })
				.where(eq(runs.id, job.runId));
			// The approval follows the queue's own re-verified rebase.
			const key = mergeApprovalKey(job.runId);
			const [row] = await tx
				.select()
				.from(engineKv)
				.where(eq(engineKv.key, key));
			const approval = readMergeApproval(row?.value);
			if (approval) {
				await tx
					.update(engineKv)
					.set({
						value: { ...approval, commit: rebased, verified: true },
						updatedAt: new Date(),
					})
					.where(eq(engineKv.key, key));
			}
		});

		await this.setState(job.id, "merging", { attempt: job.attempt + 1 });
		// The queue is the only mover of the target ref, so baseSha is still current.
		const retried = await this.tryMerge(job, baseSha);
		if (retried) {
			const sha = await this.restoreBoard(job, baseSha, retried.sha);
			const gate = await this.ownerAllows(job, baseSha, sha);
			if (gate !== "allowed") return gate;
			const failed = await this.mergeCommitFails(job, sha, checks, kept);
			if (failed) return failed;
			return this.finishMerged(
				job,
				baseSha,
				sha,
				retried.candidate,
				checks,
				kept,
			);
		}
		await this.park(job, "merge conflict persisted after rebase", "conflict");
		return "parked";
	}

	/**
	 * The mfw firewall: a run branch may change trigger definitions and nothing
	 * else mfw owns.
	 *
	 * A run's clone holds the whole tracked tree, board included, so this is
	 * the one place a run's edit to a protected path is undone (as is a human
	 * edit on a feature branch). The danger is silent: git follows a task
	 * rename and applies the branch's edit at the new path with no conflict.
	 *
	 * Protected set: every tracked path under `.mfw/` except `.mfw/triggers/`,
	 * plus the board's own files (`board.yaml`, `tasks/`, `adrs/` at the root of
	 * the board folder, see `board-layout.ts`), discovered from the union of
	 * base and merged trees (default-deny for new mfw paths). Only the commit's
	 * tree is rewritten, so untracked runtime state is
	 * unaffected.
	 */
	private async restoreBoard(
		job: MergeJobView,
		baseSha: string,
		mergeSha: string,
	): Promise<string> {
		const board = await readProtectedBoardPaths(this.deps.projectRoot);
		const { sha, reverted } = await landingRestorePaths(
			await this.landing(),
			baseSha,
			mergeSha,
			[".mfw", ...board],
			(path) => path.startsWith(".mfw/triggers/"),
			await this.identity(),
		);
		if (reverted.length === 0) return sha;

		this.deps.log.warn(
			{ job: job.id, runId: job.runId, paths: reverted },
			"the merging branch changed the board; those changes were discarded; " +
				"the board belongs to the server, not to a run",
		);
		const stored = await this.deps.handle.withTx(async (tx) =>
			appendEvent(tx, {
				type: "merge.board_reverted",
				taskId: job.taskId ?? undefined,
				runId: job.runId,
				payload: { target: job.targetBranch, paths: reverted },
			}),
		);
		this.deps.bus.publish([stored]);
		return sha;
	}

	/** The repository's committer, read as data; merges never use its config otherwise. */
	private async identity(): Promise<LandingIdentity> {
		const read = async (key: string, fallback: string) => {
			const r = await git(["config", "--get", key], this.deps.projectRoot);
			return r.exitCode === 0 && r.stdout ? r.stdout : fallback;
		};
		return {
			name: await read("user.name", "mfw"),
			email: await read("user.email", "mfw@localhost"),
		};
	}

	/**
	 * What to merge. A clone run's work reaches the primary only as the
	 * host-verified quarantine ref (`refs/mfw/quarantine/<runId>`), so that is
	 * read when it exists; a workspace run's branch lives in the primary itself.
	 */
	private async mergeSource(job: {
		runId: string;
		branch: string;
	}): Promise<string> {
		const ref = quarantineRef(job.runId);
		return (await this.commitAt(ref)) !== null ? ref : job.branch;
	}

	/**
	 * The ask-first gate, on the host's own diff of the exact commit about to
	 * land. "allowed" when it changes no host-executed file, or when the owner
	 * approved this exact content; otherwise the job is "held" on a card. A
	 * change that cannot be listed is "parked": a card would ask the owner to
	 * approve what nobody can show them.
	 */
	private async ownerAllows(
		job: MergeJobView,
		baseSha: string,
		sha: string,
	): Promise<"allowed" | "held" | "parked"> {
		const change = await hostExecutedChange(
			this.deps.projectRoot,
			baseSha,
			sha,
			(await this.deps.envProtectedPaths?.()) ?? [],
		);
		if (!change) return "allowed";
		if (change.unlisted) {
			await this.park(
				job,
				"the files this merge changes could not be listed, so it cannot be put to you to approve",
				"reverify",
			);
			return "parked";
		}
		const [row] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, hostMergeApprovalKey(job.runId)));
		const approved = row?.value as { fingerprint?: string } | undefined;
		if (approved?.fingerprint === change.fingerprint) return "allowed";
		await this.holdForOwner(job, sha, change);
		return "held";
	}

	/** Park the job on a decision card, with the card and the state in one transaction. */
	private async holdForOwner(
		job: MergeJobView,
		sha: string,
		change: HostExecutedChange,
	): Promise<void> {
		const actionId = ulid();
		const hostMerge: HostMergeHold = {
			jobId: job.id,
			runId: job.runId,
			fingerprint: change.fingerprint,
		};
		const reason = `changes host-executed files: ${shownPaths(change.paths, 5).join(", ")}${
			change.paths.length > 5 ? ` and ${change.paths.length - 5} more` : ""
		}`;
		const stored = await this.deps.handle.withTx(async (tx) => {
			await tx
				.delete(engineKv)
				.where(eq(engineKv.key, hostMergeApprovalKey(job.runId)));
			const held = await tx
				.update(mergeJobs)
				.set({ state: "held", error: reason, updatedAt: new Date() })
				.where(and(eq(mergeJobs.id, job.id), stillOpen()))
				.returning({ id: mergeJobs.id });
			// A withdrawn job asks the owner nothing.
			if (held.length === 0) throw new JobEndedError();
			await tx.insert(brainActions).values({
				id: actionId,
				idemKey: `host_merge:${actionId}`,
				sessionId: "merge-queue",
				turnRunId: job.runId,
				tool: HOST_MERGE_TOOL,
				args: {
					runId: job.runId,
					...(job.taskId ? { taskId: job.taskId } : {}),
					branch: job.branch,
					target: job.targetBranch,
					commit: sha,
					paths: shownPaths(change.paths, 50),
					pathCount: change.paths.length,
					...(change.unfollowed
						? {
								unfollowed: shownPaths(change.unfollowed, 5),
								unfollowedCount: change.unfollowed.length,
							}
						: {}),
					...(change.tooManyLinks ? { tooManyLinks: true } : {}),
					pushes: this.push.enabled,
				},
				status: "held",
				effects: {
					rights: {
						actionClass: "host_executed_merge",
						cause: "default",
						classes: this.push.enabled
							? ["host_executed_merge", "publish_outward"]
							: ["host_executed_merge"],
					},
					hostMerge,
				},
				createdAt: new Date(),
			});
			return appendEvent(tx, {
				type: "brain.action",
				runId: job.runId,
				...(job.taskId ? { taskId: job.taskId } : {}),
				payload: {
					actionId,
					tool: HOST_MERGE_TOOL,
					status: "held",
					sessionId: "merge-queue",
				},
			});
		});
		this.deps.bus.publish([stored]);
		this.deps.log.warn(
			{ job: job.id, runId: job.runId, paths: shownPaths(change.paths, 20) },
			"merge held for the owner: it changes host-executed files",
		);
	}

	/**
	 * After the owner declines: the same hand-back as an exhausted park. The
	 * state change already committed with the answer, so a crash before this
	 * leaves an ordinary `merge_parked` inbox item.
	 */
	async settleDeclinedHostMerge(actionId: string): Promise<void> {
		const [card] = await this.deps.handle.db
			.select({ effects: brainActions.effects })
			.from(brainActions)
			.where(eq(brainActions.id, actionId));
		const hold = (card?.effects as { hostMerge?: HostMergeHold } | null)
			?.hostMerge;
		if (!hold) return;
		const [row] = await this.deps.handle.db
			.select({ state: mergeJobs.state, error: mergeJobs.error })
			.from(mergeJobs)
			.where(eq(mergeJobs.id, hold.jobId));
		if (row?.state !== "parked") return;
		const job = await this.requireParked(hold.jobId);
		await this.deps.onParked(
			job,
			row.error ?? "declined by the owner",
			"conflict",
		);
	}

	/**
	 * Verify the merge commit before it lands (clone projects). Null when the
	 * job may land; otherwise what became of it.
	 */
	private async mergeCommitFails(
		job: MergeJobView,
		sha: string,
		checks: LandingChecks,
		kept: Kept,
	): Promise<Outcome | null> {
		if (!this.deps.verifyMerge) return null;
		await this.setState(job.id, "reverifying");
		const verdict = await this.deps.verifyMerge(job, sha, checks);
		if (verdict.passed) {
			await this.setState(job.id, "merging");
			return null;
		}
		const verify = this.deps.verifyMerge;
		const asked = verdict.crashed
			? null
			: await this.keptFailed(job, kept, checks, (saved) =>
					verify(job, sha, saved),
				);
		if (asked) return asked;
		await this.park(
			job,
			verdict.crashed
				? `a DoD check was killed by a signal twice in a row verifying the merge commit; not evidence the merge is bad: ${verdict.detail ?? ""}`
				: `the merge commit failed verification: ${verdict.detail ?? ""}`,
			"reverify",
			verdict.crashed === true,
		);
		return "parked";
	}

	/**
	 * The checks failed and some of what ran is accepted but no longer saved.
	 * The saved ones are run alone on the same commit: when they fail too, this
	 * is an ordinary failure. When they pass, an old check is what stops it,
	 * and only the owner can say it no longer counts: for a project's, the job
	 * waits for their one answer; for the task's own, the task goes to them.
	 */
	private async keptFailed(
		job: MergeJobView,
		kept: Kept,
		ran: LandingChecks,
		runAlone: (
			checks: LandingChecks,
		) => Promise<{ passed: boolean; crashed?: boolean }>,
	): Promise<"waiting" | "cancelled" | null> {
		const old = [...kept.project, ...kept.task];
		if (old.length === 0) return null;
		const saved = planOf(missing(checksOf(ran.plan), old));
		if (!(await runAlone({ ...ran, plan: saved })).passed) return null;
		if (kept.project.length > 0) {
			await this.wait(job, "kept_failed");
			return "waiting";
		}
		this.deps.log.warn({ job: job.id }, TASK_CHECK_KEPT_FAILED);
		await this.cancel(job, "needs_owner", "host");
		return "cancelled";
	}

	/**
	 * Merge in the host-owned landing repository, under an empty config.
	 * Returns the merge commit and the commit it merged, or null on a conflict.
	 */
	private async tryMerge(
		job: MergeJobView,
		baseSha: string,
	): Promise<{ sha: string; candidate: string } | null> {
		const source = await this.mergeSource(job);
		const sourceSha = await git(
			["rev-parse", "--verify", `${source}^{commit}`],
			this.deps.projectRoot,
		);
		if (sourceSha.exitCode !== 0) {
			throw new Error(`merge source ${source} missing: ${sourceSha.stderr}`);
		}
		// The last read before the merge: a move since the check requeues the
		// job, and the next pass refuses it.
		const candidate = sourceSha.stdout.trim();
		const { verifiedSha } = await this.pinOf(job.id);
		if (candidate !== verifiedSha) {
			throw new Error(pinRefusal(candidate, verifiedSha));
		}
		const sha = await landingMerge(
			await this.landing(),
			baseSha,
			candidate,
			`Merge branch '${job.branch}' into ${job.targetBranch}`,
			await this.identity(),
		);
		return sha === null ? null : { sha, candidate };
	}

	/** Unmerged paths in `dir`. Read before the `--abort` of a failed merge or
	 *  rebase. Empty on git failure: it is only detail for a park reason. */
	private async conflictingPaths(dir: string): Promise<string[]> {
		const r = await git(["diff", "--name-only", "--diff-filter=U"], dir);
		if (r.exitCode !== 0) return [];
		return r.stdout.split("\n").filter(Boolean);
	}

	/**
	 * A stale `baseSha` cannot rewind the branch: both landing paths re-check
	 * the live ref. `merge --ff-only` refuses unless the primary's HEAD is an
	 * ancestor of the merge commit, and `casMoveRef` refuses unless the ref
	 * still equals `baseSha`. Either turns a stale base into `deferred` or a
	 * thrown error, retried from a fresh target tip. Keep both
	 * checks against live state.
	 */
	private async finishMerged(
		job: MergeJobView,
		baseSha: string,
		sha: string,
		candidate: string,
		checked: LandingChecks,
		kept: Kept,
	): Promise<LandResult> {
		const land = () => this.land(job, baseSha, sha, candidate, checked);
		// Held until the task is closed: no withdrawal fits between the ref
		// moving and the board saying so.
		const result = job.taskId
			? await this.gate.land(job.taskId, land)
			: await land();
		if (result === "merged") {
			await this.noteKept(job, kept);
			await this.publish(job);
		}
		return result;
	}

	/**
	 * What the regression sweep may later hold this landing to: the checks that
	 * passed on its merge commit (`checks-on-main.ts`). Without a verification
	 * of that commit nothing passed there, and nothing was noted for it.
	 */
	private async noteLanded(job: MergeJobView, sha: string): Promise<void> {
		try {
			const checks = await passedOn(this.deps.handle.db, job.runId, sha);
			if (!checks) return;
			const { fileChecks } = await this.deps.checkPolicy.standing();
			const db = this.deps.handle.db;
			const project = await projectCheckSet(db, fileChecks);
			const task = job.taskId ? await this.deps.approvalTask(job.taskId) : null;
			await recordLandedChecks(this.deps.handle, {
				taskId: job.taskId,
				sha,
				checks,
				project,
				held:
					job.taskId && task
						? await taskCheckSet(db, project, job.taskId, task.taskPlan)
						: project,
			});
		} catch (err) {
			this.deps.log.warn({ err, job: job.id }, "could not note what passed");
		}
	}

	/**
	 * A task's accepted check had been taken off it, and the work passed it all
	 * the same: nothing waits, and the owner is told once.
	 */
	private async noteKept(job: MergeJobView, kept: Kept): Promise<void> {
		const taskId = job.taskId;
		if (!taskId || kept.task.length === 0) return;
		try {
			await this.updateStored(`${CHECKS_KEPT_KEY}${taskId}`, () => ({
				taskId,
				at: Date.now(),
				lines: checkLines({ plan: planOf(kept.task), prefix: null }),
			}));
		} catch (err) {
			this.deps.log.warn({ err, job: job.id }, "could not note kept checks");
		}
	}

	/**
	 * The critical section. The last thing read before the branch moves is
	 * whether the approval still holds.
	 */
	private async land(
		job: MergeJobView,
		baseSha: string,
		sha: string,
		candidate: string,
		checked: LandingChecks,
	): Promise<LandResult> {
		const refused = await this.refusalAtLanding(job, candidate, checked);
		if (refused) return refused;
		// Only a verification of the merge commit says anything passed on it.
		if (this.deps.verifyMerge)
			await notePassedOn(this.deps.handle, job.runId, {
				sha,
				checks: checksOf(checked.plan),
			});
		const gitRefused = await this.moveBranch(job.targetBranch, sha, baseSha);
		if (gitRefused) {
			const { why, said, notRun } = gitRefused;
			const { news } = await noteLandingFailure(this.deps.handle, job, {
				said,
				notRun,
				seen: await folderState(this.deps.projectRoot, job.targetBranch),
				at: this.now(),
			});
			await this.defer(job, `${why}: ${tail(said, 200)}`, news);
			return "deferred";
		}
		// The branch has moved. The record comes before anything else that can
		// fail; from here on a failure is finished by `reconcile`, never redone.
		if (!(await this.recordLanded(job, sha))) {
			this.deps.log.error(
				{ job: job.id, runId: job.runId, sha },
				"the branch moved for a job that had already ended",
			);
		}
		await this.finishLanding(job, baseSha);
		return "merged";
	}

	/** Why the branch must not move now, after acting on it; null to move it. */
	private async refusalAtLanding(
		job: MergeJobView,
		candidate: string,
		checked: LandingChecks,
	): Promise<LandResult | null> {
		const [row] = await this.deps.handle.db
			.select({ state: mergeJobs.state, verifiedSha: mergeJobs.verifiedSha })
			.from(mergeJobs)
			.where(eq(mergeJobs.id, job.id));
		if (!row || !(IN_FLIGHT as readonly string[]).includes(row.state))
			return "cancelled";
		if (candidate !== row.verifiedSha) {
			await this.cancel(job, "commit_changed", "host");
			return "cancelled";
		}
		// Someone else put it there since the pass began: nothing is left to move.
		if ((await this.settle(job.id)) !== null) return "merged";
		const judged = await this.cancelIfWithdrawn(job);
		if (judged === "cancelled") return "cancelled";
		if (judged === "unjudged") {
			await this.setState(job.id, "queued");
			return "deferred";
		}
		// Approved again while the old approval's checks ran: the new ones run.
		const now = await this.approvedChecks(job.runId);
		if (
			stableJson(now) !== stableJson(checked) ||
			(await this.runSetMoved(job, checked))
		) {
			await this.setState(job.id, "queued");
			return "deferred";
		}
		// Red main pauses; it withdraws nothing, so the job waits its turn.
		const red = await this.mainRed();
		if (red.red && !(await this.redAdmits(red, job))) {
			await this.setState(job.id, "queued");
			return "paused";
		}
		return null;
	}

	/** Whether what the job has to run changed while it ran: it goes round
	 *  again, and waits there if the owner has to answer. */
	private async runSetMoved(
		job: MergeJobView,
		checked: LandingChecks,
	): Promise<boolean> {
		if (!(await this.unattended(job.runId))) {
			const approval = await this.approvalRecord(job.runId);
			const inForce = await this.deps.checkPolicy.inForce();
			return (
				!inForce.every((x) => approval?.policies.includes(x)) ||
				addedSince(checked, await this.savedFor(job.taskId)).length > 0
			);
		}
		const task = job.taskId ? await this.readTask(job.taskId) : null;
		const now = await this.decide(job.taskId, task, job.runId);
		return now.ask !== null || stableJson(now.run) !== stableJson(checked);
	}

	/** What a red main lets through now, by the one rule the notes about it
	 *  say too (`recovery`); null: nothing. */
	private async admitted(
		red: Awaited<ReturnType<MergeQueue["mainRed"]>>,
	): Promise<ReturnType<typeof recovery>> {
		return recovery(
			red,
			this.deps.selfRepairMainRed?.() === true,
			await landingBranch(this.deps.handle.db),
		);
	}

	/** The one job a red main lets through: its own repair. */
	private async redAdmits(
		red: Awaited<ReturnType<MergeQueue["mainRed"]>>,
		job: Pick<MergeJobView, "runId" | "taskId">,
	): Promise<boolean> {
		const through = await this.admitted(red);
		if (through === null) return false;
		return "run" in through
			? through.run === job.runId
			: through.task === job.taskId;
	}

	/**
	 * What a merge of ordinary work, with no checks of its own, faces now, by
	 * the rules the queue admits by: whether the checkout holds every merge
	 * (`checkoutHold`), whether the branch is red (then only `admitted` gets
	 * through), and whether a landing nobody clicked asks the owner first
	 * (`automaticLanding`). Every note that says whether work lands says it
	 * from this.
	 */
	async landingNow(): Promise<LandingNow> {
		const elsewhere = await checkoutHold(
			this.deps.handle.db,
			this.deps.projectRoot,
		);
		const red = await this.mainRed();
		const { ask } = await this.decide(null, null);
		return {
			elsewhere: elsewhere !== null,
			red: red.red,
			asks: ask?.scope === "project" ? ask.why : null,
			stuck: (await blockedLandings(this.deps.handle.db)).length > 0,
		};
	}

	/** The run's landing, while it keeps failing (`landing-block.ts`). */
	async blockedLanding(runId: string): Promise<LandingBlock | null> {
		return (
			(await blockedLandings(this.deps.handle.db)).find(
				(b) => b.runId === runId,
			) ?? null
		);
	}

	/**
	 * What the run's job waits on besides its turn, a red branch or the
	 * checkout: the owner's one answer about the project's checks, or nothing
	 * this folder will ever give it. Null: neither.
	 */
	async waitingOn(runId: string): Promise<JobWait | null> {
		const job = await this.jobByRun(runId);
		if (!job || isTerminalJob(job.state)) return null;
		if (await this.deps.heldElsewhere?.(runId)) return "held_elsewhere";
		if (job.state !== "queued") return null;
		return this.stillWaits({ runId, taskId: job.taskId });
	}

	/**
	 * Push the target branch, if enabled. Runs after the job is recorded
	 * `merged` and must not change that outcome: parking a landed job would
	 * retry an already-merged branch. Failures emit an event (the only signal
	 * of divergence) and a warning, then are swallowed.
	 */
	private async publish(job: MergeJobView): Promise<void> {
		if (!this.push.enabled) return;
		const result = await this.pushBranch(job.targetBranch);
		if (result.status !== "error") return;
		this.deps.log.warn(
			{
				job: job.id,
				remote: this.push.remote,
				target: job.targetBranch,
				reason: result.reason,
			},
			"merge landed but push failed; local and remote have diverged",
		);
		const stored = await this.deps.handle.withTx(async (tx) =>
			appendEvent(tx, {
				type: "merge.push_failed",
				taskId: job.taskId ?? undefined,
				runId: job.runId,
				payload: {
					target: job.targetBranch,
					remote: this.push.remote,
					reason: result.reason,
				},
			}),
		);
		this.deps.bus.publish([stored]);
	}

	/**
	 * Push `branch` outside a merge: the maintenance sweep's catch-up for
	 * board-only commits. Failures only log, since there is no job to attach a
	 * `merge.push_failed` event to.
	 */
	async publishBranch(branch: string): Promise<void> {
		if (!this.push.enabled) return;
		const result = await this.pushBranch(branch);
		if (result.status !== "error") return;
		this.deps.log.warn(
			{ remote: this.push.remote, branch, reason: result.reason },
			"periodic push failed; local and remote have diverged",
		);
	}

	/**
	 * Push `branch` to the configured remote and classify the outcome.
	 *
	 * "No such remote" is checked explicitly because it and "push rejected"
	 * share an exit code, and only rejection means divergence. No remote is a
	 * normal setup, reported as `no-remote`. A failing `git remote` is `error`.
	 */
	private async pushBranch(
		branch: string,
	): Promise<
		{ status: "pushed" | "no-remote" } | { status: "error"; reason: string }
	> {
		const refused = await repoConfigRefusal(this.deps.projectRoot);
		if (refused) {
			await this.recordPushRefusal(branch, refused.message);
			return { status: "error", reason: refused.message };
		}
		const remotes = await git(["remote"], this.deps.projectRoot);
		if (remotes.exitCode !== 0) {
			return {
				status: "error",
				reason: `git remote: ${tail(remotes.stderr || remotes.stdout, 300)}`,
			};
		}
		// Only says whether this project publishes at all. The destination is
		// the approved URL, whatever the remote's own URL says.
		if (
			!this.push.url &&
			!remotes.stdout.split("\n").includes(this.push.remote)
		) {
			return { status: "no-remote" };
		}
		const r = await hardenedPush({
			projectRoot: this.deps.projectRoot,
			branch,
			target: this.push.url
				? {
						url: this.push.url,
						...(this.push.allowLocalUrl ? { allowLocal: true } : {}),
					}
				: null,
			...(this.deps.landingRoot ? { landingRoot: this.deps.landingRoot } : {}),
		});
		if (r.status === "refused") await this.recordPushRefusal(branch, r.reason);
		if (r.status === "pushed") {
			await this.deps.handle.db
				.delete(engineKv)
				.where(eq(engineKv.key, PUSH_REFUSED_KEY));
			return { status: "pushed" };
		}
		return { status: "error", reason: r.reason };
	}

	/** Keep the inbox item until a later push succeeds. */
	private async recordPushRefusal(
		branch: string,
		reason: string,
	): Promise<void> {
		const value = { at: Date.now(), branch, reason };
		await this.deps.handle.db
			.insert(engineKv)
			.values({ key: PUSH_REFUSED_KEY, value, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value, updatedAt: new Date() },
			});
	}

	/**
	 * Tell the owner of armed files what this merge changed, before
	 * `merge.completed` can fire them. Unknown paths are reported as null, which
	 * disarms conservatively. A failure here must not undo a landed merge; the
	 * execution-time pin check still applies.
	 */
	private async reportLandedPaths(
		job: MergeJobView,
		baseSha: string,
		sha: string,
	): Promise<void> {
		if (!this.deps.onLandedPaths) return;
		try {
			const diff = await git(
				["diff-tree", "-r", "-z", "--name-only", "--no-renames", baseSha, sha],
				this.deps.projectRoot,
			);
			await this.deps.onLandedPaths(
				diff.exitCode === 0 ? diff.stdout.split("\0").filter(Boolean) : null,
			);
		} catch (e) {
			this.deps.log.error(
				{ err: e, job: job.id },
				"could not re-check armed files after a merge",
			);
		}
	}

	/** For the notify-after item. The merge has landed: a failure here only logs. */
	private async landedDependencies(
		job: MergeJobView,
		baseSha: string,
		sha: string,
	): Promise<string[]> {
		try {
			const root = this.deps.projectRoot;
			const held = await hostExecutedChange(
				root,
				baseSha,
				sha,
				(await this.deps.envProtectedPaths?.()) ?? [],
			);
			return await landedDependencyPaths(root, baseSha, sha, held?.paths ?? []);
		} catch (e) {
			this.deps.log.warn(
				{ err: e, job: job.id },
				"could not list the dependency files this merge changed",
			);
			// The notice says it does not know, rather than not appearing.
			return ["(the changed files could not be listed)"];
		}
	}

	/**
	 * Move `target` onto `sha`; what answered when it would not move: git, or
	 * mfw's check before git runs (`notRun`).
	 *
	 * Checked out in the primary: `merge --ff-only` there, which moves ref,
	 * index and files together and refuses rather than clobbering; git alone
	 * decides, since a whole-tree `git status` pre-screen deferred every job
	 * over one unrelated dirty file. Else a compare-and-swap of the ref on the
	 * merged base, which leaves the primary alone and refuses if something else
	 * moved it.
	 */
	private async moveBranch(
		target: string,
		sha: string,
		baseSha: string,
	): Promise<{ why: string; said: string; notRun: boolean } | null> {
		const checkedOut = await this.primaryHasCheckedOut(target);
		const moved = checkedOut
			? await git(["merge", "--ff-only", "-q", sha], this.deps.projectRoot)
			: await git(
					["update-ref", `refs/heads/${target}`, sha, baseSha],
					this.deps.projectRoot,
				);
		if (moved.exitCode === 0) return null;
		const notRun = moved.notRun === true;
		return {
			why: notRun
				? `mfw would not run git to move ${target}`
				: checkedOut
					? `the primary checkout is on ${target} and cannot fast-forward`
					: `git would not move ${target}`,
			said: moved.stderr || moved.stdout,
			notRun,
		};
	}

	private async primaryHasCheckedOut(target: string): Promise<boolean> {
		const head = await git(
			["symbolic-ref", "-q", "HEAD"],
			this.deps.projectRoot,
		);
		// 1 is a detached HEAD. Anything else must not read as "elsewhere": the
		// ref would then move under a checkout that stays behind.
		if (head.exitCode !== 0 && head.exitCode !== 1)
			throw new Error(`git symbolic-ref failed: ${head.stderr}`);
		return head.stdout.trim() === `refs/heads/${target}`;
	}

	/**
	 * Put the job back in the queue and say why. The merge commit on the
	 * detached HEAD is unreferenced; the next attempt redoes it.
	 */
	private async defer(
		job: MergeJobView,
		reason: string,
		/** Whether this says something the last deferral did not: only then is
		 *  it an event of its own. */
		news: boolean,
	): Promise<void> {
		await this.setState(job.id, "queued", { error: reason });
		this.deps.log.warn({ job: job.id, reason }, "merge deferred");
		if (job.taskId && news) {
			const stored = await this.deps.handle.withTx(async (tx) =>
				appendEvent(tx, {
					type: "merge.deferred",
					taskId: job.taskId as string,
					payload: { reason },
				}),
			);
			this.deps.bus.publish([stored]);
		}
	}

	/**
	 * Appends `merge.parked` in the same transaction as the state change.
	 * Below `MAX_PARK_RETRIES` the job just sits `parked` until `retryParked()`
	 * requeues it. Once the budget is spent, calls `onParked` once, with how
	 * many automatic attempts failed.
	 */
	private async park(
		job: MergeJobView,
		reason: string,
		kind: "conflict" | "reverify",
		crashed = false,
	): Promise<void> {
		const retries = job.parkRetries + 1;
		const exhausted = retries >= MAX_PARK_RETRIES;

		// No count: a spent budget is not a number of the host's retries (a "no"
		// on a card spends it too), and the owner's own tries use none of it.
		const finalReason = exhausted ? `${reason}${GIVEN_UP}` : reason;
		const stored = await this.deps.handle.withTx(async (tx) => {
			const parked = await tx
				.update(mergeJobs)
				.set({
					state: "parked",
					updatedAt: new Date(),
					error: finalReason,
					parkRetries: retries,
				})
				.where(and(eq(mergeJobs.id, job.id), stillOpen()))
				.returning({ id: mergeJobs.id });
			if (parked.length === 0) throw new JobEndedError();
			return appendEvent(tx, {
				type: "merge.parked",
				taskId: job.taskId ?? undefined,
				runId: job.runId,
				payload: {
					target: job.targetBranch,
					kind,
					reason,
					retries,
					exhausted,
					...(crashed ? { crashed: true } : {}),
				},
			});
		});
		this.deps.bus.publish([stored]);
		// The record is of the last try, so it keeps no earlier one's refusal.
		await noteLandingFailure(this.deps.handle, job, {
			said: null,
			seen: null,
			at: this.now(),
			why: reason,
		});
		if (!exhausted) {
			// With retries left it has no note of its own: it is a failed landing
			// like any other, and the second in a row is said.
			this.deps.log.warn(
				{ job: job.id, reason, retries },
				"merge job parked; will retry automatically",
			);
			return;
		}
		this.deps.log.warn(
			{ job: job.id, reason: finalReason },
			"merge job parked: automatic retries exhausted",
		);
		// Not a landing being tried any more: what follows is `onParked`'s, or
		// the parked merge's own note.
		await restLandingBlock(this.deps.handle, job.id);
		await this.deps.onParked(job, finalReason, kind);
	}

	/**
	 * Requeue parked jobs still within their retry budget; the next `tick()`
	 * re-reads the current target tip, which turns a stale conflict into a
	 * clean merge. Driven from the maintenance loop. A job whose approval no
	 * longer holds is cancelled, never retried.
	 */
	async retryParked(): Promise<number> {
		const rows = await this.deps.handle.db
			.select()
			.from(mergeJobs)
			.where(
				and(
					eq(mergeJobs.state, "parked"),
					lt(mergeJobs.parkRetries, MAX_PARK_RETRIES),
				),
			);
		let requeued = 0;
		for (const row of rows) {
			try {
				if ((await this.settle(row.id)) !== null) continue;
				if ((await this.cancelIfWithdrawn(row)) !== "holds") continue;
				const written = await this.backToQueue(
					and(eq(mergeJobs.id, row.id), eq(mergeJobs.state, "parked")),
					{ error: null },
				);
				if (written) requeued++;
			} catch (err) {
				this.deps.log.error(
					{ err, job: row.id },
					"could not retry a merge job",
				);
			}
		}
		if (requeued > 0) {
			this.deps.log.info(
				{ count: requeued },
				"requeued parked merge jobs for automatic retry",
			);
		}
		return requeued;
	}

	/*
	 * Operator actions on a `parked` job. All three throw for a job that is
	 * not (or no longer) parked, so a stale click cannot repeat a decision.
	 */

	/**
	 * Re-queue a parked job; reuses the same run workspace and branch.
	 * `byOwner`: their "try again", which sends the work to land and so makes it
	 * their decision (`owner-decision.ts`); the host's own retries go by
	 * `retryParked` and make none. The try is theirs, so it uses none of the
	 * host's: a failure of it leaves the count as it was.
	 *
	 * Refused, like the host's own pass over it, when the run's source no longer
	 * holds the commit that was checked and shown (or one the queue's own rebase
	 * left to verify): what nobody saw is never taken in by "try again".
	 */
	async retry(jobId: number, opts: { byOwner?: true } = {}): Promise<void> {
		await this.refuseLanded(jobId);
		const job = await this.requireParked(jobId);
		const tip = await this.sourceTip(job);
		const pin = await this.pinOf(jobId);
		// Before the claim is touched: a refused retry changes nothing but the
		// reason on the job, which stays parked.
		const holds =
			tip !== null && (tip === pin.verifiedSha || tip === pin.rebasedSha);
		if (pin.verifiedSha !== null && !holds) {
			await this.deps.handle.db
				.update(mergeJobs)
				.set({ error: MOVED_TIP_REFUSAL, updatedAt: new Date() })
				.where(and(eq(mergeJobs.id, jobId), eq(mergeJobs.state, "parked")));
			throw new MergeJobError(MOVED_TIP_REFUSAL);
		}
		await restLandingBlock(this.deps.handle, jobId);
		if (job.taskId) await this.deps.reclaimTask?.(job);
		await this.setState(
			jobId,
			"queued",
			{
				error: null,
				...(opts.byOwner
					? { parkRetries: Math.max(0, job.parkRetries - 1) }
					: {}),
			},
			opts.byOwner ? "owner" : undefined,
		);
		const stored = await this.deps.handle.withTx(async (tx) =>
			appendEvent(tx, {
				type: "merge.retried",
				taskId: job.taskId ?? undefined,
				runId: job.runId,
				payload: { target: job.targetBranch },
			}),
		);
		this.deps.bus.publish([stored]);
		this.deps.log.warn({ job: jobId }, "merge job retry requested");
	}

	/**
	 * End the job so its inbox row clears. A parked job becomes `abandoned`,
	 * with the task left where `onParked` put it. A job that could still land
	 * (queued, held, being prepared) is cancelled: the owner's own withdrawal.
	 * `byOwner`: their answer, which ends their decision on its work
	 * (`owner-decision.ts`); the host's giving up leaves it ended, not forgotten.
	 */
	async abandon(jobId: number, opts: { byOwner?: true } = {}): Promise<void> {
		if (!opts.byOwner) return this.abandonJob(jobId);
		const row = await this.jobRow(jobId);
		await endedByOwner(
			this.deps.handle,
			row?.taskId ? [row.taskId] : [],
			() => this.abandonJob(jobId),
			// Only the job of the work they decided on gives it up.
			{ keeps: (decision) => decision.runId !== row?.runId },
		);
	}

	private async abandonJob(jobId: number): Promise<void> {
		await this.refuseLanded(jobId);
		const [row] = await this.deps.handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.id, jobId));
		if (row && row.state !== "parked" && !isTerminalJob(row.state)) {
			const run = () => this.cancel(row, "abandoned", "human");
			if (await (row.taskId ? this.gate.change(row.taskId, run) : run()))
				return;
		}
		const job = await this.requireParked(jobId);
		await this.markAbandoned(job);
	}

	/** The owner's: abandon the job, then send the task back to `ready` to redo
	 *  the work from the current tip, which ends whatever they had decided. */
	async sendToReady(jobId: number): Promise<void> {
		const taskId = (await this.jobRow(jobId))?.taskId;
		await endedByOwner(this.deps.handle, taskId ? [taskId] : [], async () => {
			await this.refuseLanded(jobId);
			const job = await this.requireParked(jobId);
			// The run is closed first: while it holds the task, the task cannot move.
			await this.markAbandoned(job);
			if (job.taskId) await this.deps.sendTaskToReady?.(job);
		});
	}

	/** An operator's answer comes too late for a job git shows on its target. */
	private async refuseLanded(jobId: number): Promise<void> {
		const row = await this.jobRow(jobId);
		// An answer during a landing is refused, not left waiting for it.
		if (row?.taskId) this.gate.assertNotLanding(row.taskId);
		const landed = row ? await this.settle(jobId) : null;
		if (row && landed !== null)
			throw new AlreadyLandedError(row.taskId ?? row.runId, landed);
	}

	/** Load a job by id; throws unless it is `parked`. */
	private async requireParked(jobId: number): Promise<MergeJobView> {
		const rows = await this.deps.handle.db
			.select({
				id: mergeJobs.id,
				runId: mergeJobs.runId,
				taskId: mergeJobs.taskId,
				branch: mergeJobs.branch,
				targetBranch: mergeJobs.targetBranch,
				attempt: mergeJobs.attempt,
				parkRetries: mergeJobs.parkRetries,
				state: mergeJobs.state,
				workspacePath: runs.workspacePath,
			})
			.from(mergeJobs)
			.leftJoin(runs, eq(runs.id, mergeJobs.runId))
			.where(eq(mergeJobs.id, jobId))
			.limit(1);
		const job = rows[0];
		if (!job) throw new Error(`unknown merge job ${jobId}`);
		if (job.state !== "parked")
			throw new Error(`merge job ${jobId} is not parked (state: ${job.state})`);
		return this.bound({
			id: job.id,
			runId: job.runId,
			taskId: job.taskId,
			branch: job.branch,
			targetBranch: job.targetBranch,
			workspacePath: job.workspacePath,
			attempt: job.attempt,
			parkRetries: job.parkRetries,
		});
	}

	/**
	 * The one writer of `abandoned`. Like every end of a job it closes what the
	 * job held, its run first of all.
	 */
	private async markAbandoned(job: MergeJobView): Promise<void> {
		const stored = await this.deps.handle.withTx(async (tx) => {
			const ended = await tx
				.update(mergeJobs)
				.set({ state: "abandoned", updatedAt: new Date() })
				.where(and(eq(mergeJobs.id, job.id), eq(mergeJobs.state, "parked")))
				.returning({ id: mergeJobs.id, error: mergeJobs.error });
			const [parked] = ended;
			if (!parked) throw new Error(`merge job ${job.id} is not parked`);
			if (job.taskId)
				await endDecision(
					tx,
					job.taskId,
					job.runId,
					parked.error ?? "mfw gave the merge up",
				);
			return appendEvent(tx, {
				type: "merge.abandoned",
				taskId: job.taskId ?? undefined,
				runId: job.runId,
				payload: { target: job.targetBranch },
			});
		});
		this.deps.bus.publish([stored]);
		this.deps.log.warn({ job: job.id }, "merge job abandoned");
		await this.afterCancel(job, "abandoned", "host");
	}

	/** Boot reconciliation: record what landed, close what a crash or an earlier version left open, then requeue in-flight jobs. */
	async resetInFlight(): Promise<number> {
		await this.settleAll();
		await this.closeStrandedRuns(true);
		return this.requeueOrphans();
	}

	/**
	 * A run that is `merging` has a job that can still land it. One that does
	 * not is closed here, whatever left it so: it would keep its task and a
	 * place among the running agents for ever, with nothing on any screen. A job
	 * that ended is closed as it ended. With no job at all, or one that ended
	 * before the run went back to `merging`, nothing is merged and a person is
	 * handed the work; while the server runs, that waits `JOB_DUE_MS`, since the
	 * job may be about to be written.
	 */
	private async closeStrandedRuns(atBoot: boolean): Promise<void> {
		const rows = await this.deps.handle.db
			.select({
				runId: runs.id,
				runTaskId: runs.taskId,
				startedAt: runs.startedAt,
				job: mergeJobs,
			})
			.from(runs)
			.leftJoin(mergeJobs, eq(mergeJobs.runId, runs.id))
			.where(eq(runs.state, "merging"));
		for (const { runId, runTaskId, startedAt, job } of rows) {
			try {
				if (job && !isTerminalJob(job.state)) continue;
				// A landing still open is `settleAll`'s to finish.
				if (job?.state === "merged" && (await this.openLanding(runId)))
					continue;
				const { entered, ended } = await this.mergeHistory(runId);
				if (job && (!entered || (ended !== null && ended > entered.seq))) {
					await this.closeAsEnded(job);
					continue;
				}
				const since = entered?.at ?? startedAt.getTime();
				if (!atBoot && Date.now() - since < JOB_DUE_MS) continue;
				await this.deps.onStranded?.(runId, job?.taskId ?? runTaskId);
			} catch (err) {
				this.deps.log.error({ err, runId }, "could not close a stranded run");
			}
		}
	}

	private async closeAsEnded(
		job: typeof mergeJobs.$inferSelect,
	): Promise<void> {
		this.deps.log.warn(
			{ job: job.id, runId: job.runId, state: job.state },
			"closing a run its ended merge job left open",
		);
		if (job.state === "merged") {
			await this.deps.onMerged(
				this.bound({ ...job, workspacePath: null }),
				job.verifiedSha ?? "",
			);
			return;
		}
		await this.afterCancel(
			job,
			job.state === "abandoned"
				? "abandoned"
				: (causeOfSentence(job.error) ?? "run_gone"),
			"host",
		);
	}

	/** When the run last became `merging`, and the event that last ended a job of it. */
	private async mergeHistory(runId: string): Promise<{
		entered: { seq: number; at: number } | null;
		ended: number | null;
	}> {
		const rows = await this.deps.handle.db
			.select({
				seq: events.seq,
				ts: events.ts,
				type: events.type,
				payload: events.payload,
			})
			.from(events)
			.where(
				and(
					eq(events.runId, runId),
					inArray(events.type, [
						"run.state_changed",
						"merge.cancelled",
						"merge.abandoned",
						"merge.completed",
					]),
				),
			)
			.orderBy(desc(events.seq));
		const entry = rows.find((e) => {
			const p = e.payload as { from?: unknown; to?: unknown };
			// Finalization says `merging` again once its job is written.
			return (
				e.type === "run.state_changed" &&
				p.to === "merging" &&
				p.from !== "merging"
			);
		});
		return {
			entered: entry ? { seq: entry.seq, at: entry.ts.getTime() } : null,
			ended: rows.find((e) => e.type !== "run.state_changed")?.seq ?? null,
		};
	}
}

/** A refusal of an owner's action on a parked job that is the job's own state, not a fault: the API answers it as a conflict. */
export class MergeJobError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MergeJobError";
	}
}

/** git's answer inside one of the queue's own errors about a git command. */
function gitSaid(error: unknown): string | null {
	return error instanceof Error
		? (/^git [a-z-]+ failed: ([\s\S]*)$/.exec(error.message)?.[1] ?? null)
		: null;
}

function tail(s: string, n = 400): string {
	return s.length > n ? s.slice(-n) : s;
}
