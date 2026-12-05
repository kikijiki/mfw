import { createHash } from "node:crypto";
import type { ProjectDbHandle } from "@mfw/db/client";
import { SPEND_SOURCE_PROVENANCE } from "@mfw/db/provenance";
import { runs, spendLedger } from "@mfw/db/schema";
import { isTerminalRunState } from "@mfw/db/spans";
import { MAX_SPEND_TOKENS, spendAmount } from "@mfw/db/spend";
import {
	and,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	like,
	lt,
	or,
	type SQL,
} from "drizzle-orm";
import type { Dimension } from "../../../plugin-api/src/resource.ts";
import { isBrainTurnRun } from "../brain-runtime/turn-run.ts";
import {
	type CountedSpend,
	type CountedUnit,
	countUnit,
	sumUnits,
	total,
	type UnitSpend,
} from "../spend-count.ts";
import type { EstimateCover } from "../spend-estimate.ts";
import { coverOfAll, coverOfRental, readRentals } from "../spend-rentals.ts";
import { ownedChargeKey, type ResourceStore } from "./store.ts";

const DIMENSION = "spend";
/** Token counts are stored in thousands, so a month of tokens stays exact. */
const TOKENS_PER_UNIT = 1_000;
const UNIT_SECONDS = { m: 60, h: 3_600, d: 86_400 } as const;
/**
 * The largest amount the ledger stores exactly. A larger figure saturates
 * here, so it exhausts the budget instead of failing the evaluation that
 * would have enforced it.
 */
const MAX_AMOUNT = Math.floor(Number.MAX_SAFE_INTEGER / 1_000_000);

function storable(amount: number): number {
	return Number.isFinite(amount)
		? Math.max(0, Math.min(amount, MAX_AMOUNT))
		: 0;
}

/** One unit's figure as a pool holds it. */
interface Charge {
	entryKey: string;
	amount: number;
	atMs: number;
}

export interface BudgetWindowRef {
	id: string;
	key: string;
	kind: "agent" | "resource" | "brain";
	scope: "project" | "machine";
	window: string;
	unit: "usd" | "tokens" | "slot_hours";
	limit: number;
}

/** One project's ledger, and the binding (`projectRef`) it is charged as. */
export interface Ledger {
	handle: ProjectDbHandle;
	ref: string;
}

/** A unit as counted, and which of the ledgers it was read from. */
export interface LedgerUnit extends CountedUnit {
	ledger: number;
	/** The rental time this unit's estimate was charged for, where recorded. */
	covers?: EstimateCover | null;
}

export interface BudgetMeasure extends CountedSpend {
	units: LedgerUnit[];
	/** The rental time all of `estimated` was charged for; null: not all known. */
	estimateCovers: EstimateCover | null;
}

type WindowSpec = Extract<Dimension, { kind: "window" }>["window"];

function windowSpec(window: string): WindowSpec {
	if (window === "day" || window === "week" || window === "month") {
		return { type: "calendar", period: window, tz: "UTC" };
	}
	if (window === "hour") return { type: "rolling", seconds: 3_600 };
	const match = /^([1-9][0-9]*)([mhd])$/.exec(window);
	if (!match) throw new Error(`invalid budget window '${window}'`);
	return {
		type: "rolling",
		seconds:
			Number(match[1]) * UNIT_SECONDS[match[2] as keyof typeof UNIT_SECONDS],
	};
}

function amountOf(
	unit: BudgetWindowRef["unit"],
	source: string | null,
	row: {
		usd: number | null;
		tokensIn: number | null;
		tokensOut: number | null;
	},
): number {
	if (unit === "usd") return spendAmount(row.usd) ?? 0;
	const count = (n: number | null) => spendAmount(n, MAX_SPEND_TOKENS) ?? 0;
	if (unit === "tokens") {
		// A slot-time row keeps slot-seconds in `tokens_in`: not tokens.
		if (source === "host_slot_time") return 0;
		return count(row.tokensIn) + count(row.tokensOut);
	}
	// Slot-time rows carry slot-seconds in `tokens_in`.
	return count(row.tokensIn) / 3_600;
}

/**
 * The RunPod account is one per machine: the host's charges carry one key, and
 * every `runpod:...` budget counts them.
 */
