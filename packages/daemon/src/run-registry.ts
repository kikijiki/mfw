import { join } from "node:path";
import { stateFiles } from "@mfw/board-core";
import {
	isRunActivity,
	type RunActivity,
	type RunActivityDetail,
} from "@mfw/core/activity";
import type { ProjectDbHandle, ProjectDbTx } from "@mfw/db/client";
import { appendEvent, type EventBus, type StoredEvent } from "@mfw/db/eventlog";
import { ulid } from "@mfw/db/ids";
import { CHAIN_RELATIONS, relationOf } from "@mfw/db/lineage";
import type { FactProvenance, RunFactSource } from "@mfw/db/provenance";
import { type ExitFactValue, recordRunFact } from "@mfw/db/run-facts";
import {
	engineKv,
	type KillReason,
	type RunGroupKind,
	type RunGroupSelection,
	type RunGroupStatus,
	type RunKind,
	type RunOutcome,
	type RunReasoningEffort,
	type RunRelation,
	type RunRole,
	type RunState,
	runGroups,
	runSteps,
	runs,
	runTargetJournal,
	type TargetJournalPhase,
	type TargetLifecycleState,
} from "@mfw/db/schema";
import { isTerminalRunState } from "@mfw/db/spans";
import {
	MAX_SPEND_TOKENS,
	MAX_SPEND_USD,
	recordBrainUsage,
	recordRunUsage,
	spendAmount,
} from "@mfw/db/spend";
import {
	and,
	asc,
	eq,
	inArray,
	isNotNull,
	isNull,
	ne,
	or,
	sql,
} from "drizzle-orm";
import type { SubagentFold } from "./agents/activity.ts";
import { isBrainTurnRun } from "./brain-runtime/turn-run.ts";
import { runEventsPath } from "./containment/run-dir.ts";
import { readRegularFile } from "./containment/safe-file.ts";
import { assertRunId } from "./host-git/fetch.ts";
import {
	assertSafeName,
	isOwnRunPath,
	type RepositoryPlaces,
} from "./ownership.ts";
import { type RunChecks, runChecksKey } from "./run-checks.ts";
import {
	type RunProvenanceView,
	runProvenanceView,
} from "./run-provenance-view.ts";
import { writeRunSubagents } from "./run-subagents.ts";
import type { ResultImportEvent } from "./run-workspace/clone-impl.ts";

/**
 * The DB row is authoritative for run state; the run dir is a debugging
 * artifact and reconcile fallback (`meta.json` is written once, never read for
 * state). Every state change appends its event in the same transaction and
 * fans out on the bus after commit.
 */

export type RunRow = typeof runs.$inferSelect & {
	/**
	 * The row recorded a folder that is not this repository's (`ownership.ts`).
	 * The path is left out of what is read, so nothing here can use it.
	 */
	foreignFolder?: true;
};
export type RunGroupRow = typeof runGroups.$inferSelect;
export type StepRow = typeof runSteps.$inferSelect;
export type TargetJournalRow = typeof runTargetJournal.$inferSelect;
export interface RunCapabilities {
	steer: boolean;
	verified: boolean;
	interrupt: boolean;
	approvals: boolean;
	plan: boolean;
	fileChanges: boolean;
	commandProgress: boolean;
	mcp: boolean;
}

export type RunCapabilitiesInput = Pick<RunCapabilities, "steer" | "verified"> &
	Partial<Omit<RunCapabilities, "steer" | "verified">>;

/** Old rows only contain steer/verified; fill the rest with false. */
export function normalizeRunCapabilities(
	caps: RunCapabilitiesInput,
): RunCapabilities {
	return {
		verified: caps.verified,
		steer: caps.steer,
		interrupt: caps.interrupt ?? false,
		approvals: caps.approvals ?? false,
		plan: caps.plan ?? false,
		fileChanges: caps.fileChanges ?? false,
		commandProgress: caps.commandProgress ?? false,
		mcp: caps.mcp ?? false,
	};
}

function normalizeRunRow(row: RunRow): RunRow {
	return {
		...row,
		capabilities: normalizeRunCapabilities(row.capabilities),
	};
}

/**
 * Non-terminal states in which a run still owns its task's claim. Not the same
 * as "has a live tmux session": `merging` has none but still holds the task.
 */
export const CLAIM_HOLDING_RUN_STATES: readonly RunState[] = [
	"starting",
	"running",
	"ended",
	"finalizing",
	"merging",
];

/**
 * A run whose remote machine mfw could not reach, ended without anyone having
 * seen the machine go (`RunEngine.endUnconfirmed`). It is not finalized, and
 * keeps its claim and what it holds, until the owner says the machine is gone.
 */
export const endedUnconfirmed = (run: {
	targetLifecycleState: string;
	targetAbsenceConfirmedAt: Date | null;
}): boolean =>
	run.targetLifecycleState === "unconfirmed" && !run.targetAbsenceConfirmedAt;

export interface NewRunSpec {
	/** Caller-minted ULID (guarded child spawns journal it pre-effect); minted here when absent. */
	id?: string;
	kind: RunKind;
	taskId?: string;
	parentRunId?: string;
	label: string;
	model: string;
	providerId?: string;
	reasoningEffort?: RunReasoningEffort;
	cwd: string;
	workspacePath?: string;
	branch?: string;
	integrationBranch?: string;
	baseSha?: string;
	attempt?: number;
	resumeOrdinal?: number;
	/** Repair budget for this run; the finalize machine reads it from the row. */
	argv?: string[];
	initialPrompt?: string;
	goal?: string;
	capabilities?: RunCapabilitiesInput;
	executionTarget?: string;
	targetProjectId?: string;
	targetLeaseRef?: string;
	targetExecutionPath?: string;
	targetRequestedShape?: Record<string, unknown>;
	targetObservedShape?: Record<string, unknown>;
	workloadSecretGrantIds?: string[];
	workloadSecretNames?: string[];
	workloadSecretBinding?: string;
	/** Stable write-ahead identity; defaults to `<runId>/prepare/intent`. */
	targetPrepareOperationId?: string;
	/** Routing decision (`routing.ts`); launch reads the provider from it. */
	routing?: Record<string, unknown>;
	harness?: string;
	modelVendor?: string | null;
	/** Registry SSH host the run executes on (`runs.host_id`). */
	hostId?: string | null;
	/** Typed lineage. Derived from kind/label/parent when absent (the same rules the backfill uses). */
	relation?: RunRelation;
	/** First run of the workspace chain; derived from the parent's chain when absent. */
	chainRootId?: string;
	/** The `decisions.id` whose action created this run. */
	spawnedByDecisionId?: number;
	/** Non-run origin: `session:<id>`, `trigger:<deliveryId>`, `clarify:<runId>`, `human:<actor>`. */
	originRef?: string;
	/** The attempt group (`run_groups.id`); absent = a group of one named after this run. */
	groupId?: string;
	role?: RunRole;
}

