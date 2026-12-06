import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { ulid } from "@mfw/db/ids";
import {
	brainActions,
	decisions,
	engineKv,
	mergeJobs,
	runs,
} from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * Each guard on its own. The queue, board and services are the ones boot
 * wires; a barrier on one of the queue's reads places a change at an exact
 * step. A change made straight on the store skips the cancellation hooks, so
 * only the re-check inside the queue can see it.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const LANDING = "It's landing right now. Try again in a moment.";
const LANDED = "This has already landed on “main”. To undo it, revert it.";
const REASON = "this is not what was asked for";

interface Hooked {
	approvalTask: (taskId: string) => Promise<unknown>;
	verifyMerge?: (job: unknown, sha: string) => Promise<unknown>;
	onLandedPaths?: (paths: readonly string[] | null) => Promise<unknown>;
	onParked: (...args: unknown[]) => Promise<void>;
}
const hooksOf = (fx: LifecycleFixture) =>
	(fx.svc.mergeQueue as unknown as { deps: Hooked }).deps;

function gate() {
	let open!: () => void;
	let reached!: () => void;
	const opened = new Promise<void>((r) => {
		open = r;
	});
	const arrived = new Promise<void>((r) => {
		reached = r;
	});
	const hold = () => {
		reached();
		return opened;
	};
	return { open, arrived, hold };
}

/** Run `during` while the merge commit is verified: after the first check, before the landing section. */
async function whileVerifying(
	during: () => Promise<unknown>,
	verdict: { passed: boolean } = { passed: true },
): Promise<string> {
	const hooks = hooksOf(f);
	const real = hooks.verifyMerge;
	const barrier = gate();
	hooks.verifyMerge = async () => {
		await barrier.hold();
		return verdict;
	};
	const ticking = f.svc.mergeQueue.tick();
	await barrier.arrived;
	await during();
	barrier.open();
	const result = await ticking;
	hooks.verifyMerge = real;
	return result;
}

async function approved(title?: string): Promise<SeededRun> {
	const run = await f.seedReview(title);
	await f.approve(run.taskId);
	return run;
}

const cause = async (runId: string) =>
	(await f.eventsOfType("merge.cancelled")).find((e) => e.runId === runId)
		?.payload.cause ?? null;

const setApproval = async (runId: string, patch: object) => {
	const key = `merge_approval:${runId}`;
	const [row] = await f.svc.handle.db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, key));
	await f.svc.handle.db
		.update(engineKv)
		.set({ value: { ...(row?.value as object), ...patch } })
		.where(eq(engineKv.key, key));
};

const newerRun = async (taskId: string) => {
	await f.svc.handle.db.insert(runs).values({
		id: ulid(),
		kind: "task",
		taskId,
		label: "again",
		model: "sonnet",
		cwd: f.root,
		branch: "mfw/again",
		startedAt: new Date(Date.now() + 1000),
	});
};

/** Every field the approval is re-checked on, changed where only the re-check sees it. */
const BYPASSES: [string, string, (run: SeededRun) => Promise<unknown>][] = [
	[
		"the task's status",
		"moved",
		(run) => f.svc.tasks.store.setStatus(run.taskId, "backlog", null),
	],
	[
		"the task archived",
		"archived",
		(run) => f.svc.tasks.store.setStatus(run.taskId, "archived", null),
	],
	["the task gone", "deleted", (run) => f.svc.tasks.store.remove(run.taskId)],
	[
		"another run's claim on the task",
		"moved",
		(run) =>
			f.svc.tasks.store.patchState(run.taskId, {
				claimedByGroupId: "someone-else",
				claimedAt: Date.now(),
				leaseExpiresAt: null,
			}),
	],
	["a newer run", "new_run", (run) => newerRun(run.taskId)],
	[
		"the commit the approval names",
		"commit_changed",
		(run) => setApproval(run.runId, { commit: "0".repeat(40) }),
	],
	[
		"the run the approval names",
		"run_gone",
		(run) => setApproval(run.runId, { runId: "another" }),
	],
	[
		"the run's verified commit",
		"verification_lost",
		(run) =>
			f.svc.handle.db
				.update(runs)
				.set({ verifiedSha: null })
				.where(eq(runs.id, run.runId)),
	],
];

