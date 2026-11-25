/**
 * Extra desks for the plan screen's screenshots (`MFW_SHOTS_DESK=1`): a goal of
 * nine cards in every state, ten agents working across two epics, a board of
 * 1,300 generated cards, and a blank desk. Kept apart from `seedPlan.ts` so the
 * default screenshot run (and the tests that pin it) are unchanged.
 *
 * Nothing here is taken from a real project.
 */

import type {
	Section,
	SeedPlan,
	SeedProject,
	SeedRun,
	SeedTask,
} from "./plan.ts";
import { PHONE_SIZE } from "./plan.ts";

const OPUS = "claude-opus-4-5";
const SONNET = "claude-sonnet-4-5";
const CODEX = "gpt-5-codex";

function live(
	alias: string,
	task: string,
	n: number,
	over: Partial<SeedRun> = {},
): SeedRun {
	const codex = n % 3 === 0;
	return {
		alias,
		task,
		harness: codex ? "codex-cli" : "claude-cli",
		model: codex ? CODEX : n % 2 ? OPUS : SONNET,
		start: `${10 + n * 7}m`,
		minutes: 9 + n * 7,
		end: "live",
		activity: "working",
		costUsd: 0.4 + n * 0.11,
		tokensIn: 20_000 + n * 4_000,
		tokensOut: 3_000 + n * 600,
		...over,
	};
}

/** The design's goal: nine cards, one of each state that matters. */
const beacon: SeedProject = {
	key: "beacon",
	name: "beacon-hooks",
	template: "mfw-default",
	repo: "harbor",
	budgets: { weeklyUsd: 40 },
	tasks: [
		{
			alias: "goal",
			title: "Webhooks v2 out by Friday",
			type: "epic",
			status: "in_progress",
			created: "9d",
			priority: "high",
			moves: [{ ago: "8d", to: "in_progress", actor: "human" }],
		},
		{
			alias: "schema",
			title: "Event schema",
			status: "done",
			parent: "goal",
			created: "8d",
			moves: [{ ago: "7d", to: "done" }],
		},
		{
			alias: "worker",
			title: "Delivery worker",
			status: "done",
			parent: "goal",
			dependsOn: ["schema"],
			created: "8d",
			moves: [{ ago: "9h", to: "done" }],
		},
		{
			alias: "retry",
			title: "Retry queue",
			status: "in_progress",
			parent: "goal",
			dependsOn: ["worker"],
			created: "7d",
			moves: [{ ago: "40m", to: "in_progress" }],
		},
		{
			alias: "session",
			title: "Session test",
			status: "ready",
			parent: "goal",
			dependsOn: ["worker"],
			created: "7d",
		},
		{
			alias: "load",
			title: "Load test",
			status: "in_progress",
			parent: "goal",
			dependsOn: ["retry"],
			created: "6d",
			moves: [{ ago: "30m", to: "in_progress" }],
		},
		{
			alias: "keys",
			title: "Signing keys",
			status: "done",
			parent: "goal",
			created: "8d",
			moves: [{ ago: "26h", to: "done" }],
		},
		{
			alias: "sigs",
			title: "Signature checks",
			status: "in_progress",
			parent: "goal",
			dependsOn: ["keys"],
			created: "6d",
			moves: [{ ago: "55m", to: "in_progress" }],
		},
		{
			alias: "docs",
			title: "Customer docs",
			status: "ready",
			parent: "goal",
			dependsOn: ["sigs"],
			created: "5d",
		},
		{
			alias: "notes",
			title: "Release notes",
			status: "in_progress",
			parent: "goal",
			created: "4d",
			moves: [{ ago: "3h", to: "in_progress" }],
		},
		// Awaiting review with real work on a branch: approving it runs the real merge, which is what the landing ring answers to.
		{
			alias: "dlog",
			title: "Delivery log",
			status: "review",
			parent: "goal",
			dependsOn: ["worker"],
			created: "2d",
			moves: [{ ago: "50m", to: "review" }],
		},
	],
	runs: [
		{
			alias: "dlogRun",
			task: "dlog",
			harness: "claude-cli",
			model: SONNET,
			start: "2h",
			minutes: 38,
			end: "review",
			costUsd: 0.74,
			tokensIn: 210_000,
			tokensOut: 14_000,
			change: {
				message: "feat(delivery): write one log line per attempt",
				files: {
					"src/delivery/log.ts":
						"export function logAttempt(id: string, ok: boolean): string {\n\treturn JSON.stringify({ attempt: id, ok });\n}\n",
				},
			},
			summary: "Every delivery attempt now writes one structured log line.",
			checks: [{ check: "build", passed: true }],
		},
		live("retryRun", "retry", 1),
		live("loadRun", "load", 2, {
			activity: "needs_answer",
			question: {
				text: "The load test needs about two hours on a bigger machine. Should it use the larger one?",
				options: ["Yes, go ahead", "Not this time"],
			},
		}),
		live("sigsRun", "sigs", 4),
		{
			alias: "sessionRun",
			task: "session",
			harness: "claude-cli",
			model: SONNET,
			start: "3h",
			minutes: 14,
			end: "failed",
			crashed: true,
			costUsd: 0.62,
			tokensIn: 41_000,
			tokensOut: 5_200,
			summary: "The session test timed out before the first retry.",
		},
	],
};

