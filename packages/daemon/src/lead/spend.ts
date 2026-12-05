import { parseNodeRef } from "@mfw/core/node-ref";
import { z } from "zod";
import type { BudgetWaits } from "../budgets.ts";
import type { EstimateCover } from "../spend-estimate.ts";
import { knownProviderName } from "./provider-names.ts";
import { quoteData, sanitizeData } from "./quote-data.ts";

/**
 * `lead.spend` (LEAD-PLAN 3.3 and 3.10): the pure part. Day bucketing in the
 * owner's local day, the folds over ledger aggregates, the top-N rollups and
 * the projection. The readers (`spend-source.ts`) hand this module SQL
 * aggregates, never rows: a ledger of 100,000 rows is read as a few hundred.
 *
 * Trust, in the shape of the output:
 *  - `booked` is what the ledger holds: the host recorded each row. The
 *    dollars on a `run_usage` / `brain_usage` row are what the agent's tool
 *    reported about itself (`SPEND_SOURCE_PROVENANCE`), so every total also
 *    carries `hostUsd`, the part that came from the host's own measurement
 *    (resource charges), and the screen says so. What the host charged at its
 *    own estimate (`runpod_estimate`) is never in `hostUsd`: every figure
 *    that holds some carries it as `estimatedUsd` (`spend-estimate.ts`).
 *  - `running` is what live runs report so far (`usageLive`): agent-reported,
 *    never added to a booked figure without being named.
 *  - the projection is arithmetic over booked days: `inference`, never a
 *    promise, and absent under three days of data.
 *  - every label that someone else wrote (a provider key, a card's title) is
 *    sanitised here, and the screen draws it again inside quotation marks.
 */

export const DAY_MS = 86_400_000;
/** Rollup rows shown before "N others". */
export const SPEND_TOP_DEFAULT = 8;
/** A projection needs at least this many local days that have ledger rows. */
export const PROJECTION_MIN_DAYS = 3;
export const SPEND_DAYS_MAX = 31;
/** A label for a provider key, a card's title: code points. */
export const SPEND_LABEL_MAX = 60;
export const SPEND_TITLE_MAX = 100;

// ---------------------------------------------------------------------------
// the owner's local day
// ---------------------------------------------------------------------------

/**
 * The owner's offset from UTC, in minutes, positive east (`-new Date().getTimezoneOffset()`),
 * as of now. A clock change inside the window is one more number: the offset
 * that applied before `untilMs`. A day that straddles it is then 23 or 25
 * hours long, as it was on the owner's clock.
 */
export interface TzInput {
	tzOffsetMinutes: number;
	before?: { untilMs: number; tzOffsetMinutes: number } | undefined;
}

export const tzSchema = z.object({
	tzOffsetMinutes: z.number().int().min(-840).max(840),
	before: z
		.object({
			untilMs: z.number().int().nonnegative(),
			tzOffsetMinutes: z.number().int().min(-840).max(840),
		})
		.optional(),
});

/** The offset (ms) in force at this UTC instant. */
export function offsetMsAt(tz: TzInput, utcMs: number): number {
	const m =
		tz.before && utcMs < tz.before.untilMs
			? tz.before.tzOffsetMinutes
			: tz.tzOffsetMinutes;
	return m * 60_000;
}

/** The local day number (days since 1970-01-01 on the owner's clock) of an instant. */
export function localDayNumber(tz: TzInput, utcMs: number): number {
	return Math.floor((utcMs + offsetMsAt(tz, utcMs)) / DAY_MS);
}

/** `YYYY-MM-DD` of a local day number. */
export function dayLabel(dayNo: number): string {
	return new Date(dayNo * DAY_MS).toISOString().slice(0, 10);
}

/** The UTC instant a local day starts at. */
export function localDayStart(tz: TzInput, dayNo: number): number {
	const wall = dayNo * DAY_MS;
	const now = wall - tz.tzOffsetMinutes * 60_000;
	if (tz.before && now < tz.before.untilMs)
		return wall - tz.before.tzOffsetMinutes * 60_000;
	return now;
}

