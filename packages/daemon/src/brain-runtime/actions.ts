import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { findCycle } from "@mfw/core/dag";
import {
	findOwnershipConflicts,
	overlappingPatterns,
	validateOwnsPattern,
} from "@mfw/core/ownership";
import type { ProjectDbHandle } from "@mfw/db/client";
import { appendEvent, type EventBus, type StoredEvent } from "@mfw/db/eventlog";
import { ulid } from "@mfw/db/ids";
import {
	type BrainActionStatus,
	brainActions,
	brainSessions,
	brainTurns,
	clarifications,
	type DecisionKind,
	decisions,
	events,
	groupIdOf,
} from "@mfw/db/schema";
import { spendTotals } from "@mfw/db/spend";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { type Actor, requireOwner } from "../auth/actor.ts";
import { checksOf, missing } from "../checks-baseline.ts";
import { acceptedChecks } from "../checks-on-main.ts";
import {
	guardWithRecords,
	latestEventSeq,
	ownerApprovalStamp,
} from "../claims-evidence.ts";
import { ENV_ALLOW_TOOL } from "../containment/dev-env-card.ts";
import { recordHumanAction } from "../human-actions.ts";
import { finishHumanOverride, recordHumanOverride } from "../human-override.ts";
import { type CommandRun, heldRuns, runKey } from "../landing-checks.ts";
import { PLAIN } from "../lead/plain-errors.ts";
import { approvedCommands, rememberCommands } from "../lead-commands.ts";
import { TaskUnmergedError } from "../lifecycle.ts";
import type { Logger } from "../log.ts";
import {
	applyHostMergeDecision,
	HOST_MERGE_TOOL,
	HostMergeGoneError,
	recordHostMergeApproval,
} from "../merge-gate.ts";
import { isCardKind, landsOnYes } from "../owner-authority.ts";
import {
	decisionStands,
	endedByOwner,
	ownerAnswered,
	ownerDecision,
} from "../owner-decision.ts";
import { isIndependent } from "../review-verdict.ts";
import type { GroupRunSpec } from "../run-engine.ts";
import {
	CLAIM_HOLDING_RUN_STATES,
	type RunRegistry,
	type RunRow,
} from "../run-registry.ts";
import type { TaskService, TaskWithRefs } from "../task-service.ts";
import { orderBatch } from "../tasks/batch.ts";
import {
	TaskResourceRequirementSchema,
	VerificationPlanSchema,
} from "../tasks/types.ts";
import { orUnreadable } from "../unreadable-card.ts";
import {
	ActBreaker,
	type ActBreakerConfig,
	type ActBreakerState,
} from "./act-breaker.ts";
import {
	NewTask,
	type NewTaskSpec,
	OwnsList,
	Priority,
	Size,
} from "./board-effects.ts";
import {
	classifyAction,
	DEFAULT_RIGHTS,
	decide,
	decisionCardId,
	type RightsDecision,
	type RightsFacts,
	type RightsTable,
	unknownCommands,
	verificationCommands,
} from "./decision-rights.ts";
import type { BrainActionExecutor, TaskHold } from "./executor.ts";
import { knownNonOwnerTask, sessionProvenance } from "./provenance.ts";
import type { BrainReadService, BrainWorld } from "./reads.ts";
import {
	markRefusal,
	replaceRefusal,
	resolveUpdate,
	withoutStoredMarks,
} from "./shortened.ts";

/**
 * The action service behind the brain's act tools (design §2.3 to §2.5).
 *
 * Every call is validated by the invariant checks below (`check()` runs the
 * same code without recording), recorded as one `brain_actions` row plus one
 * `decisions` row, and then executed by `BrainActionExecutor`: the row is the
 * outbox, written with its pre-minted ids before any effect. A rejection is
 * information: it carries a `fix` the model can act on.
 *
 * Spawns return `accepted` with their run ids; the scheduler launches them
 * under admission. The other tools are applied before the call returns.
 * `set_plan` and `note` are the brain's own memory and apply inline.
 *
 * The validators read the board, the registry and the claim state; they write
 * nothing. The only writes in this file are the audit rows.
 */

export const ACT_TOOLS = [
	"create_tasks",
	"update_task",
	"reparent",
	"split_task",
	"merge_tasks",
	"set_status",
	"answer_question",
	"spawn",
	"spawn_attempts",
	"select_winner",
	"request_review",
	"steer",
	"stop",
	"pause",
	"resume",
	"notify_human",
	"set_budget",
	"set_plan",
	"note",
	"sleep",
] as const;
export type ActTool = (typeof ACT_TOOLS)[number];

/** Tools whose arguments become a card's own words: none may carry a clip mark. */
const WRITES_CARDS: ReadonlySet<string> = new Set([
	"create_tasks",
	"update_task",
	"split_task",
	"merge_tasks",
	"set_status",
]);

/** An edit of a stored list: entries added, and entries removed or replaced by 0-based index. */
const listEdit = <T extends z.ZodType>(item: T) =>
	z
		.object({
			add: z.array(item).min(1).max(50).optional(),
			remove: z
				.array(z.number().int().nonnegative())
				.min(1)
				.max(100)
				.optional(),
			replace: z
				.array(
					z.object({ index: z.number().int().nonnegative(), item }).strict(),
				)
				.min(1)
				.max(50)
				.optional(),
		})
		.strict();
const AcceptanceItem = z.record(z.string(), z.unknown());

/** Tools whose effect is the brain's own memory: applied inline, no executor. */
const APPLIED_INLINE: ReadonlySet<string> = new Set(["set_plan", "note"]);
/** Tools that carry no `rationale` requirement: their text is the rationale. */
const NO_RATIONALE: ReadonlySet<string> = new Set(["set_plan", "note"]);

export interface ActionCaps {
	/** Act calls per turn. */
	actionsPerTurn: number;
	spawnsPerTurn: number;
	tasksPerTurn: number;
	/** Live runs per task. */
	liveRunsPerTask: number;
	attemptsPerGroup: number;
	/**
	 * The loop guard (I10): this many consecutive failed attempt groups on one
	 * task refuse further spawns on it until the brain escalates or archives.
	 */
	consecutiveFailedGroups: number;
	/** Task runs per task over its lifetime before escalation (I9). */
	runsPerTask: number;
	fyiPerDay: number;
	/** The same action rejected this many times in a turn ends the turn. */
	rejectionsToEndTurn: number;
}
export const DEFAULT_ACTION_CAPS: ActionCaps = {
	actionsPerTurn: 40,
	spawnsPerTurn: 8,
	tasksPerTurn: 20,
	liveRunsPerTask: 4,
	attemptsPerGroup: 3,
	consecutiveFailedGroups: 4,
	runsPerTask: 12,
	fyiPerDay: 5,
	rejectionsToEndTurn: 3,
};

export interface Rejection {
	code: string;
	message: string;
	fix?: { kind: "setting" | "command" | "ui"; text: string };
}

export interface ActResult {
	actionId: string;
	status: BrainActionStatus;
	result?: Record<string, unknown>;
	rejection?: Rejection;
	decisionId: number | null;
	/** The same call (same idempotency key) had already been made in this turn. */
	duplicate?: boolean;
	/** The loop guard tripped: the model should end its turn. */
	endTurn?: boolean;
}

export class BrainActionError extends Error {
	constructor(
		readonly code: "no_live_turn" | "unknown_tool" | "unknown_action",
		message: string,
	) {
		super(message);
		this.name = "BrainActionError";
	}
}

/**
 * An answer on a decision card the host cannot take, said plainly. `invalid`
 * is a card that cannot be approved as shown (a bad commit id), `missing` a
 * card or job that is gone, `stale` one that moved on since it was shown. The
 * API turns these into 400, 404 and 409; the message has no id and no code.
 */
export class HeldCardError extends Error {
	constructor(
		readonly code: "invalid" | "missing" | "stale",
		message: string,
	) {
		super(message);
		this.name = "HeldCardError";
	}
}

export interface BrainActionDeps {
	handle: ProjectDbHandle;
	bus: EventBus;
	tasks: TaskService;
	registry: RunRegistry;
	reads: BrainReadService;
	world: BrainWorld;
	executor: BrainActionExecutor;
	log: Logger;
	caps?: Partial<ActionCaps>;
	/** The decision-rights table; the owner's defaults when unset. */
	rights?: RightsTable;
	/** Thresholds of the act breaker; the defaults when unset. */
	breaker?: Partial<ActBreakerConfig>;
	now?: () => number;
}

export interface HeldResolution {
	actionId: string;
	status: BrainActionStatus;
	/** The action had already been resolved: this call changed nothing. */
	alreadyResolved?: boolean;
	result?: Record<string, unknown>;
	rejection?: Rejection;
	/** The owner's no cleared the card, but the host could not write it down where it keeps such answers. */
	unrecorded?: true;
}

// ---------------------------------------------------------------------------
// Argument schemas (strict: a typo is a rejection, not a silently ignored key)
// ---------------------------------------------------------------------------

const Memo = {
	rationale: z.string().max(1000).optional(),
	alternatives: z
		.array(z.object({ option: z.string(), why_not: z.string() }))
		.max(10)
		.optional(),
	confidence: z.enum(["low", "medium", "high"]).optional(),
	key: z.string().max(100).optional(),
};
const ARGS: Record<ActTool, z.ZodType<Record<string, unknown>>> = {
	create_tasks: z
		.object({ ...Memo, tasks: z.array(NewTask).min(1).max(20) })
		.strict(),
	update_task: z
		.object({
			...Memo,
			id: z.string().min(1),
			baseRev: z.number().int(),
			override_human_pin: z.boolean().optional(),
			patch: z
				.object({
					title: z.string().min(1).max(200).optional(),
					body: z.string().max(20_000).optional(),
					spec: z.string().max(40_000).optional(),
					depends_on: z.array(z.string()).max(50).optional(),
					owns: OwnsList.optional(),
					verification: z.record(z.string(), z.unknown()).optional(),
					acceptance: z.array(z.record(z.string(), z.unknown())).optional(),
					priority: Priority.optional(),
					size: Size.optional(),
					labels: z.array(z.string()).optional(),
					body_append: z.string().min(1).max(20_000).optional(),
					body_prepend: z.string().min(1).max(20_000).optional(),
					acceptance_edit: listEdit(AcceptanceItem).optional(),
					checks_edit: listEdit(z.record(z.string(), z.unknown())).optional(),
					labels_edit: listEdit(z.string().min(1)).optional(),
					owns_edit: listEdit(z.string().min(1)).optional(),
					depends_on_edit: listEdit(z.string().min(1)).optional(),
					provider: z.string().nullable().optional(),
					model: z.string().nullable().optional(),
				})
				.strict(),
		})
		.strict(),
	reparent: z
		.object({ ...Memo, id: z.string().min(1), parent: z.string().nullable() })
		.strict(),
	split_task: z
		.object({
			...Memo,
			id: z.string().min(1),
			into: z.array(NewTask).min(2).max(20),
			keep_original: z.enum(["archive", "epic"]),
			stop_live: z.boolean().optional(),
		})
		.strict(),
	merge_tasks: z
		.object({
			...Memo,
			ids: z.array(z.string().min(1)).min(2).max(20),
			into: z
				.object({
					title: z.string().min(1).max(200),
					body: z.string().max(20_000).optional(),
					owns: OwnsList.optional(),
					verification: z.record(z.string(), z.unknown()).optional(),
					acceptance: z.array(z.record(z.string(), z.unknown())).optional(),
				})
				.strict(),
		})
		.strict(),
	set_status: z
		.object({
			...Memo,
			id: z.string().min(1),
			to: z.enum(["backlog", "ready", "blocked", "archived", "draft"]),
			reason: z.string().min(1).max(500),
		})
		.strict(),
	answer_question: z
		.object({ ...Memo, runId: z.string().min(1), answer: z.string().min(1) })
		.strict(),
	spawn: z
		.object({
			...Memo,
			taskId: z.string().min(1),
			role: z.enum([
				"implement",
				"attempt",
				"review",
				"verify",
				"spike",
				"research",
				"plan",
				"import",
				"conflict",
			]),
			groupId: z.string().optional(),
			harness: z.string().optional(),
			model: z.string().optional(),
			effort: z.string().optional(),
			target: z.string().optional(),
			workspace: z
				.string()
				.regex(/^(new|continue:.+|fork:.+)$/)
				.default("new"),
			brief: z.string().max(8000).optional(),
			maxUsd: z.number().positive().optional(),
		})
		.strict(),
	spawn_attempts: z
		.object({
			...Memo,
			taskId: z.string().min(1),
			variants: z
				.array(
					z
						.object({
							harness: z.string().optional(),
							model: z.string().optional(),
							effort: z.string().optional(),
							target: z.string().optional(),
							brief: z.string().max(8000).optional(),
						})
						.strict(),
				)
				.min(2)
				.max(8),
			selection: z.enum(["brain", "first_verified"]),
		})
		.strict(),
	select_winner: z
		.object({
			...Memo,
			groupId: z.string().optional(),
			runId: z.string().min(1),
		})
		.strict(),
	request_review: z
		.object({
			...Memo,
			runId: z.string().min(1),
			reviewer: z
				.object({ harness: z.string(), model: z.string() })
				.strict()
				.optional(),
			mode: z.enum(["critic", "agent"]),
		})
		.strict(),
	steer: z
		.object({ ...Memo, runId: z.string().min(1), message: z.string().min(1) })
		.strict(),
	stop: z
		.object({
			...Memo,
			runId: z.string().min(1),
			reason: z.string().min(1),
			keep_workspace: z.boolean().optional(),
		})
		.strict(),
	pause: z
		.object({
			...Memo,
			taskIds: z.array(z.string()).max(100).optional(),
			subtree: z.string().optional(),
		})
		.strict(),
	resume: z
		.object({
			...Memo,
			taskIds: z.array(z.string()).max(100).optional(),
			subtree: z.string().optional(),
		})
		.strict(),
	notify_human: z
		.object({
			...Memo,
			kind: z.enum([
				"credential",
				"product_decision",
				"destructive",
				"outward",
				"brain_stuck",
				"fyi",
			]),
			title: z.string().min(1).max(200),
			body: z.string().max(8000),
			blocking: z.array(z.string()).max(50).optional(),
			options: z.array(z.string()).max(10).optional(),
		})
		.strict(),
	set_budget: z
		.object({
			...Memo,
			budget: z.string().min(1),
			limitUsd: z.number().nonnegative().optional(),
			limitTokens: z.number().int().nonnegative().optional(),
			window: z.string().optional(),
		})
		.strict(),
	set_plan: z
		.object({ ...Memo, markdown: z.string().min(1).max(24_000) })
		.strict(),
	note: z
		.object({
			...Memo,
			taskId: z.string().optional(),
			text: z.string().min(1).max(4000),
		})
		.strict(),
	sleep: z
		.object({
			...Memo,
			wakeAfterMin: z.number().int().min(5).max(1440).optional(),
			wakeOn: z.array(z.string()).max(20).optional(),
		})
		.strict(),
};