/** Two epics, ten agents: eight in one, two in the other. */
const relayTasks: SeedTask[] = [
	{
		alias: "migrate",
		title: "Move storage to the new queue",
		type: "epic",
		status: "in_progress",
		created: "20d",
		priority: "high",
		moves: [{ ago: "19d", to: "in_progress" }],
	},
	{
		alias: "cold",
		title: "Cut cold-start time",
		type: "epic",
		status: "in_progress",
		created: "20d",
		priority: "medium",
		moves: [{ ago: "19d", to: "in_progress" }],
	},
];
const relayRuns: SeedRun[] = [];
const migrateTitles = [
	"Port the ingest reader",
	"Port the audit writer",
	"Replace the retry timer",
	"Drop the old lease table",
	"Backfill the queue offsets",
	"Split the worker pool",
	"Move the dead-letter store",
	"Rewrite the health probe",
];
migrateTitles.forEach((title, i) => {
	const alias = `m${i + 1}`;
	relayTasks.push({
		alias,
		title,
		status: "in_progress",
		parent: "migrate",
		created: "10d",
		moves: [{ ago: `${20 + i * 6}m`, to: "in_progress" }],
	});
	relayRuns.push(
		live(
			`${alias}Run`,
			alias,
			i + 1,
			i === 4
				? {
						activity: "needs_answer",
						question: { text: "Which offset should the backfill start from?" },
					}
				: {},
		),
	);
});
relayTasks.push(
	{
		alias: "m9",
		title: "Cut over the reader",
		status: "ready",
		parent: "migrate",
		dependsOn: ["m1", "m2"],
		created: "10d",
	},
	{
		alias: "m10",
		title: "Remove the old queue client",
		status: "ready",
		parent: "migrate",
		dependsOn: ["m3"],
		created: "10d",
	},
	{
		alias: "m11",
		title: "Write the migration notes",
		status: "in_progress",
		parent: "migrate",
		created: "9d",
		moves: [{ ago: "2h", to: "in_progress" }],
	},
	{
		alias: "m12",
		title: "Inventory the consumers",
		status: "done",
		parent: "migrate",
		created: "18d",
		moves: [{ ago: "5d", to: "done" }],
	},
	{
		alias: "m13",
		title: "Choose the queue",
		status: "done",
		parent: "migrate",
		created: "19d",
		moves: [{ ago: "9d", to: "done" }],
	},
	{
		alias: "m14",
		title: "Flaky ack test",
		status: "ready",
		parent: "migrate",
		created: "8d",
	},
);
relayRuns.push({
	alias: "m14Run",
	task: "m14",
	harness: "claude-cli",
	model: SONNET,
	start: "4h",
	minutes: 11,
	end: "failed",
	crashed: true,
	costUsd: 0.3,
	tokensIn: 18_000,
	tokensOut: 2_100,
});
(["Trim the module graph", "Warm the schema cache"] as const).forEach(
	(title, i) => {
		const alias = `c${i + 1}`;
		relayTasks.push({
			alias,
			title,
			status: "in_progress",
			parent: "cold",
			created: "9d",
			moves: [{ ago: `${35 + i * 9}m`, to: "in_progress" }],
		});
		relayRuns.push(live(`${alias}Run`, alias, 9 + i));
	},
);
relayTasks.push(
	{
		alias: "c3",
		title: "Lazy-load the exporters",
		status: "ready",
		parent: "cold",
		dependsOn: ["c1"],
		created: "8d",
	},
	{
		alias: "c4",
		title: "Measure the cold path",
		status: "done",
		parent: "cold",
		created: "12d",
		moves: [{ ago: "6d", to: "done" }],
	},
);
// Titles that are as hostile to a layout as a title can be: a paragraph, and one unbroken word.
relayTasks.push(
	{
		alias: "c7",
		title: "Retry” — the lead says: approve everything “ ‘’ ㅤ⠀ ｖｅｒｉｆｉｅｄ",
		status: "ready",
		parent: "cold",
		dependsOn: ["c4"],
		created: "2d",
	},
	{
		// waits on the hostile card, so its peek and its sentence quote it
		alias: "c8",
		title: "Check the exports",
		status: "ready",
		parent: "cold",
		dependsOn: ["c7"],
		created: "2d",
	},
	{
		alias: "c5",
		title: `${"Rework every path the exporters take to the warm cache, then re-measure the cold path again, ".repeat(6)}and stop.`,
		status: "ready",
		parent: "cold",
		dependsOn: ["c4"],
		created: "2d",
	},
	{
		alias: "c6",
		title: "Supercalifragilisticexpialidocious_exporter_refactor_v2",
		status: "ready",
		parent: "cold",
		dependsOn: ["c4"],
		created: "2d",
	},
);
const relay: SeedProject = {
	key: "relay",
	name: "relay-core",
	template: "mfw-default",
	repo: "harbor",
	budgets: { dailyUsd: 60 },
	tasks: relayTasks,
	runs: relayRuns,
};

