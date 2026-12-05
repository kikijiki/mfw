import type { ProjectDb, ProjectDbHandle, ProjectDbTx } from "@mfw/db/client";
import { appendEvent, type EventBus, type StoredEvent } from "@mfw/db/eventlog";
import { brainTurns, engineKv } from "@mfw/db/schema";
import { eq, gte } from "drizzle-orm";
import { type Actor, requireOwner } from "./auth/actor.ts";
import {
	type BudgetEntry,
	budgetEntrySchema,
	loadConfig,
	mutateConfig,
	type StoredBudgets,
} from "./config.ts";
import type { Logger } from "./log.ts";
import type { ProviderHoldStore } from "./provider-holds.ts";
import {
	accountMatches,
	accountOfRun,
	type BudgetMeasure,
	type BudgetWindows,
	type Ledger,
	type LedgerUnit,
} from "./resources/budget-windows.ts";
import type { RunRegistry } from "./run-registry.ts";
import { accrueHostSpend, type LeaseCost } from "./spend-accrual.ts";
import {
	baseCeiling,
	hasOwnCap,
	reached,
	type ShareRule,
} from "./spend-count.ts";
import {
	type EstimateCover,
	isEstimate,
	ofItEstimated,
} from "./spend-estimate.ts";
import type { AdmitOptions, SpendBlock, StartSubject } from "./spend-gate.ts";
import { coverOfAll } from "./spend-rentals.ts";

/**
 * Budgets over the spend ledger (design §7, invariant I7).
 *
 * A budget is what counts against a limit over a window (`spend-count.ts`):
 * what the host measured, plus what runs' tools reported, each run's reported
 * figure only up to its share. The meters draw exactly what `list` returns.
 * Three kinds:
 *
 *  - `agent`: key is a provider hold key (`claude-cli`, `codex-cli@or`).
 *    Exhausted, the account gets a `ProviderHoldStore` hold with reason
 *    `budget`. `routeRun` already skips a held account for project- and
 *    brain-chosen routes and waits (never overrides) for a human-pinned one.
 *  - `resource`: key is `runpod:<acct>` or `host:<id>`. Exhausted, no new
 *    admission may depend on it (`holdFor`).
 *  - `brain`: the project brain's own spend, any harness.
 *
 * Reaching a cap is a PAUSE THAT ASKS THE OWNER, never a stop of the host's own
 * accord. Each crossing is one `SpendPause` (a budget's, or one run's own
 * share): the live runs it covers are told to hold at their next turn
 * boundary (nothing is killed), the brain stops starting turns, and a note on
 * the desk offers to raise the cap, continue once, or stop. Only the owner's
 * "stop" stops anything.
 *
 * Transition state lives in `engine_kv.budgets` and the pauses in
 * `engine_kv.spend_pauses`, written in the same transaction as the event that
 * announces them, so a restart or a second evaluation never repeats an event or
 * a note. Windows are UTC.
 */

export type BudgetKind = "agent" | "resource" | "brain";
export type BudgetUnit = "usd" | "tokens" | "slot_hours";
export type BudgetScope = "project" | "machine";
export type BudgetPhase = "ok" | "warned" | "exhausted";

export interface WindowBounds {
	start: number;
	end: number;
}

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** The window containing `now`: calendar (UTC) for hour/day/week/month, epoch-aligned buckets for `<n>m|h|d`. */
export function windowBounds(window: string, now: number): WindowBounds {
	const d = new Date(now);
	switch (window) {
		case "hour": {
			const start = Math.floor(now / 3_600_000) * 3_600_000;
			return { start, end: start + 3_600_000 };
		}
		case "day": {
			const start = Date.UTC(
				d.getUTCFullYear(),
				d.getUTCMonth(),
				d.getUTCDate(),
			);
			return { start, end: start + 86_400_000 };
		}
		case "week": {
			const day = (d.getUTCDay() + 6) % 7; // Monday = 0
			const start =
				Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) -
				day * 86_400_000;
			return { start, end: start + 7 * 86_400_000 };
		}
		case "month":
			return {
				start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1),
				end: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1),
			};
	}
	const m = /^([1-9][0-9]*)([mhd])$/.exec(window);
	if (!m) throw new Error(`invalid budget window '${window}'`);
	const len = Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
	const start = Math.floor(now / len) * len;
	return { start, end: start + len };
}

/** Whether two keys name the same thing; a trailing `*` matches by prefix on either side. */
export function keyMatches(a: string, b: string): boolean {
	if (a === b) return true;
	if (a.endsWith("*") && b.startsWith(a.slice(0, -1))) return true;
	if (b.endsWith("*") && a.startsWith(b.slice(0, -1))) return true;
	return false;
}

/** The resource keys a task consumes: declared resources, and the target's own account. */
export function resourceKeysOfTask(task: {
	requiresResources?: readonly (string | { id: string })[] | null;
	executionTarget?: string | null;
}): string[] {
	const keys: string[] = [];
	for (const r of task.requiresResources ?? [])
		keys.push(typeof r === "string" ? r : r.id);
	const target = task.executionTarget ?? "local";
	if (target === "runpod") keys.push("runpod:*");
	else if (target.startsWith("ssh:")) keys.push(`host:${target.slice(4)}`);
	return keys;
}

export interface ResolvedBudget {
	/** `agent:claude-cli`, `resource:runpod:main`, `brain`. */
	id: string;
	key: string;
	kind: BudgetKind;
	scope: BudgetScope;
	window: string;
	unit: BudgetUnit;
	limit: number;
	warnAt: number | null;
	/** The cap each run has of its own on this budget (`runLimit`), if any. */
	runLimit: number | null;
	/** Without `runLimit`: the fraction of the limit one run's reports may fill. */
	runShare: number | null;
	/** What the owner configured. `limit` is this, or lower when the lead lowered it. */
	setting: number;
	/** The same budget's looser limit in the other scope, which a raise past it meets. */
	otherLimit: number | null;
}

/** What a budget's open crossings hold right now, for the meters' words. */
export interface BudgetWaits {
	/** The budget's own limit: runs wait on it, or nothing runs and it holds new work. */
	limit: "paused" | "held" | null;
	/** Runs still going that wait at their own cap. */
	running: number;
	/** Finished runs that used their share: the next run of their task waits (the lead: its next turn). */
	finished: number;
}

