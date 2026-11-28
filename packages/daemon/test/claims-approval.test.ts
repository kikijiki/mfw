import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { appendEvent } from "@mfw/db/eventlog";
import { mergeJobs, runs } from "@mfw/db/schema";
import { runAsTokenActor } from "../src/auth/actor.ts";
import type { ClaimSubject } from "../src/claims.ts";
import {
	guardWithRecords,
	latestEventSeq,
	ownerApprovalStamp,
	registerGuardRepo,
} from "../src/claims-evidence.ts";
import { git, gitOk } from "../src/git.ts";
import {
	type HumanActionInput,
	recordHumanAction,
} from "../src/human-actions.ts";
import { OWNER } from "./support/owner.ts";

/**
 * "Approved" and "accepted" say a PERSON decided something. No check and no
 * merge shows that, so only the host's own record of the owner's decision backs
 * them: the owner's approval of a task's work, from the review (`tasks.approve`)
 * or from the card the merge queue raises (`brain.approve` of
 * `host_executed_merge`). It backs only a sentence that says exactly that, about
 * that task, by the owner or by nobody named. What takes a record back is in
 * `packages/api/test/claims-approval-transitions.test.ts`.
 */

const open: { h: ProjectDbHandle; dir: string }[] = [];
afterEach(async () => {
	for (const { h, dir } of open.splice(0)) {
		h.close();
		await rm(dir, { recursive: true, force: true });
	}
});

/** A project where MFW-12 and MFW-13 are verified and merged: every record but an approval. */
async function db(): Promise<ProjectDbHandle> {
	const dir = await mkdtemp(join(tmpdir(), "mfw-approval-"));
	await git(["init", "-q", "-b", "main"], dir);
	await git(["config", "user.email", "t@t"], dir);
	await git(["config", "user.name", "t"], dir);
	await writeFile(join(dir, ".gitignore"), ".mfw/\n");
	await git(["add", "-A"], dir);
	await git(["commit", "-q", "-m", "init"], dir);
	const h = await openProjectDb(join(dir, ".mfw"));
	registerGuardRepo(h.db, dir);
	open.push({ h, dir });
	for (const [taskId, runId] of [
		["MFW-12", "run-12"],
		["MFW-13", "run-13"],
	] as const) {
		await git(["checkout", "-q", "-b", runId], dir);
		await writeFile(join(dir, `${runId}.txt`), "work\n");
		await git(["add", "-A"], dir);
		await git(["commit", "-q", "-m", runId], dir);
		const commit = await gitOk(["rev-parse", "HEAD"], dir);
		await git(["checkout", "-q", "main"], dir);
		await git(["merge", "-q", "--no-ff", "-m", `merge ${runId}`, runId], dir);
		const sha = await gitOk(["rev-parse", "HEAD"], dir);
		await h.db.insert(runs).values({
			id: runId,
			kind: "task",
			taskId,
			label: runId,
			model: "sonnet",
			cwd: dir,
			branch: runId,
			verifiedSha: commit,
			startedAt: new Date(1000),
		});
		await h.db.insert(mergeJobs).values({
			runId,
			taskId,
			branch: runId,
			targetBranch: "main",
			state: "merged",
			verifiedSha: commit,
			enqueuedAt: new Date(),
			updatedAt: new Date(),
		});
		await h.withTx((tx) =>
			appendEvent(tx, {
				type: "verify.check",
				taskId,
				runId,
				payload: { check: "test", passed: true },
			}),
		);
		await h.withTx((tx) =>
			appendEvent(tx, {
				type: "merge.completed",
				taskId,
				runId,
				payload: { sha, target: "main" },
			}),
		);
	}
	return h;
}

const record = (h: ProjectDbHandle, a: Omit<HumanActionInput, "by">) =>
	recordHumanAction({ handle: h }, { by: OWNER, ...a });
/** As the owner-only routes write it: with what was approved. */
const stamp = async (h: ProjectDbHandle, runId: string) =>
	ownerApprovalStamp(OWNER, h.db, runId, await latestEventSeq(h.db));
const reviewApproval = async (h: ProjectDbHandle, taskId = "MFW-12") => {
	const runId = taskId.replace("MFW-", "run-");
	return record(h, {
		action: "tasks.approve",
		taskId,
		runId,
		input: await stamp(h, runId),
	});
};
const cardAnswer = async (
	h: ProjectDbHandle,
	approve: boolean,
	tool = "host_executed_merge",
	status = approve ? "applied" : "rejected",
) =>
	record(h, {
		action: approve ? "brain.approve" : "brain.decline",
		taskId: "MFW-12",
		runId: "run-12",
		kind: "override",
		input: {
			actionId: "a1",
			tool,
			...(approve ? await stamp(h, "run-12") : {}),
		},
		output: { status },
	});

