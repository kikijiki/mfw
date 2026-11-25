import { describe, expect, test } from "bun:test";
import { STRONG_WORDS } from "@mfw/daemon/claims";
import { layoutRoute } from "./layoutRoute";
import {
	ActivityLedger,
	agentActivityWord,
	agentStateOf,
	BUCKET_MS,
	BUCKETS,
	countNodes,
	countsLine,
	FOLD_PAGE,
	groupAgents,
	groupSummary,
	layoutRank,
	neighbour,
	nodeName,
	nodeSentence,
	nodeSub,
	pageFolds,
	planFoot,
	type RunLite,
	routeKey,
	routeOrder,
	STATE_LOOK,
	splitLoose,
	waitingOn,
	wrapTitle,
} from "./planView";
import { epic, foldOf, NOW, nineCards, plan, pnode } from "./testing";

const layoutOf = (p: ReturnType<typeof plan>) =>
	layoutRoute(
		p.nodes.map((n) => ({ id: n.id, rank: layoutRank(n) })),
		p.edges,
	);

describe("state looks", () => {
	test("every state has its own shape or cue, never colour alone", () => {
		for (const [state, look] of Object.entries(STATE_LOOK)) {
			expect(look.word.length).toBeGreaterThan(2);
			expect(look.cue.length).toBeGreaterThan(2);
			expect(state).toBeTruthy();
		}
		const live = STATE_LOOK.live.shape;
		const idle = STATE_LOOK.idle.shape;
		expect(live).not.toBe(idle);
	});

	test("idle reads as 'marked in progress, nothing running', never as working", () => {
		const n = pnode("H-9", "idle", { note: { kind: "no_run", at: 1 } });
		expect(STATE_LOOK.idle.word).toBe("marked in progress, nothing running");
		expect(nodeSub(n, NOW)).toBe("marked in progress, nothing running");
		expect(nodeSub(n, NOW)).not.toContain("working");
		expect(STATE_LOOK.idle.shape).not.toBe("face");
	});

	test("no label uses a strong word the client may not say", () => {
		const words = [
			...Object.values(STATE_LOOK).flatMap((l) => [l.word, l.cue]),
			agentActivityWord("working"),
			agentActivityWord("stalled"),
		].join(" ");
		for (const w of STRONG_WORDS) expect(words.toLowerCase()).not.toContain(w);
	});
});

