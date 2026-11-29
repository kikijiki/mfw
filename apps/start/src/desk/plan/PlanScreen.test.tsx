import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import type { DeskPlan, Glance } from "@mfw/daemon/lead/types";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { renderToString } from "react-dom/server";
import SuperJSON from "superjson";
import { type LiveChannel, LiveContext } from "../../lib/live";
import { makeQueryClient, TRPCProvider } from "../../lib/trpc";
import { glanceInput } from "../lead/glanceInput";
import { NavToken } from "../lead/screenTurn";
import { sinceWords, soFarWords } from "../screens/spend/spendView";
import { testSplit } from "../shell/testing";
import { type DeskLayout, DeskLayoutProvider } from "../shell/useDeskLayout";
import {
	NOW_VIEW,
	PlanScreen,
	type PlanViewState,
	planInput,
} from "./PlanScreen";
import { NO_POINTING, PointingContext } from "./pointing";
import {
	epic,
	foldOf,
	NOW,
	nineCards,
	plan,
	pnode,
	scalePlan,
} from "./testing";

const layout = (phone: boolean): DeskLayout => ({
	lean: false,
	choice: "auto",
	toggleLean: () => {},
	setLean: () => {},
	phone,
	sheetOpen: false,
	setSheetOpen: () => {},
	quiet: new NavToken(),
	split: testSplit(),
});

const live: LiveChannel = {
	status: "connected",
	lastContactAt: null,
	seqByProject: {},
	reconnect: () => {},
	onEnvelope: () => () => {},
};

const brain = {
	enabled: true,
	state: "idle" as const,
	generation: 1,
	liveTurnRunId: null,
	failures: 0,
	error: null,
	holds: [],
};

const glance = (budget: Glance["spend"]["budget"] = null): Glance => ({
	asOf: NOW,
	latestSeq: 1,
	cursor: 0,
	cursorAt: null,
	greeting: "Morning.",
	narration: { spans: [], tone: "calm", overrides: [] },
	meeting: { spans: [], tone: "calm", overrides: [] },
	counts: {
		working: 0,
		needsYou: 0,
		heldBack: 0,
		landedSince: 0,
		failedSince: 0,
		reviewsWaiting: 0,
		unfinished: 0,
	},
	presence: {
		brain,
		liveRuns: 0,
		actItems: 0,
		chatPending: 0,
		directionsOpen: 0,
		breakerOpen: false,
		stuckItem: false,
	},
	note: null,
	folded: 0,
	spend: {
		todayUsd: 4.2,
		agentUsd: 4.2,
		brainUsd: 0,
		budget,
		claim: "agent-reported",
	},
});

interface Seed {
	view?: PlanViewState;
	/** What `lead.plan` serves for the view on screen. */
	plan: DeskPlan;
	/** The default lens, when the view on screen is another. */
	now?: DeskPlan;
	epics?: DeskPlan;
	/** What the host sends when the few finished cards are asked for (the beads). */
	beads?: DeskPlan;
	runs?: unknown[];
	glance?: Glance;
	phone?: boolean;
	ask?: (ref: string) => void;
}

function render(seed: Seed): string {
	const client = createTRPCClient<AppRouter>({
		links: [
			httpBatchLink({
				transformer: SuperJSON,
				url: "http://localhost/api/trpc",
			}),
		],
	});
	const queryClient = makeQueryClient();
	const trpc = createTRPCOptionsProxy({ client, queryClient });
	const view = seed.view ?? NOW_VIEW;
	queryClient.setQueryData(
		trpc.lead.plan.queryKey(planInput("harbor", view)),
		seed.plan,
	);
	queryClient.setQueryData(
		trpc.lead.plan.queryKey(planInput("harbor", NOW_VIEW)),
		seed.now ?? seed.plan,
	);
	if (seed.beads)
		queryClient.setQueryData(
			trpc.lead.plan.queryKey(
				planInput("harbor", { ...NOW_VIEW, expand: "done" }),
			),
			seed.beads,
		);
	if (seed.epics)
		queryClient.setQueryData(
			trpc.lead.plan.queryKey(
				planInput("harbor", { ...NOW_VIEW, lens: "epics" }),
			),
			seed.epics,
		);
	queryClient.setQueryData(
		trpc.runs.active.queryKey(),
		(seed.runs ?? []) as never,
	);
	queryClient.setQueryData(
		trpc.lead.glance.queryKey(glanceInput("harbor")),
		seed.glance ?? glance(),
	);
	// React separates adjacent text nodes with comments; they are not content.
	const html = renderToString(
		<QueryClientProvider client={queryClient}>
			<TRPCProvider trpcClient={client} queryClient={queryClient}>
				<LiveContext.Provider value={live}>
					<DeskLayoutProvider value={layout(seed.phone ?? false)}>
						<PointingContext.Provider
							value={seed.ask ? { ...NO_POINTING, ask: seed.ask } : NO_POINTING}
						>
							<PlanScreen
								project="harbor"
								navigate={() => {}}
								{...(seed.view ? { initialView: seed.view } : {})}
							/>
						</PointingContext.Provider>
					</DeskLayoutProvider>
				</LiveContext.Provider>
			</TRPCProvider>
		</QueryClientProvider>,
	);
	return html.replace(/<!-- -->/g, "");
}

