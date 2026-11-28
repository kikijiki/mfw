import { afterEach, describe, expect, test } from "bun:test";
import { runs } from "@mfw/db/schema";
import { recordRunUsage } from "@mfw/db/spend";
import { type BrainFixture, brainFixture } from "./support/brain-fixture.ts";
import { STUB_BRAIN } from "./support/brain-spawn.ts";
import { OWNER } from "./support/owner.ts";

/**
 * What can start on an agent account whose spending limit is reached, on a
 * booted daemon: nothing starts by itself, and a run the owner starts needs
 * the owner's confirmation. Real engine, admission, routing, holds and budget
 * service; the agent CLI is the scripted fake.
 */

let fx: BrainFixture | undefined;
afterEach(async () => {
	await fx?.cleanup();
	fx = undefined;
});

async function daemon() {
	fx = await brainFixture({
		brain: STUB_BRAIN,
		project: {
			budgets: {
				agents: { "claude-cli": { window: "day", limitUsd: 50 } },
			},
		},
	});
	const { svc } = fx;
	const task = await svc.tasks.create({
		title: "plain work",
		body: "x",
		status: "ready",
	});
	/** Three finished runs, none at its own share, 50 together. */
	const exhaust = async () => {
		for (const [runId, costUsd] of [
			["a", 20],
			["b", 20],
			["c", 10],
		] as const)
			await recordRunUsage(svc.handle.db, {
				runId,
				accountKey: "claude-cli",
				usage: { costUsd },
				ts: new Date(),
			});
		await svc.budgets.evaluate();
	};
	const rows = async () => (await svc.handle.db.select().from(runs)).length;
	return { svc, task, exhaust, rows, fx };
}

describe("an agent budget at its limit", () => {
	test("the owner's Run asks first: refused unconfirmed with nothing written, started once confirmed and not held", async () => {
		const d = await daemon();
		await d.exhaust();
		await d.fx.plan("hang");
		await expect(
			d.svc.engine.startTask(d.task.id, { by: OWNER }),
		).rejects.toMatchObject({
			name: "OverBudgetError",
			message: "This budget is over its limit.",
		});
		expect(await d.rows()).toBe(0);
		expect((await d.svc.tasks.get(d.task.id))?.status).toBe("ready");

		const { runId } = await d.svc.engine.startTask(d.task.id, {
			by: OWNER,
			overBudget: true,
		});
		await d.svc.budgets.evaluate();
		const [shared] = (await d.svc.budgets.pauses()).filter(
			(p) => p.target === "shared" && p.status === "open",
		);
		expect(shared?.runIds).not.toContain(runId);
		expect(shared?.exempt).toContain(runId);
	}, 60_000);

	test("plan, import, action and session starts ask the owner the same way", async () => {
		const d = await daemon();
		await d.exhaust();
		const owner = { by: OWNER };
		for (const start of [
			() => d.svc.engine.startPlan("a goal", owner),
			() => d.svc.engine.startImport(owner),
			() => d.svc.engine.startAction("do it", owner),
			() => d.svc.engine.startSession("help", owner),
		])
			await expect(start()).rejects.toMatchObject({
				name: "OverBudgetError",
			});
		expect(await d.rows()).toBe(0);
		await d.fx.plan("hang");
		const { runId } = await d.svc.engine.startAction("do it", {
			by: OWNER,
			overBudget: true,
		});
		expect(await d.svc.registry.get(runId)).not.toBeNull();
	}, 60_000);

	test("nothing starts by itself: the lead's, a trigger's and the recovery's starts are refused", async () => {
		const d = await daemon();
		await d.exhaust();
		for (const start of [
			// the lead's plan and import actions, and a clarified re-plan
			() => d.svc.engine.startPlan("a goal"),
			() => d.svc.engine.startImport({ originRef: "brain:1" }),
			// a trigger's action
			() => d.svc.engine.startAction("do it", { originRef: "trigger:t" }),
			// red-main recovery
			() => d.svc.engine.startRegressionRepair(d.task.id, "inc-1", "red"),
			// the scheduler
			() => d.svc.engine.startTask(d.task.id),
			// a confirmation means nothing from anyone but the owner
			() =>
				d.svc.engine.startAction("do it", {
					originRef: "trigger:t",
					overBudget: true,
				}),
		])
			await expect(start()).rejects.toThrow();
		expect(await d.rows()).toBe(0);
	}, 60_000);

	test("a recovery run waits while its task has a run pause", async () => {
		const d = await daemon();
		await recordRunUsage(d.svc.handle.db, {
			runId: "used-share",
			accountKey: "claude-cli",
			taskId: d.task.id,
			usage: { costUsd: 30 },
			ts: new Date(),
		});
		await d.svc.budgets.evaluate();
		await expect(
			d.svc.engine.startRegressionRepair(d.task.id, "inc-1", "red"),
		).rejects.toMatchObject({ code: "budget_exhausted" });
		expect(await d.rows()).toBe(0);
	}, 60_000);

	// The note of a finished run's own cap says: "Your own Run button still can."
	test("the owner's Run starts a task that has a run pause; mfw's own start of it waits", async () => {
		const d = await daemon();
		await recordRunUsage(d.svc.handle.db, {
			runId: "used-share",
			accountKey: "claude-cli",
			taskId: d.task.id,
			usage: { costUsd: 30 },
			ts: new Date(),
		});
		await d.svc.budgets.evaluate();
		await expect(d.svc.engine.startTask(d.task.id)).rejects.toThrow();
		expect(await d.rows()).toBe(0);
		await d.fx.plan("hang");
		const { runId } = await d.svc.engine.startTask(d.task.id, {
			by: OWNER,
		});
		expect((await d.svc.registry.get(runId))?.state).toBe("running");
	}, 60_000);

	test("under the limit, nobody is asked anything", async () => {
		const d = await daemon();
		await d.fx.plan("hang", "hang");
		await d.svc.engine.startTask(d.task.id, { by: OWNER });
		await d.svc.engine.startAction("do it", { by: OWNER });
		expect(await d.rows()).toBe(2);
	}, 60_000);
});
