import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { findOwnershipConflicts, type OwnershipConflict } from "@mfw/board";
import {
	type BoardConfig,
	boardFiles,
	FieldOpError,
	isRefusedPath,
	nextChecklistId,
	RuleViolationError,
	resolveChecklistItem,
} from "@mfw/board-core";
import type { MfwEvent } from "@mfw/core/events";
import {
	missingTemplateSections,
	parseTaskTemplate,
	type TaskTemplate,
} from "@mfw/core/template";
import type {
	Priority as TaskPriority,
	TaskSize,
	TaskSource,
	TaskStatus,
	TaskType,
} from "@mfw/core/types";
import type { ProjectDbHandle } from "@mfw/db/client";
import { appendEvent, type EventBus, type StoredEvent } from "@mfw/db/eventlog";
import {
	clarifications,
	groupIdOf,
	mergeJobs,
	runSteps,
	runs,
} from "@mfw/db/schema";
import { and, eq, gt, isNotNull, isNull } from "drizzle-orm";
import { type Actor, requireOwner } from "./auth/actor.ts";
import { CardLedger } from "./card-ledger.ts";
import type { SavedChecks } from "./check-policy.ts";
import {
	type Check,
	checkKey,
	checksOf,
	distinct,
	type Inherited,
	inheritedChecks,
	type LineageSource,
} from "./checks-baseline.ts";
import {
	type Carried,
	type HeldCheck,
	ownCheckSets,
	projectCheckSet,
	trackedRegressions,
} from "./checks-on-main.ts";
import type { PickTask } from "./group-pick.ts";
import { eachIsolated } from "./isolated.ts";
import type { LandingChecks, ProjectChecks } from "./landing-checks.ts";
import { LandingNowError } from "./landing-gate.ts";
import { PLAIN } from "./lead/plain-errors.ts";
import { type LifecycleService, TaskUnmergedError } from "./lifecycle.ts";
import type { Logger } from "./log.ts";
import type { CancelCause, ContentAuthor } from "./merge-approval.ts";
import { AlreadyLandedError, type MergeQueue } from "./merge-queue.ts";
import {
	type DefinitionKind,
	isDefinition,
	listedPlan,
	noteTemplate,
	type RecurringDefinition,
	recurringId,
	recurringSource,
} from "./recurring-checks.ts";
import { refusalFix } from "./refusal-fix.ts";
import { type CheckLine, checkLines } from "./run-checks.ts";
import {
	CheckStoppedError,
	planWithout,
	StoppedChecks,
	stopKey,
	without,
} from "./stopped-checks.ts";
import { orderBatch } from "./tasks/batch.ts";
import {
	type AttachmentInfo,
	deleteAttachment,
	listAttachments,
	putAttachment,
	readAttachment,
	readSpec,
	type SpecDoc,
	writeSpec,
} from "./tasks/extras.ts";
import {
	type BoardSuspicion,
	type CreateInput,
	type ExternalChange,
	type LoadReport,
	MalformedTaskFileError,
	sortIds,
	TaskConflict,
	type TaskCriterion,
	type TaskFile,
	TaskGoneError,
	TaskOwnershipHeldError,
	type TaskRecord,
	TaskIndex as TaskStore,
} from "./tasks/index.ts";
import {
	listPage,
	type NowSet,
	nowSet,
	type Rollup,
	rollup,
	type SearchHit,
	searchTasks,
	type TaskListQuery,
	type TaskPage,
} from "./tasks/slim.ts";
import {
	type LocalStagingResourceRequirement,
	type ModelTier,
	OwnsSchema,
	type ReopenCondition,
	ReopenConditionSchema,
	type TaskResourceRequirement,
	type VerificationPlan,
} from "./tasks/types.ts";
import {
	observeChecks,
	type Unmet,
	type UnmetBoard,
	unmetNow,
} from "./unmet-checks.ts";
import { orUnreadable } from "./unreadable-card.ts";

export { MalformedTaskFileError };

/**
 * The task API the rest of the daemon talks to, backed by the board on disk.
 *
 * A status transition is a `rename(2)` between `tasks/<status>/`
 * directories; a content edit is an atomic rewrite of the markdown; the
 * database only holds the audit stream, which describes what happened rather
 * than deciding what is true.
 *
 * - The event append is not in the same transaction as the state change (a
 *   rename is not a transaction). A crash in the gap loses one audit line,
 *   never the state.
 * - Optimistic concurrency (`baseRev`) is checked against the rev in the file
 *   as re-read under the lock, not against a cached row, so a hand edit and a
 *   UI save cannot silently overwrite each other.
 */

export type { TaskCriterion };

export interface TaskRow {
	id: string;
	num: number;
	title: string;
	type: TaskType;
	priority: TaskPriority;
	size: TaskSize | null;
	labels: string[];
	spikeTimebox: string | null;
	requiresResources: TaskResourceRequirement[];
	executionTarget: string;
	localStagingResources: LocalStagingResourceRequirement[];
	workloadSecretGrants: string[];
	requireReview: boolean;
	/** Paths this task may edit; empty = undeclared (see `@mfw/board-core`'s `ownership.ts`). */
	owns: string[];
	/** Model class for the run; null = the project model. */
	modelTier: ModelTier | null;
	/** Routing pin: harness or project endpoint id; null = the project decides. */
	provider: string | null;
	/** Routing pin: exact model id; null = the tier / project decides. */
	model: string | null;
	/** The task whose run discovered this follow-up. */
	discoveredFrom: string | null;
	discoveryKey: string | null;
	/** Who wrote it: `brain:<actionId>#<n>`; absent for a person's task. */
	createdBy?: string | null;
	/** The last brain action that edited it (`brain:<actionId>`). */
	editedBy?: string | null;
	/** The last API token that wrote to it. Makes the task untrusted for good. */
	tokenAuthoredBy?: string | null;
	/** The task that replaced this one in a merge. */
	supersededBy?: string | null;
	/** Conditions that move this task from a parked state back to ready. */
	reopenWhen: ReopenCondition[];
	body: string;
	/** Task-specific checks. Project merge checks are added at verification. */
	verification: VerificationPlan | null;
	contentRev: number;
	status: TaskStatus;
	statusChangedAt: Date;
	blockedReason: string | null;
	/** The verbatim text quick-capture was given, preserved permanently. */
	draftPrompt: string | null;
	/** Destination selected when the draft was captured. */
	afterExpansion: "backlog" | "ready";
	/** Automatic tasks promote when unblocked; manual tasks remain in backlog. */
	readyMode: "automatic" | "manual";
	/** Human-facing expansion state, derived from the draft status and machine
	 * claim/retry state. Null for ordinary tasks. */
	draftPhase:
		| "queued"
		| "expanding"
		| "waiting_for_answers"
		| "retrying"
		| "failed"
		| null;
	/** Consecutive failed expansion runs; see `recordDraftExpandFailure`. */
	draftAttempts: number;
	attemptCount: number;
	stallCount: number;
	resumeCount: number;
	/** Review `fix` rounds consumed by the current attempt (sidecar `reviewRound`). */
	reviewRound: number;
	preservedWorkspace: string | null;
	preservedBranch: string | null;
	/**
	 * The run to show as the claim's holder: the lead run of the holding group
	 * (for a group of one, its only run). Never use it as the claim's identity;
	 * `claimedByGroupId` is.
	 */
	claimedByRunId: string | null;
	/** The attempt group holding the claim. A group of one is named after its run. */
	claimedByGroupId: string | null;
	claimedAt: Date | null;
	leaseExpiresAt: Date | null;
	parentId: string | null;
	splitFromId: string | null;
	lifetimeDefId: string | null;
	source: TaskSource;
	createdAt: Date;
	updatedAt: Date;
}

/** Whether `run` belongs to the attempt group that holds `task`'s claim. */
export function runHoldsClaim(
	task: Pick<TaskRow, "claimedByGroupId"> | null | undefined,
	run: { id: string; groupId?: string | null },
): boolean {
	return !!task?.claimedByGroupId && task.claimedByGroupId === groupIdOf(run);
}

export interface TaskWithRefs extends TaskRow {
	dependsOn: string[];
	criteria: TaskCriterion[];
	/** Required template sections this task leaves missing or unfilled
	 * (empty for epics and for types with no template). Computed per call by
	 * `get` and `list` only, since it reads the template files. */
	templateMissing?: string[];
	/** mfw will not read this type's template, so it will not move the task to
	 * `ready` by itself. The desk's notices say why. */
	templateUnreadable?: true;
}

export interface BulkMoveResult {
	moved: string[];
	skipped: Array<{
		id: string;
		reason:
			| "missing"
			| "changed"
			| "claimed"
			| "landing"
			| "waiting_for_answers"
			| "unmerged";
	}>;
}

export interface CriterionInput {
	/** The item's checklist id as read; omit for a new item. */
	id?: string;
	text: string;
	checked?: boolean;
}

/** One operation on a task's acceptance checklist (board-core's
 * `checklist-*` field ops). A selector is an item id, else a unique text or
 * text prefix. */
export type CriteriaOp =
	| { op: "add"; text: string; checked?: boolean }
	| { op: "toggle"; selector: string }
	| { op: "remove"; selector: string }
	| { op: "set"; selector: string; checked: boolean }
	| { op: "edit"; selector: string; text: string };

function criteriaFrom(inputs: readonly CriterionInput[]): TaskCriterion[] {
	return inputs.map((c) => ({
		...(c.id !== undefined ? { id: c.id } : {}),
		text: c.text,
		checked: c.checked ?? false,
	}));
}

/** Same items in the same order; an input item without an id matches any. */
function sameCriteria(
	want: readonly TaskCriterion[],
	have: readonly TaskCriterion[],
): boolean {
	return (
		want.length === have.length &&
		want.every((w, i) => {
			const h = have[i] as TaskCriterion;
			return (
				w.text.trim() === h.text &&
				w.checked === h.checked &&
				(w.id === undefined || w.id === h.id)
			);
		})
	);
}

/** Apply `op` to `items` in place of board-core's `computeFieldOp` (the
 * daemon edits through its own draft, under the same document lock). */
function applyCriteriaOp(
	items: TaskCriterion[],
	op: CriteriaOp,
): { items: TaskCriterion[]; itemId: string } {
	const asChecklist = items.map((c, i) => ({
		id: c.id ?? `[${i}]`,
		text: c.text,
		done: c.checked,
	}));
	if (op.op === "add") {
		const text = op.text.trim();
		if (!text) {
			throw new FieldOpError("bad-value", "criterion text must not be empty");
		}
		const id = nextChecklistId(asChecklist);
		return {
			items: [...items, { id, text, checked: op.checked ?? false }],
			itemId: id,
		};
	}
	const hit = resolveChecklistItem(asChecklist, op.selector);
	let edit: (c: TaskCriterion) => TaskCriterion | null;
	if (op.op === "remove") edit = () => null;
	else if (op.op === "toggle") edit = (c) => ({ ...c, checked: !c.checked });
	else if (op.op === "set") edit = (c) => ({ ...c, checked: op.checked });
	else {
		const text = op.text.trim();
		if (!text) {
			throw new FieldOpError("bad-value", "criterion text must not be empty");
		}
		edit = (c) => ({ ...c, text });
	}
	const next: TaskCriterion[] = [];
	for (const [i, c] of items.entries()) {
		const r = asChecklist[i]?.id === hit.id ? edit(c) : c;
		if (r) next.push(r);
	}
	return { items: next, itemId: hit.id };
}

/** A call through the API: the owner (`human`) or an API token (`token`). Both
 * are held to the same guards on what they may move. */
export function isPersonCall(actor: StatusActor): actor is "human" | "token" {
	return actor === "human" || actor === "token";
}

export type StatusActor =
	| "scheduler"
	| "human"
	| "token"
	| "brain"
	| "verifier"
	| "watchdog"
	| "boot"
	// Found in the board's files: nobody signed in made the move.
	| "unattributed";

/** One check of a task or of the tasks under it (`TaskService.heldChecks`). */
interface HeldTaskCheck {
	/** Names the check to `retireCheck`. */
	key: string;
	/** The check as it is shown: data. */
	lines: CheckLine[];
	/** Whether the task itself holds it. */
	here: boolean;
	/** How many tasks under it hold it. */
	below: number;
	/** Set in the settings' list: the task itself holds it, and it does not pass
	 *  on the branch now. */
	failing?: boolean;
}

interface HeldCheckHolders {
	holders: {
		id: string;
		title: string;
		checks: HeldTaskCheck[];
		/** A recurring definition, not a task. */
		recurring?: boolean;
	}[];
	more: number;
}

/** Every place that requires one check (`TaskService.stopPlaces`): what the
 *  owner's "Stop requiring this check" ends it in. */
export interface StopPlaces {
	/** The project's checks have it, saved or accepted. */
	project: boolean;
	/** Cards that have it, or have it in their floor, in any column. */
	tasks: { id: string; title: string; status: TaskStatus }[];
	/** Cards that cannot be read, so it may be on them: with each file's
	 *  name, which is data. */
	unreadable: { id: string; file: string }[];
	/** Recurring definitions: those whose next task would carry it, and those
	 *  whose file cannot be read. */
	definitions: {
		/** `recurringId`. */
		id: string;
		kind: DefinitionKind;
		defId: string;
		/** Null when its file cannot be read. */
		title: string | null;
		/** Whether its file lists it now. */
		listed: boolean;
	}[];
}

const checkId = (check: Check): string =>
	createHash("sha256").update(checkKey(check)).digest("hex").slice(0, 32);

/** Whether the definition's file lists the command `key` names. */
const lists = (def: RecurringDefinition, key: string): boolean =>
	checksOf(listedPlan(def.verification)).some((c) => stopKey(c) === key);

/** A check as the retiring action shows it, held nowhere yet. */
const heldEntry = (check: Check): HeldTaskCheck => ({
	key: checkId(check),
	lines: checkLines({
		plan: { verifier: "deterministic", checks: [check] },
		prefix: null,
	}),
	here: false,
	below: 0,
});

export interface CreateTaskInput {
	title: string;
	body?: string;
	type?: TaskType;
	priority?: TaskPriority;
	size?: TaskSize | null;
	labels?: string[];
	dependsOn?: string[];
	criteria?: CriterionInput[];
	verification?: VerificationPlan | null;
	spikeTimebox?: string | null;
	requiresResources?: TaskResourceRequirement[];
	executionTarget?: string;
	localStagingResources?: LocalStagingResourceRequirement[];
	workloadSecretGrants?: string[];
	requireReview?: boolean;
	afterExpansion?: "backlog" | "ready";
	readyMode?: "automatic" | "manual";
	source?: TaskSource;
	parentId?: string | null;
	lifetimeDefId?: string | null;
	/** What `lifetimeDefId` names: a lifetime definition unless said. Not kept
	 *  on the card. */
	definitionKind?: DefinitionKind;
	splitFromId?: string | null;
	status?: TaskStatus;
	/** Import path only: adopt this id rather than allocating one. */
	id?: string;
	draftPrompt?: string | null;
	/** Quick-capture idempotency key. */
	captureId?: string | null;
	owns?: string[];
	modelTier?: ModelTier | null;
	provider?: string | null;
	model?: string | null;
	discoveredFrom?: string | null;
	discoveryKey?: string | null;
	reopenWhen?: ReopenCondition[];
	/** Provenance and idempotency key (`brain:<actionId>#<n>`); see `createBatch`. */
	createdBy?: string | null;
	/** Tasks this one replaces, beyond what the fields above name (a merge).
	 *  Not stored: it is read once, for the checks the new task inherits. */
	derivedFrom?: string[];
}

export interface EditTaskPatch {
	title?: string;
	body?: string;
	type?: TaskType;
	priority?: TaskPriority;
	size?: TaskSize | null;
	labels?: string[];
	dependsOn?: string[];
	criteria?: CriterionInput[];
	verification?: VerificationPlan | null;
	spikeTimebox?: string | null;
	requiresResources?: TaskResourceRequirement[];
	executionTarget?: string;
	localStagingResources?: LocalStagingResourceRequirement[];
	workloadSecretGrants?: string[];
	requireReview?: boolean;
	afterExpansion?: "backlog" | "ready";
	readyMode?: "automatic" | "manual";
	parentId?: string | null;
	owns?: string[];
	modelTier?: ModelTier | null;
	/** Routing pins; null clears. Validated against the project's routing by the API. */
	provider?: string | null;
	model?: string | null;
	reopenWhen?: ReopenCondition[];
}

/** A moved task, and what a close with "discard" could not do. */
export type MovedTask = TaskWithRefs & {
	/** The discard saved nothing, so the run's clone was kept, not removed. */
	keptClone?: true;
};

/**
 * A spec save lost a race: the file changed since the caller read it. Carries
 * the current text so the editor can offer a merge instead of just failing.
 * Named in the API's error map, so it must stay a distinct class.
 */
export class SpecConflictError extends Error {
	constructor(
		readonly taskId: string,
		readonly current: SpecDoc,
	) {
		super(`${taskId}'s spec was modified since it was read`);
		this.name = "SpecConflictError";
	}
}

/** Anything carrying an optimistic-concurrency token: tasks. */
export interface Revisioned {
	id: string;
	contentRev: number;
}

/**
 * Optimistic-concurrency failure: the caller's baseRev is stale. Generic over
 * the record so `err.current` keeps its row type, and so specs can throw the
 * same class (the API maps it to CONFLICT by name; another class would become
 * INTERNAL_SERVER_ERROR).
 */
export class ConflictError<T extends Revisioned = TaskRow> extends Error {
	constructor(readonly current: T) {
		super(
			`${current.id} was modified: content rev is now ${current.contentRev}`,
		);
		this.name = "ConflictError";
	}
}

