import { afterEach, describe, expect, test } from "bun:test";
import { boot } from "@mfw/daemon/boot";
import { silentLogger } from "@mfw/daemon/log";
import type { Orchestrator } from "@mfw/daemon/services";
import { ulid } from "@mfw/db/ids";
import { openTurn, STUB_BRAIN } from "../../daemon/test/support/brain-spawn.ts";
import {
	cleanDirs,
	repo,
	temp,
} from "../../daemon/test/support/legacy-upgrade.ts";
import { createCaller } from "../src/root.ts";
import type { Context } from "../src/trpc.ts";

/**
 * A run mfw holds for the owner is not an agent at work: no sentence, count or
 * face says it is. An ordinary live run beside it is still counted.
 */

const running: Orchestrator[] = [];
afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await cleanDirs();
});

async function desk(shapes: ("held" | "own")[], opts: { lead?: boolean } = {}) {
	const root = await repo();
	const o = await boot({
		projects: [
			{ name: "desk", root, ...(opts.lead ? { brain: STUB_BRAIN } : {}) },
		],
		mfwHome: await temp("mfw-count-home-"),
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" },
	});
	running.push(o);
	const svc = o.get("desk");
	const made: { runId: string; taskId: string }[] = [];
	for (const [i, shape] of shapes.entries()) {
		const task = await svc.tasks.create({
			title: `card ${i}`,
			status: "ready",
			createdBy: "human",
		});
		const runId = ulid();
		await svc.registry.create({
			id: runId,
			kind: "task",
			taskId: task.id,
			label: shape,
			model: "sonnet",
			cwd: root,
			executionTarget: "ssh",
			// A held one is recorded for another binding, as in an older copy.
			targetProjectId: shape === "held" ? "another-binding" : svc.projectRef,
		});
		await svc.registry.transition(runId, "running");
		made.push({ runId, taskId: task.id });
	}
	const caller = createCaller({
		orchestrator: o,
		principal: { kind: "owner", id: "o1", sessionId: "s1" },
	} as unknown as Context);
	return { o, svc, caller, made };
}

/** Every count and sentence a screen shows of agents at work. */
async function said(d: Awaited<ReturnType<typeof desk>>) {
	const glance = await d.caller.lead.glance({ project: "desk" });
	const plan = await d.caller.lead.plan({ project: "desk" });
	const first = d.made[0] as { taskId: string };
	const task = await d.caller.lead.task({ project: "desk", id: first.taskId });
	const [summary] = await d.caller.projects.summary();
	const now = await d.caller.tasks.now({ project: "desk" });
	const fleet = await d.caller.fleet.summary();
	const tree = await d.caller.flow.tree({ project: "desk" });
	const flowLive = await d.caller.flow.live({ project: "desk" });
	const [health] = (await d.caller.system.health()).projects;
	const all = await d.caller.runs.listAll();
	return {
		flowRollups: tree.nodes
			.filter((n) => n.kind === "task")
			.reduce((sum, n) => sum + (n.rollup?.live ?? 0), 0),
		flowLive: flowLive.nodes.flatMap((n) => (n.run ? [n.ref] : [])),
		health: health?.runs.active,
		healthRunning: health?.runs.byState.running ?? 0,
		all: all.map((r) => r.id),
		narration: glance.narration.spans.map((s) => s.text).join(""),
		working: glance.counts.working,
		liveRuns: glance.presence.liveRuns,
		active: (await d.caller.runs.active()).map((r) => r.runId),
		sessions: summary?.sessions.live,
		planLive: JSON.stringify(plan).includes('"live"'),
		taskLine: task.line?.text ?? "",
		owner: task.task.owner?.runId ?? null,
		nowRuns: now.items.filter((i) => i.run !== null).length,
		fleet: fleet.liveRuns,
	};
}

