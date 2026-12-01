import "../../daemon/test/support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { decisions, engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import {
	type GroupFixture,
	groupFixture,
} from "../../daemon/test/support/group-fixture.ts";
import { createCaller } from "../src/root.ts";

/**
 * `groups.get`, `groups.selectWinner` and `runs.reroute` over a real boot:
 * the API refuses with the server's own `fix` text and records a human
 * decision on success.
 */

let fx: GroupFixture | undefined;
afterEach(async () => {
	await fx?.cleanup();
	fx = undefined;
});

/** What the owner accepted for the task can no longer be told: the one
 *  question about a single task that holds work without a click on it. */
const loseAcceptedChecks = (f: GroupFixture, taskId: string) =>
	f.svc.handle.withTx((tx) =>
		tx
			.insert(engineKv)
			.values({
				key: `checks_baseline:task:${taskId}`,
				value: { lost: true },
				updatedAt: new Date(),
			})
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value: { lost: true } },
			}),
	);

async function settledPair(
	f: GroupFixture,
	fail: number[],
	over: Record<string, unknown> = {},
) {
	const taskId = await f.task("compete", over);
	const proposed = await f.act("spawn_attempts", {
		taskId,
		variants: [{ model: "sonnet" }, { model: "opus" }],
		selection: "brain",
	});
	const runIds = (proposed.result?.runIds ?? []) as string[];
	const groupId = String(proposed.result?.groupId);
	await f.control({ fail: fail.map((i) => runIds[i] ?? "") });
	await f.svc.scheduler.tick();
	await f.until(
		async () => {
			const rows = await Promise.all(
				runIds.map((id) => f.svc.registry.get(id)),
			);
			return rows.every(
				(r) => r && ["completed", "failed", "killed"].includes(r.state),
			);
		},
		{ what: "the attempts to settle", timeoutMs: 60_000 },
	);
	return { taskId, runIds, groupId };
}

