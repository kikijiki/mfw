import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainActionService } from "@mfw/daemon/brain-runtime/actions";
import {
	guardWithRecords,
	registerGuardRepo,
} from "@mfw/daemon/claims-evidence";
import { settleParkedMerge } from "@mfw/daemon/finalize/settle-event";
import { git, gitOk } from "@mfw/daemon/git";
import { silentLogger } from "@mfw/daemon/log";
import { Maintenance } from "@mfw/daemon/maintenance";
import { MergeQueue } from "@mfw/daemon/merge-queue";
import { ReviewService } from "@mfw/daemon/review";
import { RunRegistry } from "@mfw/daemon/run-registry";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { openProjectDb } from "@mfw/db/client";
import { appendEvent, EventBus } from "@mfw/db/eventlog";
import { ulid } from "@mfw/db/ids";
import {
	brainActions,
	decisions,
	engineKv,
	mergeJobs,
	runs,
} from "@mfw/db/schema";
import { and, eq } from "drizzle-orm";
import { runChecksKey } from "../../daemon/src/run-checks.ts";
import { MFW_EXCLUDE, makeTasks } from "../../daemon/test/fixtures/board.ts";
import { noProjectChecks } from "../../daemon/test/fixtures/merge-approval.ts";
import { OWNER } from "../../daemon/test/support/owner.ts";
import { createCaller } from "../src/root.ts";

