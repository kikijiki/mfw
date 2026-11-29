import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOk } from "@mfw/daemon/git";
import type { Maintenance } from "../../daemon/src/maintenance.ts";
import { type RepairHarness, repairHarness } from "./repair-task-harness.ts";

/**
 * The task mfw files when the integration branch has never passed a check is an
 * ordinary task. Real daemon, the real router over HTTP, checks run under
 * bwrap and real merges; only the agent that would write the commits is absent.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

/** A landed task's own check that main does not pass. */
const B = "test -f LICENSE";
const C = "test -f NOTICE";
const maintenance = () =>
	(h.f.svc as unknown as { maintenance: Maintenance }).maintenance;

describe("it is held to nothing but what any task is held to", () => {
	test("its card names no check, and work that does not pass the older check lands on it", async () => {
		h = await repairHarness();
		const { fix } = await h.filedFor(B);
		const card = await h.f.svc.tasks.get(fix);
		expect(card?.verification).toBeNull();
		expect(await h.judgedBy(fix)).toEqual(["test -f README.md"]);
		// The text says what it was filed for, and what a merge of it requires.
		expect(card?.body).toContain(B);
		expect(card?.body).toContain("Merging this task does not require");
		// Its check is awaited: nothing says it has nothing to do.
		expect(await h.notes("repair_task_idle")).toEqual([]);
		const { run, landed } = await h.land(fix, "junk.txt");
		expect([landed, await h.f.status(fix), run.file]).toEqual([
			true,
			"done",
			"junk.txt",
		]);
	}, 240_000);

	test("a split of it and a follow-up of it carry nothing of the older check", async () => {
		h = await repairHarness();
		const { fix } = await h.filedFor(B);
		const follow = await h.f.svc.tasks.create(
			{ title: "follow-up", status: "ready", discoveredFrom: fix },
			{ by: "lead" },
		);
		const split = await h.lead("split_task", {
			id: fix,
			into: [h.spec("part one"), h.spec("part two")],
			keep_original: "archive",
		});
		expect(split.status).toBe("applied");
		const part = (await h.f.svc.tasks.list()).find(
			(t) => t.title === "part one",
		);
		for (const id of [follow.id, part?.id as string])
			expect(await h.judgedBy(id)).toEqual(["test -f README.md"]);
	}, 240_000);

	test("a check the owner puts on it binds it, and its follow-ups, like any task's", async () => {
		h = await repairHarness();
		const { fix } = await h.filedFor(B);
		await h.ownerSets(fix, h.plan(C));
		expect(await h.judgedBy(fix)).toEqual(["test -f README.md", C]);
		const follow = await h.f.svc.tasks.create(
			{ title: "follow-up", status: "ready", discoveredFrom: fix },
			{ by: "lead" },
		);
		expect(await h.judgedBy(follow.id)).toEqual(["test -f README.md", C]);
		expect((await h.land(follow.id, "junk.txt")).landed).toBe(false);
		expect((await h.land(fix, "junk2.txt")).landed).toBe(false);
		expect((await h.land(fix, "NOTICE")).landed).toBe(true);
	}, 240_000);

	test("what must not change: work made from the landed task still has to pass its check", async () => {
		h = await repairHarness();
		const { holder } = await h.filedFor(B);
		const follow = await h.f.svc.tasks.create(
			{ title: "follow-up", status: "ready", discoveredFrom: holder },
			{ by: "lead" },
		);
		expect(await h.judgedBy(follow.id)).toEqual(["test -f README.md", B]);
		expect((await h.land(follow.id, "junk.txt")).landed).toBe(false);
	}, 240_000);
});

describe("detection replaces the gate", () => {
	test("after it merges the check is run again, reported until mfw sees it pass, and never claimed fixed", async () => {
		h = await repairHarness();
		const { fix } = await h.filedFor(B);
		expect((await h.land(fix, "junk.txt")).landed).toBe(true);
		await maintenance().regressionSweep();
		expect((await h.notes("new_check_failing")).length).toBe(1);
		const why = await h.why();
		expect(why).toContain(
			"Merging the task I filed does not require it, unless it is put on that task too.",
		);
		expect(why).toContain("I will not file another");
		expect(why).not.toContain("fixed");
		// The sweep samples the newest done tasks. The one holding a check it
		// still waits for is looked at however old it is, or "I check it again"
		// would be false, and so would the note after it starts passing.
		expect(
			(await h.land(await h.ownerTask("later work"), "x.txt")).landed,
		).toBe(true);
		await h.f.commitOnMain("LICENSE", "x\n");
		await maintenance().regressionSweep(1);
		expect(await h.notes("new_check_failing")).toEqual([]);
	}, 300_000);
});