describe("groups router", () => {
	test("get lists attempts with the server's verdicts; selectWinner refuses with the fix and accepts a verified run", async () => {
		fx = await groupFixture();
		const f = fx;
		const api = createCaller({ orchestrator: f.orchestrator });
		const project = f.svc.name;
		const { taskId, runIds, groupId } = await settledPair(f, [1]);

		const view = await api.groups.get({ project, groupId });
		expect(view.attempts.map((a) => a.runId).sort()).toEqual(
			[...runIds].sort(),
		);
		expect(view.attempts.find((a) => a.runId === runIds[0])?.select.ok).toBe(
			true,
		);
		const bad = view.attempts.find((a) => a.runId === runIds[1]);
		expect(bad?.select).toMatchObject({
			ok: false,
			rejection: { code: "not_verified" },
		});

		let refusal: unknown;
		try {
			await api.groups.selectWinner({
				project,
				groupId,
				runId: runIds[1] as string,
				commit: "0".repeat(40),
			});
		} catch (e) {
			refusal = e;
		}
		expect(refusal).toMatchObject({
			code: "PRECONDITION_FAILED",
			cause: { name: "GroupActionRefusedError", code: "not_verified" },
		});
		expect(
			(refusal as { cause: { fix: { text: string } } }).cause.fix.text.length,
		).toBeGreaterThan(0);

		const shown = await api.review.bundle({
			project,
			taskId,
			runId: runIds[0] as string,
		});
		const commit = shown.change.state === "read" ? shown.change.commit : "";
		// A pick of something other than what is shown is no pick.
		await expect(
			api.groups.selectWinner({
				project,
				groupId,
				runId: runIds[0] as string,
				commit: "0".repeat(40),
			}),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		const out = await api.groups.selectWinner({
			project,
			groupId,
			runId: runIds[0] as string,
			commit,
			reason: "the clean one",
		});
		expect(out).toMatchObject({ ok: true, groupId, runId: runIds[0] });
		const [d] = await f.svc.handle.db
			.select()
			.from(decisions)
			.where(eq(decisions.id, out.decisionId));
		expect(d).toMatchObject({ role: "human", action: "select_winner" });

		const after = await api.groups.get({ project, groupId });
		expect(after.status).toBe("selecting");
		expect(after.winnerRunId).toBe(runIds[0] ?? null);
		// The owner's own task, its checks as they wrote them: queued to land.
		expect(await f.svc.mergeQueue.byRun(runIds[0] as string)).not.toBeNull();
	}, 120_000);

	test("a pick the owner has to answer about is recorded and waits in review", async () => {
		fx = await groupFixture();
		const f = fx;
		const api = createCaller({ orchestrator: f.orchestrator });
		const project = f.svc.name;
		const { taskId, runIds, groupId } = await settledPair(f, [1], {
			createdBy: "brain:seed",
		});
		await loseAcceptedChecks(f, taskId);

		const shown = await api.review.bundle({
			project,
			taskId,
			runId: runIds[0] as string,
		});
		const commit = shown.change.state === "read" ? shown.change.commit : "";
		const started = Date.now();
		// The pick screen does not show the checks, so the pick accepts none. It
		// must still answer, with nothing waiting on a locked database.
		const out = await api.groups.selectWinner({
			project,
			groupId,
			runId: runIds[0] as string,
			commit,
		});
		expect(Date.now() - started).toBeLessThan(4_000);
		expect(out).toMatchObject({ ok: true });
		expect((await f.svc.tasks.get(taskId))?.status).toBe("review");
		expect(await f.svc.mergeQueue.byRun(runIds[0] as string)).toBeNull();
		const [settled] = await f.svc.handle.db
			.select()
			.from(decisions)
			.where(eq(decisions.id, out.decisionId));
		expect((settled?.output as { status?: string }).status).toBe("applied");
	}, 120_000);

	test("finalization of work held for its checks journals every step the first time", async () => {
		fx = await groupFixture();
		const f = fx;
		const taskId = await f.task("held at finalize", {
			createdBy: "brain:seed",
		});
		await loseAcceptedChecks(f, taskId);
		const spawned = await f.spawn(taskId);
		const runId = (spawned.result?.runIds as string[])[0] as string;
		await f.svc.scheduler.tick();
		await f.until(
			async () => (await f.svc.tasks.get(taskId))?.status === "review",
			{ what: "the work to wait in review", timeoutMs: 60_000 },
		);
		// The hold closes the run from inside the step: wait for the step itself.
		await f.until(
			async () =>
				(await f.svc.registry.get(runId))?.state === "completed" &&
				(await f.svc.registry.steps(runId)).every(
					(s) => s.status !== "running",
				),
			{ what: "finalization to end", timeoutMs: 30_000 },
		);
		const steps = await f.svc.registry.steps(runId);
		expect(steps.filter((s) => s.status !== "done")).toEqual([]);
		expect(steps.find((s) => s.step === "enqueue_merge")?.result).toEqual({
			enqueued: false,
			heldForOwner: true,
		});
		// A step that failed once and was run again leaves its error behind.
		expect(steps.filter((s) => s.error !== null)).toEqual([]);
		expect((await f.svc.registry.get(runId))?.note ?? "").not.toContain(
			"SQLITE",
		);
		expect(await f.svc.mergeQueue.byRun(runId)).toBeNull();
	}, 120_000);

	test("get on an unknown group is NOT_FOUND", async () => {
		fx = await groupFixture();
		const api = createCaller({ orchestrator: fx.orchestrator });
		await expect(
			api.groups.get({ project: fx.svc.name, groupId: "nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

/**
 * Two verified attempts no reviewer could be given whole: the group is parked,
 * its task waiting in review with no claim, for the owner to pick among them.
 */
async function parkedGroup(
	f: GroupFixture,
	over: Record<string, unknown> = {},
) {
	const pair = await settledPair(f, [], over);
	for (const runId of pair.runIds) {
		await f.svc.registry.beginStep(runId, "critic");
		await f.svc.registry.finishStep(runId, "critic", {
			status: "failed",
			cause: "change_not_whole",
		});
	}
	await f.svc.brainRuntime.executor.settleGroups();
	expect(await f.svc.tasks.get(pair.taskId)).toMatchObject({
		status: "review",
		claimedByGroupId: null,
	});
	return pair;
}

/** The owner's pick of the first attempt, as the compare screen sends it. */
async function pickFirst(
	f: GroupFixture,
	pair: { taskId: string; runIds: string[]; groupId: string },
) {
	const api = createCaller({ orchestrator: f.orchestrator });
	const runId = pair.runIds[0] as string;
	const shown = await api.review.bundle({
		project: f.svc.name,
		taskId: pair.taskId,
		runId,
	});
	const out = await api.groups.selectWinner({
		project: f.svc.name,
		groupId: pair.groupId,
		runId,
		commit: shown.change.state === "read" ? shown.change.commit : "",
	});
	expect(out).toMatchObject({ ok: true });
	return { api, runId };
}

const stored = async (f: GroupFixture, key: string) =>
	(
		await f.svc.handle.db.select().from(engineKv).where(eq(engineKv.key, key))
	)[0]?.value as Record<string, unknown> | undefined;

const setRed = (f: GroupFixture, red: boolean) =>
	f.svc.handle.withTx((tx) =>
		tx
			.insert(engineKv)
			.values({
				key: "main_red",
				value: { red, since: 1, branch: "main" },
				updatedAt: new Date(),
			})
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value: { red, since: 1, branch: "main" } },
			}),
	);

describe("a pick among attempts no reviewer could be given whole", () => {
	test("is queued for the task waiting in review, as a pick and no review, and a red branch holds it under its note", async () => {
		fx = await groupFixture();
		const f = fx;
		const pair = await parkedGroup(f);
		await setRed(f, true);
		const { api, runId } = await pickFirst(f, pair);
		const job = await f.svc.mergeQueue.byRun(runId);
		expect(job?.state).toBe("queued");
		// The pick showed no checks, so it is no review: the rule for a landing
		// nobody clicked applies, and the job travels with the waiting task.
		expect(await stored(f, `merge_approval:${runId}`)).toMatchObject({
			by: "owner:select_winner",
			ownerReviewed: false,
			waitsInReview: true,
		});

		// Held by the red branch, not withdrawn, and said so with its way out.
		for (let i = 0; i < 3; i++) await f.svc.mergeQueue.tick();
		expect((await f.svc.mergeQueue.byRun(runId))?.state).toBe("queued");
		const bundle = await api.review.bundle({
			project: f.svc.name,
			taskId: pair.taskId,
			runId,
		});
		expect(bundle.mergeJob?.paused).toEqual({ by: "red", branch: "main" });
		const red = (await api.inbox.list()).items.find(
			(i) => i.kind === "main_red",
		);
		expect(red?.holds).toBe(true);

		await setRed(f, false);
		await f.until(
			async () => {
				await f.svc.mergeQueue.tick();
				return (await f.svc.tasks.get(pair.taskId))?.status === "done";
			},
			{ what: "the picked work to land", timeoutMs: 60_000 },
		);
		expect((await f.svc.mergeQueue.byRun(runId))?.state).toBe("merged");
	}, 180_000);

	test("with checks the owner has not accepted, no job is made and the task keeps waiting for the review screen", async () => {
		fx = await groupFixture();
		const f = fx;
		const pair = await parkedGroup(f, { createdBy: "brain:seed" });
		await loseAcceptedChecks(f, pair.taskId);
		const { api, runId } = await pickFirst(f, pair);
		expect(await f.svc.mergeQueue.byRun(runId)).toBeNull();
		expect((await f.svc.tasks.get(pair.taskId))?.status).toBe("review");
		expect((await f.svc.registry.get(runId))?.state).toBe("completed");
		const bundle = await api.review.bundle({
			project: f.svc.name,
			taskId: pair.taskId,
		});
		expect(bundle.checkPlan).not.toBeNull();
		expect(bundle.mergeJob).toBeNull();
	}, 180_000);
});

describe("runs.reroute", () => {
	test("a reroute that changes nothing is refused with a fix", async () => {
		fx = await groupFixture();
		const f = fx;
		const api = createCaller({ orchestrator: f.orchestrator });
		const taskId = await f.task("noop");
		const spawned = await f.spawn(taskId);
		const runId = (spawned.result?.runIds as string[])[0] as string;
		await f.svc.scheduler.tick();
		let err: unknown;
		try {
			await api.runs.reroute({ project: f.svc.name, runId });
		} catch (e) {
			err = e;
		}
		expect(err).toMatchObject({
			code: "PRECONDITION_FAILED",
			cause: { name: "RerouteError", code: "nothing_to_change" },
		});
	}, 60_000);

	test("a run that already finished is refused as such, with a fix and no raw claim error", async () => {
		fx = await groupFixture();
		const f = fx;
		const api = createCaller({ orchestrator: f.orchestrator });
		const taskId = await f.task("done first");
		const spawned = await f.spawn(taskId);
		const runId = (spawned.result?.runIds as string[])[0] as string;
		await f.svc.scheduler.tick();
		await f.until(
			async () => (await f.svc.registry.get(runId))?.state === "completed",
			{ what: "the run to finish", timeoutMs: 60_000 },
		);
		let err: unknown;
		try {
			await api.runs.reroute({ project: f.svc.name, runId, model: "opus" });
		} catch (e) {
			err = e;
		}
		expect(err).toMatchObject({
			code: "PRECONDITION_FAILED",
			cause: { name: "RerouteError", code: "already_finished" },
		});
		expect((err as Error).message).not.toMatch(/not claimable/);
	}, 90_000);
});
