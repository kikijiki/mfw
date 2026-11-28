import type { ProjectDbHandle } from "@mfw/db/client";
import { engineKv, mergeJobs, runs } from "@mfw/db/schema";
import { and, eq, notInArray } from "drizzle-orm";
import {
	type CheckPolicy,
	combinedWith,
	policyDigest,
} from "../../src/check-policy.ts";
import {
	acceptedProject,
	createdBaseline,
	PROJECT_BASELINE_KEY,
	taskBaselineKey,
} from "../../src/checks-baseline.ts";
import type { LandingChecks } from "../../src/landing-checks.ts";
import {
	type ApprovalTask,
	mergeApprovalKey,
	readMergeApproval,
	TERMINAL_JOB_STATES,
} from "../../src/merge-approval.ts";
import { runChecksKey, startingRunChecks } from "../../src/run-checks.ts";

/** There is no card here, so it is one that never changes. */
const CARD = { hash: "card", ino: "1", size: 1, mtimeNs: "1", ctimeNs: "1" };

/**
 * A project with one accepted check, without which nothing lands unattended.
 * These tests' own `reverify` stands in for running whatever is asked.
 */
const NO_PROJECT_CHECKS = {
	mergeChecks: {
		verifier: "deterministic" as const,
		checks: [{ diff_against_base: true }],
	},
	checkPrefix: null,
};
const NONE = policyDigest(NO_PROJECT_CHECKS);
export const noProjectChecks: Pick<
	CheckPolicy,
	"inForce" | "change" | "standing"
> = {
	inForce: async () => [],
	change: (write) => write(),
	standing: async () => ({
		file: NONE,
		fileChecks: NO_PROJECT_CHECKS,
	}),
};

/** The same, whose project can be switched to one with no checks at all, as an
 *  owner who approves by hand may have. */
export const projectChecksWhile = (
	has: () => boolean,
): typeof noProjectChecks => ({
	...noProjectChecks,
	standing: async () => {
		const real = await noProjectChecks.standing();
		return has()
			? real
			: { ...real, fileChecks: { mergeChecks: null, checkPrefix: null } };
	},
});

/** The owner accepted that project's checks, as adding it does. */
export async function acceptNoProjectChecks(
	handle: ProjectDbHandle,
): Promise<void> {
	await handle.withTx((tx) =>
		tx
			.insert(engineKv)
			.values({
				key: PROJECT_BASELINE_KEY,
				value: acceptedProject(NO_PROJECT_CHECKS),
				updatedAt: new Date(),
			})
			.onConflictDoNothing(),
	);
}

/** A task that asks for no check to be run. */
const NOTHING_TO_RUN: LandingChecks = { plan: null, prefix: null };

/** A task with a check. These tests' own `reverify` stands in for running it. */
export const ONE_CHECK: LandingChecks = {
	plan: {
		verifier: "deterministic",
		checks: [{ run: "true", expect_exit: 0 }],
	},
	prefix: null,
};

/**
 * These tests insert run rows by hand: give each the record a run started
 * through the registry has, taken the first time its task is asked about.
 */
async function recordAtStart(
	handle: ProjectDbHandle,
	checks: LandingChecks,
	taskId: string,
): Promise<void> {
	// The task is the owner's: what it asks of its own is accepted.
	await handle.withTx((tx) =>
		tx
			.insert(engineKv)
			.values({
				key: taskBaselineKey(taskId),
				value: createdBaseline("owner", null, 0),
				updatedAt: new Date(),
			})
			.onConflictDoNothing(),
	);
	await acceptNoProjectChecks(handle);
	const mine = await handle.db.select({ id: runs.id }).from(runs);
	for (const { id } of mine) {
		await handle.withTx((tx) =>
			tx
				.insert(engineKv)
				.values({
					key: runChecksKey(id),
					value: startingRunChecks(
						{
							checks: combinedWith(NO_PROJECT_CHECKS, checks.plan),
							taskPlan: checks.plan,
						},
						0,
					),
					updatedAt: new Date(),
				})
				.onConflictDoNothing(),
		);
	}
}

/**
 * For tests of the queue's own git behaviour, which have no board: the task of
 * a job is where its approval needs it to be. In review for a person's review,
 * else in progress under the claim of that job's run, as it is while an
 * automatically accepted run waits to merge. `checks` is what an approval
 * given now carries. What the queue does when any of that stops being true is
 * tested on a real board in `packages/api/test/merge-lifecycle*.test.ts`.
 */
export const claimedByTheMergingRun =
	(
		handle: ProjectDbHandle,
		checks: () => LandingChecks = () => NOTHING_TO_RUN,
	) =>
	async (taskId: string): Promise<ApprovalTask> => {
		await recordAtStart(handle, checks(), taskId);
		const [job] = await handle.db
			.select({ runId: mergeJobs.runId })
			.from(mergeJobs)
			.where(
				and(
					eq(mergeJobs.taskId, taskId),
					notInArray(mergeJobs.state, [...TERMINAL_JOB_STATES]),
				),
			);
		const [record] = job
			? await handle.db
					.select()
					.from(engineKv)
					.where(eq(engineKv.key, mergeApprovalKey(job.runId)))
			: [];
		const base = {
			card: CARD,
			substance: null,
			checks: checks(),
			taskPlan: checks().plan,
		};
		return readMergeApproval(record?.value)?.by === "owner:review"
			? { status: "review", claimedByGroupId: null, ...base }
			: {
					status: "in_progress",
					claimedByGroupId: job?.runId ?? null,
					...base,
				};
	};