/**
 * A human tried to move a task whose run still holds a live claim (MFW-44).
 * Moving it would strand the claim (`claimedByRunId` would point at a run
 * that is still working). Carries the runId so the caller can offer "cancel
 * the run, then move".
 */
export class TaskClaimedError extends Error {
	constructor(
		readonly taskId: string,
		readonly runId: string,
	) {
		super(
			`${taskId} is claimed by run ${runId}, which is still live; stop ` +
				"the run before moving this task, or confirm cancelling it",
		);
		this.name = "TaskClaimedError";
	}
}

/** An approval of a task with nothing waiting for one. */
export class NotInReviewError extends Error {
	constructor(why: "notInReview" | "nothingToApprove" = "notInReview") {
		super(PLAIN[why]);
		this.name = "NotInReviewError";
	}
}

/** A draft remains in its own state until expansion completes. Archiving is the
 * only human status change that cancels a queued (not active) expansion. */
export class DraftStatusError extends Error {
	constructor(
		readonly taskId: string,
		readonly to: TaskStatus,
	) {
		super(
			to === "draft"
				? `${taskId} cannot be moved into Draft; create a capture instead`
				: `${taskId} is still a draft and cannot move to ${to}; wait for expansion or archive it`,
		);
		this.name = "DraftStatusError";
	}
}

/** `in_progress` is an ownership state, not a board choice. The only valid
 * entrance is `tryClaim()`, which installs the run claim and changes the
 * status as one operation. */
export class TokenTaskStateError extends Error {
	constructor(
		readonly taskId: string,
		reason: string,
	) {
		super(`${taskId}: ${reason}`);
		this.name = "TokenTaskStateError";
	}
}

/** The API token behind a write. `mayDispatch` is its `runs:act` scope. */
export interface TokenAuthor {
	id: string;
	mayDispatch: boolean;
}

/**
 * Whether a token without `runs:act` may change what a task tells an agent.
 * Only a task parked by hand with no way to wake up: every other state either
 * is dispatchable now or becomes so on a later tick (`promoteReady`, a reopen
 * condition, draft expansion). Read under the board lock.
 */
function assertTokenMayRewrite(rec: TaskRecord, token: TokenAuthor): void {
	if (token.mayDispatch) return;
	const fm = rec.file.frontmatter;
	if (
		rec.status === "backlog" &&
		fm.ready_mode === "manual" &&
		fm.reopen_when.length === 0
	)
		return;
	throw new TokenTaskStateError(
		rec.id,
		"changing the instructions of a task that can be dispatched needs the runs:act scope",
	);
}

/** Who is making an edit, for the approval it may withdraw. */
function authorOf(opts?: {
	by?: ContentAuthor;
	token?: TokenAuthor;
	source?: "api" | "file" | "brain";
}): ContentAuthor {
	if (opts?.token) return "token";
	if (opts?.by) return opts.by;
	return opts?.source === "brain" ? "lead" : "unnamed";
}

/** Parking must not re-arm finished work or a pending reopen condition. */
function assertTokenMayMove(
	rec: TaskRecord,
	to: TaskStatus,
	token: TokenAuthor,
): void {
	if (rec.status === to) return;
	if (to === "ready" && !token.mayDispatch)
		throw new TokenTaskStateError(
			rec.id,
			"moving a task to ready needs the runs:act scope",
		);
	if (to !== "backlog") return;
	if (["done", "archived", "review"].includes(rec.status))
		throw new TokenTaskStateError(
			rec.id,
			`an API token cannot move a ${rec.status} task back to backlog`,
		);
	if (rec.file.frontmatter.reopen_when.length > 0)
		throw new TokenTaskStateError(
			rec.id,
			"an API token cannot park a task that has a reopen condition",
		);
}

export class HumanInProgressError extends Error {
	constructor(readonly taskId: string) {
		super(
			`${taskId} cannot be moved into In progress; move it to Ready so a run can claim it`,
		);
		this.name = "HumanInProgressError";
	}
}

/**
 * A brain `owns` edit would overlap a task that holds its files right now,
 * found under the claim lock. `ownsOverlaps` names them so the refusal can
 * say what to depend on.
 */
export class OwnsOverlapError extends Error {
	readonly code = "owns_overlap";
	constructor(
		readonly taskId: string,
		readonly overlaps: { id: string; patterns: [string, string][] }[],
	) {
		super(
			`${taskId}: owns would overlap ${overlaps.map((o) => o.id).join(", ")} (running)`,
		);
		this.name = "OwnsOverlapError";
	}
}

/** A batch of new tasks that cannot be written as asked (a cycle, a repeated ref). */
export class BatchRefusedError extends Error {
	constructor(
		readonly code: "duplicate_ref" | "dependency_cycle" | "hierarchy_cycle",
		message: string,
	) {
		super(message);
		this.name = "BatchRefusedError";
	}
}

/** A Draft with an open clarification has a durable continuation in flight;
 * editing its spec would make the saved questions refer to a different prompt. */
export class DraftAwaitingAnswersError extends Error {
	constructor(readonly taskId: string) {
		super(
			`${taskId} is waiting for clarification answers; continue or archive the draft before editing it`,
		);
		this.name = "DraftAwaitingAnswersError";
	}
}

/** A claim is live while its lease has not lapsed (the freshness rule
 * `expireStaleLeases` uses). */
function isClaimLive(rec: TaskRecord, now: number): boolean {
	return (
		rec.state.claimedByGroupId !== null &&
		rec.state.leaseExpiresAt !== null &&
		rec.state.leaseExpiresAt >= now
	);
}

const eqJson = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);

/**
 * Parked: nothing moves the task to ready except a human or its
 * `reopen_when`. An automatic backlog task is not parked; the DoR gate
 * (`promoteReady`) already moves it.
 */
function isParked(rec: TaskRecord): boolean {
	return (
		rec.status === "blocked" ||
		(rec.status === "backlog" && rec.file.frontmatter.ready_mode === "manual")
	);
}

type RunCondition = Extract<ReopenCondition, { run: string }>;

function isRunCondition(c: ReopenCondition): c is RunCondition {
	return "run" in c;
}

/** One condition, as the audit reason names it. */
export function describeReopenCondition(c: ReopenCondition): string {
	return isRunCondition(c)
		? `\`${c.run}\` exited ${c.expect_exit}`
		: `${c.task_done} is done`;
}

/** A parked task whose `task_done` conditions hold, waiting on commands only. */
export interface ReopenCommandCandidate {
	id: string;
	/** The whole `reopen_when` as read, handed back to `reopen()` unchanged. */
	conditions: ReopenCondition[];
	commands: RunCondition[];
}

/** Who put the task on the board: an API token is never read as a person. */
function sourceOf(fm: {
	source: TaskSource;
	created_by?: string | null;
}): TaskSource {
	return fm.created_by?.startsWith("token:") ? "token" : fm.source;
}

/** Project a stored record into the row shape the daemon reads everywhere. */
export function toRow(
	rec: TaskRecord,
	workflow: { waitingForAnswers?: boolean } = {},
): TaskWithRefs {
	const fm = rec.file.frontmatter;
	const created = fm.created ? new Date(fm.created) : new Date(0);
	return {
		id: rec.id,
		num: rec.num,
		title: fm.title,
		type: fm.type,
		priority: fm.priority,
		size: fm.size,
		labels: fm.labels,
		spikeTimebox: fm.spike_timebox,
		requiresResources: fm.requires_resources,
		executionTarget: fm.execution_target,
		localStagingResources: fm.local_staging_resources,
		workloadSecretGrants: fm.workload_secret_grants,
		requireReview: fm.require_review,
		owns: fm.owns,
		modelTier: fm.model_tier,
		provider: fm.provider ?? null,
		model: fm.model ?? null,
		discoveredFrom: fm.discovered_from,
		discoveryKey: fm.discovery_key ?? null,
		createdBy: fm.created_by ?? null,
		editedBy: fm.edited_by ?? null,
		tokenAuthoredBy: rec.state.tokenAuthoredBy ?? null,
		supersededBy: fm.superseded_by ?? null,
		reopenWhen: fm.reopen_when,
		body: rec.file.body,
		verification: rec.file.frontmatter.verification,
		contentRev: fm.rev ?? 1,
		status: rec.status,
		statusChangedAt: new Date(rec.state.statusChangedAt ?? created.getTime()),
		blockedReason: fm.blocked_reason,
		draftPrompt: fm.draft_prompt,
		afterExpansion: fm.after_expansion,
		readyMode: fm.ready_mode,
		draftPhase:
			rec.status !== "draft"
				? null
				: rec.state.claimedByGroupId !== null
					? "expanding"
					: workflow.waitingForAnswers
						? "waiting_for_answers"
						: rec.state.draftExhausted
							? "failed"
							: rec.state.draftAttempts > 0
								? "retrying"
								: "queued",
		draftAttempts: rec.state.draftAttempts,
		attemptCount: rec.state.attemptCount,
		stallCount: rec.state.stallCount,
		resumeCount: rec.state.resumeCount,
		reviewRound: rec.state.reviewRound ?? 0,
		preservedWorkspace: rec.state.preservedWorkspace,
		preservedBranch: rec.state.preservedBranch,
		claimedByRunId: rec.state.leadRunId ?? rec.state.claimedByGroupId,
		claimedByGroupId: rec.state.claimedByGroupId,
		claimedAt: rec.state.claimedAt ? new Date(rec.state.claimedAt) : null,
		leaseExpiresAt: rec.state.leaseExpiresAt
			? new Date(rec.state.leaseExpiresAt)
			: null,
		parentId: fm.parent,
		splitFromId: fm.split_from,
		lifetimeDefId: fm.lifetime_def,
		source: sourceOf(fm),
		createdAt: created,
		updatedAt: new Date(rec.state.updatedAt ?? created.getTime()),
		dependsOn: fm.depends_on,
		criteria: rec.file.criteria,
	};
}

/** Reason prefix (and review cause) for a merged task a board rule kept from `done`. */
export const RULE_VIOLATION_CAUSE = "rule_violation";

export class TaskService {
	readonly store: TaskStore;
	private readonly handle: ProjectDbHandle;
	private readonly bus: EventBus;
	private readonly log: Logger;

	/** Set by boot: told when the board changed, so it can be committed. */
	onBoardChanged: (() => void) | null = null;
	/** Set by boot: whether the board's branch is checked out. Absent = true. */
	onBoardBranch: (() => Promise<boolean>) | null = null;
	/** Set by boot: quick capture runs the expansion worker immediately instead
	 * of waiting for the maintenance cadence. */
	onDraftCaptured: (() => void) | null = null;
	/**
	 * Set by boot: told when the board stopped (or resumed) being believable, so
	 * the committer can refuse and the scheduler can hold dispatch.
	 */
	onBoardSuspended: ((suspended: boolean) => void) | null = null;
	/** Set by boot (`LifecycleService`): refuses a human close over unmerged
	 *  work. Absent (tests, no git) = no branch guard. */
	closeGuard: Pick<LifecycleService, "unmergedBranch" | "discardRun"> | null =
		null;
	/** Set by boot: told the cards of each board read, for what is said once
	 *  about the cards a project already had (`lead-commands.ts`). */
	onBoardRead:
		| ((
				cards: readonly {
					id: string;
					verification: VerificationPlan | null;
				}[],
		  ) => Promise<void>)
		| null = null;
	/** Set by boot (the merge queue): withdrawing a task's work cancels its
	 *  merge job. Absent (no queue) = there is nothing to cancel. */
	mergeGuard: Pick<
		MergeQueue,
		| "gate"
		| "cancelForTask"
		| "cancelForRun"
		| "recheckTask"
		| "reconcile"
		| "settleLanded"
		| "assertNotLanded"
		| "openTaskIds"
		| "taskCreated"
		| "taskRemoved"
		| "taskBaseline"
		| "taskChecksSeen"
		| "taskChecksChanged"
		| "retireTaskCheck"
		| "contentChanged"
		| "checksRetired"
	> | null = null;
	private suspended = false;

	/** Cards the board cannot read (`TaskStore.unreadableCards`). */
	unreadableCards(): { id: string; file: string }[] {
		return this.store.unreadableCards();
	}

	/** True while the circuit breaker holds the index at its last good state. */
	get isBoardSuspended(): boolean {
		return this.suspended;
	}

	/** Whether the files on disk are the board this server believes. */
	async isBoardTrusted(): Promise<boolean> {
		return !this.suspended && ((await this.onBoardBranch?.()) ?? true);
	}

	/**
	 * MFW-48: the project's standard checks are what an unannotated task is
	 * verified against, so a merge is never decided on an exit code alone.
	 * Resolved per call rather than written into the task file, so tightening
	 * them covers every task that has none. Only the source is kept, never what
	 * it returned.
	 */
	private readonly saved: SavedChecks;
	private readonly boardDir: string;
	/** Follows every card this service writes; the merge queue shares it. */
	readonly cardLedger: CardLedger;
	/** The checks the owner stopped requiring. */
	readonly stoppedChecks: StoppedChecks;

	constructor(opts: {
		handle: ProjectDbHandle;
		bus: EventBus;
		/** The board folder (`board.yaml`, `tasks/`, `templates/`). */
		boardDir: string;
		/** The daemon's directory: sidecars, locks and counters. */
		stateDir: string;
		config: BoardConfig;
		taskKey: string;
		log: Logger;
		checks: SavedChecks;
	}) {
		this.saved = opts.checks;
		this.handle = opts.handle;
		this.bus = opts.bus;
		this.log = opts.log;
		this.boardDir = opts.boardDir;
		this.cardLedger = new CardLedger(opts.handle, (path) =>
			this.refuseCardWriteWhileLanding(path),
		);
		this.stoppedChecks = new StoppedChecks(opts.handle);
		this.store = new TaskStore({
			aroundWrite: this.cardLedger.aroundWrite,
			boardDir: opts.boardDir,
			stateDir: opts.stateDir,
			config: opts.config,
			taskKey: opts.taskKey,
			log: opts.log,
		});
	}

	/**
	 * The one place every rewrite of a card passes (`CardLedger`): while a task's
	 * work is landing, only the landing itself may write its card. It refuses
	 * and never waits: it runs under the board's own lock.
	 */
	private refuseCardWriteWhileLanding(path: string): void {
		const gate = this.mergeGuard?.gate;
		for (const id of gate?.landingIds() ?? [])
			if (this.store.get(id)?.path === path) gate?.assertNotLanding(id);
	}

	/**
	 * The checks saved now for a task with these checks of its own: the
	 * project's, then these. A task can strengthen project policy but can never
	 * replace it. Read on every call (`SavedChecks`).
	 */
	savedChecks(
		taskVerification: VerificationPlan | null,
	): Promise<LandingChecks> {
		return this.saved.of(taskVerification);
	}

	/** The project's checks as saved now. */
	savedProjectChecks(): Promise<ProjectChecks> {
		return this.saved.project();
	}

	// ---------- checks the branch has never passed (`unmet-checks.ts`) ----------

	/** What is read about them off the board, as it holds it now. */
	private readonly unmetBoard: UnmetBoard = {
		savedProjectChecks: () => this.saved.project(),
		carried: () => this.carriedChecks(),
	};

	/** The recurring definitions mfw makes tasks from now (`boot.ts`). */
	recurringDefinitions?: () => Promise<RecurringDefinition[]>;

	/** A card's own checks as the host requires them: without those the owner
	 *  stopped requiring while the card could not be read. */
	private ownPlan(rec: TaskRecord): VerificationPlan | null {
		return planWithout(
			rec.file.frontmatter.verification,
			this.stoppedChecks.leftOut(rec.id),
		);
	}

	private row(
		rec: TaskRecord,
		opts?: Parameters<typeof toRow>[1],
	): ReturnType<typeof toRow> {
		return { ...toRow(rec, opts), verification: this.ownPlan(rec) };
	}

	/**
	 * Who carries which checks now, besides the project: every task that is not
	 * archived, by the landing gate's own union (`ownCheckSets`), and every
	 * recurring definition, for what its next task would be held to. It is what
	 * is SHOWN of who holds a check, and what keeps a note about one: nothing
	 * about a red branch is decided from it.
	 */
	async carriedChecks(): Promise<Carried> {
		const unreadable = this.store.unreadableCards().map((c) => c.id);
		const carriers = await ownCheckSets(this.handle.db, [
			...this.store
				.list()
				.filter((r) => r.status !== "archived")
				.map((r) => ({ id: r.id, plan: this.ownPlan(r) })),
			...unreadable.map((id) => ({ id, plan: null })),
		]);
		for (const def of (await this.recurringDefinitions?.()) ?? []) {
			if (!def.live) continue;
			carriers.push({
				id: recurringId(def.kind, def.id),
				title: def.title,
				checks: await this.nextTaskChecks(def),
			});
		}
		return {
			carriers: carriers.filter((c) => c.checks.length > 0),
			unreadable: new Set(unreadable),
		};
	}

	/** What the next task made from a definition would be held to: what it
	 *  lists and what the last one hands on (`lineageOf`), less what it goes
	 *  without by the owner's own word (`StoppedChecks`). */
	private async nextTaskChecks(def: RecurringDefinition): Promise<Check[]> {
		const listed = listedPlan(def.verification);
		const previous = this.previousInstance(def.id);
		const handed =
			this.mergeGuard && previous
				? (
						await recurringSource(
							this.handle,
							def.id,
							listed,
							await this.mergeGuard.taskBaseline(previous),
						)
					).baseline.required
				: [];
		return without(
			distinct([...checksOf(listed), ...handed]),
			this.stoppedChecks.leftOut(
				recurringId(def.kind, def.id),
				new Set(checksOf(listed).map(stopKey)),
			),
		);
	}

