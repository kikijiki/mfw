import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdrService } from "@mfw/daemon/adrs";
import { ensureBoardConfig } from "@mfw/daemon/default-board-config";
import { silentLogger } from "@mfw/daemon/log";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import type { TaskService } from "@mfw/daemon/task-service";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { runs } from "@mfw/db/schema";
import superjson from "superjson";
import { makeTasks } from "../../daemon/test/fixtures/board.ts";
import {
	buildScaleBoard,
	type ScaleCard,
	writeScaleBoard,
} from "../../daemon/test/fixtures/scale-board.ts";
import { createCaller } from "../src/root.ts";

/**
 * The scale surface of the tasks API, through the real router over a real task
 * service loaded from 1,300 generated cards (epics, groups, tasks, dependencies).
 * The expected numbers are computed here from the generator's cards with plain
 * loops, never from the code under test.
 */

const PROJECT = "demo";
const KEY = "MFW";
const cleanups: (() => Promise<void>)[] = [];
let cards: ScaleCard[];
let tasks: TaskService;
let handle: ProjectDbHandle;
let dir: string;
let api: ReturnType<typeof createCaller>;
let liveRun: { id: string; taskId: string } | undefined;

function caller(svc: ProjectServices) {
	const orchestrator = {
		list: () => [svc],
		get: () => svc,
	} as unknown as Orchestrator;
	return createCaller({ orchestrator });
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "mfw-scale-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	handle = await openProjectDb(dir);
	cleanups.push(async () => handle.close());
	cards = buildScaleBoard();
	await ensureBoardConfig(dir, KEY);
	await writeScaleBoard(dir, cards);
	tasks = await makeTasks(handle, new EventBus(), dir, KEY);
	// One live run, on an open task, so `now` has a run to attach.
	const target = cards.find((c) => c.status === "in_progress" && c.n > 50);
	if (!target) throw new Error("fixture has no open card");
	liveRun = { id: "run-live-1", taskId: target.id };
	await handle.db.insert(runs).values({
		id: liveRun.id,
		kind: "task",
		taskId: target.id,
		label: "live",
		model: "sonnet",
		cwd: "/w",
		state: "running",
		activity: "working",
		startedAt: new Date(),
		relation: "fresh",
	});
	const { RunRegistry } = await import("@mfw/daemon/run-registry");
	const registry = new RunRegistry({
		handle,
		bus: new EventBus(),
		runsDir: join(dir, "runs"),
	});
	const adrs = new AdrService({
		boardDir: dir,
		stateDir: dir,
		taskKey: KEY,
		log: silentLogger(),
	});
	api = caller({
		name: PROJECT,
		handle,
		tasks,
		registry,
		adrs,
	} as unknown as ProjectServices);
}, 120_000);

