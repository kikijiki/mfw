import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent } from "@mfw/db/eventlog";
import { brainActions, events, mergeJobs } from "@mfw/db/schema";
import { and, eq } from "drizzle-orm";
import { cancelSentence } from "../../daemon/src/merge-approval.ts";
import { OWNER } from "../../daemon/test/support/owner.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
} from "./merge-lifecycle-fixture.ts";

/**
 * Every way a merge job ends also closes its run, from every state a job can
 * be in. A run left `merging` with no live job keeps its task and a place
 * among the agents the desk may run, for ever, with nothing on any screen; one
 * an earlier version left that way is closed by the server itself.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const JOB_STATES = [
	"queued",
	"merging",
	"rebasing",
	"reverifying",
	"held",
	"parked",
	"parked, out of retries",
] as const;
type JobState = (typeof JOB_STATES)[number];
const PARKED: readonly JobState[] = ["parked", "parked, out of retries"];

/** A finished run accepted by itself: it holds its task and waits to merge. */
async function waiting(
	state: JobState = "queued",
	over: { file?: string; content?: string } = {},
	labels: string[] = [],
) {
	const task = await f.svc.tasks.create({
		title: `waiting ${state}`,
		status: "ready",
		readyMode: "manual",
		...(labels.length > 0 ? { labels } : {}),
	});
	const run = await f.seedRun(task.id, over);
	expect(await f.svc.tasks.tryClaim(task.id, run.runId, 15 * 60_000)).toBe(
		true,
	);
	await f.svc.registry.transition(run.runId, "merging");
	const row = await f.svc.registry.get(run.runId);
	await f.svc.mergeQueue.enqueue({
		runId: run.runId,
		taskId: task.id,
		branch: row?.branch as string,
		targetBranch: "main",
	});
	const parked = state.startsWith("parked");
	await f.svc.handle.db
		.update(mergeJobs)
		.set({
			state: parked ? "parked" : (state as "queued"),
			parkRetries: state === "parked" ? 1 : parked ? 3 : 0,
		})
		.where(eq(mergeJobs.runId, run.runId));
	const job = await f.job(run.runId);
	return { ...run, jobId: job?.id as number, branch: row?.branch as string };
}

/** What the run still holds; all empty or false once it is closed. */
async function left(run: { runId: string; taskId: string }) {
	const job = await f.job(run.runId);
	const task = await f.svc.tasks.get(run.taskId);
	return {
		job: ["merged", "abandoned", "cancelled"].includes(job?.state ?? "")
			? "ended"
			: job?.state,
		merging: (await f.svc.registry.get(run.runId))?.state === "merging",
		claimed: task?.claimedByGroupId === run.runId,
		places: (await f.svc.scheduler.status()).inFlight,
	};
}

const CLOSED = { job: "ended", merging: false, claimed: false, places: 0 };

type Run = Awaited<ReturnType<typeof waiting>>;
const ENDS: {
	how: string;
	from: readonly JobState[];
	end: (run: Run) => Promise<unknown>;
}[] = [
	{
		how: "the owner stops merging it",
		from: JOB_STATES,
		end: (run) => f.ok("review.mergeJob.abandon", { jobId: run.jobId }),
	},
	{
		how: "the owner sends the task back to be redone",
		from: PARKED,
		end: (run) => f.ok("review.mergeJob.sendToReady", { jobId: run.jobId }),
	},
	{
		how: "the task is moved, its run cancelled with it",
		from: JOB_STATES,
		end: (run) =>
			f.ok("tasks.move", {
				id: run.taskId,
				to: "backlog",
				reason: "later",
				cancelRun: true,
			}),
	},
	{
		how: "the work is discarded",
		from: JOB_STATES,
		end: (run) =>
			f.svc.mergeQueue.cancelForRun(run.runId, "discarded", "human"),
	},
	{
		how: "a retry finds its approval no longer holds",
		from: ["parked"],
		end: async (run) => {
			await f.svc.handle.db
				.update(mergeJobs)
				.set({ verifiedSha: "0".repeat(40) })
				.where(eq(mergeJobs.id, run.jobId));
			await f.svc.mergeQueue.retryParked();
		},
	},
];

