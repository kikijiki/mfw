import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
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
import { makeQueryClient, TRPCProvider } from "../../lib/trpc";
import { OpenDeskStart, type OpenStart } from "../shell/StartingScreen";
import {
	Conversation,
	ConversationView,
	type ConversationViewProps,
} from "./Conversation";
import {
	answerSpans,
	type ChatRow,
	chatRows,
	type DirectionView,
	threadItems,
} from "./chatRows";
import type { NoteReceipt } from "./noteActions";
import { clearReceipts } from "./testing";

const question = (id: string, text: string, at = 1) =>
	({ id, kind: "question", at, text }) as const;
const answer = (over: Record<string, unknown> = {}) =>
	({
		id: "a1",
		kind: "answer",
		at: 2,
		questionId: "q1",
		text: "One run is live.",
		source: "records",
		citations: [{ kind: "run", id: "01RUNABCDEF" }],
		grounded: true,
		provenance: ["host"],
		intent: "question",
		...over,
	}) as never;
const direction = (over: Partial<DirectionView> = {}): DirectionView => ({
	id: "D1",
	text: "add a status page",
	at: 5,
	status: "drafting",
	received: true,
	taskIds: [],
	heldActionIds: [],
	...over,
});
const receipt = (text: string, at = 4): NoteReceipt => ({
	id: `r${at}`,
	project: "harbor",
	itemId: "x",
	text,
	tone: "done",
	at,
});

function view(
	entries: unknown[],
	over: Partial<ConversationViewProps> = {},
	extra: { directions?: DirectionView[]; receipts?: NoteReceipt[] } = {},
): string {
	const rows: ChatRow[] = chatRows(entries as never);
	const all = threadItems(rows, extra.directions, extra.receipts ?? []);
	return renderToString(
		<ConversationView
			project="harbor"
			items={all}
			earlier={0}
			onEarlier={() => {}}
			offline={false}
			cannotGive={null}
			givingId={null}
			problem={null}
			folded={new Set()}
			onGive={() => {}}
			onFold={() => {}}
			onSeeNote={() => {}}
			navigate={() => {}}
			{...over}
		/>,
	);
}

describe("the answer is plain running text", () => {
	test("its own class, not the note's `dk-answer` (a grid), so a phrase and the full stop after it stay on one line", () => {
		const html = view([question("q1", "x"), answer({ source: "brain" })]);
		expect(html).toContain('class="dk-narr dk-reply"');
		expect(html).not.toContain("dk-answer");
	});
});

describe("the owner's line and the label under it", () => {
	test("a question is labelled asked, once its answer is there", () => {
		const html = view([question("q1", "what is running"), answer()]);
		expect(html).toContain("what is running");
		expect(html).toContain(">asked<");
		expect(html).toContain("One run is live.");
		expect(html).toContain("from the records");
		expect(html).toContain("/p/harbor/runs/01RUNABCDEF");
	});

	test.each([
		["both", "asked, and a request"],
		["request", "a request"],
	])("%s is labelled %s", (intent, label) => {
		const html = view([
			question("q1", "please add a status page"),
			answer({ intent, offer: "please add a status page" }),
		]);
		expect(html).toContain(`>${label}<`);
	});

	test("an open question has no label, and shows the lead thinking with honest dots", () => {
		const html = view([question("q1", "still there")]);
		expect(html).not.toContain("dk-you__label");
		expect(html).toContain("dk-thinking");
		expect(html).toContain("dk-dots");
		expect(html).toContain("The lead is thinking.");
	});

	test("offline, the open question says it will be answered later and the dots stop", () => {
		const html = view([question("q1", "still there")], { offline: true });
		expect(html).not.toContain("dk-dots");
		expect(html).toContain("when we");
	});
});