afterAll(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const OPEN = new Set([
	"draft",
	"backlog",
	"ready",
	"in_progress",
	"blocked",
	"review",
]);
const byId = () => new Map(cards.map((c) => [c.id, c]));

describe("fixture", () => {
	test("is the size of a real board and is deterministic", () => {
		expect(cards).toHaveLength(1300);
		expect(buildScaleBoard().map((c) => c.id + c.status + c.dependsOn)).toEqual(
			cards.map((c) => c.id + c.status + c.dependsOn),
		);
		expect(cards.filter((c) => c.type === "epic")).toHaveLength(44);
		expect(cards.filter((c) => c.dependsOn.length > 0).length).toBeGreaterThan(
			300,
		);
		expect(cards.filter((c) => OPEN.has(c.status)).length).toBeGreaterThan(40);
	});

	test("every generated card was loaded by the service", async () => {
		const page = await api.tasks.list({ project: PROJECT, limit: 1 });
		expect(page.total).toBe(1300);
	});
});

describe("tasks.list", () => {
	test("a slim item has no body and fits in a few hundred bytes", async () => {
		const page = await api.tasks.list({ project: PROJECT });
		expect(page.items).toHaveLength(100);
		const item = page.items[0] as unknown as Record<string, unknown>;
		expect(item).not.toHaveProperty("body");
		expect(item).not.toHaveProperty("criteria");
		expect(item).not.toHaveProperty("verification");
		const required = [
			"acceptance",
			"createdAt",
			"dependsOn",
			"id",
			"kind",
			"num",
			"ownsCount",
			"parent",
			"priority",
			"status",
			"title",
			"updatedAt",
		];
		const optional = [
			"afterExpansion",
			"agent",
			"checks",
			"closed",
			"labels",
			"outcome",
			"size",
			"stage",
		];
		for (const it of page.items)
			for (const key of Object.keys(it))
				expect([...required, ...optional]).toContain(key);
		for (const key of required) expect(item).toHaveProperty(key);
		for (const it of page.items)
			expect(JSON.stringify(it).length).toBeLessThan(600);
	});

	test("pages cover the board once, in id order, whatever the page size", async () => {
		for (const limit of [100, 333, 500]) {
			const seen: number[] = [];
			let cursor: string | undefined;
			let pages = 0;
			do {
				const page = await api.tasks.list({
					project: PROJECT,
					limit,
					...(cursor ? { cursor } : {}),
				});
				expect(page.total).toBe(1300);
				seen.push(...page.items.map((i) => i.num));
				cursor = page.nextCursor ?? undefined;
				pages++;
			} while (cursor);
			expect(pages).toBe(Math.ceil(1300 / limit));
			expect(seen).toEqual(Array.from({ length: 1300 }, (_, i) => i + 1));
		}
	});

	test("the last page has no cursor and a cursor past the end is empty", async () => {
		const last = await api.tasks.list({
			project: PROJECT,
			limit: 500,
			cursor: "800",
		});
		expect(last.items).toHaveLength(500);
		expect(last.nextCursor).toBeNull();
		const past = await api.tasks.list({ project: PROJECT, cursor: "1300" });
		expect(past).toEqual({ items: [], nextCursor: null, total: 1300 });
	});

	test("limit defaults to 100, caps at 500, and a bad cursor is refused", async () => {
		await expect(
			api.tasks.list({ project: PROJECT, limit: 501 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.tasks.list({ project: PROJECT, limit: 0 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.tasks.list({ project: PROJECT, cursor: "x1" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("filters match a brute-force count and compose", async () => {
		const all = async (
			filter: Parameters<typeof api.tasks.list>[0],
		): Promise<string[]> => {
			const out: string[] = [];
			let cursor: string | undefined;
			do {
				const page = await api.tasks.list({
					...filter,
					limit: 500,
					...(cursor ? { cursor } : {}),
				});
				out.push(...page.items.map((i) => i.id));
				cursor = page.nextCursor ?? undefined;
			} while (cursor);
			return out;
		};
		const expectIds = (pred: (c: ScaleCard) => boolean) =>
			cards.filter(pred).map((c) => c.id);

		expect(await all({ project: PROJECT, status: ["done"] })).toEqual(
			expectIds((c) => c.status === "done"),
		);
		expect(
			await all({
				project: PROJECT,
				status: ["in_progress", "blocked", "review"],
			}),
		).toEqual(
			expectIds((c) => ["in_progress", "blocked", "review"].includes(c.status)),
		);
		const epic = cards[0]?.id as string;
		expect(await all({ project: PROJECT, parent: epic })).toEqual(
			expectIds((c) => c.parent === epic),
		);
		expect(await all({ project: PROJECT, parent: null })).toEqual(
			expectIds((c) => c.parent === null),
		);
		expect(await all({ project: PROJECT, kind: "epic" })).toEqual(
			expectIds((c) => c.type === "epic"),
		);
		expect(
			await all({ project: PROJECT, kind: "spike", status: ["done"] }),
		).toEqual(expectIds((c) => c.type === "spike" && c.status === "done"));
		const word = "scheduler";
		expect(await all({ project: PROJECT, q: word })).toEqual(
			expectIds((c) => `${c.id} ${c.title}`.toLowerCase().includes(word)),
		);
		expect(await all({ project: PROJECT, q: "WIRE   cache" })).toEqual(
			expectIds((c) => {
				const hay = `${c.id} ${c.title}`.toLowerCase();
				return hay.includes("wire") && hay.includes("cache");
			}),
		);
		const page = await api.tasks.list({
			project: PROJECT,
			status: ["done"],
			limit: 7,
		});
		expect(page.total).toBe(cards.filter((c) => c.status === "done").length);
		expect(page.items).toHaveLength(7);
	});

	test("a slim row carries what the board needs of the card", async () => {
		const blocked = cards.find((c) => c.status === "blocked") as ScaleCard;
		const page = await api.tasks.list({
			project: PROJECT,
			cursor: String(blocked.n - 1),
			limit: 1,
		});
		const item = page.items[0];
		expect(item).not.toHaveProperty("closed");
		expect(item).toMatchObject({
			id: blocked.id,
			title: blocked.title,
			kind: blocked.type,
			status: "blocked",
			parent: blocked.parent,
			dependsOn: blocked.dependsOn,
			priority: blocked.priority,
			ownsCount: blocked.owns.length,
			acceptance: {
				done: blocked.criteria.filter((c) => c.done).length,
				total: blocked.criteria.length,
			},
			// one line: the first line of the reason
			outcome: blocked.blockedReason?.split("\n")[0],
		});
		const done = cards.find(
			(c) => c.status === "done" && c.n > 100,
		) as ScaleCard;
		const doneRow = (
			await api.tasks.list({
				project: PROJECT,
				cursor: String(done.n - 1),
				limit: 1,
			})
		).items[0];
		expect(doneRow?.closed).toMatch(/^\d{4}-\d\d-\d\dT/);
	});

	test("a page does not move when cards are added or edited around it", async () => {
		const first = await api.tasks.list({ project: PROJECT, limit: 100 });
		const created = await tasks.create({ title: "added while paging" });
		await tasks.edit("MFW-3", { title: "renamed while paging" });
		const second = await api.tasks.list({
			project: PROJECT,
			limit: 100,
			...(first.nextCursor ? { cursor: first.nextCursor } : {}),
		});
		expect(second.items.map((i) => i.num)).toEqual(
			Array.from({ length: 100 }, (_, i) => i + 101),
		);
		expect(second.total).toBe(1301);
		await tasks.remove(created.id);
		await tasks.edit("MFW-3", { title: cards[2]?.title as string });
	});
});

describe("tasks.get", () => {
	test("is the full document with its body", async () => {
		const card = cards[100] as ScaleCard;
		const got = await api.tasks.get({ project: PROJECT, id: card.id });
		expect(got?.body).toContain("## Context");
		expect(got?.body.length).toBeGreaterThan(4000);
		expect(got?.criteria).toHaveLength(card.criteria.length);
	});
});

// ---- rollup ---------------------------------------------------------------

type Counts = {
	done: number;
	working: number;
	ready: number;
	waiting: number;
	needsOwner: number;
	parked: number;
};
const zero = (): Counts => ({
	done: 0,
	working: 0,
	ready: 0,
	waiting: 0,
	needsOwner: 0,
	parked: 0,
});

/** The class of one card, by the rule in the rollup's contract. */
function classOf(c: ScaleCard, m: Map<string, ScaleCard>): keyof Counts {
	if (c.status === "done") return "done";
	if (c.status === "in_progress") return "working";
	if (c.status === "blocked" || c.status === "review") return "needsOwner";
	if (c.status === "ready") {
		const open = c.dependsOn.some((d) => {
			const t = m.get(d);
			return t && t.status !== "done" && t.status !== "archived";
		});
		return open ? "waiting" : "ready";
	}
	return "parked";
}

function descendants(rootId: string): ScaleCard[] {
	const out: ScaleCard[] = [];
	const stack = [rootId];
	while (stack.length > 0) {
		const id = stack.pop() as string;
		for (const c of cards) {
			// Archived cards are not counted anywhere in a rollup.
			if (c.parent === id && c.status !== "archived") {
				out.push(c);
				stack.push(c.id);
			}
		}
	}
	return out;
}

describe("tasks.rollup", () => {
	test("per epic: counts by class equal a brute-force count and sum to the total", async () => {
		const m = byId();
		const roll = await api.tasks.rollup({ project: PROJECT });
		expect(roll.scope).toBeNull();
		const epics = cards.filter(
			(c) =>
				c.parent === null &&
				c.status !== "archived" &&
				cards.some((k) => k.parent === c.id && k.status !== "archived"),
		);
		expect(roll.nodes.map((n) => n.id).sort()).toEqual(
			epics.map((e) => e.id).sort(),
		);
		for (const node of roll.nodes) {
			const kids = descendants(node.id);
			const want = zero();
			for (const k of kids) want[classOf(k, m)]++;
			expect(node.counts).toEqual(want);
			expect(node.total).toBe(kids.length);
			expect(Object.values(node.counts).reduce((a, b) => a + b, 0)).toBe(
				node.total,
			);
			expect(node.open).toBe(kids.filter((k) => OPEN.has(k.status)).length);
			expect(node.children).toBe(
				cards.filter((c) => c.parent === node.id && c.status !== "archived")
					.length,
			);
			expect(node.live).toBe(0);
		}
		// The childless top-level cards are counted together.
		const loose = cards.filter(
			(c) =>
				c.parent === null &&
				c.status !== "archived" &&
				!cards.some((k) => k.parent === c.id && k.status !== "archived"),
		);
		expect(roll.loose.total).toBe(loose.length);
		const wantLoose = zero();
		for (const l of loose) wantLoose[classOf(l, m)]++;
		expect(roll.loose.counts).toEqual(wantLoose);
	});

	test("under a parent: its groups, its own totals, and edges only between siblings", async () => {
		const m = byId();
		const epic = cards[0] as ScaleCard;
		const roll = await api.tasks.rollup({ project: PROJECT, parent: epic.id });
		expect(roll.scope?.id).toBe(epic.id);
		expect(roll.scope?.total).toBe(descendants(epic.id).length);
		const groups = cards.filter(
			(c) =>
				c.parent === epic.id &&
				c.status !== "archived" &&
				cards.some((k) => k.parent === c.id && k.status !== "archived"),
		);
		expect(roll.nodes.map((n) => n.id).sort()).toEqual(
			groups.map((g) => g.id).sort(),
		);
		for (const node of roll.nodes) {
			const want = zero();
			for (const k of descendants(node.id)) want[classOf(k, m)]++;
			expect(node.counts).toEqual(want);
		}
		// Brute-force edges: a dependency across two different children of the epic.
		const topOf = (c: ScaleCard): string | null => {
			let cur: ScaleCard | undefined = c;
			while (cur && cur.parent !== epic.id)
				cur = cur.parent ? m.get(cur.parent) : undefined;
			return cur ? cur.id : null;
		};
		const want = new Set<string>();
		for (const c of descendants(epic.id)) {
			for (const d of c.dependsOn) {
				const dep = m.get(d);
				if (dep?.status === "archived") continue; // archived cards carry no edge
				const a = dep ? topOf(dep) : null;
				const b = topOf(c);
				if (a && b && a !== b) want.add(`${a}>${b}`);
			}
		}
		expect(new Set(roll.edges.map((e) => `${e.from}>${e.to}`))).toEqual(want);
		expect(roll.edges.length).toBe(want.size);
	});

	test("an unknown parent rolls up the top level instead of failing", async () => {
		const roll = await api.tasks.rollup({ project: PROJECT, parent: "NOPE-1" });
		expect(roll.scope).toBeNull();
		expect(roll.nodes.length).toBeGreaterThan(0);
	});
});

// ---- now ------------------------------------------------------------------

describe("tasks.now", () => {
	test("is exactly the cards that are not done or archived", async () => {
		const now = await api.tasks.now({ project: PROJECT });
		const want = cards.filter((c) => OPEN.has(c.status)).map((c) => c.id);
		expect(now.items.map((i) => i.id)).toEqual(want);
		for (const item of now.items)
			expect(["done", "archived"]).not.toContain(item.status);
	});

	test("each open card lists the dependencies still holding it, and the edges agree", async () => {
		const m = byId();
		const now = await api.tasks.now({ project: PROJECT });
		const edges = new Set<string>();
		for (const item of now.items) {
			const card = m.get(item.id) as ScaleCard;
			const want = card.dependsOn.filter((d) => {
				const t = m.get(d);
				return t && t.status !== "done" && t.status !== "archived";
			});
			expect(item.waitingOn).toEqual(want);
			for (const w of want) edges.add(`${w}>${item.id}`);
		}
		expect(new Set(now.edges.map((e) => `${e.from}>${e.to}`))).toEqual(edges);
		expect(now.edges.length).toBe(edges.size);
		// A waiting dependency is itself on the list, so an edge never dangles.
		const ids = new Set(now.items.map((i) => i.id));
		for (const e of now.edges) {
			expect(ids.has(e.from)).toBe(true);
			expect(ids.has(e.to)).toBe(true);
		}
	});

	test("carries the live run of a card and none for the rest", async () => {
		const now = await api.tasks.now({ project: PROJECT });
		const withRun = now.items.filter((i) => i.run !== null);
		expect(withRun.map((i) => i.id)).toEqual([liveRun?.taskId as string]);
		expect(withRun[0]?.run).toMatchObject({
			id: liveRun?.id,
			state: "running",
			activity: "working",
		});
		expect(JSON.stringify(now)).not.toContain("## Context");
	});
});

// ---- search ---------------------------------------------------------------

describe("tasks.search", () => {
	test("an exact id comes first, then its number, then prefixes", async () => {
		const hits = await api.tasks.search({ project: PROJECT, q: "MFW-250" });
		expect(hits[0]?.id).toBe("MFW-250");
		const byNumber = await api.tasks.search({ project: PROJECT, q: "250" });
		expect(byNumber[0]?.id).toBe("MFW-250");
	});

	test("title prefix beats a word inside a title, which beats a substring", async () => {
		const target = cards[500] as ScaleCard;
		const prefix = target.title.slice(0, 12).toLowerCase();
		const hits = await api.tasks.search({ project: PROJECT, q: prefix });
		expect(hits.length).toBeGreaterThan(0);
		// every hit matches, and the best-scoring ones start with the text
		const starts = hits.filter((h) => h.title.toLowerCase().startsWith(prefix));
		const firstNonStart = hits.findIndex(
			(h) => !h.title.toLowerCase().startsWith(prefix),
		);
		if (firstNonStart >= 0) expect(starts.length).toBe(firstNonStart);
	});

	test("is capped at 20, with the path of ancestors and the status", async () => {
		const hits = await api.tasks.search({
			project: PROJECT,
			q: "the",
			limit: 20,
		});
		expect(hits).toHaveLength(20);
		await expect(
			api.tasks.search({ project: PROJECT, q: "the", limit: 21 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const m = byId();
		const nested = cards.find((c) => {
			const p = c.parent ? m.get(c.parent) : undefined;
			return !!p?.parent && c.status === "done";
		}) as ScaleCard;
		const out = await api.tasks.search({ project: PROJECT, q: nested.id });
		const hit = out.find((h) => h.id === nested.id);
		const group = m.get(nested.parent as string) as ScaleCard;
		const epic = m.get(group.parent as string) as ScaleCard;
		expect(hit?.path).toBe(`${epic.title} › ${group.title}`);
		expect(hit?.pathIds).toEqual([epic.id, group.id]);
		expect(hit?.status).toBe("done");
		expect(Object.keys(hit ?? {}).sort()).toEqual([
			"id",
			"path",
			"pathIds",
			"status",
			"title",
		]);
	});

	test("an empty or unmatched query finds nothing", async () => {
		expect(await api.tasks.search({ project: PROJECT, q: "zzzzzzzz" })).toEqual(
			[],
		);
		await expect(
			api.tasks.search({ project: PROJECT, q: "" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

// ---- adrs -----------------------------------------------------------------

describe("adrs.list", () => {
	test("pages without bodies, with a cap and a total", async () => {
		const adrs = new AdrService({
			boardDir: dir,
			stateDir: dir,
			taskKey: KEY,
			log: silentLogger(),
		});
		for (let i = 0; i < 130; i++) {
			await adrs.create({ title: `Decision ${i}`, body: "x".repeat(3000) });
		}
		const first = await api.adrs.list({ project: PROJECT });
		expect(first.total).toBe(130);
		expect(first.items).toHaveLength(50);
		expect(first.items[0]).not.toHaveProperty("body");
		expect(first.nextCursor).not.toBeNull();
		const seen: number[] = [];
		let cursor: string | undefined;
		do {
			const page = await api.adrs.list({
				project: PROJECT,
				limit: 60,
				...(cursor ? { cursor } : {}),
			});
			seen.push(...page.items.map((i) => i.num));
			cursor = page.nextCursor ?? undefined;
		} while (cursor);
		expect(seen).toEqual(Array.from({ length: 130 }, (_, i) => i + 1));
		await expect(
			api.adrs.list({ project: PROJECT, limit: 201 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const proposed = await api.adrs.list({
			project: PROJECT,
			status: "proposed",
			limit: 1,
		});
		expect(proposed.total).toBe(130);
		const one = await api.adrs.get({ project: PROJECT, id: "MFW-ADR-1" });
		expect(one.body.length).toBeGreaterThan(2000);
	}, 120_000);
});

// ---- flow.at --------------------------------------------------------------

describe("flow.at", () => {
	test("an unchanged tree is not resent", async () => {
		const t = new Date();
		const full = await api.flow.at({ project: PROJECT, t });
		expect(full.unchanged).toBe(false);
		expect(full.nodes.length).toBeGreaterThan(40);
		expect(full.etag).toMatch(/^[A-Za-z0-9_-]{16}$/);

		const again = await api.flow.at({
			project: PROJECT,
			t,
			ifNoneMatch: full.etag,
		});
		expect(again.unchanged).toBe(true);
		expect(again.nodes).toEqual([]);
		expect(again.etag).toBe(full.etag);
		expect(again.seq).toBe(full.seq);
		expect(superjson.stringify(again).length).toBeLessThan(400);

		// A different instant with the same content is still unchanged.
		const later = await api.flow.at({
			project: PROJECT,
			t: new Date(t.getTime() + 5_000),
			ifNoneMatch: full.etag,
		});
		expect(later.unchanged).toBe(true);
	});

	test("a changed tree is sent whole with a new etag", async () => {
		const t = new Date(Date.now() + 10_000);
		const before = await api.flow.at({ project: PROJECT, t });
		await handle.db.insert(runs).values({
			id: "run-flow-2",
			kind: "task",
			taskId: cards[300]?.id as string,
			label: "later",
			model: "sonnet",
			cwd: "/w",
			state: "running",
			startedAt: new Date(),
			relation: "fresh",
		});
		const after = await api.flow.at({
			project: PROJECT,
			t,
			ifNoneMatch: before.etag,
		});
		expect(after.unchanged).toBe(false);
		expect(after.etag).not.toBe(before.etag);
		expect(after.nodes.length).toBeGreaterThan(0);
	});

	test("flow.tree answers the same way", async () => {
		const full = await api.flow.tree({ project: PROJECT });
		const again = await api.flow.tree({
			project: PROJECT,
			ifNoneMatch: full.etag,
		});
		expect(again.unchanged).toBe(true);
		expect(again.nodes).toEqual([]);
	});
});

// ---- budgets --------------------------------------------------------------

describe("budgets on 1,300 cards", () => {
	/** The median of a handful of warm calls: one slow tick must not fail a run. */
	async function timed<T>(
		fn: () => Promise<T>,
	): Promise<{ ms: number; value: T }> {
		await fn();
		const samples: number[] = [];
		let value = await fn();
		for (let i = 0; i < 7; i++) {
			const t0 = performance.now();
			value = await fn();
			samples.push(performance.now() - t0);
		}
		samples.sort((a, b) => a - b);
		return { ms: samples[Math.floor(samples.length / 2)] as number, value };
	}

	test("a list page is under 50 ms and 100 KB", async () => {
		const { ms, value } = await timed(() =>
			api.tasks.list({ project: PROJECT }),
		);
		const bytes = Buffer.byteLength(superjson.stringify(value));
		console.log(`tasks.list page: ${ms.toFixed(1)} ms, ${bytes} bytes`);
		expect(ms).toBeLessThan(50);
		expect(bytes).toBeLessThan(100 * 1024);
	});

	test("the whole board slim is at least 20 times smaller than the full list", async () => {
		const value = await api.tasks.list({ project: PROJECT, limit: 500 });
		const slim =
			(Buffer.byteLength(superjson.stringify(value)) / value.items.length) *
			1300;
		const full = Buffer.byteLength(superjson.stringify(await tasks.list()));
		console.log(
			`whole board: slim ${Math.round(slim)} bytes, full ${full} bytes`,
		);
		expect(slim * 20).toBeLessThan(full);
	});

	test("rollup is under 100 ms", async () => {
		const { ms, value } = await timed(() =>
			api.tasks.rollup({ project: PROJECT }),
		);
		console.log(
			`tasks.rollup: ${ms.toFixed(1)} ms, ${Buffer.byteLength(superjson.stringify(value))} bytes`,
		);
		expect(ms).toBeLessThan(100);
	});

	test("now is under 50 ms", async () => {
		const { ms, value } = await timed(() =>
			api.tasks.now({ project: PROJECT }),
		);
		console.log(
			`tasks.now: ${ms.toFixed(1)} ms, ${Buffer.byteLength(superjson.stringify(value))} bytes, ${value.items.length} rows`,
		);
		expect(ms).toBeLessThan(50);
	});

	test("search is under 50 ms", async () => {
		const { ms } = await timed(() =>
			api.tasks.search({ project: PROJECT, q: "the cache" }),
		);
		console.log(`tasks.search: ${ms.toFixed(1)} ms`);
		expect(ms).toBeLessThan(50);
	});
});