export interface BudgetStatus extends ResolvedBudget {
	/**
	 * What counts against the limit: the figure that warns, pauses and holds,
	 * and the one every meter draws. `measured` plus `reported.value`.
	 */
	used: number;
	/** Of `used`, what the host measured itself. */
	measured: number;
	/** Of `used`, mfw's own estimate: apart from `measured` (`spend-estimate.ts`). */
	estimated: number;
	/** The rental time `estimated` was charged for; null: not all of it is recorded. */
	estimateCovers: EstimateCover | null;
	/** Of `used`, what runs' tools reported (booked, or still running). */
	reported: { value: number; provenance: "sandbox-reported" };
	/** Of `reported.value`, what is not booked yet: runs still going. */
	running: number;
	/** Reported past runs' shares: not counted against this limit, and shown. */
	beyond: number;
	/** Everything runs' tools reported here, counted or past their shares. */
	reportedTotal: number;
	/** Crossings of this budget that wait for the owner. */
	pauses: number;
	waits: BudgetWaits;
	fraction: number;
	windowStart: number;
	windowResetsAt: number;
	phase: BudgetPhase;
	/** A hold is in force because of this budget. */
	held: boolean;
}

interface StoredState {
	windowStart: number;
	phase: BudgetPhase;
	limit: number;
}
type StateMap = Record<string, StoredState>;

type PauseStatus =
	/** Waiting for the owner; what it covers is held. */
	| "open"
	| "continued"
	| "raised"
	| "stopped"
	/** What was crossed no longer is: the window turned, or the limit moved. */
	| "lapsed";

interface PauseFigures {
	/** What counted against the cap that was crossed. */
	used: number;
	measured: number;
	/** mfw's own estimate. Absent in a pause saved before there was one. */
	estimated?: number;
	/** The rental time `estimated` was charged for, where all of it is recorded. */
	estimateCovers?: EstimateCover | null;
	/** `used - measured - estimated`: from the agents' tools. */
	told: number;
	/** Reported past the share: the run's own cap sees it, the budget does not. */
	beyond: number;
	/** The whole budget at the same moment. */
	budgetUsed: number;
	/** Of `budgetUsed`, mfw's estimate. Absent as `estimated` is. */
	budgetEstimated?: number;
	budgetLimit: number;
	/** Everything the tools reported on this budget, past runs' shares included. */
	reportedTotal: number;
	/** The budget's own `beyond`: part of `reportedTotal` it does not count. */
	budgetBeyond: number;
}

/** Where the crossed budget's limit comes from, for the note's words and a raise. */
interface PauseLimits {
	setting: number;
	/** The limit in force is below the setting because the lead lowered it. */
	lowered: boolean;
	other: number | null;
}

/** The rule that gave a run its own cap. */
interface PauseShare {
	rule: "runLimit" | "runShare" | "default" | "whole";
	/** `runShare` and `default`: the fraction of the limit. */
	fraction: number | null;
	/** What the owner's raises added to this run's cap. */
	granted: number;
}

/** One crossing: of a budget (`shared`), or of one run's own cap on it (`run`). */
export interface SpendPause {
	id: string;
	budgetId: string;
	key: string;
	kind: BudgetKind;
	scope: BudgetScope;
	unit: BudgetUnit;
	window: string;
	windowStart: number;
	resetsAt: number;
	target: "run" | "shared";
	/** `run`: the run (for the lead, the turn) whose own cap was reached. */
	runId: string | null;
	taskId: string | null;
	/** The cap that was reached. */
	cap: number;
	at: number;
	status: PauseStatus;
	figures: PauseFigures;
	limits: PauseLimits;
	/** `run`: why its cap is what it is. */
	share?: PauseShare;
	/** The live runs of this project the pause covers. */
	runIds: string[];
	resolvedAt?: number;
	/** Runs the owner let carry on: by "continue once", or by starting them over the limit. */
	exempt?: string[];
	/** `continued` with nothing running: one more run may start. */
	oneMoreStart?: boolean;
	/** `continued`, the lead: one more turn, then it asks again. */
	oneMoreTurn?: boolean;
}

interface PauseState {
	pauses: Record<string, SpendPause>;
	/** Runs told to hold, so each is told once and released when no pause covers it. */
	held: string[];
	pausedBrain: boolean;
	/** Host charges were accrued up to here. */
	accruedAt?: number;
}

const PAUSES_KEY = "spend_pauses";
/** Raises the owner gave one run's own cap, kept beside that run's ledger. */
const GRANTS_KEY = "spend_grants";
const grantKey = (budgetId: string, runId: string) => `${budgetId}|${runId}`;

type PauseAction = "raise" | "continue_once" | "stop";

export class SpendPauseError extends Error {
	constructor(
		readonly code: "invalid_amount" | "nothing_running" | "budget_gone",
		message: string,
	) {
		super(message);
		this.name = "SpendPauseError";
	}
}

/** The largest raise one answer can give, in the budget's unit. */
const MAX_RAISE = 1_000_000_000;

const micros = (n: number) => Math.round(n * 1e6) / 1e6;

function waitsOf(open: readonly SpendPause[]): BudgetWaits {
	const out: BudgetWaits = { limit: null, running: 0, finished: 0 };
	for (const p of open) {
		if (p.target === "shared")
			out.limit = p.runIds.length > 0 ? "paused" : "held";
		else if (p.runIds.length > 0) out.running++;
		else if (holdsSomething(p)) out.finished++;
	}
	return out;
}

/**
 * Whether an open pause holds any work. A run's own cap, crossed by a run that
 * has ended, holds only what comes after it: the next run of its task, or the
 * lead's next turn. With neither, its note is only for reading.
 */
export function holdsSomething(p: SpendPause): boolean {
	return (
		p.target === "shared" ||
		p.runIds.length > 0 ||
		p.taskId !== null ||
		p.kind === "brain"
	);
}

function shareOf(b: ResolvedBudget, ceiling: number, base: number): PauseShare {
	const granted = Math.max(0, micros(ceiling - base));
	if (b.runLimit !== null) return { rule: "runLimit", fraction: null, granted };
	if (b.runShare !== null)
		return { rule: "runShare", fraction: b.runShare, granted };
	const fraction = b.limit > 0 ? base / b.limit : 1;
	return fraction < 1
		? { rule: "default", fraction, granted }
		: { rule: "whole", fraction: null, granted };
}

const ruleOf = (b: ResolvedBudget): ShareRule => ({
	kind: b.kind,
	scope: b.scope,
	limit: b.limit,
	runLimit: b.runLimit,
	runShare: b.runShare,
});

function unitOf(e: BudgetEntry): { unit: BudgetUnit; limit: number } {
	if (e.limitUsd !== undefined) return { unit: "usd", limit: e.limitUsd };
	if (e.limitTokens !== undefined)
		return { unit: "tokens", limit: e.limitTokens };
	return { unit: "slot_hours", limit: e.limitSlotHours as number };
}

function flatten(b: StoredBudgets | undefined, scope: BudgetScope) {
	const out: ResolvedBudget[] = [];
	const push = (kind: BudgetKind, key: string, e: BudgetEntry) => {
		const { unit, limit } = unitOf(e);
		out.push({
			id: kind === "brain" ? "brain" : `${kind}:${key}`,
			key,
			kind,
			scope,
			window: e.window,
			unit,
			limit,
			warnAt: e.warnAt ?? null,
			runLimit: e.runLimit ?? null,
			runShare: e.runShare ?? null,
			setting: limit,
			otherLimit: null,
		});
	};
	for (const [k, e] of Object.entries(b?.agents ?? {})) push("agent", k, e);
	for (const [k, e] of Object.entries(b?.resources ?? {}))
		push("resource", k, e);
	if (b?.brain) push("brain", "brain", b.brain);
	return out;
}

