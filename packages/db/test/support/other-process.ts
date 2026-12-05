/**
 * Other processes at a database. SQLite's busy wait blocks the calling thread,
 * so a lock held in the test's own process could never be given up, and a
 * connection left in it would keep the next one from locking the file.
 */
import { join } from "node:path";

const CLIENT = join(import.meta.dir, "../../src/client.ts");

function start(script: string, env: Record<string, string>) {
	return Bun.spawn([process.execPath, "-e", script], {
		cwd: join(import.meta.dir, "../.."),
		env: { ...process.env, CLIENT, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
}

/** A migrated database at `path` with `sql` run on it, made and closed elsewhere. */
export async function databaseAt(path: string, sql = ""): Promise<void> {
	const child = start(
		`const { openDbAt } = await import(process.env.CLIENT);
		const h = await openDbAt(process.env.DB_PATH);
		if (process.env.SQL) await h.client.executeMultiple(process.env.SQL);
		h.close();`,
		{ DB_PATH: path, SQL: sql },
	);
	const said = await new Response(child.stderr).text();
	if ((await child.exited) !== 0) throw new Error(said);
}

export interface HeldDatabase {
	/** Let go now, if the time is not up, and wait for the process to end. */
	release: () => Promise<void>;
}

/**
 * How each hold is taken, and how it is ended. A holder syncs nothing to disk:
 * on a busy disk its syncs alone could keep the lock past the time asked for.
 */
const HOLDS = {
	/** No other connection can read it, as while a writer's last close puts the write-ahead log back. */
	all: {
		take: [
			// First: set after the file has been read, it keeps no reader out.
			"PRAGMA locking_mode=EXCLUSIVE",
			"PRAGMA synchronous=OFF",
			"BEGIN EXCLUSIVE",
			"COMMIT",
		],
		end: [],
	},
	/** A write under way on a database in write-ahead mode: others read, none writes. */
	writing: {
		take: [
			"PRAGMA synchronous=OFF",
			"BEGIN IMMEDIATE",
			"CREATE TABLE IF NOT EXISTS held (n integer)",
			"INSERT INTO held VALUES (1)",
		],
		end: ["COMMIT"],
	},
	/** A write under way on a database never put in write-ahead mode. Others may still read it. */
	"writing-before-wal": {
		take: [
			"PRAGMA synchronous=OFF",
			"CREATE TABLE IF NOT EXISTS held (n integer)",
			"BEGIN IMMEDIATE",
			"INSERT INTO held VALUES (1)",
		],
		end: ["COMMIT"],
	},
};

/** Hold `path` from another process. It lets go after `ms`. */
export async function holdDatabase(
	path: string,
	ms: number,
	how: keyof typeof HOLDS = "all",
): Promise<HeldDatabase> {
	const child = start(
		`const { Database } = await import("bun:sqlite");
		const { take, end } = JSON.parse(process.env.HOLD);
		const db = new Database(process.env.DB_PATH);
		db.exec("PRAGMA busy_timeout=5000");
		for (const sql of take) db.exec(sql);
		console.log("held");
		await Bun.sleep(Number(process.env.HOLD_MS));
		for (const sql of end) db.exec(sql);
		db.close();`,
		{ DB_PATH: path, HOLD_MS: String(ms), HOLD: JSON.stringify(HOLDS[how]) },
	);
	const reader = child.stdout.getReader();
	const first = await reader.read();
	reader.releaseLock();
	if (!new TextDecoder().decode(first.value).includes("held")) {
		throw new Error(await new Response(child.stderr).text());
	}
	return {
		release: async () => {
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}
