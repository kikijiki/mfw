import { afterEach, describe, expect, test } from "bun:test";
import { engineKv } from "@mfw/db/schema";
import { like, or } from "drizzle-orm";
import type { Maintenance } from "../../daemon/src/maintenance.ts";
import { cancelSentence } from "../../daemon/src/merge-approval.ts";
import { ownerNotes } from "./hold-way-out.ts";
import { type RepairHarness, repairHarness } from "./repair-task-harness.ts";

/**
 * A merge that waited when mfw was upgraded was queued before mfw kept the
 * checks an approval covers. It is not landed unasked, and its finished work
 * is not run again: the task goes to review, and the card says why. Real
 * services and bwrap.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

/** What the earlier version did not keep. */
const NEW_RECORDS = [
	"checks_%",
	"run_checks:%",
	"landing_passed:%",
	"landing_branch",
	"sweep_%",
	"merge_approval:%",
	"main_red",
];

async function upgradeWithWaiting(who: "automatic" | "owner-approved") {
	h = await repairHarness(["test -f README.md"], {}, { neverAccepted: true });
	(
		(h.f.svc as unknown as { maintenance: Maintenance })
			.maintenance as unknown as { deps: Record<string, unknown> }
	).deps.startRepair = async () => null;
	let taskId: string;
	let runId: string;
	let tip: string;
	if (who === "automatic") {
		taskId = await h.ownerTask("was waiting to land");
		const run = await h.f.seedRun(taskId, { file: "w.txt" });
		await h.enqueue(run);
		({ runId, tip } = run);
	} else {
		const run = await h.f.seedReview("was approved", { file: "w.txt" });
		await h.f.approve(run.taskId);
		({ taskId, runId, tip } = run);
	}
	await h.f.svc.handle.withTx((tx) =>
		tx
			.delete(engineKv)
			.where(or(...NEW_RECORDS.map((k) => like(engineKv.key, k)))),
	);
	const runsBefore = (await h.f.svc.registry.list({})).length;
	await h.f.restart();
	await h.drainAll();
	return { taskId, runId, tip, runsBefore };
}

describe("a merge that waited across the upgrade", () => {
	for (const who of ["automatic", "owner-approved"] as const)
		test(`${who}: back to review, saying why, and approving lands the same work with no new run`, async () => {
			const { taskId, runId, tip, runsBefore } = await upgradeWithWaiting(who);
			expect(await h.f.onMain(tip)).toBe(false);
			expect(await h.f.status(taskId)).toBe("review");
			// Nothing was approved by anyone, so nothing is to be approved again.
			const job = await h.f.job(runId);
			expect(job?.state).toBe("cancelled");
			expect(job?.error).toBe(cancelSentence("checks_unrecorded"));
			expect(job?.error).not.toContain("Approve again");

			const note = (await ownerNotes(h)).find(
				(i) => i.id === `review:${taskId}`,
			);
			expect(note?.card?.why).toContain(
				"lined up to land before mfw kept the checks a landing covers",
			);
			expect(note?.card?.why).toContain("The agent does not run again");

			await h.f.approve(taskId);
			await h.drainAll();
			expect(await h.f.onMain(tip)).toBe(true);
			expect(await h.f.status(taskId)).toBe("done");
			expect((await h.f.svc.registry.list({})).length).toBe(runsBefore);
		}, 400_000);

	test("a review nothing was withdrawn from says what it always said", async () => {
		h = await repairHarness(["test -f README.md"]);
		const run = await h.f.seedReview("plain", { file: "p.txt" });
		const note = (await ownerNotes(h)).find(
			(i) => i.id === `review:${run.taskId}`,
		);
		expect(note?.card?.why).toBe(
			"It is finished and waits for you to look before it lands.",
		);
	}, 400_000);
});
