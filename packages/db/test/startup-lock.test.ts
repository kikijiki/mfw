/**
 * Another process may have a project's database for a moment while mfw opens
 * it: a writer's last close holds it so while it puts the write-ahead log back.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDbAt } from "../src/client.ts";
import {
	databaseAt,
	type HeldDatabase,
	holdDatabase,
} from "./support/other-process.ts";

/** How long the other process keeps the file in the tests that outwait it. */
const HELD_MS = 1_000;

// Each test starts other processes, and some sit out the whole five seconds.
setDefaultTimeout(30_000);

let dir: string;
let held: HeldDatabase | null = null;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "mfw-startup-lock-"));
});

afterEach(async () => {
	await held?.release();
	held = null;
	await rm(dir, { recursive: true, force: true });
});

describe("opening a database another process has for a moment", () => {
	test("waits for it, the first statement included", async () => {
		const path = join(dir, "mfw.db");
		await databaseAt(path);
		held = await holdDatabase(path, HELD_MS);
		const started = performance.now();
		const handle = await openDbAt(path);
		const took = performance.now() - started;
		try {
			const mode = await handle.client.execute("PRAGMA journal_mode");
			expect(String(mode.rows[0]?.journal_mode)).toBe("wal");
		} finally {
			handle.close();
		}
		// It really was held when the open began. That it opened at all says the
		// wait ended in time.
		expect(took).toBeGreaterThan(HELD_MS / 4);
	});

	test("waits for a write to one not yet in write-ahead mode, which the busy timeout alone does not", async () => {
		const path = join(dir, "mfw.db");
		held = await holdDatabase(path, HELD_MS, "writing-before-wal");
		const started = performance.now();
		const handle = await openDbAt(path);
		const took = performance.now() - started;
		try {
			const mode = await handle.client.execute("PRAGMA journal_mode");
			expect(String(mode.rows[0]?.journal_mode)).toBe("wal");
		} finally {
			handle.close();
		}
		expect(took).toBeGreaterThan(HELD_MS / 4);
	});

	for (const how of ["all", "writing-before-wal"] as const) {
		test(`gives up after a bounded wait when it is kept (${how})`, async () => {
			const path = join(dir, "mfw.db");
			if (how === "all") await databaseAt(path);
			held = await holdDatabase(path, 120_000, how);
			const started = performance.now();
			// A word, not the handle: a failure would print the whole of it.
			const opening = openDbAt(path).then((handle) => {
				handle.close();
				return "opened";
			});
			await expect(opening).rejects.toThrow("SQLITE_BUSY");
			const took = performance.now() - started;
			expect(took).toBeGreaterThan(4000);
			expect(took).toBeLessThan(9000);
		});
	}
});