describe("the re-check inside the landing section", () => {
	test.each(BYPASSES)(
		"%s changed while verifying: nothing lands",
		async (_what, expected, change) => {
			f = await lifecycleFixture();
			const run = await approved();
			const head = await f.mainHead();
			expect(await whileVerifying(() => change(run))).toBe("cancelled");
			expect(await f.mainHead()).toBe(head);
			expect(await f.onMain(run.tip)).toBe(false);
			expect((await f.job(run.runId))?.state).toBe("cancelled");
			expect(await cause(run.runId)).toBe(expected);
		},
		60_000,
	);

	test.each(BYPASSES)(
		"%s changed while queued: the job is not even verified",
		async (_what, expected, change) => {
			f = await lifecycleFixture();
			const run = await approved();
			await change(run);
			let verified = 0;
			const hooks = hooksOf(f);
			hooks.verifyMerge = async () => {
				verified++;
				return { passed: true };
			};
			const head = await f.mainHead();
			expect(await f.svc.mergeQueue.tick()).toBe("cancelled");
			expect(verified).toBe(0);
			expect(await f.mainHead()).toBe(head);
			expect(await cause(run.runId)).toBe(expected);
		},
		60_000,
	);

	test("the job's pin and its approval both moved off the merged commit", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		const head = await f.mainHead();
		const other = "1".repeat(40);
		const result = await whileVerifying(async () => {
			await f.svc.handle.db
				.update(mergeJobs)
				.set({ verifiedSha: other })
				.where(eq(mergeJobs.runId, run.runId));
			await f.svc.handle.db
				.update(runs)
				.set({ verifiedSha: other })
				.where(eq(runs.id, run.runId));
			await setApproval(run.runId, { commit: other });
		});
		expect(result).toBe("cancelled");
		expect(await f.mainHead()).toBe(head);
		expect(await cause(run.runId)).toBe("commit_changed");
	}, 60_000);

	test("main turning red while verifying pauses the job and cancels nothing", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		const head = await f.mainHead();
		expect(await whileVerifying(() => f.setMainRed(true))).toBe("paused");
		expect(await f.mainHead()).toBe(head);
		expect((await f.job(run.runId))?.state).toBe("queued");
		await f.setMainRed(false);
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(true);
	}, 60_000);

	test("a job queued before approvals were recorded has no checks to run: it is withdrawn, and approving again lands it", async () => {
		f = await lifecycleFixture();
		const run = await approved("old");
		// The record as it was: everything but the checks.
		const key = `merge_approval:${run.runId}`;
		const [row] = await f.svc.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, key));
		const {
			checks: _,
			policies: __,
			...old
		} = row?.value as Record<string, unknown>;
		await f.svc.handle.db
			.update(engineKv)
			.set({ value: old })
			.where(eq(engineKv.key, key));
		const head = await f.mainHead();
		// The board scan says so at once, while the branch is still red.
		await f.setMainRed(true);
		await f.svc.tasks.refresh();
		expect(await cause(run.runId)).toBe("checks_unrecorded");
		await f.setMainRed(false);
		await f.drain();
		expect(await f.mainHead()).toBe(head);
		await f.approve(run.taskId);
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(true);
		expect(await f.status(run.taskId)).toBe("done");
	}, 60_000);

	test("one whose saved checks cannot be run as written lands nothing", async () => {
		f = await lifecycleFixture();
		const run = await approved("malformed");
		await setApproval(run.runId, {
			checks: {
				plan: { verifier: "deterministic", checks: [{ run: true }] },
				prefix: null,
			},
		});
		const head = await f.mainHead();
		await f.drain();
		expect(await f.mainHead()).toBe(head);
		expect(await cause(run.runId)).toBe("checks_unrecorded");
	}, 60_000);

	test("checks that vanish between the re-check and the merge land nothing", async () => {
		f = await lifecycleFixture();
		const run = await approved("vanishing");
		const queue = f.svc.mergeQueue as unknown as {
			approvedChecks: () => Promise<null>;
		};
		queue.approvedChecks = async () => null;
		const head = await f.mainHead();
		expect(await f.drain()).toContain("cancelled");
		expect(await f.mainHead()).toBe(head);
		expect(await cause(run.runId)).toBe("checks_unrecorded");
	}, 60_000);
});