export interface TargetLifecycleEntry {
	runId: string;
	operationId: string;
	phase: TargetJournalPhase;
	status: "intent" | "completed" | "failed";
	lifecycleState: TargetLifecycleState;
	targetKind: string;
	targetLeaseRef?: string | null;
	requestedShape?: Record<string, unknown> | null;
	observedShape?: Record<string, unknown> | null;
	/** Redacted codes and stable identifiers only, never provider payloads. */
	detail?: Record<string, unknown> | null;
	/** Additional durable run linkage recorded in the same transaction. */
	runPatch?: Partial<
		Pick<
			RunRow,
			| "cwd"
			| "workspacePath"
			| "branch"
			| "baseSha"
			| "targetProjectId"
			| "targetExecutionPath"
		>
	>;
	startingOnly?: boolean;
}

export interface RunListFilter {
	states?: RunState[];
	kinds?: RunKind[];
	taskId?: string;
	/**
	 * Only runs that may be said to be at work: none mfw holds for the owner
	 * (`judgeHeld`). Every screen's count and sentence about agents asks this.
	 */
	atWork?: true;
}

/**
 * Where a transition's exit and outcome came from. Omitted means the host
 * cannot vouch for them, so they are stored as sandbox-reported.
 */
export interface FactEvidence {
	provenance: FactProvenance;
	source: RunFactSource;
}

/** Fields a transition may set alongside the state change. */
export type TransitionPatch = Partial<
	Pick<
		RunRow,
		| "outcome"
		| "exitCode"
		| "killReason"
		| "note"
		| "finishedAt"
		| "capabilities"
		| "usage"
		| "workspacePath"
		| "branch"
		| "baseSha"
		| "cwd"
	>
> & {
	/** Guard: the update only applies if the row is currently in this state. */
	from?: RunState;
	/** Where the exit and outcome in this patch came from. */
	evidence?: FactEvidence;
};

export interface BeginStepResult {
	row: StepRow;
	/**
	 * null: fresh step, caller executes it.
	 * "done": journal says the side effect already completed; caller
	 *              MUST use `result` instead of re-executing.
	 * "restarted": a running/failed row was reset to running (crash recovery);
	 *              caller re-executes (guarded steps consult journalGuard()).
	 */
	resumed: "done" | "restarted" | null;
	result?: unknown;
}

export interface RunRegistryDeps {
	handle: ProjectDbHandle;
	bus: EventBus;
	runsDir: string;
	/** What this repository may act on. The server always gives it. */
	places?: RepositoryPlaces;
}

/** The account a run's spend is counted against. */
const accountKeyOf = (row: {
	routing: { holdKey?: unknown } | null;
	providerId: string | null;
}): string =>
	typeof row.routing?.holdKey === "string"
		? row.routing.holdKey
		: (row.providerId ?? "unknown");

/** The L1 facts a transition carries, tagged, in the transition's own tx. */
async function recordTransitionFacts(
	tx: ProjectDbTx,
	runId: string,
	fields: Omit<TransitionPatch, "from" | "evidence">,
	evidence: FactEvidence | undefined,
): Promise<void> {
	const provenance = evidence?.provenance ?? "sandbox-reported";
	const source = evidence?.source ?? "finalize";
	const exit =
		fields.exitCode !== undefined && fields.exitCode !== null
			? { kind: "exit" as const, code: fields.exitCode }
			: fields.killReason
				? { kind: "killed" as const, reason: fields.killReason }
				: null;
	if (exit) {
		await recordRunFact(tx, {
			runId,
			fact: "exit",
			provenance,
			value: exit,
			source,
		});
	}
	if (fields.outcome) {
		await recordRunFact(tx, {
			runId,
			fact: "outcome",
			provenance,
			value: fields.outcome,
			source,
		});
	}
	if (fields.usage) {
		await recordRunFact(tx, {
			runId,
			fact: "usage",
			provenance: "sandbox-reported",
			value: fields.usage,
			source: "transcript",
		});
	}
	if (fields.capabilities) {
		await recordRunFact(tx, {
			runId,
			fact: "capabilities",
			provenance: "sandbox-reported",
			value: fields.capabilities,
			source: "driver-hello",
		});
	}
}

export class RunRegistry {
	private readonly handle: ProjectDbHandle;
	private readonly bus: EventBus;
	private readonly runsDir: string;
	private readonly places: RepositoryPlaces | null;

	constructor(deps: RunRegistryDeps) {
		this.places = deps.places ?? null;
		this.handle = deps.handle;
		this.bus = deps.bus;
		this.runsDir = deps.runsDir;
	}

	/** Serialized tx + post-commit event fan-out (listeners never see rollbacks). */
	private async withEvents<T>(
		fn: (tx: ProjectDbTx, events: StoredEvent[]) => Promise<T>,
	): Promise<T> {
		const pending: StoredEvent[] = [];
		const res = await this.handle.withTx((tx) => fn(tx, pending));
		this.bus.publish(pending);
		return res;
	}

	/** A stored path of a run, or null when it is not this repository's. */
	ownRunPath(path: string | null): string | null {
		if (path === null || !this.places) return path;
		return isOwnRunPath(path, this.places) ? path : null;
	}

