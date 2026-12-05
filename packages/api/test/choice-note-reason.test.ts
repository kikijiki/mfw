import "../../daemon/test/support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { engineKv, mergeJobs } from "@mfw/db/schema";
import { recordRunUsage } from "@mfw/db/spend";
import { eq } from "drizzle-orm";
import { git } from "../../daemon/src/git.ts";
import { ownerDecision } from "../../daemon/src/owner-decision.ts";
import {
	type GroupFixture,
	groupFixture,
} from "../../daemon/test/support/group-fixture.ts";
import { OWNER } from "../../daemon/test/support/owner.ts";
import { createCaller } from "../src/root.ts";
import {
	approvedAlone,
	type Picked,
	pickedPair,
} from "./group-pick-fixture.ts";

/**
 * WHY A FAILING CHOICE IS NOT RUNNING IS WHAT THE QUEUE ITSELF ANSWERS, by the
 * rule its dequeue takes jobs with, and a refusal of the last try is said
 * beside it until a later try gets past it. Real boot.
 */

let f: GroupFixture;
afterEach(async () => {
	await f?.cleanup();
});

const api = () => createCaller({ orchestrator: f.orchestrator });

const g = async (...args: string[]) => {
	const r = await git(args, f.root);
	if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
	return r.stdout.trim();
};

const commitOnMain = async (file: string, text: string) => {
	await writeFile(join(f.root, file), text);
	await g("add", file);
	await g("commit", "-q", "-m", `other work: ${file}`);
};

const jobOf = async (runId: string) => {
	const [job] = await f.svc.handle.db
		.select()
		.from(mergeJobs)
		.where(eq(mergeJobs.runId, runId));
	return job;
};
const runOf = (p: Picked) => p.runIds[0] as string;

const redRecord = (value: Record<string, unknown> | null) =>
	f.svc.handle.withTx(async (tx) => {
		await tx.delete(engineKv).where(eq(engineKv.key, "main_red"));
		if (value)
			await tx.insert(engineKv).values({
				key: "main_red",
				value: { red: true, since: 1, branch: "main", ...value },
				updatedAt: new Date(),
			});
	});

const readRed = async () => {
	const [row] = await f.svc.handle.db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, "main_red"));
	return row?.value as { branch?: string; causeTaskId?: string } | undefined;
};

const checkoutRecord = (found: string | null) =>
	f.svc.handle.withTx(async (tx) => {
		const value = { branch: "main", ...(found ? { found } : {}) };
		await tx
			.insert(engineKv)
			.values({ key: "landing_branch", value, updatedAt: new Date() })
			.onConflictDoUpdate({ target: engineKv.key, set: { value } });
	});

/** Makes the last refusal old enough for the queue to try it again. */
const ageRefusals = () =>
	f.svc.handle.withTx(async (tx) => {
		const [row] = await tx
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, "landing_blocked"));
		const value = row?.value as { jobs: Record<string, { lastAt: number }> };
		for (const job of Object.values(value.jobs)) job.lastAt -= 3_600_000;
		await tx
			.update(engineKv)
			.set({ value })
			.where(eq(engineKv.key, "landing_blocked"));
	});

const notes = async () => (await api().inbox.list()).items;

/** The one note about the landing of the choice. */
async function theNote(taskId: string) {
	const about = (await notes()).filter(
		(i) =>
			((i.kind === "merge_parked" || i.kind === "review") &&
				i.taskId === taskId) ||
			i.id.startsWith("host_grant:landing_blocked:"),
	);
	expect(about.map((i) => i.kind)).toEqual(["merge_parked"]);
	const note = about[0] as (typeof about)[number];
	return {
		...note,
		why: note.card?.why ?? "",
		quoted: (note.card?.quotes ?? [])
			.map((q) => `${q.label}: ${q.text}`)
			.join(" | "),
	};
}

const REFUSED = "git refused to move the branch";
const IN_TURN = "waits its turn";
const BACKOFF = "every 15 minutes";

/** What the note says for each answer of the queue's rule. */
const WAITS = {
	turn: IN_TURN,
	red: "is red",
	checkout: "checked out in the project folder",
	project: "waits for you to accept",
	backoff: BACKOFF,
};

type NotNow = { at: keyof typeof WAITS; branch?: string | null } | null;

