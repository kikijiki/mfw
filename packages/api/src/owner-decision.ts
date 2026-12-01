import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import {
	decisionStands,
	endedByOwner,
	type OwnerDecision,
	standingDecision,
} from "@mfw/daemon/owner-decision";
import type { ProjectServices } from "@mfw/daemon/services";
import { orUnreadable } from "@mfw/daemon/unreadable-card";
import { TRPCError } from "@trpc/server";

/** What the routes do about the owner's pending decisions (`owner-decision.ts`). */

const pickTask = (svc: ProjectServices, taskId: string) =>
	orUnreadable(svc.tasks.approvalTask(taskId));

/** Only the owner changes or ends what waits on their pick or approval. */
export async function refuseTokenOverOwner(
	svc: ProjectServices,
	token: unknown,
	taskId: string,
): Promise<void> {
	if (!token) return;
	const task = await pickTask(svc, taskId);
	if (await standingDecision(svc.handle.db, taskId, task))
		throw new TRPCError({
			code: "PRECONDITION_FAILED",
			message: PLAIN.ownersDecisionToken,
		});
}

/** An act of the owner's that ends their decision on each of these tasks. */
export function ownerEnds<T>(
	svc: ProjectServices,
	taskIds: readonly string[],
	act: () => Promise<T>,
	opts: Parameters<typeof endedByOwner<T>>[3] = {},
): Promise<T> {
	return endedByOwner(svc.handle, taskIds, act, opts);
}

/** The act left this one waiting, so it is still the owner's. */
export async function stillWaits(
	svc: ProjectServices,
	decision: OwnerDecision,
): Promise<boolean> {
	return decisionStands(
		svc.handle.db,
		decision,
		await pickTask(svc, decision.taskId),
	);
}
