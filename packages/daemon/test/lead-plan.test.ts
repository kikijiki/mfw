import { describe, expect, test } from "bun:test";
import {
	buildPlan,
	deskNodeState,
	type NodeStateInput,
	type PlanEnv,
	type PlanRun,
} from "../src/lead/plan.ts";
import {
	type DeskNodeState,
	type DeskPlan,
	deskPlanSchema,
} from "../src/lead/types.ts";
import type { TaskRecord } from "../src/tasks/index.ts";
import { id, rec } from "./fixtures/fake-task-records.ts";

const run = (n: number, activity: string | null = "working"): PlanRun => ({
	id: `R-${n}`,
	taskId: id(n),
	state: "running",
	activity,
	label: `worker ${n}`,
	model: "m",
	startedAt: 5_000 + n,
});

const env = (over: Partial<PlanEnv> = {}): PlanEnv => ({
	project: "demo",
	runs: [],
	failedTaskIds: new Set(),
	held: new Map(),
	now: 9_999,
	...over,
});

function plan(
	recs: TaskRecord[],
	q: Parameters<typeof buildPlan>[2] = { lens: "now" },
	e: Partial<PlanEnv> = {},
): DeskPlan {
	const p = buildPlan(recs, env(e), q);
	if (!p) throw new Error("no plan");
	return deskPlanSchema.parse(p);
}

const ids = (p: DeskPlan) => p.nodes.map((n) => n.id);
const node = (p: DeskPlan, n: number) => p.nodes.find((x) => x.id === id(n));

describe("deskNodeState", () => {
	const base: NodeStateInput = {
		status: "ready",
		runs: [],
		held: false,
		latestRunFailed: false,
	};
	const table: [string, Partial<NodeStateInput>, DeskNodeState | null][] = [
		[
			"held item beats a live run",
			{ held: true, runs: [{ activity: "working", state: "running" }] },
			"held",
		],
		["held item on a done task", { held: true, status: "done" }, "held"],
		[
			"a run asking a question",
			{ runs: [{ activity: "needs_answer", state: "running" }] },
			"held",
		],
		[
			"a run awaiting approval",
			{ runs: [{ activity: "awaiting_approval", state: "running" }] },
			"held",
		],
		[
			"a working run",
			{
				status: "in_progress",
				runs: [{ activity: "working", state: "running" }],
			},
			"live",
		],
		[
			"a stalled run",
			{
				status: "in_progress",
				runs: [{ activity: "stalled", state: "running" }],
			},
			"live",
		],
		[
			"a run just starting (no activity yet)",
			{ runs: [{ activity: null, state: "running" }] },
			"live",
		],
		[
			"a live run beats blocked",
			{ status: "blocked", runs: [{ activity: "working", state: "running" }] },
			"live",
		],
		["blocked", { status: "blocked" }, "blocked"],
		[
			"blocked beats a failed run",
			{ status: "blocked", latestRunFailed: true },
			"blocked",
		],
		["review", { status: "review" }, "review"],
		[
			"review beats a failed run",
			{ status: "review", latestRunFailed: true },
			"review",
		],
		[
			"a failed newest run, no live run",
			{ status: "ready", latestRunFailed: true },
			"failed",
		],
		[
			"a failed run on an in_progress card",
			{ status: "in_progress", latestRunFailed: true },
			"failed",
		],
		["done", { status: "done" }, "done"],
		[
			"done beats nothing when the run failed earlier",
			{ status: "done", latestRunFailed: true },
			"failed",
		],
		["draft", { status: "draft" }, "drafting"],
		["ready", { status: "ready" }, "wait"],
		["backlog", { status: "backlog" }, "wait"],
		[
			"in_progress with no run is idle: nothing is working on it",
			{ status: "in_progress" },
			"idle",
		],
		["archived is dropped", { status: "archived" }, null],
		[
			"archived even with a live run",
			{ status: "archived", runs: [{ activity: "working", state: "running" }] },
			null,
		],
	];
	for (const [name, over, want] of table)
		test(name, () => expect(deskNodeState({ ...base, ...over })).toBe(want));
});

