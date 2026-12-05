import "../../daemon/test/support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { engineKv, mergeJobs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { git } from "../../daemon/src/git.ts";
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
 * WHILE THE OWNER'S PICK OR APPROVAL HAS FAILED TO LAND AND HAS NOT LANDED OR
 * ENDED, ONE NOTE ABOUT IT IS ON THE DESK, whatever its job does: it says what
 * the job waits for now and offers only answers that work then. Every screen
 * that sends the owner to the note on the desk has that note to send them to.
 * Real boot.
 */

let f: GroupFixture;
afterEach(async () => {
	await f?.cleanup();
});

const otherWorkOnMain = async () => {
	await writeFile(join(f.root, "feature.txt"), "other work\n");
	await git(["add", "feature.txt"], f.root);
	await git(["commit", "-q", "-m", "other work on main"], f.root);
};

const jobOf = async (runId: string) => {
	const [job] = await f.svc.handle.db
		.select()
		.from(mergeJobs)
		.where(eq(mergeJobs.runId, runId));
	return job;
};
const runOf = (p: Picked) => p.runIds[0] as string;
const jobId = async (p: Picked) => (await jobOf(runOf(p)))?.id as number;
const decisionOf = (taskId: string) => ownerDecision(f.svc.handle.db, taskId);

const setJob = (p: Picked, patch: Partial<typeof mergeJobs.$inferInsert>) =>
	f.svc.handle.withTx((tx) =>
		tx
			.update(mergeJobs)
			.set({ ...patch, updatedAt: new Date() })
			.where(eq(mergeJobs.runId, runOf(p))),
	);

const red = (on: boolean) =>
	f.svc.handle.withTx(async (tx) => {
		await tx.delete(engineKv).where(eq(engineKv.key, "main_red"));
		if (on)
			await tx.insert(engineKv).values({
				key: "main_red",
				value: { red: true, since: 1, branch: "main" },
				updatedAt: new Date(),
			});
	});

const heldByCheckout = (found: string) =>
	f.svc.handle.withTx(async (tx) => {
		const value = { branch: "main", found };
		await tx
			.insert(engineKv)
			.values({ key: "landing_branch", value, updatedAt: new Date() })
			.onConflictDoUpdate({ target: engineKv.key, set: { value } });
	});

async function parkedPick() {
	const p = await pickedPair(f, {
		by: "owner",
		task: { createdBy: "brain:decided" },
		before: otherWorkOnMain,
	});
	await p.drain();
	expect((await jobOf(runOf(p)))?.state).toBe("parked");
	return p;
}

async function parkedApproval() {
	const p = await approvedAlone(f);
	await otherWorkOnMain();
	await p.resume();
	await p.drain();
	expect((await jobOf(runOf(p)))?.state).toBe("parked");
	return p;
}

async function mfwTries(p: Picked) {
	await f.svc.mergeQueue.retryParked();
	await p.drain();
	await p.passes(1);
}

/** mfw puts the parked job back in the queue, and nothing runs it yet. */
async function requeued(p: Picked) {
	expect(await f.svc.mergeQueue.retryParked()).toBe(1);
	expect((await jobOf(runOf(p)))?.state).toBe("queued");
}

const notes = async (p: Picked) => (await p.api.inbox.list()).items;

/** Every note on the desk about the landing of the choice, or about its work. */
const aboutIt = async (p: Picked) =>
	(await notes(p)).filter(
		(i) =>
			((i.kind === "merge_parked" || i.kind === "review") &&
				i.taskId === p.taskId) ||
			i.id.startsWith("host_grant:landing_blocked:"),
	);

/** The screens that send the owner to a note on the desk, now. */
async function pointing(p: Picked): Promise<string[]> {
	const project = f.svc.name;
	const [glance, task, plan, listed, bundle] = await Promise.all([
		p.api.lead.glance({ project }),
		p.api.lead.task({ project, id: p.taskId }),
		p.api.lead.plan({ project }),
		p.api.runs.list({ project }),
		p.bundle(),
	]);
	const said = (value: unknown, words: RegExp) =>
		words.test(JSON.stringify(value));
	return [
		said(glance, /keeps? failing to land/) ? "desk summary" : "",
		said(task, /see the note on the desk/) ? "task page" : "",
		said(plan, /"kind":"stuck"/) ? "plan" : "",
		said(listed, /"landingStuck":true/) ? "agents at work" : "",
		bundle.mergeJob?.blocked ? "review bar" : "",
	].filter(Boolean);
}