describe("however a merge job ends, its run is closed with it", () => {
	for (const { how, from, end } of ENDS)
		test(how, async () => {
			f = await lifecycleFixture();
			const open: string[] = [];
			for (const state of from) {
				const run = await waiting(state);
				// At once: nothing else has had to come by.
				await end(run);
				const now = await left(run);
				if (JSON.stringify(now) !== JSON.stringify(CLOSED))
					open.push(`${state}: ${JSON.stringify(now)}`);
			}
			expect(open).toEqual([]);
		}, 120_000);

	test("the owner declines a merge held for approval", async () => {
		f = await lifecycleFixture();
		// An agent's settings are what the host executes: the queue holds it.
		const run = await waiting("queued", {
			file: ".envrc",
			content: "use flake\n",
		});
		await f.drain();
		expect((await f.job(run.runId))?.state).toBe("held");
		const [card] = await f.svc.handle.db
			.select()
			.from(brainActions)
			.where(eq(brainActions.status, "held"));

		await f.svc.brainRuntime.actions.resolveHeld({
			by: OWNER,
			actionId: card?.id as string,
			approve: false,
			reason: "no",
		});

		expect(await left(run)).toEqual(CLOSED);
	}, 60_000);

	test("a finalize step replayed over an abandoned job closes the run it marked again", async () => {
		f = await lifecycleFixture();
		const run = await waiting("parked");
		await f.ok("review.mergeJob.abandon", { jobId: run.jobId });
		await f.svc.registry.transition(run.runId, "merging");

		await f.svc.mergeQueue.enqueue({
			runId: run.runId,
			taskId: run.taskId,
			branch: run.branch,
			targetBranch: "main",
		});

		expect(await left(run)).toEqual(CLOSED);
		// Closed saying how the job ended, which the run is there to show: the
		// owner abandoned it, not that it is gone.
		const closes = (await f.eventsOfType("run.state_changed")).filter(
			(e) => e.runId === run.runId && e.payload.from === "merging",
		);
		expect(closes.at(-1)?.payload.note).toBe(cancelSentence("abandoned"));
	}, 60_000);

	test("two stopped parked merges free both places at the default cap", async () => {
		f = await lifecycleFixture();
		const first = await waiting("parked");
		const second = await waiting("parked");
		expect((await f.svc.scheduler.status()).inFlight).toBe(2);

		for (const run of [first, second])
			await f.ok("review.mergeJob.abandon", { jobId: run.jobId });

		expect((await f.svc.scheduler.status()).inFlight).toBe(0);
	}, 60_000);

	test("only one place writes each way of ending a job", () => {
		const source = readFileSync(
			join(import.meta.dir, "../../daemon/src/merge-queue.ts"),
			"utf8",
		);
		for (const state of ["abandoned", "cancelled", "merged"])
			expect([
				state,
				source.match(new RegExp(`\\.set\\(\\{ state: "${state}"`, "g"))?.length,
			]).toEqual([state, 1]);
	});
});

/** The job ended as an earlier version ended it: the record and its event, and nothing about the run. */
async function endedLongAgo(run: Run, state: "abandoned" | "cancelled") {
	await f.svc.handle.withTx(async (tx) => {
		await tx
			.update(mergeJobs)
			.set({ state })
			.where(eq(mergeJobs.id, run.jobId));
		await appendEvent(tx, {
			type: state === "abandoned" ? "merge.abandoned" : "merge.cancelled",
			taskId: run.taskId,
			runId: run.runId,
			payload: {
				target: "main",
				...(state === "cancelled"
					? { cause: "abandoned", by: "human", reason: "x" }
					: {}),
			},
		} as Parameters<typeof appendEvent>[1]);
	});
}

/** The run has been `merging` for an hour. */
async function longMerging(runId: string) {
	await f.svc.handle.db
		.update(events)
		.set({ ts: new Date(Date.now() - 3_600_000) })
		.where(and(eq(events.runId, runId), eq(events.type, "run.state_changed")));
}

describe("a board that refuses to take the card back still lets the run close", () => {
	/**
	 * While runs wait to merge, the board gains a rule: a card goes to these
	 * columns only with the label `ok`.
	 */
	async function ruled(columns: ("ready" | "review")[]) {
		await f.restart(() => {
			const path = join(f.root, "board.yaml");
			const rules = columns
				.map(
					(to) =>
						`      - { id: ${to}-labelled, field: labels, when: { status: ${to} }, must_match: '^ok$' }\n`,
				)
				.join("");
			writeFileSync(
				path,
				readFileSync(path, "utf8").replace(
					"    slugFrom: title\n",
					() => `    slugFrom: title\n    rules:\n${rules}`,
				),
			);
		});
	}

	/** A run waiting to merge, its card in progress, claimed and without that label. */
	async function unlabelled(state: JobState) {
		const run = await waiting(state, {}, ["other"]);
		const card = await f.svc.tasks.get(run.taskId);
		expect([card?.status, card?.claimedByGroupId]).toEqual([
			"in_progress",
			run.runId,
		]);
		return run;
	}

	for (const state of ["queued", "parked"] as const)
		test(`ready is refused (${state}): the card goes to review, and nothing is left held`, async () => {
			f = await lifecycleFixture();
			const run = await unlabelled(state);
			await ruled(["ready"]);
			const job = (await f.job(run.runId))?.id as number;

			await f.ok("review.mergeJob.abandon", { jobId: job });

			expect(await left(run)).toEqual(CLOSED);
			expect(await f.status(run.taskId)).toBe("review");
		}, 90_000);

	test("ready and review are both refused: the card stays where it is, unclaimed, and the run says so", async () => {
		f = await lifecycleFixture();
		const run = await unlabelled("parked");
		await ruled(["ready", "review"]);

		await f.ok("review.mergeJob.abandon", { jobId: run.jobId });

		expect(await left(run)).toEqual(CLOSED);
		expect(await f.status(run.taskId)).toBe("in_progress");
		expect((await f.svc.tasks.get(run.taskId))?.claimedByRunId).toBeNull();
		expect((await f.svc.registry.get(run.runId))?.note).toContain(
			"The board refused to move its card",
		);
	}, 90_000);

	test("a run left with no job whose card cannot go to review lets go of it too", async () => {
		f = await lifecycleFixture();
		const run = await unlabelled("queued");
		await ruled(["review"]);
		await f.svc.handle.db.delete(mergeJobs).where(eq(mergeJobs.id, run.jobId));
		await longMerging(run.runId);

		await f.svc.mergeQueue.reconcile();

		expect((await f.svc.registry.get(run.runId))?.state).toBe("completed");
		expect((await f.svc.tasks.get(run.taskId))?.claimedByGroupId).toBeNull();
		expect((await f.svc.scheduler.status()).inFlight).toBe(0);
		expect((await f.svc.registry.get(run.runId))?.note).toContain(
			"The board refused to move its card",
		);
	}, 90_000);
});

