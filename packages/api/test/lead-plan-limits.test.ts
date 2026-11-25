import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBoardConfig } from "@mfw/daemon/default-board-config";
import type { InboxItem } from "@mfw/daemon/inbox";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { events, runs } from "@mfw/db/schema";
import { makeTasks } from "../../daemon/test/fixtures/board.ts";
import {
	buildScaleBoard,
	type ScaleCard,
	writeScaleBoard,
} from "../../daemon/test/fixtures/scale-board.ts";
import { createCaller } from "../src/root.ts";

/**
 * A task title is user-controlled and `tasks.create` accepts any length. No
 * procedure whose output schema caps a string may answer 500 for it.
 */

const KEY = "MFW";
const LONG = `${"Long title ".repeat(60)}end`; // ~ 600+ characters
const cleanups: (() => Promise<void>)[] = [];
let api: ReturnType<typeof createCaller>;
let epicId: string;
let leafId: string;
let neighbourId: string;
let landedId: string;

beforeAll(async () => {
	const dir = await mkdtemp(join(tmpdir(), "mfw-plan-long-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	const handle: ProjectDbHandle = await openProjectDb(dir);
	cleanups.push(async () => handle.close());
	await ensureBoardConfig(dir, KEY);
	const cards = buildScaleBoard({ cards: 120, epics: 3, groups: 6 });
	const free = cards.filter((c) => c.status === "ready" && c.n > 20);
	const pick = (c: ScaleCard | undefined) => c as ScaleCard;
	const epic = pick(cards.find((c) => c.type === "epic" && c.n === 1));
	const leaf = pick(free[0]);
	const neighbour = pick(free[1]);
	const landed = pick(cards.find((c) => c.status === "done"));
	epic.title = `${LONG} epic`;
	leaf.title = `${LONG} leaf`;
	leaf.parent = epic.id;
	neighbour.title = `${LONG} neighbour`;
	neighbour.dependsOn = [leaf.id];
	landed.title = `${LONG} landed`;
	epicId = epic.id;
	leafId = leaf.id;
	neighbourId = neighbour.id;
	landedId = landed.id;
	await writeScaleBoard(dir, cards);
	const tasks = await makeTasks(handle, new EventBus(), dir, KEY);
	const { RunRegistry } = await import("@mfw/daemon/run-registry");
	const registry = new RunRegistry({
		handle,
		bus: new EventBus(),
		runsDir: join(dir, "runs"),
	});
	await handle.db.insert(runs).values({
		id: "run-1",
		kind: "task",
		taskId: leaf.id,
		label: LONG,
		model: "sonnet",
		cwd: "/w",
		state: "running",
		activity: "working",
		startedAt: new Date(),
		relation: "fresh",
	});
	await handle.db.insert(events).values({
		ts: new Date(),
		type: "merge.completed",
		taskId: landed.id,
		runId: "R-landed",
		payload: { sha: "abc123" },
	});
	const item: InboxItem = {
		id: "decision:1",
		project: "demo",
		kind: "brain_decision",
		severity: "attention",
		attention: "act",
		title: LONG,
		detail: LONG.repeat(10),
		taskId: leaf.id,
		ref: `task:${leaf.id}`,
		ts: 1,
	};
	const svc = {
		name: "demo",
		handle,
		tasks,
		registry,
		inbox: { list: async () => [item] },
		budgets: { list: async () => [] },
		brainRuntime: {
			view: async () => ({ enabled: false, session: null }),
			chat: { view: async () => ({ pending: 0 }) },
			directions: { list: async () => [] },
		},
		events: { latestSeq: async () => 1 },
	} as unknown as ProjectServices;
	api = createCaller({
		orchestrator: {
			list: () => [svc],
			get: () => svc,
		} as unknown as Orchestrator,
	});
}, 120_000);

afterAll(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const fits = (s: string) => s.length <= 400;

describe("a 600-character title never answers 500", () => {
	test("lead.plan, now lens", async () => {
		const p = await api.lead.plan({ project: "demo", limit: 200 });
		const n = p.nodes.find((x) => x.id === leafId);
		expect(n?.title.length).toBe(400);
		expect(n?.title.endsWith("…")).toBe(true);
		expect(p.nodes.every((x) => fits(x.title))).toBe(true);
	});
	test("lead.plan, epics lens and drill-in (epic title, goal and span)", async () => {
		const top = await api.lead.plan({ project: "demo", lens: "epics" });
		expect(top.nodes.find((x) => x.id === epicId)?.title.length).toBe(400);
		const inside = await api.lead.plan({
			project: "demo",
			lens: "epics",
			focus: epicId,
		});
		expect(inside.scope?.title.length).toBe(400);
		expect(inside.goal.title.length).toBe(400);
		expect(inside.title?.text.length).toBe(400);
		const deeper = await api.lead.plan({
			project: "demo",
			lens: "epics",
			focus: leafId,
		});
		expect(deeper.place.every((x) => fits(x.title))).toBe(true);
		expect(deeper.place.at(-1)?.title.length).toBe(400);
	});
	test("lead.plan, around a neighbour of the long card", async () => {
		const p = await api.lead.plan({ project: "demo", around: neighbourId });
		expect(p.nodes.map((x) => x.id)).toContain(leafId);
		expect(p.nodes.every((x) => fits(x.title))).toBe(true);
		const q = await api.lead.plan({ project: "demo", around: leafId });
		expect(q.place.at(-1)?.title.length).toBe(400);
	});
	test("lead.glance quotes titles, the note and the areas", async () => {
		const g = await api.lead.glance({ project: "demo" });
		expect(g.narration.spans.every((s) => fits(s.text))).toBe(true);
		expect(g.note ? fits(g.note.title) : true).toBe(true);
		expect(g.note ? g.note.detail.length <= 2000 : true).toBe(true);
		expect(landedId.length).toBeGreaterThan(0);
	});
	test("tasks.rollup, now, search and list", async () => {
		const r = await api.tasks.rollup({ project: "demo" });
		expect(r.nodes.some((n) => n.id === epicId)).toBe(true);
		const now = await api.tasks.now({ project: "demo" });
		expect(now.items.some((i) => i.id === leafId)).toBe(true);
		const hits = await api.tasks.search({ project: "demo", q: "Long title" });
		expect(hits.length).toBeGreaterThan(0);
		const page = await api.tasks.list({ project: "demo", limit: 500 });
		expect(page.items.some((i) => i.id === leafId)).toBe(true);
	});
});
