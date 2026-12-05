import type {
	SpendBudget,
	SpendHolds,
	SpendView,
} from "@mfw/daemon/lead/spend";
import { isEstimate, ofItEstimated } from "@mfw/daemon/spend-estimate";
import { formatCost } from "../../../lib/format";

/**
 * The spend screen's pure part: which state it is in, the sentences the lead
 * says (host-written, never holding someone else's words), the chart's
 * geometry, and the question it asks the server. Nothing here prints data: a
 * provider key or a card's title goes to the page only through `data.tsx`.
 *
 * The voice is plain and level. A budget that is used up is "at the cap"; the
 * words that raise an alarm (exceeded, overspent, warning, danger, critical)
 * are not used, and no sentence says what the host will do about it beyond
 * what the numbers show.
 */

export const DAY_MS = 86_400_000;
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

// ---------------------------------------------------------------------------
// the period and the question
// ---------------------------------------------------------------------------

export type Period = "week" | "14" | "30";
export const PERIODS: readonly {
	value: Period;
	label: string;
	kicker: string;
}[] = [
	// The prototype's heading is "Spending this week"; the other periods follow it.
	{ value: "week", label: "This week", kicker: "Spending this week" },
	{ value: "14", label: "The last 14 days", kicker: "Spending in 14 days" },
	{ value: "30", label: "The last 30 days", kicker: "Spending in 30 days" },
];

/** The owner's offset from UTC in minutes at an instant, positive east, from the browser's own clock. */
export const browserOffsetAt = (ms: number): number =>
	-new Date(ms).getTimezoneOffset() || 0;

/**
 * How the two ends of an estimate's span are said on the owner's clock, each
 * with the offset its own instant had: "Fri 15 January 09:30". Where the clock
 * was set back between them, so that the later would read as no later, both
 * name their offset.
 */
export function spanClock(
	span: { from: number; to: number },
	offsetAt: (ms: number) => number = browserOffsetAt,
): (ms: number) => string {
	const wall = (ms: number) => ms + offsetAt(ms) * 60_000;
	const minute = (ms: number) => Math.floor(ms / 60_000);
	const unclear =
		minute(span.to) > minute(span.from) &&
		minute(wall(span.to)) <= minute(wall(span.from));
	return (ms) => {
		const at = new Date(wall(ms)).toISOString();
		const said = `${longDate(at.slice(0, 10))} ${at.slice(11, 16)}`;
		return unclear ? `${said} (${offsetWords(offsetAt(ms))})` : said;
	};
}

/** "UTC+01:00", "UTC-03:30". */
const offsetWords = (minutes: number): string =>
	`UTC${minutes < 0 ? "-" : "+"}${new Date(Math.abs(minutes) * 60_000).toISOString().slice(11, 16)}`;

/** Local days since Monday, today included: 1 on a Monday, 7 on a Sunday. */
export function daysThisWeek(
	now: number,
	offsetAt: (ms: number) => number = browserOffsetAt,
): number {
	const local = new Date(now + offsetAt(now) * 60_000);
	return ((local.getUTCDay() + 6) % 7) + 1;
}

export function daysOf(
	period: Period,
	now: number,
	offsetAt: (ms: number) => number = browserOffsetAt,
): number {
	return period === "week"
		? daysThisWeek(now, offsetAt)
		: period === "14"
			? 14
			: 30;
}

/**
 * The offset now and, when the owner's clock changed inside the window, the
 * one before the change. A clock change is found to the minute by halving, so
 * a 23- or 25-hour day is a day the server draws as one.
 */
export function tzOf(
	now: number,
	days: number,
	offsetAt: (ms: number) => number = browserOffsetAt,
): {
	tzOffsetMinutes: number;
	before?: { untilMs: number; tzOffsetMinutes: number };
} {
	const current = offsetAt(now);
	const from = now - (days + 1) * DAY_MS;
	const earlier = offsetAt(from);
	if (earlier === current) return { tzOffsetMinutes: current };
	// The change is between `from` and `now`: find the first minute that has the current offset.
	let lo = from;
	let hi = now;
	while (hi - lo > 60_000) {
		const mid = Math.floor((lo + hi) / 2);
		if (offsetAt(mid) === current) hi = mid;
		else lo = mid;
	}
	return {
		tzOffsetMinutes: current,
		before: { untilMs: hi, tzOffsetMinutes: earlier },
	};
}

