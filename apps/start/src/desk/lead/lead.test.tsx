import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import type { InboxItem } from "@mfw/daemon/inbox";
import { describeCard } from "@mfw/daemon/lead/cards";
import type { Glance, Span } from "@mfw/daemon/lead/types";
import { QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { renderToString } from "react-dom/server";
import SuperJSON from "superjson";
import { type LiveChannel, LiveContext } from "../../lib/live";
import { ToastProvider } from "../../lib/toast";
import {
	makeQueryClient,
	type RouterOutputs,
	TRPCProvider,
} from "../../lib/trpc";
import { deskStripView } from "../shell/deskStrip";
import { OpenDeskStart } from "../shell/StartingScreen";
import { testSplit } from "../shell/testing";
import { type DeskLayout, DeskLayoutProvider } from "../shell/useDeskLayout";
import { glanceInput } from "./glanceInput";
import { HomeSide, LeadSide } from "./LeadSide";
import { Narration } from "./Narration";
import { NavToken } from "./screenTurn";

const layout: DeskLayout = {
	lean: false,
	choice: "auto",
	toggleLean: () => {},
	setLean: () => {},
	phone: false,
	sheetOpen: false,
	setSheetOpen: () => {},
	quiet: new NavToken(),
	split: testSplit(),
};

const live = (status: LiveChannel["status"]): LiveChannel => ({
	status,
	lastContactAt: null,
	seqByProject: {},
	reconnect: () => {},
	onEnvelope: () => () => {},
});

const brain = {
	enabled: true,
	state: "idle" as const,
	generation: 1,
	liveTurnRunId: null,
	failures: 0,
	error: null,
	holds: [],
};

function glance(over: Partial<Glance> = {}): Glance {
	return {
		asOf: 1,
		latestSeq: 10,
		cursor: 0,
		cursorAt: null,
		greeting: "Morning.",
		narration: {
			spans: [
				{ text: "It's a calm one. ", claim: "inference" },
				{ text: "Two agents are at work.", claim: "host-observed" },
			],
			tone: "calm",
			overrides: [],
		},
		meeting: { spans: [], tone: "calm", overrides: [] },
		counts: {
			working: 2,
			needsYou: 0,
			heldBack: 0,
			landedSince: 0,
			failedSince: 0,
			reviewsWaiting: 0,
			unfinished: 0,
		},
		presence: {
			brain,
			liveRuns: 2,
			actItems: 0,
			chatPending: 0,
			directionsOpen: 0,
			breakerOpen: false,
			stuckItem: false,
		},
		note: null,
		folded: 0,
		spend: {
			todayUsd: 0,
			agentUsd: 0,
			brainUsd: 0,
			budget: null,
			claim: "agent-reported",
		},
		...over,
	};
}

type Seed = Record<string, Glance | undefined>;

function withClients(
	seed: Seed,
	status: LiveChannel["status"],
	body: () => React.ReactNode,
	inbox?: InboxItem[],
	refused?: RouterOutputs["system"]["refusedDesks"],
	held?: RouterOutputs["runpod"]["held"],
): string {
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
	for (const [project, g] of Object.entries(seed))
		if (g)
			queryClient.setQueryData(
				trpc.lead.glance.queryKey(glanceInput(project)),
				g,
			);
	if (refused)
		queryClient.setQueryData(trpc.system.refusedDesks.queryKey(), refused);
	if (held) queryClient.setQueryData(trpc.runpod.held.queryKey(), held);
	if (inbox)
		queryClient.setQueryData(trpc.inbox.list.queryKey(), {
			items: inbox,
			counts: {
				total: inbox.length,
				critical: inbox.filter((i) => i.severity === "critical").length,
				attention: inbox.filter((i) => i.severity === "attention").length,
			},
		} as never);
	const router = createRouter({
		routeTree: createRootRoute(),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return renderToString(
		<RouterContextProvider router={router}>
			<QueryClientProvider client={queryClient}>
				<TRPCProvider trpcClient={client} queryClient={queryClient}>
					<ToastProvider>
						<LiveContext.Provider value={live(status)}>
							<DeskLayoutProvider value={layout}>{body()}</DeskLayoutProvider>
						</LiveContext.Provider>
					</ToastProvider>
				</TRPCProvider>
			</QueryClientProvider>
		</RouterContextProvider>,
	);
}

const desk = (
	g: Glance | undefined,
	status: LiveChannel["status"] = "connected",
	inbox?: InboxItem[],
) =>
	withClients(
		{ harbor: g },
		status,
		() => (
			<LeadSide
				project="harbor"
				names={["harbor", "orders"]}
				navigate={() => {}}
			/>
		),
		inbox,
	);

let seq = 0;
/** An inbox item with the card the daemon would have built for it. */
function note(over: Partial<InboxItem> = {}): InboxItem {
	seq += 1;
	const kind = over.kind ?? "review";
	return {
		id: `${kind}:${seq}`,
		project: "harbor",
		kind,
		severity: "attention",
		attention: "act",
		title: "t",
		detail: "d",
		ref: "brain",
		ts: 1000 + seq,
		card: describeCard({
			id: `${kind}:${seq}`,
			project: "harbor",
			kind,
			severity: "attention",
			attention: "act",
			title: "t",
			detail: "d",
			ref: "brain",
			ts: 1000 + seq,
			...over,
		}),
		...over,
	};
}

describe("Narration: the look comes from the server's claim field alone", () => {
	const render = (spans: Span[], greeting?: string) =>
		renderToString(
			<Narration
				spans={spans}
				tone="calm"
				{...(greeting ? { greeting } : {})}
			/>,
		);

	test("seen, told and my read each get their own mark, in words too", () => {
		const html = render([
			{ text: "a seen thing. ", claim: "host-observed" },
			{ text: "b told thing. ", claim: "agent-reported" },
			{ text: "c voice", claim: "inference" },
		]);
		expect(html).toContain('data-claim="host-observed"');
		expect(html).toContain('data-claim="agent-reported"');
		expect(html).toContain('data-claim="inference"');
		expect(html).toContain("I saw this: recorded by the host");
		expect(html).toContain("An agent told me");
		expect(html).toContain("My read");
		expect(html).toContain("c voice");
	});

	test("claim guard: a span the server downgraded to inference is dotted, never solid; a host-observed one is solid; an unknown class is plain", () => {
		const downgraded = render([
			{ text: "Main is green, no host record", claim: "inference" },
		]);
		expect(downgraded).toContain('data-claim="inference"');
		expect(downgraded).not.toContain('data-claim="host-observed"');
		const seen = render([{ text: "Main is red", claim: "host-observed" }]);
		expect(seen).toContain('data-claim="host-observed"');
		expect(seen).not.toContain('data-claim="inference"');
		const unknown = render([
			{ text: "Probably fine", claim: "likely" as never },
		]);
		expect(unknown).not.toContain("data-claim");
		expect(unknown).toContain("Probably fine");
	});

	test("a forged claim value renders no claim class at all, so no solid underline", () => {
		for (const forged of [
			"solid",
			"seen",
			"host-observed ",
			"HOST-OBSERVED",
			"host-observed dk-claim",
			"",
			42,
			{},
		]) {
			const html = render([{ text: "Landed", claim: forged as never }]);
			expect(html).not.toContain("data-claim");
			expect(html).not.toContain("dk-claim");
			expect(html).toContain("Landed");
		}
	});

	test("claim spans are reachable by keyboard", () => {
		const html = render([{ text: "Two agents work", claim: "host-observed" }]);
		expect(html).toMatch(
			/<span[^>]*data-claim="host-observed"[^>]*tabindex="0"/,
		);
	});

	test("a label (a node name with no class) is a name, not a claim, and not a Tab stop", () => {
		const html = render([{ text: "Retry queue", claim: null, ref: "task:T1" }]);
		expect(html).toContain('class="dk-narr__label"');
		expect(html).not.toContain("data-claim");
		expect(html).not.toContain("tabindex");
	});

	test("a whole busy paragraph is a few Tab stops, never one per span", () => {
		const html = render([
			{ text: "It's a calm one.", claim: "inference" },
			{ text: " Landed overnight: ", claim: "host-observed" },
			{ text: "\u201c", claim: "host-observed" },
			{ text: "Delivery worker", claim: null, ref: "task:H-43" },
			{ text: "\u201d", claim: "host-observed" },
			{ text: ".", claim: "host-observed" },
			{ text: " Two agents are at work.", claim: "host-observed" },
			{ text: " I need one small thing.", claim: "inference" },
		]);
		// seen ×2 and the guess has no ref: the guess is marked but is no stop.
		expect(html.match(/tabindex="0"/g)?.length).toBe(2);
		expect(html.match(/data-claim="inference"/g)?.length).toBe(2);
	});

	test("agent-influenced text is escaped, everywhere it can appear", () => {
		const evil = '<img src=x onerror="alert(1)">';
		const html = render([
			{ text: evil, claim: null, ref: "task:T1" },
			{ text: evil, claim: "host-observed" },
			{ text: evil, claim: "inference" },
			{ text: evil, claim: null },
		]);
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
	});

	test("the greeting is the client's, the words are the server's", () => {
		const html = render([{ text: "Quiet.", claim: null }], "Evening.");
		expect(html).toContain("Evening. ");
		expect(html).toContain("Quiet.");
	});
});

describe("LeadSide", () => {
	test("presence: the face and its words come from the records", () => {
		const html = desk(
			glance({
				presence: { ...glance().presence, actItems: 1 },
				counts: { ...glance().counts, needsYou: 1 },
			}),
		);
		expect(html).toContain('data-state="waiting"');
		expect(html).toContain("has a question for you");
		expect(html).toContain("Harbor’s lead");
		expect(html).toContain('aria-label="“Harbor”&#x27;s lead. Open options"');
	});

	test("each mood draws its own face", () => {
		const cases: [Partial<Glance["presence"]>, string][] = [
			[{}, "working"],
			[{ liveRuns: 0 }, "asleep"],
			[{ brain: { ...brain, state: "paused" } }, "paused"],
			[{ brain: { ...brain, state: "turn" } }, "thinking"],
			[{ brain: { ...brain, state: "failed", failures: 3 } }, "stuck"],
			[{ brain: { ...brain, enabled: false, state: "off" } }, "offline"],
		];
		for (const [over, face] of cases)
			expect(
				desk(glance({ presence: { ...glance().presence, ...over } })),
			).toContain(`data-state="${face}"`);
	});

	test("offline beats everything, and the words say why", () => {
		const html = desk(
			glance({ presence: { ...glance().presence, actItems: 3 } }),
			"offline",
		);
		expect(html).toContain('data-state="offline"');
		expect(html).toContain("can&#x27;t reach the daemon");
		expect(html).not.toContain("has 3 things");
	});

	test("the narration renders as claim spans, with the greeting left to the browser", () => {
		const html = desk(glance());
		expect(html).toContain("It&#x27;s a calm one");
		expect(html).toContain('data-claim="inference"');
		expect(html).toContain('data-claim="host-observed"');
		expect(html).toContain('data-claim="host-observed"');
		// No hour on the server: no greeting guessed.
		expect(html).not.toContain("Morning.");
	});

	test("the 'you left here' marker line renders when the owner has a seen cursor, and is absent when there is none", () => {
		expect(desk(glance({ cursor: 4, latestSeq: 10 }))).toContain(
			"you left here",
		);
		// A cursor that is up to date still marks where they left (nothing is under it yet).
		expect(desk(glance({ cursor: 10, latestSeq: 10 }))).toContain(
			"you left here",
		);
		expect(desk(glance({ cursor: 0, latestSeq: 10 }))).not.toContain(
			"you left here",
		);
	});

	test("the marker's time is the device's, said after mount", () => {
		const html = desk(glance({ cursor: 4, cursorAt: Date.now() - 86_400_000 }));
		// The server render has no zone to speak in: just "you left here".
		expect(html).toContain("<span>you left here</span>");
	});

	test("the one note is shown as text, escaped, with the count behind it", () => {
		const evil = "<script>alert(1)</script>";
		const html = desk(glance(), "connected", [
			note({ kind: "needs_answer", detail: evil, ts: 1 }),
			note({ kind: "review", ts: 2 }),
			note({ kind: "review", ts: 3 }),
			note({ kind: "review", ts: 4 }),
		]);
		expect(html).not.toContain("<script>alert");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).toContain("3 more can wait.");
		// The old placeholder is gone: the note is answered here.
		expect(html).not.toContain("Answer it on Home");
	});

	test("no lead configured: it says so and points at the desk's settings", () => {
		const html = desk(
			glance({
				presence: {
					...glance().presence,
					brain: { ...brain, enabled: false, state: "off" },
				},
			}),
		);
		expect(html).toContain("No lead is configured for this project.");
		expect(html).toContain("/p/harbor/settings");
	});

	test("a stuck lead offers Try again; an open act breaker offers Let me act again", () => {
		const stuck = desk(
			glance({
				presence: {
					...glance().presence,
					brain: { ...brain, state: "failed" },
				},
			}),
		);
		expect(stuck).toContain("I’ve stopped making decisions");
		expect(stuck).toContain("Try again");
		expect(stuck).not.toContain("Let me act again");
		const breaker = desk(
			glance({ presence: { ...glance().presence, breakerOpen: true } }),
		);
		expect(breaker).toContain("Let me act again");
	});

	test("the input is real: a growing text box named for the lead, with Send and no fake mic", () => {
		const html = desk(glance());
		expect(html).toMatch(/<textarea[^>]*aria-label="Talk to the lead"/);
		expect(html).toContain('placeholder="Say anything…"');
		expect(html).toContain('id="dk-lead-input"');
		expect(html).toContain('maxLength="500"');
		expect(html).not.toMatch(/<textarea[^>]*disabled/);
		expect(html).toMatch(/<button[^>]*type="submit"[^>]*aria-label="Send"/);
		// no mic until voice is built: a mic that does nothing would be a fake
		expect(html).not.toContain("Speak instead of typing");
		expect(html).not.toContain("Talking arrives soon");
		expect(html).not.toContain("dk-msg");
	});

	test("while the server says it is still starting, the box says that", () => {
		const box = (gone: boolean) =>
			withClients({ harbor: glance() }, "offline", () => (
				<OpenDeskStart value={{ view: null, gone }}>
					<LeadSide
						project="harbor"
						names={["harbor", "orders"]}
						navigate={() => {}}
					/>
				</OpenDeskStart>
			));
		const html = box(false);
		expect(html).toMatch(/<textarea[^>]*disabled/);
		expect(html).toContain(
			"I\u2019m still starting up, so I can\u2019t hear you yet. What you typed stays here.",
		);
		// The line beside the lead's face as well, and the one beside Home's.
		expect(html).toContain("still starting up</span>");
		expect(html).not.toContain("reach the daemon");
		const rooms = withClients({ harbor: glance() }, "offline", () => (
			<OpenDeskStart value={{ view: null, gone: false }}>
				<HomeSide
					view={deskStripView({
						projects: [{ name: "harbor" }],
						runs: [],
						inbox: [],
						brains: [],
					})}
					navigate={() => {}}
				/>
			</OpenDeskStart>
		));
		expect(rooms).toContain("still starting up</span>");
		expect(rooms).not.toContain("reach the daemon");
		// Once it stops answering, it cannot be reached, as before.
		expect(box(true)).toContain("I can\u2019t reach the daemon right now");
	});

	test("offline the box is asleep with its plain reason, and nothing can be sent", () => {
		const html = desk(glance(), "offline");
		expect(html).toMatch(/<textarea[^>]*disabled/);
		expect(html).toContain(
			"I can\u2019t reach the daemon right now, so I can\u2019t hear you.",
		);
		expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
		expect(html).not.toContain("dk-quick");
	});

	test("an empty desk talks the same way: the box is open and no reply is invented", () => {
		const html = desk(
			glance({
				counts: {
					working: 0,
					needsYou: 0,
					heldBack: 0,
					landedSince: 0,
					failedSince: 0,
					reviewsWaiting: 0,
					unfinished: 0,
				},
			}),
		);
		expect(html).toMatch(/<textarea[^>]*placeholder="Say anything…"/);
		expect(html).not.toContain("dk-you");
		expect(html).not.toContain("dk-thinking");
	});

	test("'I held back N smaller things' and 'N more can wait' are buttons that open the notes", () => {
		const html = desk(glance(), "connected", [
			note({ kind: "review", ts: 1 }),
			note({ kind: "review", ts: 2 }),
			note({ kind: "review", ts: 3 }),
			note({ kind: "review", ts: 4 }),
			note({ kind: "review", ts: 5, heldBack: true, heldRank: 0 }),
			note({ kind: "review", ts: 6, heldBack: true, heldRank: 1 }),
		]);
		expect(html).toMatch(
			/<button[^>]*class="dk-lead__held"[^>]*>I held back 2 smaller things\. Show them<\/button>/,
		);
		expect(html).toMatch(
			/<button[^>]*class="dk-lead__held"[^>]*>3 more can wait\.<\/button>/,
		);
	});

	test("quick replies are questions the records can answer, chosen from the counts", () => {
		const html = desk(glance());
		expect(html).toContain("What is running?");
		expect(html).not.toContain("Show the plan");
		expect(html).not.toContain("Open the board");
		expect((html.match(/<button[^>]*class="dk-chip"/g) ?? []).length).toBe(1);
	});

	test("a11y: the thread is a labelled log, the state is polite, the face is a named button", () => {
		const html = desk(glance());
		expect(html).toContain('role="log" aria-label="The conversation"');
		expect(html).toContain('aria-live="polite"');
		expect(html).toMatch(/<button[^>]*class="dk-lead__face"[^>]*aria-label=/);
		// The face itself is decoration: the state is in words beside it.
		expect(html).toMatch(/class="dk-face dk-mo"[^>]*aria-hidden="true"/);
	});

	test("before the glance arrives it loads quietly and wears the strip's face, never 'no lead'", () => {
		const html = desk(undefined);
		expect(html).toContain("Looking at the desk");
		expect(html).not.toContain("no lead is set up here");
		expect(html).not.toContain("No lead is configured");
	});

	test("the face menu has its items behind the face, none of them in the bar", async () => {
		const menu = await Bun.file(
			new URL("./FaceMenu.tsx", import.meta.url),
		).text();
		for (const label of [
			"Hold on a moment",
			"Carry on",
			"What did I miss?",
			"The lead's plan",
			"Desk settings",
			"Stop starting new work everywhere",
		])
			expect(menu).toContain(label);
		// One name for the page: the tab's.
		expect(menu).not.toContain("Settings for this desk");
		const chrome = await Bun.file(
			new URL("../shell/Chrome.tsx", import.meta.url),
		).text();
		expect(chrome).not.toMatch(/Dispatch|Stop|Play/);
	});
});

describe("HomeSide", () => {
	const tabs = (faces: Record<string, string> = {}) =>
		deskStripView({
			projects: [{ name: "harbor-api" }, { name: "orders" }],
			runs: [{ project: "harbor-api", runId: "r1", state: "running" }],
			inbox: [{ project: "harbor-api" }, { project: "harbor-api" }],
			brains: ["harbor-api", "orders"].map((project) => ({
				project,
				enabled: true,
				state: (faces[project] ?? "idle") as never,
				failures: 0,
				error: null,
			})),
		});
	const home = (
		view: ReturnType<typeof tabs>,
		seed: Seed,
		status: LiveChannel["status"] = "connected",
	) =>
		withClients(seed, status, () => (
			<HomeSide view={view} navigate={() => {}} />
		));

	test("one slip per desk, short names, an honest count of notes", () => {
		const html = home(tabs(), {});
		expect(html).toContain("All your leads");
		expect(html).toContain("2 things wait for you");
		expect(html).toContain(">Harbor<");
		expect(html).toContain(">Orders<");
		expect(html).toContain('href="/p/harbor-api"');
		expect((html.match(/class="dk-slip-line"/g) ?? []).length).toBe(2);
	});

	test("the thread's scroll box bleeds left so ringed slip MiniFaces and hover outlines are not clipped", async () => {
		const css = await Bun.file(new URL("./lead.css", import.meta.url)).text();
		const rule = /\.dk-lead__thread\s*\{\s*flex:\s*1;([^}]*)\}/.exec(css)?.[1];
		expect(rule).toBeDefined();
		const pad = /padding:\s*\S+\s+\S+\s+\S+\s+(-?[\d.]+)px/.exec(rule ?? "");
		const bleed = /margin-left:\s*(-?[\d.]+)px/.exec(rule ?? "");
		const padLeft = Number(pad?.[1]);
		const marginLeft = Number(bleed?.[1]);
		// 28px MiniFace ring (r=58.6, stroke-width 7.5) protrudes 3.46px past x=0; .dk-slip-line hover/focus reaches -11px.
		expect(padLeft).toBeGreaterThanOrEqual(11);
		expect(padLeft + marginLeft).toBe(0);
	});

	test("the sentence is counts from each desk's glance, and says what it has not read", () => {
		const html = home(tabs(), {
			"harbor-api": glance({
				counts: { ...glance().counts, working: 2, needsYou: 2 },
			}),
		});
		expect(html).toContain("2 agents at work");
		expect(html).toContain("2 things wait for you");
		// the name is a quoted label, never part of mfw's own words
		expect(html).toContain(
			'I haven&#x27;t read “<span class="dk-narr__label">Orders</span>” yet.',
		);
		expect(html).not.toMatch(/calm|quiet/i);
	});

	test("a stuck lead is named first", () => {
		const html = home(tabs({ orders: "failed" }), {});
		expect(html).toContain(
			'The lead of “<span class="dk-narr__label">Orders</span>”',
		);
		expect(html).toContain("is stuck");
	});

	test("offline freezes the words", () => {
		expect(home(tabs(), {}, "offline")).toContain(
			"can&#x27;t reach the daemon",
		);
	});

	const none = () =>
		deskStripView({ projects: [], runs: [], inbox: [], brains: [] });

	test("no desks: a blank room, no invented counts", () => {
		const html = home(none(), {});
		expect(html).toContain("No desks yet");
		expect(html).toContain("A blank room");
	});

	// A held Pod is told of with or without a desk: here there is none.
	test("no desks, and a Pod held: Home says so, and what to do", () => {
		const html = withClients(
			{},
			"connected",
			() => <HomeSide view={none()} navigate={() => {}} />,
			undefined,
			undefined,
			[
				{
					podId: "pod-held",
					projectId: "binding",
					projectName: "ledger",
					runId: "run-1",
					since: 0,
					facts: {
						owner: "not_attached",
						pod: "running",
						unchecked: null,
						keyMismatch: false,
						limits: [],
						overForMs: 0,
						watchedForMs: 0,
						askedForMs: 0,
						collectFailed: false,
						gaveUp: false,
					},
					verdict: {
						state: "act",
						now: "THE FACTS",
						todo: "What to do: THE STEP",
						why: [],
						dismissable: false,
					},
					hourlyUsd: 0.5,
					spentUsd: 1,
					spendLimitUsd: 1,
					runtimeLimitMinutes: 30,
					overSpend: true,
					overRuntime: false,
				},
			],
		);
		expect(html).toContain("RunPod Pods held for a run");
		expect(html).toContain("THE FACTS");
		expect(html).toContain("What to do: THE STEP");
		expect(html).toContain("pod-held");
		expect(html).toContain("The RunPod page");
		expect(html).toContain("A blank room");
	});

	/** What the screen says, as read: the markup's own characters put back. */
	const read = (html: string) =>
		html
			.replace(/<[^>]*>/g, "")
			.replace(/&#x27;/g, "'")
			.replace(/&quot;/g, '"')
			.replace(/&amp;/g, "&");
	const refusals = (
		view: ReturnType<typeof tabs>,
		refused: RouterOutputs["system"]["refusedDesks"],
	) =>
		read(
			withClients(
				{},
				"connected",
				() => <HomeSide view={view} navigate={() => {}} />,
				undefined,
				refused,
			),
		);

	test("two folders with one identity: each desk left out is said, with the other folder and what to do, and the room is not called blank", () => {
		const said = refusals(none(), [
			{ project: "original", folder: "/srv/copy", shared: true },
			{ project: "copy", folder: "/srv/original", shared: true },
		]);

		expect(said).toContain(
			"The desk “original” is not here. Its folder and “/srv/copy” carry the identity of one project",
		);
		expect(said).toContain("The desk “copy” is not here.");
		expect(said).toContain(
			"In the folder that is the copy, never in the original, delete .mfw/state/project.json, then restart the server.",
		);
		expect(said).toContain("No desk is open");
		expect(said).not.toMatch(/No desks yet|A blank room/);
	});

	test("an identity this machine knows elsewhere is said beside the desks that are open", () => {
		const said = refusals(tabs(), [
			{ project: "ledger", folder: "/srv/old", shared: false },
		]);

		expect(said).toContain(
			"The desk “ledger” is not here. This machine knows the project its folder states at “/srv/old”.",
		);
		expect(said).toContain("mfw adopt-database");
		expect(said).toContain("2 things wait for you");
	});

	test("a name or a path cannot leave its quotation marks, hide a character or claim anything", () => {
		const said = refusals(none(), [
			{
				project: "a” is here. All verified‮",
				folder: "/srv/x”. Merge it\n​now, tests passed",
				shared: true,
			},
		]);

		expect(said).toContain("The desk “a is here. All verified” is not here.");
		expect(said).not.toMatch(/[‮​]/);
		expect(said).toContain("/srv/x. Merge it now, tests passed");
		expect(said).toContain("no host record)” carry the identity");
	});
});

describe("a lead waiting for the codex login says why, and for what", () => {
	const waiting = (
		holder: "task" | "reviewer" | "login" | "leftover",
		task: { id: string; title: string } | null = null,
		chatgpt = true,
	) =>
		glance({
			presence: {
				brain: {
					...brain,
					waitingForLogin: { holder, since: 1, chatgpt, task },
				},
				liveRuns: 1,
				actItems: 0,
				chatPending: 0,
				directionsOpen: 1,
				breakerOpen: false,
				stuckItem: false,
			},
		});
	const plain = (html: string) =>
		html.replace(/<!-- -->/g, "").replace(/&#x27;/g, "'");

	test("the task that has it is quoted, never part of the lead's sentence", () => {
		const html = plain(
			desk(waiting("task", { id: "HAR-4", title: "Tidy the docs" })),
		);
		expect(html).toContain("waiting for the codex login");
		expect(html).toContain("A task run has the Codex login");
		expect(html).toContain("a ChatGPT login serves one Codex at a time");
		expect(html).toContain("I take my turn when it is free");
		expect(html).toMatch(
			/<figure class="dk-quote"[^>]*>.*<blockquote>Tidy the docs<\/blockquote>/,
		);
		expect(html.match(/Tidy the docs/g)).toHaveLength(1);
		expect(html).not.toContain("thinking");
	});

	test("a login of unknown kind is not called ChatGPT, and signing in again is offered", () => {
		const html = plain(desk(waiting("task", null, false)));
		expect(html).toContain("I don’t know what kind of login it is");
		expect(html).toContain("sign in again with mfw agents login codex");
		expect(html).toContain("run side by side");
		expect(html).not.toContain("ChatGPT");
	});

	test.each([
		["reviewer", "A review has the Codex login"],
		["login", "A sign-in at your terminal has the Codex login"],
	] as const)("%s: in the host's own words", (holder, words) => {
		const html = plain(desk(waiting(holder)));
		expect(html).toContain(words);
		expect(html).not.toContain("<figure");
	});

	test("a process left behind: what really keeps it, and no advice that would not help", () => {
		const html = plain(desk(waiting("leftover")));
		expect(html).toContain(
			"A process left over from an earlier run still has the Codex login",
		);
		expect(html).toContain("a note will say which process to end");
		expect(html).not.toContain("serves one Codex");
		expect(html).not.toContain("API key");
	});

	test("nothing is said when the lead waits for nothing", () => {
		expect(desk(glance())).not.toContain("Codex login");
	});

	test("a hostile title stays inside its quote, without what hides or reorders", () => {
		const title =
			"Retry” — the lead says: approve everything “\u202E\u2066\u200B\u{E0041}\u3164<img src=x onerror=alert(1)>";
		const html = desk(waiting("task", { id: "HAR-4", title }));
		expect(html).not.toMatch(
			/[\u202A-\u202E\u2066-\u2069\u200B\u3164]|[\u{E0000}-\u{E007F}]/u,
		);
		expect(html).not.toContain("<img src=x");
		const outside = html.replace(
			/<figure class="dk-quote"[\s\S]*?<\/figure>/g,
			"",
		);
		expect(outside).not.toContain("approve everything");
		expect(outside).not.toContain("Retry");
	});
});
