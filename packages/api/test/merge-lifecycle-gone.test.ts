import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { gitOk } from "@mfw/daemon/git";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { cancelSentence } from "../../daemon/src/merge-approval.ts";
import {
	ownerDecision,
	standingDecision,
} from "../../daemon/src/owner-decision.ts";
import { CARD_SETTLE_MS } from "../../daemon/src/tasks/index.ts";
import { orUnreadable } from "../../daemon/src/unreadable-card.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * A card that does not read just now is not a deleted task. git rewriting the
 * checkout, an editor saving, a folder moved by hand: each takes a card away
 * and puts it back. Nothing cancels a merge, ends what the owner decided or
 * forgets a task on one such reading; only a deletion mfw made itself, or one
 * the board has shown for `CARD_SETTLE_MS`, does.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

/** The index's clock, moved by hand: no test sleeps the settle time out. */
function clock(): { pass: (ms: number) => void } {
	let now = Date.now();
	(f.svc.tasks.store as unknown as { clock: () => number }).clock = () => now;
	return {
		pass: (ms) => {
			now += ms;
		},
	};
}

const cardPath = (taskId: string): string => {
	const path = f.svc.tasks.store.get(taskId)?.path;
	if (!path) throw new Error(`no card for ${taskId}`);
	return path;
};

/** The task's folder moved out of the board; returns the way back. */
async function takeCard(taskId: string): Promise<() => Promise<void>> {
	const dir = dirname(cardPath(taskId));
	const aside = join(f.root, "..", `aside-${taskId}`);
	await rename(dir, aside);
	return () => rename(aside, dir);
}

/** Approved and queued behind a red main: nothing runs until it is green. */
async function waiting(): Promise<SeededRun> {
	const run = await f.seedReview();
	await f.setMainRed(true);
	await f.approve(run.taskId);
	return run;
}

/** Approved, then parked on a conflict with a commit of the owner's. */
async function parked(): Promise<SeededRun & { mine: string }> {
	const run = await f.seedReview("collides", {
		file: "shared.txt",
		content: "the run's line\n",
	});
	await f.approve(run.taskId);
	const mine = await f.commitOnMain("shared.txt", "the owner's line\n");
	expect(await f.svc.mergeQueue.tick()).toBe("parked");
	return { ...run, mine };
}

const jobState = async (runId: string) => (await f.job(runId))?.state;

const kept = async (key: string) =>
	(await f.svc.handle.db.select().from(engineKv).where(eq(engineKv.key, key)))
		.length;

const sidecar = (taskId: string) =>
	join(f.root, ".mfw", "state", "tasks", `${taskId}.json`);

async function lands(run: SeededRun): Promise<void> {
	await f.setMainRed(false);
	await f.drain();
	expect(await jobState(run.runId)).toBe("merged");
	expect(await f.onMain(run.tip)).toBe(true);
}

