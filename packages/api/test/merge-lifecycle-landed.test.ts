import { afterEach, describe, expect, test } from "bun:test";
import { gitOk } from "@mfw/daemon/git";
import { decisions } from "@mfw/db/schema";
import {
	failAt,
	killAt,
	type Point,
	pauseAt,
} from "./merge-lifecycle-faults.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * Whatever fails around the moment the branch moves, the record follows git:
 * work on main is `merged` and never `cancelled`, lands once, and closes its
 * task; work that is not on main can still be withdrawn.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const POINTS: Point[] = [
	"before_ref",
	"after_ref",
	"after_record",
	"after_close",
];
type Action = "reject" | "move" | "restart";
const ACTIONS: Action[] = ["reject", "move", "restart"];

const LANDED = "This has already landed on “main”. To undo it, revert it.";

/** Commits on main that took `tip` in. */
async function landings(tip: string): Promise<number> {
	const out = await gitOk(["log", "--format=%P", "refs/heads/main"], f.root);
	return out.split("\n").filter((parents) => parents.split(" ").includes(tip))
		.length;
}

async function expectLandedAndRecorded(run: SeededRun) {
	expect(await f.onMain(run.tip)).toBe(true);
	expect(await landings(run.tip)).toBe(1);
	expect((await f.job(run.runId))?.state).toBe("merged");
	expect(await f.status(run.taskId)).toBe("done");
	expect(await f.eventsOfType("merge.completed")).toHaveLength(1);
	expect(await f.eventsOfType("merge.cancelled")).toHaveLength(0);
	const rows = await f.svc.handle.db.select().from(decisions);
	expect(rows.filter((d) => d.action === "merge.cancel")).toHaveLength(0);
}

async function act(run: SeededRun, action: Action) {
	if (action === "reject")
		return f.api("tasks.reject", { id: run.taskId, reason: "not this" });
	if (action === "move")
		return f.api("tasks.move", { id: run.taskId, to: "ready" });
	await f.restart();
	return null;
}

async function settle() {
	await f.drain();
	await f.svc.tasks.refresh();
	await f.svc.mergeQueue.retryParked();
	await f.drain();
}

for (const mode of ["killed", "failing"] as const) {
	for (const point of POINTS) {
		for (const red of [false, true]) {
			for (const action of ACTIONS) {
				test(`${mode} ${point}, main ${red ? "red" : "green"}, then ${action}`, async () => {
					f = await lifecycleFixture();
					const run = await f.seedReview();
					await f.approve(run.taskId);
					if (mode === "killed") {
						await killAt(f, point);
						await f.setMainRed(red);
						await f.restart();
					} else {
						failAt(f, point);
						await f.svc.mergeQueue.tick();
						await f.setMainRed(red);
					}
					const moved = point !== "before_ref";
					expect(await f.onMain(run.tip)).toBe(moved);
					// Startup alone has made the record follow git, paused or not.
					const recovered = moved && mode === "killed";
					if (recovered) await expectLandedAndRecorded(run);
					const reply = await act(run, action);
					await settle();
					if (moved) {
						if (action === "reject") {
							expect(reply?.status).toBe(409);
							expect(reply?.message).toBe(LANDED);
						}
						// A move of a task already closed is an ordinary reopening; one
						// that finds the task still to close is refused.
						const closed = recovered || point === "after_close";
						if (action === "move") {
							expect(reply?.status).toBe(closed ? 200 : 409);
							if (!closed) expect(reply?.message).toBe(LANDED);
						}
						if (action === "move" && closed) {
							expect((await f.job(run.runId))?.state).toBe("merged");
							expect(await f.status(run.taskId)).toBe("ready");
							expect(await landings(run.tip)).toBe(1);
						} else {
							await expectLandedAndRecorded(run);
						}
						return;
					}
					// The branch never moved.
					if (action === "restart") {
						await f.setMainRed(false);
						await settle();
						await expectLandedAndRecorded(run);
						return;
					}
					expect(reply?.status).toBe(200);
					await f.setMainRed(false);
					await settle();
					expect(await f.onMain(run.tip)).toBe(false);
					expect((await f.job(run.runId))?.state).toBe("cancelled");
					expect(await f.status(run.taskId)).toBe("ready");
				}, 60_000);
			}
		}
	}
}