/** The `lead.spend` input. One place, so the screen and its tests ask the same question. */
export function spendInput(
	scope: { project: string } | { room: true },
	period: Period,
	now: number,
	offsetAt: (ms: number) => number = browserOffsetAt,
) {
	const days = daysOf(period, now, offsetAt);
	return { ...scope, days, ...tzOf(now, days, offsetAt) };
}

/** The live events that make the figures be read again: a run starting, changing state (where the ledger books it) or reporting its cost. */
export const SPEND_EVENTS: ReadonlySet<string> = new Set([
	"run.started",
	"run.state_changed",
	"run.usage_sampled",
	"budget.paused",
	"budget.pause_resolved",
	"merge.completed",
]);

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

export type SpendState = "empty" | "no-budget" | "under" | "near" | "over";

/** A budget this full is "close to the cap" (a plain note, not an alarm). */
export const NEAR = 0.8;

/**
 * What the owner has spent so far against the cap, as the plan's meter says
 * it: the figure the daemon enforces (host-measured, plus what agents' tools
 * reported, running ones included, each run up to its share). The screen adds
 * nothing, so it cannot differ from what pauses.
 */
export function spentSoFar(b: SpendBudget): number {
	return b.usedUsd;
}

function fractionUsed(b: SpendBudget): number {
	return b.limitUsd > 0 ? spentSoFar(b) / b.limitUsd : 0;
}

/**
 * What the open spending pauses hold, in words that are true of it: "paused"
 * only while something that was going waits; "held" when only what comes next
 * does. Null when they hold nothing.
 */
export function holdWords(
	holds: SpendHolds | undefined,
): { mark: "paused" | "held"; line: string } | null {
	if (!holds) return null;
	const said = (mark: "paused" | "held", what: string) => ({
		mark,
		line: `${mark}: ${what}`,
	});
	if (holds.limit) return said(holds.limit, "a spending limit is reached");
	if (holds.running > 0)
		return said(
			"paused",
			holds.running === 1
				? "1 run waits at its own cap"
				: `${holds.running} runs wait at their own caps`,
		);
	if (holds.finished > 0)
		return said(
			"held",
			holds.finished === 1
				? "1 finished run used its share"
				: `${holds.finished} finished runs used their share`,
		);
	return null;
}

/** mfw's estimate in a figure, said after it; empty where there is none. */
export const estimateClause = (usd: number | undefined): string =>
	isEstimate(usd) ? `, ${ofItEstimated(formatCost(usd), "my")}` : "";

/** The same as a sentence of its own, for after a line about a budget. */
const estimateSentence = (v: SpendView): string => {
	const usd = v.budget?.estimatedUsd;
	return isEstimate(usd)
		? ` Of what is used, ${ofItEstimated(formatCost(usd), "my").replace(" of it is", " is")}.`
		: "";
};

export function stateOf(v: SpendView): SpendState {
	const nothing = v.totals.rows === 0 && v.running.runs === 0;
	if (!v.budget) return nothing ? "empty" : "no-budget";
	const f = fractionUsed(v.budget);
	if (f >= 1) return "over";
	if (f >= NEAR) return "near";
	return nothing ? "empty" : "under";
}

// ---------------------------------------------------------------------------
// words
// ---------------------------------------------------------------------------

const plural = (n: number, one: string, many = `${one}s`) =>
	`${n} ${n === 1 ? one : many}`;

/** "in about 4 days", "in about 3 hours", "within the hour": when a budget starts again, from the figures' own clock. */
export function untilWords(at: number, asOf: number): string {
	const ms = at - asOf;
	if (ms <= 0) return "now";
	if (ms < 3_600_000) return "within the hour";
	if (ms < DAY_MS)
		return `in about ${plural(Math.round(ms / 3_600_000), "hour")}`;
	return `in about ${plural(Math.round(ms / DAY_MS), "day")}`;
}

const DAY_NAMES = [
	"Sunday",
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
];