/**
 * An approval backs a sentence only while it stands for the CURRENT work. Each
 * way the work can stop being what was approved is driven through the real
 * service that does it: the `tasks.approve` and `tasks.reject` routes, the
 * merge queue (park, abandon, send to ready, land), the task service, the
 * red-main breaker, the answer on the queue's card, and git for a revert.
 * Nothing here writes a withdrawal by hand.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) await c();
});

async function world() {
	const root = await mkdtemp(join(tmpdir(), "mfw-approval-live-"));
	await git(["init", "-q", "-b", "main"], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "base.txt"), "base\n");
	await git(["add", "-A"], root);
	await git(["commit", "-q", "-m", "init"], root);
	await writeFile(join(root, ".git/info/exclude"), MFW_EXCLUDE);
	const mfwDir = join(root, ".mfw");
	const handle = await openProjectDb(mfwDir);
	cleanups.push(async () => {
		handle.close();
		await rm(root, { recursive: true, force: true });
	});
	const bus = new EventBus();
	const log = silentLogger();
	registerGuardRepo(handle.db, root);
	const tasks = await makeTasks(handle, bus, mfwDir);
	const registry = new RunRegistry({
		handle,
		bus,
		runsDir: join(mfwDir, "runs"),
	});
	/** What `verifyMerge` says: false parks a job without touching its commit. */
	const verdict = { merge: true };
	const mergeQueue: MergeQueue = new MergeQueue({
		handle,
		bus,
		projectRoot: root,
		log,
		ledger: tasks.cardLedger,
		approvalTask: (taskId) => tasks.approvalTask(taskId),
		checkPolicy: noProjectChecks,
		reverify: async () => ({ passed: true }),
		verifyMerge: async () => ({ passed: verdict.merge, detail: "no" }),
		onMerged: async (job) => {
			if (job.taskId) await tasks.releaseMerged(job.taskId, job.runId);
		},
		onParked: async (job, reason, kind) => {
			await settleParkedMerge(
				{ handle, bus, registry, tasks, mergeQueue, log },
				job,
				reason,
				kind,
			);
		},
		sendTaskToReady: async (job) => {
			if (job.taskId)
				await tasks.move(
					job.taskId,
					"ready",
					"human",
					"merge parked, sent back to ready",
				);
		},
		landingRoot: join(root, ".git", "mfw-landing"),
	});
	const review = new ReviewService({
		handle,
		registry,
		tasks,
		projectRoot: root,
		mergeQueue,
	});
	const maintenance = new Maintenance({
		handle,
		bus,
		tasks,
		registry,
		log,
		projectRoot: root,
	} as unknown as ConstructorParameters<typeof Maintenance>[0]);
	const svc = {
		name: "demo",
		handle,
		bus,
		log,
		tasks,
		registry,
		mergeQueue,
		review,
		integrationBranch: "main",
		supervisor: { wake() {}, requestMaintenance() {} },
	} as unknown as ProjectServices;
	const caller = createCaller({
		orchestrator: {
			list: () => [svc],
			get: () => svc,
		} as unknown as Orchestrator,
	});

	let attempt = 0;
	/** A finished, verified run of the task that now waits for review. */
	const work = async (
		taskId: string,
		files: Record<string, string> = {
			[`${taskId}-${attempt + 1}.txt`]: "work\n",
		},
	) => {
		const name = `mfw/${taskId}-${++attempt}`;
		const wt = join(root, "workspaces", name);
		await git(["worktree", "add", "-q", "-b", name, wt, "main"], root);
		for (const [file, content] of Object.entries(files))
			await writeFile(join(wt, file), content);
		await git(["add", "-A", "-f"], wt);
		await git(["commit", "-q", "-m", `work on ${name}`], wt);
		const sha = await gitOk(["rev-parse", "HEAD"], wt);
		const runId = ulid();
		// The host holds a run's work as its quarantine ref.
		await git(["update-ref", `refs/mfw/quarantine/${runId}`, sha], root);
		await handle.db.insert(runs).values({
			id: runId,
			kind: "task",
			taskId,
			label: name,
			model: "sonnet",
			cwd: wt,
			workspacePath: wt,
			branch: name,
			baseSha: await gitOk(["rev-parse", "main"], root),
			integrationBranch: "main",
			verifiedSha: sha,
			attempt,
			startedAt: new Date(Date.now() + attempt),
		});
		// A project its owner added, and a task they made.
		await mergeQueue.ownerAcceptsProjectChecks();
		await mergeQueue.taskCreated(
			taskId,
			"owner",
			(await tasks.approvalTask(taskId))?.taskPlan ?? null,
		);
		// Inserted by hand, so given the record a started run has.
		const starting = await mergeQueue.startingChecks(taskId);
		await handle.withTx((tx) =>
			tx.insert(engineKv).values({
				key: runChecksKey(runId),
				value: starting as unknown as Record<string, unknown>,
				updatedAt: new Date(),
			}),
		);
		await handle.withTx((tx) =>
			appendEvent(tx, {
				type: "verify.check",
				taskId,
				runId,
				payload: { check: "test", passed: true },
			}),
		);
		expect(await tasks.tryClaim(taskId, runId, 60_000)).toBe(true);
		await tasks.release(taskId, runId, "review", "scheduler", "review gate");
		return { runId, sha, name, wt };
	};
	const task = async () => {
		const created = await tasks.create({ title: "Wire the thing" });
		await tasks.move(created.id, "ready", "human");
		return created.id;
	};
	const marked = async (text: string) =>
		(
			await guardWithRecords(handle.db, text, {
				author: "brain",
				subject: null,
			})
		).text.includes("no host record");
	/** The sentences the verifier saw stay unmarked after the work was gone. */
	const claims = (id: string) => [
		`${id} is approved.`,
		`${id} has the owner's approval.`,
		`The changes for ${id} were approved by the owner.`,
	];
	const expectBacked = async (id: string) => {
		for (const text of claims(id))
			expect([text, await marked(text)]).toEqual([text, false]);
	};
	const expectMarked = async (id: string) => {
		for (const text of claims(id))
			expect([text, await marked(text)]).toEqual([text, true]);
	};
	/** As the review screen approves: the commit and the checks it shows. */
	const approve = async (id: string) => {
		const { change, checkPlan } = await review.bundle(id);
		return caller.tasks.approve({
			project: "demo",
			id,
			commit: change.state === "read" ? change.commit : "0".repeat(40),
			checksHash: checkPlan?.hash ?? "none-shown",
		});
	};
	const job = async (runId: string) => {
		const [row] = await handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.runId, runId));
		if (!row) throw new Error("no job");
		return row;
	};
	return {
		root,
		handle,
		tasks,
		registry,
		mergeQueue,
		maintenance,
		caller,
		verdict,
		work,
		task,
		approve,
		job,
		marked,
		expectBacked,
		expectMarked,
		mainTip: () => gitOk(["rev-parse", "refs/heads/main"], root),
	};
}

/** Approved and still waiting to land. */
async function approved() {
	const w = await world();
	const id = await w.task();
	const run = await w.work(id);
	await w.expectMarked(id);
	await w.approve(id);
	await w.expectBacked(id);
	return { ...w, id, run };
}

