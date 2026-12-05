import "../../daemon/test/support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { engineKv, mergeJobs, runs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { git } from "../../daemon/src/git.ts";
import { PLAIN } from "../../daemon/src/lead/plain-errors.ts";
import { endDecision, ownerDecision } from "../../daemon/src/owner-decision.ts";
import {
	type GroupFixture,
	groupFixture,
} from "../../daemon/test/support/group-fixture.ts";
import {
	approvedAlone,
	type Picked,
	pickedPair,
} from "./group-pick-fixture.ts";

/**
 * WHAT THE DESK SAYS OF A PARKED MERGE OF THE OWNER'S CHOICE IS WHAT HAPPENS.
 * Their pick or approval is parked while mfw still retries: each answer on the
 * note, in each state the task can be in, and the tries that are mfw's own.
 * Real boot.
 */

let f: GroupFixture;
afterEach(async () => {
	await f?.cleanup();
});

const NO_REVIEW = { createdBy: "brain:decided" };

/** Work on main that the attempts' `feature.txt` conflicts with. */
const otherWorkOnMain = async () => {
	await writeFile(join(f.root, "feature.txt"), "other work\n");
	await git(["add", "feature.txt"], f.root);
	await git(["commit", "-q", "-m", "other work on main"], f.root);
};

const decisionOf = (taskId: string) => ownerDecision(f.svc.handle.db, taskId);

const jobOf = async (runId: string) =>
	(
		await f.svc.handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.runId, runId))
	)[0];

const runCount = async () =>
	(await f.svc.handle.db.select({ id: runs.id }).from(runs)).length;

const notes = async (p: Picked) => (await p.api.inbox.list()).items;

const parkedNotes = async (p: Picked) =>
	(await notes(p)).filter(
		(i) => i.kind === "merge_parked" && i.taskId === p.taskId,
	);

/** The older note of a landing that keeps failing. */
const blockedNotes = async (p: Picked) =>
	(await notes(p)).filter((i) =>
		i.id.startsWith("host_grant:landing_blocked:"),
	);

/** The lead's pick of a task, or the owner's own, parked on a conflict. */
async function parkedPick(
	by: "owner" | "lead" = "owner",
	task: Record<string, unknown> = NO_REVIEW,
) {
	const p = await pickedPair(f, { by, task, before: otherWorkOnMain });
	await p.drain();
	expect((await jobOf(p.runIds[0] as string))?.state).toBe("parked");
	return p;
}

/** One run's approval, its task in review, parked on a conflict. */
async function parkedApproval() {
	const p = await approvedAlone(f);
	await otherWorkOnMain();
	await p.resume();
	await p.drain();
	expect((await jobOf(p.runIds[0] as string))?.state).toBe("parked");
	return p;
}

/** mfw tries the parked job again by itself, once. */
async function mfwTries(p: Picked) {
	await f.svc.mergeQueue.retryParked();
	await p.drain();
	await p.passes(1);
}

const option = async (p: Picked, id: string) => {
	const [note] = await parkedNotes(p);
	const found = note?.card?.options.find((o) => o.id === id);
	if (!found) throw new Error(`no ${id} on the note`);
	return found;
};

const jobId = async (p: Picked) =>
	(await jobOf(p.runIds[0] as string))?.id as number;

/**
 * After their answer: the scheduler alone starts nothing; a lead may start the
 * task again without asking (moving it out of review first), and what that run
 * makes merges by itself where the task asks for no review.
 */
async function theLeadMayStartItAgain(p: Picked) {
	const before = await runCount();
	for (let i = 0; i < 3; i++) {
		await f.svc.scheduler.tick();
		await p.passes(1);
	}
	expect(await runCount()).toBe(before);
	await f.control({});
	await f.svc.brainRuntime.actions.breaker.reset();
	if ((await p.task()) !== "ready")
		expect(
			(
				await f.act("set_status", {
					id: p.taskId,
					to: "ready",
					reason: "again",
				})
			).status,
		).toBe("applied");
	await f.svc.brainRuntime.actions.breaker.reset();
	const [runId] = ((await f.spawn(p.taskId)).result?.runIds ?? []) as string[];
	await f.svc.scheduler.tick();
	await f.until(async () => (await jobOf(runId as string)) !== undefined, {
		what: "the later run's merge",
		timeoutMs: 90_000,
	});
	await p.drain();
	await p.passes(2);
	expect((await jobOf(runId as string))?.state).toBe("merged");
	expect(await p.task()).toBe("done");
}