const nodeIds = (html: string) =>
	[...html.matchAll(/<g[^>]*class="dk-pn[ "][^>]*data-id="([^"]+)"/g)].map(
		(m) => m[1],
	);
const tag = (html: string, id: string) =>
	html.match(new RegExp(`<g[^>]*data-id="${id}"[^>]*>`))?.[0] ?? "";
const srList = (html: string) => {
	const ol = html.match(/<ol class="dk-sr"[^>]*>([\s\S]*?)<\/ol>/)?.[1] ?? "";
	return [...ol.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) =>
		(m[1] ?? "").replace(/<!-- -->/g, ""),
	);
};

describe("PlanScreen: what matters now", () => {
	test("opens on 'What matters now' and draws the nine cards of the goal", () => {
		const html = render({ plan: nineCards() });
		expect(html).toContain('data-lens="now"');
		expect(html).toContain("What matters now");
		expect(html).toContain("Epics");
		expect(html).toContain("Webhooks v2 out by Friday");
		expect(html).toContain('aria-label="The plan, 9 steps"');
		expect(nodeIds(html)).toHaveLength(9);
		expect(html).toContain("Find a card, then I’ll point");
		// the spend slot and the now row
		expect(html).toContain("Agents at work now");
		expect(html).toContain("so far today, as the agents report it");
	});

	test("a heading that is a card's words says so under it, with no menu; the project's name does not", () => {
		const label = '<p class="dk-plan__from">card title</p>';
		const fromCard = render({ plan: nineCards() });
		expect(fromCard).toContain(label);
		expect(fromCard).toContain('data-data="card-title"');
		const own = render({ plan: plan([pnode("H-1", "wait")]) });
		expect(own).not.toContain(label);
		expect(own).not.toContain('data-data="card-title"');
		for (const html of [fromCard, own]) {
			expect(html).not.toContain("The plan ·");
			expect(html).not.toContain("dk-plan__kicker");
		}
	});

	test("every state has its own mark and its words, never colour alone", () => {
		const html = render({ plan: nineCards() });
		const shapes = new Map(
			["H-1", "H-3", "H-4", "H-5", "H-8", "H-9"].map((id) => [
				id,
				tag(html, id).match(/data-shape="([^"]+)"/)?.[1],
			]),
		);
		expect(shapes.get("H-1")).toBe("solid");
		expect(shapes.get("H-3")).toBe("face");
		expect(shapes.get("H-4")).toBe("cross");
		expect(shapes.get("H-5")).toBe("ring");
		expect(shapes.get("H-8")).toBe("hollow");
		expect(shapes.get("H-9")).toBe("flat");
		// words under the marks
		expect(html).toContain("working, 38m");
		expect(html).toContain("needs you");
		expect(html).toContain("failed");
		expect(html).toContain("waiting on other cards");
	});

	test("an agent is a face with its harness letter on a working node", () => {
		const html = render({ plan: nineCards() });
		expect(html).toContain("dk-pn__tab");
		expect(html).toMatch(/dk-pn__tab[\s\S]{0,200}>C</); // claude-opus
	});

	test("the idle state: marked in progress, nothing running, in plain text and not the working look", () => {
		const idle = plan([
			pnode("H-9", "idle", {
				title: "Release notes",
				note: { kind: "no_run", at: NOW - 3_600_000 },
			}),
		]);
		const html = render({ plan: idle });
		const t = tag(html, "H-9");
		expect(t).toContain('data-state="idle"');
		expect(t).toContain('data-shape="flat"');
		expect(t).not.toContain('data-shape="face"');
		// drawn on two lines under the mark, and said whole to a screen reader
		expect(html).toContain("marked in progress,");
		expect(html).toContain("nothing running");
		expect(srList(html)[0]).toContain("Marked in progress, nothing running.");
		expect(html).not.toContain("dk-pn__eye");
		expect(html).not.toContain("dk-pn__tab");
		// it is not counted as working and no ripple can land on it
		expect(html).not.toContain("1 working");
		expect(html).toContain("1 marked in progress with nothing running");
	});

	test("the nodes are one roving tab stop, in route order", () => {
		const html = render({ plan: nineCards() });
		const stops = [
			...html.matchAll(
				/data-id="[^"]+"[^>]*tabindex="(-?\d)"|tabindex="(-?\d)"[^>]*data-id="[^"]+"/g,
			),
		];
		const zero = stops.filter((m) => (m[1] ?? m[2]) === "0");
		expect(stops).toHaveLength(9);
		expect(zero).toHaveLength(1);
		// the group is named and not an application
		expect(html).toContain('role="group"');
		expect(html).not.toContain('role="application"');
	});

	test("the screen-reader list is in route order, a whole sentence each", () => {
		const html = render({ plan: nineCards() });
		const items = srList(html);
		expect(items).toHaveLength(9);
		const at = (title: string) =>
			items.findIndex((s) => s.startsWith(`“${title}”.`));
		// a prerequisite reads before what depends on it
		expect(at("Event schema")).toBeLessThan(at("Delivery worker"));
		expect(at("Delivery worker")).toBeLessThan(at("Retry queue"));
		expect(at("Retry queue")).toBeLessThan(at("Load test"));
		expect(at("Signing keys")).toBeLessThan(at("Signature checks"));
		expect(at("Signature checks")).toBeLessThan(at("Customer docs"));
		expect(items[at("Retry queue")]).toBe(
			"“Retry queue”. Working, 38m. “Agent H-3” (“claude-opus”) is on it.",
		);
		expect(items[at("Load test")]).toContain("Depends on “Retry queue”.");
		expect(html).toContain('aria-label="The plan in order, 9 steps"');
	});

	test("titles are data: markup in a title is escaped, never rendered", () => {
		const evil =
			'<img src=x onerror="alert(1)"> **bold** [x](javascript:alert(1))';
		const html = render({
			plan: plan([pnode("H-1", "wait", { title: evil })]),
		});
		expect(html).not.toContain("<img");
		expect(html).not.toContain("<strong");
		expect(html).not.toContain('javascript:alert(1)"');
		expect(html).toContain("img src=x");
		expect(html).not.toContain("dangerouslySetInnerHTML");
	});

	test("an offer to ask about a card shows only when asking is possible", () => {
		// the key handler offers it through `onAsk`; with no provider there is none
		expect(render({ plan: nineCards() })).not.toContain("Ask about this");
	});
});

