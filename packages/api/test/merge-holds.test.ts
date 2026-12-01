import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inboxDismissals } from "@mfw/db/schema";
import { dismissTheRed, ownerNotes, redWayOut } from "./hold-way-out.ts";
import { redHarness } from "./red-harness.ts";
import { type RepairHarness, repairHarness } from "./repair-task-harness.ts";

/**
 * Every hold on merges keeps its way out in front of the owner for as long as
 * it holds: no dismissal, old or new, takes it away. Real services and bwrap.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

const redNote = async () =>
	(await ownerNotes(h)).find((i) => i.kind === "main_red");

describe("the red branch's note", () => {
	test("stays through both dismissals, a sweep, held work and a restart, and its Stop still works", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		for (let i = 0; i < 3; i++) await red.sweep();
		const before = await redNote();
		expect(before?.redFor).toHaveLength(1);
		// Both buttons: the note's and the escalation card's on Home.
		expect(await dismissTheRed(h)).toBe(2);
		await redWayOut(h);
		await red.sweep();
		await redWayOut(h);
		expect(await red.offers("ordinary", "after.txt")).toBe(false);
		await redWayOut(h);
		await h.f.svc.inbox.prune();
		await h.f.restart();
		red.quiet();
		await redWayOut(h);
		await dismissTheRed(h);
		await redWayOut(h);
		// The way out is a real one.
		const key = (await redNote())?.redFor?.[0]?.key;
		await h.f.ok("tasks.stopRequiring", { key });
		expect(await red.isRed()).toBe(false);
		expect(await redNote()).toBeUndefined();
	}, 400_000);

	test("is listed for a later incident, whatever was dismissed in an earlier one", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		for (let i = 0; i < 3; i++) await red.sweep();
		await dismissTheRed(h);
		await h.f.commitOnMain("flag.txt", "");
		expect((await red.sweep()).mainRed).toBe(false);
		expect(await redNote()).toBeUndefined();
		await h.f.commitOnMain("flag.txt", "broken again\n");
		expect((await red.sweep()).mainRed).toBe(true);
		await redWayOut(h);
		expect((await redNote())?.redFor).toHaveLength(1);
	}, 400_000);

	test("is listed over a dismissal an earlier version stored under its id, and offers none of its own", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		const id = (await redNote())?.id as string;
		// The ids integ/desk wrote: scoped to the traced task, or not traced.
		const earlier = [
			id,
			`${id}:unattributed`,
			`${id}:${red.holders[0]}`,
			...["unattributed", red.holders[0]].map(
				(cause) => `${id.split(":").slice(0, 2).join(":")}:${cause}`,
			),
		];
		await h.f.svc.handle.db
			.insert(inboxDismissals)
			.values(
				[...new Set(earlier)].map((itemId) => ({
					itemId,
					dismissedAt: new Date(0),
				})),
			)
			.onConflictDoNothing();
		await h.f.restart();
		red.quiet();
		await redWayOut(h);
		expect((await redNote())?.card?.options.map((o) => o.id)).not.toContain(
			"dismiss",
		);
	}, 400_000);
});

describe("every other hold's note", () => {
	test("a merge held because the run is another repository's: dismissing it changes nothing", async () => {
		h = await repairHarness(["test -f README.md"]);
		const id = await h.ownerTask("copied in");
		const run = await h.f.seedRun(id, { file: "w.txt" });
		await h.enqueue(run);
		const claim = () => {
			(
				h.f.svc.mergeQueue as unknown as {
					deps: Record<string, unknown>;
				}
			).deps.heldElsewhere = async (runId: string) =>
				runId === run.runId ? { root: "/somewhere/else" } : null;
		};
		claim();
		await h.drainAll();
		expect(await h.f.onMain(run.tip)).toBe(false);
		const held = (await ownerNotes(h)).find((i) => i.kind === "host_grant");
		expect(held?.card?.options.map((o) => o.id)).toContain("abandon_merge");
		await h.f.ok("inbox.dismiss", { itemId: held?.id });
		expect((await ownerNotes(h)).map((i) => i.id)).toContain(
			held?.id as string,
		);
	}, 400_000);

	test("saved checks that cannot be read: dismissing it changes nothing", async () => {
		h = await repairHarness(["test -f README.md"]);
		await writeFile(join(h.f.home, "config.json"), "{ nope");
		const unread = async () =>
			(await ownerNotes(h)).find(
				(i) => i.kind === "project_checks" && /cannot be read/.test(i.title),
			);
		const note = await unread();
		expect(note?.severity).toBe("critical");
		await h.f.ok("inbox.dismiss", { itemId: note?.id });
		expect((await unread())?.id).toBe(note?.id as string);
	}, 400_000);

	test("merges waiting for the owner's answer on the project checks: dismissing it changes nothing", async () => {
		h = await repairHarness(["test -f README.md"], {}, { neverAccepted: true });
		const id = await h.ownerTask("waits");
		const run = await h.f.seedRun(id, { file: "w.txt" });
		await h.enqueue(run);
		await h.drainAll();
		expect(await h.f.onMain(run.tip)).toBe(false);
		const ask = (await ownerNotes(h)).find((i) => i.kind === "project_checks");
		expect(ask).toBeDefined();
		await h.f.ok("inbox.dismiss", { itemId: ask?.id });
		expect((await ownerNotes(h)).map((i) => i.id)).toContain(ask?.id as string);
	}, 400_000);
});