describe("node words", () => {
	test("a working card says how long, from the host's start", () => {
		expect(nodeSub(pnode("a", "live"), NOW)).toBe("working, 38m");
	});

	test("a group says how much has landed, a fold says how many", () => {
		expect(nodeSub(epic("E-1", "Webhooks", 12, 40), NOW)).toBe(
			"12 of 40 landed",
		);
		const fold = foldOf("done", null, 1169);
		expect(nodeName(fold)).toBe("1,169 landed");
		expect(nodeSub(fold, NOW)).toBe("open the landed cards");
		expect(nodeName(foldOf("parked", null, 36))).toBe("36 parked");
		expect(nodeName(fold, true)).toBe("1,169 more landed");
	});

	test("a title is wrapped to two short lines with an ellipsis", () => {
		expect(wrapTitle("Retry queue")).toEqual(["Retry queue"]);
		const w = wrapTitle(
			"Compile is the only admission point: every unallocatable value",
		);
		expect(w).toHaveLength(2);
		expect(w[1]?.endsWith("…")).toBe(true);
		expect(w.every((l) => l.length <= 20)).toBe(true);
		expect(wrapTitle("")).toEqual([""]);
		// one very long word does not overflow
		expect(wrapTitle("x".repeat(60))[0]?.length).toBeLessThanOrEqual(20);
	});

	test("a 600-character title and a 40-character single word stay inside their column", () => {
		const long = wrapTitle("lorem ipsum dolor ".repeat(40));
		expect(long).toHaveLength(2);
		expect(long.every((l) => l.length <= 20)).toBe(true);
		expect(long[1]?.endsWith("…")).toBe(true);
		const word = wrapTitle("Supercalifragilisticexpialidocious_and_more");
		expect(word.every((l) => l.length <= 20)).toBe(true);
		expect(word[0]?.endsWith("…")).toBe(true);
		// a long word FIRST does not leave the second line to overflow either
		const mixed = wrapTitle(`${"w".repeat(40)} tail of the title that goes on`);
		expect(mixed.every((l) => l.length <= 20)).toBe(true);
		expect(mixed[mixed.length - 1]?.endsWith("…")).toBe(true);
		// a short title is left exactly as it is
		expect(wrapTitle("Retry queue")).toEqual(["Retry queue"]);
	});

	test("the full title is in the node's accessible name, not the clipped one", () => {
		const t = "Q".repeat(40);
		const n = pnode("a", "wait", { title: t });
		expect(nodeSentence(n, plan([n]), NOW)).toContain(t);
	});

	test("what a card waits on comes from its drawn, unfinished prerequisites", () => {
		const p = nineCards();
		expect(waitingOn(p, "H-5")).toEqual({ titles: ["Retry queue"], hidden: 0 });
		// a landed prerequisite is not a wait
		expect(waitingOn(p, "H-3").titles).toEqual([]);
		expect(nodeSentence(p.nodes[4] as never, p, NOW)).toContain(
			"Depends on “Retry queue”.",
		);
	});

	test("hidden prerequisites are counted, not named", () => {
		const n = pnode("a", "wait", { hiddenDeps: 2 });
		expect(waitingOn(plan([n]), "a").hidden).toBe(2);
		expect(nodeSentence(n, plan([n]), NOW)).toContain(
			"2 other cards not drawn",
		);
	});

	test("the sentence for a live card names the agent", () => {
		const p = nineCards();
		const s = nodeSentence(p.nodes[2] as never, p, NOW);
		expect(s).toBe(
			"“Retry queue”. Working, 38m. “Agent H-3” (“claude-opus”) is on it.",
		);
	});
});

describe("route order and keys", () => {
	test("the reading order is by layer, then by row", () => {
		const p = nineCards();
		const l = layoutOf(p);
		const order = routeOrder(l);
		expect(order).toHaveLength(9);
		// a prerequisite always reads before what depends on it
		const idx = (id: string) => order.indexOf(id);
		for (const e of p.edges) expect(idx(e.from)).toBeLessThan(idx(e.to));
		// and the same twice
		expect(routeOrder(layoutOf(p))).toEqual(order);
	});

	test("left and right follow edges, up and down walk the column", () => {
		const p = nineCards();
		const l = layoutOf(p);
		expect(neighbour(l, "H-1", "right")).toBe("H-2");
		expect(neighbour(l, "H-2", "left")).toBe("H-1");
		expect(["H-3", "H-4"]).toContain(neighbour(l, "H-2", "right") as string);
		expect(neighbour(l, "H-3", "right")).toBe("H-5");
		expect(neighbour(l, "H-5", "left")).toBe("H-3");
		expect(neighbour(l, "H-1", "left")).toBeNull();
		const me = l.nodes.find((n) => n.id === "H-3");
		const below = neighbour(l, "H-3", "down");
		const above = neighbour(l, "H-3", "up");
		const sameCol = l.nodes.filter((n) => n.col === me?.col).length;
		if (sameCol > 1) expect(below ?? above).not.toBeNull();
	});

	test("with no edge that way, left and right go to the next column", () => {
		const p = plan([pnode("a"), pnode("b"), pnode("c")], [["a", "b"]]);
		const l = layoutOf(p);
		// c has no edges at all: right of it is the next column over, if any
		const colA = l.nodes.find((n) => n.id === "c")?.col as number;
		const right = neighbour(l, "c", "right");
		const maxCol = Math.max(...l.nodes.map((n) => n.col));
		if (colA < maxCol) expect(right).not.toBeNull();
		else expect(right).toBeNull();
	});

	test("an unknown id goes nowhere", () => {
		expect(neighbour(layoutOf(nineCards()), "nope", "right")).toBeNull();
	});
});

