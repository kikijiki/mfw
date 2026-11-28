import { afterEach, describe, expect, test } from "bun:test";
import { runs } from "@mfw/db/schema";
import { recordBrainUsage, recordRunUsage } from "@mfw/db/spend";
import { mutateConfig, type StoredBudgets } from "../src/config.ts";
import { rerouteRun } from "../src/reroute.ts";
import { REVIEW_NOT_RUN_SPENDING } from "../src/review-verdict.ts";
import { type BrainFixture, brainFixture } from "./support/brain-fixture.ts";
import { STUB_BRAIN } from "./support/brain-spawn.ts";
import { OWNER } from "./support/owner.ts";

/**
 * Two things that must hold on a booted daemon: the lead's holds are separate
 * reasons (answering a budget note never lifts the owner's own pause), and
 * every start asks the budget service itself, so no other hold on the account
 * can hide a reached limit. Real engine, admission, routing, holds, lead
 * runtime and budget service; the agent CLI is the scripted fake.
 */

let fx: BrainFixture | undefined;
afterEach(async () => {
	await fx?.cleanup();
	fx = undefined;
});

async function daemon(budgets: StoredBudgets) {
	fx = await brainFixture({
		brain: STUB_BRAIN,
		// An independent reviewer, so a refused review is refused by the limit.
		project: { budgets, reviewModel: "opus" },
	});
	const f = fx;
	// A raise rewrites the owner's setting, so the project is in the config file.
	await mutateConfig(f.home, (config) => {
		config.projects.push({ name: "brainy", root: f.root, budgets });
	});
	const task = await f.svc.tasks.create({
		title: "plain work",
		body: "x",
		status: "ready",
	});
	/** Three finished runs, none at its own share, 50 together; nothing evaluates. */
	const spend = async () => {
		for (const [runId, costUsd] of [
			["a", 20],
			["b", 20],
			["c", 10],
		] as const)
			await recordRunUsage(f.svc.handle.db, {
				runId,
				accountKey: "claude-cli",
				usage: { costUsd },
				ts: new Date(),
			});
	};
	const rows = async () => (await f.svc.handle.db.select().from(runs)).length;
	return { task, spend, rows, fx: f };
}

const agentBudget = (window: string): StoredBudgets => ({
	agents: { "claude-cli": { window, limitUsd: 50 } },
});

describe("B1: answering a lead-budget note keeps the owner's own pause", () => {
	const LEAD: StoredBudgets = { brain: { window: "day", limitUsd: 10 } };

	for (const order of ["before the budget trips", "after it trips"] as const)
		for (const action of ["raise", "continue_once"] as const)
			test(`owner pauses ${order}, then answers ${action}: still paused, restart included`, async () => {
				const d = await daemon(LEAD);
				const lead = () => d.fx.svc.brainRuntime;
				const state = async () => (await lead().tick()).state;
				const trip = async () => {
					const session = await lead().currentSession();
					if (!session) throw new Error("no lead session");
					await recordBrainUsage(d.fx.svc.handle.db, {
						runId: "turn-1",
						accountKey: "claude-cli",
						brainSessionId: session.id,
						cumulative: { costUsd: 12 },
						previous: null,
						ts: new Date(),
					});
					await d.fx.svc.budgets.evaluate();
				};
				if (order === "before the budget trips") {
					await lead().setPaused(true);
					await trip();
				} else {
					await trip();
					await lead().setPaused(true);
				}
				const [pause] = (await d.fx.svc.budgets.pauses()).filter(
					(p) => p.status === "open" && p.target === "shared",
				);
				if (!pause) throw new Error("the lead's budget did not pause");
				await d.fx.restart();
				await d.fx.svc.budgets.resolvePause({
					by: OWNER,
					pauseId: pause.id,
					action,
					...(action === "raise" ? { amount: 100 } : {}),
				});
				await d.fx.svc.budgets.evaluate();
				expect(await state()).toBe("paused");
				expect((await lead().view()).session?.status).toBe("paused");
				await d.fx.restart();
				await d.fx.svc.budgets.evaluate();
				expect(await state()).toBe("paused");
			}, 90_000);

	test("a lead pause that lapses leaves the owner's pause in force", async () => {
		const d = await daemon(LEAD);
		const lead = () => d.fx.svc.brainRuntime;
		const session = await lead().currentSession();
		if (!session) throw new Error("no lead session");
		await recordBrainUsage(d.fx.svc.handle.db, {
			runId: "turn-1",
			accountKey: "claude-cli",
			brainSessionId: session.id,
			cumulative: { costUsd: 12 },
			previous: null,
			ts: new Date(),
		});
		await d.fx.svc.budgets.evaluate();
		await lead().setPaused(true);
		// The owner's setting moves past the spend: the crossing lapses.
		await d.fx.svc.budgets.set({
			by: OWNER,
			scope: "project",
			kind: "brain",
			key: "brain",
			entry: { window: "day", limitUsd: 500 },
		});
		expect(
			(await d.fx.svc.budgets.pauses()).filter((p) => p.status === "open"),
		).toEqual([]);
		expect((await lead().tick()).state).toBe("paused");
	}, 90_000);
});