/** The queue's own answer, and its dequeue's; the note must say the same. */
async function agrees(
	taskId: string,
	runId: string,
	expected: keyof typeof WAITS,
) {
	const queue = f.svc.mergeQueue as unknown as {
		notRunning(runId: string): Promise<NotNow>;
		nextJob(): Promise<{ runId: string } | null>;
	};
	const answer = await queue.notRunning(runId);
	expect(answer?.at ?? "turn").toBe(expected);
	expect((await queue.nextJob())?.runId ?? null).toBe(
		expected === "turn" ? runId : null,
	);
	const note = await theNote(taskId);
	for (const [at, words] of Object.entries(WAITS))
		expect([at, note.why.includes(words)]).toEqual([at, at === expected]);
	if (answer?.at === "red")
		expect(note.why).toContain(`waits while “${answer.branch}” is red`);
	return note;
}

/** One run's approval whose branch git will not move, tried `times`. */
async function refusedApproval(times: number, lockName = "index.lock") {
	const p = await approvedAlone(f);
	const lock = join(f.root, ".git", lockName);
	await writeFile(lock, "");
	await p.resume();
	for (let i = 0; i < times; i++)
		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
	return { p, lock };
}

const status = async (id: string) => (await f.svc.tasks.get(id))?.status;

async function runTo(taskId: string, until: "done" | "review") {
	const spawned = await f.spawn(taskId);
	const [runId] = (spawned.result?.runIds ?? []) as string[];
	await f.svc.scheduler.tick();
	await f.until(
		async () => {
			if (until === "done") await f.svc.mergeQueue.tick();
			return (await status(taskId)) === until;
		},
		{ what: `the task to be ${until}`, timeoutMs: 90_000 },
	);
	return String(runId);
}

describe("a red branch, as a real regression sweep leaves it", () => {
	test("one that still lets the chosen work through is not what the note says it waits on: git's refusal is", async () => {
		f = await groupFixture();
		const project = f.svc.name;
		const a = await f.task("first");
		await runTo(a, "done");
		await f.svc.maintenance.regressionSweep();
		await f.control({ files: { "b.txt": "second\n" } });
		const b = await f.task("second", {
			verification: {
				verifier: "deterministic",
				checks: [{ files_exist: ["b.txt"] }],
			},
		});
		await runTo(b, "done");
		await g("rm", "-q", "feature.txt");
		await g("commit", "-q", "-m", "a commit by hand that takes the file out");
		// The sweep traces the red to the second task; the repair is refused by a
		// spending limit of the owner's, so none is recorded.
		const limit = {
			by: OWNER,
			scope: "machine",
			kind: "agent",
			key: "claude-cli",
		} as const;
		await f.svc.budgets.set({
			...limit,
			entry: { window: "day", limitUsd: 10 },
		});
		for (const runId of ["a", "b", "c"])
			await recordRunUsage(f.svc.handle.db, {
				runId,
				accountKey: "claude-cli",
				usage: { costUsd: 4 },
				ts: new Date(),
			});
		await f.svc.budgets.evaluate();
		await f.svc.maintenance.regressionSweep().catch(() => {});
		expect(await readRed()).toMatchObject({ branch: "main", causeTaskId: b });

		// The owner lifts the limit, has the task done again and approves it.
		await f.svc.budgets.set({ ...limit, entry: null });
		await f.svc.budgets.evaluate();
		await f.control({});
		const value = { lost: true };
		await f.svc.handle.withTx((tx) =>
			tx
				.insert(engineKv)
				.values({
					key: `checks_baseline:task:${b}`,
					value,
					updatedAt: new Date(),
				})
				.onConflictDoUpdate({ target: engineKv.key, set: { value } }),
		);
		await f.svc.tasks.move(b, "ready", "human");
		const { runId } = await api().runs.startTask({ project, taskId: b });
		await f.until(async () => (await status(b)) === "review", {
			what: "the rework to wait in review",
			timeoutMs: 90_000,
		});
		const shown = await api().review.bundle({ project, taskId: b });
		if (shown.change.state !== "read") throw new Error("change unreadable");
		const lock = join(f.root, ".git", "index.lock");
		await writeFile(lock, "");
		await api().tasks.approve({
			project,
			id: b,
			commit: shown.change.commit,
			unshown: shown.files.filter((x) => x.unshown).map((x) => x.key),
			checksHash: shown.checkPlan?.hash,
		});
		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
		await agrees(b, runId, "turn");
		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
		const note = await agrees(b, runId, "backoff");
		expect(note.why).toContain(REFUSED);
		expect(note.why).toContain("clear what git names in the project folder");
		expect(note.quoted).toContain("index.lock");
		expect((await notes()).some((i) => i.kind === "main_red")).toBe(true);

		// And it was so: with the lock gone the work lands, the branch still red.
		await rm(lock);
		await ageRefusals();
		expect(await f.svc.mergeQueue.tick()).toBe("merged");
		expect(await readRed()).toMatchObject({ causeTaskId: b });
	}, 280_000);

	test("one about another branch than work lands on is said of that branch", async () => {
		f = await groupFixture();
		const a = await f.task("first");
		await runTo(a, "done");
		const { p } = await refusedApproval(2, "refs/heads/main.lock");
		// Work lands on another branch for a while, which turns red. git left the
		// refused merge staged, which is no part of that branch.
		await g("checkout", "-q", "-b", "old-line");
		await g("reset", "-q", "--hard", "main");
		await f.restart({ integrationBranch: "old-line" });
		await f.svc.maintenance.regressionSweep();
		await g("rm", "-q", "feature.txt");
		await g("commit", "-q", "-m", "a commit by hand that takes the file out");
		await f.svc.maintenance.regressionSweep().catch(() => {});
		expect(await readRed()).toMatchObject({ branch: "old-line" });
		await g("checkout", "-q", "-f", "main");
		await f.restart({ integrationBranch: "main" });
		await ageRefusals();

		expect(await f.svc.mergeQueue.tick()).toBe("paused");
		const note = await agrees(p.taskId, runOf(p), "red");
		expect(note.why).toContain("waits while “old-line” is red");
		expect(note.why).not.toContain("“main” is red");
		expect(note.why).toContain(REFUSED);
		expect(note.quoted).toContain("main.lock");
	}, 280_000);
});