export const RUNPOD_ACCOUNT_KEY = "runpod:account";

/** Whether a spend account key is one this budget counts. */
export function accountMatches(budgetKey: string, accountKey: string): boolean {
	if (accountKey === RUNPOD_ACCOUNT_KEY && budgetKey.startsWith("runpod:"))
		return true;
	return budgetKey.endsWith("*")
		? accountKey.startsWith(budgetKey.slice(0, -1))
		: accountKey === budgetKey;
}

function accountFilter(budget: BudgetWindowRef): SQL | undefined {
	if (budget.kind === "brain") return eq(spendLedger.kind, "brain");
	const own = budget.key.endsWith("*")
		? like(spendLedger.accountKey, `${budget.key.slice(0, -1)}%`)
		: eq(spendLedger.accountKey, budget.key);
	return budget.key.startsWith("runpod:")
		? or(own, eq(spendLedger.accountKey, RUNPOD_ACCOUNT_KEY))
		: own;
}

/** The key a run's reported spend is booked under (`RunRegistry.transition`). */
export function accountOfRun(run: {
	routing: Record<string, unknown> | null;
	providerId: string | null;
}): string {
	return typeof run.routing?.holdKey === "string"
		? run.routing.holdKey
		: (run.providerId ?? "unknown");
}

/**
 * One ledger's spend for a budget in a window, attributed to units: the booked
 * rows grouped by run, and what runs report that is not booked yet. A run's
 * so-far figure counts while it is live, and stays a floor under what it booked.
 */
async function readUnits(
	handle: ProjectDbHandle,
	budget: BudgetWindowRef,
	bounds: { start: number; end: number },
	now: number,
): Promise<(UnitSpend & { covers?: EstimateCover | null })[]> {
	const rentals = await readRentals(handle.db);
	const rows = await handle.db
		.select({
			id: spendLedger.id,
			ts: spendLedger.ts,
			runId: spendLedger.runId,
			taskId: spendLedger.taskId,
			source: spendLedger.source,
			usd: spendLedger.usd,
			tokensIn: spendLedger.tokensIn,
			tokensOut: spendLedger.tokensOut,
		})
		.from(spendLedger)
		.where(
			and(
				gte(spendLedger.ts, new Date(bounds.start)),
				lt(spendLedger.ts, new Date(bounds.end)),
				accountFilter(budget),
				budget.unit === "slot_hours"
					? eq(spendLedger.source, "host_slot_time")
					: undefined,
			),
		);
	const units = new Map<
		string,
		UnitSpend & { covers?: EstimateCover | null }
	>();
	const unitOf = (
		unit: string,
		runId: string | null,
		taskId: string | null,
		at: number,
	): UnitSpend & { covers?: EstimateCover | null } => {
		let u = units.get(unit);
		if (!u) {
			u = {
				unit,
				runId,
				taskId,
				measured: 0,
				estimated: 0,
				booked: 0,
				live: 0,
				at,
			};
			units.set(unit, u);
		}
		u.taskId ??= taskId;
		u.at = Math.max(u.at, at);
		return u;
	};
	for (const r of rows) {
		const u = unitOf(
			r.runId ?? `row:${r.id}`,
			r.runId,
			r.taskId,
			r.ts.getTime(),
		);
		const amount = amountOf(budget.unit, r.source, r);
		// A source this build does not know is read as reported, the weaker claim.
		const provenance = SPEND_SOURCE_PROVENANCE[r.source];
		if (provenance === "host-observed")
			u.measured = total([u.measured, amount]);
		else if (provenance === "host-estimate") {
			u.estimated = total([u.estimated ?? 0, amount]);
			// One estimate row per run.
			u.covers = coverOfRental(
				r.runId ? rentals[r.runId] : undefined,
				amount,
				bounds.start,
			);
		} else u.booked = total([u.booked, amount]);
	}
	if (budget.unit === "slot_hours") return [...units.values()];

	const live = await handle.db
		.select({
			id: runs.id,
			kind: runs.kind,
			label: runs.label,
			state: runs.state,
			taskId: runs.taskId,
			routing: runs.routing,
			providerId: runs.providerId,
			usageLive: runs.usageLive,
			startedAt: runs.startedAt,
			finishedAt: runs.finishedAt,
		})
		.from(runs)
		.where(
			and(
				isNotNull(runs.usageLive),
				or(
					isNull(runs.finishedAt),
					gte(runs.finishedAt, new Date(bounds.start)),
				),
			),
		);
	const candidates = live.filter((run) => {
		// A resumed lead turn reports its whole conversation's running total:
		// only the turn's own part is counted, when it is booked.
		if (isBrainTurnRun(run)) return false;
		if (
			budget.kind === "brain"
				? run.kind !== "brain"
				: !accountMatches(budget.key, accountOfRun(run))
		)
			return false;
		if (units.has(run.id)) return true;
		const ended = run.finishedAt?.getTime() ?? null;
		// A live run's figure belongs to the window now is in; an ended run's to
		// the one it ended in.
		return isTerminalRunState(run.state)
			? ended !== null && ended >= bounds.start && ended < bounds.end
			: now >= bounds.start && now < bounds.end;
	});
	// A run booked in another window is counted there, not again here.
	const elsewhere = new Set<string>();
	const unbooked = candidates.filter((c) => !units.has(c.id)).map((c) => c.id);
	for (let i = 0; i < unbooked.length; i += 400) {
		const found = await handle.db
			.select({ runId: spendLedger.runId })
			.from(spendLedger)
			.where(
				and(
					inArray(spendLedger.runId, unbooked.slice(i, i + 400)),
					inArray(spendLedger.source, ["run_usage", "brain_usage"]),
				),
			);
		for (const f of found) if (f.runId) elsewhere.add(f.runId);
	}
	for (const run of candidates) {
		if (elsewhere.has(run.id)) continue;
		const u = run.usageLive ?? {};
		const amount = amountOf(budget.unit, null, {
			usd: u.costUsd ?? null,
			tokensIn: u.inputTokens ?? null,
			tokensOut: u.outputTokens ?? null,
		});
		if (amount <= 0 && !units.has(run.id)) continue;
		const at = run.finishedAt?.getTime() ?? Math.min(now, bounds.end - 1);
		unitOf(run.id, run.id, run.taskId, at).live = amount;
	}
	return [...units.values()];
}