describe("after the branch moved", () => {
	test("a failure never requeues the job", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.approve(run.taskId);
		failAt(f, "after_ref");
		await f.svc.mergeQueue.tick();
		expect((await f.job(run.runId))?.state).not.toBe("queued");
		await f.setMainRed(true);
		expect(await f.svc.mergeQueue.tick()).toBe("paused");
		await expectLandedAndRecorded(run);
	}, 60_000);

	test("a discard of work found on main is refused and records it", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.approve(run.taskId);
		await killAt(f, "after_ref");
		await f.setMainRed(true);
		await f.restart();
		await settle();
		await expectLandedAndRecorded(run);
	}, 60_000);

	test("a merged job whose task is still in review is closed by a scan", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.approve(run.taskId);
		failAt(f, "after_record");
		await f.svc.mergeQueue.tick();
		expect((await f.job(run.runId))?.state).toBe("merged");
		await f.svc.tasks.refresh();
		await expectLandedAndRecorded(run);
	}, 60_000);

	test("a task reopened after it closed stays reopened", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.approve(run.taskId);
		await f.drain();
		await f.ok("tasks.move", { id: run.taskId, to: "ready" });
		await settle();
		await f.restart();
		await settle();
		expect(await f.status(run.taskId)).toBe("ready");
	}, 60_000);

	test("a run with nothing of its own is not taken for landed work", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.setMainRed(true);
		await f.approve(run.taskId);
		// Its pinned commit is the commit it started from: on main from the start.
		const base = await f.mainHead();
		const { mergeJobs, runs } = await import("@mfw/db/schema");
		await f.svc.handle.db
			.update(runs)
			.set({ baseSha: base, verifiedSha: base });
		await f.svc.handle.db.update(mergeJobs).set({ verifiedSha: base });
		const reply = await f.api("tasks.reject", {
			id: run.taskId,
			reason: "not this",
		});
		expect(reply.status).toBe(200);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 60_000);
});

describe("a board scan while the work is landing", () => {
	const scanAt = async (point: "before_check" | Point, to = "ready") => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.approve(run.taskId);
		const barrier = pauseAt(f, point);
		const ticking = f.svc.mergeQueue.tick();
		await barrier.reached;
		f.mfwb("update", run.taskId, `status=${to}`);
		let scanned = false;
		const scan = f.svc.tasks.refresh().then(() => {
			scanned = true;
		});
		await Bun.sleep(300);
		const finishedInside = scanned;
		barrier.release();
		const result = await ticking;
		await scan;
		await settle();
		return { run, result, finishedInside };
	};

	test("a move seen before the final check: nothing lands", async () => {
		const { run } = await scanAt("before_check");
		expect(await f.onMain(run.tip)).toBe(false);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await f.status(run.taskId)).toBe("ready");
		expect(await f.eventsOfType("merge.completed")).toHaveLength(0);
	}, 60_000);

	for (const point of ["before_ref", "after_ref", "after_record"] as const) {
		for (const to of ["ready", "backlog", "archived"]) {
			test(`a move to ${to} seen ${point}: it is landed, and says so`, async () => {
				const { run } = await scanAt(point, to);
				await expectLandedAndRecorded(run);
				const events = await f.eventsOfType("merge.moved_while_landing");
				expect(events.map((e) => e.payload)).toEqual([{ from: to }]);
			}, 60_000);
		}
	}

	/** The scan's cancellation runs before its reconcile: it must ask git itself. */
	test("a hand move seen while landed work is unrecorded records it", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.approve(run.taskId);
		failAt(f, "after_ref");
		await f.svc.mergeQueue.tick();
		expect((await f.job(run.runId))?.state).toBe("merging");
		f.mfwb("update", run.taskId, "status=ready");
		await f.svc.tasks.refresh();
		await expectLandedAndRecorded(run);
	}, 60_000);

	test("a cancelled job never becomes merged, nor a merged one cancelled", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.approve(run.taskId);
		await f.drain();
		const job = await f.job(run.runId);
		expect(
			await f.svc.mergeQueue.cancelForTask(run.taskId, "moved", "human"),
		).toBe(0);
		expect((await f.job(run.runId))?.state).toBe("merged");
		expect(
			await f.svc.mergeQueue.cancelForRun(run.runId, "moved", "host"),
		).toBe(false);
		await expect(f.svc.mergeQueue.abandon(job?.id as number)).rejects.toThrow();
		await expect(f.svc.mergeQueue.retry(job?.id as number)).rejects.toThrow();
		expect((await f.job(run.runId))?.state).toBe("merged");
		expect(await f.eventsOfType("merge.cancelled")).toHaveLength(0);
	}, 60_000);
});