/**
 * Machine and project budgets as one list. A project may only tighten a
 * machine ceiling: for the same key and unit the lower limit wins, and a
 * different unit keeps both (the stricter trips first).
 */
export function resolveBudgets(
	machine: StoredBudgets | undefined,
	project: StoredBudgets | undefined,
): ResolvedBudget[] {
	const out = flatten(machine, "machine");
	for (const p of flatten(project, "project")) {
		const same = out.findIndex(
			(m) => m.id === p.id && m.scope === "machine" && m.unit === p.unit,
		);
		const m = same >= 0 ? out[same] : undefined;
		if (m && m.limit < p.limit) {
			// the machine ceiling is tighter
			out[same] = { ...m, otherLimit: p.limit };
			continue;
		}
		if (m) out.splice(same, 1);
		out.push(m ? { ...p, otherLimit: m.limit } : p);
	}
	return out;
}

export interface BudgetServiceDeps {
	handle: ProjectDbHandle;
	bus: EventBus;
	log: Logger;
	mfwHome: string;
	project: string;
	/**
	 * This project's binding (`projectRef`): what its own budget windows, holds
	 * and charges are filed under on the host. Never the name, which a later
	 * project may take.
	 */
	ref: string;
	/** Project budgets from the boot config, used until the config file has an entry for this project. */
	stored?: StoredBudgets;
	holds: Pick<ProviderHoldStore, "hold" | "clear" | "activeAll">;
	/** Where usage is counted: one core window per budget. */
	windows: Pick<BudgetWindows, "measure">;
	registry: Pick<RunRegistry, "list">;
	/** Stop a live run (`RunEngine.stop`). Only ever on the owner's "stop". */
	stopRun: (runId: string) => Promise<void>;
	/** Hold a live run at its next turn boundary, or let it go on (`RunEngine.hold`). */
	holdRun: (runId: string, held: boolean) => Promise<void>;
	/** What the host knows a RunPod lease costs; reads the account store only. */
	leaseCost?: (leaseRef: string) => Promise<LeaseCost | null>;
	/** The resources a live run's lease holds. */
	heldResources?: (runId: string) => Promise<readonly string[]>;
	/** Machine-scoped budgets sum these ledgers. Absent = this project's own. */
	ledgers?: () => Ledger[];
	/** Place or lift the budget's own hold on the lead; no other hold of it. */
	pauseBrain?: (paused: boolean) => Promise<void>;
	now?: () => number;
	/** `tick()` evaluates at most this often. */
	minIntervalMs?: number;
}

/** States in which a run's driver can still be held at a turn boundary. */
const HOLDABLE = ["starting", "running"] as const;

interface ConfiguredBudgets {
	machine: StoredBudgets | undefined;
	project: StoredBudgets | undefined;
}

