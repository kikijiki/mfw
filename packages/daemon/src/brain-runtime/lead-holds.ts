import type { ProjectDbHandle } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { eq, inArray } from "drizzle-orm";

/**
 * Why the lead is on hold. Each reason is a record of its own: whoever releases
 * one deletes that record and cannot touch another, and the lead starts turns
 * only when no record is left. Nothing here is read-modify-written, so two
 * releasers cannot undo each other.
 *
 * What else keeps the lead from a turn is stored apart as well and is not a
 * reason here: the failure circuit (the session's `failed` status, closed by
 * "try again"), the act breaker (`act-breaker.ts`), backoff, turn caps and
 * held routes.
 */
const LEAD_HOLD_REASONS = [
	/** The owner paused the lead. Only the owner lifts it. */
	"owner",
	/** A spending pause of the lead's budget is open. Only the budget lifts it. */
	"budget",
] as const;
export type LeadHoldReason = (typeof LEAD_HOLD_REASONS)[number];

const keyOf = (reason: LeadHoldReason) => `lead_hold:${reason}`;

export async function readLeadHolds(
	handle: ProjectDbHandle,
): Promise<LeadHoldReason[]> {
	const rows = await handle.db
		.select({ key: engineKv.key })
		.from(engineKv)
		.where(inArray(engineKv.key, LEAD_HOLD_REASONS.map(keyOf)));
	const held = new Set(rows.map((r) => r.key));
	return LEAD_HOLD_REASONS.filter((r) => held.has(keyOf(r)));
}

export async function setLeadHold(
	handle: ProjectDbHandle,
	reason: LeadHoldReason,
	on: boolean,
	now: number,
): Promise<void> {
	if (!on) {
		await handle.db.delete(engineKv).where(eq(engineKv.key, keyOf(reason)));
		return;
	}
	await handle.db
		.insert(engineKv)
		.values({
			key: keyOf(reason),
			value: { at: now },
			updatedAt: new Date(now),
		})
		.onConflictDoNothing();
}
