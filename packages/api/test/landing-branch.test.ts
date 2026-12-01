import { afterEach, describe, expect, test } from "bun:test";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { git } from "../../daemon/src/git.ts";
import { ownerNotes, redWayOut } from "./hold-way-out.ts";
import { R, type RedHarness, redHarness } from "./red-harness.ts";
import { type RepairHarness, repairHarness } from "./repair-task-harness.ts";

/**
 * The branch work lands on, and the branch a red is about, are the host's
 * records: a start with something else checked out moves neither. Real
 * services and bwrap.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

const run = async (...args: string[]) => {
	const r = await git(args, h.f.root);
	if (r.exitCode !== 0) throw new Error(`${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
};
const tip = (branch: string) => run("rev-parse", `refs/heads/${branch}`);

/** A start with `branch` saved in the project's config, or none, as the app's
 *  Add project leaves it. */
const startSaving = async (branch: string | undefined, red?: RedHarness) => {
	await h.f.restart(undefined, {
		integrationBranch: branch,
		assistance: { changeReview: "off" },
	} as never);
	red?.quiet();
};
const restart = async (red?: RedHarness, whileDown?: () => Promise<void>) => {
	await h.f.restart(whileDown);
	red?.quiet();
};

const elsewhere = async () =>
	(await ownerNotes(h)).find((i) =>
		i.id.startsWith("host_grant:checkout_elsewhere:"),
	);

const row = async (key: string) =>
	(
		await h.f.svc.handle.db.select().from(engineKv).where(eq(engineKv.key, key))
	)[0]?.value as Record<string, unknown> | undefined;

/** As an earlier version left the database: no record of any branch. */
const forgetBranches = async () => {
	await h.f.svc.handle.db
		.delete(engineKv)
		.where(eq(engineKv.key, "landing_branch"));
	const red = await row("main_red");
	if (!red) return;
	const { branch: _, ...old } = red;
	await h.f.svc.handle.db
		.update(engineKv)
		.set({ value: old })
		.where(eq(engineKv.key, "main_red"));
};

/** A branch cut before the commit that broke the check, checked out. */
const cutBeforeTheBreak = async (name: string) => {
	const broke = await run("rev-list", "-1", "main", "--", "flag.txt");
	await run("checkout", "-q", "-b", name, `${broke}^`);
};

const offer = async (title: string, file: string) => {
	const id = await h.ownerTask(title);
	const seeded = await h.f.seedRun(id, { file });
	await h.enqueue(seeded);
	await h.drainAll();
	return seeded;
};

/** Whether the commit is on the branch. */
const on = async (branch: string, commit: string) =>
	(await git(["merge-base", "--is-ancestor", commit, branch], h.f.root))
		.exitCode === 0;

describe("a project with no saved branch", () => {
	for (const upgraded of [false, true])
		test(`a start with a branch cut before the break checked out lifts nothing${upgraded ? ", on a database of an earlier version" : ""}`, async () => {
			const red = await redHarness({ holders: 1 });
			h = red.h;
			await startSaving(undefined, red);
			expect((await red.sweep()).mainRed).toBe(true);
			if (upgraded) await forgetBranches();
			await cutBeforeTheBreak("spike");
			await restart(red);

			expect(h.f.svc.integrationBranch).toBe("main");
			expect((await red.sweep()).mainRed).toBe(true);
			expect(await red.redFor()).toEqual([R]);
			expect((await row("main_red"))?.branch).toBe("main");
			await redWayOut(h);
			const note = await elsewhere();
			expect(note?.severity).toBe("critical");
			expect(note?.card?.options.map((o) => o.id)).not.toContain("dismiss");
			// Both branches in the note's own text, read without scrolling to the
			// data under it.
			expect(note?.card?.why).toContain("“main”");
			expect(note?.card?.why).toContain("“spike”");
			await h.f.ok("inbox.dismiss", { itemId: note?.id });
			expect(await elsewhere()).toBeDefined();

			// Back on the branch, mfw carries on by itself; the red is as it was.
			await run("checkout", "-q", "main");
			await h.drainAll();
			expect(await elsewhere()).toBeUndefined();
			red.diagnose("flaky");
			expect((await red.sweep()).mainRed).toBe(true);
			await h.f.commitOnMain("flag.txt", "");
			expect((await red.sweep()).mainRed).toBe(false);
		}, 400_000);

	test("nothing lands, on either branch, until the checkout is back; then it lands where it did before", async () => {
		h = await repairHarness();
		await startSaving(undefined);
		const first = await offer("first", "one.txt");
		expect(await on("main", first.tip)).toBe(true);
		await run("checkout", "-q", "-b", "spike");
		await restart();
		const spike = await tip("spike");
		const main = await tip("main");

		const waits = await offer("waits", "two.txt");
		expect(await h.f.svc.mergeQueue.tick()).toBe("paused");
		// The review screen of the waiting work says what holds it.
		expect(
			(await h.f.svc.review.bundle(waits.taskId)).mergeJob?.paused,
		).toEqual({ by: "checkout" });
		expect([await tip("main"), await tip("spike")]).toEqual([main, spike]);
		expect(await elsewhere()).toBeDefined();
		expect((await h.f.svc.mergeQueue.landingNow()).elsewhere).toBe(true);
		// A second start changes nothing about it.
		await restart();
		expect(h.f.svc.integrationBranch).toBe("main");
		expect(await h.f.svc.mergeQueue.tick()).toBe("paused");

		await run("checkout", "-q", "main");
		await h.drainAll();
		expect(await on("main", waits.tip)).toBe(true);
		expect(await tip("spike")).toBe(spike);
		expect(await elsewhere()).toBeUndefined();
		expect((await h.f.svc.mergeQueue.landingNow()).elsewhere).toBe(false);
		// While it runs, the checkout is the owner's to move, as before.
		await run("checkout", "-q", "spike");
		const later = await offer("later", "three.txt");
		expect(await on("main", later.tip)).toBe(true);
		expect(await elsewhere()).toBeUndefined();
	}, 400_000);

	test("with nothing landed or run yet, it records what is checked out", async () => {
		h = await repairHarness();
		await forgetBranches();
		await run("checkout", "-q", "-b", "trunk");
		await startSaving(undefined);
		expect(h.f.svc.integrationBranch).toBe("trunk");
		expect(await elsewhere()).toBeUndefined();
		await run("checkout", "-q", "main");
		await restart();
		expect(h.f.svc.integrationBranch).toBe("trunk");
		expect(await elsewhere()).toBeDefined();
	}, 400_000);
});