describe("the agents at work", () => {
	const run = (
		id: string,
		task: string,
		over: Partial<RunLite> = {},
	): RunLite => ({
		runId: id,
		taskId: task,
		taskTitle: `Title ${task}`,
		label: "Claude",
		model: "claude-opus",
		activity: "working",
		startedAt: 1000,
		liveCostUsd: null,
		...over,
	});

	test("activity maps to a face state and a word from the host's record", () => {
		expect(agentStateOf("working")).toBe("working");
		expect(agentStateOf(null)).toBe("working");
		expect(agentStateOf("needs_answer")).toBe("asks");
		expect(agentStateOf("awaiting_approval")).toBe("asks");
		expect(agentStateOf("stalled")).toBe("stuck");
		expect(agentStateOf("idle")).toBe("finished");
		expect(agentActivityWord("needs_answer")).toBe("asking a question");
	});

	test("agents group by the epic their card sits under, biggest first", () => {
		const runs = [
			run("r1", "T-1"),
			run("r2", "T-2"),
			run("r3", "T-3"),
			run("r4", "T-4"),
			run("r5", "T-5"),
		];
		const parent = new Map<string, string | null>([
			["T-1", "E-1"],
			["T-2", "E-1"],
			["T-3", "E-1"],
			["T-4", "E-2"],
			["T-5", "gone"],
		]);
		const names = new Map([
			["E-1", "Architecture"],
			["E-2", "Performance"],
		]);
		const g = groupAgents(runs, parent, names);
		expect(g.map((x) => [x.name, x.runs.length])).toEqual([
			["Architecture", 3],
			["Other cards", 1],
			["Performance", 1],
		]);
		expect(groupSummary(g)).toBe(
			"3 in “Architecture”, 1 in “Other cards”, 1 in “Performance”",
		);
	});
});

describe("the activity ledger is only real events", () => {
	test("a run with no events is a flat line", () => {
		const l = new ActivityLedger();
		const c = l.counts("r1", NOW);
		expect(c).toHaveLength(BUCKETS);
		expect(c.every((x) => x === 0)).toBe(true);
	});

	test("events land in their own bucket and age out", () => {
		const l = new ActivityLedger();
		l.record("r1", NOW);
		l.record("r1", NOW + 1000);
		l.record("r2", NOW);
		expect(l.counts("r1", NOW).at(-1)).toBe(2);
		expect(l.total("r1", NOW)).toBe(2);
		expect(l.total("r2", NOW)).toBe(1);
		// one bucket later it has moved left
		expect(l.counts("r1", NOW + BUCKET_MS).at(-2)).toBe(2);
		// twelve minutes on it is gone
		expect(l.total("r1", NOW + BUCKETS * BUCKET_MS)).toBe(0);
	});
});

describe("the account of the plan", () => {
	test("counts and the line say only what is there", () => {
		const c = countNodes(nineCards().nodes);
		expect(c).toEqual({
			working: 2,
			needsYou: 1,
			idle: 1,
			failed: 1,
			review: 0,
			waiting: 1,
		});
		expect(countsLine(c)).toBe(
			"1 needs you, 2 working, 1 failed, 1 marked in progress with nothing running, 1 waiting",
		);
		expect(countsLine(countNodes([]))).toBe("");
	});

	test("the foot says what is folded and what is not drawn", () => {
		const p = plan(
			[pnode("a"), foldOf("done", null, 1169), foldOf("parked", null, 36)],
			[],
			{
				folded: { done: 1169, parked: 36 },
				notShown: 12,
				truncated: true,
			},
		);
		const foot = planFoot(p);
		expect(foot).toContain("Showing 1 card.");
		expect(foot).toContain("1,169 landed and 36 parked cards are folded away");
		expect(foot).toContain("12 more open cards not drawn");
	});
});