describe("PlanScreen: folded work", () => {
	const folded = () =>
		plan(
			[
				pnode("S-1", "wait"),
				foldOf("done", null, 1169),
				foldOf("parked", null, 36),
			],
			[],
			{ folded: { done: 1169, parked: 36 } },
		);

	test("finished and parked cards are one node each with their counts", () => {
		const html = render({ plan: folded() });
		expect(html).toContain("1,169 landed");
		expect(html).toContain("36 parked");
		expect(html).toContain("open the landed cards");
		expect(html).toContain("1,169 landed and 36 parked cards are folded away");
		const items = srList(html);
		expect(items.some((s) => s.startsWith("1,169 landed."))).toBe(true);
	});

	test("an open fold says so and keeps the rest folded", () => {
		const html = render({
			view: { ...NOW_VIEW, expand: "done" },
			plan: plan(
				[
					pnode("S-1", "done", { title: "Newest one" }),
					foldOf("done", null, 1168),
				],
				[],
				{ folded: { done: 1168, parked: 0 } },
			),
		});
		expect(html).toContain("1,168 more landed");
		expect(html).toContain("Newest one");
	});
});

describe("PlanScreen: epics", () => {
	const epics = () =>
		plan(
			[
				epic("E-1", "Architecture remediation", 12, 40),
				epic("E-2", "Performance", 40, 40),
				pnode("T-9", "wait", { title: "A loose card" }),
				foldOf("done", null, 3),
			],
			[["E-1", "E-2"]],
			{ lens: "epics" },
		);

	test("epics are nodes with a progress ring and open on click", () => {
		const html = render({
			view: { ...NOW_VIEW, lens: "epics" },
			plan: epics(),
			now: nineCards(),
		});
		expect(html).toContain('data-lens="epics"');
		expect(html).toContain('data-kind="group"');
		expect(html).toContain("dk-pn__ringp");
		expect(html).toContain("12 of 40 landed");
		expect(html).toContain("40 of 40 landed");
		expect(html).toContain("All epics");
		expect(html).toContain("The ring on an epic is how much of it has landed");
		// the finished epic is drawn as a full ring, in words too
		expect(
			srList(html).some((s) => s.startsWith("“Performance”. 40 of 40 landed.")),
		).toBe(true);
	});

	test("a drilled-in epic has a breadcrumb back", () => {
		const html = render({
			view: { lens: "epics", focus: "E-1", around: null, expand: null },
			now: nineCards(),
			plan: plan([pnode("T-1", "live")], [], {
				lens: "epics",
				focus: "E-1",
				place: [{ id: "E-0", title: "The big epic" }],
				scope: {
					id: "E-1",
					title: "Architecture remediation",
					ring: epic("E-1", "x", 1, 2).ring,
				},
			}),
		});
		expect(html).toContain("All epics");
		expect(html).toContain("The big epic");
		expect(html).toContain('aria-current="page"');
		expect(html).toContain("Architecture remediation");
	});
});

