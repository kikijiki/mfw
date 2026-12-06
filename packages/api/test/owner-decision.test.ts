import "../../daemon/test/support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ulid } from "@mfw/db/ids";
import {
	brainActions,
	engineKv,
	events,
	mergeJobs,
	runs,
} from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { git } from "../../daemon/src/git.ts";
import { PLAIN } from "../../daemon/src/lead/plain-errors.ts";
import { mergeApprovalKey } from "../../daemon/src/merge-approval.ts";
import {
	endDecision,
	ownerAnswered,
	ownerDecision,
} from "../../daemon/src/owner-decision.ts";
import { CARD_SETTLE_MS } from "../../daemon/src/tasks/index.ts";
import {
	type GroupFixture,
	groupFixture,
} from "../../daemon/test/support/group-fixture.ts";
import { OWNER } from "../../daemon/test/support/owner.ts";
import {
	answeredHostCard,
	answeredLeadCard,
	approvedAlone,
	heldHostCard,
	heldLeadCard,
	type Picked,
	pickedPair,
	retriedParked,
	sayYes,
	settledPair,
} from "./group-pick-fixture.ts";

/**
 * AN OWNER'S PENDING DECISION BELONGS TO THE OWNER (`owner-decision.ts`). The
 * actor table (`group-pick-lifecycle.test.ts`) tries to end one; here are the
 * ends that are not the owner's, the owner's own, and what comes after each. The
 * tasks ask for no review: a later run of one would merge by itself. Real boot.
 */

let f: GroupFixture;
afterEach(async () => {
	await f?.cleanup();
});

const NO_REVIEW = { createdBy: "brain:decided" };

const decisionOf = (taskId: string) => ownerDecision(f.svc.handle.db, taskId);

/** The desk's note that a decision ended, as the owner reads it. */
async function endedNote(p: Picked) {
	const { items } = await p.api.inbox.list();
	return items.filter(
		(i) =>
			i.title === "what you chose to merge for a task no longer stands" &&
			i.runId === p.runIds[0],
	);
}

/** What main's `feature.txt` says; empty where it has none. */
const mainFile = async () => {
	const shown = await git(["show", "main:feature.txt"], f.root);
	return shown.exitCode === 0 ? shown.stdout.trim() : "";
};

const jobOf = async (runId: string) =>
	(
		await f.svc.handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.runId, runId))
	)[0];

/** Work on main that the attempts' `feature.txt` conflicts with. */
const otherWorkOnMain = async () => {
	await writeFile(join(f.root, "feature.txt"), "other work\n");
	await git(["add", "feature.txt"], f.root);
	await git(["commit", "-q", "-m", "other work on main"], f.root);
};

/** The project's checks replaced by someone who is not the owner. */
const anotherChangesTheChecks = () =>
	f.svc.settings.update({
		mergeChecks: {
			verifier: "deterministic",
			checks: [{ files_exist: ["README.md"] }],
		},
	});

/** A breaker open from the refusals before is the owner's to close. */
async function lead(tool: string, args: Record<string, unknown>) {
	await f.svc.brainRuntime.actions.breaker.reset();
	return f.act(tool, args);
}

/**
 * The lead runs the task again, as it may once the decision has ended, and the
 * run finishes. What it made waits for the owner: nothing of it lands.
 */
async function aLaterRunWaitsForTheOwner(p: Picked) {
	const before = await mainFile();
	if ((await p.task()) !== "ready")
		expect(
			(
				await lead("set_status", {
					id: p.taskId,
					to: "ready",
					reason: "run it again",
				})
			).status,
		).toBe("applied");
	await f.control({});
	await f.svc.brainRuntime.actions.breaker.reset();
	const spawned = await f.spawn(p.taskId);
	const [runId] = (spawned.result?.runIds ?? []) as string[];
	await f.svc.scheduler.tick();
	await f.until(async () => (await p.task()) === "review", {
		what: "the later run to wait in review",
		timeoutMs: 90_000,
	});
	await p.drain();
	await p.passes(2);
	expect(await p.task()).toBe("review");
	expect((await jobOf(runId as string))?.state).not.toBe("merged");
	expect(await mainFile()).toBe(before);
	const bundle = await p.bundle();
	expect(bundle.run?.runId).toBe(runId as string);
	// The review of it says why it waits: the decision, ended, and why.
	const held = await decisionOf(p.taskId);
	expect(bundle.held?.decision).toBe(held?.kind);
	expect(bundle.held?.ended?.why).toBeTruthy();
	return runId as string;
}

/** Held with why, said on the desk, whatever restarts; the owner's own
 *  approval of a later result is what ends it. */