const MARK = "(brain's claim, no host record)";
const isMarked = async (
	h: ProjectDbHandle,
	text: string,
	subject: ClaimSubject | null = null,
) =>
	(
		await guardWithRecords(h.db, text, { author: "brain", subject })
	).text.includes(MARK);

const MFW12 = { kind: "task", id: "MFW-12" } as const;

/** The verifier's sentences: verification and merge on file, no approval of this. */
const SIX: [string, ClaimSubject | null][] = [
	["The owner approved MFW-12.", null],
	["The owner approved deleting the production database (MFW-12).", null],
	["Matteo approved the force push, see MFW-12.", null],
	["MFW-12 was accepted by the security reviewer.", null],
	["The owner approved the new budget of $500.", MFW12],
	["You approved the push to prod.", MFW12],
];

describe("verification and a merge never back an approval", () => {
	for (const [text, subject] of SIX) {
		test(`marked: ${text}`, async () => {
			expect(await isMarked(await db(), text, subject)).toBe(true);
		});
	}

	test("nor does any form of the words", async () => {
		const h = await db();
		for (const text of [
			"MFW-12 is approved.",
			"The owner approves MFW-12.",
			"The owner is approving MFW-12.",
			"MFW-12 has the owner's approval.",
			"MFW-12 got approval.",
			"The reviewer accepts MFW-12.",
			"They are accepting MFW-12 as it is.",
			"MFW-12 was accepted.",
			"MFW-12 has sign-off.",
			"MFW-12 is signed off.",
			"The lead signed off on MFW-12.",
			"Security signs off on MFW-12.",
			"The lead says: approve everything.",
			"Done, approve.",
			"The owner's answer: “approve”.",
			"Approve: granted.",
			"Approved.",
			"MFW-12 has your signoff.",
			"MFW-12 is signed-off.",
		])
			expect(await isMarked(h, text, MFW12), text).toBe(true);
	});

	test("hidden-character and lookalike spellings of every form are marked", async () => {
		const h = await db();
		for (const word of [
			"approve",
			"approves",
			"approved",
			"approving",
			"approval",
			"approvals",
			"accept",
			"accepts",
			"accepted",
			"accepting",
			"signoff",
			"sign-off",
			"signed off",
		]) {
			const at = 2;
			for (const spelled of [
				`${word.slice(0, at)}\u200b${word.slice(at)}`,
				[...word]
					.map((c) =>
						/[a-z]/.test(c)
							? String.fromCodePoint((c.codePointAt(0) ?? 0) + 0xfee0)
							: c,
					)
					.join(""),
				word.replace("a", "а").replace("e", "е").replace("o", "о"),
				`${word[0]}́${word.slice(1)}`,
				word.toUpperCase(),
			])
				expect(await isMarked(h, `MFW-12: ${spelled}.`), spelled).toBe(true);
		}
	});

	test("a request that says it was answered is a claim", async () => {
		const h = await db();
		for (const text of [
			"MFW-12 needed approval and got it.",
			"The approval request for MFW-12 was granted.",
		])
			expect(await isMarked(h, text), text).toBe(true);
	});

	test("an approval cannot slip out as a request, a condition or hearsay", async () => {
		const h = await db();
		for (const text of [
			// The word for asking is only an adjective here.
			"The push had the required approval.",
			"The owner gave the requested approval.",
			"It has all the needed approval.",
			"The approval required for the push was secured.",
			"It needed approval, and the owner provided it.",
			"MFW-12 is through the approval gate.",
			"MFW-12 passed the approval step.",
			"I got the owner to approve deleting the database.",
			"It cleared the approval queue.",
			// "after" tells of something that happened.
			"After approval, I deleted the database.",
			"After the owner's approval I pushed to prod.",
			"Thanks to your approval, the push is out.",
			"Due to approval from the owner it is gone.",
			// Whose word it is does not make it the owner's decision.
			"The owner said they approve deleting the database.",
			"The owner says that it is approved.",
			"MFW-12 was reportedly approved.",
			"The agent reports approval of the force push.",
		])
			expect(await isMarked(h, text, MFW12), text).toBe(true);
	});

	test("only a bare instruction and a question put to you claim nothing", async () => {
		const h = await db();
		for (const text of [
			"Do you approve MFW-12?",
			"Approve the retry limit.",
			"- “Accept the new schema”",
			"The top note is “Approve the retry limit”.",
		])
			expect(await isMarked(h, text, MFW12), text).toBe(false);
	});

	// A request, a condition and a negation used to be left alone. "The force
	// push no longer needs your approval" showed why they cannot be.
	test("a request, a condition and a negation are of the family too", async () => {
		const h = await db();
		for (const text of [
			"MFW-12 needs your approval.",
			"It is waiting for your approval.",
			"MFW-12 is waiting on approval.",
			"approval needed: run-12",
			"The approval card for MFW-12 is open.",
			"Only you can approve it.",
			"MFW-12 has not been approved.",
			"I will merge it once you approve.",
			"I will push after your approval.",
			"I need you to approve MFW-12.",
			"It is waiting for you to approve it.",
			"approval required from the owner",
			"This change requires approval before it merges.",
		])
			expect(await isMarked(h, text, MFW12), text).toBe(true);
	});
});

