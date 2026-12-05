import { createHash } from "node:crypto";
import { basename } from "node:path";
import { quoted } from "@mfw/board-core";
import type { CodexLoginHolder } from "@mfw/core/events";
import type { ProjectDbHandle } from "@mfw/db/client";
import {
	brainActions,
	brainSessions,
	brainTurns,
	clarifications,
	engineKv,
	groupIdOf,
	inboxDismissals,
	type MergeJobState,
	mergeJobs,
	runSteps,
	runs,
} from "@mfw/db/schema";
import { and, desc, eq, gte, inArray, isNull, like, ne } from "drizzle-orm";
import { readActBreaker } from "./brain-runtime/act-breaker.ts";
import { readAwaiting } from "./brain-runtime/awaiting.ts";
import { decisionCardId } from "./brain-runtime/decision-rights.ts";
import { holdsSomething, type SpendPause } from "./budgets.ts";
import { type Check, planOf } from "./checks-baseline.ts";
import { type RedItem, redItemsOf } from "./checks-on-main.ts";
import { HostEvidence } from "./claims.ts";
import { loadHostEvidence } from "./claims-evidence.ts";
import { TASK_QUESTION_KIND } from "./clarify.ts";
import {
	type CodexBlockCause,
	type CodexKill,
	type CodexStuck,
	codexKillReport,
} from "./containment/codex-checkout.ts";
import { describeEnvCard, ENV_ALLOW_TOOL } from "./containment/dev-env-card.ts";
import { EGRESS_BREACH_KEY_PREFIX } from "./egress-ledger.ts";
import { type FailingChoice, failingChoices } from "./failing-choice.ts";
import {
	type HostNote,
	type HostNoteKind,
	type HostTarget,
	hostNoteText,
} from "./host-notes.ts";
import { refusalOf } from "./landing-block.ts";
import { revealHidden } from "./landing-checks.ts";
import {
	type CardFacts,
	type ChoiceWait,
	DEFERRABLE_KINDS,
	type DecisionCard,
	describeCard,
	type HeldCall,
} from "./lead/cards.ts";
import type { HostTemplate } from "./lead/host-text.ts";
import { isWaiting } from "./lead/note-order.ts";
import { branchPhrase } from "./lead/plain-errors.ts";
import { cap, sanitizeData, sanitizeLabel } from "./lead/quote-data.ts";
import {
	type HoldFacts,
	type LandingNow,
	recovery,
	worksLand,
} from "./lead/red-hold.ts";
import { reviewWaits } from "./lead/review-waits.ts";
import { LOGIN_WAIT_NOTE_MS, lastTried } from "./lead/run-phase.ts";
import { spendPauseDetail } from "./lead/spend-pause-card.ts";
import { offeredCommands } from "./lead-commands.ts";
import { ESCALATE_AFTER_SWEEPS } from "./maintenance.ts";
import {
	type CancelCause,
	claimGivenBackAs,
	returnedSentence,
} from "./merge-approval.ts";
import {
	DEPENDENCY_CHANGES_KEY,
	HOST_MERGE_TOOL,
	readDependencyChanges,
	TOO_MANY_LINKS,
	UNFOLLOWED_LINKS,
} from "./merge-gate.ts";
import { type RedRow, redHold } from "./merge-holds.ts";
import {
	CHECKS_KEPT_KEY,
	type NotNow,
	type ProjectChecksView,
	PUSH_REFUSED_KEY,
} from "./merge-queue.ts";
import { idleRepairTask, repairState } from "./new-check-task.ts";
import { introduced, leadMessage, said } from "./outward.ts";
import { ownerDecision, ownerDecisions } from "./owner-decision.ts";
import {
	type CheckLine,
	checkLines,
	projectChecksSentence,
} from "./run-checks.ts";
import type { TaskRow, TaskService } from "./task-service.ts";
import type { Unmet } from "./unmet-checks.ts";

/**
 * The operator's attention queue. Derived in one place so the badge,
 * notifications and list agree; lives in the daemon so the API layer has no
 * business logic or direct DB access.
 */

/** The waits of a failing choice that move on by themselves in a short while. */
const UNDER_WAY: ReadonlySet<ChoiceWait["at"]> = new Set([
	"line",
	"merging",
	"rebasing",
	"reverifying",
]);

export type InboxKind =
	| "main_red"
	| "clarify"
	| "review"
	| "blocked"
	| "failed_run"
	| "merge_parked"
	| "trigger_disarmed"
	/** What the host holds under this project's id but not this repository (`host-notes.ts`). */
	| "host_grant"
	| "trigger_failed"
	/** The host refused to push a merge: the repository's git config could run a program. */
	| "push_refused"
	| "sweep_infra"
	| "verify_infra"
	| "admission"
	| "draft_failed"
	| "ownership_conflict"
	| "followups"
	| "needs_answer"
	| "approval_pending"
	| "stalled"
	/** A spending pause waits for the owner (`budgets.ts`): runs or new work are held on it. */
	| "budget"
	/** A provider login failed (`auth-failure.ts`): that provider is held fleet-wide until a person logs in again. */
	| "auth_hold"
	/** The brain's circuit is open (repeated failed turns); a person resets it. */
	| "brain_stuck"
	/** The brain asked for a person (`notify_human`, any kind but `fyi`). */
	| "brain_notice"
	/** A brain action is held until the owner approves or declines it (decision rights). */
	| "brain_decision"
	/** The brain's act tools are paused for this project (`act-breaker.ts`). */
	| "brain_breaker"
	/** The egress proxy stopped a run at its upload budget: possible exfiltration. */
	| "egress_budget"
	/** The project's saved checks are not accepted, or merges wait on the
	 *  owner's one answer about them. */
	| "project_checks"
	/** A landing ran a task's accepted check that someone had taken off it, and
	 *  it passed: nothing waits. */
	| "checks_kept"
	/** A check the integration branch has never passed fails there. No landed
	 *  task is responsible, and the branch is not marked red for it. */
	| "new_check_failing"
	/** mfw's open task for such checks, when it no longer awaits any of those
	 *  it was filed for. It is only said: the task stays as it is. */
	| "repair_task_idle"
	/** The project checks only that something changed: said once, to read. */
	| "default_check"
	/** A task's card is there and cannot be read: it is on no list. */
	| "unreadable_card"
	/** A merge changed dependency files without a card: notify-after, nothing to do. */
	| "dependency_change"
	/** A wait for the Codex login that has gone on long (to read), or processes keeping it that stay (the owner's to fix). */
	| "login_wait";

export type InboxSeverity = "critical" | "attention" | "info";

/**
 * How an item competes for a person's attention (the Phase 0 form of the
 * three attention classes):
 *   act = needs a decision or an unblock from you.
 *   know = worth reading, nothing to do.
 *   ambient = mfw is handling it; shown so it is not hidden, never counted.
 */
type AttentionClass = "act" | "know" | "ambient";

export const ATTENTION_CLASSES: readonly AttentionClass[] = [
	"act",
	"know",
	"ambient",
];

export interface InboxItem {
	/** Stable across recomputation, so dismissals and notifications key off it. */
	id: string;
	project: string;
	kind: InboxKind;
	severity: InboxSeverity;
	/** Derived from `kind` and `severity` by `attentionOf`; never set by a collector. */
	attention: AttentionClass;
	title: string;
	detail: string;
	taskId?: string;
	runId?: string;
	/** `trigger_disarmed` / `trigger_failed`: the trigger definition id. */
	defId?: string;
	/** `merge_parked` only: the merge job id its retry/abandon/sendToReady actions key off. */
	mergeJobId?: number;
	/** The exact remedy, for kinds that are a refusal (`admission`). */
	fix?: string;
	/**
	 * The node to select for this item: `run:<id>` when the item is about a
	 * live or failed run, else `task:<id>`, else `merge:<jobId>`; `brain` (the
	 * project's root node) for project-level items such as `main_red`.
	 */
	ref: string;
	/** `host_grant` only: the screen that has what the note is about. */
	hostTarget?: HostTarget;
	/** How to answer in place, for items a person can answer or approve. */
	answer?: InboxAnswer;
	/** `approval_pending`: the pending tool approval the answer resolves. */
	requestId?: string;
	ts: number;
	/** The owner chose "Not now" (`DEFERRABLE_KINDS`): still listed and answerable, off the desk, `know` until it changes. */
	deferred?: boolean;
	/** Over the machine's `act` budget (`act-budget.ts`): listed and answerable, shown folded. */
	heldBack?: boolean;
	/** Release position among held items; 0 comes back first. */
	heldRank?: number;
	/** The plain-language form of this note, built from host facts (`lead/cards.ts`). */
	card?: DecisionCard;
	/** `main_red` only: what the branch is red for, each of which the owner can
	 *  stop requiring from the note. */
	redFor?: RedFor[];
	/** The branch a note about landing is about, from the job or the project's settings: data. */
	onBranch?: string;
	/** The way out of something that holds merges: listed, never set aside or
	 *  hidden, for as long as it does. A parked job's and a held call's notes
	 *  can be set aside instead, and stay listed with their answers. */
	holds?: true;
	/** Set on the fields mfw's own template wrote: only the data in them is guarded. */
	hostText?: HostTemplate;
}

export interface RedFor {
	/** Names it to `tasks.stopRequiring`. */
	key: string;
	/** The whole check, as the review screen draws one: data. */
	lines: CheckLine[];
	/** A row of an earlier version, not a check yet: whose, by its card's title
	 *  when it has one, and what it called failing (data). `unfound`: a sweep
	 *  has looked for what it names and not found it; before that it cannot be
	 *  stopped. */
	earlier: { title: string | null; detail: string; unfound: boolean } | null;
}

type KeptNote = {
	taskId: string;
	at: number;
	lines: { value: string }[];
};

/** What a collector builds: the item before `ref`, `attention` and `card` are derived, plus the facts its card reads. */
type Collected = Omit<InboxItem, "ref" | "attention" | "card"> & {
	cardFacts?: CardFacts;
};