const reject = (
	code: string,
	message: string,
	fix?: Rejection["fix"],
): { ok: false; rejection: Rejection } => ({
	ok: false,
	rejection: { code, message, ...(fix ? { fix } : {}) },
});
type Verdict =
	| { ok: true; preview: Record<string, unknown> }
	| { ok: false; rejection: Rejection };
const accept = (preview: Record<string, unknown> = {}): Verdict => ({
	ok: true,
	preview,
});

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];

/** The lead's tools that make a task out of another, or file one under it. */
const MAKES_TASKS: ReadonlySet<ActTool> = new Set([
	"create_tasks",
	"split_task",
	"merge_tasks",
]);

/** The fields of `update_task` that change what a task asks for
 *  (`task-substance.ts`); the others keep an approval. */
const CONTENT_PATCHES = [
	"title",
	"body",
	"body_append",
	"body_prepend",
	"spec",
	"acceptance",
	"acceptance_edit",
	"verification",
	"checks_edit",
] as const;

const SECRET_WORDS =
	/\b(password|passphrase|api[-_ ]?key|secret|token|credential|private key|ssh key)\b/i;

/** Canonical JSON: sorted keys, so the same call hashes the same. */
function canonical(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (v && typeof v === "object") {
		return `{${Object.entries(v as Record<string, unknown>)
			.filter(([, x]) => x !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
			.join(",")}}`;
	}
	return JSON.stringify(v);
}

/** `sha256(turnRunId + tool + canonical_json(args minus rationale))`; an explicit `key` makes a deliberate repeat distinct. */
export function idempotencyKey(
	turnRunId: string,
	tool: string,
	args: Record<string, unknown>,
): string {
	const { rationale: _r, alternatives: _a, confidence: _c, ...rest } = args;
	return createHash("sha256")
		.update(turnRunId + tool + canonical(rest))
		.digest("hex");
}

/** The call without the brain's commentary: what two requests must share to be the same. */
function withoutMemo(args: Record<string, unknown>): Record<string, unknown> {
	const {
		rationale: _r,
		alternatives: _a,
		confidence: _c,
		key: _k,
		...rest
	} = args;
	return rest;
}

/** A held task, with every reason: the owner's is not the lead's to lift. */
function heldRejection(taskId: string, held: readonly TaskHold[]) {
	return reject(
		"task_paused",
		`${taskId} is held (${held.map((h) => `${h.by}: ${h.reason}`).join("; ")})`,
		{
			kind: "ui",
			text: held.some((h) => h.by === "human")
				? "The owner paused it. Only the owner resumes it."
				: "Use resume to lift your own pause first.",
		},
	);
}

function breakerRejection(s: ActBreakerState): Verdict {
	return reject(
		"breaker_open",
		`the act tools are paused for this project: ${s.detail ?? "the breaker is open"}`,
		{
			kind: "ui",
			text:
				typeof s.until === "number"
					? `End your turn. Read tools still work. It closes at ${new Date(s.until).toISOString()} or when the owner resets it.`
					: "End your turn. Read tools still work. Only the owner can reset it.",
		},
	);
}

/**
 * Whether all an `update_task` does to a task's checks is add to them, each
 * addition a command the owner said the lead may use.
 */
function addsOnlyApproved(
	card: TaskWithRefs | undefined,
	tool: ActTool,
	args: Record<string, unknown>,
	approved: ReadonlySet<string>,
): boolean {
	if (tool !== "update_task" || !card || approved.size === 0) return false;
	const resolved = resolveUpdate(
		card,
		(args.patch ?? {}) as Record<string, unknown>,
	);
	const next = resolved.ok ? resolved.edit.verification : undefined;
	if (next === undefined) return false;
	const before = checksOf(card.verification);
	const added = missing(checksOf(next), before);
	return (
		missing(before, checksOf(next)).length === 0 &&
		added.length > 0 &&
		added.every(
			(c) =>
				"run" in c && approved.has(runKey({ run: c.run, exit: c.expect_exit })),
		)
	);
}

/** What the model is told about a held call. */
function heldResult(
	actionId: string,
	rights: RightsDecision,
): Record<string, unknown> {
	return {
		held: true,
		cardId: decisionCardId(actionId),
		actionClass: rights.actionClass,
		cause: rights.cause,
		message:
			rights.cause === "taint"
				? "This session read untrusted text, so the owner decides this action. Nothing ran. Do not retry it; you are woken with the answer."
				: "This action is reserved for the owner. Nothing ran. Do not retry it; you are woken with the answer.",
	};
}

/**
 * Why a call the owner said yes to did not run, for the lead's own note. Where
 * the owner's own decision stopped it, the owner was told in their words
 * (`cardOverYourDecision`) and the lead in the lead's.
 */
function toTheLead(rejection: Rejection | undefined): string {
	if (rejection?.code === "owners_decision")
		return rejection.message === PLAIN.cardMakesTasksOverYou
			? PLAIN.heldForOwner
			: PLAIN.ownersDecision;
	return rejection?.message ?? "it could not run";
}

/** What a call is about, for the loop guard and the audit row. */
function subjectOf(args: Record<string, unknown>): {
	taskId: string | null;
	runId: string | null;
} {
	const s = (k: string) =>
		typeof args[k] === "string" ? (args[k] as string) : null;
	return {
		taskId: s("taskId") ?? s("id"),
		runId: s("runId"),
	};
}

export class BrainActionService {
	private readonly caps: ActionCaps;
	private readonly now: () => number;
	/** Pauses the act tools of this project; the read tools never consult it. */
	readonly breaker: ActBreaker;

	constructor(private readonly deps: BrainActionDeps) {
		this.caps = { ...DEFAULT_ACTION_CAPS, ...deps.caps };
		this.now = deps.now ?? (() => Date.now());
		this.breaker = new ActBreaker(
			{
				handle: deps.handle,
				now: this.now,
				brainSpendUsd: async () =>
					(
						await spendTotals(deps.handle.db, {
							since: new Date(this.now() - 86_400_000),
							kind: "brain",
						})
					).usd,
				onTrip: (s) =>
					deps.log.warn(
						{ cause: s.cause, detail: s.detail },
						"brain act breaker tripped",
					),
			},
			deps.breaker,
		);
	}

	/**
	 * One act-tool call. Validates, records (`brain_actions` + `decisions` +
	 * `brain.action`) in one transaction, and returns the result the model
	 * sees. Idempotent on `(turn, tool, args)`.
	 */
	async act(input: {
		turnRunId: string;
		tool: string;
		args: Record<string, unknown>;
	}): Promise<ActResult> {
		const { turnRunId, tool } = input;
		if (!(ACT_TOOLS as readonly string[]).includes(tool)) {
			throw new BrainActionError("unknown_tool", `unknown act tool '${tool}'`);
		}
		const db = this.deps.handle.db;
		const [turn] = await db
			.select()
			.from(brainTurns)
			.where(eq(brainTurns.runId, turnRunId));
		if (turn?.status !== "running") {
			throw new BrainActionError(
				"no_live_turn",
				`turn ${turnRunId} is not a live brain turn: act tools work only during a wake`,
			);
		}
		const [session] = await db
			.select()
			.from(brainSessions)
			.where(eq(brainSessions.id, turn.sessionId));
		if (!session) {
			throw new BrainActionError("no_live_turn", "the brain session is gone");
		}

		const rawArgs = input.args ?? {};
		const idemKey = idempotencyKey(turnRunId, tool, rawArgs);
		const existing = await this.byIdem(idemKey);
		if (existing) return { ...existing, duplicate: true };

		// 1. shape, rationale, caps, loop guard, then the invariants
		const evaluated = await this.evaluate(tool as ActTool, rawArgs, turnRunId);
		const args = evaluated.args;
		const verdict = evaluated.verdict;
		const rights = evaluated.rights;
		const hold = verdict.ok && rights?.right === "ask_first";
		// The same request from a later turn joins the open card.
		if (hold) {
			const twin = await this.heldTwin(tool, args);
			if (twin) return { ...twin, duplicate: true };
		}

		// 2. record. The effect ids are minted here and written with the row,
		// before anything takes effect (the outbox rule).
		const inline = APPLIED_INLINE.has(tool);
		const status: BrainActionStatus = !verdict.ok
			? "rejected"
			: hold
				? "held"
				: inline
					? "applied"
					: "accepted";
		// A held action mints its ids when the owner approves it. The commands
		// nobody knows are kept with it: the card shows them, and a yes is to them.
		const effects = hold
			? {
					rights,
					commands: evaluated.commands ?? [],
					...(await this.approvedContent(tool, args, rights)),
				}
			: verdict.ok && !inline
				? await this.effectsFor(tool as ActTool, args)
				: null;
		const actionId = ulid();
		const subject = subjectOf(args);
		const kind: DecisionKind =
			tool === "set_plan" ? "plan" : tool === "note" ? "note" : "action";
		const nowMs = this.now();
		const output: Record<string, unknown> = {
			status,
			...(verdict.ok
				? { result: { ...verdict.preview, ...(effects ?? {}) } }
				: { rejection: verdict.rejection }),
			...(rights ? { rights } : {}),
		};
		const alternatives = (args.alternatives ?? null) as
			| { option: string; why_not: string }[]
			| null;
		const confidence = (args.confidence ?? null) as
			| "low"
			| "medium"
			| "high"
			| null;
		const text =
			tool === "set_plan"
				? String(args.markdown ?? "")
				: tool === "note"
					? String(args.text ?? "")
					: String(args.rationale ?? "");
		// `input` keeps the brain's words as written; `reason` is what gets shown.
		const guarded = await guardWithRecords(
			this.deps.handle.db,
			tool === "set_plan" ? text : text.slice(0, 4000),
			{
				author: "brain",
				subject: subject.taskId
					? { kind: "task", id: subject.taskId }
					: subject.runId
						? { kind: "run", id: subject.runId }
						: null,
			},
		);
		if (guarded.changed) {
			output.claimGuard = {
				unbacked: guarded.findings
					.filter((f) => f.outcome === "annotated")
					.map((f) => f.word),
			};
		}

		const events: StoredEvent[] = [];
		let decisionId = 0;
		try {
			await this.deps.handle.withTx(async (tx) => {
				const [d] = await tx
					.insert(decisions)
					.values({
						ts: new Date(nowMs),
						role: "brain",
						taskId: subject.taskId,
						subjectRunId: subject.runId,
						brainRunId: turnRunId,
						model: session.model,
						status: "ok",
						action: tool,
						// A plan is the brain's memory: kept whole.
						reason: guarded.text,
						input: args,
						output,
						durationMs: 0,
						finishedAt: new Date(nowMs),
						brainSessionId: session.id,
						turnRunId,
						kind,
						alternatives,
						confidence,
						contextRefs: this.deps.reads.refsFor(turnRunId),
						harness: session.harness,
					})
					.returning({ id: decisions.id });
				decisionId = d?.id ?? 0;
				await tx.insert(brainActions).values({
					id: actionId,
					idemKey,
					sessionId: session.id,
					turnRunId,
					tool,
					args,
					status,
					rejection: verdict.ok ? null : verdict.rejection,
					effects,
					decisionId,
					createdAt: new Date(nowMs),
					appliedAt: inline && verdict.ok ? new Date(nowMs) : null,
				});
				await tx
					.update(brainTurns)
					.set({ actionsCount: sql`${brainTurns.actionsCount} + 1` })
					.where(eq(brainTurns.runId, turnRunId));
				events.push(
					await appendEvent(
						tx,
						{
							type: "brain.action",
							runId: turnRunId,
							...(subject.taskId ? { taskId: subject.taskId } : {}),
							payload: {
								actionId,
								tool,
								status,
								decisionId,
								sessionId: session.id,
							},
						},
						nowMs,
					),
				);
			});
		} catch (e) {
			// A concurrent identical call won the unique idempotency key.
			const winner = await this.byIdem(idemKey);
			if (winner) return { ...winner, duplicate: true };
			throw e;
		}
		this.deps.bus.publish(events);

		const rejected = !verdict.ok;
		const endTurn =
			rejected &&
			(verdict.rejection.code === "breaker_open" ||
				(await this.rejectionCount(turnRunId, tool, args)) >=
					this.caps.rejectionsToEndTurn);

		// 3. effect. Spawns wait for the scheduler's admission; the rest run now.
		let finalStatus: BrainActionStatus = status;
		let rejection: Rejection | undefined = verdict.ok
			? undefined
			: verdict.rejection;
		let result: Record<string, unknown> | undefined = verdict.ok
			? { ...verdict.preview, ...(effects ?? {}) }
			: undefined;
		if (hold && rights) result = heldResult(actionId, rights);
		if (verdict.ok && status === "accepted") {
			if (tool === "spawn" || tool === "spawn_attempts") {
				this.deps.executor.nudge();
			} else {
				const out = await this.deps.executor.execute(actionId);
				finalStatus = out.status === "applied" ? "applied" : "failed";
				if (out.status === "applied") {
					result = { ...result, ...(out.result ?? {}) };
				} else {
					rejection = out.rejection ?? {
						code: "effect_failed",
						message: out.error ?? "the effect failed",
					};
					result = undefined;
				}
			}
		}
		// After the effect, so a failed effect counts. The next call reads the
		// state itself, so a failed observation cannot let an open breaker pass.
		await this.breaker.observe().catch((e) => {
			this.deps.log.error({ err: e }, "could not update the act breaker");
		});
		return {
			actionId,
			status: finalStatus,
			decisionId,
			...(rejection ? { rejection } : result ? { result } : {}),
			...(endTurn ? { endTurn: true } : {}),
		};
	}

	/**
	 * Would this call be accepted? The same answer `act` records, without
	 * recording it and without the per-turn caps. `act` runs the same
	 * validators, so a check and the live call cannot disagree.
	 */
	async check(
		tool: string,
		args: Record<string, unknown>,
		opts: { turnRunId?: string; owner?: boolean } = {},
	): Promise<
		| {
				ok: true;
				preview: Record<string, unknown>;
				/** What `act` would do with this valid call. */
				rights: RightsDecision;
		  }
		| { ok: false; rejection: Rejection }
	> {
		if (!(ACT_TOOLS as readonly string[]).includes(tool)) {
			throw new BrainActionError("unknown_tool", `unknown act tool '${tool}'`);
		}
		const { verdict, args: parsed } = await this.evaluate(
			tool as ActTool,
			args,
			null,
			opts.owner === true,
		);
		if (!verdict.ok) return verdict;
		return {
			...verdict,
			rights: await this.rightsFor(
				tool as ActTool,
				parsed,
				opts.turnRunId ?? null,
			),
		};
	}

	// -----------------------------------------------------------------------
	// decision rights: what a valid call may do without the owner
	// -----------------------------------------------------------------------

	/** The right for a valid call, from what its session has read. */
	async rightsFor(
		tool: ActTool,
		args: Record<string, unknown>,
		turnRunId: string | null,
	): Promise<RightsDecision> {
		return (await this.judge(tool, args, turnRunId)).rights;
	}

