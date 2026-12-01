import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdtemp,
	readFile,
	rename,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitOk } from "@mfw/daemon/git";
import { engineKv, mergeJobs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { type CardSeal, sameCard } from "../../daemon/src/card-seal.ts";
import { readCardSeal } from "../../daemon/src/card-seal-read.ts";
import {
	approvalStillHolds,
	causeOfSentence,
	type MergeApproval,
	mergeApprovalKey,
	readMergeApproval,
} from "../../daemon/src/merge-approval.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * Each part of a card's seal on its own, and what the board scan does for a
 * task moved while nobody watched.
 */

const SEAL: CardSeal = {
	hash: "h",
	ino: "10",
	size: 5,
	mtimeNs: "100",
	ctimeNs: "200",
};

describe("every part of the seal counts", () => {
	test.each([
		["hash", { hash: "other" }],
		["ino", { ino: "11" }],
		["size", { size: 6 }],
		["mtimeNs", { mtimeNs: "101" }],
		["ctimeNs", { ctimeNs: "201" }],
	] as const)("a different %s is a different card", (_part, change) => {
		expect(sameCard(SEAL, { ...SEAL })).toBe(true);
		expect(sameCard(SEAL, { ...SEAL, ...change })).toBe(false);
	});

	test.each([
		["no seal kept", null, SEAL],
		["no card now", SEAL, null],
		["neither", null, null],
	] as const)("%s is never the same card", (_name, kept, now) => {
		expect(sameCard(kept, now)).toBe(false);
	});

	/** An approval that holds on every other count. */
	const verdict = (kept: CardSeal | null, now: CardSeal | null) => {
		const approval: MergeApproval = {
			by: "owner:review",
			runId: "r",
			commit: "c",
			verified: true,
			at: 0,
			card: kept,
			substance: "s",
			checks: { plan: null, prefix: null },
			policies: ["p"],
		};
		return approvalStillHolds(
			{ runId: "r", taskId: "T-1", verifiedSha: "c" },
			{
				status: "review",
				claimedByGroupId: null,
				taskPlan: null,
				card: now,
				substance: "s",
				checks: { plan: null, prefix: null },
			},
			{
				approval,
				policies: ["p"],
				run: { kind: "task", verifiedSha: "c", holder: "r" },
				newerRunId: null,
			},
		);
	};

	test.each([
		["no seal kept", null, SEAL],
		["no card now", SEAL, null],
		["neither", null, null],
	] as const)("an approval with %s does not hold", (_name, kept, now) => {
		expect(verdict(SEAL, SEAL)).toEqual({ holds: true });
		expect(verdict(kept, now)).toEqual({
			holds: false,
			cause: "card_changed",
		});
	});
});

/** What a real file shows after each kind of rewrite. */
describe("the seal of a real file", () => {
	const dirs: string[] = [];
	afterEach(async () => {
		for (const d of dirs.splice(0)) await rm(d, { recursive: true });
	});
	const card = async () => {
		const dir = await mkdtemp(join(tmpdir(), "mfw-seal-"));
		dirs.push(dir);
		const path = join(dir, "card.md");
		await writeFile(path, "status: review\n");
		return { dir, path };
	};
	const differing = (a: CardSeal, b: CardSeal) =>
		(Object.keys(a) as (keyof CardSeal)[]).filter((k) => a[k] !== b[k]);
	const seal = async (path: string) => (await readCardSeal(path)) as CardSeal;
	/** Seals are taken from timestamps: leave the clock room to move. */
	const tick = () => Bun.sleep(20);

	test("edited in place and put back, modification time restored: only the change time tells", async () => {
		const { dir, path } = await card();
		const reference = join(dir, "reference");
		Bun.spawnSync(["cp", "-p", path, reference]);
		const before = await seal(path);
		await tick();
		await writeFile(path, "status: ready!\n");
		await writeFile(path, "status: review\n");
		// GNU touch copies the time to the nanosecond; `utimes` does not.
		expect(Bun.spawnSync(["touch", "-m", "-r", reference, path]).exitCode).toBe(
			0,
		);
		expect(differing(before, await seal(path))).toEqual(["ctimeNs"]);
	});

	test("a same-size edit changes the content and the times", async () => {
		const { path } = await card();
		const before = await seal(path);
		await tick();
		await writeFile(path, "status: rejec!\n");
		expect(differing(before, await seal(path))).toEqual([
			"hash",
			"mtimeNs",
			"ctimeNs",
		]);
	});

	test("an unchanged copy renamed over it is another file", async () => {
		const { dir, path } = await card();
		const before = await seal(path);
		await tick();
		const copy = join(dir, "copy");
		await writeFile(copy, await readFile(path));
		await utimes(copy, new Date(0), new Date(0));
		await rename(copy, path);
		const parts = differing(before, await seal(path));
		expect(parts).toContain("ino");
		expect(parts).not.toContain("hash");
		// No ordinary tool gives a new file the old inode back, so the inode
		// never differs alone on a real file: the unit case above holds it.
		expect(parts).toContain("ctimeNs");
	});
});

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

async function approvedAndWaiting(): Promise<SeededRun> {
	const run = await f.seedReview();
	await f.setMainRed(true);
	await f.approve(run.taskId);
	return run;
}

const cardOf = (id: string) => f.svc.tasks.store.get(id)?.path as string;

async function expectNothingLands(run: SeededRun) {
	await f.setMainRed(false);
	const head = await f.mainHead();
	await f.drain();
	expect(await f.mainHead()).toBe(head);
	expect(await f.onMain(run.tip)).toBe(false);
	expect(causeOfSentence((await f.job(run.runId))?.error)).toBe("card_changed");
}

describe("through the real queue", () => {
	test("an in-place edit undone, modification time restored, lands nothing", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		const path = cardOf(run.taskId);
		const reference = join(f.root, "..", "reference");
		Bun.spawnSync(["cp", "-p", path, reference]);
		const bytes = await readFile(path);
		await Bun.sleep(20);
		await writeFile(path, `${bytes}typed and removed\n`);
		await writeFile(path, bytes);
		Bun.spawnSync(["touch", "-m", "-r", reference, path]);
		await expectNothingLands(run);
	}, 60_000);

	test("an approval whose seal was lost lands nothing", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		const key = mergeApprovalKey(run.runId);
		const [row] = await f.svc.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, key));
		await f.svc.handle.db
			.update(engineKv)
			.set({
				value: { ...readMergeApproval(row?.value), card: null },
			})
			.where(eq(engineKv.key, key));
		await expectNothingLands(run);
	}, 60_000);
});