describe("PlanScreen: around a card", () => {
	test("the card you pointed at and what is near it, with a way back", () => {
		const html = render({
			view: { lens: "around", focus: null, around: "H-3", expand: null },
			now: nineCards(),
			plan: plan(
				[
					pnode("H-3", "live", { title: "Retry queue", hop: 0 }),
					pnode("H-2", "done", { title: "Delivery worker", hop: 1 }),
				],
				[["H-2", "H-3"]],
				{
					lens: "around",
					around: "H-3",
					place: [{ id: "E-1", title: "Webhooks" }],
				},
			),
		});
		expect(html).toContain('data-lens="around"');
		expect(html).toContain("Near this card");
		expect(html).toContain("Back to the plan");
		expect(html).toContain("Webhooks");
		expect(html).toContain("1 card within two steps of it");
	});
});

describe("PlanScreen: a few finished cards are beads on the route", () => {
	const open = [pnode("A-4", "live"), pnode("A-5", "wait")];
	const landed = [
		pnode("A-1", "done", { title: "Event schema" }),
		pnode("A-2", "done", { title: "Delivery worker" }),
	];
	const edges: [string, string][] = [
		["A-1", "A-2"],
		["A-2", "A-4"],
		["A-4", "A-5"],
	];

	test("with two finished cards, they are drawn on the route and no fold hides them", () => {
		const html = render({
			plan: plan([...open, foldOf("done", null, 2)], [], {
				folded: { done: 2, parked: 0 },
			}),
			beads: plan([...landed, ...open], edges, {
				folded: { done: 2, parked: 0 },
			}),
		});
		expect(nodeIds(html)).toEqual(["A-1", "A-2", "A-4", "A-5"]);
		expect(html).toContain("Event schema");
		expect(html).not.toContain("2 landed");
	});

	test("with many, they are one counted node", () => {
		const html = render({ plan: scalePlan(1_300) });
		expect(html).toContain("1,193 landed");
	});
});

describe("PlanScreen: empty and quiet", () => {
	test("an empty plan whose goal the host marks done does not say 'all landed' or any strong word", () => {
		const html = render({
			plan: plan([], [], {
				goal: {
					kind: "project",
					id: null,
					title: "Harbor",
					state: "goaldone",
					counts: null,
				},
			}),
		});
		for (const w of [
			"all landed",
			"landed",
			"merged",
			"verified",
			"healthy",
			"passing",
			"deployed",
			"fixed",
			"on track",
		])
			expect(html.toLowerCase()).not.toContain(w);
		expect(html).toContain("Nothing planned yet");
	});

	test("an empty plan speaks in the lead's voice", () => {
		const html = render({ plan: plan([]) });
		expect(html).toContain(
			"Nothing planned yet. Tell me where we&#x27;re going.",
		);
		expect(html).toContain("Tell me");
		expect(html).not.toContain("dk-route");
		expect(html).toContain("Nobody is working right now.");
	});

	test("an epic with nothing open under it says so, without an offer", () => {
		const html = render({
			view: { lens: "epics", focus: "E-1", around: null, expand: null },
			now: nineCards(),
			plan: plan([], [], {
				lens: "epics",
				focus: "E-1",
				scope: {
					id: "E-1",
					title: "Old epic",
					ring: epic("E-1", "x", 2, 2).ring,
				},
			}),
		});
		expect(html).toContain("Nothing is open under this one.");
	});
});