describe("every wait a queued job can be in", () => {
	test("the note's reason is the queue's answer, and the refusal stays on it", async () => {
		f = await groupFixture();
		const p = await pickedPair(f, {
			by: "owner",
			task: { createdBy: "brain:decided" },
			pause: true,
		});
		const lock = join(f.root, ".git", "index.lock");
		await writeFile(lock, "");
		await p.resume();
		const { taskId } = p;
		const runId = runOf(p);
		const refused = async (expected: keyof typeof WAITS) => {
			const note = await agrees(taskId, runId, expected);
			expect(note.why).toContain(REFUSED);
			expect(note.quoted).toContain("What git said: ");
			expect(note.quoted).toContain("index.lock");
			// Behind a hold it says of no try when it will be made.
			if (expected !== "backoff") expect(note.why).not.toContain("I try");
			return note;
		};

		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
		await refused("turn");
		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
		await refused("backoff");
		await ageRefusals();
		await refused("turn");

		await redRecord({});
		await refused("red");
		await redRecord({ causeTaskId: taskId });
		await refused("turn");
		await redRecord({ causeTaskId: "ANOTHER-1" });
		await refused("red");
		await redRecord({ causeTaskId: taskId, repairRunId: "01REPAIRRUN" });
		await refused("red");
		await redRecord({ causeTaskId: taskId, escalated: true });
		await refused("red");
		await redRecord({ causeTaskId: taskId, branch: "old-line" });
		await refused("red");
		await redRecord(null);

		// The record of the refusal keeps what git said once the lock is gone.
		await rm(lock);
		await g("checkout", "-q", "-f", "-b", "aside");
		await checkoutRecord("aside");
		await refused("checkout");
		await g("checkout", "-q", "-f", "main");
		await checkoutRecord(null);

		// The project's checks wait for their answer: the pass that finds so does
		// not get past git's refusal, which stays.
		await f.svc.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, "checks_baseline:project")),
		);
		await ageRefusals();
		await f.svc.mergeQueue.tick();
		await refused("project");
		await redRecord({});
		await refused("red");
	}, 250_000);

	test("parked, a note says nothing of the holds a later try may meet", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		await commitOnMain("feature.txt", "other work\n");
		await p.resume();
		await p.drain();
		for (const red of [{}, { causeTaskId: p.taskId }, { branch: "old-line" }]) {
			await redRecord(red);
			const note = await theNote(p.taskId);
			expect(note.why).toContain(
				"I put it back in the queue by myself when no agent is running.",
			);
			expect(note.why).not.toMatch(/ red|checked out|waits until/);
		}
		await redRecord(null);
		await g("checkout", "-q", "-f", "-b", "aside");
		await checkoutRecord("aside");
		expect((await theNote(p.taskId)).why).not.toMatch(/checked out/);
	}, 150_000);

	test("an error mfw did not expect is said, with where its words are, whatever else holds", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		const queue = f.svc.mergeQueue as unknown as {
			process: (job: unknown) => Promise<unknown>;
		};
		queue.process = async () => {
			throw new Error("internal id 01ABC at /secret/place");
		};
		await p.resume();
		await f.svc.mergeQueue.tick();
		for (const [red, wait] of [
			[null, IN_TURN],
			[{}, "is red"],
		] as const) {
			await redRecord(red);
			const note = await theNote(p.taskId);
			expect(note.why).toContain(
				"It ended in an error mfw did not expect: the server log says why.",
			);
			expect(note.why).toContain(wait);
			expect(note.attention).toBe("act");
			expect(JSON.stringify(note)).not.toContain("/secret/place");
		}
	}, 150_000);

	test("mfw's own refusal to run git there is said as its check's, not git's", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		// A repository inside the project, with a program planted in its config.
		const inner = join(f.root, "inner");
		await g("init", "-q", "-b", "main", inner);
		const own = async (...args: string[]) => {
			const r = await git(
				["-c", "user.name=t", "-c", "user.email=t@t", ...args],
				inner,
			);
			if (r.exitCode !== 0) throw new Error(r.stderr);
		};
		await writeFile(join(inner, "a.txt"), "a\n");
		await own("add", "a.txt");
		await own("commit", "-q", "-m", "a");
		await g("-c", "advice.addEmbeddedRepo=false", "add", "inner");
		await g("commit", "-q", "-m", "record inner");
		await own("config", "filter.planted.clean", "./planted");
		await p.resume();
		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
		const note = await theNote(p.taskId);
		expect(note.why).toContain(
			"mfw would not run git there: what its check says is below, with what to do.",
		);
		expect(note.why).not.toContain(REFUSED);
		expect(note.quoted).toContain("What mfw’s check says: ");
		expect(note.quoted).toContain("filter.planted.clean");
	}, 150_000);

	test("a park with no tries left is the ordinary parked note, though the choice is not yet ended", async () => {
		f = await groupFixture();
		const p = await approvedAlone(f);
		await commitOnMain("feature.txt", "other work\n");
		await p.resume();
		await p.drain();
		await f.svc.handle.withTx((tx) =>
			tx
				.update(mergeJobs)
				.set({ parkRetries: 3 })
				.where(eq(mergeJobs.runId, runOf(p))),
		);
		expect((await ownerDecision(f.svc.handle.db, p.taskId))?.ended).toBeNull();
		const [note, ...more] = (await notes()).filter(
			(i) => i.kind === "merge_parked",
		);
		expect(more).toEqual([]);
		expect(note?.card?.why).toContain("mfw stopped retrying");
		expect(note?.card?.why).not.toContain("Your choice stands");
	}, 150_000);
});