const moveByHand = (id: string, to: string) =>
	f.mfwb("update", id, `status=${to}`);

describe("the scan cancels a withdrawn job whatever main is", () => {
	test.each([
		"ready",
		"backlog",
		"blocked",
		"archived",
	])("moved to %s while the daemon was down, main still red", async (to) => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await f.restart(() => {
			moveByHand(run.taskId, to);
		});
		await f.svc.tasks.refresh();
		expect((await f.svc.mergeQueue.paused())?.by).toBe("red");
		const job = await f.job(run.runId);
		expect(job?.state).toBe("cancelled");
		expect(await f.svc.mergeQueue.activeByTask()).toEqual([]);
		const [event] = await f.eventsOfType("merge.cancelled");
		expect(event?.taskId).toBe(run.taskId);
		expect(event?.payload.reason).toBe(
			to === "archived"
				? "Landing is cancelled because the task was archived."
				: "Landing is cancelled because the task was moved.",
		);
		expect(await f.onMain(run.tip)).toBe(false);
	}, 60_000);

	test("a held job moved while the daemon was down", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await f.svc.handle.db
			.update(mergeJobs)
			.set({ state: "held" })
			.where(eq(mergeJobs.runId, run.runId));
		await f.restart(() => {
			moveByHand(run.taskId, "ready");
		});
		await f.svc.tasks.refresh();
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 60_000);

	test("an untouched approval survives the restart and the scans", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await f.restart();
		await f.svc.tasks.refresh();
		await f.svc.tasks.refresh();
		expect((await f.job(run.runId))?.state).toBe("queued");
		await f.setMainRed(false);
		await f.drain();
		expect(await f.onMain(run.tip)).toBe(true);
	}, 60_000);

	test("another branch checked out: a card missing there cancels nothing", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await gitOk(["add", "-A"], f.root);
		await git(["commit", "-q", "-m", "board"], f.root);
		await gitOk(["checkout", "-q", "--orphan", "elsewhere"], f.root);
		await gitOk(["rm", "-q", "-r", "--cached", "."], f.root);
		const path = cardOf(run.taskId);
		const bytes = await readFile(path);
		await rm(path);
		await f.svc.mergeQueue.reconcile();
		expect((await f.job(run.runId))?.state).toBe("queued");
		await writeFile(path, bytes);
	}, 60_000);
});
