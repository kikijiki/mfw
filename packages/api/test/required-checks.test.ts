import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import type { Maintenance } from "../../daemon/src/maintenance.ts";
import { type RepairHarness, repairHarness } from "./repair-task-harness.ts";

/**
 * What is still required of the checks is read from every live task, every
 * recurring definition and the project's config, by the rule the landing gate
 * uses. So three things never disagree about a check: who the gate holds to
 * it, who Settings offer to retire it from, and what the notes say. Real
 * services and bwrap.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

/** A check no commit here meets until a test says so. */
const B = "test -f LICENSE";

const maintenance = () =>
	(h.f.svc as unknown as { maintenance: Maintenance }).maintenance;
const sweep = () => maintenance().regressionSweep();
const sorted = (ids: readonly string[]) => [...ids].sort();

/** The live tasks a run started now would be held to `run`. */
async function gate(run: string): Promise<string[]> {
	const held: string[] = [];
	for (const t of await h.f.svc.tasks.list())
		if (t.status !== "archived" && (await h.judgedBy(t.id)).includes(run))
			held.push(t.id);
	return sorted(held);
}

/** Whom the settings offer to retire `run` from, as a check that fails. */
const settings = async (run: string) =>
	sorted(
		(await h.holders())
			.filter((holder) =>
				holder.checks.some(
					(c) =>
						(c as { failing?: boolean }).failing === true &&
						c.lines.some((l) => l.value === run),
				),
			)
			.map((holder) => holder.id),
	);

/** Whether a note says `run` does not pass, and whether one says the task mfw
 *  filed may have nothing left to do. */
async function notes(run: string) {
	const failing = await h.notes("new_check_failing");
	return {
		failing: failing.some((n) =>
			n.card?.quotes?.some((q) => q.text.includes(run)),
		),
		idle: (await h.notes("repair_task_idle")).length > 0,
	};
}

/** All three say the same: these hold `run`, or nobody does. `recurring`: the
 *  definitions whose next task would, which the gate cannot judge yet. */
async function agree(
	run: string,
	tasks: readonly string[],
	recurring: readonly string[] = [],
) {
	const required = tasks.length + recurring.length > 0;
	expect({
		gate: await gate(run),
		settings: await settings(run),
		notes: await notes(run),
	}).toEqual({
		gate: sorted(tasks),
		settings: sorted([
			...tasks,
			...recurring.map((id) => `recurring:lifetime:${id}`),
		]),
		notes: { failing: required, idle: !required },
	});
}

/** The owner's retire button, for the check shown as `run` under `id`. */
async function retire(id: string, run: string) {
	const holder = (await h.holders()).find((x) => x.id === id);
	const check = holder?.checks.find((c) =>
		c.lines.some((l) => l.value === run),
	);
	if (!check) throw new Error(`settings offer no ${run} on ${id}`);
	await h.f.ok("tasks.retireCheck", { id, key: check.key });
}

const followUp = async (of: string, title: string, over: object = {}) =>
	(
		await h.f.svc.tasks.create(
			{ title, status: "ready", discoveredFrom: of, ...over },
			{ by: "lead" },
		)
	).id;

const applied = async (tool: string, args: Record<string, unknown>) => {
	const out = await h.lead(tool, args);
	expect(out.status).toBe("applied");
	return out.result?.ids ?? [];
};

/** One part of a split, as the lead writes it. */
const part = (title: string) => ({
	title,
	body: title,
	type: "implementation",
	size: "s",
});

const leadArchives = (id: string) =>
	applied("set_status", { id, to: "archived", reason: "tidy up" });

/** A landed task the owner then puts `B` on: the note, and the filed task. */
async function landedWithB(over: object = {}) {
	const holder = (
		await h.f.svc.tasks.create(
			{ title: "the holder", status: "ready", ...over },
			{ by: "owner" },
		)
	).id;
	expect((await h.land(holder, "holder.txt")).landed).toBe(true);
	await sweep();
	await h.ownerSets(holder, h.plan(B));
	await sweep();
	const [task] = await h.filed();
	expect(task).toBeDefined();
	return { holder, fix: task?.id as string };
}

