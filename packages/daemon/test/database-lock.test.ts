/**
 * A moment's lock on a project's database must not keep its desk closed until
 * the next restart, and one that cannot be used must still say so, soon.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	put,
	removeTemps,
	temp,
} from "../../board-core/test/support/outside.ts";
import {
	databaseAt,
	type HeldDatabase,
	holdDatabase,
} from "../../db/test/support/other-process.ts";
import { boot } from "../src/boot.ts";
import {
	applyAdoption,
	type DatabaseRecords,
	readDatabaseIdentity,
} from "../src/database-binding.ts";
import { gitOk } from "../src/git.ts";
import { silentLogger } from "../src/log.ts";
import { projectBinding } from "../src/project-binding.ts";
import type { Orchestrator } from "../src/services.ts";

/** How long the other process keeps the file in the tests that outwait it. */
const HELD_MS = 1_000;
const STATED = `INSERT INTO engine_kv (key, value, updated_at) VALUES ('database_identity', '{"databaseId":"one","ref":"two"}', 0);`;

// Each test starts other processes, and one sits out the whole five seconds.
setDefaultTimeout(30_000);

const running: Orchestrator[] = [];
const holders: HeldDatabase[] = [];

afterEach(async () => {
	for (const held of holders.splice(0)) await held.release();
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await removeTemps();
});

async function hold(path: string, ms: number): Promise<void> {
	holders.push(await holdDatabase(path, ms));
}

async function timed<T>(work: () => Promise<T>): Promise<[T, number]> {
	const started = performance.now();
	const out = await work();
	return [out, performance.now() - started];
}

describe("a database another process has for a moment", () => {
	test("is waited for when its identity is read", async () => {
		const path = join(await temp("mfw-lock-"), "mfw.db");
		await databaseAt(path, STATED);
		await hold(path, HELD_MS);
		const [found, took] = await timed(() => readDatabaseIdentity(path));
		expect(found).toEqual({ databaseId: "one", ref: "two" });
		// It really was held when the read began.
		expect(took).toBeGreaterThan(HELD_MS / 4);
	});

	test("is waited for when it is read to be adopted", async () => {
		const root = await temp("mfw-lock-");
		const mfwDir = join(root, ".mfw");
		await mkdir(mfwDir);
		await databaseAt(join(mfwDir, "mfw.db"));
		const states: string[] = [];
		const unused = async () => {
			throw new Error("adoption asked the records for more than it writes");
		};
		const records: DatabaseRecords = {
			databaseRecord: unused,
			databaseHolder: unused,
			databaseMade: unused,
			putDatabaseRecord: async (record) => {
				states.push(record.state);
			},
		};
		await hold(join(mfwDir, "mfw.db"), HELD_MS);
		const [done, took] = await timed(() =>
			applyAdoption({
				mfwDir,
				binding: projectBinding("11111111-1111-4111-8111-111111111111", root),
				plan: {
					folder: mfwDir,
					databaseId: "one",
					from: null,
					filedUnder: [],
					runs: 0,
					openRuns: [],
					openRunCount: 0,
					openAdmissions: 0,
					pendingMerges: 0,
					others: [],
				},
				records,
				takeOver: async () => 0,
			}),
		);
		expect(done).toEqual({ replaced: null, moved: 0 });
		expect(states).toEqual(["stamping", "ours"]);
		expect(took).toBeGreaterThan(HELD_MS / 4);
	});
});

async function repo(): Promise<string> {
	const root = join(await temp("mfw-lock-holder-"), "repo");
	await mkdir(root);
	await gitOk(["init", "-q", "-b", "main", "."], root);
	await gitOk(["config", "user.email", "t@t"], root);
	await gitOk(["config", "user.name", "t"], root);
	await put(root, { "app.ts": "export const x = 1;\n" });
	await gitOk(["add", "-A"], root);
	await gitOk(["commit", "-qm", "init"], root);
	return root;
}

const serve = async (mfwHome: string, root: string): Promise<Orchestrator> => {
	const o = await boot({
		projects: [{ name: "app", root }],
		mfwHome,
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" as const },
	});
	running.push(o);
	return o;
};

/**
 * The open desks, by name. Never the desks themselves in an assertion: a
 * failure would print a whole running server.
 */
const openDesks = (o: Orchestrator) => o.list().map((desk) => desk.name);

/**
 * A repository this host served in an earlier run, so that it reads its
 * database again. That run is a process of its own: a handle closed in this one
 * keeps its file until it is collected, and then writes the log back over
 * whatever a test has since put there.
 */
async function servedOnce(): Promise<{ home: string; root: string }> {
	const home = await temp("mfw-lock-home-");
	const root = await repo();
	const run = Bun.spawn(
		[
			process.execPath,
			"-e",
			`const { boot } = await import(process.env.BOOT);
			const { silentLogger } = await import(process.env.LOGGER);
			const o = await boot({
				projects: [{ name: "app", root: process.env.ROOT }],
				mfwHome: process.env.SERVED_HOME,
				log: silentLogger(),
				autostart: false,
				hostLiveness: { inspect: async () => "live" },
			});
			const said = { desks: o.list().map((d) => d.name), notices: o.notices().length };
			await o.shutdown();
			console.log(JSON.stringify(said));
			process.exit(0);`,
		],
		{
			cwd: join(import.meta.dir, ".."),
			env: {
				...process.env,
				BOOT: join(import.meta.dir, "../src/boot.ts"),
				LOGGER: join(import.meta.dir, "../src/log.ts"),
				ROOT: root,
				SERVED_HOME: home,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [out, err] = await Promise.all([
		new Response(run.stdout).text(),
		new Response(run.stderr).text(),
	]);
	expect(await run.exited, err.slice(-2000)).toBe(0);
	expect(out.trim().split("\n").at(-1)).toBe(
		JSON.stringify({ desks: ["app"], notices: 0 }),
	);
	return { home, root };
}

describe("a database that cannot be used still keeps its desk closed, and says so", () => {
	test("one another process keeps: the start waits a bounded time, once", async () => {
		const { home, root } = await servedOnce();
		await hold(join(root, ".mfw", "mfw.db"), 120_000);
		const [o, took] = await timed(() => serve(home, root));
		expect(openDesks(o)).toEqual([]);
		const told = o.notices();
		expect(told.map((n) => [n.project, n.kind])).toEqual([["app", "unopened"]]);
		expect(JSON.stringify(told[0]?.quotes)).toContain("SQLITE_BUSY");
		// One wait of the connection's own five seconds, not one per statement.
		expect(took).toBeGreaterThan(4000);
		expect(took).toBeLessThan(9000);
	});

	test("one that is no database is refused with no wait", async () => {
		const { home, root } = await servedOnce();
		const path = join(root, ".mfw", "mfw.db");
		for (const end of ["-wal", "-shm"]) {
			await rm(`${path}${end}`, { force: true });
		}
		await writeFile(path, "this is not a database\n".repeat(200));
		const started = performance.now();
		await expect(readDatabaseIdentity(path)).rejects.toThrow("not a database");
		expect(performance.now() - started).toBeLessThan(2000);
		const o = await serve(home, root);
		expect(openDesks(o)).toEqual([]);
		const told = o.notices();
		expect(told.map((n) => [n.project, n.kind])).toEqual([["app", "unopened"]]);
		expect(JSON.stringify(told[0]?.quotes)).toContain("not a database");
	});
});