	/** The newest task made from a recurring definition, archived or not. */
	private previousInstance(defId: string): string | undefined {
		return this.store
			.list()
			.filter((r) => r.file.frontmatter.lifetime_def === defId)
			.sort((a, b) => b.num - a.num)[0]?.id;
	}

	/** The checks required now that the branch has never passed. */
	unmetChecks(): Promise<Unmet> {
		return unmetNow(this.handle.db, this.unmetBoard);
	}

	/** Note what was just seen failing or passing on the branch. */
	observeChecks(
		now: number,
		saw: { failed?: readonly HeldCheck[]; passed?: readonly Check[] } = {},
	): Promise<void> {
		return observeChecks(this.handle, this.unmetBoard, now, saw);
	}

	/** The card made with this creation key: null when there is none,
	 *  `unreadable` when the card `id` is there and cannot be read. */
	cardCreatedBy(
		key: string,
		id: string | null,
	): TaskWithRefs | "unreadable" | null {
		if (id && this.store.unreadableCards().some((c) => c.id === id))
			return "unreadable";
		const rec = this.store
			.list()
			.find((r) => r.file.frontmatter.created_by === key);
		return rec ? this.row(rec) : null;
	}

	/**
	 * The template for a task type: `<board folder>/templates/<type>.md`, else
	 * `templates/task.md`, else null. Read per call (it is a small file a
	 * human edits by hand, so no cache to invalidate).
	 *
	 * A template goes into prompts, so it is read from inside `templates/` only
	 * (that folder itself may be a link to elsewhere in the board).
	 */
	async templateFor(type: TaskType): Promise<TaskTemplate | null> {
		const board = boardFiles(this.boardDir).as("templates");
		const dir = join(this.boardDir, "templates");
		if (!(await board.statIfPresent(dir))?.isDirectory()) return null;
		const own = await board.narrow(dir, "templates");
		for (const name of [`${type}.md`, "task.md"]) {
			const text = await own.readTextIfPresent(join(dir, name));
			if (text !== null) return parseTaskTemplate(text);
		}
		return null;
	}

	/**
	 * Reads each type's template once, so that one mfw will not read is listed
	 * from the start and not only when a task first needs it.
	 */
	async checkTemplates(): Promise<void> {
		for (const type of ["implementation", "spike", "maintenance"] as const) {
			await this.templateFor(type).catch((err) => {
				this.log.warn({ err }, "a task template could not be read");
			});
		}
	}

	/**
	 * The required sections a task lacks, or null when its template is refused.
	 * A refused template must not take the board's views down: the views carry
	 * on and say so, and the readiness gate holds (it cannot tell that the
	 * required sections are there). `templateFor` itself still refuses.
	 */
	private async missingOr(
		rec: TaskRecord,
		templates: (type: TaskType) => Promise<TaskTemplate | null>,
	): Promise<string[] | null> {
		try {
			return await this.templateMissing(rec, templates);
		} catch (e) {
			if (!isRefusedPath(e)) throw e;
			this.log.warn({ err: e }, "a task template was refused");
			return null;
		}
	}

	private async templateView(
		rec: TaskRecord,
		templates: (type: TaskType) => Promise<TaskTemplate | null>,
	): Promise<{ templateMissing: string[]; templateUnreadable?: true }> {
		const missing = await this.missingOr(rec, templates);
		return missing === null
			? { templateMissing: [], templateUnreadable: true }
			: { templateMissing: missing };
	}

	/**
	 * Pairs of not-yet-landed tasks whose `owns` overlap with no dependency
	 * ordering them: nothing stops both from being dispatched, except the
	 * scheduler's own overlap hold, which then decides the order by priority.
	 */
	ownershipConflicts(): OwnershipConflict[] {
		const open = this.store
			.list()
			.filter((r) => r.status !== "done" && r.status !== "archived");
		return findOwnershipConflicts(
			open.map((r) => ({
				id: r.id,
				owns: r.file.frontmatter.owns,
				dependsOn: r.file.frontmatter.depends_on,
			})),
		);
	}

	// ---------------------------------------------------------------------
	// audit
	// ---------------------------------------------------------------------

	/** Append + publish. The state change already happened on disk. */
	private async emit(...events: MfwEvent[]): Promise<void> {
		if (events.length === 0) return;
		// Every audit event follows a board write, so this is the one place that
		// needs to know the board moved.
		this.onBoardChanged?.();
		let rows: StoredEvent[];
		try {
			rows = await this.handle.withTx(async (tx) => {
				const out: StoredEvent[] = [];
				for (const e of events) out.push(await appendEvent(tx, e));
				return out;
			});
		} catch (e) {
			// The board is already correct; a lost audit line must not fail the call.
			this.log.warn({ err: e }, "could not record task audit event");
			return;
		}
		this.bus.publish(rows);
	}

	// ---------------------------------------------------------------------
	// load / external changes
	// ---------------------------------------------------------------------

	/** Build the index from the board. Called once at attach. */
	async load(): Promise<LoadReport> {
		await this.stoppedChecks.load();
		const report = await this.store.load();
		await this.noteSuspension(report.suspended, report.loaded);
		await this.forgetRemoved(report.changes);
		await this.noteChecksSeen(this.store.list().map((rec) => rec.id));
		// Only of a board mfw believes.
		if (!this.suspended)
			await this.onBoardRead?.(
				this.store.list().map((rec) => ({
					id: rec.id,
					verification: rec.file.frontmatter.verification,
				})),
			);
		for (const q of report.quarantined) {
			await this.emit({
				type: "task.quarantined",
				payload: { file: q.file, reason: q.reason },
			});
		}
		return report;
	}

	/**
	 * A card found with no record of its own (from before this was kept, or
	 * written outside mfw): what it holds when first read is what it must keep.
	 */
	private async noteChecksSeen(ids: readonly string[]): Promise<void> {
		const guard = this.mergeGuard;
		if (!guard || this.suspended) return;
		await eachIsolated(
			ids,
			async (id) => {
				const rec = this.store.get(id);
				if (rec) await guard.taskChecksSeen(id, this.ownPlan(rec));
			},
			this.log,
			"could not record a card's checks",
		);
	}

	/** A card deleted in the files takes its floor with it. */
	private async forgetRemoved(
		changes: readonly Pick<ExternalChange, "kind" | "id">[],
	): Promise<void> {
		const guard = this.mergeGuard;
		if (!guard || this.suspended) return;
		await eachIsolated(
			changes.filter((c) => c.kind === "deleted").map((c) => c.id),
			(id) => guard.taskRemoved(id),
			this.log,
			"could not forget a deleted card's checks",
		);
	}

	/**
	 * Announce a circuit-breaker trip, and its recovery, once each. The board
	 * is re-scanned every couple of seconds and the trip condition persists,
	 * so emitting per scan would flood the log.
	 */
	private async noteSuspension(
		suspicion: BoardSuspicion | undefined,
		loaded: number,
	): Promise<void> {
		const now = suspicion !== undefined;
		if (now === this.suspended) return;
		this.suspended = now;
		this.onBoardSuspended?.(now);
		if (suspicion) {
			const s = suspicion;
			this.log.error(
				{ ...s },
				s.reason === "sentinel"
					? "the board directory has no mfw sentinel, so this checkout does not " +
							"carry the board. Holding the last known board and pausing dispatch " +
							"rather than reporting every task as deleted"
					: "most of the board vanished between two scans; treating this as a " +
							"git operation rather than as deletions. Holding the last known " +
							"board and pausing dispatch",
			);
			// Not through `emit()`: that calls onBoardChanged, and a board nobody
			// believes must not be committed.
			await this.publish({ type: "board.suspended", payload: { ...s } });
		} else {
			this.log.info("the board is back, resuming");
			await this.publish({ type: "board.resumed", payload: { loaded } });
		}
	}

	/** Append + publish without marking the board dirty. */
	private async publish(event: MfwEvent): Promise<void> {
		try {
			const rows = await this.handle.withTx(async (tx) => [
				await appendEvent(tx, event),
			]);
			this.bus.publish(rows);
		} catch (e) {
			this.log.warn({ err: e }, "could not record board event");
		}
	}

	/** Another branch is checked out: its files show nothing of the board. */
	boardNotBelieved(): void {
		this.store.boardNotBelieved();
	}

	/**
	 * Detect and record edits made outside the daemon. Every change is accepted
	 * (the file is the task); the events update the UI and record that a human
	 * did it.
	 */
	async refresh(): Promise<ExternalChange[]> {
		const changes = await this.store.refresh();
		await this.noteSuspension(
			this.store.boardSuspicion ?? undefined,
			this.store.list().length,
		);
		const events: MfwEvent[] = [];
		for (const c of changes) {
			if (c.kind === "created") {
				events.push({
					type: "task.created",
					taskId: c.id,
					payload: { source: "file", title: c.title },
				});
			} else if (c.kind === "deleted") {
				events.push({
					type: "task.deleted",
					taskId: c.id,
					payload: { title: c.title },
				});
			} else if (c.kind === "moved" && c.from && c.to) {
				events.push({
					type: "task.status_changed",
					taskId: c.id,
					payload: { from: c.from, to: c.to, actor: "unattributed" },
				});
			} else if (c.kind === "unreadable") {
				events.push({
					type: "task.quarantined",
					payload: { file: c.file ?? c.id, reason: c.reason ?? "unreadable" },
				});
			} else if (c.kind === "edited") {
				events.push({
					type: "task.edited",
					taskId: c.id,
					payload: {
						source: "file",
						fields: ["file"],
						rev: this.store.get(c.id)?.file.frontmatter.rev ?? 0,
					},
				});
			}
		}
		await this.emit(...events);
		await this.forgetRemoved(changes);
		await this.noteChecksSeen(
			changes.filter((c) => c.kind !== "deleted").map((c) => c.id),
		);
		// A move or delete made in the files withdraws the work as one made here.
		for (const c of changes) {
			const cause: CancelCause | null =
				c.kind === "deleted"
					? "deleted"
					: c.kind === "moved" && c.from !== c.to
						? c.to === "archived"
							? "archived"
							: "moved"
						: null;
			// Both wait out a landing in progress, and ask git first. One that
			// fails here is judged again by the queue; the others go on.
			try {
				if (cause) await this.mergeGuard?.cancelForTask(c.id, cause, "host");
				else if (c.kind === "edited" || c.kind === "unreadable")
					await this.mergeGuard?.recheckTask(c.id);
			} catch (err) {
				this.log.error(
					{ err, taskId: c.id },
					"could not re-check the merge jobs of a changed task",
				);
			}
		}
		// What landed, or stopped half-way, is brought in line on every scan.
		await this.mergeGuard?.reconcile();
		return changes;
	}

	// ---------------------------------------------------------------------
	// create / read
	// ---------------------------------------------------------------------

	async create(
		input: CreateTaskInput,
		opts: { token?: TokenAuthor; by?: ContentAuthor } = {},
	): Promise<TaskWithRefs> {
		// In the document itself, so the task is never on the board unmarked. It
		// is also an idempotency key, so each create needs its own value.
		const createdBy = opts.token
			? `token:${opts.token.id}#${randomUUID()}`
			: input.createdBy;
		const author = authorOf({
			...opts,
			source: input.createdBy?.startsWith("brain:") ? "brain" : undefined,
		});
		// What a definition lists is not the caller's own asking (`lineageOf`).
		if (!input.lifetimeDefId)
			this.refuseStopped(author, checksOf(input.verification));
		const lineage = await this.lineageOf(input, author);
		const spec: CreateInput = {
			title: input.title,
			body: input.body,
			type: input.type,
			priority: input.priority,
			size: input.size,
			labels: input.labels,
			dependsOn: input.dependsOn,
			criteria: criteriaFrom(input.criteria ?? []),
			verification: lineage.plan,
			spikeTimebox: input.spikeTimebox,
			requiresResources: input.requiresResources,
			executionTarget: input.executionTarget,
			localStagingResources: input.localStagingResources,
			workloadSecretGrants: input.workloadSecretGrants,
			requireReview: input.requireReview,
			parentId: input.parentId ?? null,
			splitFromId: input.splitFromId ?? null,
			lifetimeDefId: input.lifetimeDefId ?? null,
			// The board's own vocabulary (its schema declares the values). A
			// token's task is told apart by `created_by` (`sourceOf`).
			// Only a card the owner made through mfw says it is a person's.
			source: input.source ?? (author === "owner" ? "human" : "unattributed"),
			status: input.status,
			draftPrompt: input.draftPrompt ?? null,
			afterExpansion: input.afterExpansion ?? "ready",
			readyMode: input.readyMode ?? "automatic",
			captureId: input.captureId ?? null,
			owns: OwnsSchema.parse(input.owns ?? []),
			modelTier: input.modelTier ?? null,
			provider: input.provider ?? null,
			model: input.model ?? null,
			discoveredFrom: input.discoveredFrom ?? null,
			discoveryKey: input.discoveryKey ?? null,
			reopenWhen: (input.reopenWhen ?? []).map(canonicalReopen),
			...(createdBy ? { createdBy } : {}),
			...(input.id ? { id: input.id } : {}),
		};
		// A new child changes what its parent asks for.
		const created = await this.changingChildren([input.parentId], author, () =>
			this.store.createWithOutcome(spec),
		);
		const { replayed } = created;
		// The owner's checks are accepted as written; nobody else's are. A replay
		// found a card that already has its baseline.
		if (!replayed)
			await this.mergeGuard?.taskCreated(
				created.record.id,
				author,
				created.record.file.frontmatter.verification,
				lineage.inherited,
			);
		if (!replayed && author === "owner")
			await this.stoppedChecks.ownerRequires(checksOf(input.verification));
		if (!replayed && input.lifetimeDefId)
			await noteTemplate(
				this.handle,
				input.lifetimeDefId,
				input.verification ?? null,
			);
		const rec = opts.token
			? ((await this.store.patchState(created.record.id, {
					tokenAuthoredBy: opts.token.id,
				})) ?? created.record)
			: created.record;
		// A replay (the key was already on the board) was announced the first time.
		if (!replayed) {
			await this.emit({
				type: "task.created",
				taskId: rec.id,
				payload: {
					source: sourceOf(rec.file.frontmatter),
					title: rec.file.frontmatter.title,
					...(createdBy ? { createdBy } : {}),
				},
			});
		}
		return this.row(rec);
	}

	/**
	 * What a task being made carries from the ones it is made from: the tasks it
	 * replaces or was split from, the one it is filed under or was found by, and
	 * the previous one of the same recurring definition. The owner writes their
	 * own task as they like; anyone else's keeps every check of its sources, and
	 * only the owner's approval of the new task lets it land by itself.
	 */
	private async lineageOf(
		input: CreateTaskInput,
		author: ContentAuthor,
	): Promise<{ plan: VerificationPlan | null; inherited?: Inherited }> {
		const asked = input.verification ?? null;
		const guard = this.mergeGuard;
		if (author === "owner" || !guard) return { plan: asked };
		const previous = input.lifetimeDefId
			? this.previousInstance(input.lifetimeDefId)
			: undefined;
		// What the definition goes without by the owner's word, its next task
		// does too. This write is where it forgets what its listing changed.
		const place = input.lifetimeDefId
			? recurringId(input.definitionKind ?? "lifetime", input.lifetimeDefId)
			: null;
		if (place)
			await this.stoppedChecks.settle(
				place,
				new Set(checksOf(listedPlan(asked)).map(stopKey)),
			);
		const left = place ? this.stoppedChecks.leftOut(place) : new Set<string>();
		const own = planWithout(asked, left);
		const ids = new Set(
			[
				...(input.derivedFrom ?? []),
				input.splitFromId,
				input.parentId,
				input.discoveredFrom,
			].filter((id): id is string => !!id),
		);
		const sources: LineageSource[] = [];
		for (const id of ids) {
			const source = this.store.get(id);
			sources.push({
				plan: source ? this.ownPlan(source) : null,
				baseline: await guard.taskBaseline(id),
			});
		}
		// The one before in a recurring definition hands on less than any other.
		if (input.lifetimeDefId && previous) {
			const handed = await recurringSource(
				this.handle,
				input.lifetimeDefId,
				asked,
				await guard.taskBaseline(previous),
			);
			handed.baseline.required = without(handed.baseline.required, left);
			sources.push(handed);
		}
		return inheritedChecks(own, sources);
	}

	/**
	 * MFW-49: file a raw one-liner as a card instantly, with no LLM round trip.
	 * The text becomes the initial title and body; an expansion pass later
	 * specifies the task, and `draftPrompt` keeps the verbatim text.
	 */
	async captureQuick(
		rawText: string,
		requestId?: string,
		afterExpansion: "backlog" | "ready" = "ready",
		requireReview = false,
		opts: { token?: TokenAuthor; by?: ContentAuthor } = {},
	): Promise<TaskWithRefs> {
		const text = rawText.trim();
		if (text.length === 0) {
			throw new Error("captured text must not be empty");
		}
		if (requestId) {
			const existing = this.store
				.list()
				.find((record) => record.file.frontmatter.capture_id === requestId);
			if (existing) return this.row(existing);
		}
		const task = await this.create(
			{
				title: deriveDraftTitle(text),
				body: text,
				status: "draft",
				draftPrompt: text,
				afterExpansion,
				readyMode: afterExpansion === "backlog" ? "manual" : "automatic",
				requireReview,
				captureId: requestId ?? null,
			},
			opts,
		);
		this.onDraftCaptured?.();
		return task;
	}

	async get(id: string): Promise<TaskWithRefs | null> {
		const rec = this.store.get(id);
		if (!rec) return null;
		const waiting = await this.waitingForAnswersTaskIds();
		return {
			...this.row(rec, { waitingForAnswers: waiting.has(id) }),
			...(await this.templateView(rec, this.templateCache())),
		};
	}