/** Approved and merged. */
async function landed() {
	const w = await approved();
	const before = await w.mainTip();
	expect(await w.mergeQueue.tick()).toBe("merged");
	expect((await w.tasks.get(w.id))?.status).toBe("done");
	await w.expectBacked(w.id);
	return { ...w, before, merge: await w.mainTip() };
}

/** Approved, then parked by the queue with its commit untouched. */
async function parked() {
	const w = await approved();
	w.verdict.merge = false;
	expect(await w.mergeQueue.tick()).toBe("parked");
	// A park alone changes nothing about what was approved.
	await w.expectBacked(w.id);
	return { ...w, jobId: (await w.job(w.run.runId)).id };
}

describe("what tasks.approve records", () => {
	test("who, which run, which commit, and what it came after", async () => {
		const w = await approved();
		const [row] = await w.handle.db
			.select()
			.from(decisions)
			.where(
				and(eq(decisions.role, "human"), eq(decisions.action, "tasks.approve")),
			);
		expect(row?.subjectRunId).toBe(w.run.runId);
		expect(row?.input).toMatchObject({ actor: "owner", commit: w.run.sha });
		expect(typeof row?.input.eventSeq).toBe("number");
	});

	test("the sentence's actor has to be the recorded one", async () => {
		const w = await approved();
		expect(await w.marked(`The owner approved ${w.id}.`)).toBe(false);
		expect(await w.marked(`Matteo approved ${w.id}.`)).toBe(true);
		expect(await w.marked(`The reviewer approved ${w.id}.`)).toBe(true);
	});
});

describe("an approval that still stands backs its sentences", () => {
	test("unchanged and waiting to land", async () => {
		const w = await approved();
		await w.expectBacked(w.id);
	});

	test("unchanged and landed, with later work on other files", async () => {
		const w = await landed();
		await writeFile(join(w.root, "later.txt"), "later\n");
		await git(["add", "later.txt"], w.root);
		await git(["commit", "-q", "-m", "later work"], w.root);
		await w.expectBacked(w.id);
	});

	test("red main because of another task takes nothing back", async () => {
		const w = await landed();
		await w.maintenance.setMainRed(true, "MFW-999");
		await w.expectBacked(w.id);
	});
});