describe("a detached HEAD at the start", () => {
	test("with a branch recorded, holds every merge until it is checked out", async () => {
		h = await repairHarness();
		await startSaving(undefined);
		await offer("first", "one.txt");
		await run("checkout", "-q", "--detach");
		await restart();
		expect(h.f.svc.integrationBranch).toBe("main");
		expect(await h.f.svc.mergeQueue.tick()).toBe("paused");
		expect((await elsewhere())?.card?.why).toContain("“main”");
		await run("checkout", "-q", "main");
		await h.drainAll();
		expect(await elsewhere()).toBeUndefined();
	}, 400_000);

	test("on a repository with no record, picks a branch there is, never one that is nowhere", async () => {
		h = await repairHarness();
		await forgetBranches();
		await run("checkout", "-q", "--detach");
		await run("branch", "-m", "main", "trunk");
		await startSaving(undefined);
		expect(h.f.svc.integrationBranch).toBe("trunk");
		expect((await row("landing_branch"))?.branch).toBe("trunk");
		// And says what is to be checked out for merges to go on.
		expect((await elsewhere())?.card?.why).toContain("“trunk”");
		await run("checkout", "-q", "trunk");
		await h.drainAll();
		expect(await elsewhere()).toBeUndefined();
	}, 400_000);
});

describe("a red traced to a task, then the saved branch changes", () => {
	// Before the first sweep after the change: the record still blames the task.
	test("lets nothing through, and says so", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		const cause = await h.ownerTask("traced cause");
		// As the sweep records a traced red.
		await (
			red.maintenance() as unknown as {
				setMainRed(...a: unknown[]): Promise<void>;
			}
		).setMainRed(true, cause, false, "main");
		await run("branch", "develop", "main");
		await h.f.restart(undefined, {
			integrationBranch: "develop",
			selfRepairMainRed: true,
			assistance: { changeReview: "off" },
		} as never);
		red.quiet();
		const why = (await ownerNotes(h)).find((i) => i.kind === "main_red")?.card
			?.why;
		// The whole sentence: it was traced, and no other reason is given.
		expect(why).toContain(". I merge nothing while it is red.");
		for (const untrue of ["only work on the one task", "could not trace"])
			expect(why).not.toContain(untrue);

		const seeded = await h.f.seedRun(cause, { file: "cause.txt" });
		await h.verified(seeded);
		await h.f.svc.tasks.reclaimForRetry(seeded.taskId, seeded.runId);
		await h.f.svc.registry.transition(seeded.runId, "merging");
		await h.f.svc.mergeQueue.enqueue({
			runId: seeded.runId,
			taskId: seeded.taskId,
			branch: (await h.f.svc.registry.get(seeded.runId))?.branch as string,
			targetBranch: "develop",
			requireVerified: true,
		});
		await h.drainAll();
		expect(await on("develop", seeded.tip)).toBe(false);
		expect((await h.f.job(seeded.runId))?.state).toBe("queued");
		expect((await h.f.svc.review.bundle(cause)).mergeJob?.paused).toEqual({
			by: "red",
			branch: "main",
		});
	}, 400_000);

	test("the sweep blames no task for a red of the branch work left", async () => {
		h = await repairHarness();
		const plan = h.plan(R);
		const holder = await h.ownerTask("holder", plan);
		expect((await h.land(holder, "holder.txt")).landed).toBe(true);
		const maintenance = () =>
			(
				h.f.svc as unknown as {
					maintenance: {
						regressionSweep(): Promise<{ mainRed: boolean }>;
						deps: Record<string, unknown>;
					};
				}
			).maintenance;
		/** No repair agent: what a started repair does is not under test. */
		const quiet = () => {
			maintenance().deps.startRepair = async () => null;
		};
		quiet();
		const sweep = () => maintenance().regressionSweep();
		await sweep();
		// One task's landing breaks the holder's check.
		const culprit = await h.ownerTask("culprit");
		expect((await h.land(culprit, "flag.txt")).landed).toBe(true);
		// While work lands there, the red is traced to that task.
		expect((await sweep()).mainRed).toBe(true);
		expect(await row("main_red")).toMatchObject({
			branch: "main",
			causeTaskId: culprit,
		});
		await run("branch", "develop", "main");
		await startSaving("develop");
		quiet();
		expect((await sweep()).mainRed).toBe(true);
		const red = await row("main_red");
		expect(red?.branch).toBe("main");
		expect(red?.causeTaskId).toBeUndefined();
	}, 400_000);
});