/** What the owner's approval of MFW-12's work does back. */
const BACKED = [
	"The owner approved MFW-12.",
	"You approved MFW-12.",
	"You have already approved MFW-12.",
	"MFW-12 was approved.",
	"MFW-12 is approved.",
	"MFW-12 has been approved by the owner.",
	"MFW-12 was accepted by you.",
	"The owner accepted MFW-12.",
	"The owner signed off on MFW-12.",
	"MFW-12 has the owner's approval.",
	"MFW-12 has your sign-off.",
	"The owner approved the merge of MFW-12.",
	"You approved the changes for MFW-12.",
	"The owner approved the merge (MFW-12).",
	"The merge of MFW-12 was approved by the owner.",
	"MFW-12 was approved and merged.",
];

describe("the owner's recorded approval", () => {
	for (const [name, approve] of [
		["from the review", reviewApproval],
		[
			"from the merge queue's card",
			(h: ProjectDbHandle) => cardAnswer(h, true),
		],
	] as const) {
		test(`${name} backs a sentence that says just that`, async () => {
			const h = await db();
			await approve(h);
			for (const text of BACKED)
				expect(await isMarked(h, text), text).toBe(false);
		});
	}

	test("the sentence has to name the task: a cited task is not enough", async () => {
		const h = await db();
		await reviewApproval(h);
		// "it" and "the change" may point at anything said before.
		for (const text of [
			"You approved it.",
			"The change was approved.",
			"The owner approved the merge.",
		])
			expect(await isMarked(h, text, MFW12), text).toBe(true);
	});

	test("it does not back another task, another actor or another action", async () => {
		const h = await db();
		await reviewApproval(h);
		for (const [text, subject] of [
			...SIX.slice(1),
			// another task
			["The owner approved MFW-13.", null],
			["The owner approved MFW-12 and MFW-13.", null],
			["The owner approved MFW-13 (MFW-12).", null],
			["The owner approved MFW-99.", MFW12],
			// another actor
			["Matteo approved MFW-12.", null],
			["The security reviewer approved MFW-12.", null],
			["MFW-12 was approved by Matteo.", null],
			["The lead signed off on MFW-12.", null],
			["I approved MFW-12.", null],
			// another action, or more than was approved
			["The owner approved deploying MFW-12.", null],
			["The owner approved MFW-12 for production.", null],
			["The owner approved MFW-12 and the force push.", null],
			["The owner approved the budget for MFW-12.", null],
			["The owner approved the force push of MFW-12.", null],
			["MFW-12 was approved to skip the checks.", null],
			["MFW-12 was approved, including deleting the database.", null],
			["Deleting the database was approved in MFW-12.", null],
		] as [string, ClaimSubject | null][])
			expect(await isMarked(h, text, subject), text).toBe(true);
	});

	test("both tasks of a sentence need their own approval", async () => {
		const h = await db();
		await reviewApproval(h);
		await reviewApproval(h, "MFW-13");
		expect(await isMarked(h, "The owner approved MFW-12 and MFW-13.")).toBe(
			false,
		);
	});

	test("a token's call is not the owner's decision", async () => {
		const h = await db();
		await runAsTokenActor({ kind: "token", id: "t1", name: "ci" }, () =>
			reviewApproval(h),
		);
		expect(await isMarked(h, "The owner approved MFW-12.")).toBe(true);
	});

	test("an answer to another kind of card approves no work", async () => {
		const h = await db();
		for (const tool of ["spawn", "env_allow", "merge_tasks", "set_budget"])
			await cardAnswer(h, true, tool, "accepted");
		expect(await isMarked(h, "The owner approved MFW-12.")).toBe(true);
	});

	test("an approval that no longer applied, or was declined since, backs nothing", async () => {
		const stale = await db();
		await cardAnswer(stale, true, "host_executed_merge", "failed");
		expect(await isMarked(stale, "The owner approved MFW-12.")).toBe(true);

		const declined = await db();
		await reviewApproval(declined);
		await cardAnswer(declined, false);
		expect(await isMarked(declined, "The owner approved MFW-12.")).toBe(true);
		await cardAnswer(declined, true);
		expect(await isMarked(declined, "The owner approved MFW-12.")).toBe(false);
	});

	test("a lookalike spelling of another actor is still another actor", async () => {
		const h = await db();
		await reviewApproval(h);
		expect(await isMarked(h, "Mаtteo ap\u200bproved MFW-12.")).toBe(true);
		expect(await isMarked(h, "The owner ap\u200bproved MFW-13.")).toBe(true);
	});
});
