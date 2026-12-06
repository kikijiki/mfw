import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PLAIN } from "../../daemon/src/lead/plain-errors.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
} from "./merge-lifecycle-fixture.ts";

/**
 * Rejected or withdrawn work must never land on main. Each test approves over
 * HTTP, withdraws before the merge queue runs, lets the real queue do all it
 * will do, and asks git whether the commit reached main.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const approve = (id: string) => f.approve(id);
const reject = (id: string) =>
	f.ok("tasks.reject", { id, reason: "this is not what was asked for" });

/** The queue runs; main must not have moved at all. */
async function expectNothingLands(tip: string) {
	const head = await f.mainHead();
	await f.drain();
	await f.svc.mergeQueue.retryParked();
	await f.drain();
	expect(await f.mainHead()).toBe(head);
	expect(await f.onMain(tip)).toBe(false);
}

describe("withdrawn work never lands", () => {
	test("approved work lands when nothing is withdrawn", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		const head = await f.mainHead();
		expect(await f.drain()).toContain("merged");
		expect(await f.mainHead()).not.toBe(head);
		expect(await f.onMain(run.tip)).toBe(true);
		expect(await f.status(run.taskId)).toBe("done");
	}, 60_000);

	// A ref the repository cannot be asked about is not a ref that is gone:
	// cancelling would throw away an approval for an outage.
	test("a repository that cannot name the commit cancels nothing", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		// The run's ref, for a while, names a damaged object: git exits 128, not
		// the 1 of a name that is not there.
		const bad = "ab".repeat(20);
		const objects = join(f.root, ".git/objects", bad.slice(0, 2));
		await mkdir(objects, { recursive: true });
		await writeFile(join(objects, bad.slice(2)), "damaged");
		const ref = join(f.root, ".git/refs/mfw/quarantine", run.runId);
		await mkdir(dirname(ref), { recursive: true });
		await writeFile(ref, `${bad}\n`);
		await f.svc.mergeQueue.tick().catch(() => {});
		await writeFile(ref, `${run.tip}\n`);
		expect((await f.job(run.runId))?.state).not.toBe("cancelled");
		await f.svc.mergeQueue.retryParked();
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(true);
	}, 60_000);

	test("rejected at once", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		await reject(run.taskId);
		await expectNothingLands(run.tip);
		expect(await f.status(run.taskId)).toBe("ready");
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect((await f.job(run.runId))?.error).toBe(
			"Landing is cancelled because you rejected it.",
		);
		const [event] = await f.eventsOfType("merge.cancelled");
		expect(event?.payload).toMatchObject({ cause: "rejected", by: "human" });
	}, 60_000);

	test("rejected while main is red", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.setMainRed(true);
		await approve(run.taskId);
		expect(await f.drain()).toEqual(["paused"]);
		await reject(run.taskId);
		await f.setMainRed(false);
		await expectNothingLands(run.tip);
		expect(await f.status(run.taskId)).toBe("ready");
	}, 60_000);

	test("moved to ready", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		await f.ok("tasks.move", { id: run.taskId, to: "ready" });
		await expectNothingLands(run.tip);
		expect(await f.status(run.taskId)).toBe("ready");
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 60_000);

	test.each(["backlog", "blocked"])("moved to %s", async (to) => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		await f.ok("tasks.move", { id: run.taskId, to, reason: "later" });
		await expectNothingLands(run.tip);
		expect(await f.status(run.taskId)).toBe(to);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 60_000);

	test.each([
		"archived",
		"done",
	])("closed as %s, discarding the unmerged work", async (to) => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		await f.ok("tasks.move", { id: run.taskId, to, discard: true });
		await expectNothingLands(run.tip);
		expect(await f.status(run.taskId)).toBe(to);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 60_000);

	test("moved to archived with no branch guard in the way", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		f.svc.tasks.closeGuard = null;
		await f.ok("tasks.move", { id: run.taskId, to: "archived" });
		await expectNothingLands(run.tip);
		expect(await f.status(run.taskId)).toBe("archived");
		expect((await f.job(run.runId))?.error).toBe(
			"Landing is cancelled because the task was archived.",
		);
	}, 60_000);

	test("rejected, then a new run waits in review: the old commit stays off main", async () => {
		f = await lifecycleFixture();
		const first = await f.seedReview();
		await approve(first.taskId);
		await reject(first.taskId);
		const second = await f.seedRun(first.taskId);
		await f.ok("tasks.move", { id: first.taskId, to: "review" });
		await expectNothingLands(first.tip);
		expect(await f.onMain(second.tip)).toBe(false);
		expect(await f.status(first.taskId)).toBe("review");

		// A new approval is a new job, and lands only the new run.
		await approve(first.taskId);
		await f.drain();
		expect(await f.onMain(second.tip)).toBe(true);
		expect(await f.onMain(first.tip)).toBe(false);
		expect((await f.job(first.runId))?.state).toBe("cancelled");
	}, 60_000);

	test("approving the same run again after a cancellation queues a new job", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		const first = await f.job(run.runId);
		await f.ok("tasks.move", { id: run.taskId, to: "backlog" });
		await f.ok("tasks.move", { id: run.taskId, to: "review" });
		await expectNothingLands(run.tip);
		await approve(run.taskId);
		const second = await f.job(run.runId);
		expect(second?.state).toBe("queued");
		expect(second?.id).not.toBe(first?.id);
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(true);
		expect(await f.status(run.taskId)).toBe("done");
	}, 60_000);

	test("rejected while parked, then the automatic retry comes round", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview("clash", {
			file: "clash.txt",
			content: "theirs\n",
		});
		await approve(run.taskId);
		const mine = await f.commitOnMain("clash.txt", "mine\n");
		expect((await f.drain())[0]).toBe("parked");
		expect((await f.job(run.runId))?.state).toBe("parked");
		await reject(run.taskId);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		// The conflict goes away, so a retried job would merge cleanly.
		await f.revertOnMain(mine);
		const head = await f.mainHead();
		expect(await f.svc.mergeQueue.retryParked()).toBe(0);
		await f.drain();
		expect(await f.mainHead()).toBe(head);
		expect(await f.onMain(run.tip)).toBe(false);
		expect(await f.status(run.taskId)).toBe("ready");
	}, 90_000);

	test.each([
		"review.mergeJob.abandon",
		"review.mergeJob.sendToReady",
	])("a parked job: %s ends it abandoned, as before", async (path) => {
		f = await lifecycleFixture();
		const run = await f.seedReview("clash", {
			file: "clash.txt",
			content: "theirs\n",
		});
		await approve(run.taskId);
		const mine = await f.commitOnMain("clash.txt", "mine\n");
		await f.drain();
		const parked = await f.job(run.runId);
		await f.ok(path, { jobId: parked?.id });
		await f.revertOnMain(mine);
		await expectNothingLands(run.tip);
		expect((await f.job(run.runId))?.state).toBe("abandoned");
	}, 90_000);

	test("a queued job can be abandoned: it is cancelled", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		const queued = await f.job(run.runId);
		await f.ok("review.mergeJob.abandon", { jobId: queued?.id });
		await expectNothingLands(run.tip);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect((await f.job(run.runId))?.error).toBe(
			"Landing is cancelled because you abandoned it.",
		);
		expect(await f.status(run.taskId)).toBe("review");
	}, 60_000);

	test("discarded after approval", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		const results = (await f.ok("tasks.discard", {
			id: run.taskId,
		})) as unknown[];
		expect(results).toHaveLength(1);
		await expectNothingLands(run.tip);
		expect((await f.job(run.runId))?.error).toBe(
			"Landing is cancelled because the work was discarded.",
		);
	}, 60_000);

	test("discarded when there is no workspace left to remove", async () => {
		f = await lifecycleFixture();
		const run = await f.seedBranchRun();
		await approve(run.taskId);
		// No workspace to remove: the work the host holds is saved to wip/.
		expect(await f.ok("tasks.discard", { id: run.taskId })).toMatchObject([
			{ removed: false, archive: { sha: run.tip } },
		]);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		await expectNothingLands(run.tip);
		expect(await f.status(run.taskId)).toBe("review");
	}, 60_000);

	test("the approved run alone discarded", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		await f.ok("runs.discard", { runId: run.runId });
		await expectNothingLands(run.tip);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 60_000);

	test("the task deleted", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		await f.ok("tasks.remove", { id: run.taskId });
		// At once, by the person's own delete, before the queue looks.
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		await expectNothingLands(run.tip);
		expect((await f.job(run.runId))?.error).toBe(
			"Landing is cancelled because the task was deleted.",
		);
	}, 60_000);

	test("the board wiped", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		await f.ok("tasks.wipe", { confirm: "wipe the board" });
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		await expectNothingLands(run.tip);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 60_000);

	// The owner's approval is the owner's to end (`owner-decision.ts`).
	test("no move of a token's withdraws an approval", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		const token = (scopes: ("board:write" | "runs:act")[]) =>
			f.as({
				kind: "token",
				id: "token:t1",
				tokenId: "t1",
				name: "ci",
				scopes,
				project: null,
				projectRef: null,
			});
		for (const scopes of [
			["board:write"],
			["board:write", "runs:act"],
		] as const) {
			token([...scopes]);
			for (const to of ["backlog", "ready", "archived", "done", "blocked"]) {
				// 403 where the token could never make the move.
				expect([403, 412]).toContain(
					(await f.api("tasks.move", { id: run.taskId, to })).status,
				);
			}
		}
		const reply = await f.api("tasks.move", { id: run.taskId, to: "ready" });
		expect([reply.status, reply.message]).toEqual([
			412,
			PLAIN.ownersDecisionToken,
		]);
		expect((await f.job(run.runId))?.state).toBe("queued");
		expect(await f.status(run.taskId)).toBe("review");
	}, 60_000);

	test("a token cannot reject, abandon or discard", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await approve(run.taskId);
		const job = await f.job(run.runId);
		f.as({
			kind: "token",
			id: "token:t1",
			tokenId: "t1",
			name: "ci",
			scopes: ["board:write", "runs:act"],
			project: null,
			projectRef: null,
		});
		for (const [path, input] of [
			["tasks.reject", { id: run.taskId, reason: "no thank you at all" }],
			["tasks.discard", { id: run.taskId }],
			["review.mergeJob.abandon", { jobId: job?.id }],
		] as const) {
			expect((await f.api(path, input)).status).toBe(403);
		}
		expect((await f.job(run.runId))?.state).toBe("queued");
	}, 60_000);
});
