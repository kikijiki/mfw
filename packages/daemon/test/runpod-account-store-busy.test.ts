/**
 * A write lock another connection holds makes the account store's begin fail
 * after the busy wait. That failure must be the truth (database is locked), and
 * the connection must still commit afterwards.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { RunPodAccountStore } from "../src/runpod-account-store.ts";

// One test sits out the whole five-second wait.
setDefaultTimeout(30_000);

const POLICY = {} as never;
const homes: string[] = [];
const stores: RunPodAccountStore[] = [];

afterEach(async () => {
	for (const s of stores.splice(0)) s.close();
	for (const h of homes.splice(0))
		await rm(h, { recursive: true, force: true });
});

async function open() {
	const home = await mkdtemp(join(tmpdir(), "mfw-rp-busy-"));
	homes.push(home);
	const store = await RunPodAccountStore.open(home, "acct");
	stores.push(store);
	return { store, path: store.path };
}

describe("an account database another connection holds for a moment", () => {
	test("a busy begin says so, and the next write still commits", async () => {
		const { store, path } = await open();
		// The same SQLite library as the store's: a second library in this
		// process would not share its file locks.
		const other = createClient({ url: `file:${path}` });
		await other.execute("BEGIN IMMEDIATE");
		try {
			await expect(store.initializeOperatorSettings(POLICY)).rejects.toThrow(
				/locked|busy/i,
			);
		} finally {
			await other.execute("ROLLBACK");
			other.close();
		}
		const settings = await store.initializeOperatorSettings(POLICY);
		expect(settings.version).toBe(1);
		await store.recordAccountBalanceFailure("later_write_commits");
		expect((await store.accountBalance())?.errorCode).toBe(
			"later_write_commits",
		);
	});
});