describe("withdrawing while the commit is being verified", () => {
	test("the rejection is accepted and the worker does not bring the job back", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		const head = await f.mainHead();
		const result = await whileVerifying(async () => {
			expect((await f.job(run.runId))?.state).toBe("reverifying");
			await f.ok("tasks.reject", { id: run.taskId, reason: REASON });
		});
		expect(result).toBe("cancelled");
		expect(await f.mainHead()).toBe(head);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await f.status(run.taskId)).toBe("ready");
	}, 60_000);

	test.each([
		"review.mergeJob.abandon",
		"runs.discard",
	])("%s, which leaves the task in review: the worker's next write cannot revive the job", async (path) => {
		f = await lifecycleFixture();
		const run = await approved();
		const head = await f.mainHead();
		const jobId = (await f.job(run.runId))?.id;
		const result = await whileVerifying(async () => {
			await f.ok(path, { jobId, runId: run.runId });
			// Nothing on the board changed: only the job says it is over.
			expect(await f.status(run.taskId)).toBe("review");
		});
		expect(result).toBe("cancelled");
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await f.eventsOfType("merge.cancelled")).toHaveLength(1);
		await f.drain();
		expect(await f.mainHead()).toBe(head);
	}, 60_000);

	test("a verification that then fails does not park the cancelled job", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		const result = await whileVerifying(
			() => f.ok("tasks.reject", { id: run.taskId, reason: REASON }),
			{ passed: false },
		);
		expect(result).toBe("cancelled");
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await f.eventsOfType("merge.parked")).toEqual([]);
		expect(await f.svc.mergeQueue.retryParked()).toBe(0);
	}, 60_000);
});

describe("while it is landing", () => {
	const attempts = (run: SeededRun, jobId: number) =>
		[
			["tasks.reject", { id: run.taskId, reason: REASON }],
			["tasks.move", { id: run.taskId, to: "ready" }],
			["tasks.move", { id: run.taskId, to: "archived", discard: true }],
			["tasks.approve", { id: run.taskId }],
			["tasks.discard", { id: run.taskId }],
			["runs.discard", { runId: run.runId }],
			["tasks.remove", { id: run.taskId }],
			["tasks.wipe", { confirm: "wipe the board" }],
			["review.mergeJob.abandon", { jobId }],
		] as const;

	test.each([
		"before the branch moves",
		"after the branch has moved",
	])("%s, every withdrawal is refused with 409 and the work lands", async (when) => {
		f = await lifecycleFixture();
		const run = await approved();
		const jobId = (await f.job(run.runId))?.id as number;
		const hooks = hooksOf(f);
		const real = { ...hooks };
		const barrier = gate();
		if (when === "after the branch has moved") {
			hooks.onLandedPaths = async () => barrier.hold();
		} else {
			// The final check has passed and the branch has not moved.
			const queue = f.svc.mergeQueue as unknown as {
				primaryHasCheckedOut: (target: string) => Promise<boolean>;
			};
			const next = queue.primaryHasCheckedOut.bind(f.svc.mergeQueue);
			queue.primaryHasCheckedOut = async (target) => {
				await barrier.hold();
				return next(target);
			};
		}
		const ticking = f.svc.mergeQueue.tick();
		await barrier.arrived;
		expect(await f.onMain(run.tip)).toBe(when === "after the branch has moved");
		for (const [path, input] of attempts(run, jobId)) {
			const reply = await f.api(path, input);
			expect([path, reply.status, reply.message]).toEqual([path, 409, LANDING]);
		}
		// A bulk move skips the landing card and still moves the rest.
		const other = await f.seedReview("bystander");
		expect(
			await f.ok("tasks.moveMany", {
				ids: [run.taskId, other.taskId],
				from: "review",
				to: "backlog",
			}),
		).toEqual({
			moved: [other.taskId],
			skipped: [{ id: run.taskId, reason: "landing" }],
		});
		barrier.open();
		expect(await ticking).toBe("merged");
		Object.assign(hooks, real);
		expect(await f.onMain(run.tip)).toBe(true);
		expect(await f.status(run.taskId)).toBe("done");
	}, 90_000);

	test("once landed, a rejection is refused with 409 and the task stays done", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		await f.drain();
		const reply = await f.api("tasks.reject", {
			id: run.taskId,
			reason: REASON,
		});
		expect([reply.status, reply.message]).toEqual([409, LANDED]);
		expect(await f.status(run.taskId)).toBe("done");
		expect(f.svc.tasks.pendingFeedback(run.taskId)).toBeNull();
	}, 60_000);
});