	/** The right for a call, and the commands in it that nobody knows. */
	private async judge(
		tool: ActTool,
		args: Record<string, unknown>,
		turnRunId: string | null,
	): Promise<{ rights: RightsDecision; commands: CommandRun[] }> {
		const sessionId = turnRunId
			? await this.deps.executor.sessionOf(turnRunId)
			: (
					await this.deps.handle.db
						.select({ id: brainSessions.id })
						.from(brainSessions)
						.where(ne(brainSessions.status, "retired"))
				)[0]?.id;
		const provenance = sessionId
			? await sessionProvenance(this.deps.handle, sessionId)
			: [];
		const facts = await this.rightsFacts(tool, args);
		return {
			rights: decide(
				classifyAction(tool, args, facts),
				provenance,
				this.deps.rights ?? DEFAULT_RIGHTS,
			),
			commands: unknownCommands(tool, args, facts),
		};
	}

	private async rightsFacts(
		tool: ActTool,
		args: Record<string, unknown>,
	): Promise<RightsFacts> {
		const all = await this.deps.tasks.list();
		const nonOwner = new Set(all.filter(knownNonOwnerTask).map((t) => t.id));
		const accepted = await acceptedChecks(
			this.deps.handle.db,
			all.map((t) => t.id),
		);
		let changedFiles: string[] | null = [];
		if (tool === "select_winner") {
			const run = await this.deps.registry.get(String(args.runId));
			changedFiles =
				run && this.deps.world.changedFiles
					? await this.deps.world.changedFiles(run).catch(() => null)
					: null;
		}
		const approved = await approvedCommands(this.deps.handle.db);
		const adds = addsOnlyApproved(
			all.find((t) => t.id === args.id),
			tool,
			args,
			approved,
		);
		const toLand =
			typeof args.id === "string" && (await this.hasRunToLand(args.id));
		const archived =
			tool === "set_status" && args.to === "archived" ? String(args.id) : null;
		const drops =
			archived !== null &&
			(await this.deps.tasks.dropsAcceptedChecks(archived));
		return {
			dropsAccepted: (id) => drops && id === archived,
			ownerAuthored: (id) => !nonOwner.has(id),
			hasRunToLand: (id) => toLand && id === args.id,
			approvedCommands: approved,
			addsOnlyApproved: (id) => adds && id === args.id,
			// What the owner accepted, by the host's own record, and what the
			// edited task already runs. A card's `source:` line teaches none.
			knownCommands: new Set([
				...verificationCommands({ checks: accepted }),
				...all
					.filter((t) => t.id === args.id)
					.flatMap((t) => verificationCommands(t.verification)),
			]),
			changedFiles,
		};
	}

	private async hasRunToLand(taskId: string): Promise<boolean> {
		const status = (await this.deps.tasks.get(taskId))?.status;
		if (status === "done" || status === "archived") return false;
		const rows = await this.deps.registry.list({ taskId });
		return rows.some(
			(run) =>
				run.kind === "task" &&
				(CLAIM_HOLDING_RUN_STATES.includes(run.state) ||
					run.verifiedSha !== null),
		);
	}

	/**
	 * What an approved `select_winner` of host-executed files approves: the
	 * content on the card, so the merge queue does not ask a second time and
	 * does not accept anything else. Unreadable content records nothing, and
	 * the queue then raises its own card.
	 */
	private async approvedContent(
		tool: string,
		args: Record<string, unknown>,
		rights: RightsDecision | undefined,
	): Promise<{ approvedContent?: { runId: string; fingerprint: string } }> {
		if (tool !== "select_winner") return {};
		if (!rights?.classes.includes("host_executed_merge")) return {};
		const runId = String(args.runId);
		const run = await this.deps.registry.get(runId);
		if (!run || !this.deps.world.hostExecutedChange) return {};
		const change = await this.deps.world
			.hostExecutedChange(run)
			.catch(() => null);
		return change && !change.unlisted
			? { approvedContent: { runId, fingerprint: change.fingerprint } }
			: {};
	}

	/** An open card for the same tool and arguments, whichever turn raised it. */
	private async heldTwin(
		tool: string,
		args: Record<string, unknown>,
	): Promise<ActResult | null> {
		const want = canonical(withoutMemo(args));
		const rows = await this.deps.handle.db
			.select()
			.from(brainActions)
			.where(and(eq(brainActions.status, "held"), eq(brainActions.tool, tool)));
		const row = rows.find((r) => canonical(withoutMemo(r.args)) === want);
		if (!row) return null;
		const rights = (row.effects as { rights?: RightsDecision } | null)?.rights;
		return {
			actionId: row.id,
			status: "held",
			decisionId: row.decisionId,
			...(rights ? { result: heldResult(row.id, rights) } : {}),
		};
	}

	/** The actions waiting on the owner, oldest first. */
	async heldActions() {
		return this.deps.handle.db
			.select()
			.from(brainActions)
			.where(eq(brainActions.status, "held"))
			.orderBy(asc(brainActions.createdAt), asc(brainActions.id));
	}

	/**
	 * A call held before its commands were kept with it gets them now, by the
	 * rule that holds a call today: its card then shows what the owner's yes is
	 * to, and the yes is remembered like any other. Called at boot.
	 */
	async listHeldCommands(): Promise<void> {
		for (const row of await this.heldActions()) {
			const effects = (row.effects ?? {}) as Record<string, unknown>;
			const kept = effects.commands;
			if (Array.isArray(kept) && heldRuns(effects).length === kept.length)
				continue;
			try {
				const { commands } = await this.judge(
					row.tool as ActTool,
					row.args,
					row.turnRunId,
				);
				await this.deps.handle.withTx((tx) =>
					tx
						.update(brainActions)
						.set({ effects: { ...effects, commands } })
						.where(
							and(eq(brainActions.id, row.id), eq(brainActions.status, "held")),
						),
				);
			} catch (err) {
				// Its card shows no command, and a yes then remembers none.
				this.deps.log.warn(
					{ err, actionId: row.id },
					"could not list what a held call would run",
				);
			}
		}
	}

	/**
	 * The owner's answer on a decision card. Exactly once: the `held` to
	 * `accepted` transition is a compare-and-set, so a double click or a retry
	 * finds the action resolved and starts nothing. An approved action passes
	 * the same validators again, because the board may have moved while it
	 * waited. After the transition the row is an ordinary outbox entry, so a
	 * crash before the effect is replayed by `executor.recover()`.
	 */
	async resolveHeld(input: {
		/** A card is the owner's to answer. */
		by: Actor;
		actionId: string;
		approve: boolean;
		reason?: string;
	}): Promise<HeldResolution> {
		requireOwner(input.by);
		const answered = await this.answerInTurn(input);
		if (input.approve && !answered.alreadyResolved)
			await this.releaseCovered(input.by);
		return answered;
	}

	/**
	 * One yes releases every call that waited for it: each held call whose
	 * unknown commands are all approved now is judged again by the same rule,
	 * and one that no longer needs the owner is answered by that yes. One held
	 * for another reason stays.
	 */
	private async releaseCovered(by: Actor): Promise<void> {
		const approved = await approvedCommands(this.deps.handle.db);
		for (const row of await this.heldActions()) {
			const asked = heldRuns(row.effects);
			if (asked.length === 0 || !asked.every((c) => approved.has(runKey(c))))
				continue;
			try {
				const rights = await this.rightsFor(
					row.tool as ActTool,
					row.args,
					row.turnRunId,
				);
				if (rights.right === "ask_first") continue;
				await this.answerInTurn({
					by,
					actionId: row.id,
					approve: true,
					reason: "you approved the same commands on another card",
				});
			} catch (err) {
				// It stays on its card for the owner to answer.
				this.deps.log.warn({ err, actionId: row.id }, "held call not released");
			}
		}
	}

	private async answerInTurn(input: {
		by: Actor;
		actionId: string;
		approve: boolean;
		reason?: string;
	}): Promise<HeldResolution> {
		// One answer at a time for a card: an approval saves what it approves BEFORE the card moves, so two answers side by side could save one and move the card by the other. The one that waits finds the card answered.
		const before = this.answering.get(input.actionId) ?? Promise.resolve();
		const mine = before
			.catch(() => undefined)
			.then(() => this.answerHeld(input));
		this.answering.set(input.actionId, mine);
		try {
			return await mine;
		} finally {
			if (this.answering.get(input.actionId) === mine)
				this.answering.delete(input.actionId);
		}
	}

	/** The answers in flight, by card. */
	private readonly answering = new Map<string, Promise<unknown>>();

	private async answerHeld(input: {
		by: Actor;
		actionId: string;
		approve: boolean;
		reason?: string;
	}): Promise<HeldResolution> {
		const row = await this.deps.executor.action(input.actionId);
		if (!row) {
			throw new HeldCardError("missing", PLAIN.cardGone);
		}
		const settled = (r: typeof row): HeldResolution => ({
			actionId: r.id,
			status: r.status,
			alreadyResolved: true,
			...(r.rejection ? { rejection: r.rejection as Rejection } : {}),
		});
		if (row.status !== "held") return settled(row);
		const reason =
			input.reason?.trim() ||
			(input.approve ? "approved by the owner" : "declined by the owner");
		const tool = row.tool as ActTool;

		let next: {
			status: BrainActionStatus;
			rejection?: Rejection;
			effects?: Record<string, unknown> | null;
		};
		if (!input.approve) {
			// Declining approves nothing, so it always clears the card; the refusal is written down once the card is claimed.
			next = {
				status: "rejected",
				rejection: { code: "owner_declined", message: reason },
			};
		} else if (row.tool === HOST_MERGE_TOOL) {
			// The queue re-checks the commit itself when it runs the job again.
			next = { status: "applied" };
		} else if (row.tool === ENV_ALLOW_TOOL) {
			// Recorded before the card moves, and only for the exact content shown.
			const done = (await this.envApprovalOrExplain(row.args)) ?? {
				ok: false as const,
				message: "this daemon cannot record a dev environment approval",
			};
			next = done.ok
				? { status: "applied" }
				: {
						status: "failed",
						rejection: { code: "stale_on_approval", message: done.message },
					};
		} else if (!isCardKind(row.tool)) {
			// A kind `owner-authority.ts` does not know cannot be said yes to: what
			// its yes would land is not known.
			throw new HeldCardError("invalid", PLAIN.cardUnknown);
		} else {
			const verdict = await this.validate(tool, row.args);
			next = verdict.ok
				? {
						status: "accepted",
						effects: await this.effectsFor(tool, row.args),
					}
				: {
						status: "failed",
						rejection:
							// The owner's own decision, which the lead's call would have
							// ended: said to them, not in the words meant for the lead.
							verdict.rejection.code === "owners_decision"
								? {
										code: "owners_decision",
										message:
											verdict.rejection.message === PLAIN.heldForOwner
												? PLAIN.cardMakesTasksOverYou
												: PLAIN.cardOverYourDecision,
									}
								: {
										code: "stale_on_approval",
										message: `approved, but no longer valid: ${verdict.rejection.message}`,
										...(verdict.rejection.fix
											? { fix: verdict.rejection.fix }
											: {}),
									},
					};
		}
		// A yes on the merge queue's card approves one run's pinned commit: read
		// before the card moves and the queue runs again.
		const subject = subjectOf(row.args);
		const stamp =
			row.tool === HOST_MERGE_TOOL && input.approve
				? await ownerApprovalStamp(
						requireOwner(input.by),
						this.deps.handle.db,
						subject.runId,
						await latestEventSeq(this.deps.handle.db),
					)
				: {};
		const take = () => this.transitionHeld(row, next, input.approve, reason);
		// A no to the merge queue's card gives up the work it was about.
		const gaveUp =
			row.tool === HOST_MERGE_TOOL && !input.approve ? subject.taskId : null;
		let moved: boolean;
		try {
			moved = await (gaveUp
				? endedByOwner(this.deps.handle, [gaveUp], take, {
						keeps: (decision, won) => !won || decision.runId !== subject.runId,
					})
				: take());
		} catch (error) {
			if (error instanceof HostMergeGoneError)
				throw new HeldCardError("stale", PLAIN.cardStale);
			throw error;
		}
		if (!moved) {
			const cur = await this.deps.executor.action(row.id);
			return settled(cur ?? row);
		}
		// Only the answer that took the card saves a refusal. A crash between the two leaves the environment unapproved, as it was.
		const unrecorded =
			!input.approve &&
			row.tool === ENV_ALLOW_TOOL &&
			!(await this.recordEnvRefusal(row.args));
		await recordHumanAction(
			this.deps,
			{
				by: input.by,
				action: input.approve ? "brain.approve" : "brain.decline",
				taskId: subject.taskId,
				runId: subject.runId,
				reason,
				input: { actionId: row.id, tool: row.tool, ...stamp },
				kind: "override",
				output: { status: next.status },
			},
			this.now,
		);
		if (row.tool === HOST_MERGE_TOOL && !input.approve) {
			// The card has moved: a failure to hand the task back must not answer the owner's "no" with a fault.
			await this.deps.executor.settleDeclinedHostMerge(row.id).catch((err) => {
				this.deps.log.warn({ err }, "declined host merge not settled");
			});
		}
		if (next.status !== "accepted") {
			return {
				actionId: row.id,
				status: next.status,
				...(next.rejection ? { rejection: next.rejection } : {}),
				...(unrecorded ? { unrecorded: true as const } : {}),
			};
		}
		if (tool === "spawn" || tool === "spawn_attempts") {
			this.deps.executor.nudge();
			return {
				actionId: row.id,
				status: "accepted",
				...(next.effects ? { result: next.effects } : {}),
			};
		}
		const out = await this.deps.executor.execute(row.id);
		return out.status === "applied"
			? { actionId: row.id, status: "applied", result: out.result ?? {} }
			: {
					actionId: row.id,
					status: "failed",
					rejection: out.rejection ?? {
						code: "effect_failed",
						message: out.error ?? "the effect failed",
					},
				};
	}

	/**
	 * The owner's yes on an environment card. Whatever recording it throws
	 * (a short commit id, a project folder that is gone, an unsupported setup, a
	 * store that cannot be written) leaves as a typed refusal in the host's own
	 * words: never a plain `Error`, which the API would answer with a 500. The
	 * card stays held, to be declined or set aside.
	 */
	private async envApprovalOrExplain(args: Record<string, unknown>) {
		try {
			return await this.deps.world.envDecision?.(args, true);
		} catch (error) {
			this.deps.log.warn({ err: error }, "environment approval not recorded");
			// By name: the bundled server can hold two copies of a module, and `instanceof` fails across them.
			const e = error as {
				name?: string;
				code?: unknown;
				reason?: unknown;
			} | null;
			// Each cause the source can name gets its own sentence; any other keeps the general one.
			const why = e?.name === "EnvSourceError" ? e.reason : undefined;
			if (why === "short_commit")
				throw new HeldCardError("invalid", PLAIN.cardIncomplete);
			if (why === "no_commit")
				throw new HeldCardError("missing", PLAIN.commitMissing);
			if (why === "no_history")
				throw new HeldCardError("stale", PLAIN.historyUnreadable);
			if (e?.code === "ENOENT")
				throw new HeldCardError("missing", PLAIN.envProjectGone);
			throw new HeldCardError("stale", PLAIN.envNotRecorded);
		}
	}

