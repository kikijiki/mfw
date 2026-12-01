import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { decisions, mergeJobs, runs } from "@mfw/db/schema";
import { repoWithdrawal } from "../src/claims-approval-git.ts";
import {
	type ApprovalEvent,
	type ApprovalFacts,
	type ApprovalJob,
	type ApprovalRecord,
	type ApprovalRun,
	judgeApproval,
	latestAnswers,
	type Standing,
} from "../src/claims-approval-validity.ts";
import { loadHostEvidence } from "../src/claims-evidence.ts";
import { git, gitOk } from "../src/git.ts";
import { quarantineRef } from "../src/host-git/fetch.ts";

/**
 * Every single check that can withdraw an approval, alone. Many of them overlap
 * through the real services (an abandoned merge also moves the task), so a test
 * driven through those still passes with one check gone. Each case here changes
 * ONE fact of a standing approval and names the reason it must give.
 *
 * Checks that overlap by design, and so have no case that only they can fail:
 *  - `standingApprovals` keeps only approving answers before it judges them, and
 *    `judgeApproval` refuses a decline itself (tested here on the pure judge);
 *  - the `merge.abandoned` event and the job's `abandoned` state say the same
 *    thing: each is tested alone here, the services write both;
 *  - the red-main EVENT and the breaker's CURRENT cause: each tested alone here;
 *  - `repoWithdrawal`'s "gone from the branch" and "changes undone" both catch a
 *    plain reset. The cases below are the ones only one of them can see;
 *  - git failing (`unchecked`) has several exits. One that git itself cannot be
 *    made to reach from a test (a `log` or `diff` that fails after both commits
 *    resolved) has no case of its own: it can only withdraw, never back.
 */

// ---------- the pure judge ----------

const RECORD: ApprovalRecord = {
	seq: 1,
	taskId: "MFW-1",
	runId: "run-1",
	approved: true,
	actor: "owner",
	commit: "c1",
	eventSeq: 10,
	ts: 5000,
};
const RUN: ApprovalRun = {
	id: "run-1",
	taskId: "MFW-1",
	kind: "task",
	startedAt: 1000,
	verifiedSha: "c1",
};
const JOB: ApprovalJob = {
	runId: "run-1",
	state: "queued",
	targetBranch: "main",
	branch: "work",
	verifiedSha: "c1",
	rebasedSha: null,
};
const facts = (over: Partial<ApprovalFacts> = {}): ApprovalFacts => ({
	runs: [RUN],
	jobs: [JOB],
	events: [],
	mainRed: { red: false },
	...over,
});
const why = (f: ApprovalFacts, record: ApprovalRecord = RECORD) => {
	const judged = judgeApproval(record, f);
	return judged.standing ? "standing" : judged.why;
};
const event = (
	seq: number,
	type: string,
	payload: Record<string, unknown> = {},
	taskId: string | null = "MFW-1",
	runId: string | null = null,
): ApprovalEvent => ({ seq, type, payload, taskId, runId });
const merged = event(
	11,
	"merge.completed",
	{ sha: "m1", target: "main" },
	"MFW-1",
	"run-1",
);

test("the base case stands, so each case below has one cause", () => {
	expect(why(facts())).toBe("standing");
});

describe("the record itself", () => {
	test("a decline", () => {
		expect(why(facts(), { ...RECORD, approved: false })).toBe("declined");
	});
	for (const [name, record, f] of [
		["no run", { ...RECORD, runId: null }, facts()],
		// The job names none either, so only the record check can refuse it.
		[
			"no commit",
			{ ...RECORD, commit: null },
			facts({
				jobs: [{ ...JOB, verifiedSha: null }],
				runs: [{ ...RUN, verifiedSha: null }],
			}),
		],
		["no event position", { ...RECORD, eventSeq: null }, facts()],
		["no actor", { ...RECORD, actor: null }, facts()],
	] as const)
		test(`unbound: ${name}`, () => {
			expect(why(f, record)).toBe("unbound");
		});
});

