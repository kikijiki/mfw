import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { eq, type SQL, sql } from "drizzle-orm";
import { withRealSqliteSync } from "../../daemon/test/support/real-sqlite-sync.ts";
import {
	openProjectDb,
	type ProjectDbHandle,
	pooledTransactions,
} from "../src/client.ts";
import { engineKv, mergeJobs } from "../src/schema.ts";

/**
 * Another connection holds the database's write lock, as the sandboxed
 * launcher or a second process does. The server's own write waits for it
 * without holding up its thread, says the truth when the wait runs out, and
 * its connection commits afterwards. The holder is a second connection of the
 * same SQLite library in this process, so its lock really holds out ours, and
 * can be let go by a timer because the waiting does not block the thread.
 */

// One test sits out the whole wait.
setDefaultTimeout(30_000);

let dir: string;
let handle: ProjectDbHandle;
const holders: ReturnType<typeof createClient>[] = [];

afterEach(async () => {
	for (const h of holders.splice(0)) h.close();
	handle.close();
	await rm(dir, { recursive: true, force: true });
});

async function open() {
	dir = await mkdtemp(join(tmpdir(), "mfw-busy-"));
	handle = await openProjectDb(dir);
}

/** A second connection with an open write transaction. */
async function holder() {
	const other = createClient({ url: `file:${join(dir, "mfw.db")}` });
	holders.push(other);
	await other.execute("BEGIN IMMEDIATE");
	return {
		release: async () => {
			await other.execute("ROLLBACK");
		},
	};
}

const row = (key: string) => ({
	key,
	value: { ok: true },
	updatedAt: new Date(),
});
const read = async (key: string) =>
	(await handle.db.select().from(engineKv).where(eq(engineKv.key, key)))[0]
		?.value ?? null;

/** The longest the thread went without running a timer. */
function watchThread() {
	let last = performance.now();
	let longest = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		longest = Math.max(longest, now - last);
		last = now;
	}, 10);
	return () => {
		clearInterval(timer);
		return Math.max(longest, performance.now() - last);
	};
}

describe("a write beside another connection's write lock", () => {
	test("a transaction waits for it, the thread goes on, and it commits", async () => {
		await open();
		const other = await holder();
		const stop = watchThread();
		setTimeout(() => void other.release(), 400);
		const started = performance.now();
		await handle.withTx((tx) => tx.insert(engineKv).values(row("tx")));
		const stalled = stop();
		expect(performance.now() - started).toBeGreaterThan(300);
		expect(stalled).toBeLessThan(250);
		expect(await read("tx")).toEqual({ ok: true });
		// And the connection is still good for the next.
		await handle.withTx((tx) => tx.insert(engineKv).values(row("tx2")));
		expect(await read("tx2")).toEqual({ ok: true });
	});

	test("a write outside a transaction does the same", async () => {
		await open();
		const other = await holder();
		const stop = watchThread();
		setTimeout(() => void other.release(), 400);
		await handle.db.insert(engineKv).values(row("plain"));
		expect(stop()).toBeLessThan(250);
		expect(await read("plain")).toEqual({ ok: true });
		await handle.db.insert(engineKv).values(row("plain2"));
		expect(await read("plain2")).toEqual({ ok: true });
	});

	test("one held past the wait fails as busy, and the connection commits after", async () => {
		await open();
		const other = await holder();
		const stop = watchThread();
		const started = performance.now();
		const failed = await handle
			.withTx((tx) => tx.insert(engineKv).values(row("never")))
			.then(
				() => null,
				(error: unknown) => error as { code?: string; message: string },
			);
		const stalled = stop();
		// The truth: busy, after the wait, with the thread free throughout.
		expect(failed?.code ?? failed?.message).toMatch(/SQLITE_BUSY|locked/);
		expect(performance.now() - started).toBeGreaterThan(4_500);
		expect(stalled).toBeLessThan(500);
		await other.release();
		await handle.withTx((tx) => tx.insert(engineKv).values(row("after")));
		expect(await read("after")).toEqual({ ok: true });
		expect(await read("never")).toBeNull();
		await handle.db.insert(engineKv).values(row("after-plain"));
		expect(await read("after-plain")).toEqual({ ok: true });
	});
});

/** The pragmas of the connection `run` reads on, foreign keys above all. */
async function pragmas(run: (query: SQL) => Promise<unknown[]>) {
	const one = async (query: SQL) =>
		Object.values((await run(query))[0] as Record<string, unknown>)[0];
	return {
		foreignKeys: await one(sql`PRAGMA foreign_keys`),
		synchronous: await one(sql`PRAGMA synchronous`),
		busyTimeout: await one(sql`PRAGMA busy_timeout`),
	};
}
const SET = { foreignKeys: 1, synchronous: 1, busyTimeout: 5000 };

