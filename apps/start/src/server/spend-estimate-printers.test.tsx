/**
 * Every file that can reach a spend figure holding mfw's estimate of a RunPod
 * charge, and what it does with it. A new one fails here until it is listed:
 * as one that says so, with a case below that gives it a figure that is all
 * estimate, or as one that prints no such figure, with why. So no printer adds
 * an estimate to a figure without saying it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { budgetReading } from "@mfw/daemon/spend-estimate";
import { Glob } from "bun";
import { renderToString } from "react-dom/server";
import { fallbackAnswer } from "../../../../packages/daemon/src/brain-runtime/chat-fallback.ts";
import type { SpendPause } from "../../../../packages/daemon/src/budgets.ts";
import { buildHeadline } from "../../../../packages/daemon/src/headlines.ts";
import { buildSpend } from "../../../../packages/daemon/src/lead/spend.ts";
import { spendPauseBody } from "../../../../packages/daemon/src/lead/spend-pause-card.ts";
import { createIdleEngine } from "../desk/beats/engine";
import { NowRow } from "../desk/plan/NowRow";
import { stateLine } from "../desk/screens/spend/spendView";
import {
	budgetLine,
	day,
	renderSpend,
	spendData,
	textOf,
} from "../desk/screens/spend/testing";
import { budgetMeter, spendLine } from "../features/fleet/fleetModel";
import { spendReading } from "../features/settings/budgetsDraft";

const REPO = resolve(import.meta.dir, "../../../..");

/** The ways to a ledger sum, a budget's figure or a pause's. */
const REACHES =
	/\bspendTotals\(|\bspendLedger\b|\bspendByAccount\b|\bbookRentalSpend\b|\busedUsd\b|\bbookedUsd\b|\btodayUsd\b|\bspendTodayUsd\b|\bcountedUsd\b|\bspentSoFar\b|\bfullestUsdBudget\b|\bBudgetStatus\b|\bFleetBudget\b|\bFleetSpend\b|\bBudgetRowLike\b|\bSpendPause\b|\bPauseFigures\b|\bRunMetrics\b|\bbudgets\??\.list\b|\bbudgets\??\(\)|\bcap\.budgets\b|\bc\.budgets\b|\bspendSince\b|\bspendFractionOf\b|\bspendReading\b|\bbudgetMeter\b|\bspendLine\b|\bholdFor\(|trpc\.(?:lead\.(?:spend|glance)|budgets\.list)\.queryOptions/;

type Entry =
	/** Puts such a figure in words: `CASES` has a case for it. */
	| { says: true }
	/** Its words are held to the rule by a test elsewhere, named. */
	| { saysIn: string; title: string }
	/** Makes or carries the figures, the estimate apart; or has none. */
	| { prints: false; why: string };

const carries = (why: string): Entry => ({ prints: false, why });

const LIST: Record<string, Entry> = {
	"apps/start/src/desk/lead/LeadSide.tsx": carries(
		"reads the glance for the lead's presence; draws no amount of it",
	),
	"apps/start/src/desk/plan/NowRow.tsx": { says: true },
	"apps/start/src/desk/plan/PlanScreen.tsx": carries(
		"hands the glance's spend to NowRow",
	),
	"apps/start/src/desk/screens/spend/SpendScreen.tsx": { says: true },
	"apps/start/src/desk/screens/spend/spendView.ts": { says: true },
	"apps/start/src/features/fleet/FleetPage.tsx": carries(
		"draws fleetModel's meter and spend line",
	),
	"apps/start/src/features/fleet/fleetModel.ts": { says: true },
	"apps/start/src/features/settings/BudgetsPanel.tsx": carries(
		"draws budgetsDraft's reading",
	),
	"apps/start/src/features/settings/budgetsDraft.ts": { says: true },
	"apps/start/src/routes.tsx": carries("names queries; draws no figure"),
	"packages/api/src/router/budgets.ts": carries(
		"serves BudgetStatus, the estimate a field of its own",
	),
	"packages/api/src/router/projects.ts": carries(
		"hands the ledger's totals, estimate apart, to the project summary",
	),
	"packages/api/src/token-access.ts": carries("names queries; draws no figure"),
	"packages/daemon/src/boot.ts": carries("wires the budget service"),
	"packages/daemon/src/brain-runtime/actions.ts": carries(
		"sums the lead's own spend only, which is never an estimate",
	),
	"packages/daemon/src/brain-runtime/chat-fallback.ts": { says: true },
	"packages/daemon/src/brain-runtime/reads.ts": carries(
		"gives the lead BudgetStatus as data, estimate apart; its 24 h sums are of agents and the lead only",
	),
	"packages/daemon/src/brain-runtime/runtime.ts": { says: true },
	"packages/daemon/src/budgets.ts": {
		saysIn: "packages/daemon/test/spend-estimate.test.ts",
		title: "names the estimate where new work is refused, and in the events",
	},
	"packages/daemon/src/fleet.ts": carries(
		"builds the fleet's figures, estimate apart",
	),
	"packages/daemon/src/headlines.ts": { says: true },
	"packages/daemon/src/health.ts": carries(
		"serves run metrics as data, estimate apart",
	),
	"packages/daemon/src/inbox.ts": carries("hands pauses to the pause card"),
	"packages/daemon/src/lead/cards.ts": carries(
		"hands a pause to the pause card",
	),
	"packages/daemon/src/lead/glance.ts": carries(
		"builds the glance's figures, estimate apart",
	),
	"packages/daemon/src/lead/spend-pause-card.ts": { says: true },
	"packages/daemon/src/lead/spend-source.ts": carries(
		"reads the ledger for lead.spend, estimate apart",
	),
	"packages/daemon/src/lead/spend.ts": { says: true },
	"packages/daemon/src/lead/types.ts": carries("the glance's schema"),
	"packages/daemon/src/project-summary.ts": carries(
		"serves the day's spend as data, estimate apart",
	),
	"packages/daemon/src/resources/budget-windows.ts": carries(
		"counts a budget, estimate apart",
	),
	"packages/daemon/src/spend-accrual.ts": carries("books the charges"),
	"packages/db/src/schema.ts": carries("the ledger's schema"),
	"packages/db/src/spend.ts": carries(
		"writes and sums the ledger, estimate apart",
	),
};

function sources(): string[] {
	const found: string[] = [];
	for (const pattern of [
		"packages/*/src/**/*.{ts,tsx}",
		"apps/start/src/**/*.{ts,tsx}",
	])
		for (const file of new Glob(pattern).scanSync({ cwd: REPO }))
			if (!/\.test\.tsx?$|\/testing\.tsx$|\.gen\.ts$|node_modules/.test(file))
				found.push(file);
	return found.sort();
}

/** The amount that is all estimate in every case. */
const E = 45;
const REASON = /RunPod listed no price|no price listed/;
/** The estimate said as mfw's, with why, and never as measured. */
function saidAsEstimate(where: string, text: string) {
	expect(text, where).toMatch(/estimate/i);
	expect(text, where).toMatch(REASON);
	expect(text, where).not.toMatch(
		/measured(?: by the host)?:?[^.$,;]{0,20}\$45/i,
	);
}

const pause: SpendPause = {
	id: "p",
	budgetId: "resource:runpod:main",
	key: "runpod:main",
	kind: "resource",
	scope: "project",
	unit: "usd",
	window: "day",
	windowStart: 0,
	resetsAt: 86_400_000,
	target: "shared",
	runId: null,
	taskId: null,
	cap: 20,
	at: 1,
	status: "open",
	runIds: [],
	limits: { setting: 20, lowered: false, other: null },
	figures: {
		used: E,
		measured: 0,
		estimated: E,
		told: 0,
		beyond: 0,
		budgetUsed: E,
		budgetEstimated: E,
		budgetLimit: 20,
		reportedTotal: 0,
		budgetBeyond: 0,
	},
};

const estimateBudget = {
	...budgetLine(20, E),
	reportedUsd: 0,
	reportedTotalUsd: 0,
	estimatedUsd: E,
};

const estimateOnly = () => {
	const days = [
		day("2026-06-15", 0),
		day("2026-06-16", 0),
		{ ...day("2026-06-18", E), agentUsd: 0, resourceUsd: E, estimatedUsd: E },
	];
	return spendData({
		days,
		budget: estimateBudget,
		totals: {
			bookedUsd: E,
			hostUsd: 0,
			estimatedUsd: E,
			rows: 1,
			unpricedRows: 0,
			todayBookedUsd: E,
			todayEstimatedUsd: E,
		},
		byAgent: {
			items: [
				{
					key: "runpod:account",
					name: "RunPod, my estimate: no price listed",
					kind: "resource",
					usd: E,
					hostUsd: 0,
					estimatedUsd: E,
				},
			],
			othersCount: 1,
			othersUsd: E,
			othersEstimatedUsd: E,
		},
		byTask: {
			items: [
				{
					project: "harbor",
					taskId: "H-1",
					title: "A card",
					usd: E,
					estimatedUsd: E,
					runningUsd: 0,
				},
			],
			othersCount: 1,
			othersUsd: E,
			othersEstimatedUsd: E,
			untaggedUsd: E,
			untaggedEstimatedUsd: E,
		},
		byProject: [{ project: "harbor", usd: E, estimatedUsd: E, runningUsd: 0 }],
	});
};

const meter = (spend: Parameters<typeof NowRow>[0]["spend"]) =>
	textOf(
		renderToString(
			<NowRow
				project="harbor"
				runs={[]}
				groups={[]}
				waiting={null}
				engine={createIdleEngine()}
				now={0}
				spend={spend}
				navigate={() => {}}
			/>,
		).replace(/<!-- -->/g, ""),
	);

const CASES: Record<string, () => void | Promise<void>> = {
	"apps/start/src/desk/plan/NowRow.tsx": () => {
		const glance = {
			todayUsd: E,
			todayEstimatedUsd: E,
			agentUsd: 0,
			brainUsd: 0,
			claim: "agent-reported" as const,
		};
		const capped = meter({
			...glance,
			budget: {
				limitUsd: 20,
				usedUsd: E,
				hostUsd: 0,
				estimatedUsd: E,
				fraction: E / 20,
				window: "day",
				scope: "machine",
			},
		});
		const open = meter({ ...glance, budget: null });
		for (const [where, text] of [
			["meter at a cap", capped],
			["meter with no cap", open],
		] as const) {
			saidAsEstimate(where, text);
			expect(text, where).toContain("$45.00 of it is my estimate");
			expect(text, where).not.toMatch(/agents’ figures|agents report/);
		}
	},
	"apps/start/src/desk/screens/spend/SpendScreen.tsx": () => {
		const html = renderSpend(estimateOnly());
		const text = textOf(html);
		saidAsEstimate("spending screen", text);
		// Nothing here is the host's measurement, so nothing is marked seen.
		expect(html).not.toContain('data-claim="host-observed"');
		expect(text).not.toMatch(/the host measured|Measured by the host/);
		expect(text).not.toMatch(/agents’ tools reported|Reported by the agents/);
		for (const said of [
			// under the headline
			"$45.00 of it is my estimate: RunPod listed no price.",
			// the cap's meter
			"my estimate $45.00 (RunPod listed no price)",
			// the ledger
			"My estimate, as RunPod listed no price: $45.00",
			// the chart's legend and its table
			"My estimate in a bar: RunPod listed no price.",
			"$45.00, $45.00 of it is my estimate: RunPod listed no price",
		])
			expect(text, said).toContain(said);
		// by desk, the tool, other tools, the card, other cards and the untied
		expect(
			html.match(
				/class="dk-spend__plus">[^<]*\$45\.00 of it is my estimate: RunPod listed no price/g,
			),
		).toHaveLength(6);
		expect(html).toContain('data-claim="inference"');
		expect(html).toContain("dk-spend__est");
	},
	"apps/start/src/desk/screens/spend/spendView.ts": () => {
		saidAsEstimate(
			"the line under the headline",
			stateLine(estimateOnly(), "week"),
		);
	},
	"apps/start/src/features/fleet/fleetModel.ts": () => {
		saidAsEstimate(
			"fleet meter",
			budgetMeter({
				unit: "usd",
				used: E,
				estimated: E,
				limit: 20,
				window: "day",
				fraction: 2.25,
				phase: "exhausted",
			} as never).label,
		);
		saidAsEstimate(
			"fleet spend line",
			spendLine({ usd: E, estimatedUsd: E, tokens: 0 }),
		);
	},
	"apps/start/src/features/settings/budgetsDraft.ts": () => {
		saidAsEstimate(
			"settings row",
			spendReading({
				unit: "usd",
				used: E,
				estimated: E,
				limit: 20,
				fraction: 2.25,
			} as never),
		);
	},
	"packages/daemon/src/brain-runtime/chat-fallback.ts": async () => {
		const answer = await fallbackAnswer("how much did we spend?", "off", {
			capacity: async () => ({
				liveWorkerRuns: 0,
				budgets: [
					{ key: "runpod:main", unit: "usd", used: E, estimated: E, limit: 20 },
				],
				spendLast24h: {
					agent: { usd: 0, tokensIn: 0 },
					brain: { usd: 0, tokensIn: 0 },
				},
			}),
		} as never);
		saidAsEstimate("the records' answer", answer.text);
	},
	"packages/daemon/src/brain-runtime/runtime.ts": () => {
		expect(
			readFileSync(
				join(REPO, "packages/daemon/src/brain-runtime/runtime.ts"),
				"utf8",
			),
		).toContain("cap.budgets.map(budgetReading)");
		saidAsEstimate(
			"the lead's capacity line",
			budgetReading({
				key: "runpod:main",
				unit: "usd",
				used: E,
				estimated: E,
				limit: 20,
				phase: "exhausted",
			}),
		);
	},
	"packages/daemon/src/headlines.ts": () => {
		const { text } = buildHeadline({
			project: "harbor",
			landedToday: 0,
			inboxItems: [],
			budgets: [{ unit: "usd", fraction: 2.25, estimated: E }],
		});
		// A percentage, no amount: it says part of it is mfw's estimate.
		expect(text).toContain("spend 225%, part of it mfw’s estimate");
	},
	"packages/daemon/src/lead/spend-pause-card.ts": () => {
		const body = spendPauseBody(pause, null, {
			amount: (n) => `$${n.toFixed(2)}`,
			when: (ms) => new Date(ms).toISOString(),
			budgetName: () => "“runpod:main”",
			quote: () => null,
		});
		const fact = (label: string) =>
			body.facts.find((f) => f.label === label)?.value;
		expect(fact("The host measured")).toBe("$0.00");
		expect(fact("My estimate: RunPod listed no price")).toBe("$45.00");
		expect(fact("The agents’ tools reported")).toBe("$0.00");
		saidAsEstimate(
			"pause note",
			`${body.why} ${body.facts.map((f) => `${f.label}: ${f.value}`).join(". ")}`,
		);
		expect(fact("Counted against the budget now")).toContain(
			"$45.00 of it is my estimate",
		);
	},
	"packages/daemon/src/lead/spend.ts": () => {
		const view = buildSpend({
			scope: "project",
			now: Date.UTC(2026, 5, 18, 12),
			tz: { tzOffsetMinutes: 0 },
			days: 1,
			byDay: [
				{
					day: Math.floor(Date.UTC(2026, 5, 18) / 86_400_000),
					kind: "resource",
					source: "runpod_estimate",
					usd: E,
					rows: 1,
					unpriced: 0,
				},
			],
			byAccount: [
				{
					kind: "resource",
					accountKey: "runpod:account",
					usd: E,
					hostUsd: 0,
					estimatedUsd: E,
				},
			],
			byTask: [],
			titles: new Map(),
			running: [],
			budgets: [],
			pauses: 0,
			projects: null,
		});
		expect(view.totals).toMatchObject({ hostUsd: 0, estimatedUsd: E });
		saidAsEstimate("the tool's name", view.byAgent.items[0]?.name ?? "");
		expect(view.byAgent.items[0]?.name).toContain("my estimate");
	},
};

describe("spend figures that can hold mfw's estimate", () => {
	test("every file that can reach one is listed, and none listed that cannot", () => {
		const reaching = sources().filter((file) =>
			REACHES.test(readFileSync(join(REPO, file), "utf8")),
		);
		expect(reaching).toEqual(Object.keys(LIST).sort());
		expect(relative(REPO, import.meta.path)).toContain(
			"spend-estimate-printers",
		);
	});

	test("every file listed as saying one has a case, or names the test that does", () => {
		const saying = Object.entries(LIST)
			.filter(([, e]) => "says" in e)
			.map(([file]) => file);
		expect(Object.keys(CASES).sort()).toEqual(saying.sort());
		for (const entry of Object.values(LIST))
			if ("saysIn" in entry)
				expect(readFileSync(join(REPO, entry.saysIn), "utf8")).toContain(
					`test("${entry.title}"`,
				);
	});

	test.each(Object.keys(CASES))("%s says an estimate as one", async (file) => {
		await CASES[file]?.();
	});
});
