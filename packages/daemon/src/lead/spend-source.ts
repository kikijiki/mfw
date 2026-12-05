import type { ProjectDb } from "@mfw/db/client";
import { spendLedger } from "@mfw/db/schema";
import { estimatedUsdSql } from "@mfw/db/spend";
import { and, gte, lt, sql } from "drizzle-orm";
import type { RunListFilter } from "../run-registry.ts";
import {
	type AccountAgg,
	type BudgetIn,
	buildSpend,
	type CountedBudget,
	countedUsd,
	DAY_MS,
	type DayAgg,
	holdsOf,
	localDays,
	type RunningRun,
	SPEND_TOP_DEFAULT,
	type SpendView,
	type TaskAgg,
	type TzInput,
} from "./spend.ts";

/**
 * The readers behind `lead.spend`. Three grouped reads of the ledger per
 * project (by local day, by account, by card) and the live runs: never a row
 * per event. The local day is bucketed in SQL from the owner's offset, so a
 * ledger of 100,000 rows comes back as a few hundred aggregates.
 */

const LIVE_STATES: NonNullable<RunListFilter["states"]> = [
	"starting",
	"running",
	"ended",
	"finalizing",
	"merging",
];
/** Card titles are read for this many of the biggest cards (plus those with a live run). */
const TITLE_CANDIDATES = 40;

/** The sources whose dollars the host measured itself (`SPEND_SOURCE_PROVENANCE`). */
const HOST_SOURCES = ["runpod_billing", "host_slot_time"];

/** Whose spend a source is: see `recordRunUsage`, `recordBrainUsage` and the resource charges. */
function kindOf(source: string): "agent" | "brain" | "resource" {
	if (source === "run_usage") return "agent";
	if (source === "brain_usage") return "brain";
	return "resource";
}

/** The slice of a project's services the spend view reads, so a test can supply it. */
export interface SpendSource {
	name: string;
	handle: { db: ProjectDb };
	tasks: { titles(ids: Iterable<string>): Map<string, string> };
	registry: {
		list(q: RunListFilter): Promise<
			{
				id: string;
				kind: string;
				taskId: string | null;
				label: string | null;
				usageLive?: { costUsd?: number | null } | null;
			}[]
		>;
	};
	budgets: {
		list(): Promise<
			({
				id: string;
				scope: string;
				unit: string;
				window: string;
				windowStart: number;
				windowResetsAt: number;
			} & CountedBudget)[]
		>;
	};
}

/**
 * The desks a caller may see. An owner sees every desk; a caller bound to one
 * (a restricted token, a brain turn) sees that one and no other. `lead.spend`
 * is owner-only in the manifest, so this is the second lock, not the first:
 * the room can never be summed over a desk the caller could not open alone.
 */
export function visibleSources<T extends { name: string }>(
	principal: { kind: string; project?: string | null },
	sources: readonly T[],
): T[] {
	const bound = principal.project ?? null;
	return bound === null
		? [...sources]
		: sources.filter((s) => s.name === bound);
}

export interface SpendInputs {
	now: number;
	tz: TzInput;
	days: number;
	top?: number;
}

const num = (v: unknown) => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};

/** Ledger aggregates for one project: the day, account and card groups. */
export async function readLedger(
	db: ProjectDb,
	project: string,
	since: number,
	until: number,
	tz: TzInput,
): Promise<{ byDay: DayAgg[]; byAccount: AccountAgg[]; byTask: TaskAgg[] }> {
	const curMs = tz.tzOffsetMinutes * 60_000;
	const beforeMs = tz.before ? tz.before.tzOffsetMinutes * 60_000 : curMs;
	const untilMs = tz.before ? tz.before.untilMs : 0;
	const ts = spendLedger.ts;
	const day = sql<number>`CAST((${ts} + CASE WHEN ${ts} < ${untilMs} THEN ${beforeMs} ELSE ${curMs} END) / ${DAY_MS} AS INTEGER)`;
	const where = and(gte(ts, new Date(since)), lt(ts, new Date(until)));
	// Two scans, not three: one grouped by day, source and account (a few
	// hundred groups: the days and the accounts both fold out of it), one by
	// card. The kind follows from the source (a run's usage is an agent's, a
	// brain call's the lead's, the rest a resource charge): one group key less,
	// and the sort over 100,000 rows is what the time goes on.
	const groups = await db
		.select({
			day,
			source: spendLedger.source,
			accountKey: spendLedger.accountKey,
			usd: sql<number>`COALESCE(SUM(${spendLedger.usd}), 0)`,
			rows: sql<number>`count(*)`,
			// Slot time has no price and is not tokens: not an "unpriced" row.
			unpriced: sql<number>`SUM(CASE WHEN ${spendLedger.source} != 'host_slot_time' AND ${spendLedger.usd} IS NULL AND (COALESCE(${spendLedger.tokensIn}, 0) + COALESCE(${spendLedger.tokensOut}, 0)) > 0 THEN 1 ELSE 0 END)`,
		})
		.from(spendLedger)
		.where(where)
		.groupBy(day, spendLedger.source, spendLedger.accountKey);
	const tasks = await db
		.select({
			taskId: spendLedger.taskId,
			usd: sql<number>`COALESCE(SUM(${spendLedger.usd}), 0)`,
			estimatedUsd: estimatedUsdSql,
		})
		.from(spendLedger)
		.where(and(where, sql`${spendLedger.taskId} IS NOT NULL`))
		.groupBy(spendLedger.taskId);

	const byDay = new Map<string, DayAgg>();
	const byAccount = new Map<string, AccountAgg>();
	for (const r of groups) {
		const d = num(r.day);
		const usd = num(r.usd);
		const kind = kindOf(r.source);
		const dk = `${d}\0${r.source}`;
		const cur = byDay.get(dk);
		if (cur) {
			cur.usd += usd;
			cur.rows += num(r.rows);
			cur.unpriced += num(r.unpriced);
		} else
			byDay.set(dk, {
				day: d,
				kind,
				source: r.source,
				usd,
				rows: num(r.rows),
				unpriced: num(r.unpriced),
			});
		// What was estimated of an account is listed apart from the rest of it.
		const estimate = r.source === "runpod_estimate";
		const ak = `${kind}\0${r.accountKey}\0${estimate}`;
		const acc = byAccount.get(ak) ?? {
			kind,
			accountKey: r.accountKey,
			usd: 0,
			hostUsd: 0,
		};
		acc.usd += usd;
		if (HOST_SOURCES.includes(r.source)) acc.hostUsd += usd;
		if (estimate) acc.estimatedUsd = (acc.estimatedUsd ?? 0) + usd;
		byAccount.set(ak, acc);
	}
	return {
		byDay: [...byDay.values()],
		byAccount: [...byAccount.values()],
		byTask: tasks.flatMap((r) =>
			r.taskId
				? [
						{
							project,
							taskId: r.taskId,
							usd: num(r.usd),
							estimatedUsd: num(r.estimatedUsd),
						},
					]
				: [],
		),
	};
}