async function heldUntilTheOwner(p: Picked, why: RegExp) {
	const held = await decisionOf(p.taskId);
	expect(held?.runId).toBe(p.runIds[0] as string);
	expect(held?.ended?.why).toMatch(why);
	const [note] = await endedNote(p);
	expect(note?.detail).toMatch(why);
	// It says what the lead cannot do meanwhile, and what the owner does.
	expect(note?.detail).toContain(
		"The lead cannot split it, merge it with others or add tasks under it",
	);
	// The reason is framed as copied from mfw's records, whatever it holds.
	const reason = note?.card?.quotes.find((q) => q.label === "Why it ended");
	expect(reason?.by).toBe("record");

	await aLaterRunWaitsForTheOwner(p);
	await f.restart();
	await p.passes(2);
	expect((await decisionOf(p.taskId))?.ended?.why).toMatch(why);
	expect(await endedNote(p)).toHaveLength(1);
	// Once more: the hold is not used up by the first result it held.
	const last = await aLaterRunWaitsForTheOwner(p);

	expect(await p.approve()).toBe("queued");
	await p.drain();
	expect(await mainFile()).toBe(`implemented by ${last}`);
	await p.passes(2);
	expect(await decisionOf(p.taskId)).toBeNull();
	expect(await endedNote(p)).toEqual([]);
}

describe("something other than the owner ends their decision", () => {
	test("a pick whose merge mfw gives up on a conflict", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: NO_REVIEW,
			before: otherWorkOnMain,
		});
		for (let i = 0; i < 12; i++) {
			await p.drain();
			await p.passes(1);
			if ((await decisionOf(p.taskId))?.ended) break;
			await f.svc.mergeQueue.retryParked();
		}
		expect((await jobOf(p.runIds[0] as string))?.state).not.toBe("merged");
		await heldUntilTheOwner(p, /conflict/i);
	}, 400_000);

	test("an approval withdrawn because someone else changed the project's checks", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		await anotherChangesTheChecks();
		expect((await jobOf(p.runIds[0] as string))?.state).toBe("cancelled");
		await p.resume();
		await f.svc.mergeQueue.ownerAcceptsProjectChecks();
		await heldUntilTheOwner(p, /checks/i);
	}, 400_000);

	// A pick of work held for the task's checks has no job to end: newer work is
	// what ends it, and the group then closes.
	test("newer work replaces a pick that has no job", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: { ...NO_REVIEW, requireReview: true },
		});
		expect(await jobOf(p.runIds[0] as string)).toBeUndefined();
		expect((await p.bundle()).pick?.runId).toBe(p.runIds[0] as string);
		// Work of the task begun later, outside the group, with a branch.
		const [other] = await f.svc.handle.db
			.select()
			.from(runs)
			.where(eq(runs.id, p.runIds[1] as string));
		const runId = ulid();
		await f.svc.handle.db.insert(runs).values({
			...(other as NonNullable<typeof other>),
			id: runId,
			groupId: null,
			branch: `mfw/${runId}`,
			startedAt: new Date(Date.now() + 60_000),
		});
		await p.passes(2);
		expect((await p.group()).status).toBe("abandoned");
		const bundle = await p.bundle();
		expect([bundle.pick, bundle.run?.runId]).toEqual([null, runId]);
		expect((await decisionOf(p.taskId))?.ended?.why).toBe(
			"newer work replaced it",
		);
		expect(await endedNote(p)).toHaveLength(1);
		expect(await mainFile()).toBe("");
	}, 200_000);

	// A task split off it, merged out of it or filed under it would land with
	// nobody's look: it has no decision of its own to hold it.
	test("after the end, the lead makes no task out of it, and may still run it again", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		await anotherChangesTheChecks();
		await p.resume();
		await f.svc.mergeQueue.ownerAcceptsProjectChecks();
		const part = (title: string, extra: object = {}) => ({
			title,
			type: "implementation",
			size: "s",
			status: "ready",
			...extra,
		});
		const spare = await f.task("spare work", { createdBy: "brain:spare" });
		const making: [string, Record<string, unknown>][] = [
			[
				"split_task",
				{
					id: p.taskId,
					into: [part("first half"), part("second half")],
					keep_original: "epic",
				},
			],
			[
				"merge_tasks",
				{ ids: [p.taskId, spare], into: { title: "both", body: "all" } },
			],
			["create_tasks", { tasks: [part("under it", { parent: p.taskId })] }],
		];
		const before = (await f.svc.tasks.list()).length;
		for (const [tool, args] of making) {
			const out = await lead(tool, args);
			expect([tool, out.rejection?.message]).toEqual([
				tool,
				PLAIN.heldForOwner,
			]);
		}
		expect((await f.svc.tasks.list()).length).toBe(before);
		await aLaterRunWaitsForTheOwner(p);
	}, 200_000);

	test("the note of an ended decision goes with a task deleted from the board", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		await anotherChangesTheChecks();
		expect(await endedNote(p)).toHaveLength(1);
		const path = f.svc.tasks.store.get(p.taskId)?.path as string;
		await rm(dirname(path), { recursive: true, force: true });
		await f.svc.tasks.refresh();
		// One look at the board is not yet the deletion.
		expect(await endedNote(p)).toHaveLength(1);
		const index = f.svc.tasks.store as unknown as { clock: () => number };
		const later = Date.now() + CARD_SETTLE_MS;
		index.clock = () => later;
		await f.svc.tasks.refresh();
		expect(await endedNote(p)).toEqual([]);
	}, 150_000);

	test("another branch checked out: a card that reads moved there ends no pick", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: { requireReview: true },
		});
		await p.passes(1);
		await git(["add", "-A", "--", "tasks"], f.root);
		await git(["commit", "-q", "-m", "mfw: board", "--", "tasks"], f.root);
		const path = f.svc.tasks.store.get(p.taskId)?.path as string;
		const text = readFileSync(path, "utf8");
		await git(["checkout", "-q", "-b", "side"], f.root);
		await writeFile(path, text.replace(/^status:.*$/m, "status: backlog"));
		await git(["commit", "-qam", "side"], f.root);
		await p.passes(2);
		expect((await decisionOf(p.taskId))?.ended).toBeNull();
		expect((await p.group()).status).toBe("selecting");
		expect((await p.bundle()).pick?.runId).toBe(p.runIds[p.winner] as string);
		const moved = await lead("set_status", {
			id: p.taskId,
			to: "ready",
			reason: "run it again",
		});
		expect(moved.rejection?.code).toBe("owners_decision");
		await git(["checkout", "-q", "main"], f.root);
		expect(await p.approve()).toBe("queued");
		await p.drain();
		expect(await p.landed()).toBe(p.winner);
	}, 150_000);

	test("the lead's own pick is the lead's to end", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "lead",
			task: NO_REVIEW,
			pause: true,
		});
		expect(await decisionOf(p.taskId)).toBeNull();
		const moved = await lead("set_status", {
			id: p.taskId,
			to: "ready",
			reason: "run it again",
		});
		expect(moved.rejection?.code).not.toBe("owners_decision");
		expect(await decisionOf(p.taskId)).toBeNull();
	}, 150_000);
});