describe("every start goes through the chokepoint", () => {
	test("a review over the limit is not run, says so, and approves nothing", async () => {
		const d = await daemon(agentBudget("day"));
		const { runId } = await (async () => {
			await d.fx.plan("hang");
			return d.fx.svc.engine.startTask(d.task.id);
		})();
		await d.spend();
		const asked = (await d.fx.argv()).length;
		const rowsBefore = await d.rows();
		const result = await d.fx.svc.brain.critic({
			runId,
			taskId: d.task.id,
			workspacePath: d.fx.root,
			branch: "main",
			baseSha: null,
			verify: null,
			report: null,
		});
		expect(result).toMatchObject({
			status: "failed",
			reason: REVIEW_NOT_RUN_SPENDING,
			cause: "spending_limit",
		});
		expect(result.verdict).toBeUndefined();
		expect(result.accepted).toBeUndefined();
		// No reviewer run, no model call.
		expect(await d.rows()).toBe(rowsBefore);
		expect((await d.fx.argv()).length).toBe(asked);
		const diagnosis = await d.fx.svc.brain.diagnose({
			taskId: null,
			check: "x",
			outputTail: "y",
			exitCode: 1,
			environment: "",
			passesAtGreenSha: null,
		});
		expect(diagnosis).toMatchObject({
			status: "failed",
			reason: "diagnose not run: spending limit",
		});
	}, 90_000);

	test("the lead takes no turn and chat asks no model on a reached limit", async () => {
		const d = await daemon(agentBudget("day"));
		await d.fx.svc.budgets.evaluate();
		await d.spend();
		await d.fx.humanMessage("anything to do?");
		await d.fx.svc.brainRuntime.tick();
		expect(await d.fx.turns()).toEqual([]);
		expect(await d.fx.argv()).toEqual([]);
	}, 90_000);

	test("an owner's reroute over the limit asks before the old run is stopped", async () => {
		const d = await daemon(agentBudget("day"));
		await d.fx.plan("hang", "hang");
		const { runId } = await d.fx.svc.engine.startTask(d.task.id);
		await d.spend();
		const { svc } = d.fx;
		const reroute = (overBudget?: true) =>
			rerouteRun(
				{
					handle: svc.handle,
					bus: svc.bus,
					registry: svc.registry,
					engine: svc.engine,
					holds: { executor: svc.brainRuntime.executor, budgets: svc.budgets },
					wake: () => void svc.supervisor.pass(),
					settleMs: 30_000,
				},
				{
					by: OWNER,
					runId,
					model: "opus",
					...(overBudget ? { overBudget } : {}),
				},
			);
		await expect(reroute()).rejects.toMatchObject({ name: "OverBudgetError" });
		expect((await svc.registry.get(runId))?.state).toBe("running");
		expect(await d.rows()).toBe(1);

		let done = false;
		const confirmed = reroute(true).finally(() => {
			done = true;
		});
		await d.fx.until(async () => done, { timeoutMs: 60_000 });
		const out = await confirmed;
		expect((await svc.registry.get(out.runId))?.state).toBe("running");
	}, 120_000);

	test("an owner's added attempt over the limit asks, then starts once confirmed", async () => {
		const d = await daemon(agentBudget("day"));
		await d.fx.plan("hang", "hang");
		await d.fx.svc.engine.startGroupRun({
			runId: "M1",
			taskId: d.task.id,
			groupId: "G1",
			groupKind: "competing",
			role: "attempt",
			workspace: { mode: "new" },
		});
		await d.spend();
		await d.fx.svc.budgets.evaluate();
		const add = (overBudget?: true) =>
			d.fx.svc.brainRuntime.actions.addAttemptAsHuman({
				by: OWNER,
				groupId: "G1",
				...(overBudget ? { overBudget } : {}),
			});
		await expect(add()).rejects.toMatchObject({ name: "OverBudgetError" });
		expect(await d.rows()).toBe(1);
		await expect(
			d.fx.svc.engine.assertContinueAllowed("M1", { by: OWNER }),
		).rejects.toMatchObject({ name: "OverBudgetError" });
		const added = await add(true);
		expect(added.ok).toBe(true);
		expect(await d.rows()).toBe(2);
	}, 90_000);

	test("the owner's clarify answer re-plans as the owner's run: asked, then started", async () => {
		const d = await daemon(agentBudget("day"));
		await d.fx.plan("hang");
		const { svc } = d.fx;
		await svc.clarify.raise({
			runId: "asker",
			kind: "plan",
			goal: "add billing",
			questions: ["which provider?"],
		});
		await d.spend();
		const answer = (overBudget?: true) =>
			svc.clarify.answer("asker", [{ index: 0, answer: "the usual" }], {
				by: OWNER,
				continuePlanning: true,
				...(overBudget ? { overBudget } : {}),
			});
		expect((await answer()).continuation).toMatchObject({
			status: "failed",
			reason: "over_budget",
		});
		expect(await d.rows()).toBe(0);
		expect((await answer(true)).continuation.status).toBe("started");
		expect(await d.rows()).toBe(1);
	}, 90_000);

	test("a run left starting across a restart does not launch past a limit reached since", async () => {
		const d = await daemon(agentBudget("day"));
		const { svc } = d.fx;
		const engine = svc.engine;
		const prepared = await engine.prepareTaskRun(d.task.id);
		await d.spend();
		await expect(engine.launchPreparedRun(prepared)).rejects.toMatchObject({
			name: "ProviderHeldError",
		});
		expect(await d.fx.argv()).toEqual([]);
		expect((await svc.registry.get(prepared.runId))?.state).toBe("ended");
	}, 90_000);
});

