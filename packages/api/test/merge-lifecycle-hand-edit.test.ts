import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { ulid } from "@mfw/db/ids";
import { causeOfSentence } from "../../daemon/src/merge-approval.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * A card edited outside the daemon withdraws the approval, however it reads by
 * the time the daemon looks: the old approval never lands. The edits are made
 * by the real `mfwb` CLI or by writing the file, as an owner would.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const approve = (id: string) => f.approve(id);

/** An approval waiting on a red main, so the queue cannot land it yet. */
async function approvedAndWaiting(): Promise<SeededRun> {
	const run = await f.seedReview();
	await f.setMainRed(true);
	await approve(run.taskId);
	return run;
}

const away = (id: string) => {
	f.mfwb("update", id, "status=ready");
	f.mfwb("update", id, "status=review");
};

const cardPath = async (id: string): Promise<string> => {
	const shown = JSON.parse(f.mfwb("--json", "show", id)) as { path: string };
	return shown.path.startsWith("/") ? shown.path : `${f.root}/${shown.path}`;
};

async function expectCancelledNothingLands(run: SeededRun) {
	await f.setMainRed(false);
	const head = await f.mainHead();
	await f.drain();
	await f.svc.mergeQueue.retryParked();
	await f.drain();
	expect(await f.mainHead()).toBe(head);
	expect(await f.onMain(run.tip)).toBe(false);
	expect((await f.job(run.runId))?.state).toBe("cancelled");
	expect(await f.status(run.taskId)).not.toBe("done");
}

async function expectLands(run: SeededRun) {
	await f.setMainRed(false);
	await f.drain();
	expect((await f.job(run.runId))?.error ?? null).toBeNull();
	expect(await f.onMain(run.tip)).toBe(true);
	expect(await f.status(run.taskId)).toBe("done");
}

describe("a hand edit withdraws the approval", () => {
	test("review, ready, review between two scans", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await f.svc.tasks.refresh();
		away(run.taskId);
		await f.svc.tasks.refresh();
		await expectCancelledNothingLands(run);
		expect(causeOfSentence((await f.job(run.runId))?.error)).toBe(
			"card_changed",
		);
		expect(await f.status(run.taskId)).toBe("review");
	}, 60_000);

	test("review, ready, review with no scan at all", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		away(run.taskId);
		await expectCancelledNothingLands(run);
	}, 60_000);

	test("review, ready, review while the daemon is down", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await f.restart(() => away(run.taskId));
		await expectCancelledNothingLands(run);
	}, 60_000);

	test("an edit of the card's text while the daemon is down", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await f.restart(() => {
			f.mfwb("note", run.taskId, "hold this, I am not sure");
		});
		await expectCancelledNothingLands(run);
	}, 60_000);

	for (const restarted of [false, true]) {
		test(`moved away and restored byte for byte${restarted ? " while the daemon is down" : ""}`, async () => {
			f = await lifecycleFixture();
			const run = await approvedAndWaiting();
			const path = await cardPath(run.taskId);
			const roundTrip = async () => {
				const before = await readFile(path);
				const text = before.toString();
				const moved = text.replace(/^status: .*$/m, "status: ready");
				expect(moved).not.toBe(text);
				await writeFile(path, moved);
				await writeFile(path, before);
				expect((await readFile(path)).equals(before)).toBe(true);
			};
			if (restarted) await f.restart(roundTrip);
			else await roundTrip();
			await expectCancelledNothingLands(run);
		}, 60_000);
	}

	test("a host write after a hand edit does not bless it", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		away(run.taskId);
		await f.ok("tasks.update", {
			id: run.taskId,
			patch: { title: "renamed in the app" },
		});
		await expectCancelledNothingLands(run);
	}, 60_000);

	test("an edit during the daemon's absence cancels an automatic approval", async () => {
		f = await lifecycleFixture();
		const task = await f.svc.tasks.create(
			{ title: "auto", status: "ready" },
			{ by: "owner" },
		);
		const run = await f.seedRun(task.id);
		await f.svc.tasks.reclaimForRetry(task.id, run.runId);
		await f.svc.registry.transition(run.runId, "merging");
		await f.setMainRed(true);
		const row = await f.svc.registry.get(run.runId);
		await f.svc.mergeQueue.enqueue({
			runId: run.runId,
			taskId: task.id,
			branch: row?.branch as string,
			targetBranch: "main",
		});
		await f.restart(() => {
			f.mfwb("update", task.id, "status=ready");
			f.mfwb("update", task.id, "status=in_progress");
		});
		await expectCancelledNothingLands(run);
	}, 60_000);

	test("approving again after the edit lands the work", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		away(run.taskId);
		await f.setMainRed(false);
		await f.drain();
		await approve(run.taskId);
		await expectLands(run);
	}, 60_000);
});

describe("the daemon's own writes keep the approval", () => {
	/** Every way the host rewrites the card of a task that is waiting to land. */
	const writes: [string, (id: string) => Promise<unknown>][] = [
		[
			"the owner renames it in the app",
			(id) => f.ok("tasks.update", { id, patch: { title: "a clearer title" } }),
		],
		[
			"the description is rewritten in the app",
			(id) =>
				f.ok("tasks.update", { id, patch: { body: "now with more detail" } }),
		],
		[
			"the priority changes",
			(id) => f.ok("tasks.update", { id, patch: { priority: "high" } }),
		],
		[
			"the owner creates a child task under it",
			(id) =>
				f.svc.tasks.create(
					{ title: "child", status: "backlog", parentId: id },
					{ by: "owner" },
				),
		],
		[
			"the owner creates a child task and deletes it again",
			async (id) => {
				const child = await f.svc.tasks.create(
					{ title: "child", status: "backlog", parentId: id },
					{ by: "owner" },
				);
				await f.ok("tasks.remove", { id: child.id });
			},
		],
		["the board is rescanned", () => f.svc.tasks.refresh()],
		["the board is reloaded", () => f.svc.tasks.load()],
	];

	for (const [name, write] of writes) {
		test(name, async () => {
			f = await lifecycleFixture();
			const run = await approvedAndWaiting();
			await write(run.taskId);
			await f.svc.tasks.refresh();
			await expectLands(run);
		}, 60_000);
	}

	test("several writes, then a restart", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await f.ok("tasks.update", { id: run.taskId, patch: { title: "one" } });
		await f.ok("tasks.update", { id: run.taskId, patch: { title: "two" } });
		await f.restart();
		await expectLands(run);
	}, 60_000);

	test("writes racing the approval itself", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await Promise.all([
			approve(run.taskId),
			...["a", "b", "c", "d"].map((t) =>
				f.svc.tasks.edit(run.taskId, { title: `${t} ${ulid()}` }),
			),
		]);
		await expectLands(run);
	}, 60_000);
});