export type InboxAnswer =
	| { mode: "text" }
	| { mode: "options"; options: string[] }
	| { mode: "approve"; requestId?: string };

/** Items keyed on the run rather than the task: answering or inspecting them is a run-level act. */
const RUN_KINDS: ReadonlySet<InboxKind> = new Set([
	"needs_answer",
	"clarify",
	"approval_pending",
	"stalled",
	"failed_run",
]);

function refOf(item: Omit<InboxItem, "ref" | "attention">): string {
	if (RUN_KINDS.has(item.kind) && item.runId) return `run:${item.runId}`;
	if (item.taskId) return `task:${item.taskId}`;
	if (item.mergeJobId !== undefined) return `merge:${item.mergeJobId}`;
	if (item.runId) return `run:${item.runId}`;
	return "brain";
}

/** The note's name for each thing only the owner ends. */
const BLOCKED_LOGIN_TITLE: Record<CodexBlockCause, string> = {
	record: "mfw cannot tell who has the codex login",
	link: "a link stops mfw from moving the codex login",
	files: "mfw cannot work with its files for the codex login",
};

/** A host note's headline, one per kind: mfw's words, with no id or name in them. */
export const HOST_NOTE_TITLES: Record<HostNoteKind, string> = {
	secret_grants: "some secret grants give nothing right now",
	grants_file: "the secret grant file needs fixing",
	host_file: "a file on this machine needs fixing",
	leases: "older resource leases still hold capacity",
	pods: "RunPod Pods are left running that no project owns",
	runpod_cap: "the RunPod account's hard caps need you",
	runpod_lock: "mfw lost its lock on the RunPod account",
	tokens: "older API tokens reach nothing now",
	set_aside_database: "a database that is not this project's was set aside",
	pod_deleted: "mfw deleted a RunPod Pod",
	pod_held: "mfw is keeping a RunPod Pod for a run's result",
	pod_lost: "a RunPod Pod that may have held a run's result is gone",
	remote_run: "a run's remote machine is out of reach",
	held_merge: "a run's merge is held here",
	checkout_elsewhere: "merges are held: mfw’s branch is not checked out",
	landing_blocked: "work cannot be put on the branch",
	decision_ended: "what you chose to merge for a task no longer stands",
};

/** What may be costing money, or stops finished work from landing: never
 *  folded away. */
const CRITICAL_NOTES: ReadonlySet<HostNoteKind> = new Set([
	"pods",
	"runpod_cap",
	"runpod_lock",
	"remote_run",
	"checkout_elsewhere",
	"landing_blocked",
	"decision_ended",
]);

/** How long the note of what mfw ended stays among the owner's notes. */
const ENDED_NOTE_MS = 24 * 60 * 60_000;

/**
 * Severity is about involvement, not alarm:
 *   critical = mfw is stuck and cannot proceed without you.
 *   attention = a decision only you can make.
 *   info = handled, no reply needed.
 *
 * `main_red` and the `*_infra` kinds are computed dynamically in `collect()`;
 * their entries here are fallbacks.
 */
const SEVERITY: Record<InboxKind, InboxSeverity> = {
	egress_budget: "critical",
	main_red: "critical",
	// Only pushed after `MergeQueue` exhausted its retries (`merge-queue.ts`).
	merge_parked: "critical",
	clarify: "attention",
	review: "attention",
	// All automatic remedies (repair, resume, stall retries) ran out.
	blocked: "critical",
	// A disarm is a trust decision and is never auto-cleared (see `arming.ts`).
	trigger_disarmed: "attention",
	host_grant: "attention",
	// Bumped to "critical" per item when armed with `on_failure: hold_dispatch`.
	trigger_failed: "attention",
	// The remote is falling behind until a person clears the config.
	push_refused: "critical",
	// "info" below `ESCALATE_AFTER_SWEEPS` (still retrying), "critical" past it.
	sweep_infra: "info",
	// Same, for the finalize-time verify of a completed run's DoD checks.
	verify_infra: "info",
	admission: "attention",
	// Not urgent (the task dispatches on its default DoD), but a column of
	// unexpanded cards must not go silent.
	draft_failed: "attention",
	failed_run: "info",
	// Not wrong yet (the scheduler serializes them), but only a person can
	// decide which goes first or whether the claims are too broad.
	ownership_conflict: "attention",
	// Parked in backlog on purpose; nothing runs until someone triages them.
	followups: "info",
	// A task run stopped to ask; its task waits blocked until answered.
	needs_answer: "attention",
	// A live run is paused on a tool approval only a person can give.
	approval_pending: "attention",
	// A live run went quiet, or ended its turn on background work.
	stalled: "attention",
	// Only a person can raise the limit; the rest of the board keeps running.
	budget: "attention",
	// Only the owner can log the fleet dir in again; nothing retries meanwhile.
	auth_hold: "critical",
	// The brain cannot proceed on its own; dispatch continues on the fixed pipeline.
	brain_stuck: "critical",
	// Already landed under the decision rights; for reading.
	dependency_change: "info",
	// It ends by itself; the one the owner must end is made "critical" per item.
	login_wait: "info",
	// Only a person can supply what the brain asked for.
	brain_notice: "attention",
	// Nothing runs until the owner answers; the rest of the fleet keeps going.
	brain_decision: "attention",
	// The brain can read but not act until this closes.
	brain_breaker: "critical",
	project_checks: "attention",
	unreadable_card: "attention",
	checks_kept: "info",
	new_check_failing: "attention",
	repair_task_idle: "attention",
	default_check: "info",
};

/** Only an answer clears this: a dismissal changes nothing about it. A note
 *  that is the way out of a hold on merges says so itself (`InboxItem.holds`). */
const UNDISMISSABLE: ReadonlySet<InboxKind> = new Set([
	"brain_breaker",
	"unreadable_card",
	// Only an answer ends a spending pause: what it covers stays held.
	"budget",
]);

/**
 * The row a "Not now" leaves. It names the note AND what the note was asking,
 * so the next request under the same note id is not born set aside. A tool
 * approval and a held call are told apart by their request alone.
 */
function deferKey(item: InboxItem): string {
	const asked = item.requestId ?? `${item.ts}\n${item.detail}`;
	return `later:${item.id}:${createHash("sha256").update(asked).digest("hex").slice(0, 16)}`;
}

/** How long a note must have been seen missing, pass after pass, before its
 *  dismissal is dropped: one that could not be read for a while keeps it. */
export const NOTE_GONE_MS = 24 * 60 * 60_000;

/**
 * The most that the time between two passes adds to that. A server that was
 * stopped, a host that slept or a clock that jumped saw nothing meanwhile.
 */
export const GONE_STEP_MS = 15 * 60_000;

/** The dismissals whose note the passes found missing, and for how long. */
const GONE_KEY = "inbox_gone";

interface Missing {
	/** The latest pass that found it missing. */
	lastAt: number;
	/** The time those passes, one after another, cover. */
	coveredMs: number;
}

/** The passes so far and one at `now`, which adds the time since the last. */
function missedAgain(before: Missing | undefined, now: number): Missing {
	if (!Number.isFinite(before?.lastAt) || !Number.isFinite(before?.coveredMs))
		return { lastAt: now, coveredMs: 0 };
	const { lastAt, coveredMs } = before as Missing;
	return {
		lastAt: now,
		coveredMs: coveredMs + Math.min(Math.max(0, now - lastAt), GONE_STEP_MS),
	};
}

/** Merge jobs the queue still has. */
const OPEN_MERGE_STATES: MergeJobState[] = [
	"queued",
	"merging",
	"rebasing",
	"reverifying",
	"parked",
	"held",
];

/** The note a stored row is about: a "Not now" row also names what was asked. */
const noteOf = (key: string) =>
	key.startsWith("later:")
		? key.slice("later:".length, key.lastIndexOf(":"))
		: key;

/** How long an un-dismissed `notify_human` stays in the queue. */
const BRAIN_NOTICE_DAYS = 7;

const RANK: Record<InboxSeverity, number> = {
	critical: 0,
	attention: 1,
	info: 2,
};