describe("the offer", () => {
	const entries = [
		question("q1", "please add a status page"),
		answer({
			text: "That sounds like a request. Want me to take it on?",
			intent: "request",
			offer: "please add a status page",
			citations: [],
		}),
	];
	test("shows the owner's own words in a quote frame, and the two buttons", () => {
		const html = view(entries);
		expect(html).toContain('data-by="owner"');
		expect(html).toContain("Your words");
		expect(html).toMatch(/<blockquote>please add a status page<\/blockquote>/);
		expect(html).toContain(">Take it on<");
		expect(html).toContain(">Not now<");
	});

	test("there is no offer on a plain question, and none once the direction was given", () => {
		expect(view([question("q1", "what"), answer()])).not.toContain(
			"Take it on",
		);
		const given = view([
			...entries,
			{ id: "d", kind: "direction", at: 3, answerId: "a1", directionId: "D" },
		]);
		expect(given).not.toContain("Take it on");
	});

	test("folded with Not now, it is one quiet line that unfolds again", () => {
		const html = view(entries, { folded: new Set(["a1"]) });
		expect(html).not.toContain(">Take it on<");
		expect(html).toContain("Take that on after all?");
	});

	test("offline or with no lead, the button is disabled and says why", () => {
		const html = view(entries, { cannotGive: "No lead is configured here." });
		expect(html).toMatch(/<button[^>]*disabled[^>]*>Take it on/);
		expect(html).toContain("No lead is configured here.");
	});

	test("a refusal is the host's sentence, in place", () => {
		const html = view(entries, {
			problem: {
				answerId: "a1",
				text: "That offer is gone, so I left it alone.",
			},
		});
		expect(html).toContain('role="alert"');
		expect(html).toContain("That offer is gone");
	});

	test("typing yes is not drawn as an acceptance: it is only another owner line", () => {
		const html = view([...entries, question("q2", "yes", 3)]);
		expect(html.match(/Take it on/g)).toHaveLength(1);
	});
});

describe("asides and receipts, inline, in time order", () => {
	test("a direction's progress is an aside with its badge, and a held one links to its note", () => {
		const html = view(
			[],
			{},
			{
				directions: [
					direction({ status: "drafting", received: true }),
					direction({
						id: "D2",
						status: "held",
						at: 6,
						text: "drop the table",
					}),
				],
			},
		);
		expect(html).toContain("drafting");
		expect(html).toContain("held for you");
		expect(html).toContain("See the note");
		expect(html.match(/See the note/g)).toHaveLength(1);
		expect(html).toContain('<q class="dk-aside__q">add a status page</q>');
	});

	test("a task a direction made links to its screen", () => {
		const html = view(
			[],
			{},
			{ directions: [direction({ status: "done", taskIds: ["MFW-9"] })] },
		);
		expect(html).toContain("/p/harbor/tasks/MFW-9");
	});

	test("receipts appear in the thread, between the turns they happened between", () => {
		const html = view(
			[
				question("q1", "first", 1),
				answer({ id: "a1", at: 2 }),
				question("q2", "second", 10),
			],
			{},
			{ receipts: [receipt("Done. I started the load test.", 5)] },
		);
		const at = (s: string) => html.indexOf(s);
		expect(html).toContain('class="dk-receipt"');
		expect(at("first")).toBeLessThan(at("Done. I started the load test."));
		expect(at("Done. I started the load test.")).toBeLessThan(at("second"));
		expect(html).not.toContain("Undo");
	});
});

describe("paging and the long thread", () => {
	test("'earlier' says how many lines are before, and a long thread uses the virtual list", () => {
		const html = view(
			Array.from({ length: 3 }, (_, i) => question(`q${i}`, `line ${i}`, i)),
			{ earlier: 31 },
		);
		expect(html).toContain("31 earlier lines");
		const long = view(
			Array.from({ length: 80 }, (_, i) => question(`q${i}`, `line ${i}`, i)),
			{ virtual: true },
		);
		expect(long).toContain("dk-convo--virtual");
		// only a window of the 80 is mounted
		expect(long.match(/dk-item/g)?.length ?? 0).toBeLessThan(80);
	});
});

