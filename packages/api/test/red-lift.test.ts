import { afterEach, describe, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { redHarness } from "./red-harness.ts";
import type { RepairHarness } from "./repair-task-harness.ts";

/**
 * A red branch is lifted only by the sweep SEEING the failing check pass on it,
 * or by the owner's "Stop requiring this check". Who holds the check decides
 * what is shown and never whether the branch is red. Real services and bwrap.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

describe("who holds the check never lifts a red branch", () => {
	test("the lead archives every finished task that holds it: still red, and ordinary work still waits", async () => {
		const red = await redHarness({ holders: 2 });
		h = red.h;
		for (const id of red.holders) {
			const out = await h.lead("set_status", {
				id,
				to: "archived",
				reason: "tidy up finished work",
			});
			expect(out.status).toBe("applied");
			await red.stillRed();
		}
		expect(await red.offers("ordinary work", "after.txt")).toBe(false);
		await red.stillRed();
	}, 240_000);

	test("the owner's other actions on the holders lift nothing either", async () => {
		const red = await redHarness({ holders: 3 });
		h = red.h;
		const [retired, emptied, removed] = red.holders as [string, string, string];
		await red.retireOn(retired);
		await red.stillRed();
		await h.ownerSets(emptied, null);
		await red.stillRed();
		await h.f.svc.tasks.move(emptied, "archived", "human");
		await red.stillRed();
		await h.f.svc.tasks.remove(removed);
		await red.stillRed();
	}, 240_000);

	test("the project's check taken out in the settings stays what the branch is red for", async () => {
		const red = await redHarness({ project: true });
		h = red.h;
		await h.ownerSaves("test -f README.md");
		await red.stillRed();
		// And once the sweep has forgotten that it ever passed.
		await red.stillRed();
	}, 240_000);

	test("a card that cannot be read, or is gone from the files, lifts nothing", async () => {
		const red = await redHarness({ holders: 2 });
		h = red.h;
		const [broken, gone] = red.holders as [string, string];
		const path = (id: string) => h.f.svc.tasks.store.get(id)?.path as string;
		const whole = await readFile(path(broken), "utf8");
		const other = path(gone);
		await writeFile(
			path(broken),
			`<<<<<<< ours\n${whole}\n=======\n${whole}\n>>>>>>> theirs\n`,
		);
		await rm(other);
		await h.f.svc.tasks.refresh();
		await red.stillRed();
		for (const id of red.holders)
			await h.f.svc.handle.withTx((tx) =>
				tx
					.delete(engineKv)
					.where(eq(engineKv.key, `checks_baseline:task:${id}`)),
			);
		await red.stillRed();
	}, 240_000);

	test("a restart keeps it red", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		await h.lead("set_status", {
			id: red.holders[0],
			to: "archived",
			reason: "tidy",
		});
		await h.f.restart();
		red.quiet();
		await red.stillRed();
	}, 240_000);
});

describe("a verdict that is not a pass never lifts a red branch", () => {
	/** The check is a script of the repository's, so a commit decides how a run
	 *  of it ends. */
	const PROBE = "sh probe.sh";

	test("flaky, killed by a signal, or failing where it last passed: red until seen passing", async () => {
		const red = await redHarness({
			check: PROBE,
			files: { "probe.sh": "exit 0\n" },
			breakWith: ["probe.sh", "exit 1\n"],
		});
		h = red.h;
		red.diagnose("flaky");
		await red.stillRed();
		red.diagnose("environment");
		await red.stillRed();
		red.diagnose("regression");
		await h.f.commitOnMain("probe.sh", "kill -11 $$\n");
		await red.stillRed();
		await h.f.commitOnMain("probe.sh", "exit 0\n");
		const swept = await red.sweep();
		expect(swept.mainRed).toBe(false);
		expect(await red.isRed()).toBe(false);
	}, 240_000);

	test("a check prefix saved by anyone but the owner cannot make it pass", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		await red.hostSetsPrefix("true ||");
		await red.stillRed();
	}, 240_000);

	test("nor where the owner never accepted any: it runs as it went red", async () => {
		const red = await redHarness({ project: true, neverAccepted: true });
		h = red.h;
		await red.hostSetsPrefix("true ||");
		await red.stillRed();
	}, 240_000);
});