describe("a run already left merging with nothing to merge is closed by the server", () => {
	for (const state of ["abandoned", "cancelled"] as const)
		for (const when of ["at the next pass", "at boot"] as const)
			test(`its job was ${state} with the run left open: ${when}`, async () => {
				f = await lifecycleFixture();
				const run = await waiting("parked");
				await endedLongAgo(run, state);
				expect((await left(run)).places).toBe(1);

				if (when === "at boot") await f.restart();
				else await f.svc.mergeQueue.reconcile();

				expect(await left(run)).toEqual(CLOSED);
				expect((await f.svc.registry.get(run.runId))?.state).toBe("completed");
			}, 60_000);

	test("its job was recorded merged and closed, and the run marked merging again", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		await f.drain();
		await f.svc.registry.transition(run.runId, "merging");
		await longMerging(run.runId);

		await f.svc.mergeQueue.reconcile();

		expect(await left(run)).toEqual(CLOSED);
	}, 60_000);

	/** A crash between the run's `merging` and its job's row. */
	async function noJob() {
		const run = await waiting();
		await f.svc.handle.db.delete(mergeJobs).where(eq(mergeJobs.id, run.jobId));
		return run;
	}

	const handedOver = async (run: Run) => {
		expect((await f.svc.registry.get(run.runId))?.state).toBe("completed");
		expect(await f.status(run.taskId)).toBe("review");
		expect((await f.svc.scheduler.status()).inFlight).toBe(0);
		// And it is on the desk, to be reviewed.
		expect(
			(await f.svc.inbox.list()).filter(
				(i) => i.taskId === run.taskId && i.attention === "act",
			),
		).toHaveLength(1);
	};

	test("with no job at all, a restart hands the work to a person, and nothing is merged", async () => {
		f = await lifecycleFixture();
		const run = await noJob();

		await f.restart();

		await handedOver(run);
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(false);
		await f.ok("tasks.approve", { id: run.taskId });
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(true);
	}, 90_000);

	test("while the server runs, only once the job is long overdue", async () => {
		f = await lifecycleFixture();
		const run = await noJob();

		await f.svc.mergeQueue.reconcile();
		expect((await f.svc.registry.get(run.runId))?.state).toBe("merging");

		await longMerging(run.runId);
		await f.svc.mergeQueue.reconcile();
		await handedOver(run);
	}, 60_000);

	test("merging said again after the job ended is no new wait: the run is closed as the job ended", async () => {
		f = await lifecycleFixture();
		const run = await waiting("parked");
		await endedLongAgo(run, "abandoned");
		// Finalization says `merging` once more when its step is replayed.
		await f.svc.registry.transition(run.runId, "merging");

		await f.svc.mergeQueue.reconcile();

		expect(await left(run)).toEqual(CLOSED);
	}, 60_000);

	test("a card the stranded run no longer claims stays where it was put", async () => {
		f = await lifecycleFixture();
		const run = await noJob();
		await f.svc.tasks.release(run.taskId, run.runId, "backlog", "scheduler");
		await longMerging(run.runId);

		await f.svc.mergeQueue.reconcile();

		expect((await f.svc.registry.get(run.runId))?.state).toBe("completed");
		expect(await f.status(run.taskId)).toBe("backlog");
	}, 60_000);

	test("a run just sent back to merging over an ended job is left for its new job", async () => {
		f = await lifecycleFixture();
		const run = await waiting("parked");
		await f.ok("review.mergeJob.abandon", { jobId: run.jobId });
		await f.svc.registry.transition(run.runId, "merging");

		await f.svc.mergeQueue.reconcile();

		expect((await f.svc.registry.get(run.runId))?.state).toBe("merging");
	}, 60_000);

	test("a run with a job that can still land is left alone, however long it waits", async () => {
		f = await lifecycleFixture();
		const run = await waiting("held");
		await longMerging(run.runId);

		await f.restart();
		await f.svc.mergeQueue.reconcile();

		expect((await f.svc.registry.get(run.runId))?.state).toBe("merging");
		expect((await f.job(run.runId))?.state).toBe("held");
	}, 60_000);
});