describe("one open task, and a bound", () => {
	test("a second failing check files nothing while it is open; later it gets one task of its own, once", async () => {
		h = await repairHarness();
		const { fix, holder } = await h.filedFor(B);
		await h.ownerSets(holder, h.plan(B, C));
		await maintenance().regressionSweep();
		expect((await h.filed()).map((t) => t.id)).toEqual([fix]);
		expect(await h.why()).toContain("I file no second one while it is open");
		expect((await h.land(fix, "junk.txt")).landed).toBe(true);
		for (let i = 0; i < 3; i++) await maintenance().regressionSweep();
		const second = (await h.filed()).filter((t) => t.id !== fix);
		expect(second.length).toBe(1);
		const next = second[0]?.id as string;
		const body = (await h.f.svc.tasks.get(next))?.body as string;
		expect([body.includes(C), body.includes(B)]).toEqual([true, false]);
		expect((await h.land(next, "junk2.txt")).landed).toBe(true);
		for (let i = 0; i < 3; i++) await maintenance().regressionSweep();
		expect((await h.filed()).length).toBe(2);
		expect(await h.why()).toContain("I will not file another");
	}, 360_000);

	test("the note that says the bound is a new one: dismissing the earlier note does not hide it", async () => {
		h = await repairHarness();
		const { fix } = await h.filedFor(B);
		const [first] = await h.notes("new_check_failing");
		await h.f.ok("inbox.dismiss", { itemId: first?.id });
		expect(await h.notes("new_check_failing")).toEqual([]);
		expect((await h.land(fix, "junk.txt")).landed).toBe(true);
		await maintenance().regressionSweep();
		const [second] = await h.notes("new_check_failing");
		expect(second?.id).not.toBe(first?.id);
		await h.f.ok("inbox.dismiss", { itemId: second?.id });
		await maintenance().regressionSweep();
		expect(await h.notes("new_check_failing")).toEqual([]);
	}, 240_000);

	test("one the owner parked is left exactly as it is, whatever fails next", async () => {
		h = await repairHarness();
		const { fix } = await h.filedFor(B);
		await h.f.ok("tasks.move", { id: fix, to: "backlog" });
		const before = await h.f.svc.tasks.get(fix);
		await h.ownerSaves("test -f README.md", "test -f CHANGELOG.md");
		await maintenance().regressionSweep();
		expect((await h.filed()).map((t) => t.id)).toEqual([fix]);
		expect(await h.f.svc.tasks.get(fix)).toMatchObject({
			status: "backlog",
			body: before?.body,
			readyMode: before?.readyMode,
			contentRev: before?.contentRev,
		});
		expect(await h.why()).toContain("Nobody is working on it");
	}, 240_000);

	test("when its check is retired it is not touched: the owner's words and feedback stay, and one note says so", async () => {
		h = await repairHarness();
		const { fix, holder } = await h.filedFor(B);
		await h.f.svc.tasks.setPendingFeedback(fix, "Also rename the helper.");
		const before = await h.f.svc.tasks.get(fix);
		const [held] = (await h.f.svc.tasks.heldChecks(holder)) ?? [];
		await h.f.ok("tasks.retireCheck", { id: holder, key: held?.key });
		await maintenance().regressionSweep();
		expect(await h.f.svc.tasks.get(fix)).toMatchObject({
			status: before?.status,
			body: before?.body,
			readyMode: before?.readyMode,
			contentRev: before?.contentRev,
		});
		expect(h.f.svc.tasks.pendingFeedback(fix)).toBe("Also rename the helper.");
		expect(await h.notes("new_check_failing")).toEqual([]);
		const [idle] = await h.notes("repair_task_idle");
		expect(idle?.taskId).toBe(fix);
		expect(idle?.card?.why).toContain("I have not changed the task");
		expect((await h.filed()).length).toBe(1);
		// Still an ordinary task: it runs and lands like any.
		expect((await h.land(fix, "junk.txt")).landed).toBe(true);
		expect(await h.notes("repair_task_idle")).toEqual([]);
	}, 300_000);
});