const PARKED = [
	"retry_merge",
	"send_to_ready",
	"abandon_merge",
	"open",
	"later",
];
/** Only these work on a job that is not parked. */
const MOVING = ["abandon_merge", "open", "later"];

/**
 * One note about it, the choice's own, saying `says` and offering `options`;
 * every screen that sends them to a note therefore has it.
 */
async function oneNote(p: Picked, says: string, options: string[]) {
	const about = await aboutIt(p);
	expect(about.map((i) => i.kind)).toEqual(["merge_parked"]);
	const note = about[0] as (typeof about)[number];
	expect(note.card?.why).toContain(says);
	// Only a job in its turn or being tried is not put to them.
	expect(note.attention).toBe(
		[IN_LINE, "I am trying again now"].some((w) => says.startsWith(w))
			? "know"
			: "act",
	);
	expect(note.card?.why).toContain("Your choice stands");
	expect(note.card?.options.map((o): string => o.id)).toEqual(options);
	return note;
}

const quoted = (note: Awaited<ReturnType<typeof oneNote>>) =>
	(note.card?.quotes ?? []).map((q) => `${q.label}: ${q.text}`).join(" | ");

/** Every screen that sends the owner to the note of a pick's blocked landing. */
const ALL = ["desk summary", "task page", "plan", "review bar"];

const NOW_PARKED =
	"I put it back in the queue by myself when no agent is running.";
const IN_LINE = "It is back in the queue and waits its turn.";
const RED = "waits while “main” is red";
const ELSEWHERE = "waits until “main” is checked out in the project folder";

describe("the queue's own rebase, as boot wires it", () => {
	test("the rebased tip is told before the run's source ref moves to it", async () => {
		f = await groupFixture();
		const run = async (...args: string[]) => {
			const r = await git(args, f.root);
			if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
			return r.stdout.trim();
		};
		const base = await run("rev-parse", "main");
		await otherWorkOnMain();
		const onto = await run("rev-parse", "main");
		// A run's work on the older main, which rebases cleanly.
		const tree = await run("rev-parse", `${base}^{tree}`);
		const old = await run("commit-tree", tree, "-p", base, "-m", "its work");
		const ref = "refs/mfw/quarantine/01WIRED";
		await run("update-ref", ref, old);
		const queue = f.svc.mergeQueue as unknown as {
			deps: {
				rebaseClone(
					job: unknown,
					onto: string,
					publishing: (tip: string) => Promise<void>,
				): Promise<{ ok: boolean; tip?: string }>;
			};
		};
		const told: string[] = [];
		const res = await queue.deps.rebaseClone(
			{ runId: "01WIRED", targetBranch: "main" },
			onto,
			async (tip) => {
				told.push(tip, await run("rev-parse", ref));
			},
		);
		expect(res.ok).toBe(true);
		expect(told).toEqual([res.tip as string, old]);
	}, 150_000);
});