	/**
	 * Titles for many ids from the in-memory index, in one pass and with no
	 * database read: what a list of runs needs for its task column. `get()`
	 * per row costs a query each (`waitingForAnswersTaskIds`), which is the
	 * N+1 a 100-row run list used to pay. Unknown ids are absent.
	 */
	titles(ids: Iterable<string>): Map<string, string> {
		const out = new Map<string, string>();
		for (const id of ids) {
			const rec = this.store.get(id);
			if (rec) out.set(id, rec.file.frontmatter.title);
		}
		return out;
	}

	async list(status?: TaskStatus): Promise<TaskWithRefs[]> {
		const waiting = await this.waitingForAnswersTaskIds();
		const templates = this.templateCache();
		const out: TaskWithRefs[] = [];
		for (const record of this.store.list()) {
			if (status !== undefined && record.status !== status) continue;
			out.push({
				...this.row(record, { waitingForAnswers: waiting.has(record.id) }),
				...(await this.templateView(record, templates)),
			});
		}
		return out;
	}

	// --- slim reads: no bodies, no template files ----------------------------

	/** One page of slim cards in id order, with the total matching the filters. */
	async listPage(query: TaskListQuery): Promise<TaskPage> {
		return listPage(
			this.store.list(),
			query,
			await this.waitingForAnswersTaskIds(),
		);
	}

	/** Epic and group counts by status class, computed from the index. */
	rollup(parent?: string): Rollup {
		return rollup(this.store.list(), parent);
	}

	/** Every open (not done, not archived) card with the dependencies holding it. */
	async nowSet(): Promise<NowSet> {
		return nowSet(this.store.list(), await this.waitingForAnswersTaskIds());
	}

	search(text: string, limit: number): SearchHit[] {
		return searchTasks(this.store.list(), text, limit);
	}

	/** The fields the flow tree reads, from the index with no per-card template or database work. */
	flowInputs(): {
		id: string;
		title: string;
		status: TaskStatus;
		type: TaskType;
		parentId: string | null;
		updatedAt: Date;
		createdAt: Date;
	}[] {
		return this.store.list().map((rec) => {
			const fm = rec.file.frontmatter;
			const created = fm.created ? new Date(fm.created) : new Date(0);
			return {
				id: rec.id,
				title: fm.title,
				status: rec.status,
				type: fm.type,
				parentId: fm.parent,
				updatedAt: new Date(rec.state.updatedAt ?? created.getTime()),
				createdAt: created,
			};
		});
	}

	/**
	 * A per-call template lookup. Scoped to one `list`/`promoteReady` so a
	 * board of fifty tasks reads each template once, while a template edited
	 * by hand is seen on the next call without any invalidation.
	 */
	private templateCache(): (type: TaskType) => Promise<TaskTemplate | null> {
		const cache = new Map<TaskType, Promise<TaskTemplate | null>>();
		return (type) => {
			let hit = cache.get(type);
			if (!hit) {
				hit = this.templateFor(type);
				cache.set(type, hit);
			}
			return hit;
		};
	}

	/** Required template sections the task has not filled in. Epics are
	 * containers for other tasks, not a spec to be written, so never gated. */
	private async templateMissing(
		rec: TaskRecord,
		templates: (type: TaskType) => Promise<TaskTemplate | null>,
	): Promise<string[]> {
		const type = rec.file.frontmatter.type;
		if (type === "epic") return [];
		const template = await templates(type);
		if (!template) return [];
		return missingTemplateSections(template, {
			body: rec.file.body,
			criteriaCount: rec.file.criteria.length,
			hasVerification:
				(rec.file.frontmatter.verification?.checks.length ?? 0) > 0,
		});
	}

	/** Open clarification rows are the durable pause token for Draft expansion
	 * (derived from the clarification/run join, so no second flag can disagree
	 * after a crash). */
	private async waitingForAnswersTaskIds(): Promise<Set<string>> {
		const rows = await this.handle.db
			.select({ taskId: runs.taskId })
			.from(clarifications)
			.innerJoin(runs, eq(runs.id, clarifications.runId))
			.where(and(isNull(clarifications.resolvedAt), isNotNull(runs.taskId)));
		return new Set(rows.flatMap((row) => (row.taskId ? [row.taskId] : [])));
	}

	// ---------------------------------------------------------------------
	// delete
	// ---------------------------------------------------------------------

	/**
	 * Refuse destructive operations against a board the daemon does not
	 * currently believe. While the breaker holds, the index is the last good
	 * state and the directory is something else (likely a checkout without the
	 * board), so a delete would report success while the task's file survives on
	 * its own branch.
	 */
	private assertBelievable(what: string): void {
		if (!this.suspended) return;
		throw new Error(
			`the board is suspended (see board.suspended), refusing to ${what} a ` +
				"board the server does not currently believe. Restore the checkout " +
				"first, then try again.",
		);
	}

	/**
	 * Delete one task: its markdown file and its sidecar state, nothing else.
	 * A live owner must be stopped first, since deleting underneath it discards
	 * the task identity its result and finalizer are correlated with.
	 */
	async remove(id: string, by: ContentAuthor = "unnamed"): Promise<boolean> {
		const parent = this.store.get(id)?.file.frontmatter.parent;
		return this.withdrawing(id, async () => {
			await this.refuseIfJustLanded(id);
			const removed = await this.changingChildren([parent], by, () =>
				this.removeChecked(id),
			);
			if (removed) await this.mergeGuard?.cancelForTask(id, "deleted", "human");
			return removed;
		});
	}

	private async removeChecked(id: string): Promise<boolean> {
		this.assertBelievable("delete a task from");
		const rec = this.store.get(id);
		if (!rec) return false;
		if (isClaimLive(rec, Date.now()) && rec.state.claimedByGroupId) {
			throw new TaskClaimedError(
				id,
				rec.state.leadRunId ?? rec.state.claimedByGroupId,
			);
		}
		const title = rec.file.frontmatter.title;
		const removed = await this.store.remove(id);
		if (!removed) return false;
		await this.mergeGuard?.taskRemoved(id);
		await this.emit({
			type: "task.deleted",
			taskId: id,
			payload: { title },
		});
		return true;
	}

	// ---------------------------------------------------------------------
	// board authority for the brain (design §2.3)
	//
	// Every write here is idempotent on what is already on disk, so replaying
	// an accepted action after a crash finishes it instead of repeating it:
	// creates by `created_by`, edits by `edited_by`, moves and reparents by
	// the value already being the target.
	// ---------------------------------------------------------------------

	/**
	 * Create several tasks, all or none. Tasks may name each other by `ref`
	 * (see `tasks/batch.ts`); a cycle through the batch writes nothing. Each
	 * task is written with `created_by: brain:<actionId>#<index>`, so a replay
	 * finds the tasks a crashed attempt already wrote instead of writing them
	 * again. A refusal mid-way (a board rule gate, a hierarchy rule) removes
	 * what this call wrote, then rethrows.
	 */
	async createBatch(
		specs: (CreateTaskInput & { ref?: string })[],
		by: { actionId: string },
		hooks: { afterWrite?: (index: number) => Promise<void> | void } = {},
	): Promise<TaskWithRefs[]> {
		this.assertBelievable("create tasks on");
		const ordered = orderBatch(
			specs.map((s) => ({
				ref: s.ref,
				parent: s.parentId ?? null,
				dependsOn: s.dependsOn ?? [],
			})),
		);
		if (!ordered.ok) throw new BatchRefusedError(ordered.code, ordered.message);
		const idByRef = new Map<string, string>();
		const out: TaskWithRefs[] = new Array(specs.length);
		const written: string[] = [];
		for (const i of ordered.order) {
			const spec = specs[i] as CreateTaskInput & { ref?: string };
			const key = `brain:${by.actionId}#${i}`;
			let row: TaskWithRefs;
			try {
				const { ref: _ref, ...input } = spec;
				row = await this.create({
					...input,
					source: input.source ?? "planner",
					createdBy: key,
					parentId: input.parentId
						? (idByRef.get(input.parentId) ?? input.parentId)
						: (input.parentId ?? null),
					dependsOn: (input.dependsOn ?? []).map((d) => idByRef.get(d) ?? d),
				});
			} catch (e) {
				for (const id of written.reverse()) {
					await this.remove(id).catch((err) => {
						this.log.warn(
							{ err, id },
							"batch rollback could not remove a task",
						);
					});
				}
				throw e;
			}
			written.push(row.id);
			out[i] = row;
			if (spec.ref) idByRef.set(spec.ref, row.id);
			await hooks.afterWrite?.(i);
		}
		return out;
	}

	/**
	 * Edit a task for the brain. `baseRev` is the rev the brain read; a task
	 * that moved on since throws `ConflictError` (`stale_rev`). A change to
	 * `owns` on a task that holds its files is re-checked against every other
	 * task that holds theirs, under the claim lock: the claim lock is what
	 * `claim()` holds, so no overlapping claim can land between the check and
	 * the write.
	 */
	async editByBrain(
		id: string,
		change: EditTaskPatch | ((cur: TaskWithRefs) => EditTaskPatch),
		opts: { baseRev: number; actionId: string },
		hooks: { beforeOwnsRecheck?: () => Promise<void> | void } = {},
	): Promise<TaskWithRefs> {
		this.assertBelievable("edit a task on");
		const by = `brain:${opts.actionId}`;
		const cur = this.store.get(id);
		if (!cur) throw new Error(`unknown task ${id}`);
		// Replay after a crash: this action's edit is already on the file.
		if (cur.file.frontmatter.edited_by === by) return this.row(cur);
		// After the replay check: an edit made from the stored card is not made from its own result.
		const patch = typeof change === "function" ? change(this.row(cur)) : change;
		const write = () =>
			this.edit(id, patch, {
				baseRev: opts.baseRev,
				source: "brain",
				editedBy: by,
			});
		if (patch.owns === undefined) return write();
		await hooks.beforeOwnsRecheck?.();
		// The task's gate before the claim lock: that is the order everywhere.
		return this.withdrawing(id, () =>
			this.store.withClaimLock(async () => {
				if (await this.store.holdsClaimNow(id)) {
					const overlaps = await this.store.liveOwnsOverlaps(
						id,
						OwnsSchema.parse(patch.owns),
					);
					if (overlaps.length > 0) throw new OwnsOverlapError(id, overlaps);
				}
				return write();
			}),
		);
	}

	/** Move a task under another parent for the brain (board hierarchy rules apply). */
	async reparentByBrain(
		id: string,
		parentId: string | null,
		opts: { baseRev?: number; actionId: string },
	): Promise<TaskWithRefs> {
		this.assertBelievable("reparent a task on");
		return this.reparentAs(id, parentId, {
			...(opts.baseRev !== undefined ? { baseRev: opts.baseRev } : {}),
			editedBy: `brain:${opts.actionId}`,
			source: "brain",
		});
	}

	/** A person's override of a brain reparent: the same write, attributed to them (`human:override-<n>`). */
	async reparentByHuman(
		id: string,
		parentId: string | null,
		opts: { decisionId: number },
	): Promise<TaskWithRefs> {
		this.assertBelievable("reparent a task on");
		return this.reparentAs(id, parentId, {
			editedBy: `human:override-${opts.decisionId}`,
			source: "api",
		});
	}

	private async reparentAs(
		id: string,
		parentId: string | null,
		opts: { baseRev?: number; editedBy: string; source: "api" | "brain" },
	): Promise<TaskWithRefs> {
		const cur = this.store.get(id);
		if (!cur) throw new Error(`unknown task ${id}`);
		if (cur.state.claimedByGroupId !== null || cur.status === "in_progress") {
			throw new TaskClaimedError(
				id,
				cur.state.leadRunId ?? cur.state.claimedByGroupId ?? "unknown",
			);
		}
		try {
			// Both parents' children change; the one writing is the brain, or the
			// owner overriding it.
			const { record, changed } = await this.changingChildren(
				[cur.file.frontmatter.parent, parentId],
				opts.source === "brain" ? "lead" : "owner",
				() =>
					this.store.setParent(id, parentId, {
						...(opts.baseRev !== undefined ? { baseRev: opts.baseRev } : {}),
						editedBy: opts.editedBy,
					}),
			);
			if (changed) {
				await this.touch(id);
				await this.emit({
					type: "task.edited",
					taskId: id,
					payload: {
						source: opts.source,
						fields: ["parent"],
						rev: record.file.frontmatter.rev ?? 1,
					},
				});
			}
			return this.row(this.store.get(id) ?? record);
		} catch (e) {
			throw this.asConflict(e);
		}
	}

	/**
	 * Change a task's status for the brain, through the status map (so a board
	 * with its own columns works) and, for `archived`, behind the same
	 * unmerged-work guard a person meets. Never `done`: only the merge tail
	 * closes a task as done.
	 */
	async setStatusByBrain(
		id: string,
		to: TaskStatus,
		opts: { reason: string; actionId: string },
	): Promise<TaskWithRefs> {
		this.assertBelievable("move a task on");
		if (to === "done" || to === "in_progress") {
			throw new Error(`the brain may not set ${to}`);
		}
		const by = `brain:${opts.actionId}`;
		const run = async (): Promise<TaskWithRefs> => {
			const cur = this.store.get(id);
			if (!cur) throw new Error(`unknown task ${id}`);
			if (cur.status === to && (to !== "blocked" || !opts.reason)) {
				return this.row(cur);
			}
			if (isClaimLive(cur, Date.now()) && cur.state.claimedByGroupId) {
				throw new TaskClaimedError(
					id,
					cur.state.leadRunId ?? cur.state.claimedByGroupId,
				);
			}
			if (to === "backlog" || to === "ready") {
				// The intent a person's move records: a parked backlog task is
				// `manual`, a ready one `automatic`.
				const readyMode = to === "backlog" ? "manual" : "automatic";
				await this.store.update(id, (draft) => {
					if (draft.frontmatter.ready_mode === readyMode) return [];
					draft.frontmatter.ready_mode = readyMode;
					return ["ready_mode"];
				});
			}
			return this.moveChecked(id, to, "brain", opts.reason, by);
		};
		const guard = this.closeGuard;
		return this.withdrawing(id, async () => {
			if (to !== "archived" || !guard) return run();
			return this.store.withClaimLock(async () => {
				// A claim made while this waited for the lock refuses it.
				await this.store.catchUp(id);
				const unmerged = await guard.unmergedBranch(id);
				if (unmerged) throw new TaskUnmergedError(id, unmerged);
				return run();
			});
		});
	}

	/**
	 * Rewrite other tasks' `depends_on`: every id in `from` becomes `to`
	 * (deduplicated). Used when a task is replaced, so nothing waits forever
	 * on an archived original.
	 */
	async rewireDependents(
		from: readonly string[],
		to: readonly string[],
		opts: { actionId: string; skip?: readonly string[] },
	): Promise<string[]> {
		const gone = new Set(from);
		const skip = new Set([...(opts.skip ?? []), ...from]);
		const touched: string[] = [];
		for (const rec of this.store.list()) {
			if (skip.has(rec.id)) continue;
			const deps = rec.file.frontmatter.depends_on;
			if (!deps.some((d) => gone.has(d))) continue;
			const next = sortIds([
				...new Set([...deps.filter((d) => !gone.has(d)), ...to]),
			]);
			await this.edit(
				rec.id,
				{ dependsOn: next },
				{ source: "brain", editedBy: `brain:${opts.actionId}` },
			);
			touched.push(rec.id);
		}
		return touched;
	}

	/**
	 * Split one task into children. The children are written first (all or
	 * none, `split_from` set, parented under the original when it stays as an
	 * epic); then the original is archived or becomes the parked epic, and
	 * whatever depended on it depends on the children instead.
	 */
	async splitByBrain(
		id: string,
		into: (CreateTaskInput & { ref?: string })[],
		keep: "archive" | "epic",
		by: { actionId: string },
		hooks: { afterWrite?: (index: number) => Promise<void> | void } = {},
	): Promise<{ children: TaskWithRefs[]; original: TaskWithRefs }> {
		const original = this.store.get(id);
		if (!original) throw new Error(`unknown task ${id}`);
		// Held for the whole split, so it is refused as one while the task lands.
		return this.withdrawing(id, () =>
			this.splitHeld(original, into, keep, by, hooks),
		);
	}

	private async splitHeld(
		original: TaskRecord,
		into: (CreateTaskInput & { ref?: string })[],
		keep: "archive" | "epic",
		by: { actionId: string },
		hooks: { afterWrite?: (index: number) => Promise<void> | void },
	): Promise<{ children: TaskWithRefs[]; original: TaskWithRefs }> {
		const { id } = original;
		const children = await this.createBatch(
			into.map((c) => ({
				...c,
				source: "split" as const,
				splitFromId: id,
				// A child with no parent of its own sits under the epic.
				...(keep === "epic" && !c.parentId ? { parentId: id } : {}),
			})),
			by,
			hooks,
		);
		const stamp = `brain:${by.actionId}`;
		// Splitting a task changes what it asks for, whatever the split leaves on
		// its card: children filed elsewhere, or an epic that stays an epic.
		await this.mergeGuard?.cancelForTask(id, "changed_by_lead", "brain");
		if (keep === "epic") {
			if (original.file.frontmatter.type !== "epic") {
				await this.edit(
					id,
					{ type: "epic", owns: [] },
					{ source: "brain", editedBy: stamp },
				);
			}
			if (original.status === "ready") {
				await this.setStatusByBrain(id, "backlog", {
					reason: `split into ${children.map((c) => c.id).join(", ")}`,
					actionId: by.actionId,
				});
			}
		} else {
			await this.setStatusByBrain(id, "archived", {
				reason: `split into ${children.map((c) => c.id).join(", ")}`,
				actionId: by.actionId,
			});
		}
		await this.rewireDependents(
			[id],
			children.map((c) => c.id),
			{ actionId: by.actionId, skip: children.map((c) => c.id) },
		);
		const now = this.store.get(id);
		return { children, original: now ? this.row(now) : this.row(original) };
	}