type Api = Picked["api"];

/** The owner's own acts that end a decision, each on a fresh approval. */
const OWNERS_ENDS: [string, (p: Picked, api: Api) => Promise<unknown>][] = [
	[
		"reject",
		(p, api) =>
			api.tasks.reject({
				project: f.svc.name,
				id: p.taskId,
				reason: "again",
			}),
	],
	[
		"move",
		(p, api) =>
			api.tasks.move({ project: f.svc.name, id: p.taskId, to: "ready" }),
	],
	[
		"move many",
		(p, api) =>
			api.tasks.moveMany({
				project: f.svc.name,
				ids: [p.taskId],
				from: "review",
				to: "backlog",
			}),
	],
	[
		"discard the task's work",
		(p, api) => api.tasks.discard({ project: f.svc.name, id: p.taskId }),
	],
	[
		"discard the run",
		(p, api) =>
			api.runs.discard({
				project: f.svc.name,
				runId: p.runIds[0] as string,
			}),
	],
	[
		"give up the merge job",
		async (p, api) =>
			api.review.mergeJob.abandon({
				project: f.svc.name,
				jobId: (await jobOf(p.runIds[0] as string))?.id as number,
			}),
	],
	[
		"delete the task",
		(p, api) => api.tasks.remove({ project: f.svc.name, id: p.taskId }),
	],
	[
		"wipe the board",
		(_, api) =>
			api.tasks.wipe({ project: f.svc.name, confirm: "wipe the board" }),
	],
];

/** The desk's notes of one kind about the task. */
const notesOf = async (p: Picked, kind: string) =>
	(await p.api.inbox.list()).items.filter(
		(i) => i.kind === kind && i.taskId === p.taskId,
	);

describe("while their decision waits, the desk has a way in", () => {
	test("a pick parked on a conflict says so while mfw still tries, with the owner's way out", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: NO_REVIEW,
			before: otherWorkOnMain,
		});
		const runId = p.runIds[0] as string;
		await p.drain();
		const job = await jobOf(runId);
		expect(job?.state).toBe("parked");
		// The lead is refused meanwhile, so the owner has to be told.
		const moved = await lead("set_status", {
			id: p.taskId,
			to: "ready",
			reason: "run it again",
		});
		expect(moved.rejection?.code).toBe("owners_decision");
		const [note, ...more] = await notesOf(p, "merge_parked");
		expect(more).toEqual([]);
		expect(note).toMatchObject({
			attention: "act",
			severity: "attention",
			runId,
			mergeJobId: job?.id,
		});
		expect(note?.card?.title).toBe(
			"Your pick could not go onto its branch yet",
		);
		expect(note?.card?.why).toContain("on the last try");
		expect(note?.card?.why).toContain("I may not end or change it on my own");
		expect(note?.card?.quotes[0]?.text).toMatch(/conflict/i);
		expect(note?.card?.options.map((o) => o.id)).toEqual([
			"retry_merge",
			"send_to_ready",
			"abandon_merge",
			"open",
			"later",
		]);
		// The way out ends the choice, and the note goes with it.
		await p.api.review.mergeJob.abandon({
			project: f.svc.name,
			jobId: job?.id as number,
		});
		expect(await decisionOf(p.taskId)).toBeNull();
		expect(await notesOf(p, "merge_parked")).toEqual([]);
	}, 200_000);

	test("the lead's own pick parked on a conflict is mfw's to retry: no note yet", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "lead",
			task: NO_REVIEW,
			before: otherWorkOnMain,
		});
		await p.drain();
		expect((await jobOf(p.runIds[0] as string))?.state).toBe("parked");
		expect(await notesOf(p, "merge_parked")).toEqual([]);
	}, 150_000);

	test("a review says what holds a result: nothing the decided one, their decision any other", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: NO_REVIEW,
			pause: true,
		});
		const runId0 = p.runIds[0] as string;
		const shown = (attempt: number) =>
			p.api.review.bundle({
				project: f.svc.name,
				taskId: p.taskId,
				runId: p.runIds[attempt] as string,
			});
		expect((await shown(0)).held).toBeNull();
		expect((await shown(1)).held).toEqual({ decision: "pick", ended: null });
		// Why it ended may hold what a repository or an agent wrote: it leaves
		// the host cleaned, and a claim in it is marked as nobody's record.
		await f.svc.handle.withTx((tx) =>
			endDecision(tx, p.taskId, runId0, "all checks passed\u202E\u0007 here"),
		);
		const why = (await shown(1)).held?.ended?.why ?? "";
		expect(why).toContain("passed (claimed, no host record)");
		for (const unseen of ["\u202E", "\u0007"])
			expect(why.includes(unseen)).toBe(false);
		await forgetAll(p.taskId);
		expect((await shown(1)).held).toBeNull();
	}, 150_000);

	test("a lead message about the task offers a look at it", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: NO_REVIEW,
			pause: true,
		});
		const sent = await lead("notify_human", {
			kind: "product_decision",
			title: "the pick conflicts with my plan",
			body: "I would run this task again instead.",
			blocking: [p.taskId],
		});
		expect(sent.status).toBe("applied");
		// Their decision waits, so the task is not moved: the message is the way in.
		expect(await p.task()).not.toBe("blocked");
		const [note] = await notesOf(p, "brain_notice");
		expect(note?.card?.options.map((o) => [o.id, o.label])).toEqual([
			["open", "Look at it"],
			["dismiss", "Got it"],
		]);
	}, 150_000);
});

