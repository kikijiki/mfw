import { type AnyColumn, and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { ProjectDb, ProjectDbTx } from "./client.ts";
import { ulid } from "./ids.ts";
import { type SpendKind, type SpendSource, spendLedger } from "./schema.ts";

/**
 * Writers and readers for `spend_ledger`. A run's usage is a final total, so
 * `recordRunUsage` upserts on `(run_id, source)`: re-running finalize ingest
 * never adds a second row. A resumed brain session reports a cumulative total
 * (`total_cost_usd` is the conversation's running sum), so
 * `recordBrainUsage` writes only the delta against the previous total.
 */

type Writer = ProjectDb | ProjectDbTx;

/** A usage envelope in the run-usage vocabulary (`runs.usage`, `decisions.usage`). */
export type SpendUsage = Partial<
	Record<"inputTokens" | "outputTokens" | "costUsd", number>
> &
	Record<string, number | undefined>;

export interface SpendInput {
	kind: SpendKind;
	accountKey: string;
	source: SpendSource;
	runId?: string | null;
	brainSessionId?: string | null;
	taskId?: string | null;
	usd?: number | null;
	tokensIn?: number | null;
	tokensOut?: number | null;
	estimated?: boolean;
	ts?: Date;
}

/** The largest dollar or token figure one row can hold: anything above is stored as this. */
export const MAX_SPEND_USD = 1_000_000_000;
export const MAX_SPEND_TOKENS = 1_000_000_000_000;

/**
 * A reported figure as the ledger may keep it. Figures an agent's tool reports
 * are untrusted, and over-counting is the safe direction for a spending cap:
 * a figure too large to be real (including +Infinity) is clamped to `max`, so
 * it still counts. A negative one is 0, so it can never take spend away.
 * Anything that is not a number (a string, NaN, -Infinity) is no figure.
 */
export function spendAmount(v: unknown, max = MAX_SPEND_USD): number | null {
	if (typeof v !== "number" || Number.isNaN(v) || v === -Infinity) return null;
	return Math.min(Math.max(v, 0), max);
}

const tokens = (v: unknown): number | null => {
	const n = spendAmount(v, MAX_SPEND_TOKENS);
	return n === null ? null : Math.ceil(n);
};

/**
 * Insert one ledger row. With a run id, `(run_id, source)` is the idempotency
 * key: a replay never adds a second row. `keep` ignores it; `raise` keeps, per
 * figure, the larger of the two, so a replay or a late report can add spend and
 * never take any away. `moveTs` also moves the row to the new instant: a charge
 * that is still accruing counts in the window it is accruing in.
 */
export async function recordSpend(
	db: Writer,
	input: SpendInput,
	onConflict: "keep" | "raise" = "keep",
	opts: { moveTs?: boolean } = {},
): Promise<void> {
	const row = {
		id: ulid(),
		ts: input.ts ?? new Date(),
		kind: input.kind,
		accountKey: input.accountKey,
		runId: input.runId ?? null,
		brainSessionId: input.brainSessionId ?? null,
		taskId: input.taskId ?? null,
		usd: spendAmount(input.usd),
		tokensIn: tokens(input.tokensIn),
		tokensOut: tokens(input.tokensOut),
		estimated: input.estimated ?? false,
		source: input.source,
	};
	const q = db.insert(spendLedger).values(row);
	if (onConflict === "keep" || !row.runId) {
		await q.onConflictDoNothing({
			target: [spendLedger.runId, spendLedger.source],
		});
		return;
	}
	await q.onConflictDoUpdate({
		target: [spendLedger.runId, spendLedger.source],
		set: {
			usd: larger(spendLedger.usd, row.usd),
			tokensIn: larger(spendLedger.tokensIn, row.tokensIn),
			tokensOut: larger(spendLedger.tokensOut, row.tokensOut),
			accountKey: row.accountKey,
			taskId: row.taskId,
			...(opts.moveTs ? { ts: row.ts } : {}),
		},
	});
}

/** The two rows one rental's charge is held in: what was listed, and mfw's estimate. */
const RENTAL_SOURCES = ["runpod_billing", "runpod_estimate"] as const;

const nanos = (n: number) => Math.round(n * 1e9) / 1e9;

/**
 * Bring a rental's charge up to `totalUsd`. What that adds goes to the row of
 * what it was worked out from: a listed price (`runpod_billing`), or mfw's
 * estimate where none was listed (`runpod_estimate`), so the two are never one
 * figure. Nothing is lowered, and both rows move to `ts`: a rental counts, in
 * full, where its latest charge falls. Returns what the rental was held at
 * before (`booked`, up to `lastBookedAt`; null: never charged) and what this
 * charge `added`.
 */
export async function bookRentalSpend(
	tx: ProjectDbTx,
	input: {
		runId: string;
		taskId?: string | null;
		accountKey: string;
		totalUsd: number;
		estimate: boolean;
		ts: Date;
	},
): Promise<{ booked: number; added: number; lastBookedAt: number | null }> {
	const rows = await tx
		.select({
			source: spendLedger.source,
			usd: spendLedger.usd,
			ts: spendLedger.ts,
		})
		.from(spendLedger)
		.where(
			and(
				eq(spendLedger.runId, input.runId),
				inArray(spendLedger.source, [...RENTAL_SOURCES]),
			),
		);
	const held = new Map(rows.map((r) => [r.source, r.usd ?? 0]));
	const booked = [...held.values()].reduce((a, b) => a + b, 0);
	const added = Math.max(0, nanos(input.totalUsd - booked));
	const target = input.estimate ? "runpod_estimate" : "runpod_billing";
	for (const source of RENTAL_SOURCES) {
		const usd = nanos(
			(held.get(source) ?? 0) + (source === target ? added : 0),
		);
		if (!held.has(source) && usd <= 0) continue;
		await recordSpend(
			tx,
			{
				kind: "resource",
				accountKey: input.accountKey,
				source,
				runId: input.runId,
				taskId: input.taskId,
				usd,
				// Either way a price times an age, never an invoice.
				estimated: true,
				ts: input.ts,
			},
			"raise",
			{ moveTs: true },
		);
	}
	return {
		booked,
		added,
		lastBookedAt:
			rows.length === 0 ? null : Math.max(...rows.map((r) => r.ts.getTime())),
	};
}

/** SQL: what of the ledger's dollars is mfw's estimate. */
export const estimatedUsdSql = sql<number>`COALESCE(SUM(CASE WHEN ${spendLedger.source} = 'runpod_estimate' THEN ${spendLedger.usd} ELSE 0 END), 0)`;

/** SQL: the larger of a stored figure and a new one, either of which may be absent. */
function larger(column: AnyColumn, value: number | null) {
	return sql`CASE WHEN ${column} IS NULL THEN ${value} WHEN ${value} IS NULL THEN ${column} ELSE MAX(${column}, ${value}) END`;
}

/** A finished run's usage at finalize ingest: exactly one `run_usage` row per run, however often ingest repeats. */
export async function recordRunUsage(
	db: Writer,
	input: {
		runId: string;
		taskId?: string | null;
		accountKey: string;
		usage: SpendUsage | null | undefined;
		ts?: Date;
	},
): Promise<void> {
	const u = input.usage;
	if (!u || Object.keys(u).length === 0) return;
	await recordSpend(
		db,
		{
			kind: "agent",
			accountKey: input.accountKey,
			source: "run_usage",
			runId: input.runId,
			taskId: input.taskId,
			usd: spendAmount(u.costUsd),
			tokensIn: tokens(u.inputTokens),
			tokensOut: tokens(u.outputTokens),
			// A subscription CLI that reports tokens but no dollars is not a measured cost.
			estimated: spendAmount(u.costUsd) === null,
			ts: input.ts,
		},
		"raise",
	);
}

/**
 * Delta of a cumulative figure against the previous cumulative total of the
 * same native session. A total that went backwards means the session
 * restarted (rollover), so the new total is all new spend.
 */
export function cumulativeDelta(
	cumulative: number | null | undefined,
	previous: number | null | undefined,
): number | null {
	const now = spendAmount(cumulative);
	if (now === null) return null;
	const before = spendAmount(previous) ?? 0;
	return now >= before ? round(now - before) : now;
}

/** Float noise from subtracting two running sums must not leak into a budget. */
function round(n: number): number {
	return Math.round(n * 1e9) / 1e9;
}

/**
 * A brain call's usage. `cumulative` is the usage as reported (a resumed
 * session's running total); `previous` is the total the last call reported.
 * Pass `previous: null` for a one-shot call, whose usage is its own spend.
 * Returns the delta that was written, so the caller can store `cumulative` as
 * the session's new `last_cost_total`.
 */
export async function recordBrainUsage(
	db: Writer,
	input: {
		runId: string;
		accountKey: string;
		brainSessionId?: string | null;
		taskId?: string | null;
		cumulative: SpendUsage | null | undefined;
		previous?: SpendUsage | null;
		ts?: Date;
		/**
		 * The row already written for this run may be an earlier total of the
		 * same call series: keep the larger figures, at the later instant.
		 */
		running?: boolean;
	},
): Promise<{ usd: number | null; tokensIn: number | null } | null> {
	const c = input.cumulative;
	if (!c || Object.keys(c).length === 0) return null;
	const p = input.previous ?? null;
	const usd = p
		? cumulativeDelta(c.costUsd, p.costUsd)
		: spendAmount(c.costUsd);
	const tokensIn = p
		? cumulativeDelta(c.inputTokens, p.inputTokens)
		: tokens(c.inputTokens);
	const tokensOut = p
		? cumulativeDelta(c.outputTokens, p.outputTokens)
		: tokens(c.outputTokens);
	await recordSpend(
		db,
		{
			kind: "brain",
			accountKey: input.accountKey,
			source: "brain_usage",
			runId: input.runId,
			brainSessionId: input.brainSessionId,
			taskId: input.taskId,
			usd,
			tokensIn,
			tokensOut,
			estimated: spendAmount(c.costUsd) === null,
			ts: input.ts,
		},
		input.running ? "raise" : "keep",
		{ moveTs: input.running === true },
	);
	return { usd, tokensIn };
}

export interface SpendTotals {
	usd: number;
	/** Of `usd`, mfw's estimate: never to be shown as measured. */
	estimatedUsd: number;
	tokensIn: number;
	tokensOut: number;
	rows: number;
}

/** Sum of ledger rows with `ts` in `[since, until)`, optionally for one account, kind or source. */
export async function spendTotals(
	db: Writer,
	opts: {
		since: Date;
		until?: Date;
		accountKey?: string;
		kind?: SpendKind;
		source?: SpendSource;
	},
): Promise<SpendTotals> {
	const where = and(
		gte(spendLedger.ts, opts.since),
		opts.until ? lt(spendLedger.ts, opts.until) : undefined,
		opts.accountKey ? eq(spendLedger.accountKey, opts.accountKey) : undefined,
		opts.kind ? eq(spendLedger.kind, opts.kind) : undefined,
		opts.source ? eq(spendLedger.source, opts.source) : undefined,
	);
	const [row] = await db
		.select({
			usd: sql<number>`COALESCE(SUM(${spendLedger.usd}), 0)`,
			estimatedUsd: estimatedUsdSql,
			// A slot-time row keeps slot-seconds in `tokens_in`: not tokens.
			tokensIn: sql<number>`COALESCE(SUM(CASE WHEN ${spendLedger.source} = 'host_slot_time' THEN 0 ELSE ${spendLedger.tokensIn} END), 0)`,
			tokensOut: sql<number>`COALESCE(SUM(${spendLedger.tokensOut}), 0)`,
			rows: sql<number>`count(*)`,
		})
		.from(spendLedger)
		.where(where);
	return {
		usd: Number(row?.usd ?? 0),
		estimatedUsd: Number(row?.estimatedUsd ?? 0),
		tokensIn: Number(row?.tokensIn ?? 0),
		tokensOut: Number(row?.tokensOut ?? 0),
		rows: Number(row?.rows ?? 0),
	};
}