	/**
	 * Merge tasks into one new task; the originals are archived with
	 * `superseded_by`, and whatever depended on them depends on the merged
	 * task. The merged task inherits what the `into` block leaves unsaid from
	 * the originals: their dependencies (minus each other), file scopes,
	 * labels, the highest priority and the largest size.
	 */
	async mergeByBrain(
		ids: string[],
		into: {
			title: string;
			body?: string;
			owns?: string[];
			verification?: VerificationPlan | null;
			criteria?: CriterionInput[];
		},
		by: { actionId: string },
		hooks: { afterWrite?: (index: number) => Promise<void> | void } = {},
	): Promise<{ merged: TaskWithRefs; archived: string[] }> {
		const recs = ids.map((id) => {
			const r = this.store.get(id);
			if (!r) throw new Error(`unknown task ${id}`);
			return r;
		});
		// Every original is held for the whole merge.
		return ids.reduceRight(
			(inner, id) => () => this.withdrawing(id, inner),
			() => this.mergeHeld(recs, ids, into, by, hooks),
		)();
	}

	private async mergeHeld(
		recs: TaskRecord[],
		ids: string[],
		into: Parameters<TaskService["mergeByBrain"]>[1],
		by: { actionId: string },
		hooks: { afterWrite?: (index: number) => Promise<void> | void },
	): Promise<{ merged: TaskWithRefs; archived: string[] }> {
		const first = recs[0] as TaskRecord;
		const inSet = new Set(ids);
		const PRIORITY = ["critical", "high", "medium", "low"] as const;
		const SIZES = ["xs", "s", "m", "l", "xl"] as const;
		const priority =
			PRIORITY.find((p) =>
				recs.some((r) => r.file.frontmatter.priority === p),
			) ?? "medium";
		const sizes = recs
			.map((r) => r.file.frontmatter.size)
			.filter((x): x is TaskSize => x !== null);
		const size =
			[...SIZES].reverse().find((z) => sizes.includes(z as TaskSize)) ?? null;
		const owns = into.owns ?? [
			...new Set(recs.flatMap((r) => r.file.frontmatter.owns)),
		];
		const [merged] = await this.createBatch(
			[
				{
					title: into.title,
					body:
						into.body ??
						recs
							.map((r) => r.file.body)
							.filter(Boolean)
							.join("\n\n"),
					type: first.file.frontmatter.type,
					priority,
					size: size as TaskSize | null,
					labels: [...new Set(recs.flatMap((r) => r.file.frontmatter.labels))],
					dependsOn: sortIds([
						...new Set(
							recs
								.flatMap((r) => r.file.frontmatter.depends_on)
								.filter((d) => !inSet.has(d)),
						),
					]),
					owns,
					verification: into.verification ?? null,
					...(into.criteria ? { criteria: into.criteria } : {}),
					parentId: first.file.frontmatter.parent,
					requireReview: recs.some((r) => r.file.frontmatter.require_review),
					executionTarget: first.file.frontmatter.execution_target,
					status: "backlog",
					readyMode: "automatic",
					source: "planner",
					// Every original's checks come with it, not the first one's alone.
					derivedFrom: ids,
				},
			],
			by,
			hooks,
		);
		const stamp = `brain:${by.actionId}`;
		for (const r of recs) {
			if (this.store.declaresField("superseded_by")) {
				await this.store.update(r.id, (draft) => {
					if (draft.frontmatter.superseded_by === (merged as TaskWithRefs).id) {
						return [];
					}
					draft.frontmatter.superseded_by = (merged as TaskWithRefs).id;
					draft.frontmatter.edited_by = stamp;
					return ["superseded_by"];
				});
			}
			await this.setStatusByBrain(r.id, "archived", {
				reason: `merged into ${(merged as TaskWithRefs).id}`,
				actionId: by.actionId,
			});
		}
		await this.rewireDependents(ids, [(merged as TaskWithRefs).id], {
			actionId: by.actionId,
			skip: [(merged as TaskWithRefs).id],
		});
		return { merged: merged as TaskWithRefs, archived: ids };
	}

	// ---------------------------------------------------------------------
	// spec and attachments (the optional parts of a task directory)
	// ---------------------------------------------------------------------

	/** The task's `spec.md`, or an empty doc if it has none. Null: no such task. */
	async getSpec(id: string): Promise<SpecDoc | null> {
		const rec = this.store.get(id);
		return rec ? readSpec(boardFiles(this.boardDir), dirname(rec.path)) : null;
	}

	/**
	 * Save the spec. `baseHash` is what the caller last read; a stale one throws
	 * `SpecConflictError` rather than overwriting. A blank body deletes the file,
	 * so "no spec" stays a real state and not an empty file.
	 */
	async setSpec(
		id: string,
		body: string,
		baseHash?: string,
		by: ContentAuthor = "unnamed",
	): Promise<SpecDoc | null> {
		this.assertBelievable("edit a task on");
		const saved = await this.changingContent(id, by, () =>
			this.store.withTaskDir(id, async (dir) => {
				const board = boardFiles(this.boardDir);
				const doc = await writeSpec(board, dir, body, baseHash);
				if (doc === null) {
					throw new SpecConflictError(id, await readSpec(board, dir));
				}
				return doc;
			}),
		);
		if (saved === null) return null;
		await this.emitExtrasEdit(id, "spec");
		return saved;
	}

	async listTaskAttachments(id: string): Promise<AttachmentInfo[] | null> {
		const rec = this.store.get(id);
		return rec
			? listAttachments(boardFiles(this.boardDir), dirname(rec.path))
			: null;
	}

	async addAttachment(
		id: string,
		name: string,
		bytes: Uint8Array,
	): Promise<AttachmentInfo | null> {
		this.assertBelievable("edit a task on");
		const info = await this.withdrawing(id, () =>
			this.store.withTaskDir(id, (dir) =>
				putAttachment(boardFiles(this.boardDir), dir, name, bytes),
			),
		);
		if (info === null) return null;
		await this.emitExtrasEdit(id, "attachments");
		return info;
	}

	async getAttachment(id: string, name: string): Promise<Buffer | null> {
		const rec = this.store.get(id);
		return rec
			? readAttachment(boardFiles(this.boardDir), dirname(rec.path), name)
			: null;
	}

	async removeAttachment(id: string, name: string): Promise<boolean> {
		this.assertBelievable("edit a task on");
		const removed = await this.withdrawing(id, () =>
			this.store.withTaskDir(id, (dir) =>
				deleteAttachment(boardFiles(this.boardDir), dir, name),
			),
		);
		if (!removed) return false;
		await this.emitExtrasEdit(id, "attachments");
		return true;
	}

	private async emitExtrasEdit(
		id: string,
		field: "spec" | "attachments",
	): Promise<void> {
		const rec = this.store.get(id);
		await this.emit({
			type: "task.edited",
			taskId: id,
			payload: {
				source: "api",
				fields: [field],
				rev: rec?.file.frontmatter.rev ?? 1,
			},
		});
	}

	/**
	 * Delete the whole board. Refused while the circuit breaker holds the index
	 * at its last good state. The wipe is a declared operation the store
	 * recognises, not a breaker exemption (see `TaskStore.wipe`).
	 */
	async wipe(): Promise<{ deleted: string[] }> {
		// Every task with a job that could land is held for the whole wipe.
		const queued = (await this.mergeGuard?.openTaskIds()) ?? [];
		const held = queued.reduce(
			(inner, id) => () => this.withdrawing(id, inner),
			() => this.wipeHeld(),
		);
		const result = await held();
		return result;
	}

	private async wipeHeld(): Promise<{ deleted: string[] }> {
		this.assertBelievable("wipe");
		const titles = new Map(
			this.store.list().map((r) => [r.id, r.file.frontmatter.title]),
		);
		const deleted = await this.store.wipe();
		for (const id of deleted) {
			await this.mergeGuard?.taskRemoved(id);
			await this.mergeGuard?.cancelForTask(id, "deleted", "human");
		}
		await this.emit(
			...deleted.map(
				(id): MfwEvent => ({
					type: "task.deleted",
					taskId: id,
					payload: { title: titles.get(id) ?? id },
				}),
			),
		);
		return { deleted };
	}

	// ---------------------------------------------------------------------
	// edit
	// ---------------------------------------------------------------------

	async edit(
		id: string,
		patch: EditTaskPatch,
		opts?: {
			baseRev?: number;
			source?: "api" | "file" | "brain";
			/** The brain action making the edit (`brain:<actionId>`), stamped as `edited_by`. */
			editedBy?: string;
			/** Set when an API token makes this edit. */
			token?: TokenAuthor;
			/** `owner` for the owner's own edit: it keeps an approval to merge. */
			by?: ContentAuthor;
		},
	): Promise<TaskWithRefs> {
		const author = authorOf(opts);
		const written = checksOf(patch.verification);
		this.refuseStopped(author, written);
		// Every edit, whatever it names: what the card asks for before and after
		// says whether an approval is touched, not a list of fields.
		const edited = await this.changingContent(id, author, () =>
			this.editHeld(id, patch, opts),
		);
		if (author === "owner") await this.stoppedChecks.ownerRequires(written);
		return edited;
	}

	// ---------- retiring a check a task and its descendants are held to ----------

	/** The tasks filed under `id`, at any depth. */
	private descendantsOf(id: string): string[] {
		const all = this.store.list();
		const found = new Set([id]);
		for (const parent of found)
			for (const rec of all)
				if (rec.file.frontmatter.parent === parent) found.add(rec.id);
		found.delete(id);
		return sortIds([...found]);
	}

	/** A task's own checks: those on its card and those in its floor. */
	private async ownChecks(id: string): Promise<Check[]> {
		const rec = this.store.get(id);
		if (!rec) return [];
		const floor = (await this.mergeGuard?.taskBaseline(id))?.required ?? [];
		return distinct([...checksOf(this.ownPlan(rec)), ...floor]);
	}

	/**
	 * The checks of a task and of the tasks under it, each once, with how many
	 * of them each one holds: what the owner can retire from here in one action.
	 * The project's checks are not among them. Null: no such task.
	 */
	async heldChecks(id: string): Promise<HeldTaskCheck[] | null> {
		if (!this.store.get(id)) return null;
		const held = new Map<string, HeldTaskCheck>();
		for (const taskId of [id, ...this.descendantsOf(id)]) {
			for (const check of await this.ownChecks(taskId)) {
				const key = checkId(check);
				const entry = held.get(key) ?? heldEntry(check);
				if (taskId === id) entry.here = true;
				else entry.below++;
				held.set(key, entry);
			}
		}
		return [...held.values()];
	}

	/** The checks that do not pass on the branch now and are not the project's
	 *  (the settings' checks editor takes those out), by `checkKey`: those never
	 *  seen passing, and the sweep's regressions. */
	private async failingTaskKeys(): Promise<Set<string>> {
		// With the saved checks unreadable the first cannot be told, and the
		// sweep's own record says which of the others were the project's.
		const unmet = await this.unmetChecks().catch(() => null);
		const project = await this.saved
			.project()
			.then(async (saved) =>
				(await projectCheckSet(this.handle.db, saved)).map(checkKey),
			)
			.catch(() => null);
		const keys = new Set<string>();
		for (const entry of [
			...(unmet?.entries ?? []),
			...(await trackedRegressions(this.handle.db)),
		]) {
			const key = checkKey(entry.check);
			if (project ? !project.includes(key) : !entry.project) keys.add(key);
		}
		return keys;
	}

	/**
	 * Whatever the retiring action is offered for: first every task and
	 * recurring definition that carries a check of its own which does not pass on
	 * the branch, finished or not; then every epic, and every task with tasks
	 * under it, that is held to a check of its own or below. `more` counts those
	 * past the limit.
	 */
	async heldCheckHolders(limit = 40): Promise<HeldCheckHolders> {
		const all = this.store.list();
		const parents = new Set(all.map((r) => r.file.frontmatter.parent));
		const bad = await this.failingTaskKeys();
		const carriers = bad.size > 0 ? (await this.carriedChecks()).carriers : [];
		const failing = new Map(
			carriers
				.filter((c) => c.checks.some((x) => bad.has(checkKey(x))))
				.map((c) => [c.id, c]),
		);
		const tasks = [...failing.keys()].filter((id) => !isDefinition(id));
		const handingDown = all.filter(
			(r) => r.file.frontmatter.type === "epic" || parents.has(r.id),
		);
		const ids = new Set([
			...sortIds(tasks),
			...[...failing.keys()].filter(isDefinition),
			...handingDown.map((r) => r.id),
		]);
		const found: HeldCheckHolders = { holders: [], more: 0 };
		for (const id of ids) {
			const recurring = isDefinition(id);
			const carried = failing.get(id);
			const title = recurring
				? carried?.title
				: this.store.get(id)?.file.frontmatter.title;
			if (title === undefined) continue;
			const mine = new Set(
				carried?.checks.filter((x) => bad.has(checkKey(x))).map(checkId),
			);
			const checks = (
				recurring
					? (carried?.checks ?? []).map((c) => ({
							...heldEntry(c),
							here: true,
						}))
					: ((await this.heldChecks(id)) ?? [])
			).map((c) => (mine.has(c.key) ? { ...c, failing: true } : c));
			if (checks.length === 0) continue;
			if (found.holders.length === limit) found.more++;
			else
				found.holders.push({
					id,
					title,
					checks,
					...(recurring ? { recurring: true } : {}),
				});
		}
		return found;
	}

	/**
	 * The OWNER retires a check from a task and everything under it: it leaves
	 * each card and each floor, so nothing runs it for them or hands it to a new
	 * child. A merge the owner already approved still runs what it was approved
	 * with. Refused as a whole while any of that work is landing. Returns the
	 * tasks that held it.
	 */
	async retireCheck(by: Actor, id: string, key: string): Promise<string[]> {
		// Only the owner lowers a floor.
		requireOwner(by);
		if (isDefinition(id)) return this.retireFromRecurring(id, key);
		const tree = () => [id, ...this.descendantsOf(id)];
		const retire = async (ids: readonly string[]) => {
			// Nothing is written unless every card can be.
			for (const taskId of ids) await this.store.assertReadable(taskId);
			const retired: string[] = [];
			for (const taskId of ids) {
				const check = (await this.ownChecks(taskId)).find(
					(c) => checkId(c) === key,
				);
				if (!check) continue;
				await this.takeOffCard(taskId, new Set([stopKey(check)]));
				await this.mergeGuard?.retireTaskCheck(taskId, stopKey(check));
				retired.push(taskId);
			}
			return retired;
		};
		// One section against landings, for all of the tasks or none of them.
		const gate = this.mergeGuard?.gate;
		const retired = gate
			? await gate.changeAll(tree, retire)
			: await retire(tree());
		if (retired.length > 0) await this.mergeGuard?.checksRetired();
		return retired;
	}

	/** Rewrite a card without these checks, if it has any of them. Only for the
	 *  owner's own taking out: it does not wait for a run. */
	private async takeOffCard(
		id: string,
		keys: ReadonlySet<string>,
	): Promise<void> {
		const rec = this.store.get(id);
		if (!rec) return;
		const written = rec.file.frontmatter.verification;
		// A write of its checks drops what it went without already, too.
		const rest = planWithout(this.ownPlan(rec), keys);
		if (rest === written) return;
		await this.changingContent(id, "owner", () =>
			this.editHeld(id, { verification: rest }, { evenIfClaimed: true }),
		);
	}

	/** The owner's retiring from a recurring definition: the tasks made from it
	 *  from now on go without the check. Tasks already made keep theirs, each
	 *  retired on its own. */
	private async retireFromRecurring(
		id: string,
		key: string,
	): Promise<string[]> {
		const def = (await this.recurringDefinitions?.())?.find(
			(d) => recurringId(d.kind, d.id) === id,
		);
		const check =
			def && (await this.nextTaskChecks(def)).find((c) => checkId(c) === key);
		if (!def || !check) return [];
		await this.stoppedChecks.leaveOut(stopKey(check), [
			{ place: id, listed: lists(def, stopKey(check)) },
		]);
		await this.mergeGuard?.checksRetired();
		return [id];
	}

	// ---------- the owner stops requiring a check (`stopped-checks.ts`) ----------

	/**
	 * Every place on the board and among the definitions that requires the check
	 * `key` names, now. Throws when the saved checks cannot be read.
	 */
	async stopPlaces(key: string): Promise<StopPlaces> {
		const has = (checks: readonly Check[]) =>
			checks.some((c) => stopKey(c) === key);
		const records = this.store.list();
		const held = await ownCheckSets(
			this.handle.db,
			records.map((r) => ({ id: r.id, plan: this.ownPlan(r) })),
		);
		const holding = new Set(held.filter((c) => has(c.checks)).map((c) => c.id));
		const definitions: StopPlaces["definitions"] = [];
		for (const def of (await this.recurringDefinitions?.()) ?? []) {
			if (!def.unreadable && !has(await this.nextTaskChecks(def))) continue;
			definitions.push({
				id: recurringId(def.kind, def.id),
				kind: def.kind,
				defId: def.id,
				title: def.unreadable ? null : def.title,
				// Unread, it may: it goes without the check once it can be read.
				listed: def.unreadable === true || lists(def, key),
			});
		}
		return {
			project: has(
				await projectCheckSet(this.handle.db, await this.saved.project()),
			),
			tasks: records
				.filter((r) => holding.has(r.id))
				.sort((a, b) => a.num - b.num)
				.map((r) => ({
					id: r.id,
					title: r.file.frontmatter.title,
					status: r.status,
				})),
			unreadable: this.store
				.unreadableCards()
				.map(({ id, file }) => ({ id, file: basename(file) }))
				.sort((a, b) => a.file.localeCompare(b.file)),
			definitions,
		};
	}