describe("the parked job's automatic retry", () => {
	async function parked() {
		const run = await f.seedReview("clash", {
			file: "clash.txt",
			content: "theirs\n",
		});
		await f.approve(run.taskId);
		const mine = await f.commitOnMain("clash.txt", "mine\n");
		expect(await f.svc.mergeQueue.tick()).toBe("parked");
		return { ...run, mine };
	}

	test("skips and cancels a job whose approval no longer holds", async () => {
		f = await lifecycleFixture();
		const run = await parked();
		await f.svc.tasks.store.setStatus(run.taskId, "ready", null);
		expect(await f.svc.mergeQueue.retryParked()).toBe(0);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 90_000);

	test("still retries a job whose approval holds", async () => {
		f = await lifecycleFixture();
		const run = await parked();
		await f.revertOnMain(run.mine);
		expect(await f.svc.mergeQueue.retryParked()).toBe(1);
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(true);
	}, 90_000);

	test("a cancelled job's inbox note is gone", async () => {
		f = await lifecycleFixture();
		const run = await parked();
		// Past its retry budget: this is when the owner is asked.
		await f.svc.handle.db
			.update(mergeJobs)
			.set({ parkRetries: 3 })
			.where(eq(mergeJobs.runId, run.runId));
		const noted = async () =>
			(await f.svc.inbox.list()).filter((i) => i.kind === "merge_parked");
		expect(await noted()).toHaveLength(1);
		await f.ok("tasks.reject", { id: run.taskId, reason: REASON });
		expect(await noted()).toEqual([]);
	}, 90_000);
});

describe("the merge tail", () => {
	test("a job that never merged closes no task", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		await f.ok("tasks.move", { id: run.taskId, to: "backlog" });
		expect(await f.svc.tasks.releaseMerged(run.taskId, run.runId)).toEqual({
			to: null,
			violation: null,
		});
		expect(await f.status(run.taskId)).toBe("backlog");
		// Nor does one still waiting in review.
		const waiting = await approved("waiting");
		await f.svc.tasks.releaseMerged(waiting.taskId, waiting.runId);
		expect(await f.status(waiting.taskId)).toBe("review");
	}, 60_000);

	test.each([
		"backlog",
		"archived",
		"ready",
	] as const)("a merged job is on main: a task moved to %s meanwhile is closed", async (to) => {
		f = await lifecycleFixture();
		const run = await approved();
		await f.svc.handle.db
			.update(mergeJobs)
			.set({ state: "merged" })
			.where(eq(mergeJobs.runId, run.runId));
		await f.svc.tasks.store.setStatus(run.taskId, to, null);
		await f.svc.tasks.releaseMerged(run.taskId, run.runId);
		expect(await f.status(run.taskId)).toBe("done");
		const moved = await f.eventsOfType("merge.moved_while_landing");
		expect(moved.map((e) => e.payload)).toEqual([{ from: to }]);
	}, 60_000);

	test("a task another run now claims is left to that run", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		await f.svc.handle.db
			.update(mergeJobs)
			.set({ state: "merged" })
			.where(eq(mergeJobs.runId, run.runId));
		await f.svc.tasks.store.setStatus(run.taskId, "ready", null);
		await f.svc.tasks.store.patchState(run.taskId, {
			claimedByGroupId: "another",
		});
		await f.svc.tasks.releaseMerged(run.taskId, run.runId);
		expect(await f.status(run.taskId)).toBe("ready");
	}, 60_000);

	test("a task waiting in review for a newer run is left in review", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		await f.svc.handle.db
			.update(mergeJobs)
			.set({ state: "merged" })
			.where(eq(mergeJobs.runId, run.runId));
		await Bun.sleep(1100);
		await f.seedRun(run.taskId);
		await f.svc.tasks.releaseMerged(run.taskId, run.runId);
		expect(await f.status(run.taskId)).toBe("review");
	}, 60_000);
});

