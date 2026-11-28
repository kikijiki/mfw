import type { SpendView as SpendData } from "@mfw/daemon/lead/spend";
import { renderToString } from "react-dom/server";
import { SpendView, type SpendViewProps } from "./SpendScreen";

/**
 * Test support for the spending screen: a `lead.spend` payload builder (the
 * shape the server serves, schema-valid by default) and a renderer.
 */

/** Thursday 18 June 2026, noon UTC. */
export const AS_OF = Date.UTC(2026, 5, 18, 12);
const DAY = 86_400_000;

export const day = (date: string, bookedUsd: number, rows?: number) => {
	const start = Date.parse(`${date}T00:00:00Z`);
	return {
		date,
		startMs: start,
		endMs: start + DAY,
		bookedUsd,
		hostUsd: 0,
		agentUsd: bookedUsd,
		brainUsd: 0,
		resourceUsd: 0,
		rows: rows ?? (bookedUsd > 0 ? 2 : 0),
	};
};

/** Mon-Thu of the prototype: $4.20, $9.80, $11.30, $6.10 = $31.40. */
export const WEEK = [
	day("2026-06-15", 4.2),
	day("2026-06-16", 9.8),
	day("2026-06-17", 11.3),
	day("2026-06-18", 6.1),
];

/**
 * A budget with `usedUsd` counted against it. By default all of it is what the
 * agents' tools reported (the real daemon's case: only `run_usage` and
 * `brain_usage` rows are ever written); `hostUsd` is the part the host measured.
 */
export const budgetLine = (
	limitUsd: number,
	usedUsd: number,
	window = "week",
	hostUsd = 0,
	/** What runs still going report, counted on top of `usedUsd`. */
	runningUsd = 0,
): NonNullable<SpendData["budget"]> => ({
	id: "agent:claude-cli",
	project: "harbor",
	scope: "project",
	window,
	limitUsd,
	usedUsd: Math.round((usedUsd + runningUsd) * 1e6) / 1e6,
	hostUsd,
	reportedUsd: Math.max(0, usedUsd - hostUsd),
	runningUsd,
	beyondUsd: 0,
	reportedTotalUsd: Math.max(0, usedUsd - hostUsd) + runningUsd,
	pauses: 0,
	fraction: (usedUsd + runningUsd) / limitUsd,
	windowStart: Date.UTC(2026, 5, 15),
	resetsAt: Date.UTC(2026, 5, 22),
});

export function spendData(over: Partial<SpendData> = {}): SpendData {
	const days = over.days ?? WEEK;
	const booked = days.reduce((n, d) => n + d.bookedUsd, 0);
	const budget = "budget" in over ? over.budget : budgetLine(40, booked);
	return {
		scope: "project",
		asOf: AS_OF,
		tzOffsetMinutes: 0,
		days,
		totals: {
			bookedUsd: Math.round(booked * 1e6) / 1e6,
			hostUsd: 0,
			rows: days.reduce((n, d) => n + d.rows, 0),
			unpricedRows: 0,
			todayBookedUsd: days[days.length - 1]?.bookedUsd ?? 0,
		},
		running: {
			usd: 0,
			runs: 0,
			items: [],
			othersUsd: 0,
			othersCount: 0,
		},
		budget: budget ?? null,
		budgets: budget ? [budget] : [],
		pauses: budget?.pauses ?? 0,
		byAgent: {
			items: [
				{
					key: "claude-cli",
					name: "Claude",
					kind: "agent",
					usd: booked,
					hostUsd: 0,
				},
			],
			othersCount: 0,
			othersUsd: 0,
		},
		byTask: {
			items: [
				{
					project: "harbor",
					taskId: "H-44",
					title: "Retry queue",
					usd: Math.min(booked, 12.5),
					runningUsd: 0,
				},
			],
			othersCount: 0,
			othersUsd: 0,
			untaggedUsd: 0,
		},
		byProject: null,
		projection: null,
		claims: {
			hostMeasured: "host-observed",
			ledgerReported: "agent-reported",
			running: "agent-reported",
			projection: "inference",
		},
		...over,
	};
}

/** Nothing booked, nothing running, no budget. */
export const emptyData = (over: Partial<SpendData> = {}) =>
	spendData({
		days: [day("2026-06-15", 0), day("2026-06-16", 0), day("2026-06-17", 0)],
		budget: null,
		byAgent: { items: [], othersCount: 0, othersUsd: 0 },
		byTask: { items: [], othersCount: 0, othersUsd: 0, untaggedUsd: 0 },
		...over,
	});

export function renderSpend(
	data: SpendData,
	props: Partial<SpendViewProps> = {},
): string {
	const html = renderToString(
		<SpendView
			data={data}
			scope={{ project: "harbor" }}
			period="week"
			onPeriod={() => {}}
			navigate={() => {}}
			{...props}
		/>,
	);
	// React separates adjacent text nodes with comments; they are not content.
	return html.replace(/<!-- -->/g, "");
}

/**
 * The words on the page: tags gone (a block tag is a gap, an inline one is
 * not), entities decoded, and the screen-reader-only "(I saw this)" after a
 * claim left out so a sentence reads as it is written. `claimWords` keeps it.
 */
export const textOf = (html: string, claimWords = false): string =>
	(claimWords
		? html
		: html.replace(/<span class="dk-sr"> \([^<]*\)<\/span>/g, "")
	)
		.replace(/<style[\s\S]*?<\/style>/g, "")
		.replace(
			/<\/?(p|li|ol|ul|tr|th|td|h\d|div|section|caption|figcaption|table|tbody|figure|svg|text|title|path|line)\b[^>]*>/g,
			" ",
		)
		.replace(/<[^>]+>/g, "")
		.replace(/&#x27;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();