export interface LocalDay {
	/** The local day number: the key the SQL buckets by. */
	no: number;
	date: string;
	startMs: number;
	endMs: number;
}

/** The last `days` local days ending with the one `now` is in, oldest first. */
export function localDays(now: number, days: number, tz: TzInput): LocalDay[] {
	const today = localDayNumber(tz, now);
	const out: LocalDay[] = [];
	for (let no = today - days + 1; no <= today; no++)
		out.push({
			no,
			date: dayLabel(no),
			startMs: localDayStart(tz, no),
			endMs: localDayStart(tz, no + 1),
		});
	return out;
}

// ---------------------------------------------------------------------------
// schema
// ---------------------------------------------------------------------------

const usd = z.number().nonnegative();
const label = z.string().max(SPEND_TITLE_MAX * 2);

/** Of the figure beside it, mfw's own estimate. Absent: none of it is. */
const estimated = usd.optional();

export const spendDaySchema = z.object({
	/** `YYYY-MM-DD` on the owner's clock. */
	date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
	startMs: z.number(),
	endMs: z.number(),
	/** Everything the ledger booked that day. */
	bookedUsd: usd,
	/** The part of it the host measured itself (resource charges), not an agent's own figure. */
	hostUsd: usd,
	estimatedUsd: estimated,
	agentUsd: usd,
	brainUsd: usd,
	resourceUsd: usd,
	rows: z.number().int().nonnegative(),
});
export type SpendDay = z.infer<typeof spendDaySchema>;

export const budgetLineSchema = z.object({
	id: z.string().max(8192),
	/** The desk this budget belongs to, by its own name (any length, for one attached before names were limited); null for a machine-wide one. */
	project: z.string().max(4096).nullable(),
	scope: z.enum(["project", "machine"]),
	window: z.string().max(40),
	limitUsd: z.number(),
	/** What counts against the cap so far, the figure enforcement acts on: hostUsd + estimatedUsd + reportedUsd + runningUsd. */
	usedUsd: z.number(),
	/** Of usedUsd, the part the host measured itself (seen). */
	hostUsd: z.number(),
	/** Of usedUsd, what mfw estimated where no price was listed: not seen. */
	estimatedUsd: z.number().optional(),
	/** The rental time the estimate was charged for, where all of it is recorded. */
	estimateCovers: z
		.object({ from: z.number(), to: z.number(), earlier: z.boolean() })
		.optional(),
	/** Of usedUsd, what the agents' tools reported and the ledger booked (told). */
	reportedUsd: z.number(),
	/** Of usedUsd, what runs still going report (told). */
	runningUsd: z.number(),
	/** Reported past runs' shares: shown, not counted against this cap. */
	beyondUsd: z.number(),
	/** Everything the tools reported here, counted or past the shares: it can pass the cap. */
	reportedTotalUsd: z.number(),
	/** Crossings of this budget waiting for the owner. */
	pauses: z.number().int().nonnegative(),
	/** usedUsd over the limit: the total, never the host part alone. */
	fraction: z.number(),
	windowStart: z.number(),
	resetsAt: z.number(),
});
export type SpendBudget = z.infer<typeof budgetLineSchema>;

const rollupItem = z.object({
	/** A provider key or card id, already sanitised: data, drawn in quotation marks. */
	key: label,
	/** The host's own word for a known tool ("Claude"), else null. */
	name: z.string().max(40).nullable(),
	kind: z.enum(["agent", "brain", "resource"]),
	usd,
	hostUsd: usd,
	estimatedUsd: estimated,
});

/** What open spending pauses hold, over every budget, for the meters' words. */
export const spendHoldsSchema = z.object({
	/** A budget's own limit: runs wait on it, or nothing runs and it holds new work. */
	limit: z.enum(["paused", "held"]).nullable(),
	/** Runs still going that wait at their own cap. */
	running: z.number().int().nonnegative(),
	/** Finished runs that used their share and hold what comes after them. */
	finished: z.number().int().nonnegative(),
});
export type SpendHolds = z.infer<typeof spendHoldsSchema>;