describe("a held run is not counted as an agent at work", () => {
	test("alone: nothing anywhere says an agent is working", async () => {
		const d = await desk(["held"]);
		expect((await d.svc.inbox.list()).map((i) => i.runId)).toContain(
			d.made[0]?.runId,
		);

		const seen = await said(d);

		expect(seen.narration).not.toMatch(/at work|working on/);
		expect(seen.taskLine).not.toContain("at work");
		expect({ ...seen, narration: "", taskLine: "" }).toEqual({
			narration: "",
			taskLine: "",
			owner: null,
			working: 0,
			liveRuns: 0,
			active: [],
			sessions: 0,
			planLive: false,
			nowRuns: 0,
			fleet: 0,
			flowRollups: 0,
			flowLive: [],
			health: 0,
			healthRunning: 0,
			all: [],
		});
	}, 60_000);

	test("beside an ordinary run: that one is counted, the held one is not", async () => {
		const d = await desk(["own", "held"]);
		const own = d.made[0]?.runId as string;

		const seen = await said(d);

		expect(seen.narration).toContain("One agent is at work");
		expect(seen.taskLine).toContain("at work");
		expect({ ...seen, narration: "", taskLine: "" }).toEqual({
			narration: "",
			taskLine: "",
			owner: own,
			working: 1,
			liveRuns: 1,
			active: [own],
			sessions: 1,
			planLive: true,
			nowRuns: 1,
			fleet: 1,
			flowRollups: 1,
			flowLive: [`run:${own}`],
			health: 1,
			healthRunning: 1,
			all: [own],
		});
	}, 60_000);
});

describe("the lead is not told a held run is at work", () => {
	interface Told {
		runs: { id: string; heldForTheOwner?: string }[];
	}
	const read = (
		d: Awaited<ReturnType<typeof desk>>,
		tool: string,
		args: object = {},
	) => d.svc.brainRuntime.reads.read(tool, args);

	/** The runs the wake digest lists as live, as the runtime builds it. */
	async function digestLive(d: Awaited<ReturnType<typeof desk>>) {
		await openTurn(d.svc);
		const runtime = d.svc.brainRuntime as unknown as {
			currentSession(): Promise<unknown>;
			deps: { config(): unknown };
			digestInput(p: object): Promise<{ live: { runId: string }[] }>;
			hasWork(): Promise<boolean>;
		};
		const input = await runtime.digestInput({
			session: await runtime.currentSession(),
			wakeClass: "human",
			turnSeq: 1,
			resumed: false,
			eventsFrom: 0,
			eventsTo: 0,
			lastTurnAt: null,
			now: Date.now(),
			cfg: runtime.deps.config(),
		});
		return {
			live: input.live.map((r) => r.runId),
			hasWork: await runtime.hasWork(),
		};
	}

	test("its digest, its live runs and its capacity leave it out, and its history says it is held", async () => {
		const d = await desk(["own", "held"], { lead: true });
		const [own, held] = d.made.map((m) => m.runId) as [string, string];

		expect((await digestLive(d)).live).toEqual([own]);
		expect(
			((await read(d, "runs", { filter: { live: true } })) as Told).runs.map(
				(r) => r.id,
			),
		).toEqual([own]);
		const capacity = (await read(d, "capacity")) as {
			liveWorkerRuns: number;
			heldForTheOwner: number;
		};
		// It is not working, and it still takes a place among the runs.
		expect([capacity.liveWorkerRuns, capacity.heldForTheOwner]).toEqual([1, 1]);
		const history = (await read(d, "runs")) as Told;
		expect(
			history.runs.map((r) => [r.id, r.heldForTheOwner !== undefined]),
		).toEqual([
			[held, true],
			[own, false],
		]);
		const card = (await read(d, "task", {
			id: d.made[1]?.taskId as string,
		})) as Told;
		const marked = card.runs.filter((r) => r.heldForTheOwner !== undefined);
		expect(marked.map((r) => r.id)).toEqual([held]);
		expect(marked[0]?.heldForTheOwner).toContain("not at work");
	}, 60_000);

	test("alone, it is no work to wake the lead for", async () => {
		const d = await desk(["held"], { lead: true });
		for (const card of await d.svc.tasks.list())
			await d.svc.tasks.move(card.id, "backlog", "scheduler").catch(() => {});

		expect(await digestLive(d)).toEqual({ live: [], hasWork: false });
	}, 60_000);
});
