import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { git, gitOk } from "@mfw/daemon/git";
import { acquireKernelLock } from "../../daemon/src/kernel-lock.ts";
import { causeOfSentence } from "../../daemon/src/merge-approval.ts";
import type { ChildConfig, KillPoint } from "./merge-lifecycle-child.ts";
import { failAt } from "./merge-lifecycle-faults.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * A daemon killed with SIGKILL at exact points: while a seal is renewed, and
 * after a rebase. A failure after the landing with no crash at all. A claim
 * that lapsed during a long stop, and a parked job retried by the daemon's own
 * timer.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const CHILD = join(import.meta.dir, "merge-lifecycle-child.ts");
/** The preload bunfig.toml gives `bun test`; a spawned child has to ask. */
const PRELOAD = join(import.meta.dir, "../../../tools/test-preload.ts");

/**
 * With this test's daemon stopped, run another to `point` and SIGKILL it
 * there; then start this test's daemon again.
 */
async function killedAt(point: KillPoint): Promise<void> {
	await f.restart(async () => {
		const marker = join(f.root, "..", `marker-${point.at}`);
		const config: ChildConfig = {
			root: f.root,
			home: f.home,
			marker,
			point,
		};
		const child = Bun.spawn(
			[process.execPath, "--preload", PRELOAD, CHILD, JSON.stringify(config)],
			{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
		const errors = new Response(child.stderr).text();
		const deadline = Date.now() + 30_000;
		while (!existsSync(marker)) {
			if (child.exitCode !== null)
				throw new Error(
					`the child ended (${child.exitCode}) before ${point.at}: ${await errors}`,
				);
			if (Date.now() > deadline) {
				child.kill("SIGKILL");
				throw new Error(`the child never reached ${point.at}`);
			}
			await Bun.sleep(10);
		}
		child.kill("SIGKILL");
		await child.exited;
		expect(child.signalCode).toBe("SIGKILL");
		// Its lock goes with it a moment later: the helper that holds it ends
		// when it sees the pipe close. Queue for the lock, as nothing else does.
		const free = await acquireKernelLock(join(f.home, "server.lock"), {
			wait: true,
			timeoutMs: 30_000,
		});
		await free.release();
	});
}

async function approvedAndWaiting(red = true): Promise<SeededRun> {
	const run = await f.seedReview();
	await f.setMainRed(red);
	await f.approve(run.taskId);
	return run;
}

/** Merge commits on main that took `tip` in. */
const landings = async (tip: string) =>
	(await gitOk(["log", "--merges", "--format=%P", "refs/heads/main"], f.root))
		.split("\n")
		.filter((parents) => parents.split(" ").includes(tip)).length;

async function settleAfterRestart() {
	await f.svc.tasks.refresh();
	await f.setMainRed(false);
	await f.drain();
}

describe("SIGKILL while a seal is renewed", () => {
	test.each([
		"reseal_before",
		"reseal_after",
	] as const)("%s: the approval is not half carried, so nothing lands", async (at) => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await killedAt({ at, taskId: run.taskId });
		expect((await f.svc.tasks.get(run.taskId))?.title).toBe(
			"renamed by the owner",
		);
		await settleAfterRestart();
		const job = await f.job(run.runId);
		expect([job?.state, causeOfSentence(job?.error)]).toEqual([
			"cancelled",
			"card_changed",
		]);
		expect(await f.onMain(run.tip)).toBe(false);
		// The owner approves again, and only the approved commit lands.
		await f.approve(run.taskId);
		await f.drain();
		expect(await landings(run.tip)).toBe(1);
		expect(await f.status(run.taskId)).toBe("done");
	}, 90_000);

	test("edit_done: killed just after, the owner's edit keeps it", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await killedAt({ at: "edit_done", taskId: run.taskId });
		await settleAfterRestart();
		expect((await f.job(run.runId))?.state).toBe("merged");
		expect(await landings(run.tip)).toBe(1);
	}, 90_000);

	test("renewal_before: the stale seal stays stale", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		const path = f.svc.tasks.store.get(run.taskId)?.path as string;
		const later = new Date(Date.now() + 5_000);
		await utimes(path, later, later);
		// Keep the first daemon's scan from judging it before the child renews.
		await killedAt({ at: "renewal_before", taskId: run.taskId });
		await settleAfterRestart();
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await f.onMain(run.tip)).toBe(false);
	}, 90_000);
});

describe("SIGKILL on the path that rebases", () => {
	test.each([
		"rebased_unverified",
		"rebased_before_ref",
		"rebased_after_ref",
	] as const)("%s: the rebased work lands once and the task closes", async (at) => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting(false);
		await f.commitOnMain("other.txt", "moved on\n");
		await killedAt({ at });
		await settleAfterRestart();
		await f.drain();
		const job = await f.job(run.runId);
		expect([job?.state, job?.error ?? null]).toEqual(["merged", null]);
		const landed = job?.verifiedSha as string;
		// The queue's own rebase of the approved commit, not the commit itself.
		expect(landed).not.toBe(run.tip);
		expect(await landings(landed)).toBe(1);
		expect(await f.onMain(run.tip)).toBe(false);
		expect(await gitOk(["show", `refs/heads/main:${run.file}`], f.root)).toBe(
			"work 1",
		);
		expect(await f.status(run.taskId)).toBe("done");
		expect(await f.eventsOfType("merge.completed")).toHaveLength(1);
		expect(await f.eventsOfType("merge.cancelled")).toHaveLength(0);
	}, 90_000);
});