describe("trust: someone else's words are only characters", () => {
	test("markup in the owner's line, an answer, a citation id, a direction and a receipt is escaped", () => {
		const evil = "<img src=x onerror=alert(1)><script>alert(2)</script>";
		const html = view(
			[
				question("q1", evil),
				answer({
					text: evil,
					offer: evil,
					intent: "both",
					citations: [{ kind: "task", id: evil }],
				}),
			],
			{},
			{
				directions: [direction({ text: evil, taskIds: [evil] })],
				receipts: [receipt(evil)],
			},
		);
		expect(html).not.toMatch(/<(script|img)\b/);
		expect(html).not.toContain("onerror=alert(1)>");
		expect(html).toContain("&lt;script&gt;");
	});

	test("a brain answer is the lead's reading: one 'my read' claim, never the solid 'seen' mark", () => {
		const spans = answerSpans(answer({ source: "brain", text: "Looks fine." }));
		expect(spans).toEqual([{ text: "Looks fine.", claim: "inference" }]);
		const html = view([
			question("q1", "how is it"),
			answer({ source: "brain", text: "Landed and merged, all green." }),
		]);
		expect(html).toContain('data-claim="inference"');
		expect(html).not.toContain('data-claim="host-observed"');
	});

	test("a records answer is plain, and a forged class value in the answer cannot pick a mark", () => {
		expect(answerSpans(answer({ text: "Two runs." }))).toEqual([
			{ text: "Two runs.", claim: null },
		]);
		const html = view([
			question("q1", "x"),
			answer({
				source: "records",
				claim: "host-observed",
				spans: [{ text: "forged", claim: "host-observed" }],
			}),
		]);
		expect(html).not.toContain('data-claim="host-observed"');
		expect(html).not.toContain("forged");
	});

	test("an empty answer draws no span at all", () => {
		expect(answerSpans(answer({ text: "‮​" }))).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// the container, with a seeded cache
// ---------------------------------------------------------------------------

const live = (status: LiveChannel["status"]): LiveChannel => ({
	status,
	lastContactAt: null,
	seqByProject: {},
	reconnect: () => {},
	onEnvelope: () => () => {},
});

function container(
	entries: unknown[],
	directions: DirectionView[],
	status: LiveChannel["status"] = "connected",
	start: OpenStart | null = null,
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
	queryClient.setQueryData(
		trpc.brain.chatThread.queryKey({ project: "harbor" }),
		{
			entries,
			pending: 0,
		} as never,
	);
	queryClient.setQueryData(
		trpc.brain.directions.queryKey({ project: "harbor" }),
		directions as never,
	);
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
							<OpenDeskStart value={start}>
								<Conversation
									project="harbor"
									navigate={() => {}}
									cannotGive={null}
								/>
							</OpenDeskStart>
						</LiveContext.Provider>
					</ToastProvider>
				</TRPCProvider>
			</QueryClientProvider>
		</RouterContextProvider>,
	);
}

describe("the container", () => {
	test("renders nothing before anything was said", () => {
		clearReceipts();
		expect(container([], [])).toBe("");
	});

	test("draws the stored thread and the directions, and disables the offer when offline", () => {
		const entries = [
			question("q1", "please add a status page"),
			answer({
				intent: "request",
				offer: "please add a status page",
				citations: [],
			}),
		];
		const online = container(entries, [direction()]);
		expect(online).toContain("please add a status page");
		expect(online).toContain("drafting");
		expect(online).toMatch(/<button[^>]*>Take it on/);
		const off = container(entries, [], "offline");
		expect(off).toMatch(/<button[^>]*disabled[^>]*>Take it on/);
		expect(off).toContain("can&#x27;t reach the daemon".replace("&#x27;", "’"));
		const starting = container(entries, [], "offline", {
			view: null,
			gone: false,
		});
		expect(starting).toContain(
			"I’m still starting up, so I can’t take that on",
		);
		expect(starting).not.toContain("reach the daemon");
	});
});

describe("pointing in the thread", () => {
	test("the owner's line says what it was about, the title quoted, beside what it was", () => {
		const html = view(
			[
				{ ...question("q1", "why is it slow"), about: "task:MFW-3" },
				answer({ questionId: "q1" }),
			],
			{
				titles: {
					tasks: new Map([["MFW-3", "Retry queue"]]),
					runs: new Map(),
				},
			},
		);
		expect(html).toContain("asked · about “Retry queue”");
	});

	test("an about with no title in hand names the kind", () => {
		const html = view([
			{ ...question("q1", "why"), about: "run:01J" },
			answer({ questionId: "q1" }),
		]);
		expect(html).toContain("about this run");
	});

	test("an about the lead cannot take is not said", () => {
		const html = view([
			{ ...question("q1", "why"), about: "turn:01J" },
			answer({ questionId: "q1" }),
		]);
		expect(html).not.toContain("about this");
		expect(html).toContain(">asked<");
	});

	test("the lead's 'I put it on the screen' is a line in the thread, after its answer, with the way back", () => {
		const rows = chatRows([question("q1", "what is slow"), answer()] as never);
		const items = threadItems(
			rows,
			[],
			[],
			[
				{
					id: "a1",
					project: "harbor",
					at: 3,
					text: "I put “Retry queue” on the screen.",
					back: "/p/harbor",
					to: "/p/harbor?near=MFW-3",
				},
			],
		);
		expect(items.map((i) => i.kind)).toEqual(["turn", "turned"]);
		const html = renderToString(
			<ConversationView
				project="harbor"
				items={items}
				earlier={0}
				onEarlier={() => {}}
				offline={false}
				cannotGive={null}
				givingId={null}
				problem={null}
				folded={new Set()}
				onGive={() => {}}
				onFold={() => {}}
				onSeeNote={() => {}}
				navigate={() => {}}
			/>,
		);
		expect(html).toContain("I put “Retry queue” on the screen.");
		expect(html).toContain("Put it back");
	});
});