describe("the keyboard map of the graph", () => {
	test("Home and End jump to the first and last node in route order", () => {
		const l = layoutOf(nineCards());
		const order = routeOrder(l);
		expect(routeKey(l, "H-4", "Home", false)).toEqual({
			kind: "move",
			to: order[0] as string,
		});
		expect(routeKey(l, "H-4", "End", false)).toEqual({
			kind: "move",
			to: order[order.length - 1] as string,
		});
		// already there: nowhere to go
		expect(routeKey(l, order[0] as string, "Home", false)).toBeNull();
	});

	test("left and right follow the edges: a prerequisite and a dependent, never a stranger", () => {
		// a feeds b; c is a stranger in b's column
		const p = plan(
			[pnode("a"), pnode("b"), pnode("c"), pnode("x")],
			[
				["a", "b"],
				["x", "c"],
			],
		);
		const l = layoutOf(p);
		expect(routeKey(l, "a", "ArrowRight", false)).toEqual({
			kind: "move",
			to: "b",
		});
		expect(routeKey(l, "c", "ArrowLeft", false)).toEqual({
			kind: "move",
			to: "x",
		});
	});

	test("up and down move between the cards of one column, in order", () => {
		const p = plan([pnode("a"), pnode("b"), pnode("c")], []);
		const l = layoutOf(p);
		const col = routeOrder(l);
		expect(routeKey(l, col[0] as string, "ArrowDown", false)).toEqual({
			kind: "move",
			to: col[1] as string,
		});
		expect(routeKey(l, col[2] as string, "ArrowUp", false)).toEqual({
			kind: "move",
			to: col[1] as string,
		});
		expect(routeKey(l, col[0] as string, "ArrowUp", false)).toBeNull();
		expect(routeKey(l, col[2] as string, "ArrowDown", false)).toBeNull();
	});

	const layout = layoutRoute(
		nineCards().nodes.map((n) => ({ id: n.id, rank: layoutRank(n) })),
		nineCards().edges,
	);

	test("arrows move along edges and down the column", () => {
		expect(routeKey(layout, "H-1", "ArrowRight", false)).toEqual({
			kind: "move",
			to: "H-2",
		});
		expect(routeKey(layout, "H-2", "ArrowLeft", false)).toEqual({
			kind: "move",
			to: "H-1",
		});
		expect(routeKey(layout, "H-3", "ArrowRight", false)).toEqual({
			kind: "move",
			to: "H-5",
		});
		// nowhere to go is not a move
		expect(routeKey(layout, "H-1", "ArrowLeft", false)).toBeNull();
		// up and down stay in the column
		const down = routeKey(layout, "H-2", "ArrowDown", false);
		const up = routeKey(layout, "H-2", "ArrowUp", false);
		const col = (id: string) => layout.nodes.find((n) => n.id === id)?.col;
		for (const a of [down, up])
			if (a && a.kind === "move") expect(col(a.to)).toBe(col("H-2"));
	});

	test("Enter and Space open the peek, Escape closes it", () => {
		expect(routeKey(layout, "H-3", "Enter", false)).toEqual({ kind: "pick" });
		expect(routeKey(layout, "H-3", " ", false)).toEqual({ kind: "pick" });
		expect(routeKey(layout, "H-3", "Escape", false)).toEqual({ kind: "close" });
	});

	test("'a' asks about the card only when asking is possible", () => {
		expect(routeKey(layout, "H-3", "a", true)).toEqual({ kind: "ask" });
		expect(routeKey(layout, "H-3", "A", true)).toEqual({ kind: "ask" });
		expect(routeKey(layout, "H-3", "a", false)).toBeNull();
	});

	test("any other key is left to the browser", () => {
		for (const k of ["Tab", "x", "PageDown", "Shift"])
			expect(routeKey(layout, "H-3", k, true)).toBeNull();
	});

	test("walking right from the first node visits a path to the end without a gap", () => {
		let id = "H-1";
		const seen = [id];
		for (let i = 0; i < 12; i++) {
			const a = routeKey(layout, id, "ArrowRight", false);
			if (a?.kind !== "move") break;
			id = a.to;
			seen.push(id);
		}
		expect(seen.slice(0, 3)).toEqual(["H-1", "H-2", seen[2] as string]);
		expect(new Set(seen).size).toBe(seen.length);
	});
});

