import "../../daemon/test/support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { engineKv, mergeJobs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { git } from "../../daemon/src/git.ts";
import { PLAIN } from "../../daemon/src/lead/plain-errors.ts";
import {
	type GroupFixture,
	groupFixture,
} from "../../daemon/test/support/group-fixture.ts";
import { type Picked, pickedPair, settledPair } from "./group-pick-fixture.ts";

/**
 * The commit that lands for an attempt group is the picked one or nothing:
 * while a pick stands, the review acts on the picked attempt, no other is
 * approved or queued by any route, and the group closes as its pick ends.
 * Real boot, real attempts, real merge queue.
 */

let f: GroupFixture;
afterEach(async () => {
	await f?.cleanup();
});

const start = async () => {
	f = await groupFixture();
	return f;
};

/** Everything the invariant asks once the queue has done all it will. */
async function landsThePickAlone(p: Picked) {
	await p.drain();
	expect(await p.landed()).toBe(p.winner);
	await p.passes(2);
	expect(await p.group()).toMatchObject({
		status: "merged",
		winnerRunId: p.runIds[p.winner],
	});
	expect((await p.jobs()).filter((j) => j.attempt !== p.winner)).toEqual([]);
}

describe("a pick of the older attempt", () => {
	// As on the branch this one is merged into: a review gate, pick A, approve.
	test.each([
		"owner",
		"lead",
	] as const)("behind a review gate, picked by the %s: the review shows it, and approving lands it", async (by) => {
		await start();
		const p = await pickedPair(f, { by, task: { requireReview: true } });
		expect(await p.task()).toBe("review");

		const bundle = await p.bundle();
		expect(bundle.run?.runId).toBe(p.runIds[0] as string);
		expect(bundle.pick).toEqual({ runId: p.runIds[0] as string });

		// A page that shows the other attempt, or a call that names its commit.
		expect(await p.approve(1)).toBe(PLAIN.otherAttemptPicked);
		expect(await p.jobs()).toEqual([]);

		expect(await p.approve()).toBe("queued");
		await landsThePickAlone(p);
		expect(await p.task()).toBe("done");
	}, 200_000);

	test("waiting for the project-checks answer: the review says so, the other attempt is refused, and the answer lands the pick", async () => {
		await start();
		const p = await pickedPair(f, {
			by: "owner",
			parked: true,
			before: async () => {
				await f.svc.handle.withTx((tx) =>
					tx
						.delete(engineKv)
						.where(eq(engineKv.key, "checks_baseline:project")),
				);
			},
		});
		await p.passes(2);
		expect(await p.task()).toBe("review");
		const bundle = await p.bundle();
		expect(bundle.run?.runId).toBe(p.runIds[0] as string);
		expect(bundle.mergeJob).toMatchObject({
			state: "queued",
			waits: "never_accepted",
		});
		expect(await p.approve(1)).toBe(PLAIN.otherAttemptPicked);

		await f.svc.mergeQueue.ownerAcceptsProjectChecks();
		await landsThePickAlone(p);
		expect(await p.task()).toBe("done");
	}, 200_000);

	test.each([
		["the other attempt passed", [] as number[]],
		["the other attempt failed verification", [1]],
	])(
		"held for the task's checks, when %s: nothing but the pick is approved",
		async (_name, fail) => {
			await start();
			const p = await pickedPair(f, {
				by: "owner",
				fail,
				task: { createdBy: "brain:seed" },
				before: async (taskId) => {
					const key = `checks_baseline:task:${taskId}`;
					const value = { lost: true };
					await f.svc.handle.withTx((tx) =>
						tx
							.insert(engineKv)
							.values({ key, value, updatedAt: new Date() })
							.onConflictDoUpdate({ target: engineKv.key, set: { value } }),
					);
				},
			});
			expect(await p.task()).toBe("review");
			expect((await p.bundle()).run?.runId).toBe(p.runIds[0] as string);
			await p.passes(2);
			expect(await p.group()).toMatchObject({ status: "selecting" });
			expect(await p.approve(1)).toBe(PLAIN.otherAttemptPicked);
			expect(await p.jobs()).toEqual([]);
			expect(await p.approve()).toBe("queued");
			await landsThePickAlone(p);
		},
		200_000,
	);

	test("held by a red branch: the other attempt is refused, and the pick lands once it lifts", async () => {
		await start();
		const p = await pickedPair(f, {
			by: "owner",
			parked: true,
			before: async () => {
				const value = { red: true, since: 1, branch: "main" };
				await f.svc.handle.withTx((tx) =>
					tx
						.insert(engineKv)
						.values({ key: "main_red", value, updatedAt: new Date() }),
				);
			},
		});
		await p.passes(2);
		expect((await p.bundle()).mergeJob).toMatchObject({
			state: "queued",
			paused: { by: "red" },
		});
		expect(await p.approve(1)).toBe(PLAIN.otherAttemptPicked);
		await f.svc.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, "main_red")),
		);
		await landsThePickAlone(p);
	}, 200_000);

	test("through a restart, and a parked landing tried again", async () => {
		await start();
		const p = await pickedPair(f, {
			by: "owner",
			task: { requireReview: true },
		});
		await f.restart();
		expect((await p.bundle()).run?.runId).toBe(p.runIds[0] as string);
		expect(await p.approve(1)).toBe(PLAIN.otherAttemptPicked);

		expect(await p.approve()).toBe("queued");
		const queue = f.svc.mergeQueue as unknown as {
			process: (job: unknown) => Promise<unknown>;
			park: (job: unknown, reason: string, kind: "reverify") => Promise<void>;
		};
		const real = queue.process;
		queue.process = async (job) => {
			await queue.park(job, "a check was killed", "reverify");
			return "parked";
		};
		await f.svc.mergeQueue.tick();
		queue.process = real;
		expect((await p.jobs())[0]).toMatchObject({ attempt: 0, state: "parked" });
		await p.passes(1);
		expect(await p.group()).toMatchObject({ status: "selecting" });
		expect(await p.approve(1)).not.toBe("queued");
		await f.svc.mergeQueue.retryParked();
		await landsThePickAlone(p);
	}, 200_000);

	test("returned to review by the queue: the pick stands, and approving it again lands it", async () => {
		await start();
		// An agent's task, whose landing nobody clicked.
		const p = await pickedPair(f, {
			by: "lead",
			task: { createdBy: "brain:seed" },
			pause: true,
		});
		const [job] = await f.svc.handle.db.select().from(mergeJobs);
		await (
			f.svc.mergeQueue as unknown as {
				cancel(job: unknown, cause: string, actor: string): Promise<unknown>;
			}
		).cancel(job, "needs_owner", "host");
		expect(await p.task()).toBe("review");
		await p.passes(2);
		expect(await p.group()).toMatchObject({ status: "selecting" });
		expect((await p.bundle()).run?.runId).toBe(p.runIds[0] as string);
		expect(await p.approve(1)).toBe(PLAIN.otherAttemptPicked);
		await p.resume();
		expect(await p.approve()).toBe("queued");
		await landsThePickAlone(p);
	}, 200_000);
});