export class BudgetService {
	private readonly now: () => number;
	private lastTick = 0;
	private loaded = false;
	/** taskId -> the open pause of one of its runs, read by `holdFor`. */
	private pausedTasks = new Map<string, { key: string; until: number }>();
	/** id -> hold for exhausted resource budgets, read by `holdFor`. */
	private exhaustedResources = new Map<
		string,
		{
			key: string;
			until: number;
			used: number;
			estimated: number;
			limit: number;
			unit: BudgetUnit;
		}
	>();
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly deps: BudgetServiceDeps) {
		this.now = deps.now ?? (() => Date.now());
	}

	// ------------------------------------------------------------------
	// configuration
	// ------------------------------------------------------------------

	/** The limits as the file last gave them in full. */
	private lastGood: ConfiguredBudgets | null = null;

	async config(): Promise<ConfiguredBudgets> {
		// A file that cannot be read in full throws: falling back would drop
		// the machine's limits without a word, and the chokepoint refuses
		// instead. An absent file is a fresh install, not an error.
		const file = await loadConfig(this.deps.mfwHome);
		const entry = file.projects.find((p) => p.name === this.deps.project);
		this.lastGood = {
			machine: file.budgets,
			// The file is the truth once it has the project: removing the last
			// budget must not resurrect the boot-time copy.
			project: entry ? entry.budgets : this.deps.stored,
		};
		return this.lastGood;
	}

	/** Configured budgets with the brain's lowered limits applied (`set_budget`). */
	async resolved(given?: ConfiguredBudgets): Promise<ResolvedBudget[]> {
		const ceilings = await this.ceilings(given);
		const lowered = await this.readOverrides();
		return ceilings.map((b) => {
			const o = lowered[b.id];
			return o !== undefined && o < b.limit ? { ...b, limit: o } : b;
		});
	}

	/** The human-configured budgets, before the brain's lowering. */
	private async ceilings(given?: ConfiguredBudgets): Promise<ResolvedBudget[]> {
		const c = given ?? (await this.config());
		return resolveBudgets(c.machine, c.project);
	}

	/**
	 * The brain's `set_budget`: lower (or restore toward) a limit, never above
	 * the configured ceiling, never a different unit or window.
	 */
	async checkBrainLimit(input: {
		budget: string;
		limitUsd?: number;
		limitTokens?: number;
		window?: string;
	}): Promise<
		| { ok: true; id: string; limit: number; ceiling: number; unit: BudgetUnit }
		| { ok: false; code: string; message: string; fix: string }
	> {
		const all = await this.ceilings();
		const b =
			all.find((x) => x.id === input.budget) ??
			all.find((x) => x.key === input.budget);
		if (!b) {
			return {
				ok: false,
				code: "ceiling_unknown",
				message: `no budget ceiling is configured for '${input.budget}': the brain may only lower a limit a human configured`,
				fix: "Ask the owner to add the budget in Settings → Budgets.",
			};
		}
		const given =
			input.limitUsd !== undefined
				? { unit: "usd" as const, v: input.limitUsd }
				: input.limitTokens !== undefined
					? { unit: "tokens" as const, v: input.limitTokens }
					: null;
		const field = b.unit === "tokens" ? "limitTokens" : "limitUsd";
		if (!given || given.v <= 0) {
			return {
				ok: false,
				code: "invalid_limit",
				message: "set_budget needs a limitUsd or limitTokens greater than zero",
				fix: `Pass ${field} for ${b.id}.`,
			};
		}
		if (given.unit !== b.unit) {
			return {
				ok: false,
				code: "unit_mismatch",
				message: `${b.id} is measured in ${b.unit}, not ${given.unit}`,
				fix: `Pass ${field}.`,
			};
		}
		if (input.window !== undefined && input.window !== b.window) {
			return {
				ok: false,
				code: "window_fixed",
				message: `${b.id} has a ${b.window} window; the brain cannot change it`,
				fix: "Omit window.",
			};
		}
		if (given.v > b.limit) {
			return {
				ok: false,
				code: "above_ceiling",
				message: `${given.v} exceeds the configured ceiling ${b.limit} for ${b.id}: the brain may only lower a budget`,
				fix: "Ask the owner to raise the budget in Settings → Budgets.",
			};
		}
		return {
			ok: true,
			id: b.id,
			limit: given.v,
			ceiling: b.limit,
			unit: b.unit,
		};
	}

	async applyBrainLimit(input: {
		budget: string;
		limitUsd?: number;
		limitTokens?: number;
		window?: string;
	}): Promise<{ id: string; limit: number }> {
		const v = await this.checkBrainLimit(input);
		if (!v.ok) throw new Error(v.message);
		const o = await this.readOverrides();
		o[v.id] = v.limit;
		const record = o as unknown as Record<string, unknown>;
		await this.deps.handle.db
			.insert(engineKv)
			.values({ key: "budget_overrides", value: record, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value: record, updatedAt: new Date() },
			});
		await this.evaluate();
		return { id: v.id, limit: v.limit };
	}

	private async readOverrides(): Promise<Record<string, number>> {
		return {
			...(await readKv<Record<string, number>>(
				this.deps.handle,
				"budget_overrides",
			)),
		};
	}

	/** Set (entry) or remove (null) one budget. `brain` takes `key: "brain"`. */
	async set(input: {
		/** The owner's setting. The lead lowers a limit through its own tool. */
		by: Actor;
		scope: BudgetScope;
		kind: BudgetKind;
		key: string;
		entry: BudgetEntry | null;
	}): Promise<BudgetStatus[]> {
		requireOwner(input.by);
		const entry = input.entry ? budgetEntrySchema.parse(input.entry) : null;
		await this.write(input.scope, input.kind, input.key, entry);
		await this.evaluate();
		return this.list();
	}

	private async write(
		scope: BudgetScope,
		kind: BudgetKind,
		key: string,
		entry: BudgetEntry | null,
	): Promise<void> {
		const input = { scope, kind, key };
		await mutateConfig(this.deps.mfwHome, (config) => {
			let target: { budgets?: StoredBudgets };
			if (input.scope === "machine") target = config;
			else {
				const p = config.projects.find((x) => x.name === this.deps.project);
				if (!p)
					throw new Error(
						`project '${this.deps.project}' is not in the machine config`,
					);
				target = p;
			}
			const b: StoredBudgets = { ...(target.budgets ?? {}) };
			if (input.kind === "brain") {
				if (entry) b.brain = entry;
				else delete b.brain;
			} else {
				const field = input.kind === "agent" ? "agents" : "resources";
				const rec = { ...(b[field] ?? {}) };
				if (entry) rec[input.key] = entry;
				else delete rec[input.key];
				if (Object.keys(rec).length) b[field] = rec;
				else delete b[field];
			}
			if (Object.keys(b).length) target.budgets = b;
			else delete target.budgets;
		});
	}

	// ------------------------------------------------------------------
	// reading
	// ------------------------------------------------------------------

	async list(): Promise<BudgetStatus[]> {
		const state = await this.readState();
		const { pauses } = await this.readPauses();
		const now = this.now();
		const out: BudgetStatus[] = [];
		const held: Record<string, { reason: string }[]> = await this.deps.holds
			.activeAll()
			.catch(() => ({}));
		for (const b of await this.resolved()) {
			const w = windowBounds(b.window, now);
			const m = await this.measure(b, w);
			const { used } = m;
			const over = reached(used, b.limit);
			const st = state[b.id];
			const open = Object.values(pauses).filter(
				(p) => p.budgetId === b.id && p.status === "open",
			);
			const phase: BudgetPhase = over
				? "exhausted"
				: st && st.windowStart === w.start && st.phase === "warned"
					? "warned"
					: b.warnAt !== null && used / b.limit >= b.warnAt
						? "warned"
						: "ok";
			out.push({
				...b,
				used,
				measured: m.measured,
				estimated: m.estimated,
				estimateCovers: m.estimateCovers,
				reported: {
					value: Math.max(
						0,
						Math.round((used - m.measured - m.estimated) * 1e6) / 1e6,
					),
					provenance: "sandbox-reported",
				},
				running: m.running,
				beyond: m.beyond,
				reportedTotal: m.reportedTotal,
				pauses: open.length,
				waits: waitsOf(open),
				fraction: b.limit > 0 ? used / b.limit : 0,
				windowStart: w.start,
				windowResetsAt: w.end,
				phase,
				held:
					b.kind === "agent"
						? (held[b.key]?.some((h) => h.reason === "budget") ?? false)
						: phase === "exhausted" && b.kind === "resource",
			});
		}
		return out;
	}

	async get(id: string): Promise<BudgetStatus | null> {
		return (await this.list()).find((b) => b.id === id || b.key === id) ?? null;
	}

	/**
	 * Why this task may not start: a run of it waits at its own spending cap, or
	 * a resource budget it depends on is exhausted. Rate-limited re-evaluation
	 * first, so a window that rolled over releases the task.
	 */
	async holdFor(task: {
		id?: string;
		requiresResources?: readonly (string | { id: string })[] | null;
		executionTarget?: string | null;
	}): Promise<{ key: string; until: number; reason: string } | null> {
		await this.tick();
		const paused = task.id ? this.pausedTasks.get(task.id) : undefined;
		if (paused) {
			return {
				...paused,
				reason: "budget pause: a run of this task waits for your answer",
			};
		}
		if (this.exhaustedResources.size === 0) return null;
		const keys = resourceKeysOfTask(task);
		for (const h of this.exhaustedResources.values()) {
			if (!keys.some((k) => keyMatches(h.key, k))) continue;
			return { key: h.key, until: h.until, reason: exhaustedReason(h) };
		}
		return null;
	}

	// ------------------------------------------------------------------
	// evaluation
	// ------------------------------------------------------------------

	/** Evaluate when the last pass is older than `minIntervalMs`. Never throws. */
	async tick(): Promise<void> {
		const gap = this.deps.minIntervalMs ?? 5_000;
		if (this.loaded && this.now() - this.lastTick < gap) return;
		try {
			await this.evaluate();
		} catch (e) {
			this.deps.log.warn({ err: e }, "budget evaluation failed");
		}
	}

	/**
	 * The chokepoint's question (`spend-gate.ts`): counted now, never from an
	 * earlier pass and never from a provider hold. A count that fails refuses:
	 * the error is the caller's.
	 */
	admit(subject: StartSubject, opts: AdmitOptions): Promise<SpendBlock[]> {
		return this.serialized(() => this.admitNow(subject, opts));
	}

	private async admitNow(
		subject: StartSubject,
		opts: AdmitOptions,
	): Promise<SpendBlock[]> {
		// The run being admitted is not one of the live runs yet: counting it
		// would hold it, or let it use up the owner's "one more run" unasked.
		const measures = await this.evaluateNow(subject.runId);
		const state = await this.readPauses();
		const all = Object.values(state.pauses);
		const blocks: SpendBlock[] = [];
		/** Shared crossings this start goes past, to write against its run. */
		const passed: SpendPause[] = [];
		const lead = subject.kind === "brain";

		for (const { b, w, m } of measures) {
			if (b.kind === "brain" || !reached(m.used, b.limit)) continue;
			if (!(await this.covers(b, subject))) continue;
			const pause = all.find(
				(p) =>
					p.budgetId === b.id &&
					p.target === "shared" &&
					p.windowStart === w.start &&
					p.cap === b.limit,
			);
			if (pause && subject.runId && pause.exempt?.includes(subject.runId))
				continue;
			if (pause?.oneMoreStart) {
				// The one more run needs the lead's turn that starts it.
				if (!lead) passed.push(pause);
				continue;
			}
			if (b.kind === "agent" && opts.ownerConfirmed) {
				if (pause) passed.push(pause);
				continue;
			}
			blocks.push({
				why: b.kind === "agent" ? "agent" : "resource",
				key: b.key,
				until: w.end,
				reason: exhaustedReason({ ...m, limit: b.limit, unit: b.unit }),
			});
		}

		for (const p of all) {
			if (p.status !== "open") continue;
			if (lead && p.kind === "brain") {
				blocks.push({
					why: "lead",
					key: p.key,
					until: p.resetsAt,
					reason: "a spending pause of the lead waits for your answer",
				});
			} else if (
				!opts.byOwner &&
				p.target === "run" &&
				p.taskId !== null &&
				p.taskId === subject.taskId &&
				p.runId !== subject.runId
			) {
				blocks.push({
					why: "task",
					key: p.key,
					until: p.resetsAt,
					reason: "budget pause: a run of this task waits for your answer",
				});
			}
		}

		const runId = subject.runId;
		if (blocks.length === 0 && opts.record && runId && passed.length > 0) {
			for (const p of passed) {
				p.exempt = [...new Set([...(p.exempt ?? []), runId])];
				p.runIds = p.runIds.filter((r) => r !== runId);
				p.oneMoreStart = false;
			}
			await this.writePauses(state);
		}
		return blocks;
	}

	/** Whether what is about to start would spend against `b`. */
	private async covers(
		b: ResolvedBudget,
		subject: StartSubject,
	): Promise<boolean> {
		if (accountMatches(b.key, subject.accountKey)) return true;
		if (b.kind !== "resource") return false;
		const declared = resourceKeysOfTask({
			requiresResources: subject.requiresResources,
			executionTarget: subject.hostId
				? `ssh:${subject.hostId}`
				: subject.executionTarget,
		});
		if (declared.some((k) => keyMatches(b.key, k))) return true;
		return this.runUses(
			{
				id: subject.runId ?? "",
				executionTarget: subject.executionTarget ?? "local",
				hostId: subject.hostId ?? null,
			},
			b.key,
		);
	}

	private serialized<T>(work: () => Promise<T>): Promise<T> {
		const run = this.chain.then(work);
		this.chain = run.catch(() => {});
		return run;
	}

	/** Serialized: two overlapping passes would race the transition state. */
	evaluate(): Promise<void> {
		return this.serialized(async () => {
			// A file broken while the server runs must not switch the limits off:
			// what is live goes on being counted against the last good ones. A
			// start still asks the file itself, and is refused (`admit`).
			const given = await this.config().catch((error) => {
				if (!this.lastGood) throw error;
				this.deps.log.warn(
					{ err: error },
					"config.json cannot be read: the last good limits stay in force",
				);
				return this.lastGood;
			});
			await this.evaluateNow(null, given);
		});
	}

	private async evaluateNow(
		launching: string | null = null,
		given?: ConfiguredBudgets,
	): Promise<Measured[]> {
		this.lastTick = this.now();
		const now = this.now();
		const accrued = await this.accrue(now);
		const budgets = await this.resolved(given);
		const state = await this.readState();
		const next: StateMap = { ...state };
		const measures: Measured[] = [];
		for (const b of budgets) {
			const w = windowBounds(b.window, now);
			const m = await this.measure(b, w);
			measures.push({ b, w, m });
			const used = m.used;
			const fraction = b.limit > 0 ? used / b.limit : 0;
			const prev = state[b.id];
			const over = reached(used, b.limit);
			const rolled = prev !== undefined && prev.windowStart !== w.start;
			let phase: BudgetPhase = rolled ? "ok" : (prev?.phase ?? "ok");
			let announce: Parameters<typeof appendEvent>[1] | null = null;
			const meta = { key: b.key, kind: b.kind, unit: b.unit };
			const counted = { used, ...estimatedFact(m.estimated) };

			if (prev?.phase === "exhausted" && (rolled || !over)) {
				announce = {
					type: "budget.restored",
					payload: {
						key: b.key,
						kind: b.kind,
						reason: rolled ? "window_reset" : "limit_raised",
					},
				};
				phase = "ok";
			}
			if (over && phase !== "exhausted") {
				phase = "exhausted";
				announce = {
					type: "budget.exhausted",
					payload: {
						...meta,
						...counted,
						limit: b.limit,
						windowResetsAt: w.end,
					},
				};
			} else if (!over && phase !== "exhausted") {
				const warn = b.warnAt !== null && fraction >= b.warnAt;
				if (warn && phase === "ok") {
					phase = "warned";
					announce = {
						type: "budget.threshold",
						payload: {
							...meta,
							...counted,
							limit: b.limit,
							fraction,
							windowResetsAt: w.end,
						},
					};
				} else if (!warn && phase === "warned") phase = "ok";
			}
			next[b.id] = { windowStart: w.start, phase, limit: b.limit };

			if (announce) {
				const event = announce;
				// The transition and its event commit together: no repeat on restart.
				const stored = await this.deps.handle.withTx(async (tx) => {
					const e = await appendEvent(tx, event, now);
					await this.writeState(next, tx);
					return e;
				});
				this.deps.bus.publish([stored]);
			}
		}
		const known = new Set(budgets.map((b) => b.id));
		for (const [id, st] of Object.entries(state)) {
			if (known.has(id)) continue;
			// A budget that was removed: lift what it held and forget it.
			if (st.phase === "exhausted" && id.startsWith("agent:"))
				await this.clearBudgetHold(id.slice(6));
			delete next[id];
		}
		await this.writeState(next);
		const starting = await this.evaluatePauses(
			measures,
			accrued,
			now,
			launching,
		);
		await this.applyHolds(measures, starting, state, next);
		this.loaded = true;
		return measures;
	}

	/** Write the host's own charges (RunPod leases, remote slot time) before counting. */
	private async accrue(now: number): Promise<number | undefined> {
		const { accruedAt } = await this.readPauses();
		try {
			await accrueHostSpend(this.deps.handle, {
				now,
				since: accruedAt ?? 0,
				...(this.deps.leaseCost ? { leaseCost: this.deps.leaseCost } : {}),
			});
			return now;
		} catch (e) {
			this.deps.log.warn({ err: e }, "host spend accrual failed");
			return accruedAt;
		}
	}

	/**
	 * Open, update and lapse the pauses from what was just measured. Returns the
	 * budgets that may start one more run on the owner's "continue once".
	 */
	private async evaluatePauses(
		measures: readonly Measured[],
		accruedAt: number | undefined,
		now: number,
		launching: string | null,
	): Promise<Set<string>> {
		const state = await this.readPauses();
		if (accruedAt !== undefined) state.accruedAt = accruedAt;
		const live = (await this.liveRuns()).filter((r) => r.id !== launching);
		const turns = Object.values(state.pauses).some((p) => p.oneMoreTurn)
			? await this.deps.handle.db
					.select({
						startedAt: brainTurns.startedAt,
						status: brainTurns.status,
					})
					.from(brainTurns)
					.where(gte(brainTurns.startedAt, new Date(0)))
			: [];
		const opened: SpendPause[] = [];
		const crossing = new Set<string>();

		const cross = (
			base: Omit<
				SpendPause,
				"id" | "status" | "at" | "runIds" | "figures" | "cap"
			>,
			cap: number,
			figures: PauseFigures,
			runIds: string[],
		) => {
			const id = `budget:${base.budgetId}:${base.windowStart}:${base.runId ?? "all"}:${cap}`;
			crossing.add(id);
			const prior = state.pauses[id];
			if (
				prior &&
				(prior.status === "continued" || prior.status === "stopped")
			) {
				// The lead's one more turn has been used: ask again.
				const used =
					prior.oneMoreTurn &&
					turns.some(
						(t) =>
							t.status !== "running" &&
							t.startedAt.getTime() >= (prior.resolvedAt ?? 0),
					);
				if (!used) {
					prior.figures = figures;
					return;
				}
			}
			if (prior?.status === "open") {
				prior.figures = figures;
				prior.limits = base.limits;
				if (base.share) prior.share = base.share;
				prior.runIds = runIds.filter((r) => !prior.exempt?.includes(r));
				return;
			}
			const pause: SpendPause = {
				...base,
				id,
				cap,
				figures,
				runIds,
				status: "open",
				at: now,
			};
			state.pauses[id] = pause;
			opened.push(pause);
		};

		for (const { b, w, m } of measures) {
			const base = {
				budgetId: b.id,
				key: b.key,
				kind: b.kind,
				scope: b.scope,
				unit: b.unit,
				window: b.window,
				windowStart: w.start,
				resetsAt: w.end,
				limits: {
					setting: b.setting,
					lowered: b.limit < b.setting,
					other: b.otherLimit,
				},
			};
			if (reached(m.used, b.limit)) {
				const covered: string[] = [];
				for (const run of live)
					if (await this.charges(run, b)) covered.push(run.id);
				cross(
					{ ...base, target: "shared", runId: null, taskId: null },
					b.limit,
					{
						used: m.used,
						measured: m.measured,
						estimated: m.estimated,
						estimateCovers: m.estimateCovers,
						told: Math.max(0, m.used - m.measured - m.estimated),
						beyond: m.beyond,
						budgetUsed: m.used,
						budgetEstimated: m.estimated,
						budgetLimit: b.limit,
						reportedTotal: m.reportedTotal,
						budgetBeyond: m.beyond,
					},
					covered,
				);
			}
			if (!hasOwnCap(ruleOf(b))) continue;
			const own = this.ownLedger(b);
			for (const u of m.units) {
				if (u.ledger !== own || !u.runId) continue;
				if (u.reported <= 0 || !reached(u.reported, u.ceiling)) continue;
				cross(
					{
						...base,
						target: "run",
						runId: u.runId,
						taskId: u.taskId,
						share: shareOf(b, u.ceiling, baseCeiling(ruleOf(b))),
					},
					u.ceiling,
					unitFigures(u, m, b),
					live.some((r) => r.id === u.runId) ? [u.runId] : [],
				);
			}
		}

		for (const [id, p] of Object.entries(state.pauses)) {
			if (crossing.has(id)) continue;
			if (p.status === "open") {
				p.status = "lapsed";
				p.resolvedAt = now;
				p.runIds = [];
			}
			// An answered crossing is forgotten with its window.
			const current = measures.find((x) => x.b.id === p.budgetId);
			if (!current || current.w.start !== p.windowStart)
				delete state.pauses[id];
		}

		const starting = new Set<string>();
		for (const p of Object.values(state.pauses)) {
			if (p.status !== "continued" || !p.oneMoreStart) continue;
			const budget = measures.find((x) => x.b.id === p.budgetId)?.b;
			let taken: string | undefined;
			if (budget) {
				for (const run of live) {
					if (run.startedAt.getTime() < (p.resolvedAt ?? 0)) continue;
					if (await this.charges(run, budget)) {
						taken = run.id;
						break;
					}
				}
			}
			if (taken) {
				p.exempt = [...(p.exempt ?? []), taken];
				p.oneMoreStart = false;
			} else starting.add(p.budgetId);
		}

		await this.commitPauses(
			state,
			opened.map((p) => ({
				type: "budget.paused",
				...(p.runId ? { runId: p.runId } : {}),
				...(p.taskId ? { taskId: p.taskId } : {}),
				payload: {
					key: p.key,
					kind: p.kind,
					unit: p.unit,
					target: p.target,
					cap: p.cap,
					used: p.figures.used,
					...estimatedFact(p.figures.estimated),
					beyond: p.figures.beyond,
				},
			})),
			now,
		);
		await this.syncRunHolds(state, live);
		await this.syncBrain(state);
		await this.writePauses(state);
		this.pausedTasks = new Map(
			Object.values(state.pauses)
				.filter((p) => p.status === "open" && p.taskId)
				.map((p) => [p.taskId as string, { key: p.key, until: p.resetsAt }]),
		);
		return starting;
	}

	/** Tell the runs an open pause covers to hold, and release the others. */
	private async syncRunHolds(
		state: PauseState,
		live: readonly LiveRun[],
	): Promise<void> {
		const wanted = new Set(
			Object.values(state.pauses)
				.filter((p) => p.status === "open")
				.flatMap((p) => p.runIds),
		);
		const alive = new Set(live.map((r) => r.id));
		const held = new Set(state.held.filter((id) => alive.has(id)));
		for (const id of alive) {
			const want = wanted.has(id);
			if (want === held.has(id)) continue;
			try {
				await this.deps.holdRun(id, want);
				if (want) held.add(id);
				else held.delete(id);
			} catch (e) {
				// Not recorded, so the next pass tells it again.
				this.deps.log.warn({ err: e, runId: id }, "budget hold not delivered");
			}
		}
		state.held = [...held];
	}

	/** The lead starts no turn while a pause of its budget is open. */
	private async syncBrain(state: PauseState): Promise<void> {
		if (!this.deps.pauseBrain) return;
		const wanted = Object.values(state.pauses).some(
			(p) => p.kind === "brain" && p.status === "open",
		);
		if (wanted) {
			// Re-asserted every pass: a new session must start paused too.
			await this.deps.pauseBrain(true);
			state.pausedBrain = true;
		} else if (state.pausedBrain) {
			await this.deps.pauseBrain(false);
			state.pausedBrain = false;
		}
	}

	/** New work: held while a budget is at its cap, unless the owner let one more start. */
	private async applyHolds(
		measures: readonly Measured[],
		starting: ReadonlySet<string>,
		before: StateMap,
		after: StateMap,
	): Promise<void> {
		const exhausted: BudgetService["exhaustedResources"] = new Map();
		for (const { b, w, m } of measures) {
			const over = after[b.id]?.phase === "exhausted" && !starting.has(b.id);
			if (b.kind === "agent") {
				if (over) {
					// Re-asserted every pass: the hold file is advisory and may be lost.
					// Only so routing prefers a free account: no start is refused,
					// or let through, by reading it back.
					await this.deps.holds.hold(b.key, {
						until: w.end,
						reason: "budget",
						project: this.deps.ref,
					});
				} else if (before[b.id]?.phase === "exhausted") {
					await this.clearBudgetHold(b.key);
				}
			} else if (b.kind === "resource" && over) {
				exhausted.set(b.id, {
					key: b.key,
					until: w.end,
					used: m.used,
					estimated: m.estimated,
					limit: b.limit,
					unit: b.unit,
				});
			}
		}
		this.exhaustedResources = exhausted;
	}

	private async liveRuns(): Promise<LiveRun[]> {
		return this.deps.registry.list({ states: [...HOLDABLE] });
	}

	/**
	 * Whether a live run spends against this budget. A lead turn is not held:
	 * the lead is paused as a whole, between turns.
	 */
	private async charges(run: LiveRun, b: ResolvedBudget): Promise<boolean> {
		if (run.kind === "brain") return false;
		if (b.kind === "brain") return false;
		if (b.kind === "agent") return accountMatches(b.key, accountOfRun(run));
		if (accountMatches(b.key, accountOfRun(run))) return true;
		return this.runUses(run, b.key);
	}

	private async runUses(
		run: { id: string; executionTarget: string; hostId: string | null },
		key: string,
	): Promise<boolean> {
		if (run.executionTarget === "runpod" && keyMatches(key, "runpod:*"))
			return true;
		if (run.hostId && keyMatches(key, `host:${run.hostId}`)) return true;
		const held = (await this.deps.heldResources?.(run.id)) ?? [];
		return held.some((resourceId) => keyMatches(key, resourceId));
	}

	/**
	 * This project's own budget hold on the account, and no other's: under its
	 * binding, and under its name, as an earlier version filed it. Another desk
	 * that had that name and is still over its limit files its own hold again,
	 * under its binding, on its next pass.
	 */
	private async clearBudgetHold(key: string): Promise<void> {
		for (const project of [this.deps.ref, this.deps.project])
			await this.deps.holds.clear(key, { source: "budget", project });
	}

	// ------------------------------------------------------------------
	// the owner's answer
	// ------------------------------------------------------------------

	async pauses(): Promise<SpendPause[]> {
		return Object.values((await this.readPauses()).pauses).sort(
			(a, b) => a.at - b.at || a.id.localeCompare(b.id),
		);
	}

	/**
	 * Answer one pause. Idempotent: a pause that is no longer open answers
	 * `alreadyResolved` and nothing is done again.
	 */
	async resolvePause(input: {
		/** A spending pause waits for the owner and nobody else. */
		by: Actor;
		pauseId: string;
		action: PauseAction;
		/** `raise`: how much to add to the cap, in the budget's unit. */
		amount?: number;
	}): Promise<{ status: PauseStatus; alreadyResolved: boolean }> {
		requireOwner(input.by);
		const run = this.chain.then(() => this.resolveNow(input));
		this.chain = run.catch(() => {});
		return run.then(async (result) => {
			if (!result.alreadyResolved) await this.evaluate();
			return result;
		});
	}

	private async resolveNow(input: {
		pauseId: string;
		action: PauseAction;
		amount?: number;
	}): Promise<{ status: PauseStatus; alreadyResolved: boolean }> {
		const now = this.now();
		const state = await this.readPauses();
		const p = state.pauses[input.pauseId];
		if (p?.status !== "open")
			return { status: p?.status ?? "lapsed", alreadyResolved: true };

		if (input.action === "raise") {
			const amount = input.amount;
			if (
				typeof amount !== "number" ||
				!Number.isFinite(amount) ||
				amount <= 0 ||
				amount > MAX_RAISE
			) {
				throw new SpendPauseError(
					"invalid_amount",
					"a raise needs an amount greater than zero",
				);
			}
			if (p.target === "run" && p.runId) {
				const grants = await readGrants(this.deps.handle);
				const k = grantKey(p.budgetId, p.runId);
				grants[k] = (grants[k] ?? 0) + amount;
				await this.writeKv(GRANTS_KEY, grants);
			} else await this.raiseLimit(p, amount);
			p.status = "raised";
		} else if (input.action === "continue_once") {
			p.status = "continued";
			if (p.kind === "brain") {
				// The lead's own turn share needs no count: the next turn has its own.
				if (p.target === "shared") p.oneMoreTurn = true;
			} else if (p.target === "shared") {
				p.exempt = [...p.runIds];
				p.oneMoreStart = p.runIds.length === 0;
			}
		} else {
			if (p.runIds.length === 0) {
				throw new SpendPauseError("nothing_running", "nothing is running");
			}
			for (const id of p.runIds) await this.deps.stopRun(id);
			// A budget's own pause stays open: new work still waits, and the note says so.
			if (p.target === "run") p.status = "stopped";
		}
		if (p.status !== "open") {
			p.resolvedAt = now;
			p.runIds = [];
		}
		await this.commitPauses(
			state,
			[
				{
					type: "budget.pause_resolved",
					...(p.runId ? { runId: p.runId } : {}),
					...(p.taskId ? { taskId: p.taskId } : {}),
					payload: {
						key: p.key,
						kind: p.kind,
						target: p.target,
						action: input.action,
						...(input.action === "raise" ? { amount: input.amount } : {}),
					},
				},
			],
			now,
		);
		return { status: p.status, alreadyResolved: false };
	}

	/**
	 * The owner's raise of a budget. The new limit is the one that was crossed
	 * plus the amount. The owner's setting is never reduced: it moves up only
	 * when the new limit passes it. A lower limit the lead set is lifted as far
	 * as the new limit needs and no further.
	 */
	private async raiseLimit(p: SpendPause, amount: number): Promise<void> {
		const current = (await this.ceilings()).find(
			(b) => b.id === p.budgetId && b.unit === p.unit,
		);
		const c = await this.config();
		const stored = current?.scope === "machine" ? c.machine : c.project;
		const entry =
			p.kind === "brain"
				? stored?.brain
				: p.kind === "agent"
					? stored?.agents?.[p.key]
					: stored?.resources?.[p.key];
		if (!current || !entry)
			throw new SpendPauseError(
				"budget_gone",
				"that budget is not set any more",
			);
		const sum = micros(p.cap + amount);
		const target = p.unit === "tokens" ? Math.ceil(sum) : sum;
		const setting = Math.max(current.setting, target);
		if (setting > current.setting) {
			const raised: BudgetEntry =
				p.unit === "usd"
					? { ...entry, limitUsd: setting }
					: p.unit === "tokens"
						? { ...entry, limitTokens: setting }
						: { ...entry, limitSlotHours: setting };
			await this.write(current.scope, p.kind, p.key, raised);
		}
		const lowered = await this.readOverrides();
		const o = lowered[p.budgetId];
		if (o !== undefined && o < target) {
			if (target >= setting) delete lowered[p.budgetId];
			else lowered[p.budgetId] = target;
			await this.writeKv("budget_overrides", lowered);
		}
	}

	// ------------------------------------------------------------------
	// ledger
	// ------------------------------------------------------------------

	private ledgersOf(b: ResolvedBudget): Ledger[] {
		const own = [{ handle: this.deps.handle, ref: this.deps.ref }];
		return b.scope === "machine" ? (this.deps.ledgers?.() ?? own) : own;
	}

	private handlesOf(b: ResolvedBudget): ProjectDbHandle[] {
		return this.ledgersOf(b).map((ledger) => ledger.handle);
	}

	private ownLedger(b: ResolvedBudget): number {
		return this.handlesOf(b).indexOf(this.deps.handle);
	}

	private async measure(
		b: ResolvedBudget,
		w: WindowBounds,
	): Promise<BudgetMeasure> {
		const ledgers = this.ledgersOf(b);
		// Each ledger's own raises, so every desk counts a shared budget alike.
		const grants = await Promise.all(
			ledgers.map((ledger) => readGrants(ledger.handle)),
		);
		const base = baseCeiling(ruleOf(b));
		return this.deps.windows.measure(b, w, ledgers, this.deps.ref, {
			now: this.now(),
			ceilingOf: (u, ledger) =>
				base + (u.runId ? (grants[ledger]?.[grantKey(b.id, u.runId)] ?? 0) : 0),
		});
	}

	// ------------------------------------------------------------------
	// state
	// ------------------------------------------------------------------

	private async readState(): Promise<StateMap> {
		return (await readKv<StateMap>(this.deps.handle, "budgets")) ?? {};
	}

	private async writeState(
		value: StateMap,
		tx: ProjectDbTx | ProjectDb = this.deps.handle.db,
	): Promise<void> {
		await this.writeKv("budgets", value, tx);
	}

	private async readPauses(): Promise<PauseState> {
		const v = await readKv<Partial<PauseState>>(this.deps.handle, PAUSES_KEY);
		return {
			pauses: v?.pauses ?? {},
			held: v?.held ?? [],
			pausedBrain: v?.pausedBrain ?? false,
			...(v?.accruedAt !== undefined ? { accruedAt: v.accruedAt } : {}),
		};
	}

	private async writePauses(
		value: PauseState,
		tx: ProjectDbTx | ProjectDb = this.deps.handle.db,
	): Promise<void> {
		await this.writeKv(PAUSES_KEY, value, tx);
	}

	/** The pauses and the events that announce them commit together. */
	private async commitPauses(
		state: PauseState,
		events: Parameters<typeof appendEvent>[1][],
		now: number,
	): Promise<void> {
		const stored = await this.deps.handle.withTx(async (tx) => {
			const out: StoredEvent[] = [];
			for (const e of events) out.push(await appendEvent(tx, e, now));
			await this.writePauses(state, tx);
			return out;
		});
		if (stored.length) this.deps.bus.publish(stored);
	}

	private async writeKv(
		key: string,
		value: object,
		tx: ProjectDbTx | ProjectDb = this.deps.handle.db,
	): Promise<void> {
		const record = value as Record<string, unknown>;
		await tx
			.insert(engineKv)
			.values({ key, value: record, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value: record, updatedAt: new Date() },
			});
	}

	/** The pauses that wait for the owner, one note each. */
	async pausesForInbox(): Promise<SpendPause[]> {
		return (await this.pauses()).filter((p) => p.status === "open");
	}
}