describe("the gate, the notes and the settings agree, however work was made", () => {
	test("a follow-up and a child keep it when the lead archives the landed task", async () => {
		h = await repairHarness();
		const { holder } = await landedWithB();
		const follow = await followUp(holder, "a follow-up");
		const child = (
			await h.f.svc.tasks.create(
				{ title: "a child", status: "ready", parentId: holder },
				{ by: "lead" },
			)
		).id;
		await sweep();
		await agree(B, [holder, follow, child]);

		await leadArchives(holder);
		await agree(B, [follow, child]);
		await sweep();
		await agree(B, [follow, child]);
		// The gate's side, told by a landing.
		expect((await h.land(follow, "junk.txt")).landed).toBe(false);
		await sweep();
		await agree(B, [follow, child]);

		// Each one the gate holds can be retired from the settings, until none is.
		await retire(follow, B);
		await agree(B, [child]);
		await retire(child, B);
		await sweep();
		await agree(B, []);
	}, 240_000);

	test("one the lead takes off a card is still the gate's, and the note and the settings say so", async () => {
		h = await repairHarness();
		const { holder } = await landedWithB();
		const follow = await followUp(holder, "a follow-up");
		await leadArchives(holder);
		await applied("update_task", {
			id: follow,
			baseRev: (await h.f.svc.tasks.get(follow))?.contentRev,
			patch: { verification: h.plan("test -f README.md") },
		});
		expect(JSON.stringify(await h.f.svc.tasks.get(follow))).not.toContain(B);
		await sweep();
		// The card no longer names it; the landing still runs it.
		expect((await h.land(follow, "junk.txt")).landed).toBe(false);
		await sweep();
		expect(await settings(B)).toEqual([follow]);
		expect(await notes(B)).toEqual({ failing: true, idle: false });
		await retire(follow, B);
		await sweep();
		expect(await settings(B)).toEqual([]);
		expect(await notes(B)).toEqual({ failing: false, idle: true });
		// A fresh attempt: the refused one left the task waiting for a look.
		await h.f.svc.tasks.move(follow, "backlog", "human");
		expect((await h.land(follow, "junk2.txt")).landed).toBe(true);
	}, 240_000);

	test("retiring it from the landed task leaves it on a follow-up, and says so", async () => {
		h = await repairHarness();
		const { holder } = await landedWithB();
		const follow = await followUp(holder, "a follow-up");
		await retire(holder, B);
		await agree(B, [follow]);
		await sweep();
		await agree(B, [follow]);
		expect((await h.land(follow, "junk.txt")).landed).toBe(false);
		await retire(follow, B);
		await sweep();
		await agree(B, []);
		expect((await h.land(follow, "junk2.txt")).landed).toBe(true);
	}, 240_000);

	test("the parts of a split and what a merge makes keep it", async () => {
		h = await repairHarness();
		const { holder } = await landedWithB();
		const follow = await followUp(holder, "a follow-up to split");
		await h.f.svc.tasks.move(follow, "backlog", "human");
		await applied("split_task", {
			id: follow,
			into: [part("do the first half of it"), part("do the second half of it")],
			keep_original: "archive",
		});
		const [first, second] = (await h.f.svc.tasks.list()).filter(
			(t) => t.splitFromId === follow,
		);
		const other = await h.ownerTask("unrelated work");
		await applied("merge_tasks", {
			ids: [second?.id as string, other],
			into: { title: "do all of it together", body: "everything" },
		});
		const merged = (await h.f.svc.tasks.list()).find(
			(t) => t.title === "do all of it together",
		)?.id as string;
		await leadArchives(holder);
		await sweep();
		await agree(B, [first?.id as string, merged]);
		await retire(first?.id as string, B);
		await retire(merged, B);
		await sweep();
		await agree(B, []);
	}, 240_000);

	test("the sweep keeps running it while only an open task carries it, and nothing else of that task", async () => {
		h = await repairHarness();
		const { holder } = await landedWithB();
		const follow = await followUp(holder, "a follow-up");
		// The follow-up's own work to do: no note may call it a failing check.
		const OWN = "test -f feature.txt";
		await h.ownerSets(follow, h.plan(B, OWN));
		await leadArchives(holder);
		for (let i = 0; i < 2; i++) await sweep();
		await agree(B, [follow]);
		expect((await notes(OWN)).failing).toBe(false);
		// Met on the branch by anyone, the sweep sees it and stops saying so.
		await h.f.commitOnMain("LICENSE", "x\n");
		await sweep();
		expect(await notes(B)).toEqual({ failing: false, idle: true });
		expect((await notes(OWN)).failing).toBe(false);
		expect(await gate(B)).toEqual([follow]);
	}, 240_000);

	test("the project's own: every task is judged by it, and the settings' editor takes it out", async () => {
		h = await repairHarness();
		await h.land(await h.ownerTask("first"), "a.txt");
		await sweep();
		await h.ownerSaves("test -f README.md", B);
		await sweep();
		const open = await h.ownerTask("open work");
		expect((await gate(B)).includes(open)).toBe(true);
		// Not one of a task's: the list of task checks does not offer it.
		expect(await settings(B)).toEqual([]);
		expect(await notes(B)).toEqual({ failing: true, idle: false });
		await h.ownerSaves("test -f README.md");
		await sweep();
		expect(await gate(B)).toEqual([]);
		expect((await notes(B)).failing).toBe(false);
	}, 180_000);
});