describe.each([
	["a pick", () => parkedPick(), "ready"],
	["an approval of a task in review", parkedApproval, "review"],
] as const)("the one note of %s, whatever its job does", (_name, make, left) => {
	test("parked, back in the queue, held by a red branch or the checkout, in flight, and after their own try", async () => {
		f = await groupFixture();
		const p = await make();
		const first = await oneNote(p, NOW_PARKED, PARKED);
		expect(quoted(first)).toContain("rebase conflict in feature.txt");
		expect(await pointing(p)).toEqual([]);

		await mfwTries(p);
		expect((await jobOf(runOf(p)))?.parkRetries).toBe(2);
		await oneNote(p, NOW_PARKED, PARKED);
		const parkedAt = await pointing(p);
		expect(parkedAt).toContain("desk summary");
		expect(parkedAt).toContain("review bar");

		await requeued(p);
		const inLine = await oneNote(p, IN_LINE, MOVING);
		expect(quoted(inLine)).toContain("rebase conflict in feature.txt");
		const moving = await pointing(p);
		for (const screen of left === "ready"
			? ALL
			: ["desk summary", "review bar"])
			expect(moving).toContain(screen);

		// The branch goes red: nothing tries the job, however long.
		await red(true);
		await p.drain();
		await p.passes(2);
		const held = await oneNote(p, RED, MOVING);
		expect(quoted(held)).toContain("rebase conflict in feature.txt");
		const pointers = await pointing(p);
		for (const screen of ["desk summary", "review bar"])
			expect(pointers).toContain(screen);
		// "Not now" lasts while nothing about the merge changes.
		const later = held.card?.options.find((o) => o.id === "later");
		expect(later?.consequence).toContain("until this merge job changes");
		await p.api.inbox.dismiss({ project: f.svc.name, itemId: held.id });
		await p.passes(2);
		const aside = (await aboutIt(p))[0];
		expect(aside?.deferred).toBe(true);
		await p.api.inbox.bringBack({ project: f.svc.name, itemId: held.id });

		await f.restart();
		await p.passes(2);
		expect((await jobOf(runOf(p)))?.state).toBe("queued");
		await oneNote(p, RED, MOVING);
		expect(await pointing(p)).toContain("review bar");

		// Another checkout than the branch mfw lands on, as a start records it,
		// holds every merge.
		await git(["checkout", "-q", "-b", "aside"], f.root);
		await heldByCheckout("aside");
		await red(false);
		await p.drain();
		await p.passes(2);
		expect((await jobOf(runOf(p)))?.state).toBe("queued");
		await oneNote(p, ELSEWHERE, MOVING);
		expect(await pointing(p)).toContain("desk summary");
		await red(true);
		await git(["checkout", "-q", "main"], f.root);
		await oneNote(p, RED, MOVING);

		// In flight, as the queue records each step.
		for (const [state, says] of [
			["merging", "I am trying again now, putting it onto"],
			["rebasing", "I am trying again now, rebasing it onto"],
			["reverifying", "I am trying again now, running the checks"],
		] as const) {
			await setJob(p, { state, error: null });
			await oneNote(p, says, MOVING);
			expect(await pointing(p)).toContain("review bar");
		}

		// Their own try: no screen says it keeps failing, and the note stays.
		await setJob(p, { state: "parked", error: "rebase conflict in x" });
		await oneNote(p, NOW_PARKED, PARKED);
		await p.api.review.mergeJob.retry({
			project: f.svc.name,
			jobId: await jobId(p),
		});
		await oneNote(p, RED, MOVING);
		expect(await pointing(p)).toEqual([]);
		await f.restart();
		await p.passes(2);
		await oneNote(p, RED, MOVING);

		// Stop, from a job that waits in the queue.
		const stop = (await oneNote(p, RED, MOVING)).card?.options.find(
			(o) => o.id === "abandon_merge",
		);
		expect(stop?.consequence).toStartWith("Ends your choice");
		expect(stop?.consequence).toContain(
			left === "ready" ? "goes back to Ready" : "stays in review",
		);
		await p.api.review.mergeJob.abandon({
			project: f.svc.name,
			jobId: await jobId(p),
		});
		expect(await p.task()).toBe(left);
		expect(await decisionOf(p.taskId)).toBeNull();
		await p.passes(2);
		const after = await aboutIt(p);
		expect(after.map((i) => i.kind)).toEqual(
			left === "review" ? ["review"] : [],
		);
		expect(await pointing(p)).toEqual([]);
	}, 280_000);
});