	/**
	 * The OWNER stops requiring the check `key` names, in every place of the
	 * board and the definitions that has it. The project's checks and the
	 * waiting approvals are the caller's (`MergeQueue.ownerStopsCheck`). The
	 * record comes first, so what a crash leaves is taken out by doing it again.
	 */
	async stopRequiringCheck(by: Actor, key: string): Promise<StopPlaces> {
		requireOwner(by);
		const places = await this.stopPlaces(key);
		const ids = () => places.tasks.map((t) => t.id);
		const take = async (held: readonly string[]) => {
			// Nothing is written unless every card that has to be can be.
			for (const id of held) await this.store.assertReadable(id);
			const unread = places.unreadable.map((u) => u.id);
			await this.stoppedChecks.stop(key, [
				...unread.map((place) => ({ place, listed: false })),
				...places.definitions.map((d) => ({ place: d.id, listed: d.listed })),
			]);
			for (const id of held) await this.takeOffCard(id, new Set([key]));
			// A floor is the host's own record, of a card that cannot be read too.
			for (const id of [...held, ...unread])
				await this.mergeGuard?.retireTaskCheck(id, key);
		};
		const gate = this.mergeGuard?.gate;
		await (gate ? gate.changeAll(ids, take) : take(ids()));
		return places;
	}

	/** A check someone other than the owner writes is not one the owner
	 *  stopped requiring. */
	private refuseStopped(by: ContentAuthor, checks: readonly Check[]): void {
		if (by === "owner") return;
		const stopped = this.stoppedChecks.stoppedAmong(checks);
		if (stopped.length > 0) throw new CheckStoppedError(stopped);
	}

	/** `write` changes which tasks are children of `parents`. */
	private changingChildren<T>(
		parents: readonly (string | null | undefined)[],
		by: ContentAuthor,
		write: () => Promise<T>,
	): Promise<T> {
		// In id order: two moves in opposite directions must not wait on each other.
		return sortIds([...new Set(parents.filter((p) => p != null))]).reduceRight(
			(inner, parent) => () => this.changingContent(parent, by, inner),
			write,
		)();
	}

	/**
	 * A write that may change what a task asks for: one at a time per task, and
	 * refused while its work is landing. The merge queue is told what the write
	 * changed and who made it.
	 */
	private changingContent<T>(
		id: string,
		by: ContentAuthor,
		write: () => Promise<T>,
	): Promise<T> {
		const guard = this.mergeGuard;
		if (!guard) return write();
		return this.withdrawing(id, async () => {
			const before = await this.approvalTask(id);
			try {
				return await write();
			} finally {
				const after = await this.approvalTask(id);
				await guard.contentChanged(
					id,
					by,
					before?.substance ?? null,
					after?.substance ?? null,
				);
				if (before && after)
					await guard.taskChecksChanged(
						id,
						by,
						before.taskPlan,
						after.taskPlan,
					);
			}
		});
	}

	private async editHeld(
		id: string,
		patch: EditTaskPatch,
		opts?: {
			baseRev?: number;
			source?: "api" | "file" | "brain";
			editedBy?: string;
			token?: TokenAuthor;
			/** Only the owner's retiring of a check: it must not wait for a run. */
			evenIfClaimed?: boolean;
		},
	): Promise<TaskWithRefs> {
		const before = opts?.evenIfClaimed
			? this.store.get(id)
			: await this.assertEditable(id, opts?.source);
		const token = opts?.token;
		const rewrites = patch.body !== undefined || patch.title !== undefined;
		let result: { record: TaskRecord; fields: string[] };
		try {
			result = await this.store.update(
				id,
				async (draft, rec) => {
					if (token && rewrites) assertTokenMayRewrite(rec, token);
					const fields = applyPatch(draft, patch);
					const editedBy =
						opts?.editedBy ?? (token ? `token:${token.id}` : undefined);
					if (
						fields.length > 0 &&
						editedBy &&
						this.store.declaresField("edited_by")
					) {
						draft.frontmatter.edited_by = editedBy;
					}
					// Before the write: a crash leaves the task over-marked, never under.
					if (token && fields.length > 0)
						await this.store.patchState(id, { tokenAuthoredBy: token.id });
					if (
						before?.status === "draft" &&
						opts?.source !== "brain" &&
						(patch.body !== undefined || patch.title !== undefined)
					) {
						const prompt = (patch.body || patch.title || "").trim();
						if (prompt && draft.frontmatter.draft_prompt !== prompt) {
							draft.frontmatter.draft_prompt = prompt;
							fields.push("draft_prompt");
						}
					}
					return fields;
				},
				opts?.baseRev === undefined ? {} : { baseRev: opts.baseRev },
			);
		} catch (e) {
			throw this.asConflict(e);
		}
		// A write of the card's checks settles what it went without.
		if (patch.verification !== undefined) await this.stoppedChecks.settle(id);
		if (result.fields.length > 0) {
			await this.touch(id);
			// Editing the captured prompt asks for another expansion pass; reset the
			// counter so a manual re-trigger gets a full budget of attempts.
			if (result.fields.includes("draft_prompt")) {
				await this.store.patchState(id, {
					draftAttempts: 0,
					draftExhausted: false,
				});
			}
			await this.emit({
				type: "task.edited",
				taskId: id,
				payload: {
					source: opts?.source ?? "api",
					fields: result.fields,
					rev: result.record.file.frontmatter.rev ?? 1,
				},
			});
			if (result.fields.includes("draft_prompt")) {
				this.onDraftCaptured?.();
			}
			// `patchState` above returns a fresh record rather than mutating
			// `result.record` in place (unlike the old store) - re-fetch so the
			// response reflects the sidecar changes just made.
			return this.row(this.store.get(id) ?? result.record);
		}
		return this.row(result.record);
	}

	/** A human/API edit must not race a live run or an open clarification. */
	private async assertEditable(
		id: string,
		source: "api" | "file" | "brain" | undefined,
	): Promise<TaskRecord | undefined> {
		const before = this.store.get(id);
		if (
			source !== "brain" &&
			before?.status === "draft" &&
			(await this.waitingForAnswersTaskIds()).has(id)
		) {
			throw new DraftAwaitingAnswersError(id);
		}
		if (
			source !== "brain" &&
			before &&
			isClaimLive(before, Date.now()) &&
			before.state.claimedByGroupId
		) {
			throw new TaskClaimedError(
				id,
				before.state.leadRunId ?? before.state.claimedByGroupId,
			);
		}
		return before;
	}

	/**
	 * One checklist operation on the task's acceptance criteria, re-read and
	 * applied under the document lock, so two concurrent toggles both land
	 * (unlike a whole-list `edit`). Board rules apply: a refused write throws
	 * `RuleViolationError` and writes nothing.
	 */
	async editCriteria(
		id: string,
		op: CriteriaOp,
		opts?: {
			baseRev?: number;
			source?: "api" | "brain";
			token?: TokenAuthor;
			by?: ContentAuthor;
		},
	): Promise<{ task: TaskWithRefs; itemId: string }> {
		// The reviewer's standing covers its tick of a met criterion, no more.
		const named = authorOf(opts);
		const by =
			named === "reviewer" && !(op.op === "set" && op.checked) ? "lead" : named;
		return this.changingContent(id, by, () =>
			this.editCriteriaHeld(id, op, opts),
		);
	}

	private async editCriteriaHeld(
		id: string,
		op: CriteriaOp,
		opts?: { baseRev?: number; source?: "api" | "brain"; token?: TokenAuthor },
	): Promise<{ task: TaskWithRefs; itemId: string }> {
		await this.assertEditable(id, opts?.source);
		const token = opts?.token;
		let itemId = "";
		let result: { record: TaskRecord; fields: string[] };
		try {
			result = await this.store.update(
				id,
				async (draft, rec) => {
					// Criteria count: `promoteReady` accepts a body OR a criterion.
					if (token) assertTokenMayRewrite(rec, token);
					const next = applyCriteriaOp(draft.criteria, op);
					itemId = next.itemId;
					if (eqJson(next.items, draft.criteria)) return [];
					// A passed criterion must keep saying what was actually checked.
					if (
						token &&
						!token.mayDispatch &&
						op.op === "edit" &&
						draft.criteria.some(
							(c, i) => c.checked && next.items[i]?.text !== c.text,
						)
					)
						throw new TokenTaskStateError(
							id,
							"rewording a checked criterion needs the runs:act scope",
						);
					draft.criteria = next.items;
					if (token) {
						if (this.store.declaresField("edited_by"))
							draft.frontmatter.edited_by = `token:${token.id}`;
						await this.store.patchState(id, { tokenAuthoredBy: token.id });
					}
					return ["criteria"];
				},
				opts?.baseRev === undefined ? {} : { baseRev: opts.baseRev },
			);
		} catch (e) {
			throw this.asConflict(e);
		}
		if (result.fields.length > 0) {
			await this.touch(id);
			await this.emit({
				type: "task.edited",
				taskId: id,
				payload: {
					source: opts?.source ?? "api",
					fields: result.fields,
					rev: result.record.file.frontmatter.rev ?? 1,
				},
			});
		}
		return {
			task: this.row(this.store.get(id) ?? result.record),
			itemId,
		};
	}

	/** Translate the store's conflict into the one the API maps to CONFLICT. */
	private asConflict(e: unknown): unknown {
		if (e instanceof TaskConflict) {
			const rec = this.store.get(e.id);
			if (rec) return new ConflictError(this.row(rec));
		}
		return e;
	}

	private async touch(id: string): Promise<void> {
		await this.store.patchState(id, { updatedAt: Date.now() });
	}

	// ---------------------------------------------------------------------
	// status + lease
	// ---------------------------------------------------------------------

	/**
	 * One rename between status folders, plus the audit line.
	 *
	 * A human closing a task (`done`/`archived`) is refused with
	 * `TaskUnmergedError` while its newest branch holds commits the integration
	 * branch lacks, unless `discard` is set, which first saves that run to
	 * `wip/<task>-<run>` and removes it. Other actors (the merge tail, the
	 * finalizer) are exempt: they close tasks whose fate is already decided.
	 */
	async move(
		id: string,
		to: TaskStatus,
		actor: StatusActor,
		reason?: string,
		opts: {
			discard?: boolean;
			token?: TokenAuthor;
			/** Why a merge job of this task is cancelled, when the move itself does not say. */
			withdrawal?: CancelCause;
		} = {},
	): Promise<MovedTask> {
		return this.withdrawing(id, () =>
			this.moveGuarded(id, to, actor, reason, opts),
		);
	}

	/**
	 * Run a change that may withdraw a task's approved work: refused
	 * (`LandingNowError`) while that work is landing, and no landing starts
	 * while it runs.
	 */
	withdrawing<T>(id: string, fn: () => Promise<T>): Promise<T> {
		// A card nobody can read takes no change, and is not "no such task".
		const run = async () => {
			await this.store.assertReadable(id);
			return fn();
		};
		return this.mergeGuard ? this.mergeGuard.gate.change(id, run) : run();
	}

	/**
	 * Before a person (or the brain) takes work back: git is asked, and work it
	 * shows on the target is recorded, closed, and the withdrawal refused.
	 */
	async refuseIfJustLanded(id: string): Promise<void> {
		const landed = await this.mergeGuard?.settleLanded(id);
		if (landed != null) throw new AlreadyLandedError(id, landed);
	}

	/** What a merge job's approval is re-checked against, read from disk, and
	 *  the checks a new approval of it would carry, from the same reading. */
	async approvalTask(id: string) {
		const now = await this.store.statusAndClaimNow(id);
		if (!now) return null;
		const { verification: written, ...task } = now;
		const verification = planWithout(written, this.stoppedChecks.leftOut(id));
		const checks = await this.saved.of(verification);
		return { ...task, checks, taskPlan: verification };
	}

	/** What the board says of `id` for judging a pick or an owner's decision:
	 *  "unknown" while its card cannot be read, or while the board on disk is
	 *  not believed. */
	async pickTask(id: string): Promise<PickTask> {
		if (!(await this.isBoardTrusted())) return "unknown";
		return orUnreadable(this.approvalTask(id));
	}

	private async moveGuarded(
		id: string,
		to: TaskStatus,
		actor: StatusActor,
		reason: string | undefined,
		opts: {
			discard?: boolean;
			token?: TokenAuthor;
			withdrawal?: CancelCause;
		},
	): Promise<MovedTask> {
		if (opts.token && to === "archived" && (await this.dropsAcceptedChecks(id)))
			throw new TokenTaskStateError(
				id,
				"archiving an open task that has checks the owner accepted needs the owner",
			);
		// Closing it as done is what a landing does anyway: nothing to refuse.
		if (
			(isPersonCall(actor) || actor === "brain") &&
			this.store.get(id)?.status !== to
		) {
			if (to === "done") await this.mergeGuard?.settleLanded(id);
			else await this.refuseIfJustLanded(id);
		}
		const guard = this.closeGuard;
		if (!isPersonCall(actor) || (to !== "done" && to !== "archived") || !guard)
			return this.moveChecked(
				id,
				to,
				actor,
				reason,
				undefined,
				opts.token,
				opts.withdrawal,
			);
		const cur = this.store.get(id);
		if (!cur) throw new Error(`unknown task ${id}`);
		if (cur.status === to) return this.row(cur);
		// A live run is the more fundamental refusal (and its remedy differs).
		const liveRun =
			isClaimLive(cur, Date.now()) &&
			(cur.state.leadRunId ?? cur.state.claimedByGroupId);
		if (liveRun) throw new TaskClaimedError(id, liveRun);
		const unmerged = await guard.unmergedBranch(id);
		let keptClone = false;
		if (unmerged) {
			if (!opts.discard) throw new TaskUnmergedError(id, unmerged);
			const discarded = await guard.discardRun(
				unmerged.runId,
				actor,
				`closed as ${to} with discard`,
			);
			keptClone = discarded.unsaved === true;
		}
		// The branch check ran outside any lock: re-check under the claim lock,
		// so a run that claimed the task and committed since cannot be closed over.
		return this.store.withClaimLock(async () => {
			await this.store.catchUp(id);
			const again = await guard.unmergedBranch(id);
			// Work that cannot be read cannot be saved either, so the discard
			// kept its clone: the owner's "discard" of that same run stands.
			const keptByDiscard =
				again?.unreadable !== undefined &&
				opts.discard === true &&
				unmerged?.runId === again.runId;
			if (again && !keptByDiscard) throw new TaskUnmergedError(id, again);
			const moved = await this.moveChecked(
				id,
				to,
				actor,
				reason,
				undefined,
				opts.token,
			);
			return keptClone ? { ...moved, keptClone: true as const } : moved;
		});
	}

	/** Whether putting this task away would be rid of checks the owner
	 *  accepted: it has some, and its work has not landed. */
	async dropsAcceptedChecks(id: string): Promise<boolean> {
		const status = this.store.get(id)?.status;
		if (status === undefined || status === "done" || status === "archived")
			return false;
		const floor = await this.mergeGuard?.taskBaseline(id);
		return !!floor && (floor.unreadable || floor.required.length > 0);
	}

	/** Assert a human may close this task without stranding unmerged work
	 *  (the cancel-and-move path, which bypasses `move`). */
	async assertClosable(id: string, to: TaskStatus): Promise<void> {
		if ((to !== "done" && to !== "archived") || !this.closeGuard) return;
		const unmerged = await this.closeGuard.unmergedBranch(id);
		if (unmerged) throw new TaskUnmergedError(id, unmerged);
	}

	private async moveChecked(
		id: string,
		to: TaskStatus,
		actor: StatusActor,
		reason?: string,
		editedBy?: string,
		token?: TokenAuthor,
		withdrawal?: CancelCause,
	): Promise<TaskWithRefs> {
		const cur = this.store.get(id);
		if (!cur) throw new TaskGoneError(id);
		if (cur.status === to && (to !== "blocked" || !reason))
			return this.row(cur);
		const tokenCheck = token
			? (rec: TaskRecord) => assertTokenMayMove(rec, to, token)
			: undefined;
		tokenCheck?.(cur);
		const person = isPersonCall(actor);
		if (person && to === "in_progress") {
			throw new HumanInProgressError(id);
		}
		// Only people's calls are guarded: the scheduler, verifier and finalizer
		// legitimately move a claimed task through a run's lifecycle.
		if (person && isClaimLive(cur, Date.now())) {
			const runId = cur.state.leadRunId ?? cur.state.claimedByGroupId;
			if (runId) throw new TaskClaimedError(id, runId);
		}
		if (
			person &&
			cur.status === "draft" &&
			(await this.waitingForAnswersTaskIds()).has(id)
		) {
			throw new DraftAwaitingAnswersError(id);
		}
		if (person && to === "draft") {
			throw new DraftStatusError(id, to);
		}
		if (person && cur.status === "draft" && to !== "archived") {
			throw new DraftStatusError(id, to);
		}
		if (person && (to === "backlog" || to === "ready")) {
			const readyMode = to === "backlog" ? "manual" : "automatic";
			const intent = await this.store.update(id, (draft, locked) => {
				tokenCheck?.(locked);
				if (draft.frontmatter.ready_mode === readyMode) return [];
				draft.frontmatter.ready_mode = readyMode;
				return ["ready_mode"];
			});
			if (intent.fields.length > 0) {
				await this.touch(id);
				await this.emit({
					type: "task.edited",
					taskId: id,
					payload: {
						source: "api",
						fields: intent.fields,
						rev: intent.record.file.frontmatter.rev ?? 1,
					},
				});
			}
		}
		const from = cur.status;
		const rec = await this.store.setStatus(
			id,
			to,
			reason ?? null,
			editedBy,
			tokenCheck,
		);
		if (!rec) throw new Error(`unknown task ${id}`);
		// After the write, so a refused move cancels nothing.
		if (from !== to && (isPersonCall(actor) || actor === "brain")) {
			await this.mergeGuard?.cancelForTask(
				id,
				withdrawal ?? (to === "archived" ? "archived" : "moved"),
				actor,
			);
		}
		await this.clearFeedbackOnClose(id, to);
		if (from !== to) {
			await this.emit({
				type: "task.status_changed",
				taskId: id,
				payload: {
					from,
					to,
					actor,
					...(reason !== undefined ? { reason } : {}),
				},
			});
		}
		return this.row(rec);
	}