describe("a recurring definition carries what its next task would be held to", () => {
	const define = async (verification: string) => {
		const dir = join(h.f.root, ".mfw", "lifetime");
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "nightly.md"),
			`---\ntitle: Nightly upkeep\ntrigger:\n  schedule: "0 3 * * *"\n${verification}---\nKeep it tidy.\n`,
		);
	};
	/** A task made from it, as the definition's own firing makes one. */
	const next = async (verification: unknown = null) =>
		(
			await h.f.svc.tasks.create({
				title: "Nightly upkeep",
				status: "ready",
				source: "lifetime",
				lifetimeDefId: "nightly",
				verification: verification as never,
			})
		).id;

	test("what the owner put on its last task is handed on, so archiving that task retires nothing", async () => {
		h = await repairHarness();
		await define("");
		const { holder } = await landedWithB({
			source: "lifetime",
			lifetimeDefId: "nightly",
		});
		await leadArchives(holder);
		await sweep();
		await agree(B, [], ["nightly"]);
		await retire("recurring:lifetime:nightly", B);
		await sweep();
		await agree(B, []);
		expect(await h.judgedBy(await next())).not.toContain(B);
	}, 240_000);

	test("a check the definition lists is retired from the settings without touching its file", async () => {
		h = await repairHarness();
		await define(
			`verification:\n  verifier: deterministic\n  checks:\n    - run: ${B}\n      expect_exit: 0\n`,
		);
		const { holder } = await landedWithB({
			source: "lifetime",
			lifetimeDefId: "nightly",
		});
		await leadArchives(holder);
		await sweep();
		await agree(B, [], ["nightly"]);
		// The gate's side: the next task made from it is held to it.
		const made = await next(h.plan(B));
		await agree(B, [made], ["nightly"]);
		await h.f.svc.tasks.move(made, "archived", "human");
		await agree(B, [], ["nightly"]);

		const path = join(h.f.root, ".mfw", "lifetime", "nightly.md");
		const file = await readFile(path, "utf8");
		await retire("recurring:lifetime:nightly", B);
		await sweep();
		await agree(B, []);
		expect(await readFile(path, "utf8")).toBe(file);
		expect(await h.judgedBy(await next(h.plan(B)))).not.toContain(B);
		// Another check listed beside it changes nothing about this one.
		await define(
			`verification:\n  verifier: deterministic\n  checks:\n    - run: ${B}\n      expect_exit: 0\n    - run: test -f README.md\n      expect_exit: 0\n`,
		);
		await sweep();
		expect(
			await h.judgedBy(await next(h.plan(B, "test -f README.md"))),
		).not.toContain(B);
		// Dropped from the file, then listed again: it counts again.
		await define("");
		await next();
		await define(
			`verification:\n  verifier: deterministic\n  checks:\n    - run: ${B}\n      expect_exit: 0\n`,
		);
		expect(await h.judgedBy(await next(h.plan(B)))).toContain(B);
	}, 240_000);
});