export class InboxService {
	constructor(
		private readonly deps: {
			handle: ProjectDbHandle;
			project: string;
			/** The branch the project's work lands on, for the notes that name it. */
			integrationBranch?: string;
			/** The project's stable id, for the ids of project-wide items: their dismissals must outlive a rename. Default: `project`. */
			projectKey?: string;
			tasks: TaskService;
			/** Triggers that disarmed themselves. Narrow read, not the whole `TriggerService`, to avoid a definition scan. */
			triggers?: {
				disarmed(): Promise<
					{
						defId: string;
						at: number;
						reason: string;
						armedBy: string;
						found?: string;
					}[]
				>;
				/** Triggers whose last delivery died. Same scan-free read as `disarmed`. */
				failing(): Promise<
					{ defId: string; at: number; detail: string; holdDispatch: boolean }[]
				>;
				/** Triggers left unarmed because their saved arming is not trusted. */
				needsRearm?(): Promise<{ ids: string[]; at: number }>;
			};
			/** Whether this project's `main_red` breaker admits its own cause task. Read live so settings changes show on the next render. */
			selfRepairMainRed?: () => boolean;
			/** Whether a lead route is set up, by the scheduler's own test. Read live. */
			leadRoute?: () => boolean;
			/** Tasks already queued or mid-merge; not re-offered for review. Scan-free like `triggers`. */
			mergeQueue?: {
				activeByTask(): Promise<{ taskId: string }[]>;
				/** The sentence of a review held because its checks changed. */
				changedChecksNotice?(taskId: string): Promise<string | null>;
				/** Why a task in review was handed back from the queue. */
				returnedFromQueue?(taskId: string): Promise<CancelCause | null>;
				/** The project's checks against what the owner accepted. */
				projectChecks?(): Promise<ProjectChecksView>;
				/** What an ordinary merge faces now, by what the queue admits by. */
				landingNow?(): Promise<LandingNow>;
				/** What stops the queue taking a run's queued job now. */
				notRunning?(runId: string): Promise<NotNow | null>;
			};
			/** Spending pauses that wait for the owner, one item each (`budgets.ts`). */
			budgets?: {
				pausesForInbox(): Promise<SpendPause[]>;
			};
			/** Host records naming this project that grant or own nothing here.
			 *  `spokenFor`: runs whose landing has a note of its own here. */
			hostNotes?: (spokenFor: ReadonlySet<string>) => Promise<HostNote[]>;
			/** The runs held for the owner: whatever a step of theirs recorded, they wait for nothing. */
			heldRuns?: () => Promise<{ id: string }[]>;
			/** The lead's own wait for the Codex login, while it is waiting. */
			leadLoginWait?: () => { holder: CodexLoginHolder; since: number } | null;
			/** Processes of a finished run that stayed when mfw's turn to end them came, and have kept the login a while. */
			codexStuck?: () => CodexStuck | null;
			/** What mfw has signalled for the Codex login, newest first. */
			codexKills?: () => CodexKill[];
			/** Why the record of who has the Codex login cannot be believed, if it cannot. */
			codexRecordProblem?: () => {
				why: CodexBlockCause;
				says: string;
				fix: string;
				since: number;
			} | null;
			now?: () => number;
			/** Providers held for a failed login (`ProviderHoldStore` entries with reason `auth`). */
			authHolds?: () => Promise<
				{ key: string; since: number; until: number }[]
			>;
			admission?: {
				issues(): Promise<
					{
						id: string;
						taskId: string;
						runId: string;
						holdReason: string | null;
						fix?: { text: string };
						/** True: its words are all mfw's own. */
						ownWords?: true;
						updatedAt: Date;
					}[]
				>;
			};
		},
	) {}

	/** Landings that ran a task check no longer on its card, in the last week. */
	private async keptChecks(): Promise<KeptNote[]> {
		const rows = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(like(engineKv.key, `${CHECKS_KEPT_KEY}%`));
		const since = Date.now() - BRAIN_NOTICE_DAYS * 86_400_000;
		return rows.flatMap((row) => {
			const v = row.value as Partial<KeptNote> | null;
			return typeof v?.taskId === "string" &&
				typeof v.at === "number" &&
				v.at >= since &&
				Array.isArray(v.lines)
				? [v as KeptNote]
				: [];
		});
	}