describe("each way the work stops being what was approved withdraws it", () => {
	test("rejected", async () => {
		const w = await approved();
		await w.caller.tasks.reject({
			project: "demo",
			id: w.id,
			reason: "not this",
		});
		await w.expectMarked(w.id);
	});

	test("the parked merge abandoned", async () => {
		const w = await parked();
		await w.caller.review.mergeJob.abandon({
			project: "demo",
			jobId: w.jobId,
		});
		await w.expectMarked(w.id);
	});

	test("the parked merge sent back to ready", async () => {
		const w = await parked();
		await w.caller.review.mergeJob.sendToReady({
			project: "demo",
			jobId: w.jobId,
		});
		expect((await w.tasks.get(w.id))?.status).toBe("ready");
		await w.expectMarked(w.id);
	});

	test("landed work reopened by hand", async () => {
		const w = await landed();
		await w.tasks.move(w.id, "ready", "human", "again");
		await w.expectMarked(w.id);
	});

	test("a newer run of the task", async () => {
		const w = await approved();
		await w.handle.db.insert(runs).values({
			id: ulid(),
			kind: "task",
			taskId: w.id,
			label: "again",
			model: "sonnet",
			cwd: w.root,
			startedAt: new Date(Date.now() + 1000),
		});
		await w.expectMarked(w.id);
	});

	test("a run that only reads the work is not a newer one", async () => {
		const w = await approved();
		await w.handle.db.insert(runs).values({
			id: ulid(),
			kind: "brain",
			taskId: w.id,
			label: "review",
			model: "sonnet",
			cwd: w.root,
			startedAt: new Date(Date.now() + 1000),
		});
		await w.expectBacked(w.id);
	});

	test("a newer commit on the branch, before the queue has seen it", async () => {
		const w = await approved();
		await writeFile(join(w.run.wt, "more.txt"), "more\n");
		await git(["add", "-A"], w.run.wt);
		await git(["commit", "-q", "-m", "more"], w.run.wt);
		// The host's next import moves the run's quarantine ref.
		await git(
			[
				"update-ref",
				`refs/mfw/quarantine/${w.run.runId}`,
				await gitOk(["rev-parse", "HEAD"], w.run.wt),
			],
			w.root,
		);
		await w.expectMarked(w.id);
	});

	test("reverted with git revert", async () => {
		const w = await landed();
		await gitOk(["revert", "--no-edit", "-m", "1", w.merge], w.root);
		await w.expectMarked(w.id);
	});

	test("reverted by hand, with no word of it in the message", async () => {
		const w = await landed();
		await git(["rm", "-q", `${w.id}-1.txt`], w.root);
		await git(["commit", "-q", "-m", "tidy up"], w.root);
		await w.expectMarked(w.id);
	});

	test("gone from the branch altogether", async () => {
		const w = await landed();
		await gitOk(["reset", "-q", "--hard", w.before], w.root);
		await w.expectMarked(w.id);
	});

	test("red main because of it, and still after main is green again", async () => {
		const w = await landed();
		await w.maintenance.setMainRed(true, w.id);
		await w.expectMarked(w.id);
		await w.maintenance.setMainRed(false);
		await w.expectMarked(w.id);
	});

	test("red main pinned on it only later, then green", async () => {
		const w = await landed();
		await w.maintenance.setMainRed(true);
		await w.expectBacked(w.id);
		await w.maintenance.setMainRed(true, w.id);
		await w.maintenance.setMainRed(false);
		await w.expectMarked(w.id);
	});

	test("the verifier's walk: rejected, a new verified run, then red main", async () => {
		const w = await approved();
		await w.caller.tasks.reject({
			project: "demo",
			id: w.id,
			reason: "no",
		});
		await w.expectMarked(w.id);
		await w.work(w.id);
		await w.expectMarked(w.id);
		await w.maintenance.setMainRed(true, w.id);
		await w.expectMarked(w.id);
	});

	test("the new run needs, and gets, its own approval", async () => {
		const w = await approved();
		await w.caller.tasks.reject({
			project: "demo",
			id: w.id,
			reason: "no",
		});
		await w.work(w.id);
		await w.approve(w.id);
		await w.expectBacked(w.id);
	});

	test("without a repository, landed work cannot be shown to stand", async () => {
		const w = await landed();
		registerGuardRepo(w.handle.db, join(w.root, "not-there"));
		await w.expectMarked(w.id);
	});

	test("a row from before approvals named a commit backs nothing", async () => {
		const w = await approved();
		await w.handle.db
			.update(decisions)
			.set({ input: {} })
			.where(eq(decisions.action, "tasks.approve"));
		await w.expectMarked(w.id);
	});
});

describe("the yes on the merge queue's card", () => {
	test("is bound to the run's commit, and withdrawn like any other", async () => {
		const w = await world();
		const id = await w.task();
		const run = await w.work(id, { ".envrc": "use flake\n" });
		// A job the owner did not queue travels with the run's claim: every path
		// that queues one does so while the task is in progress under it.
		await w.tasks.move(id, "ready", "human");
		expect(await w.tasks.tryClaim(id, run.runId, 60_000)).toBe(true);
		await w.mergeQueue.enqueue({
			runId: run.runId,
			taskId: id,
			branch: run.name,
			targetBranch: "main",
		});
		expect(await w.mergeQueue.tick()).toBe("held");
		const [card] = await w.handle.db.select().from(brainActions);
		if (!card) throw new Error("no card");
		await w.expectMarked(id);
		const actions = new BrainActionService({
			handle: w.handle,
			bus: new EventBus(),
			log: silentLogger(),
			executor: {
				action: async (actionId: string) =>
					(
						await w.handle.db
							.select()
							.from(brainActions)
							.where(eq(brainActions.id, actionId))
					)[0] ?? null,
				settleDeclinedHostMerge: async () => {},
			},
		} as unknown as ConstructorParameters<typeof BrainActionService>[0]);
		await actions.resolveHeld({ by: OWNER, actionId: card.id, approve: true });
		const [row] = await w.handle.db
			.select()
			.from(decisions)
			.where(eq(decisions.action, "brain.approve"));
		expect(row?.input).toMatchObject({ actor: "owner", commit: run.sha });
		await w.expectBacked(id);
		expect(await w.mergeQueue.tick()).toBe("merged");
		await w.expectBacked(id);
		await w.maintenance.setMainRed(true, id);
		await w.expectMarked(id);
	});
});