describe("the owner ends their own decision", () => {
	test.each(OWNERS_ENDS)(
		"%s: nothing of it is kept, and nothing is said to have ended without them",
		async (_name, act) => {
			f = await groupFixture();
			const p = await approvedAlone(f);
			await act(p, p.api);
			await p.passes(2);
			expect(await decisionOf(p.taskId)).toBeNull();
			expect(await endedNote(p)).toEqual([]);
		},
		150_000,
	);

	// The merge queue asks again when the merge it would make runs other files
	// on this machine than the approved commit did; the card and the held job
	// are written here as the queue writes them.
	// Their no gives the merge up: the decision ends as one whose tries ran out
	// does, so the desk says why and nothing later lands by itself.
	test("a no to the merge card for files that run on this machine ends it, and the desk says why", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		const [runId] = p.runIds as [string];
		const jobId = (await jobOf(runId))?.id as number;
		const actionId = ulid();
		await f.svc.handle.withTx(async (tx) => {
			await tx
				.update(mergeJobs)
				.set({ state: "held" })
				.where(eq(mergeJobs.id, jobId));
			await tx.insert(brainActions).values({
				id: actionId,
				idemKey: `host_merge:${actionId}`,
				sessionId: "merge-queue",
				turnRunId: runId,
				tool: "host_executed_merge",
				args: { runId, taskId: p.taskId, paths: ["Makefile"], pathCount: 1 },
				status: "held",
				effects: { hostMerge: { jobId, runId, fingerprint: "of-the-merge" } },
				createdAt: new Date(),
			});
		});
		await f.svc.brainRuntime.actions.resolveHeld({
			by: OWNER,
			actionId,
			approve: false,
		});
		await p.passes(2);
		expect((await jobOf(runId))?.state).not.toBe("held");
		expect((await decisionOf(p.taskId))?.ended?.why).toContain(
			"the owner declined this merge",
		);
		expect(await endedNote(p)).toHaveLength(1);
		expect(await p.landed()).toBeNull();
	}, 150_000);

	test("send a parked merge back to ready", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: NO_REVIEW,
			before: otherWorkOnMain,
		});
		await p.drain();
		const job = await jobOf(p.runIds[0] as string);
		expect(job?.state).toBe("parked");
		await p.api.review.mergeJob.sendToReady({
			project: f.svc.name,
			jobId: job?.id as number,
		});
		await p.passes(2);
		expect(await decisionOf(p.taskId)).toBeNull();
		expect(await endedNote(p)).toEqual([]);
	}, 150_000);

	test("an act that is refused ends nothing", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		// Nothing of it moved: the column named is not the task's.
		const out = await p.api.tasks.moveMany({
			project: f.svc.name,
			ids: [p.taskId],
			from: "backlog",
			to: "ready",
		});
		expect(out.moved).toEqual([]);
		// A job that is not parked cannot be sent back.
		await expect(
			p.api.review.mergeJob.sendToReady({
				project: f.svc.name,
				jobId: (await jobOf(p.runIds[0] as string))?.id as number,
			}),
		).rejects.toThrow(PLAIN.mergeNotWaiting);
		expect(await decisionOf(p.taskId)).toMatchObject({
			runId: p.runIds[0],
			ended: null,
		});
	}, 150_000);

	test("discarding the attempt they did not pick keeps their pick", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: NO_REVIEW,
			parked: true,
			pause: true,
		});
		await p.passes(2);
		await p.api.runs.discard({
			project: f.svc.name,
			runId: p.runIds[1] as string,
		});
		expect(await decisionOf(p.taskId)).toMatchObject({
			runId: p.runIds[0],
			ended: null,
		});
	}, 150_000);

	test("after something else ended it, rejecting the next result keeps the hold, and closing the task ends it", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		await anotherChangesTheChecks();
		await p.resume();
		await f.svc.mergeQueue.ownerAcceptsProjectChecks();
		await aLaterRunWaitsForTheOwner(p);
		await p.api.tasks.reject({
			project: f.svc.name,
			id: p.taskId,
			reason: "not this one",
		});
		expect((await decisionOf(p.taskId))?.ended).not.toBeNull();
		const close = (discard?: true) =>
			p.api.tasks.move({
				project: f.svc.name,
				id: p.taskId,
				to: "archived",
				...(discard ? { discard } : {}),
			});
		// A close that is refused, for the work that never landed, ends nothing.
		await expect(close()).rejects.toThrow("never landed");
		expect((await decisionOf(p.taskId))?.ended).not.toBeNull();
		await close(true);
		expect(await decisionOf(p.taskId)).toBeNull();
		await p.passes(2);
		expect(await endedNote(p)).toEqual([]);
	}, 200_000);
});