	/** Everything needing attention in this project, newest-and-worst first. */
	async list(): Promise<InboxItem[]> {
		const dismissed = new Set(
			(await this.deps.handle.db.select().from(inboxDismissals)).map(
				(d) => d.itemId,
			),
		);
		const items = (await this.collect()).flatMap((i): InboxItem[] => {
			// The way out of a hold on merges is listed for as long as the hold
			// lasts: no dismissal, whenever it was stored, speaks of it.
			if (i.holds) return [i];
			// A note that can be set aside is never hidden by a dismissal, only moved to the ones to read.
			if (DEFERRABLE_KINDS.has(i.kind))
				return dismissed.has(deferKey(i))
					? [{ ...i, deferred: true, attention: "know" }]
					: [i];
			return !dismissed.has(i.id) || UNDISMISSABLE.has(i.kind) ? [i] : [];
		});
		items.sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.ts - a.ts);
		return items;
	}

	/** "Got it" on a note to read, or "Not now" on one that asks for an answer. */
	async dismiss(itemId: string): Promise<void> {
		const item = (await this.collect()).find((i) => i.id === itemId);
		await this.deps.handle.db
			.insert(inboxDismissals)
			.values({
				itemId:
					item && DEFERRABLE_KINDS.has(item.kind) ? deferKey(item) : itemId,
				dismissedAt: new Date(),
			})
			.onConflictDoNothing();
	}

	/**
	 * The owner brought a set-aside note back: it waits for them again, in its
	 * own class and in every count. Only a "Not now" is undone, and only the one
	 * for what the note asks now. False: there was none to undo.
	 */
	async bringBack(itemId: string): Promise<boolean> {
		const item = (await this.collect()).find((i) => i.id === itemId);
		if (!item || !DEFERRABLE_KINDS.has(item.kind)) return false;
		const removed = await this.deps.handle.db
			.delete(inboxDismissals)
			.where(eq(inboxDismissals.itemId, deferKey(item)))
			.returning({ itemId: inboxDismissals.itemId });
		return removed.length > 0;
	}

	/**
	 * Drop dismissals for items that cleared, so a recurrence surfaces again.
	 * Kept: that of a note that is there, of one that names what a hold or the
	 * owner's decision still names, and of the note said once for a project.
	 * With `goneForMs`, a note must have been missing at every such pass over
	 * that much watched time. Notes that cannot be read drop nothing: the error
	 * is the caller's.
	 */
	async prune(opts: { goneForMs?: number } = {}): Promise<number> {
		const db = this.deps.handle.db;
		// Read first: what is dismissed while the notes are collected is not judged.
		const rows = await db.select().from(inboxDismissals);
		const [kept] = await db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, GONE_KEY));
		const before = (kept?.value ?? {}) as Record<string, Missing>;
		const gone: Record<string, Missing> = {};
		let pruned = 0;
		if (rows.length > 0) {
			const live = new Set(
				(await this.collect()).flatMap((i) => [i.id, deferKey(i)]),
			);
			const named = await this.stillNamed();
			const now = this.deps.now?.() ?? Date.now();
			for (const { itemId } of rows) {
				const note = noteOf(itemId);
				if (
					live.has(itemId) ||
					note.startsWith("default_check:") ||
					[note, ...note.split(":")].some((part) => named.has(part))
				)
					continue;
				const missing = missedAgain(before[itemId], now);
				if (missing.coveredMs < (opts.goneForMs ?? 0)) {
					gone[itemId] = missing;
					continue;
				}
				await db
					.delete(inboxDismissals)
					.where(eq(inboxDismissals.itemId, itemId));
				pruned++;
			}
		}
		if (JSON.stringify(gone) !== JSON.stringify(before))
			await db
				.insert(engineKv)
				.values({ key: GONE_KEY, value: gone, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value: gone, updatedAt: new Date() },
				});
		return pruned;
	}

	/**
	 * The runs, tasks and merge notes that a hold or an owner's decision names
	 * now. A note about one may be left out meanwhile and come back.
	 */
	private async stillNamed(): Promise<Set<string>> {
		const db = this.deps.handle.db;
		const jobs = await db
			.select()
			.from(mergeJobs)
			.where(inArray(mergeJobs.state, OPEN_MERGE_STATES));
		const questions = await db
			.select({ runId: clarifications.runId })
			.from(clarifications)
			.where(isNull(clarifications.resolvedAt));
		return new Set(
			[
				...((await this.deps.heldRuns?.()) ?? []).map((run) => run.id),
				...jobs.flatMap((j) => [`merge_parked:${j.id}`, j.runId, j.taskId]),
				...questions.map((q) => q.runId),
				...(await ownerDecisions(db)).flatMap((d) => [d.taskId, d.runId]),
			].filter((name): name is string => !!name),
		);
	}

	private async collect(): Promise<InboxItem[]> {
		const items = await this.collectItems();
		return items.map(({ cardFacts, ...item }) => {
			const base = {
				...item,
				ref: refOf(item),
				attention: attentionOf(item.kind, item.severity),
			};
			return { ...base, card: describeCard(base, cardFacts) };
		});
	}

	private async collectItems(): Promise<Collected[]> {
		const db = this.deps.handle.db;
		const project = this.deps.project;
		const items: Collected[] = [];
		const choices = await failingChoices(db);
		const hostNotes =
			(await this.deps.hostNotes?.(new Set(choices.map((c) => c.job.runId)))) ??
			[];
		/** Jobs the held note speaks for: retrying one would do nothing. */
		const heldJobs = new Set(
			hostNotes.flatMap((n) => (n.mergeJobId ? [n.mergeJobId] : [])),
		);
		for (const note of hostNotes) {
			items.push({
				id: `host_grant:${note.what}:${note.subjects.join(",")}`,
				project,
				kind: "host_grant",
				// What may be costing money is not put away with a click. A local
				// run that is another folder's costs nothing, but holds its place
				// here until the owner acts: it waits on the desk.
				severity: note.local
					? SEVERITY.host_grant
					: note.held
						? // A Pod held for a result: as urgent as what is asked of you.
							note.held === "act"
							? "critical"
							: note.held === "lost"
								? SEVERITY.host_grant
								: "info"
						: note.informs
							? "info"
							: CRITICAL_NOTES.has(note.what)
								? "critical"
								: SEVERITY.host_grant,
				title: note.local
					? "a run here is held: it may be another folder's"
					: HOST_NOTE_TITLES[note.what],
				detail: hostNoteText(note),
				ts: 0,
				...(note.holds ? { holds: true } : {}),
				...(note.runId ? { runId: note.runId } : {}),
				...(note.mergeJobId ? { mergeJobId: note.mergeJobId } : {}),
				...(note.target ? { hostTarget: note.target } : {}),
				cardFacts: { kind: "host_grant", note },
			});
		}
		for (const issue of (await this.deps.admission?.issues()) ?? []) {
			items.push({
				id: `admission:${issue.id}`,
				project,
				kind: "admission",
				severity: "attention",
				title: "task admission needs attention",
				detail: issue.holdReason ?? "host admission is unavailable",
				...(issue.fix ? { fix: issue.fix.text } : {}),
				...(issue.ownWords
					? { cardFacts: { kind: "mfw_words" as const } }
					: {}),
				taskId: issue.taskId,
				runId: issue.runId,
				ts: issue.updatedAt.getTime(),
			});
		}

		for (const h of (await this.deps.authHolds?.()) ?? []) {
			items.push({
				id: `auth_hold:${h.key}`,
				project,
				kind: "auth_hold",
				severity: "critical",
				title: `${h.key} login failed: dispatch to it is held`,
				detail: `A run could not authenticate. Every task routed to ${h.key} waits, in every project, and nothing is retried; the hold lapses ${new Date(h.until).toISOString()} unless cleared.`,
				fix: `Log the fleet's ${h.key} account in again with the vendor's own login, then clear the hold in Settings → Routing.`,
				cardFacts: { kind: "auth_hold", provider: h.key, until: h.until },
				ts: h.since,
			});
		}

		for (const pause of (await this.deps.budgets?.pausesForInbox()) ?? []) {
			const task = pause.taskId
				? await this.deps.tasks.get(pause.taskId).catch(() => null)
				: null;
			items.push({
				id: pause.id,
				project,
				kind: "budget",
				// A finished run with nothing left to hold is only for reading.
				severity: holdsSomething(pause) ? "attention" : "info",
				title: "paused at a spending limit",
				detail: spendPauseDetail(pause),
				fix: "Answer on the note: raise the limit, continue once, or stop.",
				...(pause.taskId ? { taskId: pause.taskId } : {}),
				...(pause.runId ? { runId: pause.runId } : {}),
				cardFacts: {
					kind: "spend_pause",
					pause,
					taskTitle: task?.title ?? null,
				},
				ts: pause.at,
			});
		}

		const breaches = await db
			.select()
			.from(engineKv)
			.where(like(engineKv.key, `${EGRESS_BREACH_KEY_PREFIX}%`));
		for (const row of breaches) {
			const b = row.value as {
				runId: string;
				scope: "destination" | "total";
				destination: string;
				limitBytes: number;
				at: number;
			};
			const limit = `${Math.round(b.limitBytes / 1024 ** 2)} MiB`;
			items.push({
				id: `egress_budget:${b.runId}`,
				project,
				kind: "egress_budget",
				severity: SEVERITY.egress_budget,
				title: `run stopped at its upload budget: ${b.destination}`,
				detail:
					b.scope === "total"
						? `The host's proxy saw this run reach its ${limit} total upload limit, last sending to ${b.destination}. Its connections were closed and new ones are refused.`
						: `The host's proxy saw this run send ${limit} to ${b.destination}, its limit per destination. Its connections were closed and new ones are refused.`,
				fix: "Check what the run was sending. If it was legitimate, raise agentEgressUploadBudget in this project's config and run it again.",
				runId: b.runId,
				cardFacts: {
					kind: "egress",
					scope: b.scope,
					destination: b.destination,
					limitBytes: b.limitBytes,
				},
				ts: b.at,
			});
		}

		// Checks the branch has never passed. Read now, as everything about them
		// is. With the saved checks unreadable nothing can be said.
		const unmet = await this.deps.tasks.unmetChecks?.().catch(() => null);
		// The reading the merge queue holds on, for every note that speaks of it.
		const v = await redHold(db);
		const redItems = v
			? await redItemsOf(db, this.deps.tasks.stoppedChecks)
			: [];
		const hold = await this.holdFacts(
			v,
			redItems,
			unmet,
			hostNotes.some((n) => n.what === "checkout_elsewhere"),
		);
		if (v) {
			const main = await this.mainRedInfo(v.causeTaskId, hold);
			const titled = async (id: string) =>
				(await this.deps.tasks.get(id))?.title ?? null;
			const redFor: RedFor[] = [];
			for (const { key, check, earlier } of redItems)
				redFor.push({
					key,
					lines: check
						? checkLines({ plan: planOf([check]), prefix: null })
						: [],
					earlier: earlier
						? {
								title: await titled(earlier.taskId),
								detail: earlier.detail,
								unfound: earlier.unfound,
							}
						: null,
				});
			const redOn = v.branch ?? this.deps.integrationBranch;
			items.push({
				holds: true,
				redFor,
				id: `main_red:${this.deps.projectKey ?? project}`,
				project,
				kind: "main_red",
				severity: main.severity,
				title: `${branchPhrase(redOn)} is red${v.escalated ? " and has stayed red" : ""}`,
				onBranch: redOn,
				detail: main.detail,
				taskId: v.causeTaskId,
				cardFacts: {
					kind: "main_red",
					hold,
					// By its title, never its id; unread, nothing names it.
					cause: v.causeTaskId ? await titled(v.causeTaskId) : undefined,
					stoppedBefore: redItems.some((i) => i.stoppedBefore),
				},
				ts: v.since ?? Date.now(),
			});
		}

		const [pushRow] = await db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, PUSH_REFUSED_KEY));
		if (pushRow) {
			const v = pushRow.value as {
				at?: number;
				branch?: string;
				reason?: string;
			};
			items.push({
				id: `push_refused:${this.deps.projectKey ?? project}`,
				project,
				kind: "push_refused",
				severity: SEVERITY.push_refused,
				title: `push refused: ${v.branch ?? "integration branch"}`,
				detail: v.reason ?? "the push was refused",
				ts: v.at ?? Date.now(),
			});
		}

		// Saved checks that cannot be read are said, and cost no other note.
		const read = await this.deps.mergeQueue
			?.projectChecks?.()
			.catch(() => "unreadable" as const);
		if (read === "unreadable")
			items.push({
				id: `project_checks:${this.deps.projectKey ?? project}`,
				project,
				kind: "project_checks",
				// Merges wait on it, or will at their turn: only an answer ends it.
				holds: true,
				severity: "critical",
				title: `the saved checks of ${project} cannot be read`,
				detail: "",
				cardFacts: { kind: "project_checks", state: read, waiting: 0 },
				ts: 0,
			});
		const checks = read === "unreadable" ? undefined : read;
		// Unaccepted checks, or merges waiting on the project: one answer covers
		// every task, so it is one note.
		if (checks && (checks.state !== "accepted" || checks.waiting > 0)) {
			items.push({
				id: `project_checks:${this.deps.projectKey ?? project}`,
				project,
				kind: "project_checks",
				holds: true,
				// With nothing waiting, the fleet moves on: the accepted checks run
				// beside the saved ones.
				severity: checks.waiting > 0 ? "critical" : SEVERITY.project_checks,
				title:
					checks.state === "accepted"
						? `merges wait on the project checks of ${project}`
						: `Project checks changed: this affects every task in ${project}`,
				detail: projectChecksSentence(checks),
				cardFacts: {
					kind: "project_checks",
					state: checks.state,
					waiting: checks.waiting,
					commands: (await offeredCommands(db)).length,
					now: await this.deps.mergeQueue?.landingNow?.(),
				},
				// Stable while the same checks are saved.
				ts: 0,
			});
		}

		// Said once for the project: its id never changes, so one dismissal stays.
		if (checks?.onlyDefault) {
			items.push({
				id: `default_check:${this.deps.projectKey ?? project}`,
				project,
				kind: "default_check",
				severity: SEVERITY.default_check,
				title: "Only “something changed” is checked",
				detail: "",
				ts: 0,
			});
		}

		// Checks the branch has never passed: one note, whatever their number.
		// A check that is gone is in no note.
		if (unmet && unmet.entries.length > 0) {
			const ids = unmet.entries.map((e) => e.id).sort();
			const repair = await repairState(db, this.deps.tasks, ids);
			// Reaching the bound is told once, also to an owner who put the
			// earlier note away.
			const told = [...ids, ...(repair === "spent" ? ["spent"] : [])];
			items.push({
				id: `new_check_failing:${this.deps.projectKey ?? project}:${createHash("sha256").update(told.join("\n")).digest("hex").slice(0, 16)}`,
				project,
				kind: "new_check_failing",
				severity: SEVERITY.new_check_failing,
				title: `a new check does not pass on ${branchPhrase(this.deps.integrationBranch)}`,
				onBranch: this.deps.integrationBranch,
				detail: namedChecks(unmet.entries.map((c) => c.check)),
				cardFacts: {
					kind: "new_check_failing",
					repair,
					project: unmet.entries.some((c) => c.project),
					own: unmet.entries.some((c) => !c.project),
					hold,
				},
				ts: unmet.since,
			});
		}

		const idle = unmet
			? await idleRepairTask(
					db,
					this.deps.tasks,
					unmet.kept.map((o) => o.id),
				)
			: null;
		if (idle) {
			items.push({
				id: `repair_task_idle:${idle.id}`,
				project,
				kind: "repair_task_idle",
				severity: SEVERITY.repair_task_idle,
				title: "a task mfw filed may have nothing left to do",
				detail: idle.title,
				taskId: idle.id,
				ts: idle.createdAt.getTime(),
			});
		}

		for (const kept of await this.keptChecks()) {
			items.push({
				id: `checks_kept:${kept.taskId}:${kept.at}`,
				project,
				kind: "checks_kept",
				severity: SEVERITY.checks_kept,
				title: "a check you accepted was taken off a task, and still ran",
				detail: kept.lines
					.map((l) => sanitizeData(revealHidden(l.value), 200))
					.join("\n"),
				taskId: kept.taskId,
				ts: kept.at,
			});
		}

		for (const card of this.deps.tasks.unreadableCards?.() ?? []) {
			items.push({
				id: `unreadable_card:${this.deps.projectKey ?? project}:${card.id}`,
				project,
				kind: "unreadable_card",
				severity: SEVERITY.unreadable_card,
				title: "a task card cannot be read",
				detail: basename(card.file),
				ts: 0,
			});
		}

		// A check failing identically at the last known-good commit means the
		// sweep cannot verify, not that a task regressed; it gets its own item.
		const [infraRow] = await db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, "sweep_infra"));
		if (infraRow && (infraRow.value as { active?: boolean }).active) {
			const v = infraRow.value as {
				since?: number;
				attempts?: number;
				detail?: string;
				taskIds?: string[];
			};
			const attempts = v.attempts ?? 0;
			items.push({
				id: `sweep_infra:${this.deps.projectKey ?? project}`,
				project,
				kind: "sweep_infra",
				severity: attempts >= ESCALATE_AFTER_SWEEPS ? "critical" : "info",
				title: "regression sweep cannot verify reliably",
				detail:
					v.detail ??
					"checks are failing the same way at the last known-good commit",
				cardFacts: { kind: "ambient_infra", attempts },
				ts: v.since ?? Date.now(),
			});
		}

		// Same signal-death fact from the finalize-time DoD check; shares
		// `ESCALATE_AFTER_SWEEPS` with `sweep_infra`.
		const [verifyInfraRow] = await db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, "verify_infra"));
		if (
			verifyInfraRow &&
			(verifyInfraRow.value as { active?: boolean }).active
		) {
			const v = verifyInfraRow.value as {
				since?: number;
				attempts?: number;
				detail?: string;
				taskIds?: string[];
			};
			const attempts = v.attempts ?? 0;
			const taskId = v.taskIds?.[0];
			items.push({
				id: `verify_infra:${this.deps.projectKey ?? project}`,
				project,
				kind: "verify_infra",
				severity: attempts >= ESCALATE_AFTER_SWEEPS ? "critical" : "info",
				title: "a DoD check keeps crashing, not failing",
				detail:
					v.detail ??
					"a check process was killed by a signal; this looks like a " +
						"toolchain or infrastructure problem, not a code regression",
				taskId,
				cardFacts: { kind: "ambient_infra", attempts },
				ts: v.since ?? Date.now(),
			});
		}

		const openClarify = await db
			.select({
				clarification: clarifications,
				taskId: runs.taskId,
				activityDetail: runs.activityDetail,
				harness: runs.harness,
			})
			.from(clarifications)
			.leftJoin(runs, eq(runs.id, clarifications.runId))
			.where(isNull(clarifications.resolvedAt));
		const questionTasks = new Set<string>();
		// A worker's question is the brain's first (`answer_question`); a person
		// sees it once the brain escalated it, or when no brain is there to ask.
		const awaiting = await readAwaiting(this.deps.handle);
		const [session] = await db
			.select({ status: brainSessions.status })
			.from(brainSessions)
			.where(ne(brainSessions.status, "retired"));
		const brainDecides = !!session && session.status !== "failed";
		for (const {
			clarification: c,
			taskId,
			activityDetail,
			harness,
		} of openClarify) {
			const unanswered = c.items.filter((i) => i.answer === null).length;
			if (c.kind === TASK_QUESTION_KIND) {
				if (taskId) questionTasks.add(taskId);
				if (
					brainDecides &&
					taskId &&
					awaiting[taskId]?.runId === c.runId &&
					awaiting[taskId]?.class === "question"
				) {
					continue;
				}
				// The options the agent offered live on its activity detail.
				const offered = (activityDetail as { options?: unknown } | null)
					?.options;
				const options = Array.isArray(offered)
					? offered.filter((o): o is string => typeof o === "string")
					: [];
				items.push({
					id: `needs_answer:${c.runId}`,
					project,
					kind: "needs_answer",
					severity: SEVERITY.needs_answer,
					title: "an agent is waiting for your answer",
					detail: c.items[0]?.question ?? "",
					cardFacts: {
						kind: "asked",
						harness: harness ?? null,
						taskTitle: taskId
							? ((await this.deps.tasks.get(taskId))?.title ?? null)
							: null,
					},
					answer:
						options.length > 0
							? { mode: "options", options }
							: { mode: "text" },
					...(taskId ? { taskId } : {}),
					runId: c.runId,
					ts: c.createdAt.getTime(),
				});
				continue;
			}
			items.push({
				id: `clarify:${c.runId}`,
				project,
				kind: "clarify",
				severity: SEVERITY.clarify,
				title:
					unanswered > 0
						? `${unanswered} question${unanswered === 1 ? "" : "s"} blocking planning`
						: "Answers saved; continuation needs retry",
				detail: c.goal ?? c.kind,
				answer: { mode: "text" },
				cardFacts: { kind: "clarify", unanswered },
				...(taskId ? { taskId } : {}),
				runId: c.runId,
				ts: c.createdAt.getTime(),
			});
		}

		// A park below the retry budget is `MergeQueue` retrying on its own
		// (`retryParked`). Only exhausted jobs (same `ESCALATE_AFTER_SWEEPS`
		// threshold as `park()`) belong here.
		const parked = await db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.state, "parked"));
		for (const j of parked) {
			if (heldJobs.has(j.id) || j.parkRetries < ESCALATE_AFTER_SWEEPS) continue;
			items.push({
				id: `merge_parked:${j.id}`,
				project,
				kind: "merge_parked",
				severity: SEVERITY.merge_parked,
				title: `merge parked: ${j.branch}`,
				detail: j.error ?? "conflict needs a human",
				taskId: j.taskId ?? undefined,
				runId: j.runId,
				mergeJobId: j.id,
				onBranch: j.targetBranch,
				cardFacts: {
					kind: "parked",
					after: await this.afterGivingUp(j.taskId, j.runId),
				},
				ts: j.updatedAt.getTime(),
			});
		}

		// And the owner's own pick or approval that has failed to land: told at
		// once, since the lead is refused over it meanwhile
		// (`owner-decision.ts`). A job held on a card, or by another repository,
		// has that note instead.
		const spoken = choices.filter(
			(c) => c.job.state !== "held" && !heldJobs.has(c.job.id),
		);
		for (const choice of spoken) items.push(await this.choiceNote(choice));

		// One note for every trigger left unarmed because its saved arming is not
		// trusted. Arming each takes it off the note; dismissing hides the note.
		const rearm = await this.deps.triggers?.needsRearm?.();
		if (rearm && rearm.ids.length > 0) {
			const ids = rearm.ids.join(", ");
			items.push({
				id: `trigger_disarmed::rearm:${rearm.ids.join(",")}`,
				project,
				kind: "trigger_disarmed",
				severity: SEVERITY.trigger_disarmed,
				title: "triggers need to be armed again",
				detail: `Not armed, because saved arming that cannot be tied to this project is not used: ${ids}. Review each one and arm it again.`,
				ts: rearm.at,
				cardFacts: { kind: "trigger_rearm", ids: rearm.ids },
			});
		}

		// Stays until a human re-arms or disarms the definition.
		for (const d of (await this.deps.triggers?.disarmed()) ?? []) {
			items.push({
				id: `trigger_disarmed:${d.defId}`,
				project,
				kind: "trigger_disarmed",
				severity: SEVERITY.trigger_disarmed,
				title: `trigger disarmed: ${d.defId}`,
				detail: disarmedDetail(d),
				defId: d.defId,
				ts: d.at,
			});
		}

		// Last delivery died, dead-lettered, or failed with no retry configured.
		// Clears when the trigger next succeeds (`arming.clearFailing`).
		for (const f of (await this.deps.triggers?.failing()) ?? []) {
			items.push({
				id: `trigger_failed:${f.defId}`,
				project,
				kind: "trigger_failed",
				severity: f.holdDispatch ? "critical" : SEVERITY.trigger_failed,
				title: `trigger failed: ${f.defId}`,
				detail: f.detail,
				defId: f.defId,
				ts: f.at,
			});
		}

		const activeMerges = (await this.deps.mergeQueue?.activeByTask()) ?? [];
		// A task whose failing choice has its note is not also "ready for your
		// eyes": they have looked, and chosen.
		const activeMergeTasks = new Set([
			...activeMerges.map((r) => r.taskId),
			...spoken.map((c) => c.job.taskId),
		]);
		const attention = (await this.deps.tasks.list()).filter(
			(t) => t.status === "review" || t.status === "blocked",
		);
		for (const t of attention) {
			// Already in the merge queue's hands until it lands or parks.
			if (t.status === "review" && activeMergeTasks.has(t.id)) continue;
			// Blocked on its own run's question: the needs_answer item says so.
			if (t.status === "blocked" && questionTasks.has(t.id)) continue;
			const kind: InboxKind = t.status === "review" ? "review" : "blocked";
			const changed =
				kind === "review"
					? await this.deps.mergeQueue
							?.changedChecksNotice?.(t.id)
							.catch(() => null)
					: null;
			const returned =
				kind === "review"
					? await this.deps.mergeQueue
							?.returnedFromQueue?.(t.id)
							.catch(() => null)
					: null;
			items.push({
				id: `${kind}:${t.id}`,
				project,
				kind,
				severity: SEVERITY[kind],
				title:
					kind === "review"
						? `review ready: ${t.title}`
						: `blocked: ${t.title}`,
				detail: changed ?? t.blockedReason ?? "",
				taskId: t.id,
				...(returned
					? {
							cardFacts: {
								kind: "returned" as const,
								why: returnedSentence(returned),
							},
						}
					: {}),
				ts: t.statusChangedAt.getTime(),
			});
		}

		// Queued/retrying expansion is autonomous; only exhausted drafts are listed.
		const drafts = (await this.deps.tasks.list()).filter(
			(t) => t.status === "draft" && t.draftPhase === "failed",
		);
		for (const t of drafts) {
			items.push({
				id: `draft_failed:${t.id}`,
				project,
				kind: "draft_failed",
				severity: SEVERITY.draft_failed,
				title: `draft expansion needs help: ${t.title}`,
				detail: `${t.draftAttempts} expansion attempts failed. Edit and save the draft to retry.`,
				taskId: t.id,
				ts: t.createdAt.getTime(),
			});
		}

		// Unordered overlaps in declared `owns`. Keyed by the pair so a dismissal
		// sticks to that pair and a new overlap surfaces on its own.
		const allTasks = await this.deps.tasks.list();
		const byId = new Map(allTasks.map((t) => [t.id, t]));
		for (const c of this.deps.tasks.ownershipConflicts()) {
			const a = byId.get(c.a);
			const b = byId.get(c.b);
			const pairs = c.patterns
				.map(([pa, pb]) => `${pa} (${c.a}) and ${pb} (${c.b})`)
				.join(", ");
			items.push({
				id: `ownership_conflict:${c.a}:${c.b}`,
				project,
				kind: "ownership_conflict",
				severity: SEVERITY.ownership_conflict,
				title: `two tasks claim the same files: ${c.a} and ${c.b}`,
				detail:
					`${pairs}. They will run one after the other, in priority ` +
					"order, unless a dependency orders them.",
				taskId: c.a,
				ts: Math.max(a?.updatedAt.getTime() ?? 0, b?.updatedAt.getTime() ?? 0),
			});
		}

		// Follow-ups a run reported, parked in backlog until someone looks.
		const followups = new Map<string, TaskRow[]>();
		for (const t of allTasks) {
			if (
				t.source !== "followup" ||
				t.status !== "backlog" ||
				t.readyMode !== "manual" ||
				!t.discoveredFrom
			) {
				continue;
			}
			const group = followups.get(t.discoveredFrom) ?? [];
			group.push(t);
			followups.set(t.discoveredFrom, group);
		}
		for (const [source, group] of followups) {
			items.push({
				// A dismissal acknowledges only the discoveries present at that time.
				id: `followups:${source}:${group
					.map((t) => t.id)
					.sort()
					.join(",")}`,
				project,
				kind: "followups",
				severity: SEVERITY.followups,
				title: `${group.length} follow-up${group.length === 1 ? "" : "s"} from ${source} to triage`,
				detail: group.map((t) => `${t.id}: ${t.title}`).join("; "),
				cardFacts: { kind: "followups", count: group.length },
				taskId: source,
				ts: Math.max(...group.map((t) => t.createdAt.getTime())),
			});
		}

		// Live runs whose activity needs a person. Keyed by run and activity so
		// a dismissal covers this episode only.
		const waiting = await db
			.select()
			.from(runs)
			.where(
				and(
					inArray(runs.state, ["starting", "running"]),
					inArray(runs.activity, ["awaiting_approval", "stalled"]),
				),
			);
		// A held run is not watched, so what it last did asks nothing now.
		const heldRuns = new Set(
			hostNotes.flatMap((n) =>
				n.what === "remote_run" && n.runId ? [n.runId] : [],
			),
		);
		for (const r of waiting) {
			if (heldRuns.has(r.id)) continue;
			const detail = (r.activityDetail ?? {}) as {
				pendingApprovals?: string[];
				approvalSummary?: string;
				stallCause?: string;
				lastEventAt?: string | null;
			};
			const approval = r.activity === "awaiting_approval";
			const kind: InboxKind = approval ? "approval_pending" : "stalled";
			// The newest pending approval is the one `approvalSummary` describes.
			const requestId = approval ? detail.pendingApprovals?.at(-1) : undefined;
			items.push({
				id: `${kind}:${r.id}`,
				project,
				kind,
				severity: SEVERITY[kind],
				...(approval
					? {
							hostText: {
								title: [r.label],
								...(detail.approvalSummary === undefined ? { detail: [] } : {}),
							},
						}
					: {}),
				title: approval
					? `approval needed: ${r.label}`
					: detail.stallCause === "background"
						? `turn ended on background work: ${r.label}`
						: `run has gone quiet: ${r.label}`,
				detail: approval
					? (detail.approvalSummary ?? "a tool call is waiting for approval")
					: detail.stallCause === "background"
						? "its background jobs die when the session closes; it will be resumed"
						: "no transcript output for a while; the idle watchdog stops it if this goes on",
				...(approval
					? {
							answer: {
								mode: "approve" as const,
								...(requestId ? { requestId } : {}),
							},
							...(requestId ? { requestId } : {}),
						}
					: {}),
				...(approval
					? {}
					: {
							cardFacts: {
								kind: "stalled" as const,
								cause:
									detail.stallCause === "background"
										? ("background" as const)
										: ("quiet" as const),
							},
						}),
				...(r.taskId ? { taskId: r.taskId } : {}),
				runId: r.id,
				ts: detail.lastEventAt
					? Date.parse(detail.lastEventAt) || r.startedAt.getTime()
					: r.startedAt.getTime(),
			});
		}

		// A failed run with a task is already routed by the finalize machine
		// (retry, repair, archive, or a review/blocked item), so listing it too
		// would add stale rows. Failed cleanup is the exception: the task must
		// keep its claim, so its retained writers need a separate visible error.
		const failed = await db
			.select()
			.from(runs)
			.where(inArray(runs.state, ["failed", "finalize_error", "needs_review"]));
		for (const r of failed) {
			if (!r.finishedAt) continue;
			let pendingCleanup = false;
			if (r.state === "finalize_error") {
				const [cleanup] = await db
					.select({ step: runSteps.step })
					.from(runSteps)
					.where(
						and(
							eq(runSteps.runId, r.id),
							eq(runSteps.step, "reap_leftovers"),
							ne(runSteps.status, "done"),
						),
					);
				pendingCleanup = cleanup !== undefined;
			}
			if (r.taskId && !pendingCleanup) continue;
			items.push({
				id: `failed_run:${r.id}`,
				project,
				kind: "failed_run",
				severity:
					r.state === "needs_review" ? "attention" : SEVERITY.failed_run,
				title: pendingCleanup
					? `process cleanup needs attention: ${r.label}`
					: r.state === "needs_review"
						? `import needs approval: ${r.label}`
						: `run failed: ${r.label}`,
				...(r.state === "needs_review" && !pendingCleanup
					? { hostText: { title: [r.label] } }
					: {}),
				detail: r.note ?? r.state,
				cardFacts: {
					kind: "failed_run",
					mode: pendingCleanup
						? "cleanup"
						: r.state === "needs_review"
							? "import"
							: "failed",
				},
				taskId: r.taskId ?? undefined,
				runId: r.id,
				ts: r.finishedAt.getTime(),
			});
		}

		items.push(...(await this.brainItems()));
		// Each is told whether the branch is red, from the same reading.
		items.push(
			...(await this.loginWaitItems()).map((item) => ({
				...item,
				cardFacts: { ...item.cardFacts, red: hold.red !== null } as CardFacts,
			})),
		);
		return items;
	}

	/**
	 * The waits for the Codex login that have gone on past
	 * `LOGIN_WAIT_NOTE_MS`: they have no limit, so each gets a note. All of it
	 * is read from records as they stand, so a note goes when its wait does.
	 */
	private async loginWaitItems(): Promise<Collected[]> {
		const db = this.deps.handle.db;
		const project = this.deps.project;
		const now = this.deps.now?.() ?? Date.now();
		const long = (since: number) => now - since >= LOGIN_WAIT_NOTE_MS;
		const out: Collected[] = [];
		const held = new Set(
			((await this.deps.heldRuns?.()) ?? []).map((run) => run.id),
		);
		for (const [runId, wait] of await reviewWaits(db)) {
			if (!long(wait.since) || held.has(runId)) continue;
			const [run] = await db
				.select({ taskId: runs.taskId })
				.from(runs)
				.where(eq(runs.id, runId));
			const taskId = run?.taskId ?? null;
			const task = taskId
				? await this.deps.tasks.get(taskId).catch(() => null)
				: null;
			out.push({
				id: `login_wait:review:${runId}`,
				project,
				kind: "login_wait",
				severity: SEVERITY.login_wait,
				title: "a review is waiting for the codex login",
				detail: `A finished run's review has waited since ${new Date(wait.since).toISOString()}: ${lastTried(wait.holder)}.`,
				...(taskId ? { taskId } : {}),
				runId,
				cardFacts: {
					kind: "login_wait",
					waiter: "review",
					holder: wait.holder,
					since: wait.since,
					taskTitle: task?.title ?? null,
				},
				ts: wait.since,
			});
		}
		const lead = this.deps.leadLoginWait?.() ?? null;
		if (lead && long(lead.since)) {
			out.push({
				id: "login_wait:lead",
				project,
				kind: "login_wait",
				severity: SEVERITY.login_wait,
				title: "the lead is waiting for the codex login",
				detail: `The lead has had a turn to take since ${new Date(lead.since).toISOString()}: ${lastTried(lead.holder)}.`,
				cardFacts: {
					kind: "login_wait",
					waiter: "lead",
					holder: lead.holder,
					since: lead.since,
					taskTitle: null,
				},
				ts: lead.since,
			});
		}
		// What mfw ended is the owner's to see for a day, wherever it was ended.
		const ended = (this.deps.codexKills?.() ?? []).filter(
			(k) => now - Date.parse(k.last) < ENDED_NOTE_MS,
		);
		const [newest] = ended;
		if (newest) {
			const report = codexKillReport(newest);
			const at = Date.parse(newest.last);
			out.push({
				id: `login_wait:ended:${newest.at}`,
				project,
				kind: "login_wait",
				severity: SEVERITY.login_wait,
				title: "mfw ended what still had the codex login",
				detail: `${report}${ended.length > 1 ? `; ${ended.length} times in the last day` : ""}.`,
				cardFacts: {
					kind: "login_ended",
					report,
					one: newest.pids.length === 1,
					survived: newest.survived.length > 0,
					times: ended.length,
					at,
				},
				ts: at,
			});
		}
		const damaged = this.deps.codexRecordProblem?.() ?? null;
		if (damaged) {
			out.push({
				id: "login_wait:record",
				project,
				kind: "login_wait",
				// At once: nothing but the owner ends this.
				severity: "critical",
				title: BLOCKED_LOGIN_TITLE[damaged.why],
				detail: `${damaged.says}. Fix: ${damaged.fix}.`,
				cardFacts: {
					kind: "login_record",
					cause: damaged.why,
					since: damaged.since,
					fix: damaged.fix,
				},
				ts: damaged.since,
			});
		}
		const stuck = this.deps.codexStuck?.() ?? null;
		if (stuck) {
			out.push({
				id: "login_wait:stuck",
				project,
				kind: "login_wait",
				// Nothing but the owner ends these.
				severity: "critical",
				title: "a process left behind keeps the codex login",
				detail: `Processes ${stuck.pids.join(", ")}, left over from ${stuck.from}, still have the Codex login. ${stuck.fix}.`,
				cardFacts: { kind: "login_stuck", ...stuck },
				ts: stuck.since,
			});
		}
		return out;
	}

	/** Where giving a parked job up leaves its task: only a task its claim still
	 *  holds is moved. Null: that cannot be read. */
	private async afterStopping(
		taskId: string | null,
		runId: string,
	): Promise<"ready" | "review" | "unmoved" | null> {
		if (!taskId) return "unmoved";
		const task = await Promise.resolve()
			.then(() => this.deps.tasks.approvalTask(taskId))
			.catch(() => null);
		if (!task) return null;
		const [run] = await this.deps.handle.db
			.select({ id: runs.id, groupId: runs.groupId })
			.from(runs)
			.where(eq(runs.id, runId));
		const held = !!run && task.claimedByGroupId === groupIdOf(run);
		const status = held ? claimGivenBackAs(task.status, false) : task.status;
		return status === "ready" || status === "review" ? status : "unmoved";
	}

	/** The one note of the owner's failing pick or approval
	 *  (`failing-choice.ts`), saying what its job does now. */
	private async choiceNote({
		decision,
		job,
		failure,
	}: FailingChoice): Promise<Collected> {
		const parked = job.state === "parked";
		const wait = await this.choiceWait(job);
		// A parked job's own row says why. Back in the queue it says nothing of
		// the try that failed: the record of that try does.
		const refusal = !parked && failure ? refusalOf(failure) : null;
		const why = parked ? job.error : refusal ? failure?.said : failure?.why;
		return {
			id: `merge_parked:${job.id}`,
			project: this.deps.project,
			kind: "merge_parked",
			// In its turn or being tried, with nothing refused: nothing says it
			// waits for the owner.
			severity: !refusal && UNDER_WAY.has(wait.at) ? "info" : "attention",
			title: `merge ${parked ? "parked" : "waiting"}: ${job.branch}`,
			detail: why ?? "",
			taskId: job.taskId ?? undefined,
			runId: job.runId,
			mergeJobId: job.id,
			onBranch: job.targetBranch,
			cardFacts: {
				kind: "decision_parked",
				decision: decision.kind,
				wait,
				...(refusal ? { refusal } : {}),
				after: await this.afterGivingUp(job.taskId, job.runId),
			},
			ts: job.updatedAt.getTime(),
		};
	}

	/** What a failing choice's job does now. Why a queued one is not running
	 *  is the queue's own answer, never worked out here. */
	private async choiceWait({
		state,
		runId,
	}: FailingChoice["job"]): Promise<ChoiceWait> {
		if (
			state === "parked" ||
			state === "merging" ||
			state === "rebasing" ||
			state === "reverifying"
		)
			return { at: state };
		const stops = await this.deps.mergeQueue?.notRunning?.(runId);
		return stops && stops.at !== "elsewhere" ? stops : { at: "line" };
	}

	/** The owner's standing decision on the run a merge card holds, for the card
	 *  to say what a "no" does to it. */
	private async choiceOn(
		args: Record<string, unknown>,
	): Promise<{ choice?: "pick" | "approval" }> {
		const { taskId, runId } = args;
		if (typeof taskId !== "string") return {};
		const decision = await ownerDecision(this.deps.handle.db, taskId);
		return decision && decision.runId === runId && !decision.ended
			? { choice: decision.kind }
			: {};
	}

	/** What giving a parked job up leaves behind, for its note to say. */
	private async afterGivingUp(taskId: string | null, runId: string) {
		return {
			task: await this.afterStopping(taskId, runId),
			lead: this.deps.leadRoute?.() ?? true,
		};
	}

	/**
	 * What the brain needs from a person: an open circuit, and its
	 * `notify_human` calls (not `fyi`: those live in the audit trail). A
	 * `proposed` notice counts too: in shadow mode nothing else would deliver
	 * it, and the owner must see what the brain asked for.
	 */
	private async brainItems(): Promise<Collected[]> {
		const db = this.deps.handle.db;
		const project = this.deps.project;
		const out: Collected[] = [];
		const [failed] = await db
			.select()
			.from(brainSessions)
			.where(eq(brainSessions.status, "failed"));
		if (failed) {
			const [lastTurn] = await db
				.select()
				.from(brainTurns)
				.where(eq(brainTurns.sessionId, failed.id))
				.orderBy(desc(brainTurns.seq))
				.limit(1);
			const waiting = Object.keys(await readAwaiting(this.deps.handle)).length;
			// Whether work lands is said from what the queue admits by, or not at all.
			const now = await this.deps.mergeQueue
				?.landingNow?.()
				.catch(() => undefined);
			const lands = now && worksLand(now);
			out.push({
				id: `brain_stuck:${failed.id}`,
				project,
				kind: "brain_stuck",
				severity: SEVERITY.brain_stuck,
				title: "the project brain is stuck",
				detail: `${failed.consecutiveFailures} failed turns in a row${
					lastTurn?.error ? `: ${said(lastTurn.error)}` : ""
				}. Try again from the lead's note on the desk. ${waiting} task${waiting === 1 ? "" : "s"} wait${waiting === 1 ? "s" : ""} on it (awaiting_brain)${lands ? "; verified work keeps merging" : ""}.`,
				cardFacts: {
					kind: "lead_stuck",
					failures: failed.consecutiveFailures,
					waiting,
					error: lastTurn?.error ?? null,
					now,
				},
				ts: (lastTurn?.endedAt ?? failed.createdAt).getTime(),
			});
		}
		const breaker = await readActBreaker(this.deps.handle, Date.now());
		if (breaker.open) {
			out.push({
				id: `brain_breaker:${breaker.trippedAt ?? 0}`,
				project,
				kind: "brain_breaker",
				severity: SEVERITY.brain_breaker,
				title: "the brain's actions are paused",
				detail: `${breaker.detail ?? "the act breaker is open"}. It can still read; running work continues.`,
				cardFacts: { kind: "lead_paused", reason: breaker.detail ?? null },
				fix:
					typeof breaker.until === "number"
						? `Reset it here, or it closes by itself at ${new Date(breaker.until).toISOString()}.`
						: "It tripped twice within a day, so only you can reset it.",
				ts: breaker.trippedAt ?? 0,
			});
		}
		const [dependencyRow] = await db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, DEPENDENCY_CHANGES_KEY));
		const dependencyChanges = readDependencyChanges(dependencyRow?.value);
		const dependencySince = Date.now() - BRAIN_NOTICE_DAYS * 86_400_000;
		for (const c of dependencyChanges) {
			if (c.at < dependencySince) continue;
			out.push({
				id: `dependency_change:${c.sha}`,
				project,
				kind: "dependency_change",
				severity: SEVERITY.dependency_change,
				title: `dependencies changed: ${c.branch}`,
				hostText: {
					title: [c.branch],
					detail: [c.target, c.paths.join(", ")],
				},
				detail: `Merged into ${c.target} (commit ${c.sha.slice(0, 12)}) without asking, because no install script or command changed: ${c.paths.join(", ")}.`,
				...(c.taskId ? { taskId: c.taskId } : {}),
				runId: c.runId,
				onBranch: c.target,
				ts: c.at,
			});
		}
		const held = await db
			.select()
			.from(brainActions)
			.where(eq(brainActions.status, "held"));
		for (const h of held) {
			const card = describeHeld(h);
			const call: HeldCall =
				h.tool === HOST_MERGE_TOOL
					? {
							flavour: "host_merge",
							args: h.args,
							...(await this.choiceOn(h.args)),
						}
					: h.tool === ENV_ALLOW_TOOL
						? { flavour: "env_allow", args: h.args }
						: {
								flavour: "tool",
								tool: h.tool,
								args: h.args,
								effects: h.effects,
							};
			out.push({
				id: decisionCardId(h.id),
				project,
				kind: "brain_decision",
				severity: SEVERITY.brain_decision,
				title: card.title,
				detail: card.detail,
				answer: { mode: "approve", requestId: h.id },
				requestId: h.id,
				cardFacts: { kind: "held", call },
				...(card.taskId ? { taskId: card.taskId } : {}),
				ts: h.createdAt.getTime(),
			});
		}
		const since = new Date(Date.now() - BRAIN_NOTICE_DAYS * 86_400_000);
		const notices = await db
			.select()
			.from(brainActions)
			.where(
				and(
					eq(brainActions.tool, "notify_human"),
					gte(brainActions.createdAt, since),
				),
			);
		const noticeArgs = notices.map(
			(n) => n.args as { title?: string; body?: string; blocking?: string[] },
		);
		// One read for all of them; a failed read marks every strong word.
		const noticeEvidence = await loadHostEvidence(
			db,
			noticeArgs.flatMap((a) => [a.title ?? "", a.body ?? ""]),
			noticeArgs.flatMap((a) =>
				a.blocking?.[0] ? [{ kind: "task" as const, id: a.blocking[0] }] : [],
			),
		).catch(() => HostEvidence.empty());
		for (const n of notices) {
			if (n.status === "rejected" || n.status === "failed") continue;
			const args = n.args as {
				kind?: string;
				title?: string;
				body?: string;
				options?: string[];
				blocking?: string[];
			};
			if (args.kind === "fyi") continue;
			const about = args.blocking?.[0]
				? ({ kind: "task", id: args.blocking[0] } as const)
				: null;
			const written = leadMessage(
				{ title: args.title ?? "needs you", body: args.body ?? "" },
				noticeEvidence,
				about,
			);
			out.push({
				id: `brain_notice:${n.id}`,
				project,
				kind: "brain_notice",
				severity: SEVERITY.brain_notice,
				title: `brain: ${introduced(written.title)}`,
				detail: written.body,
				...(args.blocking?.[0] ? { taskId: args.blocking[0] } : {}),
				ts: n.createdAt.getTime(),
			});
		}
		return out;
	}

	/** What holds merges now (`lead/red-hold.ts`), from the host's own records:
	 *  the red row, what the sweep tracks, who carries each of those now, the
	 *  queue's rule for what gets through, and the never-passed checks. */
	private async holdFacts(
		red: RedRow | null,
		redItems: readonly RedItem[],
		unmet: Unmet | null | undefined,
		elsewhere: boolean,
	): Promise<HoldFacts> {
		const fresh = unmet?.entries.filter((e) => e.project) ?? [];
		const newProject =
			fresh.length > 0 ? namedChecks(fresh.map((e) => e.check)) : null;
		if (!red) return { red: null, newProject, elsewhere };
		const selfRepair = this.deps.selfRepairMainRed?.() === true;
		const through = recovery(
			red,
			selfRepair,
			this.deps.integrationBranch ?? null,
		);
		const otherBranch =
			red.branch !== undefined &&
			this.deps.integrationBranch !== undefined &&
			red.branch !== this.deps.integrationBranch;
		return {
			elsewhere,
			red: {
				escalated: red.escalated === true,
				selfRepair,
				otherBranch,
				admits: through === null ? null : "run" in through ? "run" : "task",
				checks: [
					namedChecks(redItems.flatMap((i) => (i.check ? [i.check] : []))),
					...redItems.flatMap((i) =>
						i.earlier ? [sanitizeData(i.earlier.detail, 200)] : [],
					),
				]
					.filter(Boolean)
					.join("\n"),
			},
			newProject,
		};
	}

	/**
	 * What the red branch's note quotes beside its sentences, and how loudly it
	 * asks: `info` only while the queue lets a repair through, nothing else
	 * holds it, and the task it was traced to is queued or running.
	 */
	private async mainRedInfo(
		causeTaskId: string | undefined,
		hold: HoldFacts,
	): Promise<{ detail: string; severity: InboxSeverity }> {
		const detail = causeTaskId
			? `broken by ${causeTaskId}`
			: "not traced to one task";
		if (
			!causeTaskId ||
			!hold.red?.admits ||
			hold.red.otherBranch ||
			hold.elsewhere ||
			hold.newProject !== null
		)
			return { detail, severity: "critical" };
		const status = (await this.deps.tasks.get(causeTaskId))?.status;
		return {
			detail,
			severity:
				status === "in_progress" || status === "ready" ? "info" : "critical",
		};
	}
}

