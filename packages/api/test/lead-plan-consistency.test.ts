import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBoardConfig } from "@mfw/daemon/default-board-config";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import type { TaskService } from "@mfw/daemon/task-service";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { makeTasks } from "../../daemon/test/fixtures/board.ts";
import {
	buildScaleBoard,
	type ScaleCard,
	writeScaleBoard,
} from "../../daemon/test/fixtures/scale-board.ts";
import { createCaller } from "../src/root.ts";

/**
 * Readers must see a complete board while the index reloads: cards are
 * created by file writes (as an editor or `git pull` does) and the store
 * refreshes in between, while plan / rollup / now are read in a loop.
 */

const KEY = "MFW";
const BASE = 300;
/** Cards the rollup counts in the starting board: archived ones are not counted. */
const COUNTED = buildScaleBoard({ cards: BASE, epics: 3, groups: 10 }).filter(
	(c) => c.status !== "archived",
).length;
const cleanups: (() => Promise<void>)[] = [];
let dir: string;
let tasks: TaskService;
let api: ReturnType<typeof createCaller>;
let handle: ProjectDbHandle;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "mfw-plan-live-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	handle = await openProjectDb(dir);
	cleanups.push(async () => handle.close());
	await ensureBoardConfig(dir, KEY);
	await writeScaleBoard(
		dir,
		buildScaleBoard({ cards: BASE, epics: 3, groups: 10 }),
	);
	tasks = await makeTasks(handle, new EventBus(), dir, KEY);
	const { RunRegistry } = await import("@mfw/daemon/run-registry");
	const registry = new RunRegistry({
		handle,
		bus: new EventBus(),
		runsDir: join(dir, "runs"),
	});
	const svc = {
		name: "demo",
		handle,
		tasks,
		registry,
		inbox: { list: async () => [] },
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

describe("reading while the board reloads", () => {
	test("zero not-found and always a complete board", async () => {
		const added: ScaleCard[] = [];
		const template = buildScaleBoard({
			cards: BASE + 40,
			epics: 3,
			groups: 10,
		});
		const extra = template.slice(BASE);
		let writing = true;
		const writer = (async () => {
			for (const card of extra) {
				await writeScaleBoard(dir, [card]);
				added.push(card);
				await tasks.refresh();
			}
			writing = false;
		})();
		const problems: string[] = [];
		let reads = 0;
		const reader = (async () => {
			while (writing) {
				reads++;
				const size = tasks.store.list().length;
				if (size < BASE) problems.push(`index held ${size} cards`);
				try {
					const around = await api.lead.plan({
						project: "demo",
						around: "MFW-21",
					});
					if (around.nodes[0]?.id !== "MFW-21")
						problems.push("around lost the card");
					const roll = await tasks.rollup();
					const seen =
						roll.loose.total + roll.nodes.reduce((s, n) => s + 1 + n.total, 0);
					if (seen < COUNTED) problems.push(`rollup saw ${seen} cards`);
					const now = await tasks.nowSet();
					if (now.items.length === 0) problems.push("now was empty");
				} catch (e) {
					problems.push(String((e as Error).message));
				}
				await new Promise((r) => setTimeout(r, 0));
			}
		})();
		await Promise.all([writer, reader]);
		expect(reads).toBeGreaterThan(5);
		expect(problems).toEqual([]);
		expect(tasks.store.list()).toHaveLength(BASE + extra.length);
	}, 120_000);
});