export const spendViewSchema = z.object({
	scope: z.enum(["project", "room"]),
	asOf: z.number(),
	tzOffsetMinutes: z.number().int(),
	days: z.array(spendDaySchema).max(SPEND_DAYS_MAX),
	totals: z.object({
		/** The window's total in the ledger. */
		bookedUsd: usd,
		hostUsd: usd,
		/** Of bookedUsd, mfw's estimate: not part of hostUsd. */
		estimatedUsd: estimated,
		rows: z.number().int().nonnegative(),
		/** Rows that reported tokens but no dollars: not a zero, not counted. */
		unpricedRows: z.number().int().nonnegative(),
		/** Booked since the owner's midnight. */
		todayBookedUsd: usd,
		todayEstimatedUsd: estimated,
	}),
	/** What agents still at work report so far. Not in any booked figure. */
	running: z.object({
		usd,
		runs: z.number().int().nonnegative(),
		items: z
			.array(
				z.object({
					project: z.string().max(200),
					runId: z.string().max(200),
					taskId: z.string().max(200).nullable(),
					label: label,
					usd,
				}),
			)
			.max(SPEND_TOP_DEFAULT),
		othersUsd: usd,
		othersCount: z.number().int().nonnegative(),
	}),
	/** The fullest dollar budget, as the plan's meter picks it; null when none is set (never 0%). */
	budget: budgetLineSchema.nullable(),
	/** Every dollar budget in scope, fullest first. */
	budgets: z.array(budgetLineSchema).max(40),
	/** Spending pauses waiting for the owner, over every budget in scope. */
	pauses: z.number().int().nonnegative(),
	/** What those pauses hold. */
	holds: spendHoldsSchema.optional(),
	byAgent: z.object({
		items: z.array(rollupItem).max(SPEND_TOP_DEFAULT),
		othersCount: z.number().int().nonnegative(),
		othersUsd: usd,
		othersEstimatedUsd: estimated,
	}),
	byTask: z.object({
		items: z
			.array(
				z.object({
					project: z.string().max(200),
					taskId: z.string().max(200),
					/** Sanitised; null when the card is gone or nothing visible is left. */
					title: z
						.string()
						.max(SPEND_TITLE_MAX * 2)
						.nullable(),
					usd,
					estimatedUsd: estimated,
					runningUsd: usd,
				}),
			)
			.max(SPEND_TOP_DEFAULT),
		othersCount: z.number().int().nonnegative(),
		othersUsd: usd,
		othersEstimatedUsd: estimated,
		/** Booked with no card behind it (the lead's own thinking, a resource charge). */
		untaggedUsd: usd,
		untaggedEstimatedUsd: estimated,
	}),
	/** Room scope only: the desks, biggest first. */
	byProject: z
		.array(
			z.object({
				project: z.string().max(200),
				usd,
				estimatedUsd: estimated,
				runningUsd: usd,
			}),
		)
		.max(200)
		.nullable(),
	projection: z
		.object({
			claim: z.literal("inference"),
			perDayUsd: usd,
			/** How far it looks: to the budget's reset, or a plain next seven days. */
			kind: z.enum(["to_reset", "next_week"]),
			horizonDays: z.number().nonnegative(),
			projectedUsd: usd,
			resetsAt: z.number().nullable(),
			/** Local days that had ledger rows. */
			daysOfData: z.number().int().nonnegative(),
		})
		.nullable(),
	claims: z.object({
		/** The part of the ledger the host measured itself (resource charges, slot time). */
		hostMeasured: z.literal("host-observed"),
		/** The rest of the ledger: dollars an agent's tool reported about its own run, booked when it ended. */
		ledgerReported: z.literal("agent-reported"),
		running: z.literal("agent-reported"),
		projection: z.literal("inference"),
	}),
});
export type SpendView = z.infer<typeof spendViewSchema>;

// ---------------------------------------------------------------------------
// the aggregates the readers hand over
// ---------------------------------------------------------------------------