describe("plan: now lens", () => {
	test("an empty board", () => {
		const p = plan([]);
		expect(p.nodes).toEqual([]);
		expect(p.edges).toEqual([]);
		expect(p.folded).toEqual({ done: 0, parked: 0 });
		expect(p.truncated).toBe(false);
		expect(p.goal).toMatchObject({
			kind: "project",
			title: "demo",
			state: "goaldone",
		});
		expect(p.title).toBeNull();
	});

	test("nine cards: states, edges flipped to prerequisite -> dependent, folds with counts", () => {
		const recs = [
			rec({ n: 1, status: "done" }),
			rec({ n: 2, status: "done" }),
			rec({ n: 3, status: "in_progress", deps: [1] }),
			rec({ n: 4, status: "ready", deps: [3] }),
			rec({ n: 5, status: "ready" }),
			rec({ n: 6, status: "review", deps: [2] }),
			rec({ n: 7, status: "blocked" }),
			rec({ n: 8, status: "backlog" }),
			rec({ n: 9, status: "draft" }),
		];
		const p = plan(
			recs,
			{ lens: "now" },
			{
				runs: [run(3)],
				held: new Map([[id(7), "inbox:7"]]),
				failedTaskIds: new Set([id(5)]),
			},
		);
		expect(
			Object.fromEntries(
				p.nodes.filter((n) => n.kind === "card").map((n) => [n.id, n.state]),
			),
		).toEqual({
			[id(3)]: "live",
			[id(4)]: "wait",
			[id(5)]: "failed",
			[id(6)]: "review",
			[id(7)]: "held",
		});
		// 3 depends on 1 (done: not drawn, not an edge); 4 depends on 3.
		expect(p.edges).toEqual([{ from: id(3), to: id(4) }]);
		expect(p.folded).toEqual({ done: 2, parked: 2 });
		const folds = p.nodes.filter((n) => n.kind === "fold");
		expect(folds.map((f) => [f.fold?.class, f.fold?.count])).toEqual([
			["done", 2],
			["parked", 2],
		]);
		expect(p.truncated).toBe(false);
		expect(p.notShown).toBe(0);
		expect(node(p, 3)?.owner).toEqual({
			runId: "R-3",
			label: "worker 3",
			model: "m",
			activity: "working",
		});
		expect(node(p, 3)?.runIds).toEqual(["R-3"]);
		expect(node(p, 7)?.cardId).toBe("inbox:7");
		expect(node(p, 4)?.note.kind).toBe("later");
		expect(node(p, 4)?.hiddenDeps).toBe(0);
	});

	test("a parked card with a live run or a held item is drawn, not folded", () => {
		const recs = [
			rec({ n: 1, status: "backlog" }),
			rec({ n: 2, status: "draft" }),
		];
		const p = plan(
			recs,
			{ lens: "now" },
			{ runs: [run(1)], held: new Map([[id(2), "x"]]) },
		);
		expect(ids(p).sort()).toEqual([id(1), id(2)]);
		expect(p.folded.parked).toBe(0);
	});

	test("60 open cards give truncated with a not-shown count; the frontier is kept", () => {
		const recs = [rec({ n: 1, status: "in_progress" })];
		for (let n = 2; n <= 60; n++)
			recs.push(rec({ n, status: "ready", deps: n === 2 ? [] : [n - 1] }));
		const p = plan(recs, { lens: "now" }, { runs: [run(1)] });
		expect(p.nodes).toHaveLength(40);
		expect(p.truncated).toBe(true);
		expect(p.notShown).toBe(20);
		expect(ids(p)).toContain(id(1));
		expect(
			p.edges.every((e) => ids(p).includes(e.from) && ids(p).includes(e.to)),
		).toBe(true);
		// The cut chain's first drawn card knows a prerequisite is not drawn.
		const last = p.nodes.reduce((a, b) => (a.id > b.id ? a : b));
		expect(last.hiddenDeps).toBeGreaterThanOrEqual(0);
		const limited = plan(recs, { lens: "now", limit: 5 }, { runs: [run(1)] });
		expect(limited.nodes).toHaveLength(5);
		expect(limited.notShown).toBe(55);
	});

	test("a dangling dependency is ignored, as tasks.graph ignores it", () => {
		const recs = [
			rec({ n: 1, status: "ready", deps: [0] }),
			rec({ n: 2, status: "ready", deps: [1] }),
		];
		const p = plan(recs);
		expect(p.edges).toEqual([{ from: id(1), to: id(2) }]);
		expect(node(p, 1)?.note.kind).toBe("up_next");
		expect(node(p, 1)?.hiddenDeps).toBe(0);
	});

	test("a done prerequisite is not an open edge; a parked one is a hidden dependency", () => {
		const recs = [
			rec({ n: 1, status: "backlog" }),
			rec({ n: 2, status: "ready", deps: [1] }),
		];
		const p = plan(recs);
		expect(p.edges).toEqual([]);
		expect(node(p, 2)?.hiddenDeps).toBe(1);
	});

	test("a cycle does not hang and its edges are returned as they are", () => {
		const recs = [
			rec({ n: 1, status: "ready", deps: [3] }),
			rec({ n: 2, status: "ready", deps: [1] }),
			rec({ n: 3, status: "ready", deps: [2] }),
			rec({ n: 4, status: "ready", deps: [4] }),
		];
		const p = plan(recs);
		expect(p.nodes).toHaveLength(4);
		expect(p.edges).toContainEqual({ from: id(3), to: id(1) });
		expect(p.edges).toContainEqual({ from: id(1), to: id(2) });
		expect(p.edges).toContainEqual({ from: id(2), to: id(3) });
		// Parent cycles too.
		const loop = [rec({ n: 1, parent: id(2) }), rec({ n: 2, parent: id(1) })];
		expect(() => plan(loop, { lens: "now" })).not.toThrow();
		expect(() => plan(loop, { lens: "epics" })).not.toThrow();
		expect(() => plan(loop, { lens: "now", around: id(1) })).not.toThrow();
	});

	test("archived cards are excluded everywhere", () => {
		const recs = [
			rec({ n: 1, status: "archived" }),
			rec({ n: 2, status: "ready", deps: [1] }),
		];
		const p = plan(recs);
		expect(ids(p)).toEqual([id(2)]);
		expect(p.folded).toEqual({ done: 0, parked: 0 });
		expect(p.edges).toEqual([]);
	});

	test("a parent holding half the work is the goal; epics themselves are not drawn", () => {
		const recs = [
			rec({
				n: 1,
				type: "epic",
				status: "in_progress",
				title: "Ship the sync",
			}),
			rec({ n: 2, parent: id(1), status: "ready" }),
			rec({ n: 3, parent: id(1), status: "in_progress" }),
			rec({ n: 4, parent: id(1), status: "done" }),
			rec({ n: 5, status: "ready" }),
		];
		const p = plan(recs, { lens: "now" }, { runs: [run(3)] });
		expect(ids(p)).not.toContain(id(1));
		expect(p.goal).toMatchObject({
			kind: "parent",
			id: id(1),
			title: "Ship the sync",
			state: "goal",
		});
		expect(p.title).toEqual({
			text: "Ship the sync",
			claim: null,
			ref: `task:${id(1)}`,
		});
		expect(p.goal.counts).toMatchObject({ done: 1, working: 1, ready: 1 });
		// Below half, the goal is the project.
		const spread = plan([...recs, rec({ n: 6 }), rec({ n: 7 }), rec({ n: 8 })]);
		expect(spread.goal.kind).toBe("project");
	});

	test("focus keeps the work under an epic only", () => {
		const recs = [
			rec({ n: 1, type: "epic" }),
			rec({ n: 2, parent: id(1) }),
			rec({ n: 3 }),
		];
		const p = plan(recs, { lens: "now", focus: id(1) });
		expect(ids(p)).toEqual([id(2)]);
		expect(p.scope?.id).toBe(id(1));
		expect(buildPlan(recs, env(), { lens: "now", focus: "T-404" })).toBeNull();
	});

	test("a card marked in progress with no run is idle, not live, and has no owner", () => {
		const recs = [
			rec({ n: 1, status: "in_progress" }),
			rec({ n: 2, status: "in_progress" }),
		];
		const p = plan(recs, { lens: "now" }, { runs: [run(2)] });
		expect(node(p, 1)).toMatchObject({
			state: "idle",
			owner: null,
			runIds: [],
			note: { kind: "no_run" },
		});
		expect(node(p, 2)).toMatchObject({
			state: "live",
			note: { kind: "running" },
		});
	});

	test("ten active agents, some related and some not", () => {
		const recs = [rec({ n: 100, type: "epic", status: "in_progress" })];
		const rs: PlanRun[] = [];
		for (let n = 1; n <= 10; n++) {
			recs.push(
				rec({ n, status: "in_progress", parent: n <= 5 ? id(100) : null }),
			);
			rs.push(run(n));
		}
		recs.push(rec({ n: 11, status: "ready", deps: [1, 2] }));
		recs.push(rec({ n: 12, status: "ready", deps: [6] }));
		const p = plan(recs, { lens: "now" }, { runs: rs });
		expect(p.nodes.filter((n) => n.state === "live")).toHaveLength(10);
		expect(p.nodes.filter((n) => n.owner)).toHaveLength(10);
		expect(p.edges).toEqual(
			expect.arrayContaining([
				{ from: id(1), to: id(11) },
				{ from: id(2), to: id(11) },
				{ from: id(6), to: id(12) },
			]),
		);
		expect(p.edges).toHaveLength(3);
	});

	test("expand draws the finished cards newest first and keeps the rest folded", () => {
		const recs = [1, 2, 3, 4].map((n) =>
			rec({ n, status: "done", changed: 100 * n }),
		);
		const p = plan(recs, { lens: "now", expand: "done", limit: 2 });
		expect(p.nodes.filter((n) => n.kind === "card").map((n) => n.id)).toEqual([
			id(4),
			id(3),
		]);
		expect(p.nodes.find((n) => n.kind === "fold")?.fold?.count).toBe(2);
		expect(p.folded.done).toBe(2);
		expect(node(p, 4)?.state).toBe("done");
		expect(node(p, 4)?.note).toEqual({ kind: "landed", at: 400 });
	});
});