const AGAIN =
	"start it again without asking you, and unless the task asks for your review, that new work can merge by itself";

const STATES: [string, () => Promise<Picked>, string, string, string][] = [
	[
		"a pick of the lead's task",
		() => parkedPick(),
		"ready",
		"The task goes back to Ready. I can then",
		"The merge job was abandoned. The task is back in Ready.",
	],
	[
		"a pick of the owner's own task",
		() => parkedPick("owner", {}),
		"ready",
		"The task goes back to Ready. I can then",
		"The merge job was abandoned. The task is back in Ready.",
	],
	[
		"an approval of a task in review",
		parkedApproval,
		"review",
		"The task stays in review. I may move it back to Ready and",
		"The merge job was abandoned. The task stays in review.",
	],
];

describe("Stop merging it", () => {
	test.each(STATES)(
		"on %s: says where the task goes and who may start it again, and that is what happens",
		async (_name, make, status, says, done) => {
			f = await groupFixture();
			const p = await make();
			// "Open" goes to the task here, and says so.
			const [note] = await parkedNotes(p);
			expect(note?.ref).toBe(`task:${p.taskId}`);
			expect((await option(p, "open")).label).toBe("See the task");
			const stop = await option(p, "abandon_merge");
			expect(stop.consequence).toStartWith("Ends your choice");
			expect(stop.consequence).toContain(says);
			expect(stop.consequence).toContain(AGAIN);
			expect(stop.done).toBe(done);
			await p.api.review.mergeJob.abandon({
				project: f.svc.name,
				jobId: await jobId(p),
			});
			expect(await p.task()).toBe(status);
			expect(await decisionOf(p.taskId)).toBeNull();
			await p.passes(2);
			expect(await p.task()).toBe(status);
			// Nothing is deleted: the commit they chose is still there.
			const job = await jobOf(p.runIds[0] as string);
			const kept = await git(
				["rev-parse", "--verify", "-q", `refs/mfw/quarantine/${job?.runId}`],
				f.root,
			);
			expect(kept.stdout.trim()).toBe(job?.verifiedSha as string);
			await theLeadMayStartItAgain(p);
		},
		200_000,
	);
});

describe("Redo the task", () => {
	test.each([
		["a pick", () => parkedPick()],
		["an approval of a task in review", parkedApproval],
	] as const)(
		"on %s: the task goes back to Ready, and the note says who may start it",
		async (_name, make) => {
			f = await groupFixture();
			const p = await make();
			const redo = await option(p, "send_to_ready");
			expect(redo.consequence).toContain("the task goes back to Ready");
			expect(redo.consequence).toContain(AGAIN);
			await p.api.review.mergeJob.sendToReady({
				project: f.svc.name,
				jobId: await jobId(p),
			});
			expect(await p.task()).toBe("ready");
			expect(await decisionOf(p.taskId)).toBeNull();
			await theLeadMayStartItAgain(p);
		},
		200_000,
	);
});

describe("on a desk with no lead set up", () => {
	test("neither note speaks of a lead starting the task, and nothing does", async () => {
		f = await groupFixture();
		const p = await parkedPick();
		await f.svc.settings.update({ brain: null });
		for (const id of ["abandon_merge", "send_to_ready"]) {
			const answer = await option(p, id);
			expect(answer.consequence).toContain(
				"No lead is set up on this desk, so nothing starts it again by itself.",
			);
			expect(answer.consequence).not.toContain("without asking you");
		}
		await p.api.review.mergeJob.abandon({
			project: f.svc.name,
			jobId: await jobId(p),
		});
		const before = await runCount();
		for (let i = 0; i < 3; i++) {
			await f.svc.scheduler.tick();
			await p.passes(1);
		}
		expect(await runCount()).toBe(before);
		expect(await p.task()).toBe("ready");
	}, 150_000);
});