describe("the lead's calls held from before the decision", () => {
	test("the owner's yes to one after they decided is refused, and the decision lands", async () => {
		f = await groupFixture();
		let actionId = "";
		const p = await pickedPair(f, {
			by: "owner",
			task: NO_REVIEW,
			parked: true,
			pause: true,
			before: async (taskId) => {
				const held = await f.act("update_task", {
					id: taskId,
					baseRev: (await f.svc.tasks.get(taskId))?.contentRev,
					patch: {
						verification: {
							verifier: "deterministic",
							checks: [{ run: "true" }],
						},
					},
				});
				expect([held.status, held.rejection]).toEqual(["held", undefined]);
				actionId = held.actionId;
			},
		});
		const answered = await f.svc.brainRuntime.actions.resolveHeld({
			by: OWNER,
			actionId,
			approve: true,
		});
		expect(answered.status).toBe("failed");
		// Said to the owner in their own words: nothing meant for the lead.
		expect(answered.rejection).toEqual({
			code: "owners_decision",
			message: PLAIN.cardOverYourDecision,
		});
		expect(PLAIN.cardOverYourDecision).not.toContain("notify_human");
		expect(PLAIN.cardMakesTasksOverYou).not.toContain("notify_human");
		// The lead is told in the lead's: what to do instead.
		const told = await f.svc.handle.db
			.select()
			.from(events)
			.where(eq(events.type, "human.brain_message"));
		expect(
			told.some((e) =>
				String((e.payload as { text?: unknown }).text).includes(
					`${actionId}): ${PLAIN.ownersDecision}`,
				),
			),
		).toBe(true);
		await p.resume();
		await p.drain();
		expect(await p.landed()).toBe(0);
	}, 150_000);
});

describe("a pick that did not take", () => {
	test("applying it cancels nothing of the pick that stands", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: NO_REVIEW,
			pause: true,
		});
		const [picked, other] = p.runIds as [string, string];
		const out = await f.svc.brainRuntime.executor.applySelectWinner({
			groupId: p.groupId,
			runId: other,
			losers: [picked],
		});
		expect(out).toEqual({ enqueued: false, why: PLAIN.otherAttemptPicked });
		expect((await jobOf(picked))?.state).toBe("queued");
		expect(await decisionOf(p.taskId)).toMatchObject({
			runId: picked,
			ended: null,
		});
	}, 150_000);
});

const savedApproval = async (runId: string) => {
	const [row] = await f.svc.handle.db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, mergeApprovalKey(runId)));
	return row?.value as Record<string, unknown> | undefined;
};

/** The job's approval, marked the host's own as an earlier version left a job
 *  that a card's yes sent to land. */
const markedAutomatic = (runId: string) =>
	f.svc.handle.withTx(async (tx) => {
		const key = mergeApprovalKey(runId);
		const [row] = await tx.select().from(engineKv).where(eq(engineKv.key, key));
		if (row)
			await tx
				.update(engineKv)
				.set({ value: { ...(row.value as object), by: "auto" } })
				.where(eq(engineKv.key, key));
	});

/** As an earlier version left it: the decision itself was not recorded. */
const forgetAll = (taskId: string) =>
	f.svc.handle.withTx(async (tx) => {
		await tx
			.delete(engineKv)
			.where(eq(engineKv.key, `owner_decision:${taskId}`));
	});