/**
 * When a budget's count began, on the owner's clock, as the end of a sentence:
 * "since midnight", "since 09:00", "since yesterday", "since Thursday 09:00", "since 11
 * June". Said from the window's own start, never from its name: `7d` is not
 * the owner's week (it is a block counted from the Unix epoch, which turns on
 * Thursdays at 00:00 UTC), and `day` and `week` turn on UTC's midnight.
 */
export function sinceWords(
	start: number | undefined,
	asOf: number,
	offsetAt: (ms: number) => number = browserOffsetAt,
): string {
	if (start === undefined) return "in this budget period";
	const local = (ms: number) => ms + offsetAt(ms) * 60_000;
	const began = local(start);
	const days = Math.floor(local(asOf) / DAY_MS) - Math.floor(began / DAY_MS);
	const at = new Date(began);
	const time = began % DAY_MS === 0 ? "" : ` ${at.toISOString().slice(11, 16)}`;
	if (days <= 0) return time ? `since${time}` : "since midnight";
	if (days === 1) return `since yesterday${time}`;
	// A week or more back, a weekday would name two days.
	return days < 7
		? `since ${DAY_NAMES[at.getUTCDay()]}${time}`
		: `since ${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]}${time}`;
}

/** The same, after a figure: "so far today", "since Thursday". */
export const soFarWords = (since: string): string =>
	since === "since midnight" ? "so far today" : since;

export function periodWords(days: number, period: Period): string {
	return period === "week" ? "this week" : `in the last ${days} days`;
}

/** The lead's line under the headline for each state. No alarm word; no promise of what the host will do. */
export function stateLine(v: SpendView, period: Period): string {
	const days = v.days.length;
	switch (stateOf(v)) {
		case "empty":
			return v.budget
				? `Nothing has been booked ${periodWords(days, period)}.`
				: `Nothing has been booked ${periodWords(days, period)}, and no budget is set here.`;
		case "no-budget":
			return "No budget is set for this desk. You can set one under Capacity.";
		case "under":
			return `${percent(v)} percent of ${capWords(v)} is used ${since(v)}.${estimateSentence(v)}`;
		case "near":
			return `Close to ${capWords(v)}: ${percent(v)} percent used ${since(v)}.${estimateSentence(v)}`;
		case "over":
			return v.budget
				? `${atCap(v)}, counting ${since(v)}. The count starts again ${untilWords(v.budget.resetsAt, v.asOf)}.${estimateSentence(v)}`
				: "";
	}
}

/**
 * Whose cap the figure is. It comes from the budget's own scope, not from the
 * screen's: a machine-wide budget counts every desk, so on one desk's screen it
 * is never "this desk's", and in the room one desk's budget is not the room's.
 */
const sharedWithOtherDesks = (v: SpendView): boolean =>
	v.scope === "project" && v.budget?.scope === "machine";
const capWords = (v: SpendView): string =>
	sharedWithOtherDesks(v)
		? "the cap all desks on this machine share"
		: "the cap";
function atCap(v: SpendView): string {
	if (sharedWithOtherDesks(v))
		return "The cap all desks on this machine share is reached";
	if (v.scope === "room" && v.budget?.scope === "project")
		return "One desk is at its own cap";
	return `This ${scopeWord(v)} is at the cap`;
}

/** What to say beside a figure that holds more than this screen's ledger, or null. */
export function sharedFigureLine(v: SpendView): string | null {
	return sharedWithOtherDesks(v)
		? "This figure counts the spending of every desk on this machine, so it can be far more than this desk’s own ledger below."
		: null;
}

const percent = (v: SpendView): number =>
	Math.round((v.budget ? fractionUsed(v.budget) : 0) * 100);
const since = (v: SpendView): string =>
	sinceWords(v.budget?.windowStart, v.asOf);
/** "desk" for one desk, "room" for every desk together. */
const scopeWord = (v: SpendView): string =>
	v.scope === "room" ? "room" : "desk";