describe("the tries that are mfw's own", () => {
	test("the owner's own tries use none, and when mfw's run out the choice ends as the note said", async () => {
		f = await groupFixture();
		const p = await parkedPick();
		const runId = p.runIds[0] as string;
		const [note] = await parkedNotes(p);
		expect(note?.card?.why).toContain(
			"I put it back in the queue by myself when no agent is running.",
		);
		expect(note?.card?.why).toContain(
			"If my tries run out, your choice ends, the task goes back to Ready, and nothing more of it merges until you approve it.",
		);
		const retry = await option(p, "retry_merge");
		expect(retry.consequence).toContain("uses none of my own tries");
		// Twice more than mfw would have tries left for.
		for (let i = 0; i < 4; i++) {
			await p.api.review.mergeJob.retry({
				project: f.svc.name,
				jobId: await jobId(p),
			});
			await p.drain();
			await p.passes(1);
			expect(await jobOf(runId)).toMatchObject({
				state: "parked",
				parkRetries: 1,
			});
		}
		expect((await decisionOf(p.taskId))?.ended).toBeNull();
		// mfw's own two retries are still all there.
		await mfwTries(p);
		expect((await decisionOf(p.taskId))?.ended).toBeNull();
		await mfwTries(p);
		const ended = (await decisionOf(p.taskId))?.ended;
		expect(ended?.why).toContain("mfw will not try this again by itself");
		// No count of retries: some of the tries were the owner's.
		expect(ended?.why).not.toMatch(/retried|\d+ times?/);
		expect(await p.task()).toBe("ready");
		// Nothing more of it merges until they approve it.
		await f.control({});
		await f.svc.brainRuntime.actions.breaker.reset();
		const [later] = ((await f.spawn(p.taskId)).result?.runIds ??
			[]) as string[];
		await f.svc.scheduler.tick();
		await f.until(async () => (await p.task()) === "review", {
			what: "the later run to wait in review",
			timeoutMs: 90_000,
		});
		await p.drain();
		await p.passes(2);
		expect((await jobOf(later as string))?.state).not.toBe("merged");
	}, 250_000);

	// Maintenance with an agent at work only grooms: no parked merge is retried.
	test("mfw retries a parked merge only when no agent is running", () => {
		const boot = readFileSync(
			join(import.meta.dir, "../../daemon/src/boot.ts"),
			"utf8",
		);
		const maintenance = boot.slice(
			boot.indexOf("maintenance: async ({ exclusive }) => {"),
			boot.indexOf("maintenanceEveryNPasses:"),
		);
		const busy = maintenance.indexOf("if (!exclusive) {");
		const left = maintenance.indexOf("return;", busy);
		expect(busy).toBeGreaterThan(0);
		expect(maintenance.indexOf("mergeQueue.retryParked()")).toBeGreaterThan(
			left,
		);
		expect(boot.match(/\.retryParked\(\)/g)).toHaveLength(1);
	});
});

describe("Not now", () => {
	test("sets the note aside until mfw's next try fails", async () => {
		f = await groupFixture();
		const p = await parkedPick();
		const later = await option(p, "later");
		expect(later.consequence).toContain("such as at my next try");
		expect(later.consequence).toContain("then it comes back");
		const [note] = await parkedNotes(p);
		await p.api.inbox.dismiss({
			project: f.svc.name,
			itemId: note?.id as string,
		});
		expect((await parkedNotes(p))[0]?.deferred).toBe(true);
		await mfwTries(p);
		const [back] = await parkedNotes(p);
		expect(back?.deferred).toBeUndefined();
		expect(back?.attention).toBe("act");
	}, 150_000);
});

/** A commit nobody was shown, put on the run's source ref by hand: the work
 *  that was checked, on top of main, with one more file. */