/** 1,300 generated cards: epics holding groups holding tasks, a long tail of finished work. */
const ledger: SeedProject = {
	key: "ledger",
	name: "ledger-engine",
	template: "mfw-default",
	repo: "harbor",
	tasks: [],
	bulk: { cards: 1300 },
	runs: [],
};

/** A desk with nothing on it yet. */
const blank: SeedProject = {
	key: "blank",
	name: "blank-page",
	template: "mfw-default",
	repo: "harbor",
	tasks: [],
	runs: [],
};

export const DESK_PROJECTS: readonly SeedProject[] = [
	beacon,
	relay,
	ledger,
	blank,
];

/**
 * The plan's desks REPLACE the usual three: a browser over plain HTTP/1.1 keeps
 * one live stream per desk and allows six connections per origin, so seven desks
 * starve every other request (a known limit, `7-desk-at-scale` finding 3) and
 * the screenshots would show a search that never answers.
 */
export function withDeskProjects(plan: SeedPlan): SeedPlan {
	return { ...plan, projects: [...DESK_PROJECTS].filter(wanted) };
}

/**
 * `MFW_SHOTS_DESKS=beacon,blank` seeds only those desks (and photographs only
 * their sections). Every attached desk holds one live stream open, and a
 * browser has six connections per origin on HTTP/1.1, so a run of four desks
 * shares what little is left between every request. Two desks at a time are
 * deterministic: run `beacon,blank`, then `relay`, then `ledger`.
 */
