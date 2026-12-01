import { afterEach, describe, expect, test } from "bun:test";
import { runs } from "@mfw/db/schema";
import { recordRunUsage } from "@mfw/db/spend";
import { actorOf } from "../src/auth/actor.ts";
import type { StoredBudgets } from "../src/config.ts";
import { rerouteRun } from "../src/reroute.ts";
import { pauseRun } from "../src/run-pause.ts";
import { admitStart, type StartSubject } from "../src/spend-gate.ts";
import { type BrainFixture, brainFixture } from "./support/brain-fixture.ts";
import { STUB_BRAIN } from "./support/brain-spawn.ts";
import { OWNER } from "./support/owner.ts";

/**
 * Where the owner's authority stops, and who does not have it. Real engine,
 * budget service, holds and clarify service on a booted daemon.
 */

let fx: BrainFixture | undefined;
afterEach(async () => {
	await fx?.cleanup();
	fx = undefined;
});

const LIVE = ["starting", "running", "ended", "finalizing"];

const TOKEN = actorOf({
	kind: "token",
	id: "token:t1",
	tokenId: "t1",
	name: "ci",
	scopes: ["runs:act", "board:write"],
	project: null,
	projectRef: null,
});
const LEAD = actorOf({
	kind: "brain",
	id: "b1",
	runId: "turn-1",
	project: "brainy",
	sessionId: "s1",
});

async function daemon(budgets?: StoredBudgets) {
	fx = await brainFixture({
		brain: STUB_BRAIN,
		...(budgets ? { project: { budgets } } : {}),
	});
	const f = fx;
	const task = await f.svc.tasks.create({
		title: "plain work",
		body: "x",
		status: "ready",
	});
	const spend = async (accountKey: string, amounts: number[]) => {
		for (const [i, costUsd] of amounts.entries())
			await recordRunUsage(f.svc.handle.db, {
				runId: `${accountKey}-${i}`,
				accountKey,
				usage: { costUsd },
				ts: new Date(),
			});
		await f.svc.budgets.evaluate();
	};
	const rows = async () => (await f.svc.handle.db.select().from(runs)).length;
	return { f, task, spend, rows };
}

describe("'Run anyway' answers an agent account's limit and nothing else", () => {
	for (const [name, key, subject] of [
		[
			"a remote host's limit",
			"host:box",
			{ executionTarget: "ssh", hostId: "box" },
		],
		[
			"a RunPod limit",
			"runpod:account",
			{ executionTarget: "runpod", requiresResources: null },
		],
	] as const)
		test(`${name} refuses the owner's confirmed start too`, async () => {
			const budgetKey = key === "host:box" ? key : "runpod:*";
			const d = await daemon({
				resources: { [budgetKey]: { window: "day", limitUsd: 3 } },
			});
			// Two runs: one alone fills no more than its own share.
			await d.spend(key, [1.5, 1.5]);
			const asked: StartSubject = {
				runId: "next",
				kind: "task",
				accountKey: "claude-cli",
				taskId: d.task.id,
				...subject,
			};
			await expect(
				admitStart(
					{ spending: d.f.svc.budgets, ownerPaused: async () => false },
					"a run",
					asked,
					{ by: OWNER, overBudget: true },
					true,
				),
			).rejects.toMatchObject({ code: "budget_exhausted" });
		}, 60_000);

	test("the same confirmation does pass an agent account's limit", async () => {
		const d = await daemon({
			agents: { "claude-cli": { window: "day", limitUsd: 3 } },
		});
		await d.spend("claude-cli", [1.5, 1.5]);
		const asked: StartSubject = {
			runId: "next",
			kind: "task",
			accountKey: "claude-cli",
			taskId: d.task.id,
		};
		const gate = { spending: d.f.svc.budgets, ownerPaused: async () => false };
		await expect(
			admitStart(gate, "a run", asked, { by: OWNER }, false),
		).rejects.toMatchObject({ name: "OverBudgetError" });
		await admitStart(
			gate,
			"a run",
			asked,
			{ by: OWNER, overBudget: true },
			true,
		);
	}, 60_000);
});

