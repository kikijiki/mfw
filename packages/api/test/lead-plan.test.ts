import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBoardConfig } from "@mfw/daemon/default-board-config";
import type { InboxItem } from "@mfw/daemon/inbox";
import { type DeskPlan, deskPlanSchema } from "@mfw/daemon/lead/types";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import type { TaskService } from "@mfw/daemon/task-service";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { runs } from "@mfw/db/schema";
import { makeTasks } from "../../daemon/test/fixtures/board.ts";
import {
	buildScaleBoard,
	type ScaleCard,
	writeScaleBoard,
} from "../../daemon/test/fixtures/scale-board.ts";
import { createCaller } from "../src/root.ts";
import {
	OWNER_ONLY_PROCEDURES,
	TOKEN_PROCEDURES,
} from "../src/token-access.ts";

/**
 * `lead.plan` through the real router over a real task service loaded from
 * 1,300 generated cards. Every expected count is computed here from the
 * generator's cards with plain loops, never from the code under test.
 */

const PROJECT = "demo";
const KEY = "MFW";
const cleanups: (() => Promise<void>)[] = [];
let cards: ScaleCard[];
let handle: ProjectDbHandle;
let svc: ProjectServices;
let orchestrator: Orchestrator;
let api: ReturnType<typeof createCaller>;
const reads = { list: 0, body: 0 };
let agents: ScaleCard[];
let heldCard: ScaleCard;
let failedCard: ScaleCard;
let recoveredCard: ScaleCard;

const open = (c: ScaleCard) =>
	["ready", "in_progress", "blocked", "review"].includes(c.status);