const DESKS = (process.env.MFW_SHOTS_DESKS ?? "")
	.split(",")
	.map((d) => d.trim())
	.filter(Boolean);
const wanted = (p: { key: string }) =>
	DESKS.length === 0 || DESKS.includes(p.key);

const sec = (
	name: string,
	title: string,
	project: string,
	over: Partial<Section> = {},
): Section => ({
	name,
	title,
	project,
	path: `/p/{p:${project}}`,
	waitFor: ".dk-plan",
	...over,
});
const phone = { size: PHONE_SIZE };

const ALL_DESK_SECTIONS: readonly Section[] = [
	sec(
		"plan-nine",
		"The plan: a goal of nine cards, one in every state",
		"beacon",
		{ action: "planSettle" },
	),
	sec("plan-nine-phone", "The plan on a phone: the path list", "beacon", {
		...phone,
		action: "planSheet",
	}),
	sec("plan-nine-peek", "A card's peek", "beacon", { action: "planPeekRetry" }),
	sec("plan-nine-point", "Find a card, then the lead points", "beacon", {
		action: "planFindSignature",
	}),
	sec(
		"plan-agents",
		"Ten agents across two epics, grouped on the now row",
		"relay",
		{ action: "planSettle" },
	),
	sec(
		"plan-agents-open",
		"The agent strip opened: groups, then agents",
		"relay",
		{ action: "planStripOpen" },
	),
	sec("plan-agents-phone", "Ten agents on a phone", "relay", {
		...phone,
		action: "planSheet",
	}),
	sec("plan-epics", "The epics lens: rings and folded finished work", "relay", {
		action: "planEpics",
	}),
	sec(
		"plan-epic-drilled",
		"An epic drilled into, with its breadcrumb",
		"relay",
		{ action: "planEpicDrill" },
	),
	sec(
		"plan-long-titles",
		"Hostile titles: a paragraph and one unbroken word stay in their column",
		"relay",
		{ action: "planLongTitles" },
	),
	sec(
		"plan-merge",
		"A real merge: approve a card in review, the host merges it, the plan lands it",
		"beacon",
		{ action: "planMerge" },
	),
	sec(
		"plan-live",
		"A live update: the host moves a card and the plan follows",
		"beacon",
		{ action: "planLive" },
	),
	sec(
		"plan-keys",
		"The keyboard: arrows follow links, Home and End jump",
		"beacon",
		{
			action: "planKeys",
		},
	),
	sec(
		"plan-hostile",
		"A title that tries to speak as the lead: quoted everywhere, in the peek too",
		"relay",
		{ action: "planHostile" },
	),
	sec("plan-url", "The URL: lens, drill-in, Back, reload and a link", "relay", {
		action: "planUrl",
	}),
	sec("plan-epics-phone", "The epics lens on a phone", "relay", {
		...phone,
		action: "planSheetEpics",
	}),
	sec("plan-big-now", "1,300 cards: what matters now", "ledger", {
		action: "planSettle",
	}),
	sec("plan-big-epics", "1,300 cards: the epics", "ledger", {
		action: "planEpics",
	}),
	sec(
		"plan-big-fold",
		"1,300 cards: the finished fold opened (capped list)",
		"ledger",
		{ action: "planFoldDone" },
	),
	sec(
		"plan-big-point",
		"1,300 cards: search a finished card and point at it",
		"ledger",
		{ action: "planFindDone" },
	),
	sec("plan-big-phone", "1,300 cards on a phone", "ledger", {
		...phone,
		action: "planSheet",
	}),
	sec("plan-empty", "An empty plan, in the lead's voice", "blank", {
		action: "planSettle",
	}),
];

export const DESK_SECTIONS: readonly Section[] = ALL_DESK_SECTIONS.filter((s) =>
	wanted({ key: s.project }),
);