	/** Every row leaves the registry through here. */
	private bounded(stored: RunRow): RunRow {
		const row = normalizeRunRow(stored);
		const workspacePath = this.ownRunPath(row.workspacePath);
		// A remote machine's own path is on that machine, not on this one.
		const targetExecutionPath =
			row.executionTarget === "local"
				? this.ownRunPath(row.targetExecutionPath)
				: row.targetExecutionPath;
		if (
			workspacePath === row.workspacePath &&
			targetExecutionPath === row.targetExecutionPath
		)
			return row;
		return {
			...row,
			workspacePath,
			targetExecutionPath,
			foreignFolder: true,
		};
	}

	// ---------- lifecycle ----------

	/** Mint a ULID, create the run dir + write-once meta.json, insert the row
	 *  in state "starting", and append `run.started` in the same tx. */
	/** The checks a new run of a task starts with (`run-checks.ts`). */
	startingChecks?: (taskId: string) => Promise<RunChecks | null>;

	async create(spec: NewRunSpec): Promise<RunRow> {
		const id = spec.id ?? ulid();
		const now = Date.now();
		const relation: RunRelation =
			spec.relation ??
			relationOf({
				kind: spec.kind,
				label: spec.label,
				parentRunId: spec.parentRunId,
			});
		const values = {
			id,
			kind: spec.kind,
			taskId: spec.taskId ?? null,
			parentRunId: spec.parentRunId ?? null,
			label: spec.label,
			model: spec.model,
			providerId: spec.providerId ?? null,
			reasoningEffort: spec.reasoningEffort ?? null,
			cwd: spec.cwd,
			workspacePath: spec.workspacePath ?? null,
			branch: spec.branch ?? null,
			integrationBranch: spec.integrationBranch ?? null,
			baseSha: spec.baseSha ?? null,
			attempt: spec.attempt ?? 1,
			resumeOrdinal: spec.resumeOrdinal ?? 0,
			argv: spec.argv ?? [],
			initialPrompt: spec.initialPrompt ?? null,
			goal: spec.goal ?? null,
			executionTarget: spec.executionTarget ?? "local",
			targetProjectId: spec.targetProjectId ?? null,
			targetLeaseRef: spec.targetLeaseRef ?? null,
			targetExecutionPath: spec.targetExecutionPath ?? null,
			targetRequestedShape: spec.targetRequestedShape ?? {},
			targetObservedShape: spec.targetObservedShape ?? null,
			workloadSecretGrantIds: spec.workloadSecretGrantIds ?? [],
			workloadSecretNames: spec.workloadSecretNames ?? [],
			workloadSecretBinding: spec.workloadSecretBinding ?? null,
			targetLifecycleState: "preparing" as TargetLifecycleState,
			routing: spec.routing ?? null,
			harness: spec.harness ?? null,
			modelVendor: spec.modelVendor ?? null,
			hostId: spec.hostId ?? null,
			relation,
			chainRootId: spec.chainRootId ?? null,
			spawnedByDecisionId: spec.spawnedByDecisionId ?? null,
			originRef: spec.originRef ?? null,
			groupId: spec.groupId ?? null,
			role: spec.role ?? null,
			state: "starting" as RunState,
			capabilities: normalizeRunCapabilities(
				spec.capabilities ?? { steer: false, verified: false },
			),
			startedAt: new Date(now),
		};

		// Dir + meta exist before the row commits, so both exist before any git work.
		const dir = this.runDir(id);
		await stateFiles(dir).writeAtomic(
			join(dir, "meta.json"),
			`${JSON.stringify({ ...values, startedAt: now }, null, "\t")}\n`,
			{ parents: true },
		);

		// What this run's work will be judged by, taken before anything of it
		// runs. A task whose card cannot be read starts with no record, which
		// approves nothing by itself.
		const checks =
			(spec.kind === "task" || spec.kind === "repair") && spec.taskId
				? ((await this.startingChecks?.(spec.taskId).catch(() => null)) ?? null)
				: null;

		return this.withEvents(async (tx, events) => {
			if (checks) {
				await tx
					.insert(engineKv)
					.values({
						key: runChecksKey(id),
						value: checks,
						updatedAt: new Date(now),
					})
					.onConflictDoNothing();
			}
			// A chain-extending run joins its parent's chain; everything else roots its own.
			let chainRootId = values.chainRootId;
			if (!chainRootId && CHAIN_RELATIONS.has(relation) && spec.parentRunId) {
				const [parent] = await tx
					.select({ id: runs.id, chainRootId: runs.chainRootId })
					.from(runs)
					.where(eq(runs.id, spec.parentRunId));
				chainRootId = parent ? (parent.chainRootId ?? parent.id) : id;
			}
			const [row] = await tx
				.insert(runs)
				.values({ ...values, chainRootId: chainRootId ?? id })
				.returning();
			if (!row) throw new Error(`run insert returned no row for ${id}`);
			await tx.insert(runTargetJournal).values({
				operationId: spec.targetPrepareOperationId ?? `${id}/prepare/intent`,
				runId: id,
				seq: 1,
				targetKind: values.executionTarget,
				targetLeaseRef: values.targetLeaseRef,
				phase: "prepare",
				status: "intent",
				lifecycleState: "preparing",
				requestedShape: values.targetRequestedShape,
				observedShape: values.targetObservedShape,
				createdAt: new Date(now),
			});
			events.push(
				await appendEvent(
					tx,
					{
						type: "run.started",
						runId: id,
						...(spec.taskId ? { taskId: spec.taskId } : {}),
						payload: {
							kind: spec.kind,
							...(spec.taskId ? { taskId: spec.taskId } : {}),
							model: spec.model,
							...(spec.branch ? { branch: spec.branch } : {}),
							...(spec.parentRunId ? { parentRunId: spec.parentRunId } : {}),
							relation,
							label: spec.label,
						},
					},
					now,
				),
			);
			return this.bounded(row);
		});
	}

