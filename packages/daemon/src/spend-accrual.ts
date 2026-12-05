import type { ProjectDbHandle } from "@mfw/db/client";
import { runs } from "@mfw/db/schema";
import { isTerminalRunState } from "@mfw/db/spans";
import { bookRentalSpend, recordSpend, spendAmount } from "@mfw/db/spend";
import { and, gte, inArray, isNull, or } from "drizzle-orm";
import { RUNPOD_ACCOUNT_KEY } from "./resources/budget-windows.ts";
import { noteEstimate } from "./spend-rentals.ts";

/**
 * The host's own spend rows: what the daemon already knows a run costs, with no
 * call to any provider.
 *
 *  - `host_slot_time`: how long a run held a remote machine (`ssh` target), on
 *    the host's clock. `tokens_in` carries slot-seconds; no dollar figure,
 *    because the host knows no price for a machine.
 *  - `runpod_billing`: a RunPod lease's hourly price, as the account store
 *    recorded it from the provider, times how long the lease has existed. An
 *    estimate (`estimated`), not an invoice.
 *  - `runpod_estimate`: what the lease was charged while no price was listed,
 *    at the account store's estimate of one. A row of its own, so that it is
 *    never read as measured (`spend-estimate.ts`).
 *
 * All accrue: one row per run and source, only ever raised, and moved to the
 * instant it has accrued to, so a lease that crosses into a new window counts
 * there (all of it: over-counting is the safe direction for a cap).
 */

export interface LeaseCost {
	hourlyUsd: number;
	startMs: number;
	/** When the lease was seen gone; null while it may still be billing. */
	endMs: number | null;
	/** No price is listed: `hourlyUsd` is an estimate of one. */
	estimate?: boolean;
}

/** A pass looks this far behind the last one, so a finish between passes is not missed. */
const OVERLAP_MS = 60 * 60_000;

export async function accrueHostSpend(
	handle: ProjectDbHandle,
	opts: {
		now: number;
		/** The last pass: runs that ended well before it are already final. */
		since: number;
		leaseCost?: (leaseRef: string) => Promise<LeaseCost | null>;
	},
): Promise<void> {
	const from = new Date(Math.max(0, opts.since - OVERLAP_MS));
	const rows = await handle.db
		.select({
			id: runs.id,
			taskId: runs.taskId,
			state: runs.state,
			target: runs.executionTarget,
			hostId: runs.hostId,
			leaseRef: runs.targetLeaseRef,
			absentAt: runs.targetAbsenceConfirmedAt,
			startedAt: runs.startedAt,
			finishedAt: runs.finishedAt,
		})
		.from(runs)
		.where(
			and(
				inArray(runs.executionTarget, ["ssh", "runpod"]),
				or(
					isNull(runs.finishedAt),
					gte(runs.finishedAt, from),
					// A pod can outlive its run until its teardown is confirmed.
					and(
						inArray(runs.executionTarget, ["runpod"]),
						or(
							isNull(runs.targetAbsenceConfirmedAt),
							gte(runs.targetAbsenceConfirmedAt, from),
						),
					),
				),
			),
		);
	for (const run of rows) {
		const started = run.startedAt.getTime();
		if (run.target === "ssh") {
			if (!run.hostId) continue;
			const end =
				run.finishedAt?.getTime() ??
				(isTerminalRunState(run.state) ? started : opts.now);
			const seconds = Math.ceil(Math.max(0, end - started) / 1000);
			if (seconds === 0) continue;
			await recordSpend(
				handle.db,
				{
					kind: "resource",
					accountKey: `host:${run.hostId}`,
					source: "host_slot_time",
					runId: run.id,
					taskId: run.taskId,
					tokensIn: seconds,
					ts: new Date(end),
				},
				"raise",
				{ moveTs: true },
			);
			continue;
		}
		if (!run.leaseRef || !opts.leaseCost) continue;
		const lease = await opts.leaseCost(run.leaseRef);
		const price = spendAmount(lease?.hourlyUsd);
		if (!lease || !price) continue;
		const end = lease.endMs ?? run.absentAt?.getTime() ?? opts.now;
		const usd = (price * Math.max(0, end - lease.startMs)) / 3_600_000;
		if (usd <= 0) continue;
		await handle.withTx(async (tx) => {
			const { booked, added, lastBookedAt } = await bookRentalSpend(tx, {
				runId: run.id,
				taskId: run.taskId,
				accountKey: RUNPOD_ACCOUNT_KEY,
				totalUsd: Math.ceil(usd * 1e6) / 1e6,
				estimate: lease.estimate === true,
				ts: new Date(end),
			});
			if (lease.estimate && added > 0)
				await noteEstimate(tx, {
					runId: run.id,
					since: lease.startMs,
					until: end,
					hourlyUsd: price,
					booked,
					lastBookedAt,
					added,
					now: opts.now,
				});
		});
	}
}
