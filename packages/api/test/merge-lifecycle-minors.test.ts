import { afterEach, describe, expect, test } from "bun:test";
import { events, mergeJobs, runs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { causeOfSentence } from "../../daemon/src/merge-approval.ts";
import { pauseAt } from "./merge-lifecycle-faults.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

async function approved(): Promise<SeededRun> {
	const run = await f.seedReview();
	await f.approve(run.taskId);
	return run;
}

describe("the review screen's answer and the task's status change together", () => {
	test("until the task is closed the job reads as landing; the closing is announced after it", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.setMainRed(true);
		await f.approve(run.taskId);
		await f.setMainRed(false);
		// The branch has moved and the job is recorded; the task is not closed.
		const gate = pauseAt(f, "after_record");
		const landing = f.svc.mergeQueue.tick();
		await gate.reached;
		expect((await f.job(run.runId))?.state).toBe("merged");
		const during = await f.svc.review.bundle(run.taskId);
		expect([during.mergeJob?.state, during.target]).toEqual([
			"merging",
			"main",
		]);
		expect(await f.status(run.taskId)).toBe("review");
		gate.release();
		await landing;
		const after = await f.svc.review.bundle(run.taskId);
		expect([after.mergeJob?.state, await f.status(run.taskId)]).toEqual([
			"merged",
			"done",
		]);
		// The last word about the job comes after the task is done, so a screen
		// that reads both on it reads them closed.
		const progress = await f.eventsOfType("merge.progress");
		expect(progress.at(-1)?.payload.state).toBe("closed");
		const closed = (await f.svc.handle.db.select().from(events)).filter(
			(e) =>
				e.taskId === run.taskId &&
				(e.type === "task.status_changed" || e.type === "merge.progress"),
		);
		expect(closed.at(-1)?.type).toBe("merge.progress");
	}, 60_000);
});

describe("stopping a run whose work is approved and waiting", () => {
	test("is refused with the sentence, and changes nothing", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		await f.setMainRed(true);
		const reply = await f.api("runs.stop", { runId: run.runId });
		expect([reply.status, reply.message]).toEqual([
			409,
			"This is already approved and waiting to land. Reject it first to stop it.",
		]);
		expect((await f.job(run.runId))?.state).toBe("queued");
		expect(await f.status(run.taskId)).toBe("review");
	}, 60_000);

	test("after rejecting it, stopping is no longer refused for the approval", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		await f.ok("tasks.reject", { id: run.taskId, reason: "not this one" });
		const reply = await f.api("runs.stop", { runId: run.runId });
		expect(reply.message ?? "").not.toContain("already approved");
	}, 60_000);
});

/**
 * The guards inside the landing section, each with the state it exists for put
 * there directly, so no earlier check can have seen it.
 */
describe("guards at the moment of landing", () => {
	test.each([
		"cancelled",
		"abandoned",
		"parked",
		"held",
	] as const)("a job found %s inside the section moves nothing", async (state) => {
		f = await lifecycleFixture();
		const run = await approved();
		const head = await f.mainHead();
		const barrier = pauseAt(f, "before_check");
		const ticking = f.svc.mergeQueue.tick();
		await barrier.reached;
		await f.svc.handle.db
			.update(mergeJobs)
			.set({ state })
			.where(eq(mergeJobs.runId, run.runId));
		barrier.release();
		await ticking;
		expect(await f.mainHead()).toBe(head);
		expect((await f.job(run.runId))?.state).toBe(state);
	}, 60_000);

	test("a landing waits for the change already in progress", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		const head = await f.mainHead();
		let finish!: () => void;
		const held = new Promise<void>((resolve) => {
			finish = resolve;
		});
		let entered = false;
		const change = f.svc.mergeQueue.gate.change(run.taskId, async () => {
			entered = true;
			await held;
		});
		const ticking = f.svc.mergeQueue.tick();
		// Long enough for the merge to be built and to reach the section.
		await Bun.sleep(1_500);
		expect(entered).toBe(true);
		expect(await f.mainHead()).toBe(head);
		finish();
		await change;
		expect(await ticking).toBe("merged");
		expect(await f.onMain(run.tip)).toBe(true);
	}, 60_000);

	test("a job whose run row is gone is cancelled", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		const head = await f.mainHead();
		await f.svc.handle.client.execute("PRAGMA foreign_keys=OFF");
		await f.svc.handle.db.delete(runs).where(eq(runs.id, run.runId));
		await f.drain();
		expect(await f.mainHead()).toBe(head);
		const job = await f.job(run.runId);
		expect(job?.state).toBe("cancelled");
		expect(causeOfSentence(job?.error)).toBe("run_gone");
	}, 60_000);
});