describe("the run", () => {
	test("it does not exist", () => {
		expect(why(facts({ runs: [] }))).toBe("no_run");
	});
	test("it is another task's", () => {
		expect(why(facts({ runs: [{ ...RUN, taskId: "MFW-2" }] }))).toBe("no_run");
	});

	const other = (over: Partial<ApprovalRun>): ApprovalRun => ({
		...RUN,
		id: "run-2",
		verifiedSha: null,
		...over,
	});
	test("a work run that started after it", () => {
		expect(why(facts({ runs: [RUN, other({ startedAt: 2000 })] }))).toBe(
			"newer_run",
		);
	});
	test("a work run that started after the answer, whatever its clock said before", () => {
		const late = { ...RUN, startedAt: 9000 };
		expect(why(facts({ runs: [late, other({ startedAt: 6000 })] }))).toBe(
			"newer_run",
		);
	});
	for (const kind of ["repair", "import"])
		test(`a newer ${kind} run replaces the work`, () => {
			expect(
				why(facts({ runs: [RUN, other({ startedAt: 2000, kind })] })),
			).toBe("newer_run");
		});
	test("an older run, a reading run and another task's run do not", () => {
		expect(
			why(
				facts({
					runs: [
						RUN,
						other({ startedAt: 500 }),
						other({ id: "run-3", startedAt: 2000, kind: "brain" }),
						other({ id: "run-4", startedAt: 2000, taskId: "MFW-2" }),
					],
				}),
			),
		).toBe("standing");
	});
});

describe("the merge job and its commits", () => {
	test("no merge job is not an approval that stands", () => {
		expect(why(facts({ jobs: [] }))).toBe("not_queued");
		expect(why(facts({ jobs: [{ ...JOB, runId: "run-2" }] }))).toBe(
			"not_queued",
		);
	});
	test("the job abandoned", () => {
		expect(why(facts({ jobs: [{ ...JOB, state: "abandoned" }] }))).toBe(
			"abandoned",
		);
	});
	// A card edited and put back leaves no status event: only the job says so.
	test("the job cancelled", () => {
		expect(why(facts({ jobs: [{ ...JOB, state: "cancelled" }] }))).toBe(
			"cancelled",
		);
	});
	// The three database commits, one at a time.
	test("the job's verified commit moved", () => {
		expect(why(facts({ jobs: [{ ...JOB, verifiedSha: "c2" }] }))).toBe(
			"other_commit",
		);
	});
	test("the job was rebased to another commit", () => {
		expect(why(facts({ jobs: [{ ...JOB, rebasedSha: "c2" }] }))).toBe(
			"other_commit",
		);
		expect(why(facts({ jobs: [{ ...JOB, rebasedSha: "c1" }] }))).toBe(
			"standing",
		);
	});
	test("the run's verified commit moved", () => {
		expect(why(facts({ runs: [{ ...RUN, verifiedSha: "c2" }] }))).toBe(
			"other_commit",
		);
	});
});

describe("what happened since", () => {
	const after = (...events: ApprovalEvent[]) => why(facts({ events }));

	test("the merge abandoned, by the event alone", () => {
		expect(after(event(11, "merge.abandoned", {}, "MFW-1", "run-1"))).toBe(
			"abandoned",
		);
	});
	for (const type of ["main.red", "main.red_attributed", "main.red_escalated"])
		test(`${type} pinned on the task`, () => {
			expect(after(event(11, type, { causeTaskId: "MFW-1" }, null))).toBe(
				"main_red",
			);
			expect(after(event(11, type, { causeTaskId: "MFW-2" }, null))).toBe(
				"standing",
			);
		});
	test("the task deleted", () => {
		expect(after(event(11, "task.deleted"))).toBe("task_deleted");
	});
	test("another task deleted", () => {
		expect(after(event(11, "task.deleted", {}, "MFW-2"))).toBe("standing");
	});
	test("what came before the answer is not news", () => {
		expect(
			after(
				event(10, "task.deleted"),
				event(9, "merge.abandoned", {}, "MFW-1", "run-1"),
			),
		).toBe("standing");
	});
	for (const [from, to] of [
		["review", "ready"],
		["review", "blocked"],
		["review", "done"],
		["review", "archived"],
		["done", "ready"],
	])
		test(`moved ${from} to ${to} with nothing landed`, () => {
			expect(after(event(11, "task.status_changed", { from, to }))).toBe(
				"task_moved",
			);
		});
	test("closed after it landed, then filed away, is still the same work", () => {
		expect(
			after(
				merged,
				event(12, "task.status_changed", { from: "review", to: "done" }),
				event(13, "task.status_changed", { from: "done", to: "archived" }),
			),
		).toBe("standing");
	});
	test("closed BEFORE it landed is not that", () => {
		expect(
			after(event(11, "task.status_changed", { from: "review", to: "done" }), {
				...merged,
				seq: 12,
			}),
		).toBe("task_moved");
	});
	test("landed, then sent anywhere else", () => {
		expect(
			after(
				merged,
				event(12, "task.status_changed", { from: "done", to: "ready" }),
			),
		).toBe("task_moved");
	});
	test("the breaker blames the landed task now, with no event for it", () => {
		const red = { red: true, causeTaskId: "MFW-1" };
		expect(why(facts({ events: [merged], mainRed: red }))).toBe("main_red");
		expect(why(facts({ mainRed: red }))).toBe("standing");
		expect(
			why(facts({ events: [merged], mainRed: { ...red, red: false } })),
		).toBe("standing");
	});
});

