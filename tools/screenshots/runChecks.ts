import { projectChecksOf } from "../../packages/daemon/src/check-policy.ts";
import { combinedPlan } from "../../packages/daemon/src/landing-checks.ts";
import {
	runChecksKey,
	startingRunChecks,
} from "../../packages/daemon/src/run-checks.ts";
import type { VerificationPlan } from "../../packages/daemon/src/tasks/types.ts";
import type { ProjectDbTx } from "../../packages/db/src/client.ts";
import { engineKv } from "../../packages/db/src/schema.ts";
import { trpc } from "./server.ts";

/**
 * For the tools that seed a finished run by hand: the record of its checks a
 * run started by the daemon has, for a project added with the default checks.
 */
export async function recordRunChecks(
	tx: ProjectDbTx,
	runId: string,
	taskPlan: VerificationPlan | null = null,
): Promise<void> {
	const project = projectChecksOf({});
	const record = startingRunChecks(
		{
			checks: {
				plan: combinedPlan(project.mergeChecks, taskPlan),
				prefix: project.checkPrefix,
			},
			taskPlan,
		},
		Date.now(),
	);
	// The seeded run carries a verified commit, so its verification passed.
	const value = { ...record, verified: record.started };
	await tx
		.insert(engineKv)
		.values({ key: runChecksKey(runId), value, updatedAt: new Date() })
		.onConflictDoNothing();
}

/**
 * Approve as the review screen does: naming the commit it shows, the files it
 * cannot show and the checks. False when the screen would offer no approval.
 */
export async function approveAsShown(
	base: string,
	project: string,
	id: string,
): Promise<boolean> {
	const res = await trpc<{
		change: { commit?: string };
		files: { key: string; unshown: unknown }[];
		checkPlan: { hash: string } | null;
	}>(base, "review.bundle", { project, taskId: id }, "query");
	if (!res.change.commit || !res.checkPlan) return false;
	await trpc(base, "tasks.approve", {
		project,
		id,
		commit: res.change.commit,
		unshown: res.files.filter((f) => f.unshown).map((f) => f.key),
		checksHash: res.checkPlan.hash,
	});
	return true;
}