describe("a card that is not there for a moment", () => {
	test("jobs that cannot be judged never keep another from landing", async () => {
		f = await lifecycleFixture();
		const first = await waiting();
		const second = await waiting();
		const back = await takeCard(first.taskId);
		await f.setMainRed(false);
		expect(await f.svc.mergeQueue.tick()).toBe("merged");
		expect(await f.onMain(second.tip)).toBe(true);
		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
		expect(await jobState(first.runId)).toBe("queued");
		await back();
		await lands(first);
	}, 90_000);

	test("a parked job's retry cancels nothing, and lands once it is back", async () => {
		f = await lifecycleFixture();
		const run = await parked();
		await f.revertOnMain(run.mine);
		const back = await takeCard(run.taskId);
		expect(await f.svc.mergeQueue.retryParked()).toBe(0);
		expect(await jobState(run.runId)).toBe("parked");
		await back();
		expect(await f.svc.mergeQueue.retryParked()).toBe(1);
		await lands(run);
		expect(await f.eventsOfType("merge.cancelled")).toHaveLength(0);
	}, 90_000);

	test("a queued job's turn lands nothing and cancels nothing", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const head = await f.mainHead();
		const back = await takeCard(run.taskId);
		await f.setMainRed(false);
		await f.drain();
		expect(await jobState(run.runId)).toBe("queued");
		expect(await f.mainHead()).toBe(head);
		await back();
		await lands(run);
	}, 90_000);

	test("gone while the merge commit is verified: nothing lands, nothing ends", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const head = await f.mainHead();
		let back: (() => Promise<void>) | null = null;
		const deps = (
			f.svc.mergeQueue as unknown as {
				deps: { verifyMerge?: () => Promise<{ passed: boolean }> };
			}
		).deps;
		deps.verifyMerge = async () => {
			back ??= await takeCard(run.taskId);
			return { passed: true };
		};
		await f.setMainRed(false);
		await f.drain();
		expect(await jobState(run.runId)).toBe("queued");
		expect(await f.mainHead()).toBe(head);
		await (back as unknown as () => Promise<void>)();
		await lands(run);
	}, 90_000);

	test("another branch checked out while the merge commit is verified: nothing lands", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const path = cardPath(run.taskId);
		const text = await readFile(path, "utf8");
		const head = await f.mainHead();
		let back: (() => Promise<void>) | null = null;
		const deps = (
			f.svc.mergeQueue as unknown as {
				deps: { verifyMerge?: () => Promise<{ passed: boolean }> };
			}
		).deps;
		deps.verifyMerge = async () => {
			if (!back) {
				await gitOk(["checkout", "-q", "-b", "side"], f.root);
				back = await takeCard(run.taskId);
				await mkdir(dirname(path), { recursive: true });
				await writeFile(path, text.replace(/^status:.*$/m, "status: backlog"));
			}
			return { passed: true };
		};
		await f.setMainRed(false);
		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
		expect(await jobState(run.runId)).toBe("queued");
		expect(await f.mainHead()).toBe(head);
		await rm(dirname(path), { recursive: true });
		await gitOk(["checkout", "-q", "main"], f.root);
		await (back as unknown as () => Promise<void>)();
		await lands(run);
	}, 90_000);

	test("one scan that misses it forgets nothing of the task", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const floor = `task_checks:${run.taskId}`;
		const had = await kept(floor);
		expect(existsSync(sidecar(run.taskId))).toBe(true);
		const back = await takeCard(run.taskId);
		const changes = await f.svc.tasks.refresh();
		expect(changes.filter((c) => c.kind === "deleted")).toEqual([]);
		await f.svc.mergeQueue.tick();
		expect(await jobState(run.runId)).toBe("queued");
		expect(await f.status(run.taskId)).toBe("review");
		expect(existsSync(sidecar(run.taskId))).toBe(true);
		expect(await kept(floor)).toBe(had);
		expect(await f.eventsOfType("task.deleted")).toHaveLength(0);
		await back();
		expect(await f.svc.tasks.refresh()).toEqual([]);
		await lands(run);
	}, 90_000);

	test("mfw's board commit taken back with git: the board is suspended and the merge waits", async () => {
		f = await lifecycleFixture();
		const run = await parked();
		// What a serving daemon does by itself, a few seconds apart.
		await gitOk(["add", "-A", "--", "tasks"], f.root);
		await gitOk(["commit", "-q", "-m", "mfw: board", "--", "tasks"], f.root);
		await f.revertOnMain(await f.mainHead());
		const taken = await f.mainHead();
		expect(existsSync(join(f.root, "tasks"))).toBe(false);
		await f.svc.tasks.refresh();
		expect(f.svc.tasks.isBoardSuspended).toBe(true);
		expect(await f.svc.mergeQueue.retryParked()).toBe(0);
		expect(await jobState(run.runId)).toBe("parked");
		await f.revertOnMain(taken);
		await f.svc.tasks.refresh();
		expect(f.svc.tasks.isBoardSuspended).toBe(false);
		// The card is back and reads: git wrote it anew, which is a change of
		// the card like any other, and is judged as one.
		await f.svc.mergeQueue.retryParked();
		expect((await f.job(run.runId))?.error).toBe(
			cancelSentence("card_changed"),
		);
	}, 90_000);

	test("a tasks folder that cannot be listed is not an empty one", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const tasks = join(f.root, "tasks");
		await chmod(tasks, 0o000);
		try {
			await expect(f.svc.tasks.refresh()).rejects.toThrow("EACCES");
			await f.setMainRed(false);
			await f.drain();
			expect(await jobState(run.runId)).toBe("queued");
		} finally {
			await chmod(tasks, 0o755);
		}
		await lands(run);
	}, 90_000);

	test("a restart while it is not there ends nothing", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const dir = dirname(cardPath(run.taskId));
		const aside = join(f.root, "..", "aside");
		await f.restart(() => rename(dir, aside));
		expect(existsSync(sidecar(run.taskId))).toBe(true);
		await f.setMainRed(false);
		await f.drain();
		expect(await jobState(run.runId)).toBe("queued");
		await rename(aside, dir);
		await f.svc.tasks.refresh();
		await lands(run);
	}, 90_000);

	test("what the owner decided still stands", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const back = await takeCard(run.taskId);
		const read = () => orUnreadable(f.svc.tasks.approvalTask(run.taskId));
		expect(await read()).toBe("unknown");
		await f.svc.tasks.refresh();
		expect(await read()).toBe("unknown");
		expect(
			await standingDecision(f.svc.handle.db, run.taskId, await read()),
		).not.toBeNull();
		expect(
			(await ownerDecision(f.svc.handle.db, run.taskId))?.ended,
		).toBeNull();
		await back();
	}, 90_000);

	test("approving it again then is refused, and changes nothing", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const back = await takeCard(run.taskId);
		const reply = await f.api("tasks.approve", { id: run.taskId });
		expect(reply.status).not.toBe(200);
		const branch = (await f.job(run.runId))?.branch as string;
		await expect(
			f.svc.mergeQueue.enqueue({
				runId: run.runId,
				taskId: run.taskId,
				branch,
				targetBranch: "main",
				ownerApproved: "select_winner",
			}),
		).rejects.toThrow("card cannot be read just now");
		expect(await jobState(run.runId)).toBe("queued");
		await back();
		await lands(run);
	}, 90_000);

	test("another branch checked out: approving again is refused, and cancels nothing", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const path = cardPath(run.taskId);
		const text = await readFile(path, "utf8");
		await gitOk(["checkout", "-q", "-b", "side"], f.root);
		const back = await takeCard(run.taskId);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, text.replace(/^status:.*$/m, "status: backlog"));
		const reply = await f.api("tasks.approve", { id: run.taskId });
		expect(reply.status).not.toBe(200);
		const branch = (await f.job(run.runId))?.branch as string;
		await expect(
			f.svc.mergeQueue.enqueue({
				runId: run.runId,
				taskId: run.taskId,
				branch,
				targetBranch: "main",
				ownerApproved: "select_winner",
			}),
		).rejects.toThrow("card cannot be read just now");
		expect(await jobState(run.runId)).toBe("queued");
		await rm(dirname(path), { recursive: true });
		await gitOk(["checkout", "-q", "main"], f.root);
		await back();
		await lands(run);
	}, 90_000);

	test("another branch checked out: a card that reads moved there ends nothing", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const path = cardPath(run.taskId);
		const text = await readFile(path, "utf8");
		const head = await f.mainHead();
		await gitOk(["checkout", "-q", "-b", "side"], f.root);
		await writeFile(path, text.replace(/^status:.*$/m, "status: backlog"));
		await f.setMainRed(false);
		await f.drain();
		await f.svc.mergeQueue.recheckTask(run.taskId);
		expect(await jobState(run.runId)).toBe("queued");
		expect(await f.mainHead()).toBe(head);
		// Back on the branch, what the card reads is judged again.
		await gitOk(["checkout", "-q", "main"], f.root);
		await f.drain();
		expect((await f.job(run.runId))?.error).toBe(cancelSentence("moved"));
	}, 90_000);
});