describe("no deadlock under the red-main rule", () => {
	test("a check never seen passing never marks main broken", async () => {
		h = await repairHarness();
		await h.filedFor(B);
		await h.ownerSaves("test -f README.md", "test -f CHANGELOG.md");
		for (let i = 0; i < 4; i++)
			expect(await maintenance().regressionSweep()).toMatchObject({
				mainRed: false,
				escalated: false,
			});
		expect(await maintenance().isMainRed()).toBe(false);
	}, 240_000);

	test("while another regression holds main, it waits like all work; one action lifts the hold and it merges", async () => {
		h = await repairHarness(["test -f README.md", "test -f keep.txt"], {
			"keep.txt": "k\n",
		});
		const { fix } = await h.filedFor(B);
		await gitOk(["rm", "-q", "keep.txt"], h.f.root);
		await gitOk(["commit", "-q", "-m", "owner: drop it"], h.f.root);
		expect((await maintenance().regressionSweep()).mainRed).toBe(true);
		const run = await h.f.seedRun(fix, { file: "junk.txt" });
		await h.enqueue(run);
		await h.drainAll();
		expect([
			await h.f.onMain(run.tip),
			(await h.f.job(run.runId))?.state,
		]).toEqual([false, "queued"]);
		const [red] = await h.notes("main_red");
		// The way out stands in its own row, under the reason.
		expect(red?.card?.facts).toContainEqual({
			label: "To lift the pause",
			value: expect.stringContaining(
				"press “Stop requiring this check” on this note",
			),
			first: true,
		});
		const [item] = await maintenance().redItems();
		await h.f.ok("tasks.stopRequiring", { key: item?.key });
		expect(await maintenance().isMainRed()).toBe(false);
		await h.drainAll();
		expect([await h.f.onMain(run.tip), await h.f.status(fix)]).toEqual([
			true,
			"done",
		]);
	}, 300_000);

	test("a landed task's check holding main red is stopped in one action", async () => {
		h = await repairHarness();
		const holder = await h.ownerTask("holder", h.plan("test -f keep.txt"));
		expect((await h.land(holder, "keep.txt")).landed).toBe(true);
		await maintenance().regressionSweep();
		await gitOk(["rm", "-q", "keep.txt"], h.f.root);
		await gitOk(["commit", "-q", "-m", "owner: drop it"], h.f.root);
		expect((await maintenance().regressionSweep()).mainRed).toBe(true);
		expect((await h.holders()).map((x) => x.id)).toEqual([holder]);
		const [item] = await maintenance().redItems();
		await h.f.ok("tasks.stopRequiring", { key: item?.key });
		expect(await maintenance().isMainRed()).toBe(false);
		expect((await h.land(await h.ownerTask("next work"), "y.txt")).landed).toBe(
			true,
		);
	}, 300_000);

	test("a project check it does not make pass: its merge is refused, and removing the check is the one action", async () => {
		h = await repairHarness();
		expect((await h.land(await h.ownerTask("first"))).landed).toBe(true);
		await maintenance().regressionSweep();
		await h.ownerSaves("test -f README.md", "test -f CHANGELOG.md");
		await maintenance().regressionSweep();
		const [task] = await h.filed();
		const fix = task?.id as string;
		expect(task?.body).toContain("Every merge runs the project’s checks");
		expect(await h.why()).toContain("I refuse any merge");
		expect(await h.why()).toContain("remove it in the project’s settings");
		expect((await h.land(fix, "junk.txt")).landed).toBe(false);
		await h.ownerSaves("test -f README.md");
		await h.drainAll();
		expect(await h.notes("new_check_failing")).toEqual([]);
		expect((await h.land(await h.ownerTask("next"), "z.txt")).landed).toBe(
			true,
		);
		expect((await h.land(fix, "again.txt")).landed).toBe(true);
	}, 360_000);
});

describe("a settings file that cannot be read", () => {
	test("the task stays in the ready set, the notes still answer and say why, and nothing merges", async () => {
		h = await repairHarness();
		const { fix } = await h.filedFor(B);
		const run = await h.f.seedRun(fix, { file: "junk.txt" });
		await h.enqueue(run);
		const other = await h.f.svc.tasks.create(
			{ title: "also ready", status: "ready" },
			{ by: "owner" },
		);
		await writeFile(join(h.f.home, "config.json"), "{ nope");
		expect((await h.f.svc.tasks.readySet()).map((t) => t.id)).toContain(
			other.id,
		);
		const [note] = await h.notes("project_checks");
		expect([note?.severity, note?.card?.title]).toEqual([
			"critical",
			"I cannot read this project’s saved checks",
		]);
		// Nothing is said of checks that cannot be read.
		expect(await h.notes("new_check_failing")).toEqual([]);
		await h.drainAll();
		expect(await h.f.onMain(run.tip)).toBe(false);
	}, 240_000);
});

describe("what the owner is shown", () => {
	test("the settings list a finished task with no tasks under it while its check fails, command whole", async () => {
		h = await repairHarness();
		const long = `test -f LICENSE # ${"x".repeat(900)}​ end`;
		const { holder } = await h.filedFor(long);
		const listed = await h.holders();
		expect(listed.map((x) => x.id)).toEqual([holder]);
		expect(listed[0]?.checks[0]?.lines[0]?.value).toBe(long);
	}, 240_000);

	test("the task mfw filed is not said to be the owner's", async () => {
		h = await repairHarness();
		const { fix, holder } = await h.filedFor(B);
		expect(await h.createdBy(fix)).toBe("host");
		expect(await h.createdBy(holder)).toBe("owner");
		const lead = await h.lead("create_tasks", { tasks: [h.spec("lead's")] });
		expect(await h.createdBy(lead.result?.ids?.[0] as string)).toBe("lead");
		// One whose card says nothing of who made it is nobody's, the owner's
		// least of all.
		const unnamed = await h.f.svc.tasks.create(
			{ title: "from somewhere", status: "backlog" },
			{ by: "unnamed" },
		);
		expect(await h.createdBy(unnamed.id)).toBe("other");
	}, 240_000);
});