describe("the card about files the host runs, over a pick", () => {
	test("says what “Not this time” does to the pick, and the desk then says why it ended", async () => {
		const lines = "a\nb\nc\nd\ne\nf\ng\nh\ni\n";
		f = await groupFixture();
		await commitOnMain("AGENTS.md", lines);
		const p = await pickedPair(f, {
			by: "owner",
			task: { createdBy: "brain:decided" },
			files: { "AGENTS.md": lines.replace("a\n", "A\n") },
			before: () => commitOnMain("feature.txt", "other work\n"),
		});
		await p.drain();
		expect((await jobOf(runOf(p)))?.state).toBe("parked");
		// The conflict goes, and main changes another line of the host's file, so
		// what would land is not what the pick showed.
		await g("rm", "-q", "feature.txt");
		await g("commit", "-q", "-m", "other work taken out");
		await commitOnMain("AGENTS.md", lines.replace("i\n", "I\n"));
		await f.svc.mergeQueue.retryParked();
		await p.drain();
		expect((await jobOf(runOf(p)))?.state).toBe("held");

		const card = (await notes()).find((i) => i.kind === "brain_decision");
		const no = card?.card?.options.find((o) => o.id === "decline");
		expect(no?.consequence).toStartWith("Ends your pick");
		expect(no?.consequence).toContain("the task goes back to Ready");
		expect(no?.consequence).toContain("keeps a note saying why");
		expect(no?.consequence).not.toContain("parked merge");
		const requestId = card?.requestId as string;
		await api().brain.resolveDecision({
			project: f.svc.name,
			actionId: requestId,
			approve: false,
		});
		await p.passes(2);

		expect(await p.task()).toBe("ready");
		expect((await jobOf(runOf(p)))?.state).toBe("abandoned");
		const ended = (await ownerDecision(f.svc.handle.db, p.taskId))?.ended;
		expect(ended?.why).toContain("declined this merge");
		const after = await notes();
		expect(after.filter((i) => i.kind === "merge_parked")).toEqual([]);
		expect(
			after.filter((i) => i.id.startsWith("host_grant:decision_ended:")),
		).toHaveLength(1);
		expect(await p.landed()).toBeNull();
	}, 200_000);
});