/**
 * `lead.spend` for one desk or for the room (every desk given). Machine-wide
 * budgets are the same budget in every desk, so the room counts each once.
 */
export async function collectSpend(
	sources: readonly SpendSource[],
	scope: "project" | "room",
	input: SpendInputs,
): Promise<SpendView> {
	const { now, tz, days } = input;
	const window = localDays(now, days, tz);
	const since = window[0]?.startMs ?? now;
	const until = window[window.length - 1]?.endMs ?? now;

	const parts = await Promise.all(
		sources.map(async (src) => {
			const [ledger, runRows, budgetRows] = await Promise.all([
				readLedger(src.handle.db, src.name, since, until, tz),
				src.registry.list({ states: LIVE_STATES, atWork: true }),
				src.budgets.list(),
			]);
			return { src, ledger, runRows, budgetRows };
		}),
	);

	const byDay = parts.flatMap((p) => p.ledger.byDay);
	const byAccount = parts.flatMap((p) => p.ledger.byAccount);
	const byTask = parts.flatMap((p) => p.ledger.byTask);

	const running: RunningRun[] = [];
	for (const p of parts)
		for (const r of p.runRows) {
			if (r.kind === "brain") continue;
			const cost = r.usageLive?.costUsd;
			if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0)
				continue;
			running.push({
				project: p.src.name,
				runId: r.id,
				taskId: r.taskId,
				label: r.label ?? "",
				usd: cost,
			});
		}

	const budgets: BudgetIn[] = [];
	const seenMachine = new Set<string>();
	for (const p of parts)
		for (const b of p.budgetRows) {
			const machine = b.scope === "machine";
			if (machine) {
				if (seenMachine.has(b.id)) continue;
				seenMachine.add(b.id);
			}
			budgets.push({
				id: b.id,
				project: machine ? null : p.src.name,
				scope: machine ? "machine" : "project",
				unit: b.unit,
				window: b.window,
				limitUsd: b.limit,
				...(({ totalUsd, ...parts }) => ({ ...parts, usedUsd: totalUsd }))(
					countedUsd(b),
				),
				...(b.estimateCovers ? { estimateCovers: b.estimateCovers } : {}),
				pauses: b.pauses ?? 0,
				windowStart: b.windowStart,
				resetsAt: b.windowResetsAt,
			});
		}

	// Titles for the cards that can make the list: the biggest booked and every one with a live run.
	const top = input.top ?? SPEND_TOP_DEFAULT;
	const titles = new Map<string, string>();
	for (const p of parts) {
		const wanted = new Set<string>();
		const own = p.ledger.byTask.sort((a, b) => b.usd - a.usd);
		for (const t of own.slice(0, Math.max(TITLE_CANDIDATES, top)))
			wanted.add(t.taskId);
		for (const r of running)
			if (r.project === p.src.name && r.taskId) wanted.add(r.taskId);
		if (wanted.size === 0) continue;
		for (const [id, title] of p.src.tasks.titles(wanted))
			titles.set(`${p.src.name}\0${id}`, title);
	}

	return buildSpend({
		scope,
		now,
		tz,
		days,
		byDay,
		byAccount,
		byTask,
		titles,
		running,
		budgets,
		// A machine budget's pause is each desk's own, so every desk's are counted.
		pauses: parts.reduce(
			(n, p) => n + p.budgetRows.reduce((m, b) => m + (b.pauses ?? 0), 0),
			0,
		),
		holds: holdsOf(parts.flatMap((p) => p.budgetRows)),
		top,
		projects:
			scope === "room"
				? parts.map((p) => ({
						project: p.src.name,
						usd: p.ledger.byDay.reduce((n, r) => n + r.usd, 0),
						estimatedUsd: p.ledger.byDay
							.filter((r) => r.source === "runpod_estimate")
							.reduce((n, r) => n + r.usd, 0),
					}))
				: null,
	});
}