type LiveRun = Awaited<ReturnType<RunRegistry["list"]>>[number];

interface Measured {
	b: ResolvedBudget;
	w: WindowBounds;
	m: BudgetMeasure;
}

function unitFigures(
	u: LedgerUnit,
	m: BudgetMeasure,
	b: ResolvedBudget,
): PauseFigures {
	return {
		used: Math.max(u.measured + u.estimated, u.reported),
		measured: u.measured,
		estimated: u.estimated,
		estimateCovers: coverOfAll([u]),
		told: u.reported,
		beyond: u.beyond,
		budgetUsed: m.used,
		budgetEstimated: m.estimated,
		budgetLimit: b.limit,
		reportedTotal: m.reportedTotal,
		budgetBeyond: m.beyond,
	};
}

async function readKv<T>(
	handle: ProjectDbHandle,
	key: string,
): Promise<T | undefined> {
	const [row] = await handle.db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, key));
	return row?.value as T | undefined;
}

async function readGrants(
	handle: ProjectDbHandle,
): Promise<Record<string, number>> {
	return { ...(await readKv<Record<string, number>>(handle, GRANTS_KEY)) };
}

/** An event's fact of the estimate in its `used`, where there is one. */
const estimatedFact = (estimated: number | undefined) =>
	isEstimate(estimated) ? { estimated } : {};

/** Why new work is refused at a full budget. An estimate in the figure is named. */
function exhaustedReason(b: {
	used: number;
	estimated: number;
	limit: number;
	unit: BudgetUnit;
}): string {
	const note = isEstimate(b.estimated)
		? ` (${ofItEstimated(fmt(b.estimated, b.unit))})`
		: "";
	return `budget exhausted: ${fmt(b.used, b.unit)} of ${fmt(b.limit, b.unit)}${note}`;
}

function fmt(n: number, unit: BudgetUnit): string {
	if (unit === "usd") return `$${n.toFixed(2)}`;
	if (unit === "slot_hours") return `${n.toFixed(1)} slot-hours`;
	return `${Math.round(n)} tokens`;
}