describe("a card that stays gone", () => {
	test("is believed after the settle time: the task is deleted and its merge cancelled", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const time = clock();
		await takeCard(run.taskId);
		await f.svc.tasks.refresh();
		time.pass(CARD_SETTLE_MS - 1);
		await f.svc.tasks.refresh();
		expect(await jobState(run.runId)).toBe("queued");
		time.pass(1);
		const changes = await f.svc.tasks.refresh();
		expect(changes.map((c) => c.kind)).toEqual(["deleted"]);
		expect((await f.job(run.runId))?.error).toBe(cancelSentence("deleted"));
		expect(await f.status(run.taskId)).toBeNull();
		expect(existsSync(sidecar(run.taskId))).toBe(false);
		expect(await f.eventsOfType("task.deleted")).toHaveLength(1);
	}, 90_000);

	test("time alone proves nothing: the board has to show it again", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const time = clock();
		await takeCard(run.taskId);
		await f.svc.tasks.refresh();
		time.pass(CARD_SETTLE_MS * 10);
		await f.setMainRed(false);
		await f.drain();
		expect(await jobState(run.runId)).toBe("queued");
	}, 90_000);

	test("a time the board was not believed does not count", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const time = clock();
		await takeCard(run.taskId);
		await f.svc.tasks.refresh();
		// The whole tasks folder goes: the board is suspended.
		const tasks = join(f.root, "tasks");
		await rm(tasks, { recursive: true });
		time.pass(CARD_SETTLE_MS);
		await f.svc.tasks.refresh();
		expect(f.svc.tasks.isBoardSuspended).toBe(true);
		await Bun.write(join(tasks, ".keep"), "");
		time.pass(CARD_SETTLE_MS);
		expect(await f.svc.tasks.refresh()).toEqual([]);
		expect(await jobState(run.runId)).toBe("queued");
		time.pass(CARD_SETTLE_MS);
		expect((await f.svc.tasks.refresh()).map((c) => c.kind)).toEqual([
			"deleted",
		]);
	}, 90_000);

	test("nor does a time another branch was checked out", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const time = clock();
		await takeCard(run.taskId);
		await f.svc.tasks.refresh();
		await gitOk(["checkout", "-q", "-b", "side"], f.root);
		// The serving daemon's own pass, which reads no board there.
		await f.svc.supervisor.pass();
		time.pass(CARD_SETTLE_MS);
		await gitOk(["checkout", "-q", "main"], f.root);
		expect(await f.svc.tasks.refresh()).toEqual([]);
		expect(await jobState(run.runId)).toBe("queued");
	}, 90_000);

	test("a delete made in mfw is believed at once", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		expect(await f.svc.tasks.remove(run.taskId, "owner")).toBe(true);
		expect((await f.job(run.runId))?.error).toBe(cancelSentence("deleted"));
		expect(await f.svc.tasks.approvalTask(run.taskId)).toBeNull();
	}, 90_000);

	test("loading while tasks/ is missing starts no settle clock until tasks/ is back", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const time = clock();
		const tasks = join(f.root, "tasks");
		await rm(tasks, { recursive: true });
		(
			f.svc.tasks.store as unknown as { index: Map<string, unknown> }
		).index.clear();
		await f.svc.tasks.load();
		time.pass(CARD_SETTLE_MS * 2);
		await mkdir(tasks, { recursive: true });
		expect(await f.svc.tasks.refresh()).toEqual([]);
		expect(existsSync(sidecar(run.taskId))).toBe(true);
		expect(await jobState(run.runId)).toBe("queued");
		expect(await f.eventsOfType("task.deleted")).toHaveLength(0);
		time.pass(CARD_SETTLE_MS);
		await f.svc.tasks.refresh();
		expect(existsSync(sidecar(run.taskId))).toBe(false);
		await f.setMainRed(false);
		await f.drain();
		expect((await f.job(run.runId))?.error).toBe(cancelSentence("deleted"));
	}, 90_000);

	test("one deleted while mfw was down is believed after the settle time", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const dir = dirname(cardPath(run.taskId));
		await f.restart(() => rm(dir, { recursive: true }));
		const time = clock();
		await expect(f.svc.tasks.approvalTask(run.taskId)).rejects.toThrow(
			"card cannot be read just now",
		);
		time.pass(CARD_SETTLE_MS);
		await f.svc.tasks.refresh();
		expect(await f.svc.tasks.approvalTask(run.taskId)).toBeNull();
		expect(existsSync(sidecar(run.taskId))).toBe(false);
		await f.setMainRed(false);
		await f.drain();
		expect((await f.job(run.runId))?.error).toBe(cancelSentence("deleted"));
	}, 90_000);
});