	/** The owner's no on an environment card, written down if it can be. Whether it was. */
	private async recordEnvRefusal(
		args: Record<string, unknown>,
	): Promise<boolean> {
		try {
			return (await this.deps.world.envDecision?.(args, false))?.ok === true;
		} catch (error) {
			this.deps.log.warn({ err: error }, "environment refusal not recorded");
			return false;
		}
	}

	/** Compare-and-set out of `held`, with the audit and the brain's wake in one transaction. */
	private async transitionHeld(
		row: typeof brainActions.$inferSelect,
		next: {
			status: BrainActionStatus;
			rejection?: Rejection;
			effects?: Record<string, unknown> | null;
		},
		approved: boolean,
		reason: string,
	): Promise<boolean> {
		const nowMs = this.now();
		const published: StoredEvent[] = [];
		const won = await this.deps.handle.withTx(async (tx) => {
			const [cur] = await tx
				.select()
				.from(brainActions)
				.where(eq(brainActions.id, row.id));
			if (cur?.status !== "held") return false;
			if (cur.tool === HOST_MERGE_TOOL) {
				await applyHostMergeDecision(tx, cur, approved, reason);
			}
			const content = (
				cur.effects as {
					approvedContent?: { runId: string; fingerprint: string };
				} | null
			)?.approvedContent;
			if (approved && next.status === "accepted" && content) {
				await recordHostMergeApproval(
					tx,
					content.runId,
					content.fingerprint,
					cur.id,
				);
			}
			// A yes that sends a run to land is the owner's decision on it, in the
			// write that moves the card: whatever the card kind, by the table of
			// `owner-authority.ts`. A kind that lands nothing is not recorded.
			if (
				approved &&
				(next.status === "accepted" || next.status === "applied")
			) {
				const runId = landsOnYes(cur.tool, cur);
				const picked = runId ? await ownerAnswered(tx, runId) : null;
				if (picked) published.push(picked);
			}
			// With the move, so the owner's yes is never taken and then forgotten.
			if (approved)
				await rememberCommands(tx, heldRuns(cur.effects), "card", nowMs);
			const resolution = { by: "owner", approved, reason, at: nowMs };
			const effects = {
				...(cur.effects ?? {}),
				...(next.effects ?? {}),
				resolution,
			};
			await tx
				.update(brainActions)
				.set({
					status: next.status,
					effects,
					...(next.rejection ? { rejection: next.rejection } : {}),
					...(next.status === "accepted" ? {} : { appliedAt: new Date(nowMs) }),
				})
				.where(eq(brainActions.id, row.id));
			if (cur.decisionId) {
				const [d] = await tx
					.select()
					.from(decisions)
					.where(eq(decisions.id, cur.decisionId));
				await tx
					.update(decisions)
					.set({
						output: {
							...((d?.output as Record<string, unknown> | null) ?? {}),
							status: next.status,
							effects,
							...(next.rejection ? { rejection: next.rejection } : {}),
						},
					})
					.where(eq(decisions.id, cur.decisionId));
			}
			const subject = subjectOf(cur.args);
			published.push(
				await appendEvent(
					tx,
					{
						type: "brain.action",
						runId: cur.turnRunId,
						...(subject.taskId ? { taskId: subject.taskId } : {}),
						payload: {
							actionId: cur.id,
							tool: cur.tool,
							status: next.status,
							...(cur.decisionId ? { decisionId: cur.decisionId } : {}),
							sessionId: cur.sessionId,
						},
					},
					nowMs,
				),
				// `brain.action` of a brain turn is hidden from the digest: this
				// is how the brain learns the owner's answer, and it wakes it.
				await appendEvent(
					tx,
					{
						type: "human.brain_message",
						payload: {
							text: `${approved ? "Approved" : "Declined"} your held ${cur.tool} (${cur.id}): ${
								next.status === "failed" ? toTheLead(next.rejection) : reason
							}`,
							about: `action:${cur.id}`,
						},
					},
					nowMs,
				),
			);
			return true;
		});
		this.deps.bus.publish(published);
		return won;
	}

	/**
	 * A person picks the winner of an attempt group: a human override of the
	 * brain. The same validator (`vSelectWinner`, invariants I1/I2) and the same
	 * effect (`applySelectWinner`) as the brain's `select_winner`, so a person
	 * cannot merge what the brain could not. The server is the authority: a
	 * refusal carries its `fix` text. One `role: human` decision records it.
	 */
	async selectWinnerAsHuman(input: {
		by: Actor;
		runId: string;
		/** What the owner was shown: the commit, and the files they were told they could not see. */
		shown: { commit: string; unshown: readonly string[] };
		groupId?: string;
		reason?: string;
	}): Promise<
		| {
				ok: true;
				decisionId: number;
				groupId: string;
				result: Record<string, unknown>;
		  }
		| { ok: false; rejection: Rejection }
	> {
		const owner = requireOwner(input.by);
		const reason = input.reason?.trim() || "winner chosen by a person";
		const args: Record<string, unknown> = {
			runId: input.runId,
			...(input.groupId ? { groupId: input.groupId } : {}),
			rationale: reason,
		};
		const verdict = await this.vSelectWinner(args, true);
		if (!verdict.ok) return { ok: false, rejection: verdict.rejection };
		// A person's pick approves the attempt's content, by the same rule as an
		// approval in review. With nobody to apply that rule, nothing is picked.
		const chosen = await this.deps.registry.get(input.runId);
		const refuse = (message: string) => ({
			ok: false as const,
			rejection: {
				code: "change_unreadable",
				message,
				fix: {
					kind: "ui" as const,
					text: "Open the attempt's diff and choose from what it shows, or pick another attempt.",
				},
			},
		});
		const check = this.deps.world.assertApprovable;
		if (!chosen?.taskId || !check) return refuse(PLAIN.changeUnreadable);
		try {
			await check(
				chosen as RunRow & { taskId: string },
				input.shown.commit,
				input.shown.unshown,
			);
		} catch (e) {
			// Only the review's own sentences are passed on.
			if ((e as { name?: string }).name !== "ChangeNotApprovableError") {
				throw e;
			}
			return refuse((e as Error).message);
		}
		const fx = (await this.effectsFor("select_winner", args)) as {
			groupId: string;
			runId: string;
			losers: string[];
		};
		const run = await this.deps.registry.get(input.runId);
		const decisionId = await recordHumanOverride(this.deps, {
			by: owner,
			action: "select_winner",
			taskId: run?.taskId ?? null,
			subjectRunId: input.runId,
			reason,
			input: { ...args, groupId: fx.groupId },
			accepted: fx,
			now: this.now(),
		});
		let result: Record<string, unknown>;
		try {
			result = await this.deps.executor.applySelectWinner(
				fx,
				"human",
				input.shown.commit,
			);
		} catch (e) {
			await finishHumanOverride(this.deps.handle, decisionId, {
				ok: false,
				error: e instanceof Error ? e.message : String(e),
			});
			throw e;
		}
		await finishHumanOverride(this.deps.handle, decisionId, {
			ok: true,
			result: { ...fx, ...result },
		});
		return { ok: true, decisionId, groupId: fx.groupId, result };
	}

	/**
	 * A person adds one more attempt to an open competing group (`Add
	 * attempt…`). The same `spawn` validator the brain faces (claim, caps,
	 * capacity, paused dispatch) and the same launch path; the pick ranks above
	 * a task pin because a person made it.
	 */
	async addAttemptAsHuman(input: {
		by: Actor;
		groupId: string;
		harness?: string;
		model?: string;
		effort?: string;
		target?: string;
		brief?: string;
		reason?: string;
		/** The owner's "Run anyway" past a spending limit. */
		overBudget?: boolean;
	}): Promise<
		| { ok: true; runId: string; groupId: string; decisionId: number }
		| { ok: false; rejection: Rejection }
	> {
		const owner = requireOwner(input.by);
		const group = await this.deps.registry.getGroup(input.groupId);
		if (!group) {
			return {
				ok: false,
				rejection: {
					code: "group_not_found",
					message: `no attempt group '${input.groupId}'`,
				},
			};
		}
		const reason = input.reason?.trim() || "attempt added by a person";
		const args: Record<string, unknown> = {
			taskId: group.taskId,
			role: "attempt",
			groupId: group.id,
			workspace: "new",
			rationale: reason,
			...(input.harness ? { harness: input.harness } : {}),
			...(input.model ? { model: input.model } : {}),
			...(input.effort ? { effort: input.effort } : {}),
			...(input.target ? { target: input.target } : {}),
			...(input.brief ? { brief: input.brief } : {}),
		};
		const verdict = await this.validate("spawn", args, undefined, true);
		if (!verdict.ok) return { ok: false, rejection: verdict.rejection };
		const runId = ulid();
		const decisionId = await recordHumanOverride(this.deps, {
			by: owner,
			action: "add_attempt",
			taskId: group.taskId,
			subjectRunId: null,
			reason,
			input: args,
			accepted: { runId, groupId: group.id },
			now: this.now(),
		});
		try {
			await this.deps.executor.startHumanRun({
				runId,
				taskId: group.taskId,
				groupId: group.id,
				groupKind: "competing",
				selection: group.selection,
				role: "attempt",
				decisionId,
				originRef: "human:ui",
				who: {
					by: owner,
					...(input.overBudget ? { overBudget: true } : {}),
				},
				...(input.brief ? { brief: input.brief } : {}),
				pick: {
					...(input.harness ? { provider: input.harness } : {}),
					...(input.model ? { model: input.model } : {}),
					...(input.effort
						? {
								effort: input.effort as NonNullable<
									NonNullable<GroupRunSpec["pick"]>["effort"]
								>,
							}
						: {}),
					overrideHumanPin: true,
				},
				...(input.target ? { target: input.target } : {}),
				workspace: { mode: "new" },
			});
		} catch (e) {
			await finishHumanOverride(this.deps.handle, decisionId, {
				ok: false,
				error: e instanceof Error ? e.message : String(e),
			});
			throw e;
		}
		await finishHumanOverride(this.deps.handle, decisionId, {
			ok: true,
			result: { runId, groupId: group.id },
		});
		return { ok: true, runId, groupId: group.id, decisionId };
	}

	/**
	 * A person pauses or resumes tasks: the brain's hold store, so neither the
	 * scheduler nor the brain starts runs for a paused task. One human decision.
	 */
	async holdAsHuman(input: {
		/** The owner's own pause: nobody else places or lifts it. */
		by: Actor;
		taskIds: readonly string[];
		subtree?: string;
		paused: boolean;
		reason?: string;
	}): Promise<{ decisionId: number; taskIds: string[] }> {
		const owner = requireOwner(input.by);
		const reason =
			input.reason?.trim() ||
			(input.paused ? "paused by a person" : "resumed by a person");
		const first = input.taskIds[0] ?? input.subtree ?? null;
		const decisionId = await recordHumanOverride(this.deps, {
			by: owner,
			action: input.paused ? "pause" : "resume",
			taskId: first,
			subjectRunId: null,
			reason,
			input: {
				taskIds: [...input.taskIds],
				...(input.subtree ? { subtree: input.subtree } : {}),
			},
			now: this.now(),
		});
		const taskIds = await this.deps.executor.setHumanHolds({
			taskIds: input.taskIds,
			...(input.subtree ? { subtree: input.subtree } : {}),
			paused: input.paused,
			reason,
			decisionId,
		});
		await finishHumanOverride(this.deps.handle, decisionId, {
			ok: true,
			result: { taskIds },
		});
		return { decisionId, taskIds };
	}

	/** Shape, rationale, (turn caps and loop guard when in a turn), invariants. */
	private async evaluate(
		tool: ActTool,
		rawArgs: Record<string, unknown>,
		turnRunId: string | null,
		/** The question is what a person may do. */
		owner = false,
	): Promise<{
		verdict: Verdict;
		args: Record<string, unknown>;
		/** Set on a valid call of a live turn, with the unknown commands in it. */
		rights?: RightsDecision;
		commands?: CommandRun[];
	}> {
		const breaker = await this.breaker.status();
		if (breaker.open) {
			return { args: rawArgs, verdict: breakerRejection(breaker) };
		}
		// Before the shape: a copied mark is why the value is often too long, and the better thing to say.
		const edited =
			tool === "update_task" && typeof rawArgs.id === "string"
				? await this.task(rawArgs.id)
				: null;
		const marked = WRITES_CARDS.has(tool)
			? markRefusal(edited ? withoutStoredMarks(rawArgs, edited) : rawArgs)
			: null;
		if (marked) {
			return { args: rawArgs, verdict: { ok: false, rejection: marked } };
		}
		const parsed = ARGS[tool].safeParse(rawArgs);
		if (!parsed.success) {
			return {
				args: rawArgs,
				verdict: reject(
					"invalid_args",
					parsed.error.issues
						.map((i) => `${i.path.join(".") || "(args)"}: ${i.message}`)
						.join("; "),
				),
			};
		}
		const args = parsed.data;
		const rationale =
			typeof args.rationale === "string" ? args.rationale.trim() : "";
		if (!NO_RATIONALE.has(tool) && rationale.length === 0) {
			return {
				args,
				verdict: reject(
					"rationale_required",
					`${tool} needs a rationale (at most 1,000 characters): say why this, now`,
				),
			};
		}
		const guarded = turnRunId ? await this.guard(turnRunId, tool, args) : null;
		const verdict =
			guarded ??
			(await this.validate(tool, args, turnRunId ?? undefined, owner));
		return {
			args,
			verdict,
			...(verdict.ok && turnRunId
				? await this.judge(tool, args, turnRunId)
				: {}),
		};
	}