/** Checks named beside a note's sentences, one line each: data. */
const namedChecks = (checks: readonly Check[]): string =>
	checkLines({ plan: planOf(checks), prefix: null })
		.map((l) => sanitizeData(revealHidden(l.value), 200))
		.join("\n");

/**
 * Why a trigger switched itself off. mfw's own words, but the note is guarded
 * whole (it carries who armed it and what was found), so these words say what
 * happened without a word the claim guard marks.
 */
export function disarmedDetail(d: {
	reason: string;
	armedBy?: string;
	found?: string;
}): string {
	const found = d.found ?? "unknown";
	switch (d.reason) {
		case "hash-drift":
			return `its definition changed after ${d.armedBy} armed it; it will not fire until it is armed again`;
		case "exec-pin-drift":
			return `a file it executes has changed since ${d.armedBy} armed it (${found}); nothing was run. Review the change and arm it again`;
		case "re-arm-needed":
			return `a merge or upgrade touched what it executes (${found}); it will not fire until it is reviewed and armed again`;
		case "pin-covers-less":
			return `${d.armedBy} armed it before mfw followed links as its command does, so what was pinned covers less than the command runs (${found}); it will not fire until it is reviewed and armed again`;
		default:
			return `disarmed automatically (${d.reason})`;
	}
}

