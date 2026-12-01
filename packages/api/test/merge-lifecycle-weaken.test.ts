import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { runSteps } from "@mfw/db/schema";
import { recordProvenance } from "../../daemon/src/brain-runtime/provenance.ts";
import { mutateConfig } from "../../daemon/src/config.ts";
import { openTurn } from "../../daemon/test/support/brain-spawn.ts";
import { OWNER } from "../../daemon/test/support/owner.ts";
import {
	type DaemonOptions,
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * The checks weakened after a run was verified and before anyone approved it.
 * Real services, real git, and the checks run under real bwrap: the original
 * `test ! -e poison` fails on a target that holds `poison`, so a poisoned merge
 * lands only if something swapped what is checked.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const plan = (run: string) => ({
	verifier: "deterministic" as const,
	checks: [{ run, expect_exit: 0 }],
});
const NO_POISON = plan("test ! -e poison");
const FILES_ONLY = {
	verifier: "deterministic" as const,
	checks: [{ files_exist: ["README.md"] }],
};

let calls = 0;
/** One tool call by the lead. `clean`: its session read only owner and host text. */
async function lead(
	tool: string,
	args: Record<string, unknown>,
	clean: boolean,
) {
	const turnRunId = await openTurn(f.svc);
	if (clean) {
		const session = await f.svc.brainRuntime.currentSession();
		await recordProvenance(
			f.svc.handle,
			session?.id as string,
			["host", "owner_board"],
			Date.now(),
		);
	}
	return f.svc.brainRuntime.actions.act({
		turnRunId,
		tool,
		args: { rationale: `call ${++calls}`, ...args },
	});
}

const rev = (id: string) =>
	f.svc.tasks.store.get(id)?.file.frontmatter.rev as number;

/** What the finalizer's verify step leaves behind for a run that passed. */
async function verified(run: SeededRun) {
	const task = await f.svc.tasks.get(run.taskId);
	await f.svc.mergeQueue.recordVerifiedChecks(
		run.runId,
		await f.svc.tasks.savedChecks(task?.verification ?? null),
	);
	await f.svc.handle.withTx((tx) =>
		tx.insert(runSteps).values({
			runId: run.runId,
			step: "verify",
			seq: 1,
			status: "done",
			result: { passed: true, checks: [] },
			startedAt: new Date(),
			finishedAt: new Date(),
		}),
	);
}

/**
 * A task with the no-poison check, a run verified under it, and a target that
 * has since gained `poison`: landing it must fail that check.
 */
async function setup(
	over: { byLead?: boolean; options?: DaemonOptions } = {},
): Promise<SeededRun> {
	f = await lifecycleFixture({
		liveChecks: true,
		project: { assistance: { changeReview: "off" } },
		...over.options,
	});
	const task = await f.svc.tasks.create(
		{
			title: "do the work",
			status: "ready",
			readyMode: "manual",
			verification: NO_POISON,
			...(over.byLead ? { createdBy: "brain:seed" } : {}),
		},
		over.byLead ? {} : { by: "owner" },
	);
	const run = await f.seedRun(task.id);
	await verified(run);
	await f.commitOnMain("poison", "x\n");
	// Only the reviewing model is stood in.
	const actions = f.svc.brainRuntime.actions as unknown as {
		deps: { executor: { deps: { review?: unknown } } };
	};
	actions.deps.executor.deps.review = async () => ({
		status: "ok",
		verdict: "merge",
	});
	return run;
}

async function drainAll() {
	for (let i = 0; i < 4; i++) {
		await f.drain();
		await f.svc.mergeQueue.retryParked();
	}
	await f.drain();
}

/** What a card says of checks that are no longer what the owner accepted. */
const CHANGED = "The checks changed since you last accepted them: was ";

/**
 * The work ran the check that had been taken off, failed it, and waits for the
 * owner with a card that says what changed. Nothing landed.
 */
async function waitsForTheOwner(run: SeededRun, was: string, now: string) {
	await drainAll();
	expect(await f.onMain(run.tip)).toBe(false);
	expect((await f.job(run.runId))?.state).toBe("cancelled");
	expect(await f.status(run.taskId)).toBe("review");
	expect((await f.svc.registry.get(run.runId))?.state).not.toBe("merging");
	const card = (await f.svc.inbox.list()).find(
		(item) => item.id === `review:${run.taskId}`,
	);
	expect(card?.detail).toContain(CHANGED);
	expect(card?.detail).toContain(was);
	expect(card?.detail).toContain(now);
}

/** What finalize does with a run: an approval no person gave. */
const finalize = async (run: SeededRun) =>
	f.svc.mergeQueue.enqueue({
		runId: run.runId,
		taskId: run.taskId,
		branch: (await f.svc.registry.get(run.runId))?.branch as string,
		targetBranch: "main",
		requireVerified: true,
	});

const changeChecks = (run: SeededRun, verification: unknown, clean: boolean) =>
	lead(
		"update_task",
		{ id: run.taskId, baseRev: rev(run.taskId), patch: { verification } },
		clean,
	);

/** The lead's change is held for the owner; here the owner lets it through. */
async function allowed(result: Awaited<ReturnType<typeof lead>>) {
	if (result.status !== "held") return result;
	return f.svc.brainRuntime.actions.resolveHeld({
		by: OWNER,
		actionId: result.actionId,
		approve: true,
	});
}

describe("automatic approval after the checks changed", () => {
	test("control: unchanged checks queue the job, and the landing fails them", async () => {
		const run = await setup();
		await lead("request_review", { runId: run.runId, mode: "critic" }, false);
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(false);
		expect(await f.eventsOfType("merge.parked")).not.toEqual([]);
	}, 120_000);

	test("(a) the owner's task, a session that read only owner and host text", async () => {
		const run = await setup();
		await allowed(await changeChecks(run, plan("true"), true));
		await lead("request_review", { runId: run.runId, mode: "critic" }, true);
		await waitsForTheOwner(run, "test ! -e poison", "true");
	}, 120_000);

	test("(b) while the finishing run still holds the task, then finalize's enqueue", async () => {
		const run = await setup();
		await f.svc.tasks.reclaimForRetry(run.taskId, run.runId);
		await allowed(await changeChecks(run, plan("true"), true));
		await f.svc.registry.transition(run.runId, "merging");
		// Exactly what the finalizer's enqueue step calls.
		await f.svc.mergeQueue.enqueue({
			runId: run.runId,
			taskId: run.taskId,
			branch: (await f.svc.registry.get(run.runId))?.branch as string,
			targetBranch: "main",
			requireVerified: true,
		});
		await waitsForTheOwner(run, "test ! -e poison", "true");
	}, 120_000);

	test("(c) the lead's own task: nothing of the owner's was on it, so it lands", async () => {
		const run = await setup({ byLead: true });
		await allowed(await changeChecks(run, FILES_ONLY, false));
		await lead("request_review", { runId: run.runId, mode: "critic" }, false);
		await drainAll();
		// The project's accepted check ran, and no check the owner accepted for
		// this task existed to be left out.
		expect(await f.onMain(run.tip)).toBe(true);
	}, 120_000);

	test("a pick of an attempt group's winner by the lead", async () => {
		const run = await setup();
		await f.svc.tasks.reclaimForRetry(run.taskId, run.runId);
		await allowed(await changeChecks(run, plan("true"), true));
		await f.svc.brainRuntime.executor.applySelectWinner(
			{ groupId: run.runId, runId: run.runId, losers: [] },
			"brain",
		);
		await waitsForTheOwner(run, "test ! -e poison", "true");
	}, 120_000);

	test("a token's change, a hand edit of the card, and one made with the daemon down", async () => {
		for (const how of ["token", "hand", "down"] as const) {
			await f?.cleanup();
			const run = await setup();
			if (how === "token") {
				await f.svc.tasks.edit(
					run.taskId,
					{ verification: plan("true") },
					{ token: { id: "t1", mayDispatch: true } },
				);
			} else {
				const card = f.svc.tasks.store.get(run.taskId)?.path as string;
				const edit = async () => {
					const text = await readFile(card, "utf8");
					await writeFile(
						card,
						text.replace("test ! -e poison", "echo swapped"),
					);
				};
				if (how === "hand") await edit();
				else await f.restart(edit);
				await f.svc.tasks.refresh();
			}
			await f.svc.tasks.reclaimForRetry(run.taskId, run.runId);
			await f.svc.registry.transition(run.runId, "merging");
			await finalize(run);
			await waitsForTheOwner(
				run,
				"test ! -e poison",
				how === "token" ? "true" : "echo swapped",
			);
		}
	}, 300_000);

	test("the project's checks removed from the config file: one question for the project", async () => {
		const run = await setup({
			options: { project: { mergeChecks: plan("test ! -e poison") } },
		});
		await mutateConfig(f.home, (c) => {
			c.projects = [{ name: "demo", root: f.root, mergeChecks: null }];
		});
		await f.svc.tasks.reclaimForRetry(run.taskId, run.runId);
		await f.svc.registry.transition(run.runId, "merging");
		await finalize(run);
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(false);
		expect((await f.job(run.runId))?.state).toBe("queued");
		expect((await f.svc.mergeQueue.projectChecks()).waiting).toBe(1);
	}, 120_000);

	test("a run with no record of its checks is still checked where it lands", async () => {
		const run = await setup();
		await f.forgetRunChecks(run.runId);
		await lead("request_review", { runId: run.runId, mode: "critic" }, true);
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(false);
	}, 120_000);

	test("the owner's own change is the owner's: it lands, checked as they set it, and is shown", async () => {
		const run = await setup();
		await f.ok("tasks.update", {
			id: run.taskId,
			patch: { verification: plan("test -e poison") },
		});
		await lead("request_review", { runId: run.runId, mode: "critic" }, true);
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(true);
	}, 120_000);

	test("the owner editing after the lead does not drop what the lead took off", async () => {
		const run = await setup();
		await allowed(await changeChecks(run, plan("true"), true));
		await f.ok("tasks.update", {
			id: run.taskId,
			patch: {
				verification: {
					verifier: "deterministic",
					checks: [...plan("true").checks, ...FILES_ONLY.checks],
				},
			},
		});
		await lead("request_review", { runId: run.runId, mode: "critic" }, true);
		await waitsForTheOwner(run, "test ! -e poison", "true");
	}, 120_000);
});

describe("what is called verified", () => {
	test("a run with no passing verification is said to have started under its checks", async () => {
		f = await lifecycleFixture({ liveChecks: true });
		const task = await f.svc.tasks.create(
			{
				title: "never verified",
				status: "review",
				readyMode: "manual",
				verification: NO_POISON,
			},
			{ by: "owner" },
		);
		const run = await f.seedRun(task.id);
		await f.svc.tasks.edit(
			task.id,
			{ verification: plan("true") },
			{ by: "owner" },
		);
		const shown = (await f.svc.review.bundle(run.taskId)).checkPlan;
		expect(shown?.since).toBe("started");
		const card = (await f.svc.inbox.list()).find(
			(item) => item.id === `review:${task.id}`,
		);
		expect(card?.detail).toStartWith(
			"The checks changed after this run started: was ",
		);
		expect(card?.detail).not.toContain("verified");
	}, 120_000);
});

describe("the lead changing checks once there is work to land is told, not asked", () => {
	for (const [name, clean] of [
		["a clean session", true],
		["a tainted session", false],
	] as const) {
		test(`${name}, on the lead's own task`, async () => {
			const run = await setup({ byLead: true });
			const result = await changeChecks(run, FILES_ONLY, clean);
			expect(result.status).toBe("applied");
		}, 120_000);
	}
});

describe("manual approval shows the checks that will run, and approves only those", () => {
	const runs = (lines: { kind: string; value: string }[]) =>
		lines.filter((l) => l.kind === "run").map((l) => l.value);
	type Plan = {
		hash: string;
		changed: boolean;
		willRun: { kind: string; value: string }[];
		was: { kind: string; value: string }[] | null;
		changes: { by: string; at: number | null }[];
	};
	const checkPlan = async (taskId: string) =>
		(await f.svc.review.bundle(taskId)).checkPlan as unknown as Plan;

	async function weakened() {
		const run = await setup();
		await f.svc.tasks.move(run.taskId, "review", "scheduler");
		await allowed(await changeChecks(run, plan("true"), true));
		return run;
	}

	test("the bundle names the old checks, the new ones, who and when", async () => {
		const run = await weakened();
		const shown = await checkPlan(run.taskId);
		expect(shown.changed).toBe(true);
		expect(runs(shown.willRun)).toEqual(["true"]);
		expect(runs(shown.was ?? [])).toEqual(["test ! -e poison"]);
		expect(shown.changes.map((c) => c.by)).toEqual(["lead"]);
		expect(shown.changes[0]?.at).toBeGreaterThan(0);
	}, 120_000);

	test("approving without having seen the change is refused", async () => {
		const run = await weakened();
		const reply = await f.api("tasks.approve", {
			id: run.taskId,
			checksHash: undefined,
		});
		expect(reply.status).toBe(409);
		expect(reply.message).toBe(
			"You have not accepted these checks. Read them on the review screen and approve there.",
		);
		expect(await f.job(run.runId)).toBeNull();
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(false);
	}, 120_000);

	test("approving a plan that has moved since it was shown is refused", async () => {
		const run = await setup();
		await f.svc.tasks.move(run.taskId, "review", "scheduler");
		const before = await checkPlan(run.taskId);
		expect(before.changed).toBe(false);
		await allowed(await changeChecks(run, plan("true"), true));
		const reply = await f.api("tasks.approve", {
			id: run.taskId,
			checksHash: before.hash,
		});
		expect(reply.status).toBe(409);
		expect(await f.job(run.runId)).toBeNull();
	}, 120_000);

	test("a hand edit after the screen was read is refused too, and says outside mfw", async () => {
		const run = await setup();
		await f.svc.tasks.move(run.taskId, "review", "scheduler");
		const before = await checkPlan(run.taskId);
		const card = f.svc.tasks.store.get(run.taskId)?.path as string;
		const text = await readFile(card, "utf8");
		await writeFile(card, text.replace("test ! -e poison", "echo swapped"));
		const reply = await f.api("tasks.approve", {
			id: run.taskId,
			checksHash: before.hash,
		});
		expect(reply.status).toBe(409);
		await f.svc.tasks.refresh();
		const after = await checkPlan(run.taskId);
		expect(after.changes.map((c) => c.by)).toEqual(["outside"]);
	}, 120_000);

	// Unchanged checks are no exception: an approval names what it was shown.
	test("an approval that names no checks makes no job, whatever they are", async () => {
		const run = await setup();
		await f.svc.tasks.move(run.taskId, "review", "scheduler");
		expect((await checkPlan(run.taskId)).changed).toBe(false);
		for (const checksHash of [undefined, ""]) {
			const reply = await f.api("tasks.approve", {
				id: run.taskId,
				checksHash,
			});
			expect([reply.status, reply.message]).toEqual([
				409,
				"You have not accepted these checks. Read them on the review screen and approve there.",
			]);
		}
		expect(await f.job(run.runId)).toBeNull();
	}, 120_000);

	test("the owner who saw the change may approve it", async () => {
		const run = await weakened();
		const shown = await checkPlan(run.taskId);
		await f.ok("tasks.approve", { id: run.taskId, checksHash: shown.hash });
		await drainAll();
		// Their decision, on the checks they were shown.
		expect(await f.onMain(run.tip)).toBe(true);
	}, 120_000);

	test("unchanged checks still guard the owner's approval at landing", async () => {
		const run = await setup();
		await f.svc.tasks.move(run.taskId, "review", "scheduler");
		const shown = await checkPlan(run.taskId);
		await f.ok("tasks.approve", { id: run.taskId, checksHash: shown.hash });
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(false);
	}, 120_000);
});