describe("the merge queue itself", () => {
	test("makes no job for another attempt, and cancels one it finds, leaving the pick's claim alone", async () => {
		await start();
		const p = await pickedPair(f, {
			by: "lead",
			task: { createdBy: "brain:seed" },
			pause: true,
		});
		const other = await f.svc.registry.get(p.runIds[1] as string);
		const enqueue = () =>
			f.svc.mergeQueue.enqueue({
				runId: other?.id as string,
				taskId: p.taskId,
				branch: other?.branch as string,
				targetBranch: "main",
			});
		await expect(enqueue()).rejects.toThrow(PLAIN.otherAttemptPicked);
		expect((await p.jobs()).map((j) => j.attempt)).toEqual([0]);
		// Another route to it: the lead's own approval of a settled run.
		expect(
			await f.svc.brainRuntime.executor.approveSettled(other?.id as string),
		).toMatchObject({ approved: false });

		// A job another version of mfw made for it.
		await f.svc.handle.withTx((tx) =>
			tx.insert(mergeJobs).values({
				runId: other?.id as string,
				taskId: p.taskId,
				branch: other?.branch as string,
				targetBranch: "main",
				verifiedSha: other?.verifiedSha ?? null,
				enqueuedAt: new Date(0),
				updatedAt: new Date(0),
			}),
		);
		await p.resume();
		await p.drain();
		expect(await p.landed()).toBe(0);
		expect(await p.jobs()).toMatchObject([
			{ attempt: 0, state: "merged" },
			{ attempt: 1, state: "cancelled" },
		]);
	}, 200_000);

	test("once the pick has landed, no other attempt is approved before the group is closed, or after", async () => {
		await start();
		const p = await pickedPair(f, {
			by: "owner",
			task: { requireReview: true },
		});
		expect(await p.approve()).toBe("queued");
		await p.drain();
		expect(await p.landed()).toBe(0);
		const other = await f.svc.registry.get(p.runIds[1] as string);
		const enqueue = () =>
			f.svc.mergeQueue.enqueue({
				runId: other?.id as string,
				taskId: p.taskId,
				branch: other?.branch as string,
				targetBranch: "main",
				ownerApproved: "select_winner",
			});
		await expect(enqueue()).rejects.toThrow();
		await p.passes(2);
		expect(await p.group()).toMatchObject({ status: "merged" });
		await expect(enqueue()).rejects.toThrow(PLAIN.otherAttemptLanded);
		expect((await p.jobs()).map((j) => j.attempt)).toEqual([0]);
	}, 200_000);
});