/**
 * A decision card's text. It shows the exact arguments, because they are what
 * will run, and labels the rationale as the brain's words: it may repeat
 * untrusted text.
 */
export function describeHeld(row: {
	tool: string;
	args: Record<string, unknown>;
	effects: Record<string, unknown> | null;
}): { title: string; detail: string; taskId?: string } {
	if (row.tool === HOST_MERGE_TOOL) return describeHostMerge(row.args);
	if (row.tool === ENV_ALLOW_TOOL) return describeEnvCard(row.args);
	const {
		rationale,
		alternatives: _a,
		confidence: _c,
		key: _k,
		...call
	} = row.args;
	const rights = row.effects?.rights as
		| { actionClass?: string; cause?: string }
		| undefined;
	const what = (rights?.actionClass ?? "reserved").replace(/_/g, " ");
	const why =
		rights?.cause === "taint"
			? "The brain read untrusted text (agent output, CI, repo or web) in this session, so it may have been steered."
			: "This class of action is reserved for you.";
	const publishes =
		rights?.actionClass === "host_executed_merge"
			? " A yes also lets this merge be pushed if push after merge is on."
			: "";
	const json = JSON.stringify(call);
	const args = cap(sanitizeLabel(json), 1200);
	const taskId =
		typeof call.taskId === "string"
			? call.taskId
			: typeof call.id === "string"
				? call.id
				: undefined;
	return {
		title: `decide: ${row.tool} (${what})`,
		// The call and the reason are the lead's own words, so they follow its line.
		detail: `${why}${publishes} ${introduced(`Would run: ${args}`)}${
			typeof rationale === "string" && rationale
				? ` The brain's stated reason (unverified): ${said(cap(rationale, 400), "lead")}`
				: ""
		}`,
		...(taskId ? { taskId } : {}),
	};
}

/** The card for a merge the queue stopped: what lands, and what approving does. */
function describeHostMerge(args: Record<string, unknown>): {
	title: string;
	detail: string;
	taskId?: string;
} {
	const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
	const count =
		typeof args.pathCount === "number" ? args.pathCount : paths.length;
	const more = count > paths.length ? ` and ${count - paths.length} more` : "";
	const commit = String(args.commit ?? "").slice(0, 12);
	const named = Array.isArray(args.unfollowed)
		? args.unfollowed.map((p) => quoted(String(p))).join(", ")
		: "";
	const unnamed =
		typeof args.unfollowedCount === "number" && Array.isArray(args.unfollowed)
			? args.unfollowedCount - args.unfollowed.length
			: 0;
	const unfollowed = unnamed > 0 ? `${named} and ${unnamed} more` : named;
	const several =
		unnamed > 0 ||
		(Array.isArray(args.unfollowed) && args.unfollowed.length > 1);
	return {
		title: `your call: merge of host-executed files: ${String(args.branch)}`,
		detail:
			`Merging into ${String(args.target)} (commit ${commit}) changes files this machine later runs or loads: ${paths.join(", ")}${more}. ` +
			(unfollowed
				? `Every file it changes is listed, because mfw cannot tell what ${unfollowed} ${several ? "lead" : "leads"} to (${UNFOLLOWED_LINKS.why}). ${UNFOLLOWED_LINKS.wayOut} `
				: "") +
			(args.tooManyLinks === true
				? `Every file it changes is listed, because the tree has ${TOO_MANY_LINKS.has}. ${TOO_MANY_LINKS.wayOut} `
				: "") +
			`Nothing has landed. A yes lands exactly this content${
				args.pushes === true ? " and pushes it to the remote" : ""
			}; if it changes, you are asked again. Declining hands the task back.`,
		...(typeof args.taskId === "string" ? { taskId: args.taskId } : {}),
	};
}

/**
 * One table decides the class of every kind at its ordinary severity. A
 * `critical` item is always `act` (mfw is stuck), whatever its kind. The
 * `Record` makes a new `InboxKind` a compile error until it is classified.
 */
export const ATTENTION_BY_KIND: Record<InboxKind, AttentionClass> = {
	main_red: "act",
	merge_parked: "act",
	clarify: "act",
	review: "act",
	blocked: "act",
	trigger_disarmed: "act",
	host_grant: "act",
	trigger_failed: "act",
	push_refused: "act",
	admission: "act",
	draft_failed: "act",
	ownership_conflict: "act",
	needs_answer: "act",
	approval_pending: "act",
	stalled: "act",
	budget: "act",
	auth_hold: "act",
	brain_stuck: "act",
	brain_notice: "act",
	brain_decision: "act",
	brain_breaker: "act",
	egress_budget: "act",
	project_checks: "act",
	unreadable_card: "act",
	checks_kept: "know",
	// Theirs to decide: archive the task or let it be worked on. The desk draws
	// a note only to read nowhere unless another waits behind the one it shows.
	repair_task_idle: "act",
	new_check_failing: "act",
	default_check: "know",
	// A run failed and was handled; read it, nothing to answer.
	failed_run: "know",
	followups: "know",
	dependency_change: "know",
	// Nothing to answer while it ends by itself.
	login_wait: "know",
	// Still retrying below `ESCALATE_AFTER_SWEEPS`; critical past it.
	sweep_infra: "ambient",
	verify_infra: "ambient",
};

export function attentionOf(
	kind: InboxKind,
	severity: InboxSeverity,
): AttentionClass {
	if (severity === "critical") return "act";
	// An `act` kind at `info` is something mfw handled: informative only.
	if (ATTENTION_BY_KIND[kind] === "act" && severity === "info") return "know";
	return ATTENTION_BY_KIND[kind];
}

/** Merge per-project lists into one cross-project queue with badge counts. */
export function mergeInboxes(lists: InboxItem[][]): {
	items: InboxItem[];
	counts: { total: number; critical: number; attention: number };
} {
	const items = lists.flat();
	items.sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.ts - a.ts);
	// Set-aside notes are listed and counted nowhere.
	const waiting = items.filter(isWaiting);
	return {
		items,
		counts: {
			total: waiting.length,
			critical: waiting.filter((i) => i.severity === "critical").length,
			attention: waiting.filter((i) => i.severity === "attention").length,
		},
	};
}
