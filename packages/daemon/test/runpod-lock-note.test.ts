/**
 * A RunPod mutation lease that runs out because it cannot be renewed is the
 * owner's to see: one note on the desk, there until the lease renews again.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { rm } from "node:fs/promises";
import { createClient } from "@libsql/client";
import { openProjectDb } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { collectHostNotes } from "../src/host-notes.ts";
import { InboxService } from "../src/inbox.ts";
import { projectBinding } from "../src/project-binding.ts";
import type { RunPodPod } from "../src/runpod-client.ts";
import { makeTasks } from "./fixtures/board.ts";
import {
	accountFixture,
	FakeRunPodProvider,
} from "./fixtures/runpod-account.ts";

// The renewal that meets the lock sits out the whole five-second wait.
setDefaultTimeout(60_000);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A listing during which something may happen to the account database. */
class Slow extends FakeRunPodProvider {
	during: (() => Promise<void>) | null = null;
	override async listPods(): Promise<RunPodPod[]> {
		const during = this.during;
		this.during = null;
		await during?.();
		return super.listPods();
	}
}

async function fixture() {
	const provider = new Slow();
	const { account, home } = await accountFixture(provider, {
		mutationLockMs: 1_200,
	});
	cleanups.push(async () => {
		await account.stop();
		await rm(home, { recursive: true, force: true });
	});
	const desk = `${home}/desk`;
	const handle = await openProjectDb(`${desk}/.mfw`);
	cleanups.push(() => handle.close());
	const tasks = await makeTasks(handle, new EventBus(), `${desk}/.mfw`);
	const inbox = new InboxService({
		handle,
		project: "demo",
		tasks,
		hostNotes: () =>
			collectHostNotes({
				binding: projectBinding("11111111-1111-4111-8111-111111111111", desk),
				leases: [],
				unownedPods: async () => [],
				lockTrouble: () => account.lockTrouble(),
			}),
	});
	const notes = async () =>
		(await inbox.list()).filter((i) =>
			i.id.startsWith("host_grant:runpod_lock"),
		);
	await account.reconcile("first");
	/** The account database is held while the next listing runs, past the lease. */
	const holdDuringListing = async () => {
		const path = (await account.status()).dbPath;
		provider.during = async () => {
			const other = createClient({ url: `file:${path}` });
			await other.execute("BEGIN IMMEDIATE");
			// The renewal due meanwhile waits for the lock, in vain.
			await Bun.sleep(400);
			await other.execute("ROLLBACK");
			other.close();
		};
	};
	return { account, inbox, notes, holdDuringListing };
}

describe("a RunPod mutation lease that is not renewed", () => {
	test("is one note on the desk, which goes once a lease renews", async () => {
		const f = await fixture();
		expect(await f.notes()).toEqual([]);
		await f.holdDuringListing();
		await f.account.reconcile("held").catch(() => {});
		const [note, ...more] = await f.notes();
		expect(more).toEqual([]);
		expect(note).toMatchObject({ severity: "critical", attention: "act" });
		expect(note?.card?.title).toBe("mfw lost its lock on the RunPod account");
		expect(note?.detail).toContain("has not been renewed since");
		// The time as a person reads one.
		const lost = new Date(f.account.lockTrouble()?.since ?? 0).toISOString();
		expect(note?.card?.quotes).toContainEqual({
			label: "Lost since",
			text: `${lost.slice(0, 10)} ${lost.slice(11, 16)} UTC`,
			by: "record",
		});
		// A critical note: there is no putting it away, only looking.
		expect(note?.card?.options.map((x) => x.label)).toEqual([
			"Look at the Pods",
		]);

		// Lost again before it renewed: the same note, not another.
		const since = f.account.lockTrouble()?.since;
		await f.holdDuringListing();
		await f.account.reconcile("held again").catch(() => {});
		expect(f.account.lockTrouble()?.since).toBe(since as number);
		expect((await f.notes()).map((n) => n.id)).toEqual([note?.id as string]);

		// A pass whose lease is its own to the end: the note goes.
		await f.account.reconcile("sound");
		expect(f.account.lockTrouble()).toBeNull();
		expect(await f.notes()).toEqual([]);
	});
});