	/**
	 * Append one idempotent target lifecycle entry and update the run's target
	 * projection in one transaction. Not a provider transaction: `targetLeaseRef`
	 * is an opaque join key.
	 */
	async recordTargetLifecycle(
		entry: TargetLifecycleEntry,
	): Promise<TargetJournalRow> {
		return this.handle.withTx(async (tx) => {
			const [existing] = await tx
				.select()
				.from(runTargetJournal)
				.where(eq(runTargetJournal.operationId, entry.operationId));
			if (existing) {
				if (existing.runId !== entry.runId) {
					throw new Error(
						`target operation ${entry.operationId} belongs to ${existing.runId}`,
					);
				}
				return existing;
			}

			const [run] = await tx
				.select()
				.from(runs)
				.where(eq(runs.id, entry.runId));
			if (!run) throw new Error(`unknown run ${entry.runId}`);
			if (entry.startingOnly && run.state !== "starting") {
				throw new Error(`run ${entry.runId} left starting state during setup`);
			}
			const [maximum] = await tx
				.select({ max: sql<number>`COALESCE(MAX(${runTargetJournal.seq}), 0)` })
				.from(runTargetJournal)
				.where(eq(runTargetJournal.runId, entry.runId));
			const now = new Date();
			const cleanupRequested =
				entry.phase === "dispose" && entry.status === "intent"
					? now
					: undefined;
			const absenceConfirmed =
				entry.lifecycleState === "absent" && entry.status === "completed"
					? now
					: undefined;
			await tx
				.update(runs)
				.set({
					executionTarget: entry.targetKind,
					targetLeaseRef: entry.targetLeaseRef ?? run.targetLeaseRef,
					targetRequestedShape:
						entry.requestedShape ?? run.targetRequestedShape,
					targetObservedShape: entry.observedShape ?? run.targetObservedShape,
					targetLifecycleState: entry.lifecycleState,
					...(cleanupRequested
						? { targetCleanupRequestedAt: cleanupRequested }
						: {}),
					...(absenceConfirmed
						? { targetAbsenceConfirmedAt: absenceConfirmed }
						: {}),
					...(entry.runPatch ?? {}),
				})
				.where(eq(runs.id, entry.runId));
			const [journal] = await tx
				.insert(runTargetJournal)
				.values({
					operationId: entry.operationId,
					runId: entry.runId,
					seq: (maximum?.max ?? 0) + 1,
					targetKind: entry.targetKind,
					targetLeaseRef: entry.targetLeaseRef ?? run.targetLeaseRef,
					phase: entry.phase,
					status: entry.status,
					lifecycleState: entry.lifecycleState,
					requestedShape: entry.requestedShape ?? run.targetRequestedShape,
					observedShape: entry.observedShape ?? run.targetObservedShape,
					detail: entry.detail ?? null,
					createdAt: now,
				})
				.returning();
			if (!journal) {
				throw new Error(
					`target journal insert returned no row: ${entry.runId}`,
				);
			}
			return journal;
		});
	}

	async targetJournal(runId: string): Promise<TargetJournalRow[]> {
		return this.handle.db
			.select()
			.from(runTargetJournal)
			.where(eq(runTargetJournal.runId, runId))
			.orderBy(asc(runTargetJournal.seq));
	}

	async get(runId: string): Promise<RunRow | null> {
		const [row] = await this.handle.db
			.select()
			.from(runs)
			.where(eq(runs.id, runId));
		return row ? this.bounded(row) : null;
	}

	async list(filter: RunListFilter = {}): Promise<RunRow[]> {
		const conds = [
			filter.states?.length ? inArray(runs.state, filter.states) : undefined,
			filter.kinds?.length ? inArray(runs.kind, filter.kinds) : undefined,
			filter.taskId ? eq(runs.taskId, filter.taskId) : undefined,
		].filter((c) => c !== undefined);
		const rows = await this.handle.db
			.select()
			.from(runs)
			.where(conds.length ? and(...conds) : undefined)
			.orderBy(asc(runs.startedAt), asc(runs.id));
		const found = rows.map((r) => this.bounded(r));
		if (!filter.atWork) return found;
		const waits = await Promise.all(found.map((row) => this.waits(row)));
		return found.filter((_, i) => !waits[i]);
	}

	private held: ((run: RunRow) => Promise<boolean>) | null = null;

	/** Who says a run is held for the owner: boot, once the engine is built. */
	judgeHeld(held: (run: RunRow) => Promise<boolean>): void {
		this.held = held;
	}

	/** Whether mfw holds this run for the owner. Only a run that is not over can be held. One it cannot judge it does not: a count never hides an agent. */
	async waits(run: RunRow): Promise<boolean> {
		if (!CLAIM_HOLDING_RUN_STATES.includes(run.state)) return false;
		return (await this.held?.(run).catch(() => false)) ?? false;
	}

	/** The runs mfw holds for the owner now: in no live view or count, each still taking its place. */
	async heldRuns(): Promise<RunRow[]> {
		const open = await this.list({ states: [...CLAIM_HOLDING_RUN_STATES] });
		const waits = await Promise.all(open.map((row) => this.waits(row)));
		return open.filter((_, i) => waits[i]);
	}

	// ---- attempt groups (0017) ----

	/** Insert a group row; a replay of the same id is a no-op that returns the stored row. */
	async ensureGroup(g: {
		id: string;
		taskId: string;
		kind: RunGroupKind;
		selection?: RunGroupSelection;
		createdByAction?: string | null;
	}): Promise<RunGroupRow> {
		await this.handle.db
			.insert(runGroups)
			.values({
				id: g.id,
				taskId: g.taskId,
				kind: g.kind,
				selection: g.selection ?? "brain",
				status: "open",
				createdByAction: g.createdByAction ?? null,
				createdAt: new Date(),
			})
			.onConflictDoNothing();
		const row = await this.getGroup(g.id);
		if (!row) throw new Error(`run group ${g.id} was not stored`);
		return row;
	}

	async getGroup(id: string): Promise<RunGroupRow | null> {
		const [row] = await this.handle.db
			.select()
			.from(runGroups)
			.where(eq(runGroups.id, id));
		return row ?? null;
	}