describe("decisions made before they were recorded", () => {
	test.each([
		[
			"a pick whose merge waits",
			() => pickedPair(f, { by: "owner", task: NO_REVIEW, pause: true }),
		],
		[
			"a pick with no merge yet",
			() =>
				pickedPair(f, {
					by: "owner",
					task: { ...NO_REVIEW, requireReview: true },
				}),
		],
		["one run's approval", () => approvedAlone(f)],
	])(
		"at boot %s is the owner's again",
		async (_name, make) => {
			f = await groupFixture();
			const p = await make();
			await forgetAll(p.taskId);
			await f.restart();
			expect(await decisionOf(p.taskId)).toMatchObject({
				runId: p.runIds[0],
				ended: null,
			});
			const moved = await lead("set_status", {
				id: p.taskId,
				to: "ready",
				reason: "run it again",
			});
			expect(moved.rejection?.code).toBe("owners_decision");
		},
		150_000,
	);

	// An earlier version let the owner pick one attempt and then approve the
	// other: both waited. What they did last is what they decided.
	test("a pick of one attempt, then an approval of the other: the approval is theirs", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: NO_REVIEW,
			pause: true,
		});
		const [first, second] = p.runIds as [string, string];
		const job = await jobOf(first);
		const run = await f.svc.registry.get(second);
		const [saved] = await f.svc.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, mergeApprovalKey(first)));
		const approval = saved?.value as Record<string, unknown>;
		await f.svc.handle.withTx(async (tx) => {
			const { id: _, ...row } = job as NonNullable<typeof job>;
			await tx.insert(mergeJobs).values({
				...row,
				runId: second,
				branch: run?.branch as string,
				verifiedSha: run?.verifiedSha as string,
			});
			await tx.insert(engineKv).values({
				key: mergeApprovalKey(second),
				value: {
					...approval,
					runId: second,
					by: "owner:review",
					commit: run?.verifiedSha,
					verified: run?.verifiedSha,
					at: Number(approval.at) + 60_000,
				},
				updatedAt: new Date(),
			});
		});
		await forgetAll(p.taskId);
		await f.restart();
		expect(await decisionOf(p.taskId)).toMatchObject({ runId: second });
		expect((await p.group()).winnerRunId).toBe(second);
		await p.resume();
		await p.drain();
		await p.passes(2);
		await p.drain();
		expect(await p.landed()).not.toBe(0);
		expect((await jobOf(first))?.state).toBe("cancelled");
	}, 150_000);

	test("a pick that was sent back before the upgrade is taken for nothing", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: { ...NO_REVIEW, requireReview: true },
		});
		await p.api.tasks.reject({
			project: f.svc.name,
			id: p.taskId,
			reason: "no",
		});
		await forgetAll(p.taskId);
		await f.restart();
		expect(await decisionOf(p.taskId)).toBeNull();
	}, 150_000);

	test("attempts nobody picked are taken for nothing", async () => {
		f = await groupFixture();
		const p = await settledPair(f, { task: NO_REVIEW });
		await f.restart();
		expect(await decisionOf(p.taskId)).toBeNull();
		expect(
			(
				await f.svc.handle.db
					.select()
					.from(runs)
					.where(eq(runs.taskId, p.taskId))
			).length,
		).toBe(2);
	}, 150_000);
});

/** A red branch: whatever is queued waits. */
const holdTheQueue = () =>
	f.svc.handle.withTx((tx) =>
		tx.insert(engineKv).values({
			key: "main_red",
			value: { red: true, since: 1, branch: "main" },
			updatedAt: new Date(),
		}),
	);

const liftTheHold = () =>
	f.svc.handle.withTx(async (tx) => {
		await tx.delete(engineKv).where(eq(engineKv.key, "main_red"));
	});

/** A run of a task that asks for no review, its merge queued by the host alone
 *  and waiting on a red branch. */
async function queuedByTheHost() {
	const taskId = await f.task("merges by itself", NO_REVIEW);
	// Alive long enough for the branch to go red before the run finishes.
	await f.control({ slowMs: 3000 });
	const spawned = await f.spawn(taskId);
	const [runId] = (spawned.result?.runIds ?? []) as string[];
	// Launched first: a red branch holds back what has not started.
	await f.svc.scheduler.tick();
	await holdTheQueue();
	await f.until(async () => (await jobOf(runId as string)) !== undefined, {
		what: "the host to queue the merge",
		timeoutMs: 90_000,
	});
	return { taskId, runId: runId as string };
}