describe("other ways to withdraw", () => {
	test("a hand edit of the task file cancels the job at the next board scan", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		const path = f.svc.tasks.store.get(run.taskId)?.path as string;
		const text = await readFile(path, "utf8");
		const edited = text.replace(/^status: .*$/m, "status: backlog");
		expect(edited).not.toBe(text);
		await writeFile(path, edited);
		await f.svc.tasks.refresh();
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(false);
	}, 60_000);

	test("a bulk move cancels", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		await f.ok("tasks.moveMany", {
			ids: [run.taskId],
			from: "review",
			to: "backlog",
		});
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 60_000);

	test("the brain moving the task cancels", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		await f.svc.tasks.setStatusByBrain(run.taskId, "backlog", {
			reason: "later",
			actionId: ulid(),
		});
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		const [event] = await f.eventsOfType("merge.cancelled");
		expect(event?.payload.by).toBe("brain");
	}, 60_000);

	test("a rejection and its cancellation are in the audit trail", async () => {
		f = await lifecycleFixture();
		const run = await approved();
		await f.ok("tasks.reject", { id: run.taskId, reason: REASON });
		const rows = (
			await f.svc.handle.db
				.select()
				.from(decisions)
				.where(eq(decisions.role, "human"))
		).filter((r) => r.taskId === run.taskId);
		expect(rows.map((r) => r.action)).toEqual([
			"tasks.approve",
			"merge.cancel",
			"tasks.reject",
		]);
		expect(rows[1]?.input).toMatchObject({ cause: "rejected" });
	}, 60_000);
});

