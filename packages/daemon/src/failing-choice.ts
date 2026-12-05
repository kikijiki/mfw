import type { ProjectDb } from "@mfw/db/client";
import { mergeJobs } from "@mfw/db/schema";
import { notInArray } from "drizzle-orm";
import { type LandingBlock, landingFailures } from "./landing-block.ts";
import { ESCALATE_AFTER_SWEEPS } from "./maintenance.ts";
import { TERMINAL_JOB_STATES } from "./merge-approval.ts";
import { type OwnerDecision, ownerDecisions } from "./owner-decision.ts";

export interface FailingChoice {
	decision: OwnerDecision;
	job: typeof mergeJobs.$inferSelect;
	/** The record of its last failure; null when the job's own row alone says. */
	failure: LandingBlock | null;
}

/**
 * The owner's picks and approvals that have failed to land and have neither
 * landed nor ended, whatever their jobs do now: parked with tries left, or back
 * at it after a failure. Each has one note of its own on the desk, and the
 * older note of a landing that keeps failing is not said of the same run: both
 * go by this one list, so neither is missing while the other stays away. A park
 * with no tries left is not here: it is on its way to ending the choice, and
 * the ordinary parked note speaks for it.
 */
export async function failingChoices(
	db: Pick<ProjectDb, "select">,
): Promise<FailingChoice[]> {
	const standing = (await ownerDecisions(db)).filter((d) => !d.ended);
	if (standing.length === 0) return [];
	const jobs = await db
		.select()
		.from(mergeJobs)
		.where(notInArray(mergeJobs.state, [...TERMINAL_JOB_STATES]));
	const failures = new Map(
		(await landingFailures(db)).map((b) => [b.jobId, b]),
	);
	return jobs.flatMap((job) => {
		const decision = standing.find((d) => d.runId === job.runId);
		const failure = failures.get(job.id) ?? null;
		const failed =
			job.state === "parked"
				? job.parkRetries < ESCALATE_AFTER_SWEEPS
				: failure !== null;
		return decision && failed ? [{ decision, job, failure }] : [];
	});
}