/** The sentence under the chart that explains the dashed line, or null when there is none. */
export function paceDays(b: SpendBudget | null): number | null {
	if (!b || b.limitUsd <= 0) return null;
	switch (b.window) {
		case "day":
			return 1;
		case "week":
			return 7;
		case "month":
			return Math.max(28, Math.round((b.resetsAt - b.windowStart) / DAY_MS));
	}
	const m = /^([1-9][0-9]*)d$/.exec(b.window);
	return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------------------
// the chart
// ---------------------------------------------------------------------------

export const CHART = { w: 640, h: 270, left: 8, bottom: 30, top: 26, bar: 30 };

export interface Bar {
	date: string;
	/** "Mon" for a week, "17" for a month's worth. */
	label: string;
	/** "Wed 17 June": for the table and the title. */
	long: string;
	usd: number;
	/** Of `usd`, mfw's estimate: drawn apart, from `split` up to `top`. */
	estimatedUsd: number;
	split: number;
	x: number;
	/** The bar's top and bottom in the svg, and the dashed extension for what agents still running say today. */
	top: number;
	bottom: number;
	runTop: number | null;
	today: boolean;
}

export interface Chart {
	bars: Bar[];
	/** Where the dashed even-pace line sits (svg y), and what it stands for; null when no budget gives one. */
	pace: { y: number; usd: number } | null;
	axisY: number;
	max: number;
	/** Every nth label is drawn on a long chart; the rest stay in the table. */
	labelEvery: number;
}

/** "2026-06-17" -> "Wed 17 June", read as a calendar date, never through the browser's zone. */
export function longDate(date: string): string {
	const [y, m, d] = date.split("-").map(Number) as [number, number, number];
	const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
	return `${WEEKDAYS[dow]} ${d} ${MONTHS[m - 1]}`;
}

export function chartOf(v: SpendView): Chart {
	const { w, h, left, bottom, top, bar } = CHART;
	const days = v.days;
	const running = v.running.usd;
	const pace = paceDays(v.budget);
	const paceUsd = pace && v.budget ? v.budget.limitUsd / pace : null;
	const lastIdx = days.length - 1;
	const biggest = Math.max(
		...days.map((d, i) => d.bookedUsd + (i === lastIdx ? running : 0)),
		paceUsd ?? 0,
		10,
	);
	const max = biggest * 1.15;
	const y = (n: number) => top + (h - top - bottom) * (1 - n / max);
	const step = (w - left * 2) / Math.max(days.length, 1);
	const bw = Math.min(bar, Math.max(4, step * 0.6));
	const labelEvery = days.length <= 8 ? 1 : days.length <= 16 ? 2 : 5;
	return {
		bars: days.map((d, i) => {
			const cx = left + step * i + step / 2;
			const isToday = i === lastIdx;
			const total = d.bookedUsd;
			const parts = d.date.split("-");
			return {
				date: d.date,
				label:
					days.length <= 8
						? (WEEKDAYS[new Date(`${d.date}T00:00:00Z`).getUTCDay()] ?? "")
						: String(Number(parts[2])),
				long: longDate(d.date),
				usd: total,
				estimatedUsd: d.estimatedUsd ?? 0,
				split: y(total - (d.estimatedUsd ?? 0)),
				x: cx - bw / 2,
				top: y(total),
				bottom: y(0),
				runTop: isToday && running > 0 ? y(total + running) : null,
				today: isToday,
			};
		}),
		pace:
			paceUsd !== null && paceUsd > 0 ? { y: y(paceUsd), usd: paceUsd } : null,
		axisY: y(0),
		max,
		labelEvery,
	};
}

/** The width of a bar for the geometry above (the chart draws it). */
export function barWidth(v: SpendView): number {
	const step = (CHART.w - CHART.left * 2) / Math.max(v.days.length, 1);
	return Math.min(CHART.bar, Math.max(4, step * 0.6));
}

/** A bar's rounded-top path, as the prototype draws it. */
export function barPath(b: Bar, bw: number, top = b.top): string {
	const r = Math.min(4, bw / 2, Math.max(0, b.bottom - top));
	return `M${b.x} ${b.bottom}V${top + r}q0-${r} ${r}-${r}h${bw - 2 * r}q${r} 0 ${r} ${r}V${b.bottom}z`;
}

/** Whether a share of a list is drawn as a bar of this width (0 to 1). */
export function share(usd: number, total: number): number {
	return total > 0 ? Math.max(0, Math.min(1, usd / total)) : 0;
}