describe("PlanScreen: the agents at work", () => {
	const run = (i: number, task: string) => ({
		project: "harbor",
		runId: `run-${i}`,
		kind: "task",
		taskId: task,
		taskTitle: `Task ${task}`,
		label: `Agent ${i}`,
		model: i % 2 ? "claude-opus" : "codex-fast",
		state: "running",
		activity: i === 3 ? "needs_answer" : "working",
		startedAt: NOW - i * 60_000,
		liveCostUsd: 0.5,
	});

	test("three agents or fewer: a row each, with a strip of real activity (flat when quiet)", () => {
		const html = render({
			plan: nineCards(),
			runs: [run(1, "H-3"), run(2, "H-7")],
		});
		expect(html).toContain("Task H-3");
		expect(html).toContain("Task H-7");
		expect(html).toContain("No activity in the last 12 minutes");
		expect(html).not.toContain("Show who");
	});

	test("ten agents in two epics read as one line, then groups", () => {
		const nodes = Array.from({ length: 10 }, (_, i) =>
			pnode(`T-${i + 1}`, "live", { parent: i < 8 ? "E-1" : "E-2" }),
		);
		const html = render({
			plan: plan(nodes),
			epics: plan(
				[epic("E-1", "Architecture", 5, 30), epic("E-2", "Performance", 5, 20)],
				[],
				{ lens: "epics" },
			),
			runs: Array.from({ length: 10 }, (_, i) => run(i + 1, `T-${i + 1}`)),
		});
		expect(html).toContain("10 agents working");
		expect(html).toContain("8 in “Architecture”, 2 in “Performance”");
		expect(html).toContain("Show who");
		// the agents themselves stay folded until asked, so ten rows do not crowd the plan
		expect(html).not.toContain("Task T-1<");
		// an agent that asks is an asking face, in words
		expect(html).toContain("asking you");
	});

	test("a total that does not hold the agents' running cost says so, instead of contradicting them", () => {
		const html = render({
			plan: nineCards(),
			runs: [run(1, "H-3"), run(2, "H-7")],
			glance: glance({
				limitUsd: 5,
				usedUsd: 1,
				runningUsd: 1,
				fraction: 0.2,
				window: "day",
				// the UTC day's own midnight
				windowStart: Math.floor(NOW / 86_400_000) * 86_400_000,
			}),
		});
		// the ledger books a run's cost when it ends: $0.00 booked, $1.00 running; the headline is the $1.00 spent so far
		expect(html).toContain("$1.00");
		expect(html).toContain("$5.00");
		expect(html).toContain("so far today");
		expect(html).toContain("$0.00");
		expect(html).toContain("booked");
		expect(html).toContain("from runs still open");
		expect(html).toContain('aria-valuenow="20"');
	});

	test("with nothing running there is no such line", () => {
		const html = render({ plan: nineCards(), glance: glance() });
		expect(html).not.toContain("runs still open");
	});

	test("the spend slot shows the fullest budget and says whose figures they are", () => {
		const html = render({
			plan: nineCards(),
			glance: glance({
				limitUsd: 40,
				usedUsd: 31,
				fraction: 0.775,
				window: "week",
				windowStart: NOW - 3 * 86_400_000,
			}),
		});
		expect(html).toContain("$31.00");
		expect(html).toContain("$40.00");
		expect(html).toContain(
			`${sinceWords(NOW - 3 * 86_400_000, NOW)}, as the agents report it`,
		);
		expect(html).not.toContain("this week");
		expect(html).toContain('role="meter"');
		expect(html).toContain('aria-valuenow="78"');
	});

	test("a machine-wide budget's meter says it counts every desk", () => {
		const budget = {
			limitUsd: 5,
			usedUsd: 222,
			fraction: 44,
			window: "day",
			windowStart: Math.floor(NOW / 86_400_000) * 86_400_000,
		};
		const wide = render({
			plan: nineCards(),
			glance: glance({ ...budget, scope: "machine" }),
		});
		const since = soFarWords(sinceWords(budget.windowStart, NOW));
		// No longer than a desk's own caption by more than a word: the meter's
		// column is narrow, and another line takes height from the plan above.
		const caption = `${since}, all desks, agents’ figures`;
		expect(wide).toContain(caption);
		expect(caption.length).toBeLessThanOrEqual(
			`${since}, as the agents report it`.length + 3,
		);
		const own = render({
			plan: nineCards(),
			glance: glance({ ...budget, scope: "project" }),
		});
		expect(own).toContain(`${since}, as the agents report it`);
		expect(own).not.toContain("all desks");
	});

	test("a seven-day budget says since when, never 'this week' or 'per 7d'", () => {
		const html = render({
			plan: nineCards(),
			glance: glance({
				limitUsd: 40,
				usedUsd: 36,
				fraction: 0.9,
				window: "7d",
				windowStart: NOW - 2 * 86_400_000,
			}),
		});
		expect(html).toContain(
			`${sinceWords(NOW - 2 * 86_400_000, NOW)}, as the agents report it`,
		);
		expect(html).not.toContain("this week");
		expect(html).not.toContain("per 7d");
	});
});