describe("only a resume lifts the owner's pause", () => {
	test("a reroute to another model starts the owner's run and leaves the task held", async () => {
		const d = await daemon();
		await d.f.plan("hang", "hang", "hang");
		const { svc } = d.f;
		const { runId } = await svc.engine.startTask(d.task.id);
		await pauseRun(
			{
				registry: svc.registry,
				engine: svc.engine,
				actions: svc.brainRuntime.actions,
			},
			runId,
			OWNER,
		);
		await d.f.until(
			async () => {
				const run = await svc.registry.get(runId);
				const t = await svc.tasks.get(d.task.id);
				return !LIVE.includes(run?.state ?? "") && !t?.claimedByGroupId;
			},
			{ timeoutMs: 60_000, what: "the paused run to settle" },
		);
		let done = false;
		const moved = rerouteRun(
			{
				handle: svc.handle,
				bus: svc.bus,
				registry: svc.registry,
				engine: svc.engine,
				holds: {
					executor: svc.brainRuntime.executor,
					budgets: svc.budgets,
				},
				wake: () => void svc.supervisor.pass(),
				settleMs: 30_000,
			},
			{ by: OWNER, runId, model: "opus" },
		).finally(() => {
			done = true;
		});
		await d.f.until(async () => done, { timeoutMs: 60_000 });
		const out = await moved;
		expect((await svc.registry.get(out.runId))?.state).toBe("running");
		const held = (await svc.brainRuntime.executor.holds())[d.task.id] ?? [];
		expect(held.map((h) => h.by)).toContain("human");
		// So nothing of mfw's own, nor a token, starts it again.
		for (const by of [undefined, TOKEN])
			await expect(
				svc.engine.assertContinueAllowed(out.runId, by ? { by } : {}),
			).rejects.toMatchObject({ name: "TaskPausedError" });
	}, 120_000);
});

describe("the lead's answer is the lead's, not the owner's", () => {
	test("its re-plan on a reached limit is not started, confirmed or not", async () => {
		const d = await daemon({
			agents: { "claude-cli": { window: "day", limitUsd: 50 } },
		});
		const { svc } = d.f;
		await svc.clarify.raise({
			runId: "asker",
			kind: "plan",
			goal: "add billing",
			questions: ["which provider?"],
		});
		await d.spend("claude-cli", [20, 20, 10]);
		const answered = await svc.clarify.answer(
			"asker",
			[{ index: 0, answer: "the usual" }],
			{ by: "brain", continuePlanning: true, overBudget: true },
		);
		// `spending_limit` is a refusal; `over_budget` would be asking the owner.
		expect(answered.continuation).toMatchObject({
			status: "failed",
			reason: "spending_limit",
		});
		expect(await d.rows()).toBe(0);
	}, 60_000);

	test("nobody but the owner answers as a person", async () => {
		const d = await daemon();
		const { svc } = d.f;
		await svc.clarify.raise({
			runId: "asker",
			kind: "plan",
			goal: "add billing",
			questions: ["which provider?"],
		});
		for (const by of [TOKEN, LEAD])
			await expect(
				svc.clarify.answer("asker", [{ index: 0, answer: "mine" }], { by }),
			).rejects.toMatchObject({ name: "OwnerOnlyError" });
		expect((await svc.clarify.get("asker"))?.items[0]?.answer).toBeNull();
	}, 60_000);
});

describe("the daemon refuses an owner's action from anyone else", () => {
	test("holds, budget answers, budget settings, messages and cards", async () => {
		const d = await daemon();
		const { svc } = d.f;
		const calls: Record<string, (by: typeof TOKEN) => Promise<unknown>> = {
			pause: (by) =>
				svc.brainRuntime.actions.holdAsHuman({
					by,
					taskIds: [d.task.id],
					paused: true,
				}),
			resume: (by) =>
				svc.brainRuntime.actions.holdAsHuman({
					by,
					taskIds: [d.task.id],
					paused: false,
				}),
			"answer a spending pause": (by) =>
				svc.budgets.resolvePause({
					by,
					pauseId: "any",
					action: "continue_once",
				}),
			"set a budget": (by) =>
				svc.budgets.set({
					by,
					scope: "project",
					kind: "agent",
					key: "claude-cli",
					entry: null,
				}),
			"message the lead": (by) =>
				svc.brainRuntime.human.message({ by, text: "do it" }),
			"override the lead": (by) =>
				svc.brainRuntime.human.override(1, "why", { by }),
			"answer a card": (by) =>
				svc.brainRuntime.actions.resolveHeld({
					by,
					actionId: "any",
					approve: true,
				}),
			"pick a winner": (by) =>
				svc.brainRuntime.actions.selectWinnerAsHuman({
					by,
					runId: "any",
					shown: { commit: "a".repeat(40), unshown: [] },
				}),
			"add an attempt": (by) =>
				svc.brainRuntime.actions.addAttemptAsHuman({ by, groupId: "any" }),
			"open a session": (by) => svc.sessions.open("any", { by }),
		};
		for (const who of [TOKEN, LEAD, { kind: "owner" } as const]) {
			const outcomes: Record<string, string> = {};
			for (const [name, call] of Object.entries(calls))
				outcomes[name] = await call(who as typeof TOKEN).then(
					() => "DONE",
					(e: Error) => e.name,
				);
			expect(outcomes).toEqual(
				Object.fromEntries(
					Object.keys(calls).map((name) => [name, "OwnerOnlyError"]),
				),
			);
		}
		expect(await svc.brainRuntime.executor.holds()).toEqual({});
	}, 60_000);
});