describe("an approval that travels with the run's claim", () => {
	/** An automatically accepted run, as finalize leaves it: claimed, `merging`. */
	async function accepted(
		over: { file?: string; content?: string } = {},
	): Promise<SeededRun> {
		const task = await f.svc.tasks.create(
			{ title: "auto", status: "ready" },
			{ by: "owner" },
		);
		const run = await f.seedRun(task.id, over);
		await f.svc.tasks.reclaimForRetry(task.id, run.runId);
		await f.svc.registry.transition(run.runId, "merging");
		await enqueue(run);
		return run;
	}
	const enqueue = async (run: SeededRun) => {
		const row = await f.svc.registry.get(run.runId);
		await f.svc.mergeQueue.enqueue({
			runId: run.runId,
			taskId: run.taskId,
			branch: row?.branch as string,
			targetBranch: "main",
		});
	};
	const runState = async (id: string) => (await f.svc.registry.get(id))?.state;
	const claim = async (taskId: string) =>
		(await f.svc.tasks.get(taskId))?.claimedByRunId ?? null;

	test("lands while the claim is held", async () => {
		f = await lifecycleFixture();
		const run = await accepted();
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(true);
		expect(await f.status(run.taskId)).toBe("done");
	}, 60_000);

	test("stopping a run that waits to land is refused and changes nothing", async () => {
		f = await lifecycleFixture();
		const run = await accepted();
		const reply = await f.api("runs.stop", { runId: run.runId });
		expect([reply.status, reply.message]).toEqual([
			409,
			"This is already approved and waiting to land. Move the task to stop it.",
		]);
		expect((await f.job(run.runId))?.state).toBe("queued");
		expect(await runState(run.runId)).toBe("merging");
		expect(await claim(run.taskId)).toBe(run.runId);

		// Moving it is what stops it: the job ends, and so does the run.
		await f.svc.tasks.release(run.taskId, run.runId, "backlog", "human");
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await runState(run.runId)).toBe("completed");
		expect(await claim(run.taskId)).toBeNull();
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(false);

		// The host replaying its enqueue revives nothing, and ends the run again.
		await f.svc.registry.transition(run.runId, "merging");
		await enqueue(run);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await runState(run.runId)).toBe("completed");
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(false);
	}, 60_000);

	test("moving the task with cancelRun cancels the job", async () => {
		f = await lifecycleFixture();
		const run = await accepted();
		await f.ok("tasks.move", {
			id: run.taskId,
			to: "backlog",
			cancelRun: true,
			discard: true,
		});
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(false);
		expect(await f.status(run.taskId)).toBe("backlog");
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await runState(run.runId)).toBe("completed");
	}, 60_000);

	test("a claim the host took away is seen when the job comes to land", async () => {
		f = await lifecycleFixture();
		const run = await accepted();
		await f.svc.tasks.release(run.taskId, run.runId, "ready", "watchdog");
		expect(await f.svc.mergeQueue.tick()).toBe("cancelled");
		expect(await f.onMain(run.tip)).toBe(false);
		expect(await cause(run.runId)).toBe("claim_lost");
	}, 60_000);

	test("a person releasing the claim to another status cancels at once", async () => {
		f = await lifecycleFixture();
		const run = await accepted();
		// Not `merging`, so no stop comes first: the release alone withdraws it.
		await f.svc.registry.transition(run.runId, "completed");
		await f.svc.tasks.release(run.taskId, run.runId, "backlog", "human");
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await cause(run.runId)).toBe("moved");
	}, 60_000);

	test("a new run claiming the task cancels the old job at once", async () => {
		f = await lifecycleFixture();
		const run = await accepted();
		await f.svc.tasks.release(run.taskId, run.runId, "ready", "watchdog");
		expect(await f.svc.tasks.tryClaim(run.taskId, ulid(), 60_000)).toBe(true);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await cause(run.runId)).toBe("new_run");
	}, 60_000);

	test("a held merge's card goes with the cancelled job", async () => {
		f = await lifecycleFixture();
		const run = await accepted({
			file: "package.json",
			content: '{"scripts":{"postinstall":"echo hi"}}\n',
		});
		expect(await f.svc.mergeQueue.tick()).toBe("held");
		const cards = async () =>
			(await f.svc.inbox.list()).filter((i) => i.kind === "brain_decision");
		expect(await cards()).toHaveLength(1);
		const jobId = (await f.job(run.runId))?.id;
		await f.ok("review.mergeJob.abandon", { jobId });
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		expect(await cards()).toEqual([]);
		const [card] = await f.svc.handle.db.select().from(brainActions);
		expect(card?.status).toBe("rejected");
		expect(card?.rejection?.code).toBe("merge_cancelled");
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(false);
	}, 60_000);
});