	/**
	 * The ids a tool's effect will use, minted now so they are on the outbox row
	 * before the effect runs: a replay after a crash adopts them instead of
	 * minting again.
	 */
	private async effectsFor(
		tool: ActTool,
		a: Record<string, unknown>,
	): Promise<Record<string, unknown> | null> {
		switch (tool) {
			case "spawn": {
				const role =
					a.role === "attempt"
						? "attempt"
						: a.role === "plan"
							? "plan"
							: a.role === "import"
								? "import"
								: "implement";
				const runId = ulid();
				if (role === "plan" || role === "import") {
					return {
						runIds: [runId],
						groupId: runId,
						groupKind: "single",
						selection: "brain",
						role,
					};
				}
				if (role === "implement") {
					return {
						runIds: [runId],
						groupId: runId,
						groupKind: "single",
						selection: "brain",
						role,
					};
				}
				const joining = typeof a.groupId === "string" ? a.groupId : null;
				const group = joining
					? await this.deps.registry.getGroup(joining)
					: null;
				return {
					runIds: [runId],
					groupId: joining ?? ulid(),
					groupKind: "competing",
					selection: group?.selection ?? "brain",
					role,
				};
			}
			case "spawn_attempts": {
				const n = (a.variants as unknown[]).length;
				return {
					runIds: Array.from({ length: n }, () => ulid()),
					groupId: ulid(),
					groupKind: "competing",
					selection: a.selection,
					role: "attempt",
				};
			}
			case "select_winner": {
				const run = await this.deps.registry.get(String(a.runId));
				const groupId = run ? groupIdOf(run) : String(a.groupId ?? "");
				const members = await this.deps.registry.groupRuns(groupId);
				return {
					groupId,
					runId: String(a.runId),
					losers: members.filter((m) => m.id !== a.runId).map((m) => m.id),
				};
			}
			// What a human override needs to put things back: the state the call
			// is about to replace, read before the effect (a replay after a crash
			// reads the same record, since it lives on the outbox row).
			case "set_status": {
				const t = await this.deps.tasks.get(String(a.id));
				return t ? { previous: { status: t.status } } : null;
			}
			case "reparent": {
				const t = await this.deps.tasks.get(String(a.id));
				return t ? { previous: { parent: t.parentId } } : null;
			}
			case "split_task": {
				const t = await this.deps.tasks.get(String(a.id));
				return t ? { previous: { status: t.status } } : null;
			}
			case "merge_tasks": {
				const statuses: Record<string, string> = {};
				for (const id of a.ids as string[]) {
					const t = await this.deps.tasks.get(id);
					if (t) statuses[id] = t.status;
				}
				return { previous: { statuses } };
			}
			default:
				return null;
		}
	}

	private async byIdem(idemKey: string): Promise<ActResult | null> {
		const [row] = await this.deps.handle.db
			.select()
			.from(brainActions)
			.where(eq(brainActions.idemKey, idemKey));
		if (!row) return null;
		const [d] = row.decisionId
			? await this.deps.handle.db
					.select()
					.from(decisions)
					.where(eq(decisions.id, row.decisionId))
			: [];
		const rights = (row.effects as { rights?: RightsDecision } | null)?.rights;
		const result =
			row.status === "held" && rights
				? heldResult(row.id, rights)
				: (d?.output as { result?: Record<string, unknown> } | undefined)
						?.result;
		return {
			actionId: row.id,
			status: row.status,
			decisionId: row.decisionId,
			...(row.rejection
				? { rejection: row.rejection as Rejection }
				: result
					? { result }
					: {}),
		};
	}

	private async rejectionCount(
		turnRunId: string,
		tool: string,
		args: Record<string, unknown>,
	): Promise<number> {
		const s = subjectOf(args);
		const rows = await this.deps.handle.db
			.select()
			.from(brainActions)
			.where(
				and(
					eq(brainActions.turnRunId, turnRunId),
					eq(brainActions.tool, tool),
					eq(brainActions.status, "rejected"),
				),
			);
		return rows.filter((r) => {
			const o = subjectOf(r.args);
			return o.taskId === s.taskId && o.runId === s.runId;
		}).length;
	}

	/** Caps and the loop guard (I9, I10). Null = pass. */
	private async guard(
		turnRunId: string,
		tool: string,
		args: Record<string, unknown>,
	): Promise<Verdict | null> {
		const rows = await this.deps.handle.db
			.select()
			.from(brainActions)
			.where(eq(brainActions.turnRunId, turnRunId));
		const made = rows.filter((r) => r.status !== "rejected");
		if (rows.length >= this.caps.actionsPerTurn) {
			return reject(
				"turn_cap",
				`${this.caps.actionsPerTurn} act calls this turn is the cap`,
				{ kind: "ui", text: "End your turn; remaining work wakes you again." },
			);
		}
		if (tool === "spawn" || tool === "spawn_attempts") {
			const spawns = made
				.filter((r) => r.tool === "spawn" || r.tool === "spawn_attempts")
				.reduce(
					(n, r) =>
						n +
						(r.tool === "spawn_attempts"
							? ((r.args.variants as unknown[] | undefined)?.length ?? 1)
							: 1),
					0,
				);
			const adding =
				tool === "spawn_attempts"
					? ((args.variants as unknown[] | undefined)?.length ?? 1)
					: 1;
			if (spawns + adding > this.caps.spawnsPerTurn) {
				return reject(
					"spawn_cap",
					`at most ${this.caps.spawnsPerTurn} spawns per turn (${spawns} already made)`,
					{ kind: "ui", text: "Spawn the rest on your next wake." },
				);
			}
		}
		if (tool === "create_tasks" || tool === "split_task") {
			const created = made.reduce(
				(n, r) =>
					n +
					((r.args.tasks as unknown[] | undefined)?.length ??
						(r.args.into as unknown[] | undefined)?.length ??
						0),
				0,
			);
			const adding =
				(args.tasks as unknown[] | undefined)?.length ??
				(args.into as unknown[] | undefined)?.length ??
				0;
			if (created + adding > this.caps.tasksPerTurn) {
				return reject(
					"task_cap",
					`at most ${this.caps.tasksPerTurn} task creations per turn (${created} already made)`,
					{ kind: "ui", text: "Create the rest on your next wake." },
				);
			}
		}
		const rejections = await this.rejectionCount(turnRunId, tool, args);
		if (rejections >= this.caps.rejectionsToEndTurn) {
			return reject(
				"loop_guard",
				`${tool} on the same subject was rejected ${rejections} times this turn`,
				{
					kind: "ui",
					text: "Stop retrying this: pick another approach, or notify_human(kind: brain_stuck) and end your turn.",
				},
			);
		}
		return null;
	}

	// -----------------------------------------------------------------------
	// Validators. Each answers what the live executor would answer.
	// -----------------------------------------------------------------------

	/** Why a lead call is not its to make over a decision of the owner's
	 *  (`owner-decision.ts`); null: it is. */
	private async overOwner(
		tool: ActTool,
		a: Record<string, unknown>,
	): Promise<string | null> {
		const { db } = this.deps.handle;
		// What these make is a task of its own, whose results would not wait.
		const makesTasks = MAKES_TASKS.has(tool);
		for (const taskId of await this.reaches(tool, a)) {
			const held = await ownerDecision(db, taskId);
			if (!held) continue;
			const task = await orUnreadable(this.deps.tasks.approvalTask(taskId));
			if (await decisionStands(db, held, task)) return PLAIN.ownersDecision;
			if (makesTasks) return PLAIN.heldForOwner;
		}
		return null;
	}

	/**
	 * The tasks whose waiting work a call could end, cancel or go around: one
	 * it changes what is asked of (their children included), one it moves, and
	 * one it starts, picks or reviews a run of.
	 */
	private async reaches(
		tool: ActTool,
		a: Record<string, unknown>,
	): Promise<string[]> {
		const named = (...ids: unknown[]) =>
			ids.filter((id): id is string => typeof id === "string");
		const parentsOf = async (ids: string[]) => {
			const tasks = await Promise.all(ids.map((id) => this.deps.tasks.get(id)));
			return named(...tasks.map((t) => t?.parentId));
		};
		const parentsNamed = (specs: unknown) =>
			named(...(specs as { parent?: unknown }[]).map((s) => s.parent));
		switch (tool) {
			case "create_tasks":
				return parentsNamed(a.tasks);
			case "update_task": {
				const patch = a.patch as Record<string, unknown>;
				return CONTENT_PATCHES.some((field) => patch[field] !== undefined)
					? named(a.id)
					: [];
			}
			case "reparent":
				// What it joins and leaves, and itself: a new parent changes the
				// checks it is held to.
				return [...named(a.id, a.parent), ...(await parentsOf(named(a.id)))];
			case "split_task":
				return [
					...named(a.id),
					...(await parentsOf(named(a.id))),
					...parentsNamed(a.into),
				];
			case "merge_tasks": {
				const ids = named(...(a.ids as unknown[]));
				return [...ids, ...(await parentsOf(ids))];
			}
			case "set_status": {
				const t = await this.deps.tasks.get(String(a.id));
				return t && t.status !== a.to ? [t.id] : [];
			}
			case "answer_question":
			case "select_winner":
			case "request_review": {
				const run = await this.deps.registry.get(String(a.runId));
				return named(run?.taskId);
			}
			case "spawn":
			case "spawn_attempts":
				return named(a.taskId);
			default:
				// Nothing else ends or goes around a waiting merge: steering or
				// stopping a run leaves a queued one be (`assertStoppable`).
				return [];
		}
	}

	private async validate(
		tool: ActTool,
		a: Record<string, unknown>,
		/** The turn making the call, for what it was shown; absent for the owner's yes on a card. */
		turnRunId?: string,
		/** A person's own start (`addAttemptAsHuman`). */
		owner = false,
	): Promise<Verdict> {
		// Asked of a held call the owner says yes to as well: it stays the lead's.
		if (!owner) {
			const refused = await this.overOwner(tool, a);
			if (refused)
				return reject("owners_decision", refused, {
					kind: "ui",
					text: "notify_human with what you would change and why, then leave this task to them.",
				});
		}
		switch (tool) {
			case "create_tasks":
				return this.vCreate(a.tasks as z.infer<typeof NewTask>[]);
			case "update_task":
				return this.vUpdate(a, turnRunId);
			case "reparent":
				return this.vReparent(a);
			case "split_task":
				return this.vSplit(a);
			case "merge_tasks":
				return this.vMerge(a, turnRunId);
			case "set_status":
				return this.vSetStatus(a);
			case "answer_question":
				return this.vAnswer(a);
			case "spawn":
				return this.vSpawn(a, owner);
			case "spawn_attempts":
				return this.vSpawnAttempts(a);
			case "select_winner":
				return this.vSelectWinner(a, owner);
			case "request_review":
				return this.vRequestReview(a);
			case "steer":
				return this.vSteer(a);
			case "stop":
				return this.vStop(a);
			case "pause":
			case "resume":
				return this.vPause(tool, a);
			case "notify_human":
				return this.vNotify(a);
			case "set_budget":
				return this.vSetBudget(a);
			case "set_plan":
				return accept({ chars: String(a.markdown).length });
			case "note":
				return this.vNote(a);
			case "sleep":
				return accept({
					wakeAfterMin: a.wakeAfterMin ?? null,
					wakeOn: a.wakeOn ?? [],
				});
		}
	}

	private async task(id: string): Promise<TaskWithRefs | null> {
		return this.deps.tasks.get(id);
	}

	private missingTask(id: string): Verdict {
		return reject("task_not_found", `no task '${id}'`, {
			kind: "ui",
			text: "Read the board for current ids; never invent one.",
		});
	}

	private ownsProblem(owns: readonly string[] | undefined): Verdict | null {
		for (const p of owns ?? []) {
			const why = validateOwnsPattern(p);
			if (why) {
				return reject("invalid_owns", `owns pattern '${p}': ${why}`, {
					kind: "ui",
					text: "Use repo-relative paths or globs without '..' or a leading '/'.",
				});
			}
		}
		return null;
	}

	/** Tasks whose claim is live and whose `owns` overlaps `owns` (I3). */
	private async claimOverlaps(owns: readonly string[], exceptId?: string) {
		if (owns.length === 0) return [];
		const held = (await this.deps.tasks.list("in_progress")).filter(
			(t) => t.id !== exceptId && t.owns.length > 0,
		);
		const out: { id: string; patterns: [string, string][] }[] = [];
		for (const t of held) {
			const patterns = overlappingPatterns(owns, t.owns);
			if (patterns.length > 0) out.push({ id: t.id, patterns });
		}
		return out;
	}

	private get store() {
		return this.deps.tasks.store;
	}