	/** Every run of a group, oldest first. A run with no stored group is a group named after itself. */
	async groupRuns(groupId: string): Promise<RunRow[]> {
		const rows = await this.handle.db
			.select()
			.from(runs)
			.where(
				or(
					eq(runs.groupId, groupId),
					and(isNull(runs.groupId), eq(runs.id, groupId)),
				),
			)
			.orderBy(asc(runs.startedAt), asc(runs.id));
		return rows.map((r) => this.bounded(r));
	}

	async setGroup(
		id: string,
		patch: {
			status?: RunGroupStatus;
			winnerRunId?: string | null;
			closedAt?: Date | null;
		},
	): Promise<RunGroupRow | null> {
		const [row] = await this.handle.db
			.update(runGroups)
			.set(patch)
			.where(eq(runGroups.id, id))
			.returning();
		return row ?? null;
	}

	/**
	 * Guarded state change: if `patch.from` is given the update applies only
	 * while the row is still in that state (compare-and-set); otherwise it is
	 * unconditional. Appends `run.state_changed` in-tx. Returns the updated
	 * row, or null when the guard missed (no event written).
	 */
	async transition(
		runId: string,
		to: RunState,
		patch: TransitionPatch = {},
	): Promise<RunRow | null> {
		const { from, evidence, ...fields } = patch;
		return this.withEvents(async (tx, events) => {
			const [prev] = await tx.select().from(runs).where(eq(runs.id, runId));
			if (!prev) return null;
			if (from !== undefined && prev.state !== from) return null;
			const [row] = await tx
				.update(runs)
				.set({ state: to, ...fields })
				.where(eq(runs.id, runId))
				.returning();
			if (!row) return null;
			await recordTransitionFacts(tx, runId, fields, evidence);
			// The ledger is written in the same tx as the usage it mirrors, so a
			// run's spend can never be on the row and missing from the ledger.
			if (fields.usage) {
				const accountKey = accountKeyOf(row);
				if (isBrainTurnRun(row)) {
					// A resumed project-brain turn reports its conversation's running
					// total. `BrainRuntime` writes the delta when it closes the turn.
				} else if (row.kind === "brain") {
					// A one-shot brain call: its usage is its own spend. Resumed
					// brain sessions pass the previous cumulative total instead.
					await recordBrainUsage(tx, {
						runId,
						taskId: row.taskId,
						accountKey,
						cumulative: fields.usage,
						running: true,
					});
				} else {
					await recordRunUsage(tx, {
						runId,
						taskId: row.taskId,
						accountKey,
						usage: fields.usage,
					});
				}
			}
			events.push(
				await appendEvent(tx, {
					type: "run.state_changed",
					runId,
					...(prev.taskId ? { taskId: prev.taskId } : {}),
					payload: {
						from: prev.state,
						to,
						...("exitCode" in patch
							? { exitCode: patch.exitCode ?? null }
							: {}),
						...(patch.killReason ? { killReason: patch.killReason } : {}),
						...(patch.note ? { note: patch.note } : {}),
					},
				}),
			);
			return this.bounded(row);
		});
	}

	/**
	 * What a one-shot brain run has spent so far, over all its calls: on the
	 * row and in the ledger before it makes another.
	 */
	async recordBrainSpend(
		runId: string,
		usage: Record<string, number>,
	): Promise<void> {
		await this.handle.withTx(async (tx) => {
			const [row] = await tx
				.update(runs)
				.set({ usage })
				.where(eq(runs.id, runId))
				.returning();
			if (!row) return;
			await recordTransitionFacts(tx, runId, { usage }, undefined);
			await recordBrainUsage(tx, {
				runId,
				taskId: row.taskId,
				accountKey: accountKeyOf(row),
				cumulative: usage,
				running: true,
			});
		});
	}

	/** Record a new worktree while the run is still starting. Not a transition/event; closes the crash window between `git worktree add` and agent launch. */
	async setStartingWorkspace(
		runId: string,
		patch: {
			workspacePath: string;
			branch: string;
			baseSha: string;
			cwd: string;
		},
	): Promise<boolean> {
		const rows = await this.handle.db
			.update(runs)
			.set(patch)
			.where(and(eq(runs.id, runId), eq(runs.state, "starting")))
			.returning({ id: runs.id });
		return rows.length === 1;
	}

	// ---------- single-flight finalization claim ----------

	/** Atomic claim: succeeds iff unowned or already owned by this bootId
	 *  (re-entry after an in-process crash resumes the same claim). */
	async claimFinalize(runId: string, bootId: string): Promise<boolean> {
		const res = await this.handle.db
			.update(runs)
			.set({ finalizeOwner: bootId, finalizeClaimedAt: new Date() })
			.where(
				and(
					eq(runs.id, runId),
					or(isNull(runs.finalizeOwner), eq(runs.finalizeOwner, bootId)),
				),
			)
			.returning({ id: runs.id });
		return res.length > 0;
	}

	/** Boot reconciliation: clear every owner that is not the live boot (a dead process's claims are stale). */
	async clearStaleFinalizeOwners(liveBootId: string): Promise<number> {
		const res = await this.handle.db
			.update(runs)
			.set({ finalizeOwner: null, finalizeClaimedAt: null })
			.where(
				and(isNotNull(runs.finalizeOwner), ne(runs.finalizeOwner, liveBootId)),
			)
			.returning({ id: runs.id });
		return res.length;
	}

	// ---------- the finalization journal ----------