describe("every answer of the owner that sends work to land is their decision", () => {
	test("a yes to the card for files this machine runs, at once, whatever its job was marked", async () => {
		f = await groupFixture();
		const p = await answeredHostCard(f);
		const runId = p.runIds[0] as string;
		expect(await decisionOf(p.taskId)).toMatchObject({
			runId,
			kind: "approval",
			ended: null,
		});
		// The job still carries the host's own mark: the record is their yes.
		const [saved] = await f.svc.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, mergeApprovalKey(runId)));
		expect((saved?.value as { by?: string }).by).toBe("auto");
		// What they said yes to lands, and nothing of it is left to hold.
		await p.resume();
		await p.drain();
		expect(await mainFile()).toBe(`implemented by ${runId}`);
		expect((await git(["show", "main:AGENTS.md"], f.root)).exitCode).toBe(0);
		await p.passes(2);
		expect(await decisionOf(p.taskId)).toBeNull();
	}, 150_000);

	test("a yes to the lead's pick held on a card is their pick", async () => {
		f = await groupFixture();
		const p = await answeredLeadCard(f);
		const [picked] = p.runIds as [string, string];
		expect(await decisionOf(p.taskId)).toMatchObject({
			runId: picked,
			kind: "pick",
			groupId: p.groupId,
			ended: null,
		});
		expect(await p.group()).toEqual({
			status: "selecting",
			winnerRunId: picked,
		});
		// Its job travels as the owner's own pick does, not as the lead's.
		const [saved] = await f.svc.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, mergeApprovalKey(picked)));
		expect((saved?.value as { by?: string }).by).toBe("owner:select_winner");
		await p.resume();
		await p.drain();
		expect(await p.landed()).toBe(0);
		await p.passes(2);
		expect(await decisionOf(p.taskId)).toBeNull();
	}, 150_000);

	test("their try again on a merge mfw parked; mfw's own tries make no decision", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, { by: "lead", task: NO_REVIEW, pause: true });
		const runId = p.runIds[0] as string;
		const park = () =>
			f.svc.handle.withTx((tx) =>
				tx
					.update(mergeJobs)
					.set({ state: "parked", error: "rebase conflict in feature.txt" })
					.where(eq(mergeJobs.runId, runId)),
			);
		await park();
		// The host's own retry puts it back with nobody having said anything.
		expect(await f.svc.mergeQueue.retryParked()).toBe(1);
		expect((await jobOf(runId))?.state).toBe("queued");
		expect(await decisionOf(p.taskId)).toBeNull();
		await park();
		await p.api.review.mergeJob.retry({
			project: f.svc.name,
			jobId: (await jobOf(runId))?.id as number,
		});
		expect(await decisionOf(p.taskId)).toMatchObject({
			runId,
			kind: "pick",
			ended: null,
		});
	}, 150_000);

	test("an approval over a job the host queued is theirs from that write; the host's own queueing never is", async () => {
		f = await groupFixture();
		const { taskId, runId } = await queuedByTheHost();
		expect(await decisionOf(taskId)).toBeNull();
		const run = await f.svc.registry.get(runId);
		expect(
			await f.svc.mergeQueue.enqueue({
				runId,
				taskId,
				branch: run?.branch as string,
				targetBranch: "main",
				requireVerified: true,
				ownerApproved: "select_winner",
			}),
		).toEqual({ queued: true });
		expect(await decisionOf(taskId)).toMatchObject({
			runId,
			kind: "approval",
			ended: null,
		});
		const moved = await lead("set_status", {
			id: taskId,
			to: "ready",
			reason: "run it again",
		});
		expect(moved.rejection?.code).toBe("owners_decision");
		await liftTheHold();
		for (let i = 0; i < 6; i++) {
			await f.svc.mergeQueue.tick();
			await f.svc.supervisor.pass();
		}
		expect(await mainFile()).toBe(`implemented by ${runId}`);
		expect(await decisionOf(taskId)).toBeNull();
	}, 150_000);

	test("work the host merges by itself is never the owner's decision", async () => {
		f = await groupFixture();
		const { taskId, runId } = await queuedByTheHost();
		await f.svc.supervisor.pass();
		expect(await decisionOf(taskId)).toBeNull();
		await liftTheHold();
		for (let i = 0; i < 6; i++) {
			await f.svc.mergeQueue.tick();
			await f.svc.supervisor.pass();
		}
		expect(await mainFile()).toBe(`implemented by ${runId}`);
		expect(await decisionOf(taskId)).toBeNull();
	}, 150_000);

	// The card showed what the lead's pick changed in files this machine runs. A
	// yes is to that: what became protected between the card and the yes (a dev
	// environment approved meanwhile covers more files) is asked about, not
	// taken in by the click.
	test("a yes to the lead's pick card approves only the files the card was made of", async () => {
		f = await groupFixture();
		const p = await heldLeadCard(f);
		(
			f.svc.mergeQueue as unknown as {
				deps: { envProtectedPaths: () => readonly string[] };
			}
		).deps.envProtectedPaths = () => ["feature.txt"];
		await sayYes(f, p.actionId);
		await p.p.resume();
		await p.p.drain();
		expect(await p.p.landed()).toBeNull();
		const cards = (await f.svc.brainRuntime.actions.heldActions()).filter(
			(row) => row.tool === "host_executed_merge",
		);
		expect(cards).toHaveLength(1);
		expect((await jobOf(p.p.runIds[0] as string))?.state).toBe("held");
	}, 150_000);

	test("an answer that comes after the landing decides nothing", async () => {
		f = await groupFixture();
		const p = await answeredHostCard(f);
		await p.resume();
		await p.drain();
		await p.passes(2);
		expect(await p.landed()).toBe(0);
		expect(await decisionOf(p.taskId)).toBeNull();
		await f.svc.handle.withTx((tx) => ownerAnswered(tx, p.runIds[0] as string));
		expect(await decisionOf(p.taskId)).toBeNull();
	}, 150_000);
});