beforeAll(async () => {
	const dir = await mkdtemp(join(tmpdir(), "mfw-plan-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	handle = await openProjectDb(dir);
	cleanups.push(async () => handle.close());
	cards = buildScaleBoard();
	await ensureBoardConfig(dir, KEY);
	await writeScaleBoard(dir, cards);
	const tasks: TaskService = await makeTasks(handle, new EventBus(), dir, KEY);
	// Anything that lists tasks or reads a body fails the test.
	const guarded = new Proxy(tasks, {
		get(target, prop, recv) {
			if (prop === "list" || prop === "listPage") {
				return () => {
					reads.list++;
					throw new Error("the plan listed tasks");
				};
			}
			if (prop === "get" || prop === "getSpec" || prop === "graph") {
				return () => {
					reads.body++;
					throw new Error("the plan read a task");
				};
			}
			return Reflect.get(target, prop, recv);
		},
	});

	agents = cards.filter((c) => c.live).slice(0, 10);
	const ready = cards.filter((c) => c.status === "ready" && c.n > 50);
	heldCard = ready[0] as ScaleCard;
	failedCard = ready[1] as ScaleCard;
	recoveredCard = ready[2] as ScaleCard;
	const row = (
		id: string,
		taskId: string,
		state: string,
		startedAt: number,
	) => ({
		id,
		kind: "task" as const,
		taskId,
		label: `worker ${id}`,
		model: "sonnet",
		cwd: "/w",
		state: state as "running",
		activity: state === "running" ? "working" : null,
		startedAt: new Date(startedAt),
		relation: "fresh" as const,
	});
	const now = Date.now();
	await handle.db
		.insert(runs)
		.values([
			...agents.map((a, i) => row(`run-live-${i}`, a.id, "running", now - i)),
			row("run-failed-1", failedCard.id, "failed", now - 5_000),
			row("run-old-fail", recoveredCard.id, "failed", now - 9_000),
			row("run-new-live", recoveredCard.id, "running", now - 1_000),
		]);
	const { RunRegistry } = await import("@mfw/daemon/run-registry");
	const registry = new RunRegistry({
		handle,
		bus: new EventBus(),
		runsDir: join(dir, "runs"),
	});
	const item: InboxItem = {
		id: "decision:1",
		project: PROJECT,
		kind: "brain_decision",
		severity: "attention",
		attention: "act",
		title: "Pick one",
		detail: "",
		taskId: heldCard.id,
		ref: `task:${heldCard.id}`,
		ts: 1,
	};
	svc = {
		name: PROJECT,
		handle,
		tasks: guarded,
		registry,
		inbox: { list: async () => [item] },
	} as unknown as ProjectServices;
	orchestrator = {
		list: () => [svc],
		get: () => svc,
	} as unknown as Orchestrator;
	api = createCaller({ orchestrator });
}, 120_000);

afterAll(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

// --- independent oracle over the generated cards ---------------------------
let idIndex: Map<string, ScaleCard> | null = null;
let kidIndex: Map<string | null, ScaleCard[]> | null = null;
const byId = () => {
	idIndex ??= new Map(cards.map((c) => [c.id, c]));
	return idIndex;
};
const kidsOf = (id: string | null): ScaleCard[] => {
	if (!kidIndex) {
		kidIndex = new Map();
		for (const c of cards) {
			if (c.status === "archived") continue; // never counted
			// A missing or archived parent counts as none.
			const parent = c.parent ? byId().get(c.parent) : undefined;
			const p = parent && parent.status !== "archived" ? parent.id : null;
			kidIndex.set(p, [...(kidIndex.get(p) ?? []), c]);
		}
	}
	return kidIndex.get(id) ?? [];
};
const descendants = (id: string): ScaleCard[] => {
	const out: ScaleCard[] = [];
	const stack = kidsOf(id);
	while (stack.length > 0) {
		const c = stack.pop() as ScaleCard;
		out.push(c);
		stack.push(...kidsOf(c.id));
	}
	return out;
};
const isLeaf = (c: ScaleCard) => kidsOf(c.id).length === 0;

const kind = (p: DeskPlan, k: "card" | "group" | "fold") =>
	p.nodes.filter((n) => n.kind === k);

describe("lead.plan on the 1,300-card board", () => {
	test("fixture sanity: ten agents, a held card, a failed card", () => {
		expect(cards).toHaveLength(1300);
		expect(agents).toHaveLength(10);
		expect(heldCard.id).not.toBe(failedCard.id);
	});

	test("now lens: the work that matters, with the finished and the parked folded to counts", async () => {
		const p = await api.lead.plan({ project: PROJECT });
		deskPlanSchema.parse(p);
		expect(p.lens).toBe("now");
		const leaves = cards.filter((c) => isLeaf(c) && c.status !== "archived");
		const done = leaves.filter((c) => c.status === "done").length;
		const live = new Set(agents.map((a) => a.id));
		live.add(recoveredCard.id);
		const parkedLeaves = leaves.filter(
			(c) => c.status === "draft" || c.status === "backlog",
		);
		const parkedDrawn = parkedLeaves.filter(
			(c) => live.has(c.id) || c.id === heldCard.id,
		).length;
		const wanted = leaves.filter(open).length + parkedDrawn;
		// Brute force: every leaf is drawn, cut (notShown) or counted in a fold.
		expect(kind(p, "card").length + p.notShown).toBe(wanted);
		expect(p.folded.done).toBe(done);
		expect(p.folded.parked).toBe(parkedLeaves.length - parkedDrawn);
		const total =
			kind(p, "card").length + p.notShown + p.folded.done + p.folded.parked;
		expect(total).toBe(leaves.length);
		const folds = kind(p, "fold");
		expect(folds.find((f) => f.fold?.class === "done")?.fold?.count).toBe(done);
		// The cap is reported.
		expect(kind(p, "card").length).toBeLessThanOrEqual(p.limit);
		expect(p.truncated).toBe(p.notShown > 0);
		// Edges point prerequisite -> dependent between drawn cards only.
		const drawn = new Set(kind(p, "card").map((n) => n.id));
		const model = byId();
		for (const e of p.edges) {
			expect(drawn.has(e.from) && drawn.has(e.to)).toBe(true);
			expect(model.get(e.to)?.dependsOn).toContain(e.from);
		}
		// Archived never appear.
		const archived = new Set(
			cards.filter((c) => c.status === "archived").map((c) => c.id),
		);
		expect(p.nodes.some((n) => archived.has(n.id))).toBe(false);
	});

	test("node states are the host's: ten live, one held, one failed, a recovered one live", async () => {
		const p = await api.lead.plan({ project: PROJECT, limit: 200 });
		const state = (id: string) => p.nodes.find((n) => n.id === id)?.state;
		for (const a of agents) expect(state(a.id)).toBe("live");
		expect(p.nodes.filter((n) => n.owner)).toHaveLength(11);
		expect(state(heldCard.id)).toBe("held");
		expect(p.nodes.find((n) => n.id === heldCard.id)?.cardId).toBe(
			"decision:1",
		);
		expect(state(failedCard.id)).toBe("failed");
		expect(state(recoveredCard.id)).toBe("live");
		// Labels are the titles, as data.
		const a0 = p.nodes.find((n) => n.id === agents[0]?.id);
		expect(a0?.title).toBe(agents[0]?.title);
	});

	test("epics lens: groups with rings, the rings equal the real counts", async () => {
		const p = await api.lead.plan({ project: PROJECT, lens: "epics" });
		deskPlanSchema.parse(p);
		const top = kidsOf(null).filter((c) => c.status !== "archived");
		const model = byId();
		for (const g of kind(p, "group")) {
			const d = descendants(g.id);
			expect(g.ring?.total).toBe(d.length);
			expect(g.ring?.counts.done).toBe(
				d.filter((c) => c.status === "done").length,
			);
			expect(g.ring?.open).toBe(
				d.filter((c) => !["done", "archived"].includes(c.status)).length,
			);
			expect(g.ring?.counts.parked).toBe(
				d.filter((c) => ["draft", "backlog"].includes(c.status)).length,
			);
			const sum = Object.values(g.ring?.counts ?? {}).reduce(
				(a, b) => a + b,
				0,
			);
			expect(sum).toBe(d.length);
			expect(model.get(g.id)?.type).toBe("epic");
		}
		// Every top-level card is drawn, folded or cut.
		const foldedCount = kind(p, "fold").reduce(
			(s, f) => s + (f.fold?.count ?? 0),
			0,
		);
		expect(
			p.nodes.filter((n) => n.kind !== "fold").length +
				foldedCount +
				p.notShown,
		).toBe(top.length);
		expect(p.nodes.length).toBeLessThan(60);
	});

	test("drill into every epic and group: children drawn or folded, folded counts are real", async () => {
		const containers = cards.filter((c) => !isLeaf(c));
		expect(containers.length).toBeGreaterThanOrEqual(38);
		for (const c of containers) {
			const p = await api.lead.plan({
				project: PROJECT,
				lens: "epics",
				focus: c.id,
				limit: 200,
			});
			const level = kidsOf(c.id).filter((x) => x.status !== "archived");
			const drawn = p.nodes.filter((n) => n.kind !== "fold").length;
			const folded = kind(p, "fold").reduce(
				(s, f) => s + (f.fold?.count ?? 0),
				0,
			);
			expect(drawn + folded + p.notShown).toBe(level.length);
			const doneCards = level.filter(
				(x) => isLeaf(x) && x.status === "done",
			).length;
			if (level.every(isLeaf)) {
				expect(p.folded.done).toBe(doneCards);
				const parked = level.filter(
					(x) => x.status === "draft" || x.status === "backlog",
				);
				const parkedDrawn = parked.filter((x) => x.live).length;
				expect(p.folded.parked).toBeLessThanOrEqual(
					parked.length - parkedDrawn + agents.length,
				);
			}
			expect(p.scope?.id).toBe(c.id);
			expect(p.scope?.ring?.total).toBe(descendants(c.id).length);
		}
	}, 60_000);

	test("around: the card is always there, with its place and its two-hop neighbourhood", async () => {
		// A card deep in the finished tail, and a card with dependencies.
		const done = cards.find(
			(c) => c.status === "done" && c.parent && c.dependsOn.length > 0,
		) as ScaleCard;
		const p = await api.lead.plan({ project: PROJECT, around: done.id });
		deskPlanSchema.parse(p);
		expect(p.lens).toBe("around");
		expect(p.nodes[0]?.id).toBe(done.id);
		expect(p.nodes[0]?.hop).toBe(0);
		const model = byId();
		const dependents = cards
			.filter((c) => c.dependsOn.includes(done.id))
			.map((c) => c.id);
		for (const id of [...done.dependsOn, ...dependents]) {
			if (model.get(id)?.status === "archived") continue;
			if (p.nodes.length < p.limit)
				expect(p.nodes.some((n) => n.id === id)).toBe(true);
		}
		expect(p.place.length).toBeGreaterThan(0);
		expect(p.place.at(-1)?.id).toBe(done.parent as string);
		// Even when the cap is 1.
		const one = await api.lead.plan({
			project: PROJECT,
			around: done.id,
			limit: 1,
		});
		expect(one.nodes.map((n) => n.id)).toEqual([done.id]);
	});

	test("expand draws the newest finished cards of a lens, capped", async () => {
		const p = await api.lead.plan({
			project: PROJECT,
			expand: "done",
			limit: 20,
		});
		const done = kind(p, "card").filter((n) => n.state === "done");
		expect(done.length).toBe(20);
		const fold = kind(p, "fold").find((f) => f.fold?.class === "done");
		const leaves = cards.filter((c) => isLeaf(c) && c.status === "done").length;
		expect((fold?.fold?.count ?? 0) + 20).toBe(leaves);
	});

	test("an unknown focus or around is NOT_FOUND; both together are refused", async () => {
		await expect(
			api.lead.plan({ project: PROJECT, around: "MFW-99999" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			api.lead.plan({ project: PROJECT, lens: "epics", focus: "MFW-99999" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			api.lead.plan({ project: PROJECT, around: "MFW-1", focus: "MFW-2" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.lead.plan({ project: PROJECT, limit: 0 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.lead.plan({ project: PROJECT, limit: 201 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("it never listed tasks or read a body", () => {
		expect(reads).toEqual({ list: 0, body: 0 });
	});
});

describe("lead.plan at the owner's scale: time and size", () => {
	const inputs: [string, () => Record<string, unknown>][] = [
		["now", () => ({})],
		["epics", () => ({ lens: "epics" })],
		[
			"epics focus",
			() => ({ lens: "epics", focus: cards.find((c) => c.n === 7)?.id }),
		],
		["around", () => ({ around: agents[0]?.id })],
	];
	for (const [name, input] of inputs) {
		test(`${name}: median under 60 ms and under 120 KB, no bodies`, async () => {
			await api.lead.plan({ project: PROJECT, ...input() }); // warm
			const times: number[] = [];
			let bytes = 0;
			let json = "";
			for (let i = 0; i < 7; i++) {
				const t0 = performance.now();
				const p = await api.lead.plan({ project: PROJECT, ...input() });
				times.push(performance.now() - t0);
				json = JSON.stringify(p);
				bytes = json.length;
			}
			times.sort((a, b) => a - b);
			const median = times[3] as number;
			console.log(
				`[perf] lead.plan ${name}: median ${median.toFixed(1)} ms, ${bytes} bytes`,
			);
			expect(median).toBeLessThan(60);
			expect(bytes).toBeLessThan(120_000);
			expect(json).not.toContain("Paragraph");
		});
	}
});

describe("lead.plan access", () => {
	const token = {
		kind: "token" as const,
		id: "token:t1",
		tokenId: "t1",
		name: "t",
		scopes: ["board:read"] as never,
		project: null,
		projectRef: null,
	};
	test("owner-only in the manifest", () => {
		expect(OWNER_ONLY_PROCEDURES.has("lead.plan")).toBe(true);
		expect(TOKEN_PROCEDURES.has("lead.plan")).toBe(false);
	});
	test("a token and the brain principal are refused", async () => {
		await expect(
			createCaller({ orchestrator, principal: token }).lead.plan({
				project: PROJECT,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			createCaller({
				orchestrator,
				principal: {
					kind: "brain",
					id: "brain:r1",
					runId: "r1",
					project: PROJECT,
					sessionId: "s1",
				},
			}).lead.plan({ project: PROJECT }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			createCaller({ orchestrator, principal: null }).lead.plan({
				project: PROJECT,
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
});