	/**
	 * Everything a batch of new tasks must satisfy before anything is written:
	 * shape of each spec, references that resolve (to the board or to another
	 * task of the batch), no cycle through the batch, the board's statuses and
	 * hierarchy rules, and file scopes that are ordered against live work.
	 * `excluding` names tasks that stop being open as part of the same action
	 * (the original of a split, the originals of a merge).
	 */
	private async checkNewTasks(
		specs: NewTaskSpec[],
		o: {
			label?: string;
			excluding?: ReadonlySet<string>;
			parentFields?: Record<string, Record<string, unknown>>;
		} = {},
	): Promise<{ order: number[] } | { verdict: Verdict }> {
		const label = o.label ?? "tasks";
		const store = this.store;
		const fail = (v: Verdict) => ({ verdict: v });
		if (!store.declaresField("created_by")) {
			return fail(
				reject(
					"provenance_unavailable",
					"this board's board.yaml does not declare created_by, so tasks the brain writes could not be told from a person's",
					{
						kind: "command",
						text: "Re-attach the project (or add `created_by: { optional: true }` to the task type's fields in board.yaml).",
					},
				),
			);
		}
		const all = await this.deps.tasks.list();
		const byId = new Map(all.map((t) => [t.id, t]));
		const refs = new Set(
			specs.flatMap((t) => (t.ref !== undefined ? [t.ref] : [])),
		);
		const roles = store.statusRolesAvailable();
		for (const [i, t] of specs.entries()) {
			const at = `${label}[${i}]`;
			const bad = this.ownsProblem(t.owns);
			if (bad) return fail(bad);
			if (t.spec && store.flat) {
				return fail(
					reject(
						"spec_unsupported",
						`${at}.spec: this board keeps each task in one file, so there is no spec.md`,
						{ kind: "ui", text: "Put the text in body instead." },
					),
				);
			}
			if (t.status && !roles.includes(t.status)) {
				return fail(
					reject(
						"status_unavailable",
						`${at}.status '${t.status}' has no column on this board (it has: ${roles
							.map((r) => store.boardStatusFor(r))
							.join(", ")})`,
						{
							kind: "ui",
							text: "Use a status the board declares, or omit status.",
						},
					),
				);
			}
			if (t.verification) {
				const v = VerificationPlanSchema.safeParse(t.verification);
				if (!v.success) {
					return fail(
						reject(
							"invalid_verification",
							`${at}.verification: ${v.error.issues.map((x) => x.message).join("; ")}`,
							{
								kind: "ui",
								text: "Use {verifier, checks: [{run, expect_exit?}|{files_exist}|{diff_against_base}]}.",
							},
						),
					);
				}
			}
			if (t.requires_resources) {
				const r = z
					.array(TaskResourceRequirementSchema)
					.safeParse(t.requires_resources);
				if (!r.success) {
					return fail(
						reject(
							"invalid_resources",
							`${at}.requires_resources: ${r.error.issues.map((x) => x.message).join("; ")}`,
						),
					);
				}
			}
			for (const item of t.acceptance ?? []) {
				if (typeof item.text !== "string" || item.text.trim() === "") {
					return fail(
						reject(
							"invalid_acceptance",
							`${at}.acceptance: every item needs a text`,
						),
					);
				}
			}
			if (t.parent && !refs.has(t.parent) && !byId.has(t.parent)) {
				return fail(
					reject(
						"parent_not_found",
						`${at}.parent '${t.parent}' does not exist`,
						{
							kind: "ui",
							text: "Create the parent first, name it by the ref of a task in this call, or omit parent.",
						},
					),
				);
			}
			for (const dep of t.depends_on ?? []) {
				if (!refs.has(dep) && !byId.has(dep)) {
					return fail(
						reject(
							"dependency_not_found",
							`${at}.depends_on '${dep}' does not exist`,
							{
								kind: "ui",
								text: "Depend only on tasks that exist on the board, or on the ref of a task in this call.",
							},
						),
					);
				}
			}
		}

		const ordered = orderBatch(
			specs.map((t) => ({
				ref: t.ref,
				parent: t.parent ?? null,
				dependsOn: t.depends_on ?? [],
			})),
		);
		if (!ordered.ok) {
			return fail(
				reject(ordered.code, ordered.message, {
					kind: "ui",
					text: "Drop one of the edges on the cycle, or merge the tasks.",
				}),
			);
		}

		// The board's hierarchy rules, existing parents and batch parents alike.
		const refIndex = new Map(
			specs.flatMap((t, i) =>
				t.ref !== undefined ? [[t.ref, i] as const] : [],
			),
		);
		const fieldsOf = (t: NewTaskSpec) =>
			store.boardFieldsFor({
				type: t.type,
				priority: t.priority ?? "medium",
				status: t.status ?? "backlog",
			});
		const ancestors = (i: number, seen = new Set<number>()): number => {
			if (seen.has(i)) return 0;
			seen.add(i);
			const parent = specs[i]?.parent;
			if (!parent) return 0;
			const j = refIndex.get(parent);
			if (j !== undefined) return 1 + ancestors(j, seen);
			return store.depthOf(parent);
		};
		for (const [i, t] of specs.entries()) {
			if (!t.parent) continue;
			const j = refIndex.get(t.parent);
			const problem =
				j !== undefined
					? store.rulesProblem(fieldsOf(t), fieldsOf(specs[j] as NewTaskSpec))
					: store.hierarchyProblem({ fields: fieldsOf(t) }, t.parent, {
							...(o.parentFields?.[t.parent]
								? {
										parentFields: o.parentFields[t.parent] as Record<
											string,
											unknown
										>,
									}
								: {}),
						});
			if (problem) {
				return fail(
					reject(problem.code, `${label}[${i}]: ${problem.message}`, {
						kind: "ui",
						text: "Pick a parent the board's hierarchy rules allow, or none.",
					}),
				);
			}
			const max = store.maxDepth;
			if (max !== undefined && ancestors(i) > max) {
				return fail(
					reject(
						"max_depth",
						`${label}[${i}]: parent chain would be ${ancestors(i)} deep (maxDepth is ${max})`,
						{
							kind: "ui",
							text: "Flatten the batch or pick a shallower parent.",
						},
					),
				);
			}
		}

		// File scopes: a new task's owns may overlap live work only when a
		// depends_on edge orders them (`ownership` of the board's conflicts rule).
		const excluding = o.excluding ?? new Set<string>();
		const newId = (i: number) => `\u0000new:${i}`;
		const nodes = [
			...all
				.filter(
					(t) =>
						t.status !== "done" &&
						t.status !== "archived" &&
						!excluding.has(t.id),
				)
				.map((t) => ({ id: t.id, owns: t.owns, dependsOn: t.dependsOn })),
			...specs.map((t, i) => ({
				id: newId(i),
				owns: t.owns ?? [],
				dependsOn: (t.depends_on ?? []).map((d) => {
					const j = refIndex.get(d);
					return j !== undefined ? newId(j) : d;
				}),
			})),
		];
		for (const c of findOwnershipConflicts(nodes)) {
			const a = c.a.startsWith("\u0000new:");
			const b = c.b.startsWith("\u0000new:");
			if (!a && !b) continue;
			const name = (id: string) =>
				id.startsWith("\u0000new:") ? `${label}[${id.slice(5)}]` : id;
			const existing = a ? c.b : c.a;
			const mine = a ? c.a : c.b;
			const pair = c.patterns[0] as [string, string];
			return fail(
				reject(
					"owns_unordered",
					`${name(mine)} owns ${a ? pair[0] : pair[1]}, which overlaps ${name(existing)} (${a ? pair[1] : pair[0]}) with nothing ordering them`,
					{
						kind: "ui",
						text: `Add depends_on ${name(existing)} to ${name(mine)}, or narrow owns.`,
					},
				),
			);
		}
		return { order: ordered.order };
	}

	/**
	 * Would rewriting every dependent of `from` to depend on `to` close a
	 * cycle, given the new tasks' own dependencies? Returns the cycle path.
	 */
	private async cycleAfterRewire(
		from: readonly string[],
		to: readonly string[],
		extra: { id: string; dependsOn: string[] }[],
	): Promise<string[] | null> {
		const gone = new Set(from);
		const all = await this.deps.tasks.list();
		const nodes = [
			...all
				.filter((t) => !gone.has(t.id))
				.map((t) => ({
					id: t.id,
					status: t.status as never,
					depends_on: t.dependsOn.some((d) => gone.has(d))
						? [...new Set([...t.dependsOn.filter((d) => !gone.has(d)), ...to])]
						: t.dependsOn,
				})),
			...extra.map((e) => ({
				id: e.id,
				status: "backlog" as never,
				depends_on: e.dependsOn.filter((d) => !gone.has(d)),
			})),
		];
		return findCycle(nodes);
	}

	private async vCreate(tasks: NewTaskSpec[]): Promise<Verdict> {
		const checked = await this.checkNewTasks(tasks);
		if ("verdict" in checked) return checked.verdict;
		return accept({
			wouldCreate: tasks.length,
			titles: tasks.map((t) => t.title),
		});
	}

	private async vUpdate(
		a: Record<string, unknown>,
		turnRunId?: string,
	): Promise<Verdict> {
		const t = await this.task(String(a.id));
		if (!t) return this.missingTask(String(a.id));
		if (t.contentRev !== a.baseRev) {
			return reject(
				"stale_rev",
				`${t.id} is at rev ${t.contentRev}, you edited rev ${String(a.baseRev)}`,
				{
					kind: "ui",
					text: "Re-read the task (task tool), then apply your change to the current rev.",
				},
			);
		}
		const patch = a.patch as Record<string, unknown>;
		// What the call would store, worked out from what is stored now.
		const resolved = resolveUpdate(
			t,
			patch,
			turnRunId ? this.deps.reads.seenBy(turnRunId, t.id) : undefined,
		);
		if (!resolved.ok) return { ok: false, rejection: resolved.refusal };
		const owns = resolved.edit.owns;
		if (owns) {
			const bad = this.ownsProblem(owns);
			if (bad) return bad;
			if (t.status === "in_progress" || t.claimedByRunId) {
				const overlaps = await this.claimOverlaps(owns, t.id);
				if (overlaps.length > 0) {
					return reject(
						"owns_overlap",
						`owns would overlap ${overlaps.map((o) => o.id).join(", ")} (running)`,
						{
							kind: "ui",
							text: `Depend on ${overlaps.map((o) => o.id).join(", ")} or narrow owns.`,
						},
					);
				}
			}
		}
		if (resolved.edit.verification) {
			const v = VerificationPlanSchema.safeParse(resolved.edit.verification);
			if (!v.success) {
				return reject(
					"invalid_verification",
					`patch.verification: ${v.error.issues.map((x) => x.message).join("; ")}`,
				);
			}
		}
		const criteriaEdit = patch.acceptance_edit as
			| {
					add?: Record<string, unknown>[];
					replace?: { item: Record<string, unknown> }[];
			  }
			| undefined;
		for (const item of [
			...((patch.acceptance as Record<string, unknown>[]) ?? []),
			...(criteriaEdit?.add ?? []),
			...(criteriaEdit?.replace ?? []).map((r) => r.item),
		]) {
			if (typeof item.text !== "string" || item.text.trim() === "") {
				return reject(
					"invalid_acceptance",
					"patch.acceptance: every item needs a text",
				);
			}
		}
		const deps = resolved.edit.dependsOn;
		if (deps) {
			const all = await this.deps.tasks.list();
			const ids = new Set(all.map((x) => x.id));
			const missing = deps.find((d) => !ids.has(d));
			if (missing) {
				return reject(
					"dependency_not_found",
					`depends_on '${missing}' does not exist`,
				);
			}
			const nodes = all.map((x) => ({
				id: x.id,
				status: x.status as never,
				depends_on: x.id === t.id ? deps : x.dependsOn,
			}));
			const cycle = findCycle(nodes);
			if (cycle) {
				return reject(
					"dependency_cycle",
					`would create a cycle: ${cycle.join(" -> ")}`,
					{
						kind: "ui",
						text: "Drop one of the dependencies on the cycle.",
					},
				);
			}
		}
		if (
			(patch.provider !== undefined || patch.model !== undefined) &&
			(t.provider || t.model) &&
			a.override_human_pin !== true
		) {
			return reject(
				"human_pin",
				`${t.id} has a routing pin set by a person (provider ${t.provider ?? "-"}, model ${t.model ?? "-"})`,
				{
					kind: "ui",
					text: "Pass override_human_pin: true if you really mean to clear it; it is audited.",
				},
			);
		}
		return accept({
			id: t.id,
			fields: Object.keys(patch),
			fromRev: t.contentRev,
		});
	}

	private async vReparent(a: Record<string, unknown>): Promise<Verdict> {
		const t = await this.task(String(a.id));
		if (!t) return this.missingTask(String(a.id));
		const parentId = a.parent as string | null;
		if (parentId === t.parentId) {
			return accept({ id: t.id, parent: parentId, unchanged: true });
		}
		if (t.status === "in_progress" || t.claimedByGroupId) {
			return reject("mid_run", `${t.id} is running`, {
				kind: "ui",
				text: "Reparent after the run settles.",
			});
		}
		if (parentId === null) return accept({ id: t.id, parent: null });
		if (parentId === t.id) {
			return reject("hierarchy_cycle", "a task cannot be its own parent");
		}
		const parent = await this.task(parentId);
		if (!parent) return this.missingTask(parentId);
		// Not while the new parent or an ancestor of it is running or merging.
		const seen = new Set<string>();
		for (
			let cur: TaskWithRefs | null = parent;
			cur && !seen.has(cur.id);
			cur = cur.parentId ? await this.task(cur.parentId) : null
		) {
			seen.add(cur.id);
			const merging = (await this.liveRuns(cur.id)).some(
				(r) => r.state === "merging",
			);
			if (cur.status === "in_progress" || merging) {
				return reject(
					"mid_run",
					`${cur.id} (the new parent or one of its ancestors) is ${merging ? "merging" : "running"}`,
					{ kind: "ui", text: "Reparent after the run settles." },
				);
			}
		}
		if ((await this.liveRuns(t.id)).some((r) => r.state === "merging")) {
			return reject("mid_run", `${t.id} is merging`, {
				kind: "ui",
				text: "Reparent after the merge lands.",
			});
		}
		const fields = this.store.boardFields(t.id) ?? {};
		const problem = this.store.hierarchyProblem({ id: t.id, fields }, parentId);
		if (problem) {
			return reject(problem.code, problem.message, {
				kind: "ui",
				text:
					problem.code === "hierarchy_cycle"
						? "Pick a parent that is not a descendant of the task."
						: "Pick a parent the board's hierarchy rules allow, or none.",
			});
		}
		return accept({ id: t.id, from: t.parentId, to: parentId });
	}

	private async liveRuns(taskId: string) {
		return (await this.deps.registry.list({ taskId })).filter((r) =>
			["starting", "running", "ended", "finalizing", "merging"].includes(
				r.state,
			),
		);
	}

	private async vSplit(a: Record<string, unknown>): Promise<Verdict> {
		const t = await this.task(String(a.id));
		if (!t) return this.missingTask(String(a.id));
		if (t.status === "done" || t.status === "archived") {
			return reject("terminal_task", `${t.id} is already ${t.status}`, {
				kind: "ui",
				text: "Create new tasks instead; a closed task is not split.",
			});
		}
		const live = await this.liveRuns(t.id);
		if (live.length > 0 && a.stop_live !== true) {
			return reject("live_run", `${t.id} has ${live.length} live run(s)`, {
				kind: "ui",
				text: "Pass stop_live: true to stop them first, or wait for them to settle.",
			});
		}
		if (a.keep_original === "archive") {
			const all = await this.deps.tasks.list();
			if (all.some((x) => x.parentId === t.id)) {
				return reject(
					"has_children",
					`${t.id} has children, which an archived parent would orphan`,
					{
						kind: "ui",
						text: "Use keep_original: epic, or reparent the children first.",
					},
				);
			}
			try {
				await this.deps.tasks.assertClosable(t.id, "archived");
			} catch (e) {
				if (e instanceof TaskUnmergedError) {
					return reject("unmerged_work", e.message, {
						kind: "ui",
						text: "Merge or discard the run's branch before archiving, or use keep_original: epic.",
					});
				}
				throw e;
			}
		}
		const into = a.into as NewTaskSpec[];
		const epicFields =
			a.keep_original === "epic"
				? this.store.boardFieldsFor({
						type: "epic",
						priority: t.priority,
						status: t.status,
					})
				: undefined;
		// A child with no parent of its own sits under the epic.
		const placed = into.map((c) =>
			a.keep_original === "epic" && !c.parent ? { ...c, parent: t.id } : c,
		);
		const checked = await this.checkNewTasks(placed, {
			label: "into",
			excluding: new Set([t.id]),
			...(epicFields ? { parentFields: { [t.id]: epicFields } } : {}),
		});
		if ("verdict" in checked) return checked.verdict;
		const refIndex = new Map(
			into.flatMap((c, i) => (c.ref ? [[c.ref, i] as const] : [])),
		);
		const extra = into.map((c, i) => ({
			id: `\u0000new:${i}`,
			dependsOn: (c.depends_on ?? []).map((d) => {
				const j = refIndex.get(d);
				return j !== undefined ? `\u0000new:${j}` : d;
			}),
		}));
		const cycle = await this.cycleAfterRewire(
			[t.id],
			extra.map((e) => e.id),
			extra,
		);
		if (cycle) {
			return reject(
				"dependency_cycle",
				`what depended on ${t.id} would depend on its parts, and one of them depends back on it: ${cycle.join(" -> ").replaceAll("\u0000new:", "into[")}`,
				{
					kind: "ui",
					text: "Drop the dependency that points back, or order the parts differently.",
				},
			);
		}
		return accept({
			id: t.id,
			into: into.length,
			keep: a.keep_original,
		});
	}