describe("retiring a check changes what is required, never whether the branch is red", () => {
	const R = "! test -f broken.txt";

	test("retired from one holder, and then from every one, the branch stays red until the owner stops it", async () => {
		h = await repairHarness();
		const holder = await h.ownerTask("holder of R", h.plan(R));
		expect((await h.land(holder, "ok.txt")).landed).toBe(true);
		await sweep();
		const follow = await followUp(holder, "a follow-up");
		await h.f.commitOnMain("broken.txt", "x\n");
		expect((await sweep()).mainRed).toBe(true);
		await retire(holder, R);
		expect(await maintenance().isMainRed()).toBe(true);
		expect(await settings(R)).toEqual([follow]);
		expect(await gate(R)).toEqual([follow]);
		await retire(follow, R);
		expect(await settings(R)).toEqual([]);
		expect(await gate(R)).toEqual([]);
		expect((await sweep()).mainRed).toBe(true);
		const [item] = await maintenance().redItems();
		await h.f.ok("tasks.stopRequiring", { key: item?.key });
		expect(await maintenance().isMainRed()).toBe(false);
		expect((await sweep()).mainRed).toBe(false);
	}, 240_000);
});

describe("what the notes may not say", () => {
	test("while a task that held a check cannot be read, nothing says there is nothing left to do", async () => {
		h = await repairHarness();
		const { holder } = await landedWithB();
		// Nothing but the card says the check is required, and it cannot be read.
		await h.f.svc.handle.withTx((tx) =>
			tx
				.delete(engineKv)
				.where(eq(engineKv.key, `checks_baseline:task:${holder}`)),
		);
		const path = h.f.svc.tasks.store.get(holder)?.path as string;
		const whole = await readFile(path, "utf8");
		await writeFile(path, "---\ntitle: [\n---\n");
		await h.f.svc.tasks.refresh();
		expect(h.f.svc.tasks.unreadableCards().map((c) => c.id)).toContain(holder);
		for (let i = 0; i < 2; i++) await sweep();
		expect(await h.notes("repair_task_idle")).toEqual([]);
		await writeFile(path, whole);
		await h.f.svc.tasks.refresh();
		await sweep();
		expect(await notes(B)).toEqual({ failing: true, idle: false });
	}, 180_000);

	test("a check a landing has since passed is no longer called one never seen passing", async () => {
		h = await repairHarness();
		const { holder } = await landedWithB();
		expect((await notes(B)).failing).toBe(true);
		// No sweep: the landing itself is where it was seen to pass.
		const meets = await followUp(holder, "meets it");
		expect((await h.land(meets, "LICENSE")).landed).toBe(true);
		expect((await h.f.svc.tasks.unmetChecks()).entries).toEqual([]);
		expect((await notes(B)).failing).toBe(false);
		expect(await settings(B)).toEqual([]);
	}, 180_000);

	test("both notes about new checks are ones the desk shows by themselves", async () => {
		h = await repairHarness();
		const { holder } = await landedWithB();
		const all = () => h.f.svc.inbox.list();
		const shown = async (kind: string) =>
			(await all())
				.filter((n) => n.kind === kind)
				.map((n) => [n.attention, n.severity]);
		expect(await shown("new_check_failing")).toEqual([["act", "attention"]]);
		await retire(holder, B);
		await sweep();
		expect(await shown("repair_task_idle")).toEqual([["act", "attention"]]);
	}, 180_000);
});