/** Whether a budget's figure can hold mfw's estimate of a RunPod charge. */
const canHoldEstimates = (budget: BudgetWindowRef): boolean =>
	budget.unit === "usd" &&
	budget.kind !== "brain" &&
	accountMatches(budget.key, RUNPOD_ACCOUNT_KEY);

/**
 * Budget usage as core windows. Each budget is a pool whose window holds one
 * settled charge per unit, at what that unit counts, so a machine-wide total is
 * one read and survives a project being detached. A budget that can hold
 * estimates has a second pool of each unit's estimated part, so a detached
 * project's estimate is still known as one.
 */
export class BudgetWindows {
	private readonly defined = new Map<string, string>();
	/** Per budget and ledger, the charges last copied, to skip an unchanged pass. */
	private readonly copied = new Map<string, string>();

	constructor(private readonly store: ResourceStore) {}

	private poolIdOf(budget: BudgetWindowRef, ref: string): string {
		// A project's own budget is its binding's: a later project of the same
		// name, or a copy, starts with nothing of it.
		const owner = budget.scope === "machine" ? "machine" : `project:${ref}`;
		const hash = createHash("sha256")
			// "units": one charge per run. The pools of one charge per row are left behind.
			.update(`units\0${owner}\0${budget.id}\0${budget.unit}\0${budget.window}`)
			.digest("hex")
			.slice(0, 24);
		return `budget.b${hash}`;
	}

	private async ensurePool(
		poolId: string,
		budget: BudgetWindowRef,
		title = `Budget ${budget.id}`,
	): Promise<void> {
		const limit = storable(
			budget.unit === "tokens" ? budget.limit / TOKENS_PER_UNIT : budget.limit,
		);
		const signature = `${limit}`;
		if (this.defined.get(poolId) === signature) return;
		await this.store.definePool({
			id: poolId,
			title,
			dimensions: [
				{
					kind: "window",
					name: DIMENSION,
					unit: budget.unit,
					limit,
					window: windowSpec(budget.window),
				},
			],
			providerHardLimit: false,
			maxObservationAgeMs: null,
		});
		this.defined.set(poolId, signature);
	}