	private async vMerge(
		a: Record<string, unknown>,
		turnRunId?: string,
	): Promise<Verdict> {
		const ids = a.ids as string[];
		if (new Set(ids).size !== ids.length) {
			return reject("duplicate_ids", "ids names the same task twice");
		}
		const all = await this.deps.tasks.list();
		for (const id of ids) {
			const t = await this.task(id);
			if (!t) return this.missingTask(id);
			if ((await this.liveRuns(id)).length > 0) {
				return reject("live_run", `${id} has a live run`, {
					kind: "ui",
					text: "Merge tasks only after their runs settle.",
				});
			}
			if (t.status === "done" || t.status === "archived") {
				return reject("terminal_task", `${id} is already ${t.status}`);
			}
			if (all.some((x) => x.parentId === id)) {
				return reject(
					"has_children",
					`${id} has children, which an archived parent would orphan`,
					{ kind: "ui", text: "Reparent the children first." },
				);
			}
			try {
				await this.deps.tasks.assertClosable(id, "archived");
			} catch (e) {
				if (e instanceof TaskUnmergedError) {
					return reject("unmerged_work", e.message, {
						kind: "ui",
						text: "Merge or discard the run's branch before merging this task away.",
					});
				}
				throw e;
			}
		}
		const into = a.into as {
			title: string;
			body?: string;
			owns?: string[];
			verification?: Record<string, unknown>;
			acceptance?: Record<string, unknown>[];
		};
		// A field given here stands in for the sources' own: not where one of them was shown shortened.
		for (const field of [
			"body",
			"owns",
			"verification",
			"acceptance",
		] as const) {
			if (into[field] === undefined) continue;
			for (const t of all.filter((x) => ids.includes(x.id))) {
				const refusal = replaceRefusal(
					t,
					turnRunId ? this.deps.reads.seenBy(turnRunId, t.id) : undefined,
					field,
					t.id,
				);
				if (refusal) {
					return {
						ok: false,
						rejection: {
							...refusal,
							fix: {
								kind: "ui",
								text: `Leave into.${field} out. The merged task then takes the stored body and owns whole; what is not carried over stays on the archived originals.`,
							},
						},
					};
				}
			}
		}
		if (into.verification) {
			const v = VerificationPlanSchema.safeParse(into.verification);
			if (!v.success) {
				return reject(
					"invalid_verification",
					`into.verification: ${v.error.issues.map((x) => x.message).join("; ")}`,
				);
			}
		}
		const bad = this.ownsProblem(into.owns);
		if (bad) return bad;
		const set = new Set(ids);
		const recs = all.filter((x) => set.has(x.id));
		const merged = {
			title: into.title,
			type: (recs[0]?.type ?? "implementation") as NewTaskSpec["type"],
			size: "m" as const,
			owns: into.owns ?? [...new Set(recs.flatMap((r) => r.owns))],
			depends_on: [
				...new Set(recs.flatMap((r) => r.dependsOn).filter((d) => !set.has(d))),
			],
		};
		const checked = await this.checkNewTasks([merged], {
			label: "into",
			excluding: set,
		});
		if ("verdict" in checked) return checked.verdict;
		const cycle = await this.cycleAfterRewire(
			ids,
			["\u0000new:0"],
			[{ id: "\u0000new:0", dependsOn: merged.depends_on }],
		);
		if (cycle) {
			return reject(
				"dependency_cycle",
				`the merged task would sit on a cycle: ${cycle.join(" -> ").replaceAll("\u0000new:0", "(merged)")}`,
				{
					kind: "ui",
					text: "Do not merge tasks that other tasks reach through each other.",
				},
			);
		}
		return accept({ merging: ids });
	}

	private async vSetStatus(a: Record<string, unknown>): Promise<Verdict> {
		const t = await this.task(String(a.id));
		if (!t) return this.missingTask(String(a.id));
		const to = a.to as "backlog" | "ready" | "blocked" | "archived" | "draft";
		if (t.status === to) return accept({ id: t.id, unchanged: true });
		const roles = this.store.statusRolesAvailable();
		if (!roles.includes(to)) {
			return reject(
				"status_unavailable",
				`this board has no column for '${to}' (it has: ${roles
					.map((r) => this.store.boardStatusFor(r))
					.join(", ")})`,
				{ kind: "ui", text: "Use a status the board declares." },
			);
		}
		const live = await this.liveRuns(t.id);
		if (live.length > 0) {
			return reject("task_claimed", `${t.id} has a live run (${live[0]?.id})`, {
				kind: "ui",
				text: "Stop the run first (stop), then change the status.",
			});
		}
		if (t.draftPhase === "waiting_for_answers") {
			return reject(
				"draft_awaiting_answers",
				`${t.id} is a draft waiting for a person's answers`,
				{
					kind: "ui",
					text: "Leave it, or notify_human; the answers resume its planning.",
				},
			);
		}
		if (to === "archived") {
			try {
				await this.deps.tasks.assertClosable(t.id, "archived");
			} catch (e) {
				if (e instanceof TaskUnmergedError) {
					return reject("unmerged_work", e.message, {
						kind: "ui",
						text: "Merge or discard the run's branch before archiving, or leave the task as it is.",
					});
				}
				throw e;
			}
		}
		return accept({ id: t.id, from: t.status, to });
	}

	/** A `plan`-role spawn: expand a draft, or plan from a brief (read-only). */
	private async vPlan(
		t: TaskWithRefs,
		a: Record<string, unknown>,
	): Promise<Verdict> {
		if (t.status === "done" || t.status === "archived") {
			return reject("terminal_task", `${t.id} is already ${t.status}`);
		}
		if (a.maxUsd !== undefined) {
			return reject(
				"max_usd_unsupported",
				"a per-run spend cap is not enforced yet, so it is refused rather than ignored",
				{ kind: "ui", text: "Omit maxUsd." },
			);
		}
		const paused = await this.deps.world.dispatchPaused?.();
		if (paused) {
			return reject(
				"dispatch_paused",
				`dispatch is stopped: ${paused.reason}`,
				{
					kind: "ui",
					text: "Plan and note, but wait for a person to resume dispatch.",
				},
			);
		}
		const held = (await this.deps.executor.holds())[t.id];
		if (held) return heldRejection(t.id, held);
		if (t.status === "draft") {
			if (t.draftPhase === "waiting_for_answers") {
				return reject(
					"draft_awaiting_answers",
					`${t.id} is waiting for a person's answers`,
					{
						kind: "ui",
						text: "Planning resumes when they answer; do not spawn another.",
					},
				);
			}
			if (t.draftPhase === "failed") {
				return reject(
					"expansion_exhausted",
					`${t.id}'s draft expansion failed ${t.draftAttempts} times`,
					{
						kind: "ui",
						text: "notify_human: the draft needs a rewritten prompt, or archive it with set_status.",
					},
				);
			}
		}
		const live = await this.deps.registry.list({
			kinds: ["plan"],
			states: ["starting", "running", "ended", "finalizing"],
		});
		if (live.some((r) => r.taskId === t.id) || t.claimedByGroupId) {
			return reject("already_planning", `${t.id} already has a planning run`, {
				kind: "ui",
				text: "Wait for it to settle; its output arrives in a later digest.",
			});
		}
		const pending = (await this.deps.executor.accepted(["spawn"])).some((r) => {
			const x = r.args as Record<string, unknown>;
			return x.role === "plan" && x.taskId === t.id;
		});
		if (pending) {
			return reject(
				"already_planning",
				`a plan run for ${t.id} is already accepted and waiting for the scheduler`,
				{ kind: "ui", text: "Wait for it to start." },
			);
		}
		const planCap = this.deps.world.maxPlanRuns?.() ?? 2;
		if (live.length >= planCap) {
			return reject(
				"plan_cap",
				`${live.length} planning runs are already live (cap ${planCap})`,
				{ kind: "ui", text: "Wait for one to settle." },
			);
		}
		return accept({
			taskId: t.id,
			role: "plan",
			mode: t.status === "draft" ? "expand" : "plan",
		});
	}

	/**
	 * `spawn` role `import`: one read-only survey of the repository whose
	 * proposal (`plan_output`) the brain applies with the board tools. `taskId`
	 * anchors the audit row (any task, typically the one the survey serves); the
	 * run itself claims nothing.
	 */
	private async vImport(
		t: TaskWithRefs,
		a: Record<string, unknown>,
	): Promise<Verdict> {
		if (a.workspace !== undefined && a.workspace !== "new") {
			return reject("workspace_unavailable", "an import run has no workspace", {
				kind: "ui",
				text: "Omit workspace.",
			});
		}
		const paused = await this.deps.world.dispatchPaused?.();
		if (paused) {
			return reject(
				"dispatch_paused",
				`dispatch is stopped: ${paused.reason}`,
				{
					kind: "ui",
					text: "Plan and note, but wait for a person to resume dispatch.",
				},
			);
		}
		const live = await this.deps.registry.list({
			kinds: ["import"],
			states: ["starting", "running", "ended", "finalizing"],
		});
		const pending = (await this.deps.executor.accepted(["spawn"])).some(
			(r) => (r.args as Record<string, unknown>).role === "import",
		);
		if (live.length > 0 || pending) {
			return reject("already_importing", "an import run is already live", {
				kind: "ui",
				text: "Wait for it to settle; its proposal arrives in a later digest.",
			});
		}
		return accept({ taskId: t.id, role: "import" });
	}

	private async vAnswer(a: Record<string, unknown>): Promise<Verdict> {
		const runId = String(a.runId);
		const run = await this.deps.registry.get(runId);
		if (!run) {
			return reject("run_not_found", `no run '${runId}'`);
		}
		const [c] = await this.deps.handle.db
			.select()
			.from(clarifications)
			.where(eq(clarifications.runId, runId));
		const open = c && !c.resolvedAt && c.items.some((i) => i.answer === null);
		const asking =
			open ||
			(run.activity === "needs_answer" &&
				["starting", "running", "ended", "finalizing"].includes(run.state));
		if (!asking) {
			return reject("no_open_question", `run ${runId} has no open question`, {
				kind: "ui",
				text: "Check run_report for the run's state; only an open question can be answered.",
			});
		}
		const question = c?.items.map((i) => i.question).join("\n") ?? "";
		if (SECRET_WORDS.test(question) || SECRET_WORDS.test(String(a.answer))) {
			return reject(
				"needs_human",
				"the question or the answer involves a credential or secret",
				{
					kind: "ui",
					text: "Use notify_human(kind: credential); a brain never supplies secrets.",
				},
			);
		}
		return accept({ runId, taskId: run.taskId });
	}

	private async vSpawn(
		a: Record<string, unknown>,
		/** The owner's own added attempt. */
		owner = false,
	): Promise<Verdict> {
		const taskId = String(a.taskId);
		const t = await this.task(taskId);
		if (!t) return this.missingTask(taskId);
		const role = a.role as string;
		if (role === "plan") return this.vPlan(t, a);
		if (role === "import") return this.vImport(t, a);
		if (role !== "implement" && role !== "attempt") {
			return reject(
				"role_unavailable",
				`role '${role}' cannot be spawned yet: only implement, attempt, plan and import are live`,
				{
					kind: "ui",
					text: "Use role implement for one run, role plan to expand a draft or plan from a brief, or spawn_attempts / role attempt for competing runs.",
				},
			);
		}
		if (a.maxUsd !== undefined) {
			return reject(
				"max_usd_unsupported",
				"a per-run spend cap is not enforced yet, so it is refused rather than ignored",
				{
					kind: "ui",
					text: "Omit maxUsd; budgets arrive with the budget phase.",
				},
			);
		}
		if (typeof a.effort === "string" && !EFFORTS.includes(a.effort)) {
			return reject(
				"invalid_effort",
				`effort '${a.effort}' is not one of ${EFFORTS.join(", ")}`,
				{
					kind: "ui",
					text: `Use one of: ${EFFORTS.join(", ")}, or omit effort.`,
				},
			);
		}
		const held = (await this.deps.executor.holds())[taskId];
		if (held) return heldRejection(taskId, held);
		const paused = await this.deps.world.dispatchPaused?.();
		if (paused) {
			return reject(
				"dispatch_paused",
				`dispatch is stopped: ${paused.reason}`,
				{
					kind: "ui",
					text: "Plan and note, but wait for a person to resume dispatch.",
				},
			);
		}
		const exploratory = ["research", "spike", "plan"].includes(role);
		if (!exploratory) {
			const all = await this.deps.tasks.list();
			const byId = new Map(all.map((x) => [x.id, x]));
			const open = t.dependsOn.filter((d) => byId.get(d)?.status !== "done");
			if (open.length > 0) {
				return reject(
					"dependencies_open",
					`${taskId} depends on unfinished ${open.join(", ")}`,
					{
						kind: "ui",
						text: `Wait for ${open.join(", ")} to merge, or spawn a research/spike run.`,
					},
				);
			}
			if (t.status !== "ready" && t.status !== "in_progress") {
				return reject("not_ready", `${taskId} is ${t.status}, not ready`, {
					kind: "ui",
					text: "Move it to ready (set_status) when its definition is complete.",
				});
			}
		}
		// The loop guard (I10) and the lifetime run cap (I9): a task that keeps
		// failing is the brain's to escalate or archive, not to retry forever.
		const history = await this.failureHistory(taskId);
		if (history.failedGroups >= this.caps.consecutiveFailedGroups) {
			return reject(
				"task_stuck",
				`${taskId} has failed ${history.failedGroups} attempt groups in a row (cap ${this.caps.consecutiveFailedGroups})`,
				{
					kind: "ui",
					text: "escalate or archive: notify_human(kind: brain_stuck) with what you tried, or set_status archived. A person moving the task resets this.",
				},
			);
		}
		if (history.runs >= this.caps.runsPerTask) {
			return reject(
				"task_run_budget",
				`${taskId} has used ${history.runs} runs (cap ${this.caps.runsPerTask})`,
				{
					kind: "ui",
					text: "escalate or archive: notify_human(kind: brain_stuck) with what you tried, or set_status archived.",
				},
			);
		}
		const live = await this.liveRuns(taskId);
		if (live.length >= this.caps.liveRunsPerTask) {
			return reject(
				"task_run_cap",
				`${taskId} already has ${live.length} live runs`,
				{
					kind: "ui",
					text: "Wait for one to settle or stop one.",
				},
			);
		}
		if (t.claimedByGroupId) {
			const joining = role === "attempt" && a.groupId === t.claimedByGroupId;
			if (!joining) {
				return reject(
					"task_claimed",
					`${taskId} is claimed by ${t.claimedByRunId ?? t.claimedByGroupId}`,
					{
						kind: "ui",
						text:
							role === "attempt"
								? `Pass groupId ${t.claimedByGroupId} to join its attempt group, or stop the claim holder.`
								: "Wait for the claim holder to settle, join its group with role attempt and its groupId, or stop it.",
					},
				);
			}
		}
		if (role === "attempt" && typeof a.groupId === "string") {
			const group = await this.deps.registry.getGroup(a.groupId);
			if (
				!group ||
				group.taskId !== taskId ||
				group.kind !== "competing" ||
				group.status !== "open"
			) {
				return reject(
					"group_unavailable",
					`${a.groupId} is not an open attempt group of ${taskId}`,
					{
						kind: "ui",
						text: "Omit groupId to open a new group, or use the id from spawn_attempts.",
					},
				);
			}
			const members = await this.deps.registry.groupRuns(group.id);
			if (members.length >= this.caps.attemptsPerGroup) {
				return reject(
					"attempt_cap",
					`group ${group.id} already has ${members.length} attempts (cap ${this.caps.attemptsPerGroup})`,
					{ kind: "ui", text: "Select a winner or stop an attempt first." },
				);
			}
		}
		const overlaps = await this.claimOverlaps(t.owns, t.id);
		if (overlaps.length > 0 && !exploratory) {
			return reject(
				"owns_overlap",
				`owns overlaps ${overlaps.map((o) => o.id).join(", ")} (running)`,
				{
					kind: "ui",
					text: `Depend on ${overlaps.map((o) => o.id).join(", ")} or narrow owns.`,
				},
			);
		}
		const running = (
			await this.deps.registry.list({
				states: ["starting", "running", "ended", "finalizing"],
			})
		).filter((r) => r.kind !== "brain");
		const reserved = await this.deps.executor.reservedSlots();
		if (running.length + reserved >= this.deps.world.maxConcurrent()) {
			return reject(
				"capacity",
				`${running.length + reserved} of ${this.deps.world.maxConcurrent()} worker slots are in use or promised to your earlier spawns`,
				{
					kind: "ui",
					text: "Wait for a run to settle; you are woken when capacity frees.",
				},
			);
		}
		const spent = await this.deps.world.budgetHold?.(t);
		if (spent) {
			return reject(
				"budget_exhausted",
				`${taskId} depends on ${spent.key}: ${spent.reason}`,
				{
					kind: "setting",
					text: `Raise the budget for ${spent.key} (owner), or spawn work that does not use it; it resets ${new Date(spent.until).toISOString()}.`,
				},
			);
		}
		// The owner's own start overrides a held route, as the Run button does,
		// and the spending chokepoint asks them at the start.
		const routeHeld = owner
			? null
			: await this.deps.world.routeHeld?.(t, {
					...(typeof a.harness === "string" ? { provider: a.harness } : {}),
					...(typeof a.model === "string" ? { model: a.model } : {}),
				});
		if (routeHeld) {
			return reject(
				"provider_held",
				`${routeHeld.key} is held: ${routeHeld.reason}`,
				{
					kind: "ui",
					text: "Name another harness or model in the spawn, or wait for the hold to clear.",
				},
			);
		}
		const workspace = String(a.workspace ?? "new");
		if (workspace.startsWith("fork:")) {
			return reject(
				"fork_unsupported",
				"workspace: fork:<runId> is not available yet",
				{
					kind: "ui",
					text: "Use workspace: new, or continue:<runId> on a settled run of this task.",
				},
			);
		}
		if (workspace.startsWith("continue:")) {
			const parent = await this.deps.registry.get(
				workspace.split(":")[1] ?? "",
			);
			if (!parent || parent.taskId !== taskId || !parent.workspacePath) {
				return reject(
					"workspace_unavailable",
					`${workspace} is not a finished run of ${taskId} with a workspace`,
					{
						kind: "ui",
						text: "Use workspace: new, or name a run of this task whose workspace still exists.",
					},
				);
			}
			if (
				["starting", "running", "ended", "finalizing", "merging"].includes(
					parent.state,
				)
			) {
				return reject("workspace_live", `${parent.id} is still live`, {
					kind: "ui",
					text: "continue: works only on a settled run; stop it first.",
				});
			}
			const present = await access(parent.workspacePath).then(
				() => true,
				() => false,
			);
			if (!present) {
				return reject(
					"workspace_gone",
					`${parent.id}'s workspace no longer exists (it was clean, or archived)`,
					{
						kind: "ui",
						text: "Use workspace: new; a scope-killed run's work is on its wip/ branch (named in the settle).",
					},
				);
			}
		}
		return accept({
			taskId,
			role,
			workspace,
			harness: a.harness ?? null,
			model: a.model ?? null,
		});
	}