	/**
	 * Move the exact set of cards the operator saw when confirming a column
	 * action. Each goes through `move()`, so claim protection, Draft ownership,
	 * ready intent and audit events still apply. Cards that changed since render
	 * are skipped.
	 */
	async moveMany(
		ids: string[],
		from: TaskStatus,
		to: TaskStatus,
		actor: StatusActor,
	): Promise<BulkMoveResult> {
		const uniqueIds = [...new Set(ids)];
		const result: BulkMoveResult = { moved: [], skipped: [] };
		for (const id of uniqueIds) {
			const current = this.store.get(id);
			if (!current) {
				result.skipped.push({ id, reason: "missing" });
				continue;
			}
			if (current.status !== from) {
				result.skipped.push({ id, reason: "changed" });
				continue;
			}
			try {
				await this.move(id, to, actor);
				result.moved.push(id);
			} catch (error) {
				if (
					error instanceof LandingNowError ||
					error instanceof AlreadyLandedError
				) {
					result.skipped.push({ id, reason: "landing" });
					continue;
				}
				if (error instanceof TaskUnmergedError) {
					result.skipped.push({ id, reason: "unmerged" });
					continue;
				}
				if (
					error instanceof TaskClaimedError ||
					error instanceof DraftAwaitingAnswersError
				) {
					result.skipped.push({
						id,
						reason:
							error instanceof TaskClaimedError
								? "claimed"
								: "waiting_for_answers",
					});
					continue;
				}
				throw error;
			}
		}
		return result;
	}

	/**
	 * The claim holder a run stands for: its attempt group, else itself (a group
	 * of one is named after its run). An id with no run row is taken as the
	 * holder already, which is how a competing group's own id passes through.
	 */
	async holderOf(runId: string): Promise<string> {
		const [row] = await this.handle.db
			.select({ id: runs.id, groupId: runs.groupId })
			.from(runs)
			.where(eq(runs.id, runId));
		return row ? groupIdOf(row) : runId;
	}

	/**
	 * Transfer the lease to a child run (repair/resume) without a release. A
	 * child of the same group changes no holder: the claim only follows the lead.
	 */
	async moveLease(
		id: string,
		newRunId: string,
		expectedRunId?: string,
	): Promise<void> {
		const next = await this.holderOf(newRunId);
		const expected =
			expectedRunId === undefined
				? undefined
				: await this.holderOf(expectedRunId);
		await this.store.patchState(id, (state) => {
			const held = state.claimedByGroupId;
			if (held === null) return {};
			if (expected !== undefined && held !== expected) return {};
			const lead = next === newRunId ? null : newRunId;
			if (held === next) {
				return (state.leadRunId ?? null) === lead ? {} : { leadRunId: lead };
			}
			return {
				claimedByGroupId: next,
				leadRunId: lead,
				claimedAt: Date.now(),
			};
		});
	}

	/** Whether another live run of `runId`'s group still needs the group's claim. */
	async siblingsLive(runId: string): Promise<boolean> {
		const holder = await this.holderOf(runId);
		const rows = await this.handle.db
			.select({ id: runs.id, state: runs.state })
			.from(runs)
			.where(eq(runs.groupId, holder));
		return rows.some(
			(r) =>
				r.id !== runId &&
				["starting", "running", "ended", "finalizing", "merging"].includes(
					r.state,
				),
		);
	}

	/**
	 * Restore a claim that `release` already cleared, so a retried operation's
	 * own eventual `release` matches by `runId` again (MFW-51: `onParked`
	 * released the claim when the merge job parked). No-op if the task is no
	 * longer unclaimed, so a retry never steals a fresh dispatch's claim.
	 *
	 * `leaseExpiresAt: null` opts out of `expireStaleLeases`: nothing renews a
	 * lease for a merge in flight.
	 */
	async reclaimForRetry(id: string, runId: string): Promise<void> {
		const rec = this.store.get(id);
		if (!rec || rec.state.claimedByGroupId !== null) return;
		const holder = await this.holderOf(runId);
		await this.store.patchState(id, {
			claimedByGroupId: holder,
			leadRunId: holder === runId ? null : runId,
			claimedAt: Date.now(),
			leaseExpiresAt: null,
		});
	}

	/**
	 * Claim a ready task for a run. The compare-and-swap is the rename out of
	 * `ready/` (see `TaskStore.claim`); exactly one caller wins.
	 *
	 * `actor` defaults to `"scheduler"`; a hand-started run (`runs.startTask`,
	 * MFW-35) passes `"human"` so the audit trail can tell them apart.
	 */
	async tryClaim(
		id: string,
		runId: string,
		leaseMs: number,
		actor: StatusActor = "scheduler",
		/** `blocked` only for the run resuming an answered question. */
		from: "ready" | "blocked" = "ready",
		/** `runId` is an attempt group's id; the run to show as its lead. */
		lead?: { leadRunId: string },
	): Promise<boolean> {
		let rec: TaskRecord | null;
		try {
			rec = await this.store.claim(id, runId, leaseMs, from, lead?.leadRunId);
		} catch (error) {
			if (error instanceof TaskOwnershipHeldError) {
				await this.emit({
					type: "task.held_for_resource",
					taskId: id,
					payload: {
						scope: "project",
						code: error.code,
						waitingFor: [...error.waitingFor],
						reason: error.message,
						fix: refusalFix(error.code, error.waitingFor),
					},
				});
			}
			throw error;
		}
		if (!rec) return false;
		// A new run replaces whatever was approved before it.
		await this.mergeGuard?.cancelForTask(
			id,
			"new_run",
			isPersonCall(actor) ? actor : "host",
			{ keepHolder: runId },
		);
		await this.emit(
			{
				type: "task.claimed",
				taskId: id,
				payload: {
					runId: lead?.leadRunId ?? runId,
					...(lead ? { groupId: runId } : {}),
				},
			},
			{
				type: "task.status_changed",
				taskId: id,
				payload: { from, to: "in_progress", actor },
			},
		);
		return true;
	}

	/** Reserve a draft for one expansion run without changing its workflow
	 * state. The claim powers the same edit/move/delete guard as coding work. */
	async tryClaimDraftExpansion(
		id: string,
		runId: string,
		leaseMs: number,
	): Promise<boolean> {
		const claim = await this.store.claimDraftExpansion(id, runId, leaseMs);
		if (!claim) return false;
		if (claim.alreadyOwned) return true;
		await this.emit({
			type: "task.claimed",
			taskId: id,
			payload: { runId, purpose: "draft_expansion" },
		});
		return true;
	}

	/**
	 * Clear the lease and set the status, but only if `runId` still holds the
	 * claim. Idempotent: releasing an already-unclaimed task at the same status
	 * is a no-op. Callers decide from a snapshot, so if the claim has since
	 * moved to another run this returns null and leaves that claim untouched
	 * (see `TaskStore.releaseClaim`).
	 *
	 * Two more stale-snapshot cases also return null:
	 *
	 * - The task no longer exists (deleted while a run had it claimed); there
	 *   is nothing left to release.
	 * - The task's current status is `archived` and the caller wants to move it
	 *   elsewhere. Archiving is a terminal, human-decided disposition (see
	 *   `DraftStatusError` / `clarify.archiveDraft`); without this guard a stale
	 *   run's eventual `release` would resurrect an archived task.
	 */
	async release(
		id: string,
		runId: string | null,
		to: TaskStatus,
		actor: StatusActor,
		reason?: string,
	): Promise<TaskWithRefs | null> {
		const apply = () => this.releaseNow(id, runId, to, actor, reason);
		// A person (or the brain) taking a task from its run withdraws its work;
		// the host's own releases are re-checked when the job comes to land.
		if (!isPersonCall(actor) && actor !== "brain") return apply();
		return this.withdrawing(id, async () => {
			if (to !== "done") await this.refuseIfJustLanded(id);
			const from = this.store.get(id)?.status;
			const released = await apply();
			if (released && from !== to) {
				await this.mergeGuard?.cancelForTask(
					id,
					to === "archived" ? "archived" : "moved",
					actor,
				);
			}
			return released;
		});
	}

	private async releaseNow(
		id: string,
		runId: string | null,
		to: TaskStatus,
		actor: StatusActor,
		reason?: string,
		/** Only the close of a landed task takes a card out of the archive. */
		unarchive = false,
	): Promise<TaskWithRefs | null> {
		const before = this.store.get(id);
		if (!before) return null;
		if (before.status === "archived" && to !== "archived" && !unarchive)
			return null;
		const holder = runId === null ? null : await this.holderOf(runId);
		const result = await this.store.releaseClaim(
			id,
			holder,
			to,
			reason ?? null,
		);
		if (!result) return null;
		const { record: rec, from, releasedRunId } = result;
		await this.clearFeedbackOnClose(id, to);
		const events: MfwEvent[] = [];
		if (releasedRunId) {
			events.push({
				type: "task.claim_released",
				taskId: id,
				payload: {
					runId: releasedRunId,
					purpose: from === "draft" ? "draft_expansion" : "task_run",
					...(reason ? { reason } : {}),
				},
			});
		}
		if (from !== to) {
			events.push({
				type: "task.status_changed",
				taskId: id,
				payload: {
					from,
					to,
					actor,
					...(reason !== undefined ? { reason } : {}),
				},
			});
		}
		if (events.length > 0) await this.emit(...events);
		return this.row(rec);
	}

	/**
	 * Merge tail: the run's branch has already landed, so a board rule that
	 * refuses `done` must not throw (that would strand the run in `merging`
	 * with its task claimed). The task goes to `review`, with the reason
	 * prefixed `rule_violation`, for a human to fix the fields; if a rule
	 * refuses that too, `blocked`; failing both, only the claim is dropped.
	 */
	async releaseMerged(
		id: string,
		runId: string,
	): Promise<{ to: TaskStatus | null; violation: string | null }> {
		const closing = await this.mayCloseAsMerged(id, runId);
		if (!closing) return { to: null, violation: null };
		if (closing.movedFrom !== null) {
			await this.emit({
				type: "merge.moved_while_landing",
				taskId: id,
				runId,
				payload: { from: closing.movedFrom },
			});
		}
		// The work landed: whatever happens to the status, review rounds are spent.
		await this.clearReviewRound(id);
		let violation: string;
		try {
			const rec = await this.releaseNow(
				id,
				runId,
				"done",
				"scheduler",
				"merged",
				true,
			);
			return { to: rec ? "done" : null, violation: null };
		} catch (e) {
			if (!(e instanceof RuleViolationError)) throw e;
			violation = e.message;
		}
		const reason = `${RULE_VIOLATION_CAUSE}: merged, but done was refused: ${violation}`;
		for (const to of ["review", "blocked"] as const) {
			try {
				const rec = await this.release(id, runId, to, "scheduler", reason);
				return { to: rec ? to : null, violation };
			} catch (e) {
				if (!(e instanceof RuleViolationError)) throw e;
			}
		}
		await this.dropClaim(id, runId);
		return { to: null, violation };
	}

	/** Let go of `runId`'s claim alone: the card stays where it is. */
	private async dropClaim(id: string, runId: string): Promise<void> {
		const held = this.store.get(id)?.state.claimedByGroupId;
		if (held && held === (await this.holderOf(runId))) {
			await this.store.patchState(id, {
				claimedByGroupId: null,
				leadRunId: null,
				claimedAt: null,
				leaseExpiresAt: null,
			});
		}
	}

	/**
	 * Hand back what a run that is being closed had claimed. Where the board
	 * refuses `to`, the card goes to review; where it refuses that too, the claim
	 * alone goes. It never throws for a refused move: the run is closed whatever
	 * the board allows, and a closed run keeps no claim. False when the card was
	 * left where it was.
	 */
	async giveBack(
		id: string,
		runId: string,
		to: TaskStatus,
		reason: string,
	): Promise<boolean> {
		for (const status of new Set<TaskStatus>([to, "review"])) {
			try {
				await this.release(id, runId, status, "scheduler", reason);
				return true;
			} catch (err) {
				this.log.warn(
					{ err, taskId: id, runId, to: status },
					"a closed run's task could not be moved",
				);
			}
		}
		await this.dropClaim(id, runId);
		return false;
	}

	/**
	 * Only a job the queue recorded as landed closes a task: one that was
	 * cancelled or never merged keeps the status it was given. Work that is on
	 * the target is landed wherever its card was moved meanwhile, so the task is
	 * closed, naming where it was (`movedFrom`). Two tasks are left alone: one
	 * another run now claims, and one in review for a newer run.
	 */
	private async mayCloseAsMerged(
		id: string,
		runId: string,
	): Promise<{ movedFrom: TaskStatus | null } | null> {
		const [job] = await this.handle.db
			.select({ state: mergeJobs.state, enqueuedAt: mergeJobs.enqueuedAt })
			.from(mergeJobs)
			.where(eq(mergeJobs.runId, runId));
		const task = await this.store.statusAndClaimNow(id);
		const refuse = () => {
			this.log.warn(
				{ taskId: id, runId, job: job?.state ?? null, status: task?.status },
				"not closing a task as merged: its work did not land, or it has moved on",
			);
			return null;
		};
		if (job?.state !== "merged" || !task) return refuse();
		if (task.status === "done") return { movedFrom: null };
		if (task.claimedByGroupId !== null) {
			return task.claimedByGroupId === (await this.holderOf(runId))
				? { movedFrom: null }
				: refuse();
		}
		const [newer] = await this.handle.db
			.select({ id: runs.id })
			.from(runs)
			.where(
				and(
					eq(runs.taskId, id),
					eq(runs.kind, "task"),
					isNotNull(runs.branch),
					gt(runs.startedAt, job.enqueuedAt),
				),
			)
			.limit(1);
		if (newer && task.status === "review") return refuse();
		return { movedFrom: task.status === "review" ? null : task.status };
	}

	/** Extend the lease of whatever task `runId` currently holds. */
	async renewLease(runId: string, leaseMs: number): Promise<boolean> {
		let renewed = false;
		const holder = await this.holderOf(runId);
		await eachIsolated(
			this.store.list(),
			async (rec) => {
				if (rec.state.claimedByGroupId !== holder) return;
				await this.store.patchState(rec.id, {
					leaseExpiresAt: Date.now() + leaseMs,
				});
				renewed = true;
			},
			this.log,
			"could not renew a task's lease",
		);
		return renewed;
	}

	/**
	 * Expired leases, `task.lease_expired`. Only an `in_progress` task goes back
	 * to `ready`; a `draft` keeps its status (its lease is a draft-expansion
	 * claim); any other status (e.g. finished by a CLI transition that never
	 * released the binding) just has the stale lease cleared. Returns task ids.
	 */
	async expireStaleLeases(now = Date.now()): Promise<string[]> {
		const expired: string[] = [];
		const expire = async (rec: TaskRecord): Promise<void> => {
			const runId = rec.state.leadRunId ?? rec.state.claimedByGroupId;
			if (runId === null || rec.state.leaseExpiresAt === null) return;
			if (isClaimLive(rec, now)) return;
			// Its card is the landing's until it is closed; the next pass looks again.
			if (this.mergeGuard?.gate.isLanding(rec.id)) return;
			const [cleanup] = await this.handle.db
				.select({ status: runSteps.status })
				.from(runSteps)
				.where(
					and(eq(runSteps.runId, runId), eq(runSteps.step, "reap_leftovers")),
				);
			if (cleanup && cleanup.status !== "done") return;
			const from = rec.status;
			const to: TaskStatus = from === "in_progress" ? "ready" : from;
			await this.store.patchState(rec.id, {
				claimedByGroupId: null,
				leadRunId: null,
				claimedAt: null,
				leaseExpiresAt: null,
			});
			if (from === "in_progress" || from === "draft") {
				await this.store.setStatus(rec.id, to, null);
			}
			const events: MfwEvent[] = [
				{ type: "task.lease_expired", taskId: rec.id, payload: { runId } },
			];
			if (from !== to) {
				events.push({
					type: "task.status_changed",
					taskId: rec.id,
					payload: {
						from,
						to,
						actor: "watchdog",
						reason: "lease expired",
					},
				});
			}
			await this.emit(...events);
			expired.push(rec.id);
		};
		await eachIsolated(
			this.store.list(),
			expire,
			this.log,
			"could not expire a task's lease",
		);
		return expired;
	}

	// ---------------------------------------------------------------------
	// draft expansion (MFW-49)
	// ---------------------------------------------------------------------

	/**
	 * An expansion run against this draft ended without a usable plan. Below
	 * `maxAttempts` this only bumps the counter (the maintenance sweep retries).
	 * At the cap it stays a failed draft, so an unexpanded capture never becomes
	 * executable work.
	 *
	 * Returns null for a task that is no longer a draft (stale run).
	 */
	async recordDraftExpandFailure(
		id: string,
		maxAttempts: number,
	): Promise<{
		exhausted: boolean;
		attempts: number;
	} | null> {
		const rec = this.store.get(id);
		if (rec?.status !== "draft") return null;
		const attempts = rec.state.draftAttempts + 1;
		const exhausted = attempts >= maxAttempts;
		await this.store.patchState(id, {
			draftAttempts: attempts,
			draftExhausted: exhausted,
		});
		return { exhausted, attempts };
	}