describe("the newest answer wins", () => {
	test("a later decline of the run takes the approval back", () => {
		expect(
			latestAnswers([{ ...RECORD, seq: 2, approved: false }, RECORD]).map(
				(a) => a.approved,
			),
		).toEqual([false]);
	});
	test("a decline that names no run takes back the task's approvals", () => {
		expect(
			latestAnswers([
				RECORD,
				{ ...RECORD, seq: 2, runId: null, approved: false },
			]).every((a) => !a.approved),
		).toBe(true);
	});
});

// ---------- the repository ----------

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

/** A repository where `work` (one file) is merged into main. */
async function repo() {
	const root = await mkdtemp(join(tmpdir(), "mfw-approval-git-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const run = (...args: string[]) => gitOk(args, root);
	await git(["init", "-q", "-b", "main"], root);
	await run("config", "user.email", "t@t");
	await run("config", "user.name", "t");
	const commit = async (file: string, text: string, message: string) => {
		await writeFile(join(root, file), text);
		await run("add", "-A");
		await run("commit", "-q", "-m", message);
		return run("rev-parse", "HEAD");
	};
	await commit("shared.txt", "one\n", "init");
	const base = await run("rev-parse", "HEAD");
	await run("checkout", "-q", "-b", "work");
	const work = await commit("shared.txt", "two\n", "work");
	await run("checkout", "-q", "main");
	await run("merge", "-q", "--no-ff", "-m", "merge work", "work");
	const sha = await run("rev-parse", "HEAD");
	const standing = (
		over: { commit?: string; landed?: Standing["landed"] } = {},
	): Standing => ({
		record: {
			...RECORD,
			taskId: "MFW-1",
			runId: "run-1",
			commit: over.commit ?? work,
		},
		job: { ...JOB, state: "merged", verifiedSha: over.commit ?? work },
		landed: over.landed === undefined ? { sha, target: "main" } : over.landed,
	});
	return { root, run, commit, base, work, sha, standing };
}

describe("what git says about landed work", () => {
	test("untouched: nothing to take back", async () => {
		const r = await repo();
		expect(await repoWithdrawal(r.root, r.standing())).toBeNull();
	});

	// Only the revert's message can show this one: the file differs again.
	test("a revert followed by later changes to the same file", async () => {
		const r = await repo();
		await r.run("revert", "--no-edit", "-m", "1", r.sha);
		await r.commit("shared.txt", "three\n", "later work");
		expect(await repoWithdrawal(r.root, r.standing())).toBe("reverted");
	});

	test("a revert that names the work's own commit", async () => {
		const r = await repo();
		await r.commit(
			"shared.txt",
			"one\n",
			`undo\n\nThis reverts commit ${r.work}.`,
		);
		await r.commit("shared.txt", "three\n", "later work");
		expect(await repoWithdrawal(r.root, r.standing())).toBe("reverted");
	});

	// Only "gone from the branch" can show this one: the file differs from before
	// the merge, and no message says anything.
	test("force-pushed away to a history with other changes to the file", async () => {
		const r = await repo();
		await r.run("reset", "-q", "--hard", r.base);
		await r.commit("shared.txt", "three\n", "another history");
		expect(await repoWithdrawal(r.root, r.standing())).toBe("reverted");
	});

	// A revert commit that was itself force-pushed away, with the merge too.
	test("the revert commit gone after a force push that dropped the work", async () => {
		const r = await repo();
		await r.run("revert", "--no-edit", "-m", "1", r.sha);
		await r.run("reset", "-q", "--hard", r.base);
		await r.commit("shared.txt", "three\n", "rewritten");
		expect(await repoWithdrawal(r.root, r.standing())).toBe("reverted");
	});

	test("undone by hand: only the files show it", async () => {
		const r = await repo();
		await r.commit("shared.txt", "one\n", "tidy");
		expect(await repoWithdrawal(r.root, r.standing())).toBe("reverted");
	});

	test("the merge does not contain the approved commit", async () => {
		const r = await repo();
		await r.run("checkout", "-q", "-b", "other", r.base);
		const other = await r.commit("other.txt", "x\n", "never landed");
		await r.run("checkout", "-q", "main");
		expect(await repoWithdrawal(r.root, r.standing({ commit: other }))).toBe(
			"other_commit",
		);
	});

	test("no repository, or no such branch, cannot be checked", async () => {
		const r = await repo();
		expect(await repoWithdrawal(null, r.standing())).toBe("unchecked");
		expect(
			await repoWithdrawal(
				r.root,
				r.standing({ landed: { sha: r.sha, target: "gone" } }),
			),
		).toBe("unchecked");
	});

	// A first commit has no parent to compare the files with.
	test("a diff git cannot make counts as withdrawn", async () => {
		const r = await repo();
		expect(
			await repoWithdrawal(
				r.root,
				r.standing({ commit: r.base, landed: { sha: r.base, target: "main" } }),
			),
		).toBe("unchecked");
	});
});

describe("what git says about work still waiting", () => {
	test("the branch moved on", async () => {
		const r = await repo();
		await r.run("checkout", "-q", "work");
		await r.commit("more.txt", "more\n", "more");
		expect(await repoWithdrawal(r.root, r.standing({ landed: null }))).toBe(
			"tip_moved",
		);
	});
	test("the host's own copy of the run is read before the branch", async () => {
		const r = await repo();
		await r.run("update-ref", quarantineRef("run-1"), r.base);
		expect(await repoWithdrawal(r.root, r.standing({ landed: null }))).toBe(
			"tip_moved",
		);
	});
	test("unmoved, and with no repository to ask", async () => {
		const r = await repo();
		expect(
			await repoWithdrawal(r.root, r.standing({ landed: null })),
		).toBeNull();
		expect(await repoWithdrawal(null, r.standing({ landed: null }))).toBeNull();
	});
});

// ---------- which decision rows are the owner's approval of work ----------

async function db(): Promise<ProjectDbHandle> {
	const dir = await mkdtemp(join(tmpdir(), "mfw-approval-rows-"));
	const h = await openProjectDb(join(dir, ".mfw"));
	cleanups.push(
		() => rm(dir, { recursive: true, force: true }),
		() => h.close(),
	);
	// No repository is registered, so the queue's own pin is what holds: these
	// tests judge the decision rows. (A registered repository that cannot show
	// the work withdraws the approval; `unreadable-gates` covers that.)
	await h.db.insert(runs).values({
		id: "run-1",
		kind: "task",
		taskId: "MFW-1",
		label: "run-1",
		model: "sonnet",
		cwd: dir,
		verifiedSha: "c1",
		startedAt: new Date(1000),
	});
	await h.db.insert(mergeJobs).values({
		runId: "run-1",
		taskId: "MFW-1",
		branch: "work",
		targetBranch: "main",
		state: "queued",
		verifiedSha: "c1",
		enqueuedAt: new Date(),
		updatedAt: new Date(),
	});
	return h;
}

async function approverWith(row: {
	role?: "human" | "brain";
	action: string;
	input?: Record<string, unknown>;
	output?: Record<string, unknown>;
}) {
	const h = await db();
	await h.db.insert(decisions).values({
		ts: new Date(5000),
		role: row.role ?? "human",
		model: "owner",
		status: "ok",
		action: row.action,
		taskId: "MFW-1",
		subjectRunId: "run-1",
		input: { actor: "owner", commit: "c1", eventSeq: 0, ...row.input },
		output: row.output ?? {},
	});
	const evidence = await loadHostEvidence(h.db, ["MFW-1"]);
	return evidence.approverOf("MFW-1");
}

const CARD = {
	action: "brain.approve",
	input: { tool: "host_executed_merge" },
	output: { status: "applied" },
};

describe("which rows are an approval of work", () => {
	test("the review's button and an applied merge card are", async () => {
		expect(await approverWith({ action: "tasks.approve" })).toBe("owner");
		expect(await approverWith(CARD)).toBe("owner");
	});
	// Applied, like a real one: only the card's type can refuse it.
	for (const tool of ["spawn", "env_allow", "merge_tasks", "set_budget"])
		test(`an applied ${tool} card is not`, async () => {
			expect(await approverWith({ ...CARD, input: { tool } })).toBeNull();
		});
	test("a merge card that was not applied is not", async () => {
		expect(
			await approverWith({ ...CARD, output: { status: "failed" } }),
		).toBeNull();
	});
	test("a token's call is not", async () => {
		expect(
			await approverWith({
				action: "tasks.approve",
				input: { principal: { kind: "token" } },
			}),
		).toBeNull();
	});
	test("nor is the same row written by anyone but a person", async () => {
		expect(
			await approverWith({ action: "tasks.approve", role: "brain" }),
		).toBeNull();
	});
	test("nor another action, even one that looks like the card's answer", async () => {
		expect(await approverWith({ action: "tasks.update" })).toBeNull();
		expect(await approverWith({ ...CARD, action: "brain.spawn" })).toBeNull();
	});
});