	/**
	 * What this budget has used in the window, in the budget's own unit: each
	 * unit's reported spend clipped to its ceiling, the host's own figure never
	 * lowered. A detached project's last counted charges stay in the total (as
	 * reported ones: the weaker claim).
	 */
	async measure(
		budget: BudgetWindowRef,
		bounds: { start: number; end: number },
		ledgers: readonly Ledger[],
		/** The binding whose budget this is, for a project-scoped one. */
		ref: string,
		opts: {
			/** One unit's ceiling on this budget; `ledger` indexes `ledgers`. */
			ceilingOf: (unit: UnitSpend, ledger: number) => number;
			now: number;
		},
	): Promise<BudgetMeasure> {
		const poolId = this.poolIdOf(budget, ref);
		await this.ensurePool(poolId, budget);
		const estimatePool = canHoldEstimates(budget)
			? poolId.replace(/^budget\.b/, "budget.e")
			: null;
		if (estimatePool)
			await this.ensurePool(
				estimatePool,
				budget,
				`Budget ${budget.id}, mfw's estimate`,
			);
		const scale = budget.unit === "tokens" ? TOKENS_PER_UNIT : 1;
		const units: LedgerUnit[] = [];
		// A unit's id comes from a project database, so each binding's charge for
		// it is a row of its own: none lowers or overwrites another's, attached or
		// not. Two ledgers naming the same unit add up.
		const charges = new Map<string, Charge>();
		const estimates = new Map<string, Charge>();
		for (const [ledger, from] of ledgers.entries()) {
			const read = await readUnits(from.handle, budget, bounds, opts.now);
			const counted = read.map((u) => ({
				...countUnit(u, opts.ceilingOf(u, ledger)),
				ledger,
			}));
			units.push(...counted);
			for (const u of counted) {
				const add = (to: Map<string, Charge>, pool: string, amount: number) => {
					const entryKey = ownedChargeKey(pool, bounds.start, from.ref, u.unit);
					const prior = to.get(entryKey);
					to.set(entryKey, {
						entryKey,
						amount: storable(amount / scale + (prior?.amount ?? 0)),
						atMs: Math.max(
							Math.min(Math.max(u.at, bounds.start), bounds.end - 1),
							prior?.atMs ?? 0,
						),
					});
				};
				add(charges, poolId, u.counted);
				// A unit with no estimate has no charge here: its rows only grow.
				if (estimatePool && u.estimated > 0)
					add(estimates, estimatePool, u.estimated);
			}
		}
		const owner = budget.scope === "machine" ? "machine" : ref;
		const attached = sumUnits(units);
		/** What a pool holds beyond the attached ledgers: detached desks'. */
		const beyond = async (
			pool: string,
			own: Map<string, Charge>,
			here: number,
		) => {
			await this.copy(pool, bounds.start, owner, [...own.values()]);
			const stored =
				(await this.store.budgetTotal(
					pool,
					DIMENSION,
					bounds.start,
					bounds.end,
				)) * scale;
			return stored - here > 1e-3 ? stored - here : 0;
		};
		const gone = await beyond(poolId, charges, attached.used);
		const goneEstimated = estimatePool
			? Math.min(
					gone,
					await beyond(estimatePool, estimates, attached.estimated),
				)
			: 0;
		return {
			...attached,
			used: total([attached.used, gone]),
			// A detached desk's estimate stays one. The rest of its charges read as
			// reported, the weaker claim.
			estimated: total([attached.estimated, goneEstimated]),
			reportedTotal: total([attached.reportedTotal, gone - goneEstimated]),
			// A detached desk's share carries no record of its time.
			estimateCovers: goneEstimated > 0 ? null : coverOfAll(units),
			units,
		};
	}

	/** Copy a window's charges into a pool, unless they are as last copied. */
	private async copy(
		poolId: string,
		start: number,
		projectId: string,
		charges: Charge[],
	): Promise<void> {
		const memo = `${poolId}\0${start}`;
		const signature = createHash("sha256")
			.update(JSON.stringify(charges))
			.digest("hex");
		if (charges.length === 0 || this.copied.get(memo) === signature) return;
		await this.store.syncCharges({
			poolId,
			dimension: DIMENSION,
			projectId,
			charges,
		});
		this.copied.set(memo, signature);
	}
}