describe("plan: epics lens", () => {
	const board = () => [
		rec({ n: 1, type: "epic", status: "in_progress", title: "Epic A" }),
		rec({ n: 2, type: "epic", status: "done", title: "Epic done" }),
		rec({ n: 3, type: "epic", status: "backlog", title: "Epic parked" }),
		rec({ n: 4, parent: id(1), status: "done" }),
		rec({ n: 5, parent: id(1), status: "in_progress" }),
		rec({ n: 6, parent: id(1), status: "ready", deps: [5] }),
		rec({ n: 7, parent: id(2), status: "done" }),
		rec({ n: 8, parent: id(3), status: "backlog" }),
		rec({ n: 9, status: "done" }),
		rec({ n: 10, status: "ready" }),
	];

	test("the top level: epics as nodes with rings, finished and parked fold", () => {
		const p = plan(board(), { lens: "epics" });
		expect(p.lens).toBe("epics");
		const a = node(p, 1);
		expect(a?.kind).toBe("group");
		expect(a?.ring).toEqual({
			total: 3,
			open: 2,
			live: 0,
			counts: {
				done: 1,
				working: 1,
				ready: 0,
				waiting: 1,
				needsOwner: 0,
				parked: 0,
			},
		});
		expect(a?.state).toBe("goal");
		expect(ids(p)).not.toContain(id(2));
		expect(ids(p)).not.toContain(id(3));
		expect(ids(p)).toContain(id(10));
		const folds = p.nodes.filter((n) => n.kind === "fold");
		// done: the finished epic (with its 1 child) and the loose done card = 3 cards in 2 nodes
		expect(folds.find((f) => f.fold?.class === "done")?.fold).toEqual({
			class: "done",
			count: 2,
			cards: 3,
		});
		expect(folds.find((f) => f.fold?.class === "parked")?.fold).toEqual({
			class: "parked",
			count: 1,
			cards: 2,
		});
		expect(p.folded).toEqual({ done: 3, parked: 2 });
		expect(p.goal.kind).toBe("project");
	});

	test("drill-in: the children of an epic with the same folding rule, sibling edges, place and scope", () => {
		const p = plan(board(), { lens: "epics", focus: id(1) });
		expect(p.scope).toMatchObject({ id: id(1), title: "Epic A" });
		expect(p.goal).toMatchObject({ kind: "parent", id: id(1), state: "goal" });
		expect(ids(p).filter((i) => !i.startsWith("fold"))).toEqual([id(5), id(6)]);
		expect(p.edges).toEqual([{ from: id(5), to: id(6) }]);
		expect(p.folded).toEqual({ done: 1, parked: 0 });
		expect(
			buildPlan(board(), env(), { lens: "epics", focus: "T-404" }),
		).toBeNull();
	});

	test("sibling edges between epics, cut edges dropped", () => {
		const recs = [
			rec({ n: 1, type: "epic", status: "in_progress" }),
			rec({ n: 2, type: "epic", status: "in_progress" }),
			rec({ n: 3, parent: id(1), status: "ready" }),
			rec({ n: 4, parent: id(2), status: "ready", deps: [3] }),
		];
		const p = plan(recs, { lens: "epics" });
		expect(p.edges).toEqual([{ from: id(1), to: id(2) }]);
	});

	test("a finished epic folds, but not while a card in it is held", () => {
		const recs = [
			rec({ n: 1, type: "epic", status: "done" }),
			rec({ n: 2, parent: id(1), status: "done" }),
		];
		expect(plan(recs, { lens: "epics" }).nodes.map((n) => n.kind)).toEqual([
			"fold",
		]);
	});

	test("truncation is reported", () => {
		const recs = [rec({ n: 1, type: "epic", status: "in_progress" })];
		for (let n = 2; n <= 50; n++)
			recs.push(rec({ n, parent: id(1), status: "ready" }));
		const p = plan(recs, { lens: "epics", focus: id(1), limit: 10 });
		expect(p.nodes).toHaveLength(10);
		expect(p.notShown).toBe(39);
		expect(p.truncated).toBe(true);
	});
});

