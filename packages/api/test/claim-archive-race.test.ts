import { afterEach, expect, test } from "bun:test";
import {
	type LifecycleFixture,
	lifecycleFixture,
} from "./merge-lifecycle-fixture.ts";

/**
 * A run's claim of a task against an archive of it, made to overlap where it
 * matters. A claim is written under the claim lock and the board's index only
 * after it, so the archive, once it holds the lock, reads the card again. The
 * claim is held between the two: on disk, the lock free, the index not told.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

/** The board store's turning of a card it read into its record. */
type Reading = { toRecord(doc: unknown): Promise<unknown> };

const ARCHIVES = {
	"the owner": (id: string) => f.svc.tasks.move(id, "archived", "human"),
	"the lead": (id: string) =>
		f.svc.tasks.setStatusByBrain(id, "archived", {
			reason: "race",
			actionId: "race",
		}),
};

for (const [who, archive] of Object.entries(ARCHIVES))
	test(`an archive by ${who} is refused by a claim the index has not learnt of yet`, async () => {
		f = await lifecycleFixture();
		const task = await f.svc.tasks.create(
			{ title: "race", status: "ready" },
			{ by: "owner" },
		);
		const run = await f.svc.registry.create({
			kind: "task",
			taskId: task.id,
			label: "r",
			model: "sonnet",
			cwd: f.root,
		});
		const store = f.svc.tasks.store as unknown as Reading;
		const read = store.toRecord.bind(store);
		const written = Promise.withResolvers<void>();
		const told = Promise.withResolvers<void>();
		// The first card read after this is the claim's own, once it has written.
		store.toRecord = async (doc) => {
			store.toRecord = read;
			written.resolve();
			await told.promise;
			return read(doc);
		};
		const claim = f.svc.tasks.tryClaim(task.id, run.id, 60_000);
		await written.promise;
		expect(f.svc.tasks.store.get(task.id)?.status).toBe("ready");
		const put = await archive(task.id).then(
			() => true,
			() => false,
		);
		told.resolve();
		expect([await claim, put]).toEqual([true, false]);
		expect(await f.svc.tasks.get(task.id)).toMatchObject({
			status: "in_progress",
			claimedByRunId: run.id,
		});
	}, 60_000);
