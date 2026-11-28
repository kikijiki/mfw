import { afterEach, describe, expect, test } from "bun:test";
import { rerouteRun } from "../src/reroute.ts";
import { pauseRun } from "../src/run-pause.ts";
import { type BrainFixture, brainFixture } from "./support/brain-fixture.ts";
import { STUB_BRAIN } from "./support/brain-spawn.ts";
import { OWNER } from "./support/owner.ts";

/**
 * The owner's Pause on a run holds its task too: until the owner resumes,
 * nothing starts a run on it by itself. Real engine, admission, supervisor,
 * lead actions and holds on a booted daemon; the agent CLI is the scripted fake.
 */

let fx: BrainFixture | undefined;
afterEach(async () => {
	await fx?.cleanup();
	fx = undefined;
});

const LIVE = ["starting", "running", "ended", "finalizing"];

async function running() {
	fx = await brainFixture({ brain: STUB_BRAIN });
	const f = fx;
	const task = await f.svc.tasks.create({
		title: "plain work",
		body: "x",
		status: "ready",
	});
	await f.plan("hang", "hang", "hang");
	const { runId } = await f.svc.engine.startTask(task.id);
	/** The stopped run is finalized and its task can be claimed again. */
	const settled = () =>
		f.until(
			async () => {
				const run = await f.svc.registry.get(runId);
				const t = await f.svc.tasks.get(task.id);
				return !LIVE.includes(run?.state ?? "") && !t?.claimedByGroupId;
			},
			{ timeoutMs: 60_000, what: "the stopped run to settle" },
		);
	const pause = () =>
		pauseRun(
			{
				registry: f.svc.registry,
				engine: f.svc.engine,
				actions: f.svc.brainRuntime.actions,
			},
			runId,
			OWNER,
		);
	const reasons = async () =>
		((await f.svc.brainRuntime.executor.holds())[task.id] ?? []).map(
			(h) => h.by,
		);
	const rows = async () =>
		(await f.svc.registry.list({ taskId: task.id })).length;
	const resume = async () => {
		let done = false;
		const out = rerouteRun(
			{
				handle: f.svc.handle,
				bus: f.svc.bus,
				registry: f.svc.registry,
				engine: f.svc.engine,
				holds: {
					executor: f.svc.brainRuntime.executor,
					budgets: f.svc.budgets,
				},
				wake: () => void f.svc.supervisor.pass(),
				settleMs: 30_000,
			},
			{ by: OWNER, runId, keepRoute: true },
		).finally(() => {
			done = true;
		});
		await f.until(async () => done, { timeoutMs: 60_000 });
		return out;
	};
	return { f, task, runId, settled, pause, reasons, rows, resume };
}

/** Every way mfw itself could start a run on the task, each refused. */
async function nothingStarts(d: Awaited<ReturnType<typeof running>>) {
	const { svc } = d.f;
	const before = await d.rows();
	const starts: Record<string, () => Promise<unknown>> = {
		scheduler: () => svc.engine.startTask(d.task.id),
		recovery: () => svc.engine.startRegressionRepair(d.task.id, "inc", "red"),
		"the lead's spawn": () =>
			svc.engine.startGroupRun({
				runId: `lead-${before}`,
				taskId: d.task.id,
				groupId: `lead-${before}`,
				groupKind: "single",
				role: "implement",
				workspace: { mode: "new" },
			}),
		"a re-plan from the lead's answer": () =>
			svc.engine.startPlan("a goal", { taskId: d.task.id }),
	};
	const outcomes: Record<string, string> = {};
	for (const [name, start] of Object.entries(starts))
		outcomes[name] = await start().then(
			() => "STARTED",
			(e: Error & { code?: string }) => e.code ?? e.name,
		);
	expect(outcomes).toEqual({
		scheduler: "task_paused",
		recovery: "task_paused",
		"the lead's spawn": "task_paused",
		"a re-plan from the lead's answer": "task_paused",
	});
	expect(await d.rows()).toBe(before);
	const check = (tool: string, args: object) =>
		svc.brainRuntime.actions.check(tool, { ...args, rationale: "go" });
	expect(
		await check("spawn", { taskId: d.task.id, role: "implement" }),
	).toMatchObject({ ok: false, rejection: { code: "task_paused" } });
	expect(await check("resume", { taskIds: [d.task.id] })).toMatchObject({
		ok: false,
		rejection: { code: "owner_paused" },
	});
}

describe("the owner's Pause on a run", () => {
	test("holds the task: nothing starts a run on it, restart included", async () => {
		const d = await running();
		await d.pause();
		await d.settled();
		expect(await d.reasons()).toEqual(["human"]);
		await nothingStarts(d);
		await d.f.restart();
		expect(await d.reasons()).toEqual(["human"]);
		await nothingStarts(d);
	}, 120_000);

	test("a run prepared before the pause does not launch after it", async () => {
		fx = await brainFixture({ brain: STUB_BRAIN });
		const { svc } = fx;
		const task = await svc.tasks.create({
			title: "t",
			body: "x",
			status: "ready",
		});
		const prepared = await svc.engine.prepareTaskRun(task.id);
		await svc.brainRuntime.actions.holdAsHuman({
			by: OWNER,
			taskIds: [task.id],
			paused: true,
		});
		await expect(svc.engine.launchPreparedRun(prepared)).rejects.toMatchObject({
			code: "task_paused",
		});
		expect(await fx.argv()).toEqual([]);
	}, 90_000);

	test("Resume on the run lifts the owner's hold alone, and names what is left", async () => {
		const d = await running();
		await d.pause();
		await d.settled();
		await d.f.svc.brainRuntime.executor.addHolds([d.task.id], "x", "a");
		// The lead's own pause as well.
		await (
			d.f.svc.brainRuntime.executor as unknown as {
				pauseResume(row: object, args: object): Promise<unknown>;
			}
		).pauseResume({ tool: "pause", id: "a1" }, { taskIds: [d.task.id] });
		await d.f.restart();
		const out = await d.resume();
		expect(out.stillHeld).toEqual(["pause"]);
		expect(await d.reasons()).toEqual(["pause"]);
		expect((await d.f.svc.registry.get(out.runId))?.state).toBe("running");
	}, 150_000);

	test("Resume on the task lifts the owner's hold, and mfw's own start goes on", async () => {
		const d = await running();
		await d.pause();
		await d.settled();
		await d.f.svc.brainRuntime.actions.holdAsHuman({
			by: OWNER,
			taskIds: [d.task.id],
			paused: false,
		});
		expect(await d.reasons()).toEqual([]);
		const next = await d.f.svc.engine.startTask(d.task.id);
		expect((await d.f.svc.registry.get(next.runId))?.state).toBe("running");
	}, 120_000);

	test("Stop is as it was: it holds nothing", async () => {
		const d = await running();
		await d.f.svc.engine.stop(d.runId);
		await d.settled();
		expect(await d.reasons()).toEqual([]);
	}, 120_000);

	test("a pause whose stop is refused writes nothing", async () => {
		const d = await running();
		const engine = d.f.svc.engine as unknown as {
			deps: { assertStoppable?: (id: string) => Promise<void> };
		};
		engine.deps.assertStoppable = async () => {
			throw new Error("approved and waiting to land");
		};
		await expect(d.pause()).rejects.toThrow("waiting to land");
		expect(await d.reasons()).toEqual([]);
		expect((await d.f.svc.registry.get(d.runId))?.state).toBe("running");
		engine.deps.assertStoppable = undefined;
	}, 90_000);
});
