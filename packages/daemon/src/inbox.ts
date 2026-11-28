import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { ProjectDbHandle } from "@mfw/db/client";
import {
	brainActions,
	brainSessions,
	brainTurns,
	clarifications,
	engineKv,
	inboxDismissals,
	mergeJobs,
	runSteps,
	runs,
} from "@mfw/db/schema";
import { and, desc, eq, gte, inArray, isNull, like, ne } from "drizzle-orm";
import { readActBreaker } from "./brain-runtime/act-breaker.ts";
import { readAwaiting } from "./brain-runtime/awaiting.ts";
import { decisionCardId } from "./brain-runtime/decision-rights.ts";
import { holdsSomething, type SpendPause } from "./budgets.ts";
import { planOf } from "./checks-baseline.ts";
import { HostEvidence } from "./claims.ts";
import { loadHostEvidence } from "./claims-evidence.ts";
import { TASK_QUESTION_KIND } from "./clarify.ts";
import { describeEnvCard, ENV_ALLOW_TOOL } from "./containment/dev-env-card.ts";
import { EGRESS_BREACH_KEY_PREFIX } from "./egress-ledger.ts";
import { revealHidden } from "./landing-checks.ts";
import {
	type CardFacts,
	DEFERRABLE_KINDS,
	type DecisionCard,
	describeCard,
	type HeldCall,
} from "./lead/cards.ts";
import type { HostTemplate } from "./lead/host-text.ts";
import { isWaiting } from "./lead/note-order.ts";
import { branchPhrase } from "./lead/plain-errors.ts";
import { cap, sanitizeData, sanitizeLabel } from "./lead/quote-data.ts";
import { spendPauseDetail } from "./lead/spend-pause-card.ts";
import { ESCALATE_AFTER_SWEEPS, readUnmet } from "./maintenance.ts";
import {
	DEPENDENCY_CHANGES_KEY,
	HOST_MERGE_TOOL,
	readDependencyChanges,
} from "./merge-gate.ts";
import {
	CHECKS_KEPT_KEY,
	type ProjectChecksView,
	PUSH_REFUSED_KEY,
} from "./merge-queue.ts";
import { introduced, leadMessage, said } from "./outward.ts";
import { checkLines, projectChecksSentence } from "./run-checks.ts";
import type { TaskRow, TaskService } from "./task-service.ts";

/**
 * The operator's attention queue. Derived in one place so the badge,
 * notifications and list agree; lives in the daemon so the API layer has no
 * business logic or direct DB access.
 */

export type InboxKind =
	| "main_red"
	| "clarify"
	| "review"
	| "blocked"
	| "failed_run"
	| "merge_parked"
	| "trigger_disarmed"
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
	 *  task is responsible, and nothing is paused. */
	| "new_check_failing"
	/** The project checks only that something changed: said once, to read. */
	| "default_check"
	/** A task's card is there and cannot be read: it is on no list. */
	| "unreadable_card"
	/** A merge changed dependency files without a card: notify-after, nothing to do. */
	| "dependency_change";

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
	/** The branch a note about landing is about, from the job or the project's settings: data. */
	onBranch?: string;
	/** Set on the fields mfw's own template wrote: only the data in them is guarded. */
	hostText?: HostTemplate;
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
	default_check: "info",
};