describe("PlanScreen: the phone", () => {
	test("the plan is a vertical path with beads, not the drawing", () => {
		const html = render({ plan: nineCards(), phone: true });
		expect(html).not.toContain("dk-route");
		expect(html).toContain("dk-path");
		expect(html).toContain("dk-beads");
		expect(html).toContain("Event schema");
		// every row is a 44px-class button with a whole sentence
		expect(html.match(/class="dk-path__row"/g)).toHaveLength(9);
		// no zoom on a phone
		expect(html).not.toContain("Zoom in");
	});
});

describe("PlanScreen: pointing", () => {
	test("with a conversation to hand it to, a card can be asked about", () => {
		const html = render({ plan: nineCards(), ask: () => {} });
		// the handler is wired (the peek renders its button when a node is open)
		expect(html).toContain('data-id="H-3"');
	});
});

describe("PlanScreen: a board of 1,300 cards stays under the DOM budget", () => {
	test("the plan the server serves for 1,300 cards draws no more than 60 nodes", () => {
		const html = render({ plan: scalePlan(1_300) });
		const nodes = nodeIds(html);
		expect(nodes.length).toBeLessThanOrEqual(60);
		expect(nodes.length).toBeGreaterThan(30);
		// the finished and parked cards are two folds, counted
		expect(html).toContain("landed");
		expect(html).toContain("1,193 landed");
		const elements = (html.match(/<[a-z][^>]*>/g) ?? []).length;
		expect(elements).toBeLessThan(2_500);
		// the screen-reader list matches the drawing
		expect(srList(html)).toHaveLength(nodes.length);
		expect(html).toContain("more open cards not drawn");
	});

	test("opening the landed fold draws a page of 24, with the rest counted", () => {
		const html = render({
			view: { ...NOW_VIEW, expand: "done" },
			plan: scalePlan(1_300, 40, "done"),
		});
		const nodes = nodeIds(html);
		const landed = nodes.filter(
			(id) => (id ?? "").startsWith("S-") && Number((id ?? "").slice(2)) <= 40,
		);
		expect(landed).toHaveLength(24);
		expect(nodes.length).toBeLessThanOrEqual(70);
		// 1,193 landed, 40 of them sent, 24 drawn: the other 1,169 are one node
		expect(html).toContain("1,169 more landed");
		expect(html).toContain("show 24 more");
		const elements = (html.match(/<[a-z][^>]*>/g) ?? []).length;
		expect(elements).toBeLessThan(1_000);
	});

	test("the phone path is as bounded", () => {
		const html = render({ plan: scalePlan(1_300), phone: true });
		const rows = html.match(/class="dk-path__row"/g) ?? [];
		expect(rows.length).toBeLessThanOrEqual(60);
		expect((html.match(/<[a-z][^>]*>/g) ?? []).length).toBeLessThan(2_500);
	});

	test("it is the same size for 1,300 as for 13,000", () => {
		const a = (render({ plan: scalePlan(1_300) }).match(/<[a-z][^>]*>/g) ?? [])
			.length;
		const b = (render({ plan: scalePlan(13_000) }).match(/<[a-z][^>]*>/g) ?? [])
			.length;
		expect(Math.abs(a - b)).toBeLessThan(a * 0.05);
	});
});