describe("how a pick ends", () => {
	test("rejected: the group closes at once, and the rejected attempt is not what the task lands next", async () => {
		await start();
		const p = await pickedPair(f, {
			by: "owner",
			task: { requireReview: true },
		});
		await p.api.tasks.reject({
			project: f.svc.name,
			id: p.taskId,
			reason: "not this",
		});
		expect(await p.group()).toMatchObject({ status: "abandoned" });
		expect(await p.task()).toBe("ready");
		expect((await p.bundle()).pick).toBeNull();
		await p.drain();
		const tree = await git(["ls-tree", "--name-only", "main"], f.root);
		expect(tree.stdout).not.toContain("feature.txt");
	}, 200_000);

	test("sent back on the board, even if the task comes to review again before a pass looks", async () => {
		await start();
		const p = await pickedPair(f, {
			by: "owner",
			task: { requireReview: true },
		});
		const project = f.svc.name;
		await p.api.tasks.move({ project, id: p.taskId, to: "backlog" });
		await p.api.tasks.move({ project, id: p.taskId, to: "review" });
		expect((await p.bundle()).pick).toBeNull();
		await p.passes(1);
		expect(await p.group()).toMatchObject({ status: "abandoned" });
	}, 200_000);

	test("an approval with no pick yet is the pick: the group follows it to merged", async () => {
		await start();
		const p = await settledPair(f, { parked: true });
		expect(await p.group()).toMatchObject({ status: "open" });
		expect(await p.approve()).toBe("queued");
		const [job] = await p.jobs();
		const winner = job?.attempt as number;
		expect(await p.group()).toMatchObject({
			status: "selecting",
			winnerRunId: p.runIds[winner],
		});
		// Nothing else can be picked or approved for it now.
		await expect(
			p.api.groups.selectWinner({
				project: f.svc.name,
				groupId: p.groupId,
				runId: p.runIds[1 - winner] as string,
				commit: await p.commit(1 - winner),
			}),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		p.winner = winner;
		await landsThePickAlone(p);
	}, 200_000);
});