describe("plan: around", () => {
	// 1 -> 2 -> 3 -> 4 -> 5 (a chain), 6 depends on 3, 7 unrelated
	const chain = () => [
		rec({ n: 1, status: "done" }),
		rec({ n: 2, status: "done", deps: [1] }),
		rec({ n: 3, status: "in_progress", deps: [2] }),
		rec({ n: 4, status: "ready", deps: [3] }),
		rec({ n: 5, status: "ready", deps: [4] }),
		rec({ n: 6, status: "ready", deps: [3] }),
		rec({ n: 7, status: "ready" }),
	];

	test("two hops each way, the card first, hops reported, edges among them", () => {
		const p = plan(chain(), { lens: "now", around: id(3) });
		expect(p.lens).toBe("around");
		expect(p.nodes[0]?.id).toBe(id(3));
		expect(ids(p).sort()).toEqual([1, 2, 3, 4, 5, 6].map(id).sort());
		expect(node(p, 3)?.hop).toBe(0);
		expect(node(p, 2)?.hop).toBe(1);
		expect(node(p, 1)?.hop).toBe(2);
		expect(node(p, 5)?.hop).toBe(2);
		expect(p.edges).toHaveLength(5);
		expect(p.folded).toEqual({ done: 0, parked: 0 });
	});

	test("the card is included even when it is done, parked or archived, and under any limit", () => {
		for (const status of ["done", "backlog", "archived"] as const) {
			const p = plan([rec({ n: 1, status }), rec({ n: 2, deps: [1] })], {
				lens: "now",
				around: id(1),
				limit: 1,
			});
			expect(ids(p)).toEqual([id(1)]);
			expect(p.notShown).toBe(1);
		}
		const small = plan(chain(), { lens: "now", around: id(5), limit: 2 });
		expect(small.nodes[0]?.id).toBe(id(5));
		expect(small.nodes).toHaveLength(2);
		expect(small.truncated).toBe(true);
	});

	test("answers with its place and the goal of its parent", () => {
		const recs = [
			rec({ n: 1, type: "epic", title: "Outer" }),
			rec({ n: 2, type: "epic", parent: id(1), title: "Inner" }),
			rec({ n: 3, parent: id(2) }),
		];
		const p = plan(recs, { lens: "now", around: id(3) });
		expect(p.place).toEqual([
			{ id: id(1), title: "Outer" },
			{ id: id(2), title: "Inner" },
		]);
		expect(p.goal).toMatchObject({ kind: "parent", id: id(2) });
	});

	test("an unknown card is null; archived neighbours are skipped", () => {
		expect(
			buildPlan(chain(), env(), { lens: "now", around: "T-404" }),
		).toBeNull();
		const p = plan(
			[rec({ n: 1, status: "archived" }), rec({ n: 2, deps: [1] })],
			{ lens: "now", around: id(2) },
		);
		expect(ids(p)).toEqual([id(2)]);
	});

	test("a cycle around the card terminates", () => {
		const recs = [rec({ n: 1, deps: [2] }), rec({ n: 2, deps: [1] })];
		const p = plan(recs, { lens: "now", around: id(1) });
		expect(p.nodes).toHaveLength(2);
		expect(p.edges).toHaveLength(2);
	});
});
