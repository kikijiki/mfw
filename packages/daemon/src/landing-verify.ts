import type { LandingChecks } from "./landing-checks.ts";
import type { MergeJobView } from "./merge-queue.ts";
import { createCheckClones } from "./run-workspace/factory.ts";
import type { VerificationCoordinator } from "./verification-coordinator.ts";
import {
	type VerificationResult,
	type VerifyOptions,
	verifyInClone,
} from "./verifier.ts";

/**
 * How the merge queue runs checks. This module is handed neither the tasks nor
 * the project's configuration: what runs is the snapshot the queue passes in,
 * which is the one the approval carries. A test holds its imports to this list.
 */

type MergeVerdict = { passed: boolean; detail?: string; crashed?: boolean };

export interface LandingVerifyDeps {
	projectRoot: string;
	/** The run's own record: the commit it started from. */
	runOf: (runId: string) => Promise<{ baseSha: string | null } | null>;
	verification: VerificationCoordinator;
}

const verdictOf = (result: VerificationResult): MergeVerdict => ({
	passed: result.passed,
	// Lets MergeQueue tell a crashed check from a real verification failure.
	crashed: result.crashed,
	detail: result.checks
		.filter((c) => !c.ok)
		.map((c) => c.check)
		.join(", "),
});

export function landingVerification(deps: LandingVerifyDeps) {
	const inClone = async (
		rev: string,
		label: string,
		checks: LandingChecks & { plan: NonNullable<LandingChecks["plan"]> },
		baseSha: string,
		gate: NonNullable<VerifyOptions["gate"]>,
		noSandbox: string,
	): Promise<MergeVerdict> => {
		// The merge queue never executes a check on the host.
		const clones = createCheckClones(deps.projectRoot);
		if (!clones) return { passed: false, detail: noSandbox };
		return verdictOf(
			await deps.verification.foreground(() =>
				verifyInClone(clones, rev, label, checks.plan, baseSha, {
					...(checks.prefix ? { checkPrefix: checks.prefix } : {}),
					gate,
					role: "merge-verify",
				}),
			),
		);
	};

	return {
		/** The exact rebased commit, by id, in a disposable clone: a ref could move. */
		reverify: async (
			job: MergeJobView,
			baseSha: string,
			tipSha: string,
			checks: LandingChecks,
		): Promise<MergeVerdict> => {
			const { plan } = checks;
			if (!plan) return { passed: true }; // nothing was approved to be run
			const run = await deps.runOf(job.runId);
			// The checks run in a clone of the commit, so the run's own folder is
			// not needed: finished work never waits for it.
			if (!run?.baseSha)
				return {
					passed: false,
					detail: "the run has no recorded base commit to verify against",
				};
			// After a rebase the candidate sits on the current target, so that is
			// the baseline its check entry points must match.
			return inClone(
				tipSha,
				job.runId,
				{ ...checks, plan },
				run.baseSha,
				{ primaryRoot: deps.projectRoot, baseRev: baseSha },
				"no verifier sandbox to re-check this run in",
			);
		},
		/** The merge commit itself, before the ref moves. */
		verifyMerge: async (
			job: MergeJobView,
			mergeSha: string,
			checks: LandingChecks,
		): Promise<MergeVerdict> => {
			const { plan } = checks;
			if (!plan) return { passed: true };
			const run = await deps.runOf(job.runId);
			// As re-verify: no base commit means the checks cannot be run.
			if (!run?.baseSha) {
				return {
					passed: false,
					detail: "the run has no recorded base commit to verify against",
				};
			}
			return inClone(
				mergeSha,
				`merge-${job.runId}`,
				{ ...checks, plan },
				run.baseSha,
				// The target as it was before this merge commit.
				{ primaryRoot: deps.projectRoot, baseRev: `${mergeSha}^1` },
				"no verifier sandbox to check this merge in",
			);
		},
	};
}
