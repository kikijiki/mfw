import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
	openProjectDb,
	type ProjectDbHandle,
	WriteInsideTransactionError,
} from "../src/client.ts";
import { engineKv } from "../src/schema.ts";

/**
 * A project database has one writer. A write that does not name the queue still
 * takes its turn in it: libSQL's local calls block the thread, so a write met
 * by an open transaction would hold up the very code that has to end it, and
 * fail with SQLITE_BUSY once the busy timeout ran out.
 */

let dir: string;
let handle: ProjectDbHandle;

const open = async () => {
	dir = await mkdtemp(join(tmpdir(), "mfw-writer-"));
	handle = await openProjectDb(dir);
};
afterEach(async () => {
	handle.close();
	await rm(dir, { recursive: true, force: true });
});

const row = (key: string, n: number) => ({
	key,
	value: { n },
	updatedAt: new Date(),
});

const read = async (key: string) => {
	const [found] = await handle.db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, key));
	return found?.value ?? null;
};

/** A transaction that has written and stays open until `release` is called. */
function held(
	start: (fn: Parameters<ProjectDbHandle["withTx"]>[0]) => unknown,
) {
	const wrote = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const done = start(async (tx) => {
		await tx.insert(engineKv).values(row("held", 1));
		wrote.resolve();
		await gate.promise;
	}) as Promise<unknown>;
	return { wrote: wrote.promise, release: gate.resolve, done };
}

describe("one writer per project database", () => {
	for (const [name, start] of [
		["withTx", (fn: never) => handle.withTx(fn)],
		["db.transaction", (fn: never) => handle.db.transaction(fn)],
	] as const) {
		test(`a plain write waits while a ${name} transaction is open`, async () => {
			await open();
			const tx = held(start as never);
			await tx.wrote;
			const insert = handle.db.insert(engineKv).values(row("plain", 2));
			const plain = Promise.resolve(insert).then(() => "written");
			setTimeout(() => tx.release(), 50);
			expect(await plain).toBe("written");
			await tx.done;
			expect(await read("held")).toEqual({ n: 1 });
			expect(await read("plain")).toEqual({ n: 2 });
		}, 20_000);
	}

	test("updates, deletes and batches wait their turn too", async () => {
		await open();
		await handle.db.insert(engineKv).values(row("a", 1));
		await handle.db.insert(engineKv).values(row("b", 1));
		const tx = held((fn) => handle.withTx(fn));
		await tx.wrote;
		const writes = Promise.all([
			handle.db
				.update(engineKv)
				.set({ value: { n: 9 } })
				.where(eq(engineKv.key, "a")),
			handle.db.delete(engineKv).where(eq(engineKv.key, "b")),
			handle.db.batch([handle.db.insert(engineKv).values(row("c", 3))]),
		]);
		setTimeout(() => tx.release(), 50);
		await writes;
		await tx.done;
		expect([await read("a"), await read("b"), await read("c")]).toEqual([
			{ n: 9 },
			null,
			{ n: 3 },
		]);
	}, 20_000);

	test("a read does not wait for an open transaction", async () => {
		await open();
		const tx = held((fn) => handle.withTx(fn));
		await tx.wrote;
		// Not yet committed, so the reader sees nothing, and sees it at once.
		expect(await read("held")).toBeNull();
		tx.release();
		await tx.done;
	}, 20_000);

	test("work a transaction left behind queues like any other", async () => {
		await open();
		const later = Promise.withResolvers<void>();
		let stray: Promise<unknown> = Promise.resolve();
		await handle.withTx(async () => {
			stray = later.promise.then(() =>
				handle.db.insert(engineKv).values(row("stray", 4)),
			);
		});
		const tx = held((fn) => handle.withTx(fn));
		await tx.wrote;
		later.resolve();
		setTimeout(() => tx.release(), 50);
		await stray;
		await tx.done;
		expect(await read("stray")).toEqual({ n: 4 });
	}, 20_000);

	test("a failed write does not block the ones behind it", async () => {
		await open();
		await handle.db.insert(engineKv).values(row("dup", 1));
		const failing = handle.db.insert(engineKv).values(row("dup", 2));
		const next = handle.db.insert(engineKv).values(row("after", 3));
		await expect(Promise.resolve(failing)).rejects.toThrow();
		await next;
		expect(await read("after")).toEqual({ n: 3 });
	});
});

/**
 * Code inside a transaction holds the writer's turn. A write it makes beside
 * the transaction would wait for that turn, which ends only when it returns:
 * every later write would wait behind it. It is refused at once instead.
 */
describe("a write beside the transaction it is made in", () => {
	const WAYS: [string, (n: number) => unknown][] = [
		["through db", (n) => handle.db.insert(engineKv).values(row(`n${n}`, n))],
		["through withTx", (n) => handle.withTx(async () => n)],
		["through db.transaction", (n) => handle.db.transaction(async () => n)],
		[
			"through a batch",
			(n) =>
				handle.db.batch([handle.db.insert(engineKv).values(row(`b${n}`, n))]),
		],
		[
			"as a WITH query",
			() =>
				handle.client.execute(
					"WITH k AS (SELECT 'w' AS key) INSERT INTO engine_kv (key, value, updated_at) SELECT key, '{}', 0 FROM k",
				),
		],
	];
	const OUTERS = [
		[
			"a bare db.transaction",
			(fn: () => Promise<void>) => handle.db.transaction(fn),
		],
		["withTx", (fn: () => Promise<void>) => handle.withTx(fn)],
	] as const;

	for (const [outer, start] of OUTERS)
		for (const [name, write] of WAYS)
			test(`${name}, inside ${outer}: refused at once, and later writes go on`, async () => {
				await open();
				const began = Date.now();
				const inside = start(async () => {
					await write(1);
				});
				// Drizzle wraps a refused query: the refusal is its cause.
				const refused = await Promise.resolve(inside).then(
					() => null,
					(e: Error) => e,
				);
				expect([refused, refused?.cause]).toContainEqual(
					expect.any(WriteInsideTransactionError),
				);
				expect(Date.now() - began).toBeLessThan(2_000);
				await handle.db.insert(engineKv).values(row("later", 2));
				await handle.withTx(async (tx) => {
					await tx.insert(engineKv).values(row("later-tx", 3));
				});
				expect(await read("later-tx")).toEqual({ n: 3 });
			}, 4_000);

	test("a WITH query that only reads is a read: it waits for nobody", async () => {
		await open();
		await handle.db.transaction(async (tx) => {
			await tx.insert(engineKv).values(row("held", 1));
			const out = await handle.client.execute(
				"WITH k AS (SELECT 1 AS n) SELECT n FROM k",
			);
			expect(Number(out.rows[0]?.n)).toBe(1);
		});
		expect(await read("held")).toEqual({ n: 1 });
	}, 4_000);

	test("the transaction's own writes and a nested one on it are unaffected", async () => {
		await open();
		await handle.db.transaction(async (tx) => {
			await tx.insert(engineKv).values(row("outer", 1));
			await tx.transaction(async (inner) => {
				await inner.insert(engineKv).values(row("inner", 2));
			});
		});
		expect(await read("inner")).toEqual({ n: 2 });
	}, 4_000);
});