	/**
	 * Upsert the step row to "running" with the next seq. A `done` row returns
	 * `resumed: "done"` plus its result (must not re-execute); a `running`/`failed`
	 * row is reset (`resumed: "restarted"`) keeping its `result` for journalGuard().
	 */
	async beginStep(runId: string, step: string): Promise<BeginStepResult> {
		return this.handle.withTx(async (tx) => {
			const [existing] = await tx
				.select()
				.from(runSteps)
				.where(and(eq(runSteps.runId, runId), eq(runSteps.step, step)));
			if (existing) {
				if (existing.status === "done") {
					return { row: existing, resumed: "done", result: existing.result };
				}
				const [row] = await tx
					.update(runSteps)
					.set({ status: "running", error: null, finishedAt: null })
					.where(and(eq(runSteps.runId, runId), eq(runSteps.step, step)))
					.returning();
				if (!row) throw new Error(`step reset lost row: ${runId}/${step}`);
				return { row, resumed: "restarted", result: row.result };
			}
			const [m] = await tx
				.select({
					max: sql<number>`COALESCE(MAX(${runSteps.seq}), 0)`,
				})
				.from(runSteps)
				.where(eq(runSteps.runId, runId));
			const [row] = await tx
				.insert(runSteps)
				.values({
					runId,
					step,
					seq: (m?.max ?? 0) + 1,
					status: "running",
					startedAt: new Date(),
				})
				.returning();
			if (!row)
				throw new Error(`step insert returned no row: ${runId}/${step}`);
			return { row, resumed: null };
		});
	}

	/**
	 * Say that a step not yet begun waits, and for what. `beginStep` takes the
	 * row over like any other unfinished one; a `done` row is left alone.
	 */
	async waitStep(runId: string, step: string, result: unknown): Promise<void> {
		const row = await this.beginStep(runId, step);
		if (row.resumed === "done") return;
		await this.handle.db
			.update(runSteps)
			.set({ status: "waiting", result })
			.where(and(eq(runSteps.runId, runId), eq(runSteps.step, step)));
	}

	/** Persist replay intent without claiming the side effect completed. */
	async saveStepGuard(
		runId: string,
		step: string,
		result: unknown,
	): Promise<void> {
		const rows = await this.handle.db
			.update(runSteps)
			.set({ result })
			.where(and(eq(runSteps.runId, runId), eq(runSteps.step, step)))
			.returning({ step: runSteps.step });
		if (rows.length === 0)
			throw new Error(`saveStepGuard without beginStep: ${runId}/${step}`);
	}

	/** Written only AFTER the step's side effect completed. */
	async finishStep(
		runId: string,
		step: string,
		result: unknown,
	): Promise<void> {
		// Through the one writer: the step's effect may have started writes of
		// others, and a write beside their open transaction blocks and fails. A
		// run the effect already closed is never finalized again to repair it.
		const res = await this.handle.withTx((tx) =>
			tx
				.update(runSteps)
				.set({ status: "done", result, finishedAt: new Date() })
				.where(and(eq(runSteps.runId, runId), eq(runSteps.step, step)))
				.returning({ step: runSteps.step }),
		);
		if (res.length === 0)
			throw new Error(`finishStep without beginStep: ${runId}/${step}`);
	}

	async failStep(runId: string, step: string, error: string): Promise<void> {
		const res = await this.handle.withTx((tx) =>
			tx
				.update(runSteps)
				.set({ status: "failed", error, finishedAt: new Date() })
				.where(and(eq(runSteps.runId, runId), eq(runSteps.step, step)))
				.returning({ step: runSteps.step }),
		);
		if (res.length === 0)
			throw new Error(`failStep without beginStep: ${runId}/${step}`);
	}

	async steps(runId: string): Promise<StepRow[]> {
		return this.handle.db
			.select()
			.from(runSteps)
			.where(eq(runSteps.runId, runId))
			.orderBy(asc(runSteps.seq));
	}

	/** A failed cleanup still owns its writers, task claim and resource slots. */
	async hasPendingCleanup(runId: string): Promise<boolean> {
		const [step] = await this.handle.db
			.select({ status: runSteps.status })
			.from(runSteps)
			.where(
				and(eq(runSteps.runId, runId), eq(runSteps.step, "reap_leftovers")),
			);
		return step !== undefined && step.status !== "done";
	}

	/**
	 * Returns whatever the step journaled into `result` (child run id, task id
	 * map, ...) regardless of status, or null. Guarded steps journal before the
	 * side effect, so a crash resumes with the same identifiers.
	 */
	async journalGuard(runId: string, step: string): Promise<unknown> {
		const [row] = await this.handle.db
			.select({ result: runSteps.result })
			.from(runSteps)
			.where(and(eq(runSteps.runId, runId), eq(runSteps.step, step)));
		return row?.result ?? null;
	}

	// ---------- run facts ----------

	/** Persist environment names only before any remote provider submission. */
	async bindWorkloadSecrets(
		runId: string,
		names: readonly string[],
		binding: string | null,
	): Promise<void> {
		const normalized = [...new Set(names)].sort();
		if (normalized.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
			throw new Error("invalid workload secret environment name");
		}
		await this.handle.db
			.update(runs)
			.set({ workloadSecretNames: normalized, workloadSecretBinding: binding })
			.where(eq(runs.id, runId));
	}

	/** Overwrite declared capabilities with the driver's verified hello. */
	async setCapabilities(
		runId: string,
		caps: RunCapabilitiesInput,
	): Promise<void> {
		const capabilities = normalizeRunCapabilities(caps);
		await this.handle.withTx(async (tx) => {
			await tx.update(runs).set({ capabilities }).where(eq(runs.id, runId));
			await recordRunFact(tx, {
				runId,
				fact: "capabilities",
				provenance: "sandbox-reported",
				value: capabilities,
				source: "driver-hello",
			});
		});
	}

	/**
	 * Mark the run as launched with `control/` and `outbox/`, before the launch.
	 * The only thing that lets `control/exit` count as the host's own record.
	 */
	async markRunDirSplit(runId: string): Promise<void> {
		await this.handle.db
			.update(runs)
			.set({ runDirLayout: "split" })
			.where(eq(runs.id, runId));
	}

	/** What the agent left at `outbox/exit`. Stored as a claim, never read for a verdict. */
	async recordAgentExitClaim(
		runId: string,
		claim: ExitFactValue,
	): Promise<void> {
		await recordRunFact(this.handle.db, {
			runId,
			fact: "agent_exit_claim",
			provenance: "sandbox-reported",
			value: claim,
			source: "outbox-exit",
		});
	}