describe("an error after the landing, with no crash", () => {
	for (const point of ["after_ref", "after_record", "after_close"] as const)
		for (const red of [false, true])
			test(`${point}${red ? ", main turning red" : ""}: never redone, and the task closes`, async () => {
				f = await lifecycleFixture();
				const run = await approvedAndWaiting(false);
				failAt(f, point);
				await f.svc.mergeQueue.tick();
				expect(await f.onMain(run.tip)).toBe(true);
				const head = await f.mainHead();
				if (red) await f.setMainRed(true);
				// A rejection arriving now is too late, whatever the record says yet.
				const late = await f.api("tasks.reject", {
					id: run.taskId,
					reason: "too late for this one",
				});
				expect(late.status).toBe(409);
				await f.drain();
				await f.svc.mergeQueue.retryParked();
				await f.drain();
				expect((await f.job(run.runId))?.state).toBe("merged");
				expect(await f.status(run.taskId)).toBe("done");
				expect(await landings(run.tip)).toBe(1);
				expect(await f.eventsOfType("merge.completed")).toHaveLength(1);
				expect(await f.eventsOfType("merge.cancelled")).toHaveLength(0);
				// Only the board's own commits may follow.
				expect(
					(
						await git(
							["merge-base", "--is-ancestor", head, "refs/heads/main"],
							f.root,
						)
					).exitCode,
				).toBe(0);
			}, 60_000);
});

describe("an automatic approval across a long stop", () => {
	async function automatic(leaseMs: number): Promise<SeededRun> {
		const task = await f.svc.tasks.create(
			{ title: "auto", status: "ready" },
			{ by: "owner" },
		);
		const run = await f.seedRun(task.id);
		await f.svc.tasks.tryClaim(task.id, run.runId, leaseMs);
		await f.svc.registry.transition(run.runId, "merging");
		await f.setMainRed(true);
		const row = await f.svc.registry.get(run.runId);
		await f.svc.mergeQueue.enqueue({
			runId: run.runId,
			taskId: task.id,
			branch: row?.branch as string,
			targetBranch: "main",
		});
		return run;
	}

	test("a claim whose lease ran out while the daemon was down still lands: the run is waiting to merge", async () => {
		f = await lifecycleFixture();
		const run = await automatic(1);
		await f.restart(() => Bun.sleep(50));
		await f.svc.supervisor.reconcile();
		await f.svc.tasks.refresh();
		expect((await f.job(run.runId))?.state).toBe("queued");
		await f.setMainRed(false);
		await f.drain();
		expect(await landings(run.tip)).toBe(1);
		expect(await f.status(run.taskId)).toBe("done");
	}, 60_000);

	test("a claim taken away during the stop cancels it, whatever main is", async () => {
		f = await lifecycleFixture();
		const run = await automatic(1);
		await f.restart();
		// What the watchdog does with a lapsed lease nothing vouches for.
		await f.svc.tasks.expireStaleLeases(Date.now() + 3_600_000);
		await f.svc.tasks.refresh();
		const job = await f.job(run.runId);
		expect([job?.state, causeOfSentence(job?.error)]).toEqual([
			"cancelled",
			"claim_lost",
		]);
		await f.setMainRed(false);
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(false);
	}, 60_000);
});

describe("a parked job's retry by the daemon's own timer", () => {
	test("lands without anyone asking, once the conflict is gone", async () => {
		// The retry is part of the supervisor's maintenance: every 150th pass by
		// default, every 40th here (a pass is never less than 250 ms apart).
		f = await lifecycleFixture({
			supervisorIntervalMs: 250,
			maintenanceEveryNPasses: 40,
		});
		const run = await f.seedReview("collides", {
			file: "shared.txt",
			content: "the run's line\n",
		});
		const mine = await f.commitOnMain("shared.txt", "the owner's line\n");
		await f.approve(run.taskId);
		const state = async () => (await f.job(run.runId))?.state;
		const until = async (want: string, ms: number) => {
			const deadline = Date.now() + ms;
			while ((await state()) !== want && Date.now() < deadline)
				await Bun.sleep(100);
			return state();
		};
		expect(await until("parked", 10_000)).toBe("parked");
		const parkedAt = Date.now();
		await f.revertOnMain(mine);
		expect(await until("merged", 28_000)).toBe("merged");
		console.log(`timed retry landed after ${Date.now() - parkedAt} ms`);
		expect(await f.eventsOfType("merge.retried")).toHaveLength(0);
		expect(await landings(run.tip)).toBe(1);
	}, 45_000);
});