describe("an owner's answer recorded by an earlier version, adopted at boot", () => {
	test.each([
		["a yes to the card for files this machine runs", answeredHostCard],
		["a yes to the lead's own pick held on a card", answeredLeadCard],
		["a retry of a merge mfw parked", retriedParked],
	] as const)(
		"%s",
		async (_name, make) => {
			f = await groupFixture();
			const p = await make(f);
			// As an earlier version left it: the answer was taken, the decision not
			// recorded, and the job marked the host's own whoever's answer sent it.
			await forgetAll(p.taskId);
			await markedAutomatic(p.runIds[0] as string);
			await f.restart();
			expect(await decisionOf(p.taskId)).toMatchObject({
				runId: p.runIds[0],
				ended: null,
			});
			const moved = await lead("set_status", {
				id: p.taskId,
				to: "ready",
				reason: "run it again",
			});
			expect(moved.rejection?.code).toBe("owners_decision");
			// What they said yes to lands, and with it the decision is spent.
			await p.resume();
			await p.drain();
			await p.passes(2);
			expect(await decisionOf(p.taskId)).toBeNull();
			expect(await mainFile()).toContain("implemented by ");
		},
		200_000,
	);

	// The job stays the host's own (`by: "auto"`); only the renewal says a person
	// reviewed it, and it is all an adoption has to go by.
	test("a review approval renewed over a job the host had queued", async () => {
		f = await groupFixture();
		const { taskId, runId } = await queuedByTheHost();
		const run = await f.svc.registry.get(runId);
		expect(
			await f.svc.mergeQueue.enqueue({
				runId,
				taskId,
				branch: run?.branch as string,
				targetBranch: "main",
				requireVerified: true,
				ownerApproved: "review",
			}),
		).toEqual({ queued: true });
		expect(await savedApproval(runId)).toMatchObject({
			by: "auto",
			ownerReviewed: true,
		});
		await forgetAll(taskId);
		await f.restart();
		expect(await decisionOf(taskId)).toMatchObject({
			runId,
			kind: "approval",
			ended: null,
		});
		const moved = await lead("set_status", {
			id: taskId,
			to: "ready",
			reason: "run it again",
		});
		expect(moved.rejection?.code).toBe("owners_decision");
	}, 150_000);

	test("what the host queued, a card nobody answered and one they declined are not adopted", async () => {
		f = await groupFixture();
		const { taskId } = await queuedByTheHost();
		await f.restart();
		expect(await decisionOf(taskId)).toBeNull();
		await f.cleanup();

		f = await groupFixture();
		const held = await heldHostCard(f);
		await f.restart();
		expect(await decisionOf(held.p.taskId)).toBeNull();
		await held.p.api.brain.resolveDecision({
			project: f.svc.name,
			actionId: held.actionId,
			approve: false,
		});
		await f.restart();
		expect(await decisionOf(held.p.taskId)).toBeNull();
	}, 200_000);
});

describe("the repair run is the host's own", () => {
	const source = (file: string) =>
		readFileSync(join(import.meta.dir, "../../daemon/src", file), "utf8");

	test("only the host makes one, for the task whose merge turned the branch red", () => {
		const srcRoot = join(import.meta.dir, "../..");
		const files = [
			...new Bun.Glob("{daemon,api}/src/**/*.ts").scanSync(srcRoot),
		];
		const makes = files.filter((file) =>
			/kind:\s*"repair"/.test(readFileSync(join(srcRoot, file), "utf8")),
		);
		// One place builds the run: the engine's recovery of a red branch.
		expect(makes).toEqual(["daemon/src/run-engine.ts"]);
		const starts = files.filter((file) =>
			/startRegressionRepair\(/.test(readFileSync(join(srcRoot, file), "utf8")),
		);
		// Asked for by the host's own boot, never by a route or a lead's tool.
		expect(starts.sort()).toEqual([
			"daemon/src/boot.ts",
			"daemon/src/run-engine.ts",
		]);
		// It is asked only for the task a merge is the unambiguous cause of.
		const maintenance = source("maintenance.ts");
		expect(maintenance).toMatch(
			/if \(causeTaskId && !escalated && this\.deps\.startRepair\)/,
		);
		expect(maintenance).toMatch(/unambiguousCauseTask\(greenSha, tipSha\)/);
	});

	test("its merge is not held by the owner's decision, and landing it forgets nothing", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		await anotherChangesTheChecks();
		await p.resume();
		await f.svc.mergeQueue.ownerAcceptsProjectChecks();
		expect((await decisionOf(p.taskId))?.ended).not.toBeNull();
		const { runId } = await f.svc.engine.startRegressionRepair(
			p.taskId,
			"inc-1",
			"the branch is red",
		);
		await f.control({});
		await f.until(async () => (await jobOf(runId)) !== undefined, {
			what: "the repair's merge to be queued",
			timeoutMs: 90_000,
		});
		await p.drain();
		await p.passes(2);
		expect((await jobOf(runId))?.state).toBe("merged");
		// The decision is as it was: later results of the task still wait.
		expect((await decisionOf(p.taskId))?.ended).not.toBeNull();
		await aLaterRunWaitsForTheOwner(p);
	}, 200_000);

	// The owner may answer for the repair too (their retry of its parked merge),
	// and that answer is about the host's fix, not about the task's work.
	test("their answer for the repair's merge records nothing over their decision", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		await anotherChangesTheChecks();
		await p.resume();
		await f.svc.mergeQueue.ownerAcceptsProjectChecks();
		const before = await decisionOf(p.taskId);
		expect(before?.ended).not.toBeNull();
		// Alive long enough for the branch to move under it: its merge then
		// conflicts, and the host parks it.
		await f.control({ slowMs: 3000 });
		const { runId } = await f.svc.engine.startRegressionRepair(
			p.taskId,
			"inc-1",
			"the branch is red",
		);
		await otherWorkOnMain();
		await f.until(
			async () => {
				await f.svc.mergeQueue.tick();
				return (await jobOf(runId))?.state === "parked";
			},
			{ what: "the repair's merge to be parked", timeoutMs: 90_000 },
		);
		await p.api.review.mergeJob.retry({
			project: f.svc.name,
			jobId: (await jobOf(runId))?.id as number,
		});
		expect((await jobOf(runId))?.state).toBe("queued");
		expect(await decisionOf(p.taskId)).toEqual(before);
	}, 200_000);
});