/** One SQL group: a local day and a ledger source. */
export interface DayAgg {
	day: number;
	kind: string;
	source: string;
	usd: number;
	rows: number;
	unpriced: number;
}
export interface AccountAgg {
	kind: string;
	accountKey: string;
	usd: number;
	hostUsd: number;
	/** Of `usd`, mfw's estimate. An account's estimate is an entry of its own. */
	estimatedUsd?: number;
}
export interface TaskAgg {
	project: string;
	taskId: string;
	usd: number;
	estimatedUsd?: number;
}
export interface RunningRun {
	project: string;
	runId: string;
	taskId: string | null;
	label: string;
	usd: number;
}
export interface BudgetIn extends SpendBudget {
	/** Whether this budget is in dollars: the others are never drawn. */
	unit: string;
}

export interface SpendFacts {
	scope: "project" | "room";
	now: number;
	tz: TzInput;
	days: number;
	byDay: readonly DayAgg[];
	byAccount: readonly AccountAgg[];
	byTask: readonly TaskAgg[];
	/** Card titles by `project\0taskId`. */
	titles: ReadonlyMap<string, string>;
	running: readonly RunningRun[];
	budgets: readonly BudgetIn[];
	/** Spending pauses waiting for the owner, over every budget (any unit). */
	pauses: number;
	holds?: SpendHolds;
	top?: number;
	/** Per desk booked totals for the room view; null for one desk. */
	projects:
		| readonly { project: string; usd: number; estimatedUsd?: number }[]
		| null;
}

/** The sources whose dollars the host measured itself. */
const HOST_SOURCES = new Set(["runpod_billing", "host_slot_time"]);
/** The host's estimates; everything else an agent's tool reported. */
const ESTIMATE_SOURCE = "runpod_estimate";

/** Float noise from adding many small costs must not reach a screen. */
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const finite = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);
/** `{ [name]: sum }` where there is anything of it. */
const some = <K extends string>(name: K, sum: number) =>
	(r6(sum) > 0 ? { [name]: r6(sum) } : {}) as { [name in K]?: number };
const summed = (items: readonly { estimatedUsd?: number | undefined }[]) =>
	items.reduce((n, i) => n + finite(i.estimatedUsd ?? 0), 0);

/**
 * What counts against a dollar budget, split the way the owner reads it. `used`
 * is the figure `BudgetService.list` computes and enforcement compares
 * (`spend-count.ts`); the parts only name where it came from: what the host
 * measured, what the agents' tools reported for runs that booked it, and what
 * runs still going report. Nothing is added here, so a meter cannot show a
 * figure enforcement does not act on.
 */
export interface CountedBudget {
	used: number;
	limit: number;
	measured?: number | undefined;
	estimated?: number | undefined;
	estimateCovers?: EstimateCover | null | undefined;
	running?: number | undefined;
	beyond?: number | undefined;
	reportedTotal?: number | undefined;
	pauses?: number | undefined;
	waits?: BudgetWaits | undefined;
}

export function holdsOf(budgets: readonly CountedBudget[]): SpendHolds {
	const out: SpendHolds = { limit: null, running: 0, finished: 0 };
	for (const b of budgets) {
		if (!b.waits) continue;
		if (b.waits.limit === "paused") out.limit = "paused";
		else if (b.waits.limit === "held") out.limit ??= "held";
		out.running += b.waits.running;
		out.finished += b.waits.finished;
	}
	return out;
}

export function countedUsd(b: CountedBudget): {
	hostUsd: number;
	estimatedUsd?: number;
	reportedUsd: number;
	runningUsd: number;
	beyondUsd: number;
	reportedTotalUsd: number;
	totalUsd: number;
	fraction: number;
} {
	const totalUsd = r6(finite(b.used));
	const hostUsd = r6(Math.min(totalUsd, finite(b.measured ?? 0)));
	const estimatedUsd = r6(
		Math.min(finite(totalUsd - hostUsd), finite(b.estimated ?? 0)),
	);
	const rest = finite(totalUsd - hostUsd - estimatedUsd);
	const runningUsd = r6(Math.min(rest, finite(b.running ?? 0)));
	return {
		hostUsd,
		...some("estimatedUsd", estimatedUsd),
		reportedUsd: r6(finite(rest - runningUsd)),
		runningUsd,
		beyondUsd: r6(finite(b.beyond ?? 0)),
		reportedTotalUsd: r6(finite(b.reportedTotal ?? 0)),
		totalUsd,
		fraction: b.limit > 0 ? totalUsd / b.limit : 0,
	};
}