describe("the other waits a failing choice can be in", () => {
	test("waiting for the project-checks answer", async () => {
		f = await groupFixture();
		// A pick lands unattended, so the project's checks can hold it.
		const p = await parkedPick();
		await mfwTries(p);
		await f.svc.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, "checks_baseline:project")),
		);
		await mfwTries(p);
		expect(await f.svc.mergeQueue.waitingOn(runOf(p))).toBe("never_accepted");
		const note = await oneNote(
			p,
			"waits for you to accept this project’s checks",
			MOVING,
		);
		expect(quoted(note)).toContain("rebase conflict in feature.txt");
	}, 200_000);

	test("git refusing to move the branch: git's words and the way out, until it lands", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		const lock = join(f.root, ".git", "index.lock");
		await writeFile(lock, "");
		await p.resume();
		await f.svc.mergeQueue.tick();
		expect((await jobOf(runOf(p)))?.state).toBe("queued");
		const refused = await oneNote(p, "git refused to move the branch", MOVING);
		expect(refused.card?.why).toContain("waits its turn");
		expect(quoted(refused)).toContain("What git said: ");
		expect(quoted(refused)).toContain("index.lock");
		await f.svc.mergeQueue.tick();
		const pointers = await pointing(p);
		for (const screen of ["desk summary", "review bar"])
			expect(pointers).toContain(screen);
		expect(
			(await oneNote(p, "git refused to move the branch", MOVING)).card?.why,
		).toContain("every 15 minutes");

		await rm(lock);
		await f.svc.handle.withTx(async (tx) => {
			const [row] = await tx
				.select()
				.from(engineKv)
				.where(eq(engineKv.key, "landing_blocked"));
			const value = row?.value as { jobs: Record<string, { lastAt: number }> };
			for (const job of Object.values(value.jobs)) job.lastAt -= 60_000;
			await tx
				.update(engineKv)
				.set({ value })
				.where(eq(engineKv.key, "landing_blocked"));
		});
		await p.drain();
		await p.passes(1);
		expect((await jobOf(runOf(p)))?.state).toBe("merged");
		expect(await aboutIt(p)).toEqual([]);
		expect(await pointing(p)).toEqual([]);
	}, 200_000);

	test("held on the card about files the host runs: that card is the one note", async () => {
		f = await groupFixture();
		const p = await parkedPick();
		await mfwTries(p);
		// The work that was in the way goes, and the next try meets the gate.
		await git(["reset", "-q", "--hard", "HEAD~1"], f.root);
		const queue = f.svc.mergeQueue as unknown as {
			ownerAllows(job: unknown, base: string, sha: string): Promise<string>;
			holdForOwner(job: unknown, sha: string, change: unknown): Promise<void>;
		};
		queue.ownerAllows = async (job, _base, sha) => {
			await queue.holdForOwner(job, sha, {
				fingerprint: "f",
				paths: [".envrc"],
			});
			return "held";
		};
		await mfwTries(p);
		expect((await jobOf(runOf(p)))?.state).toBe("held");
		expect(await aboutIt(p)).toEqual([]);
		const cards = (await notes(p)).filter(
			(i) => i.kind === "brain_decision" && i.runId === undefined,
		);
		expect(cards).toHaveLength(1);
		expect(await pointing(p)).toEqual([]);
	}, 200_000);

	test("mfw's tries running out ends it: the ended choice's note takes over", async () => {
		f = await groupFixture();
		const p = await parkedApproval();
		await mfwTries(p);
		await mfwTries(p);
		expect((await decisionOf(p.taskId))?.ended).not.toBeNull();
		expect(await aboutIt(p)).toEqual([]);
		expect(
			(await notes(p)).filter((i) =>
				i.id.startsWith("host_grant:decision_ended:"),
			),
		).toHaveLength(1);
		expect(await pointing(p)).toEqual([]);
	}, 200_000);

	test("the older note of a landing that keeps failing speaks for what is no choice of theirs", async () => {
		f = await groupFixture();
		const p = await parkedApproval();
		await mfwTries(p);
		await requeued(p);
		await red(true);
		const older = async () =>
			(await aboutIt(p)).map((i) =>
				i.id.startsWith("host_grant:landing_blocked:") ? "older" : i.kind,
			);
		expect(await older()).toEqual(["merge_parked"]);
		const key = `owner_decision:${p.taskId}`;
		const [row] = await f.svc.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, key));
		const set = (value: Record<string, unknown>) =>
			f.svc.handle.withTx((tx) =>
				tx.update(engineKv).set({ value }).where(eq(engineKv.key, key)),
			);
		// Their decision on the task is about another run than the failing one.
		await set({ ...(row?.value as object), runId: "01OTHERRUN" });
		expect(await older()).toEqual(["older"]);
		await set(row?.value as Record<string, unknown>);
		expect(await older()).toEqual(["merge_parked"]);
		await f.svc.handle.withTx((tx) =>
			endDecision(tx, p.taskId, runOf(p), "something else ended it"),
		);
		expect((await older()).sort()).toEqual(["older"]);
	}, 200_000);
});
