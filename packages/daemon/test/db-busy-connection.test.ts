/**
 * After any write that met another connection's lock, the auth and RunPod
 * account stores go on a clean connection: later writes commit, with every
 * connection pragma in force again, foreign keys above all. A lease renewal
 * that fails is said.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, createClient } from "@libsql/client";
import { openAuthDb } from "../src/auth/store.ts";
import {
	type RunPodAccountStore,
	type RunPodAccountStoreOptions,
	RunPodAccountStore as Store,
} from "../src/runpod-account-store.ts";
import { withRealSqliteSync } from "./support/real-sqlite-sync.ts";

// Each lock is sat out for the whole five-second wait.
setDefaultTimeout(60_000);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function temp() {
	const dir = await mkdtemp(join(tmpdir(), "mfw-busy-conn-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/** The same SQLite library as the store's, so its lock holds the store out. */
function other(path: string): Client {
	const client = createClient({ url: `file:${path}` });
	cleanups.push(() => client.close());
	return client;
}

async function lock(path: string) {
	const client = other(path);
	await client.execute("BEGIN IMMEDIATE");
	return async () => {
		await client.execute("ROLLBACK");
	};
}

const pragma = async (client: Client, name: string) =>
	Object.values((await client.execute(`PRAGMA ${name}`)).rows[0] ?? {})[0];

describe("the auth store after a write that met a lock", () => {
	async function open() {
		const path = join(await temp(), "auth.db");
		const db = await openAuthDb(path);
		cleanups.push(() => db.close());
		return { path, client: db.client };
	}
	const failure = (scope: string) => ({
		sql: "INSERT INTO auth_throttle (scope, failures, locked_until, last_failure_at) VALUES (?, 1, 0, 0)",
		args: [scope],
	});
	const scopes = async (client: Client) =>
		(
			await client.execute("SELECT scope FROM auth_throttle ORDER BY scope")
		).rows.map((r) => r.scope);
	const orphan = (client: Client) =>
		client.execute(
			"INSERT INTO auth_sessions (id, token_hash, principal_id, created_at, last_seen_at, expires_at) VALUES ('s', 'h', 'nobody', 0, 0, 0)",
		);

	test.each([
		["a batch", (c: Client) => c.batch([failure("held")], "write")],
		["a single statement", (c: Client) => c.execute(failure("held"))],
		["a script", (c: Client) => c.executeMultiple("DELETE FROM auth_throttle")],
		["a transaction", (c: Client) => c.transaction("write")],
	] as const)("%s: says so, and the next writes commit", async (_what, write) => {
		const { path, client } = await open();
		const release = await lock(path);
		await expect(write(client) as Promise<unknown>).rejects.toThrow(
			/locked|busy/i,
		);
		await release();
		await client.batch([failure("one")], "write");
		await client.batch([failure("two")], "write");
		const tx = await client.transaction("write");
		await tx.execute(failure("three"));
		await tx.commit();
		// What another connection reads is what was committed.
		expect(await scopes(other(path))).toEqual(["one", "three", "two"]);
		expect(await pragma(client, "foreign_keys")).toBe(1);
		expect(await pragma(client, "busy_timeout")).toBe(5000);
		await expect(orphan(client)).rejects.toThrow(/FOREIGN KEY/i);
	});
});

describe("the RunPod account store after a write that met a lock", () => {
	/** With the store's real settings: the test preload turns fsync off. */
	const real = (name: string, body: () => Promise<void>) =>
		test(name, () => withRealSqliteSync(body));
	async function open(options?: RunPodAccountStoreOptions) {
		const store = await Store.open(await temp(), "acct", options);
		cleanups.push(() => store.close());
		return store;
	}
	const client = (store: RunPodAccountStore) =>
		(store as unknown as { client: Client }).client;

	/** Later writes commit, and the pragmas are as when the store was opened. */
	async function sound(store: RunPodAccountStore) {
		await store.audit({ kind: "one" });
		await store.audit({ kind: "two" });
		await store.withMutationLock(() => store.audit({ kind: "three" }));
		const read = await other(store.path).execute(
			"SELECT kind FROM audit ORDER BY id",
		);
		expect(read.rows.map((r) => r.kind)).toEqual(["one", "two", "three"]);
		expect(await pragma(client(store), "foreign_keys")).toBe(1);
		expect(await pragma(client(store), "synchronous")).toBe(2);
		expect(await pragma(client(store), "busy_timeout")).toBe(5000);
		await expect(
			store.recordOperationIntent({
				operationId: "op",
				leaseRef: "no-such-lease",
				kind: "create",
				request: {},
			}),
		).rejects.toThrow(/FOREIGN KEY/i);
	}

	real("taking the mutation lock", async () => {
		const store = await open();
		const release = await lock(store.path);
		let ran = false;
		await expect(
			store.withMutationLock(async () => {
				ran = true;
			}),
		).rejects.toThrow(/locked|busy/i);
		expect(ran).toBe(false);
		await release();
		await sound(store);
	});

	real("giving the mutation lock back", async () => {
		const store = await open();
		let release = async () => {};
		await store.withMutationLock(async () => {
			release = await lock(store.path);
		});
		await release();
		// The lease that could not be given back is still on record.
		await other(store.path).execute(
			"UPDATE mutation_lock SET token = NULL, expires_at = 0",
		);
		await sound(store);
	});

	real("a begin", async () => {
		const store = await open();
		const release = await lock(store.path);
		await expect(store.audit({ kind: "held" })).rejects.toThrow(/locked|busy/i);
		await release();
		await sound(store);
	});

	real("renewing the mutation lock, which is said", async () => {
		const said: { lapsed: boolean; error: unknown }[] = [];
		const store = await open({
			lockMs: 1_200,
			onLockTrouble: (trouble) => said.push(trouble),
		});
		await store.withMutationLock(async () => {
			const release = await lock(store.path);
			// The renewal due meanwhile sits out its wait and fails.
			await Bun.sleep(400);
			await release();
			await Bun.sleep(50);
		});
		expect(said.length).toBeGreaterThan(0);
		expect(String((said[0]?.error as Error).message)).toMatch(/locked|busy/i);
		// It sat past the whole lease: another process could have taken it.
		expect(said[0]?.lapsed).toBe(true);
		await sound(store);
	});

	real(
		"a lock that someone else has taken over is said to be lost",
		async () => {
			const said: { lapsed: boolean }[] = [];
			const store = await open({
				lockMs: 200,
				onLockTrouble: (trouble) => said.push(trouble),
			});
			await store.withMutationLock(async () => {
				await other(store.path).execute(
					"UPDATE mutation_lock SET token = 'theirs'",
				);
				await Bun.sleep(150);
			});
			expect(said[0]?.lapsed).toBe(true);
		},
	);

	real("a lock renewed in time says nothing", async () => {
		const said: unknown[] = [];
		const store = await open({
			lockMs: 200,
			onLockTrouble: (trouble) => said.push(trouble),
		});
		await store.withMutationLock(() => Bun.sleep(300));
		expect(said).toEqual([]);
	});
});