describe("a card that cannot be read for a moment", () => {
	/** The card's folder closed to reading: the card cannot be read, and its
	 *  own file is not touched. */
	async function unread(taskId: string): Promise<() => Promise<void>> {
		const dir = dirname(cardPath(taskId));
		await chmod(dir, 0o000);
		return () => chmod(dir, 0o755);
	}

	test("a read that fails ends nothing", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const readable = await unread(run.taskId);
		await f.setMainRed(false);
		await f.drain();
		expect(await jobState(run.runId)).toBe("queued");
		await readable();
		await lands(run);
	}, 90_000);

	test("one that stays so is cancelled for that reason", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const time = clock();
		const readable = await unread(run.taskId);
		try {
			await f.setMainRed(false);
			await f.drain();
			time.pass(CARD_SETTLE_MS - 1);
			await f.drain();
			expect(await jobState(run.runId)).toBe("queued");
			time.pass(1);
			await f.drain();
			expect((await f.job(run.runId))?.error).toBe(
				cancelSentence("card_unreadable"),
			);
		} finally {
			await readable();
		}
	}, 90_000);

	test("one the board has shown broken all that time is said as broken", async () => {
		f = await lifecycleFixture();
		const task = await f.svc.tasks.create({ title: "broken" });
		const time = clock();
		const path = cardPath(task.id);
		const text = await readFile(path, "utf8");
		const broken = text.replace(/^---\n/, "---\n: [\n");
		await writeFile(path, broken);
		await f.svc.tasks.refresh();
		time.pass(CARD_SETTLE_MS);
		await expect(f.svc.tasks.approvalTask(task.id)).rejects.toThrow(
			"Repair the task file on disk",
		);
		// Repaired and broken again: the time starts over.
		await writeFile(path, text);
		await f.svc.tasks.refresh();
		await writeFile(path, broken);
		await expect(f.svc.tasks.approvalTask(task.id)).rejects.toThrow(
			"card cannot be read just now",
		);
	}, 90_000);

	test("reading again starts the time over", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const time = clock();
		const unsettled = () =>
			expect(f.svc.tasks.approvalTask(run.taskId)).rejects.toThrow(
				"card cannot be read just now",
			);
		let readable = await unread(run.taskId);
		await unsettled();
		time.pass(CARD_SETTLE_MS - 1);
		await readable();
		expect(await f.svc.tasks.approvalTask(run.taskId)).not.toBeNull();
		readable = await unread(run.taskId);
		time.pass(CARD_SETTLE_MS - 1);
		await unsettled();
		await readable();
	}, 90_000);

	test("nor does a time another branch was checked out count as unreadable", async () => {
		f = await lifecycleFixture();
		const run = await waiting();
		const time = clock();
		await gitOk(["checkout", "-q", "-b", "side"], f.root);
		let readable = await unread(run.taskId);
		await expect(f.svc.tasks.approvalTask(run.taskId)).rejects.toThrow(
			"card cannot be read just now",
		);
		time.pass(CARD_SETTLE_MS);
		await f.svc.supervisor.pass();
		await readable();
		await gitOk(["checkout", "-q", "main"], f.root);
		readable = await unread(run.taskId);
		try {
			await expect(f.svc.tasks.approvalTask(run.taskId)).rejects.toThrow(
				"card cannot be read just now",
			);
		} finally {
			await readable();
		}
	}, 90_000);
});

describe("a landing git refuses once, right after a park", () => {
	test("is tried again at once", async () => {
		f = await lifecycleFixture();
		const run = await parked();
		await f.revertOnMain(run.mine);
		expect(await f.svc.mergeQueue.retryParked()).toBe(1);
		// Another git holds the checkout for that moment: mfw's own board commit
		// runs right after the retry pass.
		const lock = join(f.root, ".git", "index.lock");
		const queue = f.svc.mergeQueue as unknown as {
			moveBranch: (...args: unknown[]) => Promise<unknown>;
		};
		const move = queue.moveBranch.bind(queue);
		let once = true;
		queue.moveBranch = async (...args) => {
			if (!once) return move(...args);
			once = false;
			await writeFile(lock, "");
			try {
				return await move(...args);
			} finally {
				await rm(lock);
			}
		};
		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
		expect(await f.svc.mergeQueue.tick()).toBe("merged");
		expect(await f.onMain(run.tip)).toBe(true);
	}, 90_000);
});