	/**
	 * A plan run tied to this draft parsed at least one task; `entry` (the
	 * first) is applied to this task in place. The subsequent release moves the
	 * same card from `draft` to its recorded destination.
	 *
	 * Project merge checks are not materialised here; an omitted plan inherits
	 * them at verification time.
	 */
	async applyDraftExpansion(
		id: string,
		entry: {
			title: string;
			body?: string | null;
			verification?: VerificationPlan | null;
			criteria?: CriterionInput[];
			owns?: string[];
			modelTier?: ModelTier | null;
		},
	): Promise<TaskWithRefs> {
		// An agent wrote these: never the owner's, whoever asked for the draft.
		return this.changingContent(id, "lead", () => this.expandDraft(id, entry));
	}

	private async expandDraft(
		id: string,
		entry: Parameters<TaskService["applyDraftExpansion"]>[1],
	): Promise<TaskWithRefs> {
		const result = await this.store.update(id, (draft, rec) => {
			if (rec.status !== "draft") {
				throw new Error(`task ${id} is not a draft`);
			}
			const fields: string[] = [];
			// Captured drafts may have explicit human routing edits. Fill only
			// undeclared fields; expansion must not erase those choices.
			if (draft.frontmatter.owns.length === 0 && entry.owns !== undefined) {
				const owns = OwnsSchema.parse(entry.owns);
				if (owns.length > 0) {
					draft.frontmatter.owns = owns;
					fields.push("owns");
				}
			}
			if (draft.frontmatter.model_tier === null && entry.modelTier != null) {
				draft.frontmatter.model_tier = entry.modelTier;
				fields.push("model_tier");
			}
			const title = entry.title.trim();
			if (title.length > 0 && draft.frontmatter.title !== title) {
				draft.frontmatter.title = title;
				fields.push("title");
			}
			const body = entry.body ?? "";
			if (body.length > 0 && draft.body !== body) {
				draft.body = body;
				fields.push("body");
			}
			// An agent's proposal: a check the owner stopped requiring is left off.
			const verification =
				entry.verification === undefined
					? undefined
					: planWithout(entry.verification, this.stoppedChecks.stoppedKeys());
			if (
				verification !== undefined &&
				!eqJson(verification ?? null, draft.frontmatter.verification)
			) {
				draft.frontmatter.verification = verification ?? null;
				fields.push("verification");
			}
			if (entry.criteria !== undefined) {
				const want = criteriaFrom(entry.criteria);
				if (!sameCriteria(want, draft.criteria)) {
					draft.criteria = want;
					fields.push("criteria");
				}
			}
			return fields;
		});
		if (result.fields.length > 0) {
			await this.touch(id);
			await this.emit({
				type: "task.edited",
				taskId: id,
				payload: {
					source: "brain",
					fields: result.fields,
					rev: result.record.file.frontmatter.rev ?? 1,
				},
			});
		}
		return this.row(result.record);
	}

	// ---------------------------------------------------------------------
	// scheduling views
	// ---------------------------------------------------------------------

	/** DoR gate: specified backlog tasks with all dependencies done become
	 * ready. Verification is a merge gate, not part of task readiness.
	 * Drafts live in their own state and are therefore outside this scan.
	 *
	 * A task whose type template has required sections missing stays in
	 * backlog; that only holds the automatic move, so a human can still move
	 * it to ready by hand. Parked tasks whose `task_done` reopen conditions
	 * all hold are reopened here too (see `reopenWhereTasksDone`). */
	async promoteReady(): Promise<string[]> {
		const { reopened: promoted, failed } = await this.reopenWhereTasksDone();
		const templates = this.templateCache();
		const byId = new Map(this.store.list().map((r) => [r.id, r]));
		const promote = async (rec: TaskRecord): Promise<void> => {
			if (rec.status !== "backlog") return;
			if (rec.file.frontmatter.ready_mode === "manual") return;
			// Automatic promotion requires a real specification; a title-only
			// capture/import stays in backlog until expanded or moved explicitly.
			if (rec.file.body.trim().length === 0 && rec.file.criteria.length === 0) {
				return;
			}
			const unmet = rec.file.frontmatter.depends_on.some(
				(d) => byId.get(d)?.status !== "done",
			);
			if (unmet) return;
			const lacking = await this.missingOr(rec, templates);
			if (lacking === null || lacking.length > 0) return;
			await this.store.setStatus(rec.id, "ready", null);
			await this.emit({
				type: "task.status_changed",
				taskId: rec.id,
				payload: {
					from: "backlog",
					to: "ready",
					actor: "scheduler",
					reason: "DoR passed",
				},
			});
			promoted.push(rec.id);
		};
		failed.push(
			...(await eachIsolated(
				this.store.list(),
				promote,
				this.log,
				"could not move a task to ready",
			)),
		);
		// Every task has had its turn: now the caller hears of the failure.
		if (failed.length > 0) throw failed[0];
		return promoted;
	}

	// ---------------------------------------------------------------------
	// reopen conditions
	// ---------------------------------------------------------------------
	//
	// `reopen_when` is one-shot: a successful reopen clears it. A condition
	// that stays true (a dependency that is done stays done, a command that
	// passes keeps passing) would otherwise reopen the task every time it is
	// parked again, so a human or agent parking it a second time could never
	// make it stay parked. Whoever parks it again states a fresh condition.

	/** Parked, unclaimed tasks with conditions, plus whether every
	 * `task_done` condition holds. */
	private reopenScan(): { rec: TaskRecord; tasksDone: boolean }[] {
		const byId = new Map(this.store.list().map((r) => [r.id, r]));
		const out: { rec: TaskRecord; tasksDone: boolean }[] = [];
		for (const rec of this.store.list()) {
			const conditions = rec.file.frontmatter.reopen_when;
			if (conditions.length === 0 || !isParked(rec)) continue;
			// A claimed task belongs to its run, whatever its folder says.
			if (rec.state.claimedByGroupId !== null) continue;
			const tasksDone = conditions.every(
				(c) => isRunCondition(c) || byId.get(c.task_done)?.status === "done",
			);
			out.push({ rec, tasksDone });
		}
		return out;
	}

	/**
	 * Reopen parked tasks whose conditions are all `task_done` and all hold.
	 * Cheap enough for every scheduler tick. A task that also has a command
	 * condition waits for maintenance (`reopenCommandCandidates`).
	 */
	private async reopenWhereTasksDone(): Promise<{
		reopened: string[];
		failed: unknown[];
	}> {
		const reopened: string[] = [];
		const failed = await eachIsolated(
			this.reopenScan(),
			async ({ rec, tasksDone }) => {
				const conditions = rec.file.frontmatter.reopen_when;
				if (!tasksDone || conditions.some(isRunCondition)) return;
				if (await this.reopen(rec.id, conditions)) reopened.push(rec.id);
			},
			this.log,
			"could not reopen a task",
		);
		return { reopened, failed };
	}

	/**
	 * Parked tasks whose only unchecked conditions are commands. Commands run
	 * only once every `task_done` condition holds, so a command is never paid
	 * for while the task could not reopen anyway.
	 */
	reopenCommandCandidates(): ReopenCommandCandidate[] {
		return this.reopenScan().flatMap(({ rec, tasksDone }) => {
			const conditions = rec.file.frontmatter.reopen_when;
			const commands = conditions.filter(isRunCondition);
			if (!tasksDone || commands.length === 0) return [];
			return [{ id: rec.id, conditions, commands }];
		});
	}

	/** Recheck board facts and readiness under the board lock. The store retains
	 * the condition through the rename and recovers interrupted completion. */
	async reopen(id: string, conditions: ReopenCondition[]): Promise<boolean> {
		const result = await this.store.reopen(id, conditions, async (rec) => {
			if (!isParked(rec) || rec.state.claimedByGroupId !== null) return false;
			if (!rec.file.body.trim() && rec.file.criteria.length === 0) return false;
			const lacking = await this.missingOr(rec, this.templateCache());
			return lacking?.length === 0;
		});
		if (!result) return false;
		await this.emit({
			type: "task.status_changed",
			taskId: id,
			payload: {
				from: result.from,
				to: "ready",
				actor: "scheduler",
				reason: `reopen condition met: ${conditions.map(describeReopenCondition).join(", ")}`,
			},
		});
		return true;
	}

	/**
	 * Ready tasks whose every dependency is done (the scheduler's pick set).
	 *
	 * A task holding a claim is excluded even if its status says `ready`: that
	 * is a stranded claim, and `TaskStore.claim` refuses it, so picking it would
	 * make the scheduler fail dispatch every tick until the lease expires.
	 */
	async readySet(): Promise<TaskWithRefs[]> {
		const byId = new Map(this.store.list().map((r) => [r.id, r]));
		return this.store
			.list()
			.filter(
				(r) =>
					r.status === "ready" &&
					r.state.claimedByGroupId === null &&
					!r.file.frontmatter.depends_on.some(
						(d) => byId.get(d)?.status !== "done",
					),
			)
			.map((record) => this.row(record));
	}

	// ---------------------------------------------------------------------
	// runtime counters (disposable sidecar state)
	// ---------------------------------------------------------------------

	async bumpStall(id: string): Promise<number> {
		const rec = this.store.get(id);
		if (!rec) throw new Error(`unknown task ${id}`);
		const next = rec.state.stallCount + 1;
		await this.store.patchState(id, { stallCount: next });
		return next;
	}

	/** Clear a stall without resetting the still-active finalization budget. */
	async clearStall(id: string): Promise<void> {
		await this.store.patchState(id, { stallCount: 0 });
	}

	async bumpAttempt(id: string): Promise<number> {
		const rec = this.store.get(id);
		if (!rec) throw new Error(`unknown task ${id}`);
		const next = rec.state.attemptCount + 1;
		await this.store.patchState(id, { attemptCount: next });
		return next;
	}

	async bumpResume(id: string): Promise<number> {
		const rec = this.store.get(id);
		if (!rec) throw new Error(`unknown task ${id}`);
		const next = rec.state.resumeCount + 1;
		await this.store.patchState(id, { resumeCount: next });
		return next;
	}

	/** Idempotent accounting for a resume ordinal persisted by finalization. */
	async setResumeOrdinal(id: string, ordinal: number): Promise<void> {
		await this.store.patchState(id, (state) => ({
			resumeCount: Math.max(state.resumeCount, ordinal),
		}));
	}

	/** One more review `fix` round consumed; returns the new count. */
	async bumpReviewRound(id: string): Promise<number> {
		const rec = this.store.get(id);
		if (!rec) throw new Error(`unknown task ${id}`);
		const next = (rec.state.reviewRound ?? 0) + 1;
		await this.store.patchState(id, { reviewRound: next });
		return next;
	}

	/** A fresh review budget: the work merged, closed, or a human rejected it. */
	async clearReviewRound(id: string): Promise<void> {
		if (!this.store.get(id)?.state.reviewRound) return;
		await this.store.patchState(id, { reviewRound: 0 });
	}

	/** Store (or clear, with null) the rejection brief later run prompts carry. */
	async setPendingFeedback(id: string, brief: string | null): Promise<void> {
		await this.store.patchState(id, {
			pendingFeedback: brief === null ? null : { brief, at: Date.now() },
		});
	}

	/** The rejection brief the next run must address, if any. */
	pendingFeedback(id: string): string | null {
		return this.store.get(id)?.state.pendingFeedback?.brief ?? null;
	}

	/** Feedback is spent once the task closes; a reopened task starts clean. */
	private async clearFeedbackOnClose(
		id: string,
		to: TaskStatus,
	): Promise<void> {
		if (to !== "done" && to !== "archived") return;
		await this.clearReviewRound(id);
		if (!this.store.get(id)?.state.pendingFeedback) return;
		await this.store.patchState(id, { pendingFeedback: null });
	}

	/** Resume-not-restart pointer; cleared on merge/GC. */
	async recordPreservedWorkspace(
		id: string,
		workspace: string,
		branch: string,
	): Promise<void> {
		await this.store.patchState(id, {
			preservedWorkspace: workspace,
			preservedBranch: branch,
		});
	}

	async clearPreservedWorkspace(id: string): Promise<void> {
		await this.store.patchState(id, {
			preservedWorkspace: null,
			preservedBranch: null,
		});
	}

	// ---------------------------------------------------------------------
	// graph (UI DAG)
	// ---------------------------------------------------------------------

	async graph(): Promise<{
		nodes: {
			id: string;
			title: string;
			status: TaskStatus;
			type: TaskType;
			priority: TaskPriority;
		}[];
		edges: { from: string; to: string }[];
	}> {
		const recs = this.store.list();
		const known = new Set(recs.map((r) => r.id));
		const edges: { from: string; to: string }[] = [];
		for (const r of recs) {
			for (const dep of r.file.frontmatter.depends_on) {
				// Skip dangling edges (a human can delete a file); they would draw a
				// phantom node.
				if (known.has(dep)) edges.push({ from: r.id, to: dep });
			}
		}
		return {
			nodes: recs.map((r) => ({
				id: r.id,
				title: r.file.frontmatter.title,
				status: r.status,
				type: r.file.frontmatter.type,
				priority: r.file.frontmatter.priority,
			})),
			edges,
		};
	}
}

// ---------------------------------------------------------------------------
// patch application
// ---------------------------------------------------------------------------

function applyPatch(draft: TaskFile, patch: EditTaskPatch): string[] {
	const fm = draft.frontmatter;
	const fields: string[] = [];
	const set = <K extends keyof typeof fm>(
		key: K,
		value: (typeof fm)[K],
		name: string,
	) => {
		if (eqJson(fm[key], value)) return;
		fm[key] = value;
		fields.push(name);
	};

	if (patch.title !== undefined) set("title", patch.title, "title");
	if (patch.type !== undefined) set("type", patch.type, "type");
	if (patch.priority !== undefined) set("priority", patch.priority, "priority");
	if (patch.size !== undefined) set("size", patch.size ?? null, "size");
	if (patch.labels !== undefined) set("labels", patch.labels, "labels");
	if (patch.requireReview !== undefined) {
		set("require_review", patch.requireReview, "require_review");
	}
	if (patch.afterExpansion !== undefined) {
		set("after_expansion", patch.afterExpansion, "after_expansion");
		set(
			"ready_mode",
			patch.afterExpansion === "backlog" ? "manual" : "automatic",
			"ready_mode",
		);
	}
	if (patch.readyMode !== undefined) {
		set("ready_mode", patch.readyMode, "ready_mode");
	}
	if (patch.spikeTimebox !== undefined) {
		set("spike_timebox", patch.spikeTimebox ?? null, "spike_timebox");
	}
	if (patch.requiresResources !== undefined) {
		set("requires_resources", patch.requiresResources, "requires_resources");
	}
	if (patch.executionTarget !== undefined) {
		set("execution_target", patch.executionTarget, "execution_target");
	}
	if (patch.localStagingResources !== undefined) {
		set(
			"local_staging_resources",
			patch.localStagingResources,
			"local_staging_resources",
		);
	}
	if (patch.workloadSecretGrants !== undefined) {
		set(
			"workload_secret_grants",
			[...new Set(patch.workloadSecretGrants)].sort(),
			"workload_secret_grants",
		);
	}
	if (patch.parentId !== undefined) {
		set("parent", patch.parentId ?? null, "parent");
	}
	if (patch.owns !== undefined) {
		set("owns", OwnsSchema.parse(patch.owns), "owns");
	}
	if (patch.modelTier !== undefined) {
		set("model_tier", patch.modelTier ?? null, "model_tier");
	}
	if (patch.provider !== undefined) {
		const value = patch.provider?.trim() || null;
		if ((fm.provider ?? null) !== value) set("provider", value, "provider");
	}
	if (patch.model !== undefined) {
		const value = patch.model?.trim() || null;
		if ((fm.model ?? null) !== value) set("model", value, "model");
	}
	if (patch.reopenWhen !== undefined) {
		set("reopen_when", patch.reopenWhen.map(canonicalReopen), "reopen_when");
	}
	if (patch.dependsOn !== undefined) {
		set("depends_on", sortIds([...new Set(patch.dependsOn)]), "depends_on");
	}
	if (patch.body !== undefined && patch.body !== draft.body) {
		draft.body = patch.body;
		fields.push("body");
	}
	const verification = patch.verification;
	if (
		verification !== undefined &&
		!eqJson(verification ?? null, draft.frontmatter.verification)
	) {
		draft.frontmatter.verification = verification ?? null;
		fields.push("verification");
	}
	if (patch.criteria !== undefined) {
		const want = criteriaFrom(patch.criteria);
		if (!sameCriteria(want, draft.criteria)) {
			draft.criteria = want;
			fields.push("criteria");
		}
	}
	return fields;
}

/** Validated, with defaults filled, so the file and the row agree. */
function canonicalReopen(condition: ReopenCondition): ReopenCondition {
	return ReopenConditionSchema.parse(condition) as ReopenCondition;
}

/** Frontmatter titles must be non-empty and one line; a captured note may be
 *  neither, so take the first line and truncate. */
const DRAFT_TITLE_MAX = 80;
function deriveDraftTitle(text: string): string {
	const firstLine = (text.split("\n", 1)[0] ?? "").trim() || text;
	if (firstLine.length <= DRAFT_TITLE_MAX) return firstLine;
	return `${firstLine.slice(0, DRAFT_TITLE_MAX - 1).trimEnd()}…`;
}