describe("loose cards stay out of the epics", () => {
	const root = () =>
		plan(
			[
				epic("E-1", "One", 1, 3),
				epic("E-2", "Two", 1, 3),
				pnode("L-1", "wait"),
				foldOf("done", null, 5),
			],
			[
				["E-1", "E-2"],
				["L-1", "E-1"],
			],
			{ lens: "epics" },
		);

	test("at the top of the epics lens, the cards in no epic are a tray, not nodes among the epics", () => {
		const { drawn, loose } = splitLoose(root(), false);
		expect(drawn?.nodes.map((n) => n.id)).toEqual(["E-1", "E-2"]);
		expect(drawn?.edges).toEqual([{ from: "E-1", to: "E-2" }]);
		expect(loose.map((n) => n.id)).toEqual(["L-1", "fold:done:root"]);
	});

	test("inside an epic, in the other lenses and on a phone the plan is whole", () => {
		const p = root();
		expect(splitLoose(p, true).drawn).toBe(p);
		expect(splitLoose({ ...p, lens: "now" }, false).loose).toEqual([]);
		expect(splitLoose({ ...p, focus: "E-1" }, false).loose).toEqual([]);
		expect(splitLoose(undefined, false)).toEqual({
			drawn: undefined,
			loose: [],
		});
	});

	test("with no epic at all there is nothing to keep them out of", () => {
		const p = plan([pnode("L-1", "wait")], [], { lens: "epics" });
		expect(splitLoose(p, false).loose).toEqual([]);
	});
});

describe("an open fold is paged", () => {
	/** The host's answer for an open "landed" fold: forty open cards, forty landed, and 1,100 still folded. */
	const opened = () => {
		const open = Array.from({ length: 8 }, (_, i) => pnode(`O-${i}`, "wait"));
		const landed = Array.from({ length: 40 }, (_, i) =>
			pnode(`L-${i}`, "done"),
		);
		return plan(
			[...open, ...landed, foldOf("done", null, 1_100)],
			[
				["L-0", "O-0"],
				["L-39", "O-1"],
			],
		);
	};

	test("the first page is 24 cards; the rest are counted in the fold, not drawn", () => {
		const { plan: p, more } = pageFolds(opened(), "done", FOLD_PAGE);
		expect(more).toBe(true);
		expect(
			p.nodes.filter((n) => n.state === "done" && n.kind === "card"),
		).toHaveLength(24);
		const fold = p.nodes.find((n) => n.kind === "fold");
		expect(fold?.fold?.cards).toBe(1_100 + 16);
		expect(nodeName(fold as never, "more")).toBe("1,116 more landed");
		expect(nodeSub(fold as never, NOW, "more")).toBe("show 24 more");
	});

	test("the edges to a card that is not drawn go with it", () => {
		const { plan: p } = pageFolds(opened(), "done", FOLD_PAGE);
		expect(p.edges).toEqual([{ from: "L-0", to: "O-0" }]);
	});

	test("a second page shows what is left of the host's forty", () => {
		const { plan: p, more } = pageFolds(opened(), "done", FOLD_PAGE * 2);
		expect(more).toBe(false);
		expect(
			p.nodes.filter((n) => n.state === "done" && n.kind === "card"),
		).toHaveLength(40);
	});

	test("a closed fold, and the other fold, are left alone", () => {
		const o = opened();
		expect(pageFolds(o, null, FOLD_PAGE).plan).toBe(o);
		expect(pageFolds(o, "parked", FOLD_PAGE).plan.nodes).toHaveLength(
			o.nodes.length + 1,
		);
	});

	test("with every card drawn, a node is kept to close the list", () => {
		const p = plan(
			[pnode("O-0", "wait"), pnode("L-0", "done"), pnode("L-1", "done")],
			[],
		);
		const out = pageFolds(p, "done", FOLD_PAGE).plan;
		const fold = out.nodes.find((n) => n.kind === "fold");
		expect(fold).toBeDefined();
		expect(nodeName(fold as never, true)).toBe("Close the landed list");
		expect(nodeSub(fold as never, NOW, true)).toBe("close the list");
	});
});