describe("an upgrade and a new saved branch in one start", () => {
	test("the earlier version's red is stamped with the branch it was found on", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		await run("branch", "develop", "main");
		await forgetBranches();
		await startSaving("develop", red);
		expect((await row("main_red"))?.branch).toBe("main");
		// Fixed on the new branch only: still red, about main.
		await run("checkout", "-q", "develop");
		await h.f.commitOnMain("flag.txt", "");
		expect((await red.sweep()).mainRed).toBe(true);
		expect((await row("main_red"))?.branch).toBe("main");
	}, 400_000);
});

describe("a project with a saved branch", () => {
	test("lands on it whatever is checked out, as before", async () => {
		h = await repairHarness();
		await run("checkout", "-q", "-b", "spike");
		await restart();
		const done = await offer("lands", "one.txt");
		expect(h.f.svc.integrationBranch).toBe("main");
		expect(await on("main", done.tip)).toBe(true);
		expect(await elsewhere()).toBeUndefined();
	}, 400_000);

	test("changed while red: the red stays with its branch until the check passes there", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		await run("branch", "develop", "main");
		await startSaving("develop", red);
		expect(h.f.svc.integrationBranch).toBe("develop");
		expect((await red.sweep()).mainRed).toBe(true);
		const title = (await ownerNotes(h)).find((i) => i.kind === "main_red")?.card
			?.title;
		expect(title).toContain("main");
		expect(title).not.toContain("develop");
		await redWayOut(h);
		// So do the desk's greeting, the headline and the scheduler's reason.
		const saidRed = async (path: string, input: object) =>
			(
				JSON.stringify(await h.f.query(path, input)).match(
					/"(?:text|label|reason)":"(?:[^"\\]|\\.)*"/g,
				) ?? []
			)
				.map((m) => JSON.parse(`{${m}}`))
				.map((o) => Object.values(o)[0] as string)
				.join("");
		// The scheduler gives its red reason only while dispatch is on; nothing
		// in this fixture ticks it.
		await h.f.ok("system.scheduler.set", { enabled: true });
		for (const [path, input] of [
			["lead.glance", {}],
			["inbox.headlines", {}],
			["system.scheduler.status", {}],
		] as const) {
			const said = await saidRed(path, input);
			expect([path, /“main” (is )?red/.test(said)]).toEqual([path, true]);
			expect([path, /“develop” (is )?red/.test(said)]).toEqual([path, false]);
		}

		// Fixed on the new branch only: the red is not about it.
		await run("checkout", "-q", "develop");
		await h.f.commitOnMain("flag.txt", "");
		expect((await red.sweep()).mainRed).toBe(true);
		expect(await red.redFor()).toEqual([R]);
		// And broken there again, before the red is lifted.
		await h.f.commitOnMain("flag.txt", "broken here\n");

		// Fixed where it is red: lifted.
		await run("checkout", "-q", "main");
		await h.f.commitOnMain("flag.txt", "");
		expect((await red.sweep()).mainRed).toBe(false);

		// What passed there is remembered as passing there, not at the new
		// branch's tip: the new branch's break is a regression of its own.
		await run("checkout", "-q", "develop");
		expect((await red.sweep()).mainRed).toBe(true);
		expect((await row("main_red"))?.branch).toBe("develop");
	}, 400_000);
});