	/**
	 * How the task's runs have gone: attempt groups that failed in a row (the
	 * newest first, until one landed, is live, or a person moved the task) and
	 * the lifetime count of its runs. Neutral outcomes (rate limits, a manual
	 * stop) neither count nor break the streak.
	 */
	private async failureHistory(
		taskId: string,
	): Promise<{ failedGroups: number; runs: number }> {
		const rows = (await this.deps.registry.list({ taskId })).filter(
			(r) => r.kind === "task",
		);
		const moved = await this.deps.handle.db
			.select({ ts: events.ts, payload: events.payload })
			.from(events)
			.where(
				and(eq(events.taskId, taskId), eq(events.type, "task.status_changed")),
			)
			.orderBy(desc(events.seq))
			.limit(50);
		const since =
			moved.find((e) => e.payload.actor === "human")?.ts.getTime() ?? 0;
		const groups = new Map<string, typeof rows>();
		for (const r of rows) {
			if (r.startedAt.getTime() < since) continue;
			const id = groupIdOf(r);
			groups.set(id, [...(groups.get(id) ?? []), r]);
		}
		const FAILED = new Set([
			"failed",
			"killed",
			"interrupted",
			"finalize_error",
			"needs_review",
		]);
		const ordered = [...groups.values()].sort(
			(x, y) =>
				Math.max(...y.map((r) => r.startedAt.getTime())) -
				Math.max(...x.map((r) => r.startedAt.getTime())),
		);
		let failedGroups = 0;
		for (const members of ordered) {
			const neutral = members.every(
				(r) => r.state === "rate_limited" || r.outcome === "killed_manual",
			);
			if (neutral) continue;
			if (members.every((r) => FAILED.has(r.state))) {
				failedGroups++;
				continue;
			}
			break;
		}
		return { failedGroups, runs: rows.length };
	}

	private async vSpawnAttempts(a: Record<string, unknown>): Promise<Verdict> {
		const variants = a.variants as unknown[];
		if (variants.length > this.caps.attemptsPerGroup) {
			return reject(
				"attempt_cap",
				`${variants.length} attempts exceeds the cap of ${this.caps.attemptsPerGroup}`,
				{
					kind: "ui",
					text: `Spawn at most ${this.caps.attemptsPerGroup} variants.`,
				},
			);
		}
		// All or none: the first inadmissible variant rejects the whole call.
		for (const [i, v] of (a.variants as Record<string, unknown>[]).entries()) {
			const verdict = await this.vSpawn({
				taskId: a.taskId,
				role: "attempt",
				workspace: "new",
				...(v.harness ? { harness: v.harness } : {}),
				...(v.model ? { model: v.model } : {}),
				...(v.effort ? { effort: v.effort } : {}),
				...(v.target ? { target: v.target } : {}),
			});
			if (!verdict.ok) {
				return reject(
					verdict.rejection.code,
					`variant ${i}: ${verdict.rejection.message}`,
					verdict.rejection.fix,
				);
			}
		}
		const running = (
			await this.deps.registry.list({
				states: ["starting", "running", "ended", "finalizing"],
			})
		).filter((r) => r.kind !== "brain").length;
		const spoken = running + (await this.deps.executor.reservedSlots());
		if (spoken + variants.length > this.deps.world.maxConcurrent()) {
			return reject(
				"capacity",
				`${variants.length} attempts need ${variants.length} slots; ${Math.max(0, this.deps.world.maxConcurrent() - spoken)} are free`,
				{
					kind: "ui",
					text: "Spawn fewer variants, or wait for capacity. No partial fan-out.",
				},
			);
		}
		return accept({
			taskId: a.taskId,
			variants: variants.length,
			selection: a.selection,
		});
	}

	/** `owner`: a person is picking, and judges what no reviewer could. */
	private async vSelectWinner(
		a: Record<string, unknown>,
		owner = false,
	): Promise<Verdict> {
		const runId = String(a.runId);
		const f = await this.deps.executor.facts(runId);
		if (!f.run) return reject("run_not_found", `no run '${runId}'`);
		const groupId = groupIdOf(f.run);
		if (typeof a.groupId === "string" && a.groupId !== groupId) {
			return reject(
				"group_mismatch",
				`${runId} belongs to group ${groupId}, not ${a.groupId}`,
				{ kind: "ui", text: `Pass groupId ${groupId}, or omit it.` },
			);
		}
		const group = await this.deps.registry.getGroup(groupId);
		if (group?.kind !== "competing") {
			return reject(
				"not_competing",
				`${runId} is not an attempt of a competing group`,
				{
					kind: "ui",
					text: "A single run merges through the gates by itself; select_winner chooses among spawn_attempts runs.",
				},
			);
		}
		if (group.status !== "open") {
			return reject(
				"group_closed",
				`group ${groupId} is ${group.status}${group.winnerRunId ? ` (winner ${group.winnerRunId})` : ""}`,
				{ kind: "ui", text: "A group has at most one winner." },
			);
		}
		if (!f.verified) {
			return reject("not_verified", `${runId} has not passed verification`, {
				kind: "ui",
				text: "Only a run that settled verified can win; request a repair or another attempt.",
			});
		}
		if (!f.settled) {
			return reject("run_not_settled", `${runId} has not finished`, {
				kind: "ui",
				text: "Wait for it to settle; you are woken when it does.",
			});
		}
		if (f.scopeOutside > 0) {
			return reject(
				"scope_outside",
				`${runId} changed files outside its task's scope`,
				{
					kind: "ui",
					text: "Scope violations go to review, never straight to merge.",
				},
			);
		}
		if (
			f.review &&
			(f.review.status !== "ok" || f.review.verdict !== "merge") &&
			!(owner && f.review.cause === "change_not_whole")
		) {
			return reject(
				"review_not_passed",
				`the review floor did not allow ${runId} to merge (${f.review.verdict ?? f.review.status})`,
				{
					kind: "ui",
					text: "Choose another verified attempt, or spawn a repair on this run's workspace.",
				},
			);
		}
		return accept({ runId, taskId: f.run.taskId, groupId });
	}

	private async vRequestReview(a: Record<string, unknown>): Promise<Verdict> {
		const runId = String(a.runId);
		const run = await this.deps.registry.get(runId);
		if (!run) return reject("run_not_found", `no run '${runId}'`);
		const reviewer = a.reviewer as
			| { harness: string; model: string }
			| undefined;
		if (reviewer) {
			const independent = isIndependent(
				{ harness: run.harness ?? run.providerId, model: run.model },
				reviewer,
			);
			if (!independent) {
				return reject(
					"reviewer_not_independent",
					`reviewer ${reviewer.harness}:${reviewer.model} is the same model and harness as the worker`,
					{
						kind: "ui",
						text: "Pick a reviewer that differs from the worker in model or harness.",
					},
				);
			}
		}
		return accept({ runId, mode: a.mode });
	}

	private async vSteer(a: Record<string, unknown>): Promise<Verdict> {
		const runId = String(a.runId);
		const run = await this.deps.registry.get(runId);
		if (!run) return reject("run_not_found", `no run '${runId}'`);
		if (!["starting", "running"].includes(run.state)) {
			return reject("run_not_live", `${runId} is ${run.state}`, {
				kind: "ui",
				text: "Only a live run can be steered.",
			});
		}
		if (!run.capabilities.verified || !run.capabilities.steer) {
			return reject(
				"steer_unsupported",
				`${runId}'s harness cannot be steered`,
				{
					kind: "ui",
					text: "Stop it and spawn a continuation with a brief instead.",
				},
			);
		}
		return accept({ runId });
	}

	private async vStop(a: Record<string, unknown>): Promise<Verdict> {
		const runId = String(a.runId);
		const run = await this.deps.registry.get(runId);
		if (!run) return reject("run_not_found", `no run '${runId}'`);
		if (!["starting", "running", "ended", "finalizing"].includes(run.state)) {
			return reject("run_not_live", `${runId} is already ${run.state}`);
		}
		return accept({ runId, taskId: run.taskId });
	}

	private async vPause(tool: "pause" | "resume", a: Record<string, unknown>) {
		const ids = (a.taskIds as string[] | undefined) ?? [];
		if (ids.length === 0 && !a.subtree) {
			return reject("no_target", `${tool} needs taskIds or a subtree`);
		}
		for (const id of ids) {
			if (!(await this.task(id))) return this.missingTask(id);
		}
		if (a.subtree && !(await this.task(String(a.subtree)))) {
			return this.missingTask(String(a.subtree));
		}
		if (tool === "resume" && !a.subtree) {
			const holds = await this.deps.executor.holds();
			if (ids.every((id) => holds[id]?.every((h) => h.by === "human"))) {
				return reject(
					"owner_paused",
					`the owner paused ${ids.join(", ")}: only the owner resumes it`,
					{ kind: "ui", text: "Leave it, or ask with notify_human." },
				);
			}
		}
		return accept({ tool, taskIds: ids, subtree: a.subtree ?? null });
	}

	private async vSetBudget(a: Record<string, unknown>): Promise<Verdict> {
		if (!this.deps.world.checkBudget) {
			return reject(
				"ceiling_unknown",
				`no budget ceiling is configured for '${String(a.budget)}'`,
				{
					kind: "setting",
					text: "Ask the owner to add the budget in Settings.",
				},
			);
		}
		const v = await this.deps.world.checkBudget({
			budget: String(a.budget),
			...(typeof a.limitUsd === "number" ? { limitUsd: a.limitUsd } : {}),
			...(typeof a.limitTokens === "number"
				? { limitTokens: a.limitTokens }
				: {}),
			...(typeof a.window === "string" ? { window: a.window } : {}),
		});
		if (!v.ok) {
			return reject(v.code, v.message, { kind: "ui", text: v.fix });
		}
		return accept({ budget: v.id, limit: v.limit, ceiling: v.ceiling });
	}

	private async vNotify(a: Record<string, unknown>) {
		if (a.kind === "fyi") {
			const dayAgo = new Date(this.now() - 86_400_000);
			const rows = await this.deps.handle.db
				.select()
				.from(brainActions)
				.where(eq(brainActions.tool, "notify_human"));
			const n = rows.filter(
				(r) =>
					r.args.kind === "fyi" &&
					r.status !== "rejected" &&
					r.createdAt >= dayAgo,
			).length;
			if (n >= this.caps.fyiPerDay) {
				return reject(
					"fyi_rate_limited",
					`${this.caps.fyiPerDay} fyi notices per day is the cap`,
					{
						kind: "ui",
						text: "Put it in note or set_plan; the owner reads the audit trail.",
					},
				);
			}
		}
		for (const id of (a.blocking as string[] | undefined) ?? []) {
			if (!(await this.task(id))) return this.missingTask(id);
		}
		return accept({ kind: a.kind, blocking: a.blocking ?? [] });
	}

	private async vNote(a: Record<string, unknown>): Promise<Verdict> {
		if (typeof a.taskId === "string" && !(await this.task(a.taskId))) {
			return this.missingTask(a.taskId);
		}
		return accept({ taskId: a.taskId ?? null });
	}
}