	/** The host's import of a clone result, and apart from it the helper's claim. */
	async recordResultImport(
		runId: string,
		event: ResultImportEvent,
	): Promise<void> {
		const { claim, ...observed } =
			event.outcome === "imported" ? event : { ...event, claim: undefined };
		await recordRunFact(this.handle.db, {
			runId,
			fact: "result_import",
			provenance: "host-observed",
			value: observed,
			source: "host-git-import",
		});
		if (claim) {
			await recordRunFact(this.handle.db, {
				runId,
				fact: "wip_claim",
				provenance: "sandbox-reported",
				value: claim,
				source: "outbox-wip-ack",
			});
		}
	}

	/** Who vouches for this run's facts, for the run views. */
	provenance(runId: string): Promise<RunProvenanceView> {
		return runProvenanceView(this.handle.db, runId);
	}

	/**
	 * The commit the verifier passed, as read by the host; null clears it after
	 * a failed verification. The merge queue lands only this commit.
	 */
	async recordVerifiedSha(runId: string, sha: string | null): Promise<void> {
		await this.handle.db
			.update(runs)
			.set({ verifiedSha: sha })
			.where(eq(runs.id, runId));
	}

	/** The agent's MFW_REPORT, as a claim. */
	async recordReportFact(runId: string, report: unknown): Promise<void> {
		await recordRunFact(this.handle.db, {
			runId,
			fact: "report",
			provenance: "sandbox-reported",
			value: report,
			source: "report-file",
		});
	}

	/** Keep what remains of a pruned transcript; folded from the agent's own events. */
	async recordTranscriptSummary(
		runId: string,
		summary: Record<string, unknown>,
	): Promise<void> {
		await this.handle.withTx(async (tx) => {
			await tx
				.update(runs)
				.set({ transcriptSummary: summary })
				.where(eq(runs.id, runId));
			await recordRunFact(tx, {
				runId,
				fact: "transcript_summary",
				provenance: "sandbox-reported",
				value: summary,
				source: "transcript",
			});
		});
	}

	/**
	 * Persist the run's activity and detail. Appends `run.activity_changed`
	 * only when the activity itself changed; a detail-only change (another
	 * pending approval, a new question) is written silently. Not a lifecycle
	 * transition: `state` is untouched.
	 */
	async setActivity(
		runId: string,
		activity: RunActivity,
		detail: RunActivityDetail,
	): Promise<{ changed: boolean; from: RunActivity | null }> {
		return this.withEvents(async (tx, events) => {
			const [prev] = await tx
				.select({ activity: runs.activity, taskId: runs.taskId })
				.from(runs)
				.where(eq(runs.id, runId));
			if (!prev) return { changed: false, from: null };
			const from = isRunActivity(prev.activity) ? prev.activity : null;
			await tx
				.update(runs)
				.set({
					activity,
					activityDetail: detail as unknown as Record<string, unknown>,
				})
				.where(eq(runs.id, runId));
			await recordRunFact(tx, {
				runId,
				fact: "activity",
				provenance: "sandbox-reported",
				value: { activity, detail },
				source: "transcript",
			});
			if (from === activity) return { changed: false, from };
			events.push(
				await appendEvent(tx, {
					type: "run.activity_changed",
					runId,
					...(prev.taskId ? { taskId: prev.taskId } : {}),
					payload: {
						from,
						to: activity,
						...(detail.question ? { question: detail.question } : {}),
						...(detail.stallCause ? { stallCause: detail.stallCause } : {}),
						...(detail.pendingApprovals.length
							? { pendingApprovals: detail.pendingApprovals.length }
							: {}),
					},
				}),
			);
			return { changed: true, from };
		});
	}

	/**
	 * Persist the scope watchdog's last sample (`runs.scope_sample`). Appends
	 * `run.scope_changed` only when the level moved (ok, warn, violation);
	 * new counts at the same level are written silently.
	 */
	async setScopeSample(
		runId: string,
		sample: {
			level: "ok" | "warn" | "violation";
			files: number;
			outside: number;
			foreign: number;
		} & Record<string, unknown>,
	): Promise<{ changed: boolean }> {
		return this.withEvents(async (tx, events) => {
			const [prev] = await tx
				.select({ scopeSample: runs.scopeSample, taskId: runs.taskId })
				.from(runs)
				.where(eq(runs.id, runId));
			if (!prev) return { changed: false };
			const prevLevel = prev.scopeSample?.level;
			const from =
				prevLevel === "ok" || prevLevel === "warn" || prevLevel === "violation"
					? prevLevel
					: null;
			await tx
				.update(runs)
				.set({ scopeSample: sample })
				.where(eq(runs.id, runId));
			await recordRunFact(tx, {
				runId,
				fact: "scope",
				provenance: "host-observed",
				value: sample,
				source: "scope-watchdog",
			});
			if (from === sample.level) return { changed: false };
			events.push(
				await appendEvent(tx, {
					type: "run.scope_changed",
					runId,
					...(prev.taskId ? { taskId: prev.taskId } : {}),
					payload: {
						from,
						level: sample.level,
						files: sample.files,
						outside: sample.outside,
						foreign: sample.foreign,
					},
				}),
			);
			return { changed: true };
		});
	}