async function movedByHand(runId: string): Promise<string> {
	const g = async (...args: string[]) => {
		const r = await git(args, f.root);
		if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const ref = `refs/mfw/quarantine/${runId}`;
	const tip = await g("rev-parse", ref);
	const work = await g("show", `${tip}:feature.txt`);
	await writeFile(join(f.root, "feature.txt"), `${work}\n`);
	await writeFile(join(f.root, "unseen.txt"), "nobody was shown this\n");
	await g("add", "feature.txt", "unseen.txt");
	const tree = await g("write-tree");
	const made = await g(
		"commit-tree",
		tree,
		"-p",
		await g("rev-parse", "main"),
		"-p",
		tip,
		"-m",
		"resolved by hand",
	);
	await g("reset", "-q", "--hard", "main");
	await g("update-ref", ref, made);
	return made;
}

describe("Try the merge again, over a source that moved", () => {
	test.each([
		"moved to a commit nobody saw",
		"removed",
	] as const)("is refused when the run's source ref was %s, says so, and merges nothing", async (how) => {
		f = await groupFixture();
		const p = await parkedPick();
		const runId = p.runIds[0] as string;
		const before = (await git(["rev-parse", "main"], f.root)).stdout.trim();
		if (how === "removed")
			await git(["update-ref", "-d", `refs/mfw/quarantine/${runId}`], f.root);
		else await movedByHand(runId);
		const main = (await git(["rev-parse", "main"], f.root)).stdout.trim();
		expect(main).toBe(before);
		await expect(
			p.api.review.mergeJob.retry({
				project: f.svc.name,
				jobId: await jobId(p),
			}),
		).rejects.toThrow(PLAIN.branchMoved);
		expect(await jobOf(runId)).toMatchObject({
			state: "parked",
			parkRetries: 1,
			rebasedSha: null,
		});
		expect((await jobOf(runId))?.error).toContain("the tip moved");
		expect((await decisionOf(p.taskId))?.ended).toBeNull();
		await p.drain();
		await p.passes(2);
		expect((await git(["rev-parse", "main"], f.root)).stdout.trim()).toBe(
			before,
		);
	}, 150_000);
});

describe("one note for a parked merge of their choice", () => {
	test("the note of a landing that keeps failing stays away from it, and still speaks for others", async () => {
		f = await groupFixture();
		const p = await parkedPick();
		await mfwTries(p);
		expect((await jobOf(p.runIds[0] as string))?.parkRetries).toBe(2);
		expect(await parkedNotes(p)).toHaveLength(1);
		expect(await blockedNotes(p)).toEqual([]);
		// Waiting for its next try, theirs is still the one note of it.
		await f.svc.mergeQueue.retryParked();
		expect((await jobOf(p.runIds[0] as string))?.state).toBe("queued");
		expect(await parkedNotes(p)).toHaveLength(1);
		expect(await blockedNotes(p)).toEqual([]);
		await f.cleanup();

		// The lead's own pick has no note of the owner's: the older one speaks.
		f = await groupFixture();
		const q = await parkedPick("lead");
		await mfwTries(q);
		expect(await parkedNotes(q)).toEqual([]);
		expect(await blockedNotes(q)).toHaveLength(1);
	}, 200_000);

	test("a parked job of a decision that ended, or of another run, is not called theirs", async () => {
		f = await groupFixture();
		const p = await parkedPick();
		const runId = p.runIds[0] as string;
		const [row] = await f.svc.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, `owner_decision:${p.taskId}`));
		// Their decision on the task is about another run than the parked one.
		await f.svc.handle.withTx((tx) =>
			tx
				.update(engineKv)
				.set({
					value: {
						...(row?.value as object),
						runId: p.runIds[1],
						kind: "approval",
						groupId: null,
					},
				})
				.where(eq(engineKv.key, `owner_decision:${p.taskId}`)),
		);
		expect(await parkedNotes(p)).toEqual([]);
		await f.svc.handle.withTx((tx) =>
			tx
				.update(engineKv)
				.set({ value: row?.value as Record<string, unknown> })
				.where(eq(engineKv.key, `owner_decision:${p.taskId}`)),
		);
		expect(await parkedNotes(p)).toHaveLength(1);
		await f.svc.handle.withTx((tx) =>
			endDecision(tx, p.taskId, runId, "something else ended it"),
		);
		expect(await parkedNotes(p)).toEqual([]);
	}, 150_000);

	test("the host's repair run is never called theirs, on the desk or on its review", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		// Alive long enough for the branch to move under it.
		await f.control({ slowMs: 3000 });
		const { runId } = await f.svc.engine.startRegressionRepair(
			p.taskId,
			"inc-1",
			"the branch is red",
		);
		await otherWorkOnMain();
		await f.until(
			async () => (await f.svc.registry.get(runId))?.state === "merging",
			{
				what: "the repair's merge to be queued",
				timeoutMs: 90_000,
			},
		);
		await f.svc.handle.withTx((tx) =>
			tx
				.update(mergeJobs)
				.set({ state: "parked", parkRetries: 1, error: "conflict" })
				.where(eq(mergeJobs.runId, runId)),
		);
		expect((await decisionOf(p.taskId))?.ended).toBeNull();
		expect((await parkedNotes(p)).filter((n) => n.runId === runId)).toEqual([]);
		const bundle = await p.api.review.bundle({
			project: f.svc.name,
			taskId: p.taskId,
			runId,
		});
		expect(bundle.run?.runId).toBe(runId);
		expect(bundle.held).toBeNull();
	}, 150_000);
});