/**
 * The dollar budgets with what counts against each, fullest first. The first
 * is the one the plan's meter shows; `lead.glance` and `lead.spend` both take
 * it from here, so the two cannot differ.
 */
function countedUsdBudgets<T extends CountedBudget & { unit: string }>(
	budgets: readonly T[],
) {
	return budgets
		.filter((b) => b.unit === "usd")
		.map((b) => ({ ...b, ...countedUsd(b) }))
		.sort((a, b) => b.fraction - a.fraction);
}

export function fullestUsdBudget<T extends CountedBudget & { unit: string }>(
	budgets: readonly T[],
) {
	return countedUsdBudgets(budgets)[0];
}

/** A card or run id the API sends: the node id charset (`@mfw/core/node-ref`). */
const isId = (id: string) => parseNodeRef(`run:${id}`) !== null;

function accountName(
	kind: string,
	key: string,
	estimate: boolean,
): string | null {
	const known = knownProviderName(key);
	if (known) return known;
	if (kind === "resource" && key.startsWith("runpod:"))
		return estimate ? "RunPod, my estimate: no price listed" : "RunPod";
	if (kind === "resource" && key.startsWith("host:")) return "A remote machine";
	return null;
}

export function buildSpend(f: SpendFacts): SpendView {
	const top = f.top ?? SPEND_TOP_DEFAULT;
	const window = localDays(f.now, f.days, f.tz);
	const byNo = new Map<number, SpendDay>(
		window.map((d) => [
			d.no,
			{
				date: d.date,
				startMs: d.startMs,
				endMs: d.endMs,
				bookedUsd: 0,
				hostUsd: 0,
				agentUsd: 0,
				brainUsd: 0,
				resourceUsd: 0,
				rows: 0,
			},
		]),
	);
	let unpricedRows = 0;
	for (const a of f.byDay) {
		const day = byNo.get(a.day);
		if (!day) continue; // outside the window: the reader's bounds are the day list's, so only an edge row lands here
		const v = finite(a.usd);
		day.bookedUsd += v;
		if (HOST_SOURCES.has(a.source)) day.hostUsd += v;
		if (a.source === ESTIMATE_SOURCE)
			day.estimatedUsd = (day.estimatedUsd ?? 0) + v;
		if (a.kind === "agent") day.agentUsd += v;
		else if (a.kind === "brain") day.brainUsd += v;
		else day.resourceUsd += v;
		day.rows += a.rows;
		unpricedRows += a.unpriced;
	}
	const days = window.map((w) => {
		const d = byNo.get(w.no) as SpendDay;
		return {
			...d,
			bookedUsd: r6(d.bookedUsd),
			hostUsd: r6(d.hostUsd),
			...some("estimatedUsd", d.estimatedUsd ?? 0),
			agentUsd: r6(d.agentUsd),
			brainUsd: r6(d.brainUsd),
			resourceUsd: r6(d.resourceUsd),
		};
	});
	const bookedUsd = r6(days.reduce((n, d) => n + d.bookedUsd, 0));
	const hostUsd = r6(days.reduce((n, d) => n + d.hostUsd, 0));
	const estimatedUsd = r6(summed(days));
	const rows = days.reduce((n, d) => n + d.rows, 0);
	const todayBookedUsd = days[days.length - 1]?.bookedUsd ?? 0;

	// --- running: what live agents say so far ---
	const runs = [...f.running]
		.map((r) => ({ ...r, usd: finite(r.usd) }))
		.sort((a, b) => b.usd - a.usd || a.runId.localeCompare(b.runId));
	const runningUsd = r6(runs.reduce((n, r) => n + r.usd, 0));
	// Only a run whose id is a node id is listed; any other is counted among the others.
	const shownRuns = runs.filter((r) => isId(r.runId)).slice(0, top);
	const listedRuns = new Set(shownRuns);
	const runRest = runs.filter((r) => !listedRuns.has(r));
	const runningByTask = new Map<string, number>();
	for (const r of runs)
		if (r.taskId)
			runningByTask.set(
				`${r.project}\0${r.taskId}`,
				(runningByTask.get(`${r.project}\0${r.taskId}`) ?? 0) + r.usd,
			);

	// --- by agent / harness ---
	const accounts = new Map<string, AccountAgg>();
	for (const a of f.byAccount) {
		const estimate = finite(a.estimatedUsd ?? 0) > 0;
		const k = `${a.kind}\0${a.accountKey}\0${estimate}`;
		const cur = accounts.get(k);
		if (cur) {
			cur.usd += finite(a.usd);
			cur.hostUsd += finite(a.hostUsd);
			if (estimate)
				cur.estimatedUsd = (cur.estimatedUsd ?? 0) + (a.estimatedUsd ?? 0);
		} else
			accounts.set(k, {
				...a,
				usd: finite(a.usd),
				hostUsd: finite(a.hostUsd),
			});
	}
	const agents = [...accounts.values()]
		.filter((a) => a.usd > 0)
		.sort(
			(a, b) =>
				b.usd - a.usd ||
				a.accountKey.localeCompare(b.accountKey) ||
				a.kind.localeCompare(b.kind),
		);
	const agentTop = agents.slice(0, top);
	const agentRest = agents.slice(top);

	// --- by task ---
	const tasks = new Map<string, TaskAgg>();
	for (const t of f.byTask) {
		const k = `${t.project}\0${t.taskId}`;
		const cur = tasks.get(k);
		if (cur) {
			cur.usd += finite(t.usd);
			cur.estimatedUsd = summed([cur, t]);
		} else tasks.set(k, { ...t, usd: finite(t.usd) });
	}
	// A card that is only running now still belongs in the list.
	for (const k of runningByTask.keys())
		if (!tasks.has(k)) {
			const [project, taskId] = k.split("\0") as [string, string];
			tasks.set(k, { project, taskId, usd: 0 });
		}
	const taskList = [...tasks.values()]
		.filter(
			(t) =>
				t.usd > 0 || (runningByTask.get(`${t.project}\0${t.taskId}`) ?? 0) > 0,
		)
		.sort(
			(a, b) =>
				b.usd +
					(runningByTask.get(`${b.project}\0${b.taskId}`) ?? 0) -
					(a.usd + (runningByTask.get(`${a.project}\0${a.taskId}`) ?? 0)) ||
				a.taskId.localeCompare(b.taskId),
		);
	const taskTop = taskList.filter((t) => isId(t.taskId)).slice(0, top);
	const listedTasks = new Set(taskTop);
	const taskRest = taskList.filter((t) => !listedTasks.has(t));
	const taggedUsd = taskList.reduce((n, t) => n + t.usd, 0);
	const untaggedEstimated = finite(estimatedUsd - summed(taskList));

	// --- budgets ---
	const usdBudgets = f.budgets
		.filter((b) => b.unit === "usd")
		.map(({ unit: _unit, ...b }) => b)
		.sort((a, b) => b.fraction - a.fraction);
	const budget: SpendBudget | null = usdBudgets[0] ?? null;

	// --- projection: simple arithmetic over booked days ---
	const withRows = days.filter((d) => d.rows > 0);
	let projection: SpendView["projection"] = null;
	if (withRows.length >= PROJECTION_MIN_DAYS && bookedUsd > 0) {
		const firstIdx = days.findIndex((d) => d.rows > 0);
		const span = days.length - firstIdx;
		const perDay = bookedUsd / span;
		const calendar =
			budget !== null &&
			(budget.window === "week" || budget.window === "month") &&
			budget.resetsAt > f.now;
		if (calendar && budget) {
			const left = (budget.resetsAt - f.now) / DAY_MS;
			projection = {
				claim: "inference",
				perDayUsd: r6(perDay),
				kind: "to_reset",
				horizonDays: Math.round(left * 10) / 10,
				// What is counted so far (as the plan's meter counts it) plus the pace for the rest of the window.
				projectedUsd: r6(budget.usedUsd + perDay * left),
				resetsAt: budget.resetsAt,
				daysOfData: withRows.length,
			};
		} else {
			projection = {
				claim: "inference",
				perDayUsd: r6(perDay),
				kind: "next_week",
				horizonDays: 7,
				projectedUsd: r6(perDay * 7),
				resetsAt: null,
				daysOfData: withRows.length,
			};
		}
	}

	const label = (raw: string) => sanitizeData(raw, SPEND_LABEL_MAX);
	return spendViewSchema.parse({
		scope: f.scope,
		asOf: f.now,
		tzOffsetMinutes: f.tz.tzOffsetMinutes,
		days,
		totals: {
			bookedUsd,
			hostUsd,
			...some("estimatedUsd", estimatedUsd),
			rows,
			unpricedRows,
			todayBookedUsd,
			...some("todayEstimatedUsd", days[days.length - 1]?.estimatedUsd ?? 0),
		},
		running: {
			usd: runningUsd,
			runs: runs.length,
			items: shownRuns.map((r) => ({
				project: label(r.project),
				runId: r.runId,
				taskId: r.taskId && isId(r.taskId) ? r.taskId : null,
				label: quoteData(r.label, SPEND_LABEL_MAX, "agent"),
				usd: r6(r.usd),
			})),
			othersUsd: r6(runRest.reduce((n, r) => n + r.usd, 0)),
			othersCount: runRest.length,
		},
		budget,
		budgets: usdBudgets,
		pauses: f.pauses,
		...(f.holds ? { holds: f.holds } : {}),
		byAgent: {
			items: agentTop.map((a) => ({
				key: quoteData(a.accountKey, SPEND_LABEL_MAX, "agent"),
				name: accountName(a.kind, a.accountKey, (a.estimatedUsd ?? 0) > 0),
				kind: a.kind,
				usd: r6(a.usd),
				hostUsd: r6(a.hostUsd),
				...some("estimatedUsd", a.estimatedUsd ?? 0),
			})),
			othersCount: agentRest.length,
			othersUsd: r6(agentRest.reduce((n, a) => n + a.usd, 0)),
			...some("othersEstimatedUsd", summed(agentRest)),
		},
		byTask: {
			items: taskTop.map((t) => {
				const title = quoteData(
					f.titles.get(`${t.project}\0${t.taskId}`) ?? "",
					SPEND_TITLE_MAX,
					"agent",
				);
				return {
					project: label(t.project),
					taskId: t.taskId,
					title: title === "" ? null : title,
					usd: r6(t.usd),
					...some("estimatedUsd", t.estimatedUsd ?? 0),
					runningUsd: r6(runningByTask.get(`${t.project}\0${t.taskId}`) ?? 0),
				};
			}),
			othersCount: taskRest.length,
			othersUsd: r6(taskRest.reduce((n, t) => n + t.usd, 0)),
			...some("othersEstimatedUsd", summed(taskRest)),
			untaggedUsd: r6(Math.max(0, bookedUsd - taggedUsd)),
			...some("untaggedEstimatedUsd", untaggedEstimated),
		},
		byProject: f.projects
			? [...f.projects]
					.map((p) => ({
						project: label(p.project),
						usd: r6(finite(p.usd)),
						...some("estimatedUsd", p.estimatedUsd ?? 0),
						runningUsd: r6(
							runs
								.filter((r) => r.project === p.project)
								.reduce((n, r) => n + r.usd, 0),
						),
					}))
					.sort((a, b) => b.usd - a.usd || a.project.localeCompare(b.project))
			: null,
		projection,
		claims: {
			hostMeasured: "host-observed",
			ledgerReported: "agent-reported",
			running: "agent-reported",
			projection: "inference",
		},
	});
}