	/**
	 * Persist a live run's sampled usage totals (`runs.usage_live`) and announce
	 * `run.usage_sampled`. The final `usage` and the ledger are written by
	 * finalize and are not touched. The figures are the run's cumulative totals
	 * as its tool reports them, and they count against spending caps while the
	 * run has booked nothing: so a stored total only ever rises, and a figure
	 * that is not one is dropped (`spendAmount`). Returns false for a run that
	 * is gone or no longer live.
	 */
	async recordUsageSample(
		runId: string,
		sample: { tokensIn: number; tokensOut: number; costUsd?: number },
	): Promise<boolean> {
		return this.withEvents(async (tx, events) => {
			const [prev] = await tx
				.select({
					taskId: runs.taskId,
					state: runs.state,
					usageLive: runs.usageLive,
				})
				.from(runs)
				.where(eq(runs.id, runId));
			if (!prev || isTerminalRunState(prev.state)) return false;
			const highest = (
				before: number | undefined,
				now: number | undefined,
				max: number,
			): number | undefined => {
				const a = spendAmount(before, max);
				const b = spendAmount(now, max);
				return a === null && b === null ? undefined : Math.max(a ?? 0, b ?? 0);
			};
			const was = prev.usageLive ?? {};
			const tokensIn =
				highest(was.inputTokens, sample.tokensIn, MAX_SPEND_TOKENS) ?? 0;
			const tokensOut =
				highest(was.outputTokens, sample.tokensOut, MAX_SPEND_TOKENS) ?? 0;
			const costUsd = highest(was.costUsd, sample.costUsd, MAX_SPEND_USD);
			const cost: { costUsd?: number } =
				costUsd !== undefined ? { costUsd } : {};
			await tx
				.update(runs)
				.set({
					usageLive: {
						inputTokens: tokensIn,
						outputTokens: tokensOut,
						...(cost as Record<string, number>),
					},
				})
				.where(eq(runs.id, runId));
			await recordRunFact(tx, {
				runId,
				fact: "usage_live",
				provenance: "sandbox-reported",
				value: sample,
				source: "transcript",
			});
			events.push(
				await appendEvent(tx, {
					type: "run.usage_sampled",
					runId,
					...(prev.taskId ? { taskId: prev.taskId } : {}),
					payload: { tokensIn, tokensOut, ...cost },
				}),
			);
			return true;
		});
	}

	/**
	 * Upsert the run's subagents (`run_subagents`) from its transcript fold;
	 * announces `run.subagents_changed` when one started or finished.
	 */
	async recordSubagents(
		runId: string,
		subs: readonly SubagentFold[],
	): Promise<void> {
		await this.withEvents(async (tx, events) => {
			const event = await writeRunSubagents(tx, runId, subs);
			await recordRunFact(tx, {
				runId,
				fact: "subagents",
				provenance: "sandbox-reported",
				value: { count: subs.length },
				source: "transcript",
			});
			if (event) events.push(event);
		});
	}

	/**
	 * Record the harness's own session id (`runs.native_session_id`). Silent
	 * (no event) and idempotent; a changed id replaces the old one, since a
	 * driver that restarts its session reports the new handle. Returns whether
	 * the row changed.
	 */
	async recordNativeSession(
		runId: string,
		nativeSessionId: string,
	): Promise<boolean> {
		if (!nativeSessionId) return false;
		return this.handle.withTx(async (tx) => {
			const rows = await tx
				.update(runs)
				.set({ nativeSessionId })
				.where(
					and(
						eq(runs.id, runId),
						or(
							isNull(runs.nativeSessionId),
							ne(runs.nativeSessionId, nativeSessionId),
						),
					),
				)
				.returning({ id: runs.id });
			if (rows.length === 0) return false;
			await recordRunFact(tx, {
				runId,
				fact: "native_session",
				provenance: "sandbox-reported",
				value: { nativeSessionId },
				source: "transcript",
			});
			return true;
		});
	}

	/** The run's process is gone: state → "ended" plus the exit facts. */
	async recordExit(
		runId: string,
		exit: {
			exitCode?: number | null;
			killReason?: KillReason;
			outcome: RunOutcome;
			evidence?: FactEvidence;
		},
	): Promise<RunRow | null> {
		return this.transition(runId, "ended", {
			...(exit.evidence ? { evidence: exit.evidence } : {}),
			exitCode: exit.exitCode ?? null,
			killReason: exit.killReason ?? null,
			outcome: exit.outcome,
		});
	}

	/** Terminal state + finishedAt. */
	async finish(
		runId: string,
		state: RunState,
		note?: string,
	): Promise<RunRow | null> {
		return this.transition(runId, state, {
			finishedAt: new Date(),
			...(note ? { note } : {}),
		});
	}

	// ---------- run dir access ----------

	/**
	 * Where a run's files are: the one place a run's folder is named. The id is
	 * one plain file name, and `.mfw/runs` (which a pull can replace with a
	 * link) is refused each time. A holder of the string does not ask again.
	 */
	runDir(runId: string): string {
		// A name that can only be a folder directly here, in the shape a run id
		// has, and no link on the way to it.
		const name = assertSafeName("run id", runId);
		assertRunId(name);
		const dir = join(this.runsDir, name);
		stateFiles(dir).checkSync(dir);
		return dir;
	}

	/** Byte-offset read for UI polling: never loads more than the delta.
	 *  A missing file reads as empty (the run may not have produced it yet). */
	async readOutput(
		runId: string,
		file: "events.jsonl" | "raw.log",
		offset = 0,
	): Promise<{ chunk: string; size: number; complete: boolean }> {
		// Resolve the id through the run table before it becomes a path segment.
		if (!(await this.get(runId))) throw new Error(`unknown run ${runId}`);
		const dir = this.runDir(runId);
		const path = file === "events.jsonl" ? runEventsPath(dir) : join(dir, file);
		// The outbox is agent-writable: never follow a link out of it, never block on a
		// FIFO, and only read a regular file (security review X9).
		const read = await readRegularFile(path, 1024 * 1024, offset);
		if (!read) return { chunk: "", size: 0, complete: true };
		const { buffer: buf, size } = read;
		const start = Math.min(Math.max(0, offset), size);
		const bytesRead = buf.byteLength;
		if (bytesRead === 0) return { chunk: "", size, complete: true };
		let bytesReturned = bytesRead;
		if (file === "events.jsonl" && start + bytesRead < size) {
			// Don't end a capped read mid-JSONL-record (the next read would start
			// mid-line). Fall back to the full buffer only for a giant malformed line.
			const lastNewline = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
			if (lastNewline >= 0) bytesReturned = lastNewline + 1;
		}
		return {
			chunk: buf.subarray(0, bytesReturned).toString("utf8"),
			// Next byte cursor; less than the file size when the 1 MiB cap hit.
			size: start + bytesReturned,
			complete: start + bytesReturned >= size,
		};
	}
}