describe("B2: another hold on the account cannot hide a reached limit", () => {
	const starts = (d: Awaited<ReturnType<typeof daemon>>) => ({
		"the lead's plan": () => d.fx.svc.engine.startPlan("a goal"),
		"a trigger's action": () =>
			d.fx.svc.engine.startAction("do it", { originRef: "trigger:t" }),
		"the owner's Run, unconfirmed": () =>
			d.fx.svc.engine.startTask(d.task.id, { by: OWNER }),
	});

	async function everyStartRefused(d: Awaited<ReturnType<typeof daemon>>) {
		await d.fx.plan("hang", "hang", "hang");
		const outcomes: Record<string, string> = {};
		for (const [name, start] of Object.entries(starts(d)))
			outcomes[name] = await start().then(
				() => "STARTED",
				(e: Error) => e.name,
			);
		expect(outcomes).toEqual({
			"the lead's plan": "ProviderHeldError",
			"a trigger's action": "ProviderHeldError",
			"the owner's Run, unconfirmed": "OverBudgetError",
		});
		expect(await d.rows()).toBe(0);
	}

	test("one agent's rate-limit report on an hourly budget", async () => {
		const d = await daemon(agentBudget("hour"));
		await d.spend();
		await d.fx.svc.budgets.evaluate();
		// What finalize does with a run's own rate-limit message, which a run can forge.
		await d.fx.orchestrator.providerHolds.report("claude-cli", {
			project: "brainy",
			until: Date.now() + 60 * 60_000,
			reason: "rate-limited run forged",
		});
		await everyStartRefused(d);
	}, 90_000);

	test("a login hold two projects confirmed, on a daily budget", async () => {
		const d = await daemon(agentBudget("day"));
		await d.spend();
		await d.fx.svc.budgets.evaluate();
		for (const project of ["brainy", "other"])
			await d.fx.orchestrator.providerHolds.report("claude-cli", {
				project,
				until: Date.now() + 60 * 60_000,
				confirmedUntil: Date.now() + 48 * 3_600_000,
				reason: "auth",
			});
		await everyStartRefused(d);
	}, 90_000);

	test("spend recorded just after a check: the start looks again", async () => {
		const d = await daemon(agentBudget("day"));
		await d.fx.svc.budgets.evaluate();
		await d.spend();
		await everyStartRefused(d);
	}, 90_000);

	test("a later member of an attempt group is checked like the first", async () => {
		const d = await daemon(agentBudget("day"));
		await d.fx.plan("hang", "hang");
		const member = (runId: string) => ({
			runId,
			taskId: d.task.id,
			groupId: "G1",
			groupKind: "competing" as const,
			role: "attempt" as const,
			workspace: { mode: "new" as const },
		});
		await d.fx.svc.engine.startGroupRun(member("M1"));
		await d.spend();
		// Admission keeps it as a hold with its fix; no run exists.
		await expect(
			d.fx.svc.engine.startGroupRun(member("M2")),
		).rejects.toMatchObject({ code: "provider_held" });
		expect(await d.fx.svc.registry.get("M2")).toBeNull();
	}, 90_000);

	test("an owner's Run clicked under the limit asks again when the limit trips before the launch", async () => {
		const d = await daemon(agentBudget("day"));
		await d.fx.plan("hang");
		const engine = d.fx.svc.engine;
		const launch = engine.launchPreparedRun.bind(engine);
		// The wait for capacity ends here, and by now the limit is reached.
		engine.launchPreparedRun = async (...args) => {
			await d.spend();
			return launch(...args);
		};
		await expect(
			engine.startTask(d.task.id, { by: OWNER }),
		).rejects.toMatchObject({ name: "OverBudgetError" });
		expect(await d.fx.argv()).toEqual([]);
		expect((await d.fx.svc.tasks.get(d.task.id))?.status).toBe("ready");
		engine.launchPreparedRun = launch;
		const { runId } = await engine.startTask(d.task.id, {
			by: OWNER,
			overBudget: true,
		});
		expect((await d.fx.svc.registry.get(runId))?.state).toBe("running");
	}, 90_000);
});