/** A merge job of a run that is not there: only foreign keys refuse it. */
const orphan = () => ({
	runId: "01NOSUCHRUN000000000000000",
	branch: "b",
	targetBranch: "main",
	enqueuedAt: new Date(),
	updatedAt: new Date(),
});

describe("a connection replaced after it met a lock", () => {
	// The test preload turns fsync off, which would change what is read.
	const real = (name: string, body: () => Promise<void>) =>
		test(name, () => withRealSqliteSync(body));

	real("a transaction's has every pragma again", async () => {
		await open();
		const other = await holder();
		setTimeout(() => void other.release(), 400);
		let seen: unknown;
		const refused = handle.withTx(async (tx) => {
			seen = await pragmas((query) => tx.all(query));
			await tx.insert(mergeJobs).values(orphan());
		});
		await expect(refused).rejects.toThrow(/merge_jobs/);
		expect(seen).toEqual(SET);
		expect(await handle.db.select().from(mergeJobs)).toEqual([]);
	});

	real("the main one has every pragma again", async () => {
		await open();
		const other = await holder();
		setTimeout(() => void other.release(), 400);
		await handle.db.insert(engineKv).values(row("waited"));
		expect(await pragmas((query) => handle.db.all(query))).toEqual(SET);
		await expect(
			(async () => handle.db.insert(mergeJobs).values(orphan()))(),
		).rejects.toThrow(/merge_jobs/);
		expect(await handle.db.select().from(mergeJobs)).toEqual([]);
	});
});

describe("a pooled transaction whose begin met a lock, without the longer wait", () => {
	test("does not go back to the pool to fail the next commit", async () => {
		await open();
		const url = `file:${join(dir, "mfw.db")}`;
		const options = {
			open: () => createClient({ url }),
			pragmas: "PRAGMA busy_timeout=50;",
		};
		const pooled = pooledTransactions(createClient({ url }), options);
		await pooled.executeMultiple("CREATE TABLE pooled (n integer)");
		const other = await holder();
		await expect(pooled.transaction("write")).rejects.toThrow(/locked|busy/i);
		await other.release();
		for (const n of [1, 2]) {
			const tx = await pooled.transaction("write");
			await tx.execute({ sql: "INSERT INTO pooled VALUES (?)", args: [n] });
			await tx.commit();
		}
		expect((await pooled.execute("SELECT n FROM pooled")).rows).toHaveLength(2);
		pooled.close();
	});
});

describe("how often a held lock is asked for again", () => {
	test("often enough to meet a writer that lets go only for a moment", async () => {
		await open();
		const url = `file:${join(dir, "mfw.db")}`;
		let asked = 0;
		const pooled = pooledTransactions(createClient({ url }), {
			open: () => createClient({ url }),
			pragmas: "PRAGMA busy_timeout=1000;",
			lockWaitMs: 1_000,
			// Run for the first connection and for each that replaces it.
			beforeConnect: () => {
				asked++;
			},
		});
		const other = await holder();
		const stop = watchThread();
		const started = performance.now();
		await expect(pooled.transaction("write")).rejects.toThrow(/locked|busy/i);
		expect(performance.now() - started).toBeGreaterThan(900);
		expect(stop()).toBeLessThan(250);
		await other.release();
		pooled.close();
		// Pauses growing to a quarter second would make it about nine.
		expect(asked).toBeGreaterThan(30);
	});
});

describe("the pauses between asks for a held lock", () => {
	test("are of uneven length, so they fall into step with no writer's rhythm", async () => {
		await open();
		const url = `file:${join(dir, "mfw.db")}`;
		const pooled = pooledTransactions(createClient({ url }), {
			open: () => createClient({ url }),
			pragmas: "PRAGMA busy_timeout=500;",
			lockWaitMs: 500,
		});
		const other = await holder();
		const pauses: number[] = [];
		const real = globalThis.setTimeout;
		globalThis.setTimeout = ((run: () => void, ms?: number) => {
			pauses.push(ms ?? 0);
			return real(run, ms);
		}) as typeof setTimeout;
		try {
			await expect(pooled.transaction("write")).rejects.toThrow(/locked|busy/i);
		} finally {
			globalThis.setTimeout = real;
			await other.release();
			pooled.close();
		}
		// Past the first, growing ones: all of the longest length, but uneven.
		const settled = pauses.slice(3);
		expect(settled.length).toBeGreaterThan(20);
		expect(Math.min(...settled)).toBeGreaterThanOrEqual(2.5);
		expect(Math.max(...settled)).toBeLessThanOrEqual(5);
		expect(new Set(settled).size).toBeGreaterThan(settled.length / 2);
	});
});