/** Only an answer clears this: a dismissal changes nothing about it. */
const UNDISMISSABLE: ReadonlySet<InboxKind> = new Set([
	"brain_breaker",
	"project_checks",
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
			};
			/** Whether this project's `main_red` breaker admits its own cause task. Read live so settings changes show on the next render. */
			selfRepairMainRed?: () => boolean;
			/** Tasks already queued or mid-merge; not re-offered for review. Scan-free like `triggers`. */
			mergeQueue?: {
				activeByTask(): Promise<{ taskId: string }[]>;
				/** The sentence of a review held because its checks changed. */
				changedChecksNotice?(taskId: string): Promise<string | null>;
				/** The project's checks against what the owner accepted. */
				projectChecks?(): Promise<ProjectChecksView>;
			};
			/** Spending pauses that wait for the owner, one item each (`budgets.ts`). */
			budgets?: {
				pausesForInbox(): Promise<SpendPause[]>;
			};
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

	/** Drop dismissals for items that cleared, so a recurrence surfaces again. */
	async prune(): Promise<number> {
		const live = new Set(
			(await this.collect()).flatMap((i) => [i.id, deferKey(i)]),
		);
		const rows = await this.deps.handle.db.select().from(inboxDismissals);
		let pruned = 0;
		for (const row of rows) {
			if (live.has(row.itemId)) continue;
			await this.deps.handle.db
				.delete(inboxDismissals)
				.where(eq(inboxDismissals.itemId, row.itemId));
			pruned++;
		}
		return pruned;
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
		for (const issue of (await this.deps.admission?.issues()) ?? []) {
			items.push({
				id: `admission:${issue.id}`,
				project,
				kind: "admission",
				severity: "attention",
				title: "task admission needs attention",
				detail: issue.holdReason ?? "host admission is unavailable",
				...(issue.fix ? { fix: issue.fix.text } : {}),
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

		const [red] = await db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, "main_red"));
		if (red && (red.value as { red?: boolean }).red) {
			const v = red.value as {
				since?: number;
				causeTaskId?: string;
				escalated?: boolean;
			};
			const main = await this.mainRedInfo(v.causeTaskId, v.escalated === true);
			items.push({
				// Scoped to the cause (see `SessionService.itemId()`) so a stale
				// session for a past cause cannot dismiss the current one.
				id: `main_red:${project}:${v.causeTaskId ?? "unattributed"}`,
				project,
				kind: "main_red",
				severity: main.severity,
				title: `${branchPhrase(this.deps.integrationBranch)} is red${v.escalated ? ": repair has stalled" : ""}`,
				onBranch: this.deps.integrationBranch,
				detail: main.detail,
				taskId: v.causeTaskId,
				cardFacts: { kind: "main_red", escalated: v.escalated === true },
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
				id: `push_refused:${project}`,
				project,
				kind: "push_refused",
				severity: SEVERITY.push_refused,
				title: `push refused: ${v.branch ?? "integration branch"}`,
				detail: v.reason ?? "the push was refused",
				ts: v.at ?? Date.now(),
			});
		}

		const checks = await this.deps.mergeQueue?.projectChecks?.();
		// Unaccepted checks, or merges waiting on the project: one answer covers
		// every task, so it is one note.
		if (checks && (checks.state !== "accepted" || checks.waiting > 0)) {
			items.push({
				id: `project_checks:${project}`,
				project,
				kind: "project_checks",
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
				},
				// Stable while the same checks are saved.
				ts: 0,
			});
		}

		// Said once for the project: its id never changes, so one dismissal stays.
		if (checks?.onlyDefault) {
			items.push({
				id: `default_check:${project}`,
				project,
				kind: "default_check",
				severity: SEVERITY.default_check,
				title: "Only “something changed” is checked",
				detail: "",
				ts: 0,
			});
		}

		// Checks the branch has never passed: one note, whatever their number.
		const unmet = await readUnmet(db);
		if (unmet) {
			items.push({
				id: `new_check_failing:${project}:${createHash("sha256").update(unmet.keys.join("\n")).digest("hex").slice(0, 16)}`,
				project,
				kind: "new_check_failing",
				severity: SEVERITY.new_check_failing,
				title: `a new check does not pass on ${branchPhrase(this.deps.integrationBranch)}`,
				onBranch: this.deps.integrationBranch,
				detail: checkLines({
					plan: planOf(unmet.checks.map((c) => c.check)),
					prefix: null,
				})
					.map((l) => sanitizeData(revealHidden(l.value), 200))
					.join("\n"),
				cardFacts: {
					kind: "new_check_failing",
					fixFiled: unmet.fixTaskId !== undefined,
				},
				ts: unmet.since,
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
				id: `unreadable_card:${project}:${card.id}`,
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
				id: `sweep_infra:${project}`,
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
				id: `verify_infra:${project}`,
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
			if (j.parkRetries < ESCALATE_AFTER_SWEEPS) continue;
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
				ts: j.updatedAt.getTime(),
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
		const activeMergeTasks = new Set(activeMerges.map((r) => r.taskId));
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
		for (const r of waiting) {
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
		return items;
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
			out.push({
				id: `brain_stuck:${failed.id}`,
				project,
				kind: "brain_stuck",
				severity: SEVERITY.brain_stuck,
				title: "the project brain is stuck",
				detail: `${failed.consecutiveFailures} failed turns in a row${
					lastTurn?.error ? `: ${said(lastTurn.error)}` : ""
				}. Retry it from the brain inspector. ${waiting} task${waiting === 1 ? "" : "s"} wait${waiting === 1 ? "s" : ""} on it (awaiting_brain); verified work keeps merging.`,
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
					? { flavour: "host_merge", args: h.args }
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

	/**
	 * Says whether a human is needed or mfw is already repairing. `escalated`
	 * outranks everything: the cause survived several sweeps, so claiming
	 * self-repair would be false. Severity follows the same branches as the
	 * text: `critical` when nothing is happening on its own, `info` while a
	 * cause task is running or queued.
	 */
	private async mainRedInfo(
		causeTaskId: string | undefined,
		escalated: boolean,
	): Promise<{ detail: string; severity: InboxSeverity }> {
		if (!causeTaskId) {
			return {
				detail: "merges are paused until the sweep passes",
				severity: "critical",
			};
		}
		if (escalated) {
			return {
				detail: `merges are paused; ${causeTaskId} has not cleared after repeated attempts; needs a human`,
				severity: "critical",
			};
		}
		if (!this.deps.selfRepairMainRed?.()) {
			return {
				detail: `merges are paused; broken by ${causeTaskId}`,
				severity: "critical",
			};
		}
		const cause = await this.deps.tasks.get(causeTaskId);
		switch (cause?.status) {
			case "in_progress":
				return {
					detail: `merges are paused; mfw is repairing itself (${causeTaskId} is running)`,
					severity: "info",
				};
			case "blocked":
				return {
					detail: `self-repair failed; broken by ${causeTaskId}; needs a human`,
					severity: "critical",
				};
			case "ready":
				return {
					detail: `merges are paused; mfw has queued its own repair (${causeTaskId})`,
					severity: "info",
				};
			default:
				return {
					detail: `merges are paused; broken by ${causeTaskId}`,
					severity: "critical",
				};
		}
	}
}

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
	return {
		title: `your call: merge of host-executed files: ${String(args.branch)}`,
		detail:
			`Merging into ${String(args.target)} (commit ${commit}) changes files this machine later runs or loads: ${paths.join(", ")}${more}. ` +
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
	new_check_failing: "act",
	default_check: "know",
	// A run failed and was handled; read it, nothing to answer.
	failed_run: "know",
	followups: "know",
	dependency_change: "know",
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
