import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { type Client, createClient, type Transaction } from "@libsql/client";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import {
	sourceMigrationsDir,
	withVerifiedMigrations,
} from "./migration-source.ts";
import * as schema from "./schema.ts";

export type ProjectDb = LibSQLDatabase<typeof schema>;
/** The transaction type accepted by every v2 mutation helper. */
export type ProjectDbTx = Parameters<
	Parameters<ProjectDb["transaction"]>[0]
>[0];

export interface ProjectDbHandle {
	db: ProjectDb;
	client: Client;
	close: () => void;
	/** Run `fn` in a serialized interactive transaction. libSQL cannot interleave them on one connection; single writer per project. */
	withTx: <T>(fn: (tx: ProjectDbTx) => Promise<T>) => Promise<T>;
}

/** The source tree's migrations. A production build never reads these. */
export function migrationsDir(): string {
	return sourceMigrationsDir(import.meta.url);
}

/**
 * The same sentence `@mfw/board-core`'s refusals have for this case, which this
 * package does not import: a host test holds the two together.
 */
const LINKED_DATABASE =
	"mfw will not use this project's database: there is a link there, not a plain folder or file, and no link is allowed there. Fix: remove that link under .mfw; to keep mfw's state on another disk, use a bind mount.";

/**
 * A project's database lives in its repository's `.mfw/`, which a commit can
 * replace with a link, and SQLite follows links. So for a path under a `.mfw/`
 * nothing from `.mfw` down, journals included, may be a link: asked before
 * anything opens the database by name. (SQLite opens it a moment later: what
 * is checked here is checked then, not while it opens.) A database kept
 * anywhere else is the host's own and is not judged.
 */
export function refuseLinkedProjectState(path: string): void {
	const full = resolve(path);
	const parts = full.split(sep);
	const from = parts.lastIndexOf(".mfw");
	if (from < 0) return;
	const names = parts
		.slice(from)
		.map((_, i) => parts.slice(0, from + i + 1).join(sep));
	for (const name of [
		...names,
		...["-wal", "-shm", "-journal"].map((suffix) => `${full}${suffix}`),
	]) {
		let linked = false;
		try {
			linked = lstatSync(name).isSymbolicLink();
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
		}
		if (linked) {
			throw Object.assign(new Error(LINKED_DATABASE), {
				name: "RefusedPathError",
				code: "MFW_REFUSED_PATH",
				facts: { path: name },
			});
		}
	}
}

/**
 * Open (or create) a project's DB at `<mfwDir>/mfw.db`: WAL, NORMAL sync,
 * enforced FKs, busy timeout, migrations applied first. A failed migration
 * throws so the project never runs on a wrong schema.
 */
export async function openProjectDb(mfwDir: string): Promise<ProjectDbHandle> {
	const path = join(mfwDir, "mfw.db");
	refuseLinkedProjectState(path);
	await mkdir(mfwDir, { recursive: true });
	return openDbAt(path);
}

/** How long a statement waits for another connection's lock before it fails. */
const LOCK_WAIT_MS = 5_000;
/** Sets that wait. A statement run before it on a connection waits for nothing. */
export const BUSY_TIMEOUT_PRAGMA = `PRAGMA busy_timeout=${LOCK_WAIT_MS};`;
/** How often a change of journal mode that was refused is asked for again. */
const ASK_AGAIN_MS = 25;

/**
 * The first and the longest pause between two asks for a write lock that stays
 * held. Short: a writer that holds the file nearly all the time is met only in
 * the moments it lets go, and the more asks, the likelier one lands in such a
 * moment.
 */
const LOCK_FIRST_PAUSE_MS = 2;
const LOCK_LONGEST_PAUSE_MS = 5;

/**
 * Connection-level pragmas. `journal_mode=WAL` persists in the file; the rest
 * belong to the connection and must be on every connection the client opens.
 */
const CONNECTION_PRAGMAS = [
	BUSY_TIMEOUT_PRAGMA,
	"PRAGMA synchronous=NORMAL;",
	"PRAGMA foreign_keys=ON;",
].join("\n");

const isBusy = (error: unknown): boolean =>
	(error as { code?: unknown }).code === "SQLITE_BUSY";

/**
 * Run a write on `conn` so that another connection's lock holds up the caller
 * and nothing else. SQLite's own wait blocks the thread, and with it every
 * timer, request and write of the server, for as long as the other holds the
 * file. So the connection is told not to wait, and the write is asked for again
 * after a short pause of uneven length (so the asks fall into step with no
 * other writer's rhythm), for no longer than `waitMs`: the same bound as its
 * own wait, and then the error is the real one (`SQLITE_BUSY`). The caller must be the
 * only user of `conn` for the time, which is what the writer's turn is.
 *
 * A statement that failed busy is left unfinished by the library, and every
 * COMMIT on that connection fails after it ("SQL statements in progress"). So
 * after each such failure the connection is replaced by a new one (`renew`,
 * which also gives it its pragmas), and the write that finally goes through
 * runs on a clean one.
 */
async function waitingOffThread<T>(
	conn: Client,
	waitMs: number,
	renew: () => Promise<void>,
	attempt: () => Promise<T>,
): Promise<T> {
	await conn.execute("PRAGMA busy_timeout=0");
	const until = performance.now() + waitMs;
	let pause = LOCK_FIRST_PAUSE_MS;
	for (;;) {
		try {
			const out = await attempt();
			await conn.execute(`PRAGMA busy_timeout=${waitMs}`);
			return out;
		} catch (error) {
			if (!isBusy(error)) {
				await conn.execute(`PRAGMA busy_timeout=${waitMs}`).catch(() => {});
				throw error;
			}
			await renew();
			if (performance.now() >= until) throw error;
			const uneven = pause * (0.5 + Math.random() / 2);
			await new Promise((resolve) => setTimeout(resolve, uneven));
			pause = Math.min(pause * 2, LOCK_LONGEST_PAUSE_MS);
			await conn.execute("PRAGMA busy_timeout=0");
		}
	}
}

/**
 * Give the main connection its pragmas and put the database in write-ahead
 * mode. The pragmas go first: another connection may have the file for a
 * moment, and nothing run before the busy timeout waits for it. One step the
 * timeout does not cover: while another connection writes to a database not
 * yet in that mode, SQLite refuses the change at once. So a change is asked
 * for again, for no longer than the same wait.
 */
async function openWriteAhead(client: Client): Promise<void> {
	await client.executeMultiple(CONNECTION_PRAGMAS);
	const mode = await client.execute("PRAGMA journal_mode");
	if (mode.rows[0]?.journal_mode === "wal") return;
	const until = performance.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			await client.execute("PRAGMA journal_mode=WAL");
			return;
		} catch (error) {
			if (!isBusy(error) || performance.now() >= until) throw error;
			await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
		}
	}
}

/**
 * Split a schema script into statements at the semicolons outside single
 * quotes. Only for plain DDL and DML: a comment or a trigger body holds
 * semicolons that are not statement ends, so such a script is refused rather
 * than run in pieces.
 */
export function splitStatements(script: string): string[] {
	if (/--|\/\*|\btrigger\b/i.test(script.replace(/'(?:[^']|'')*'/g, "''"))) {
		throw new Error(
			"a script with a comment or a trigger cannot run inside a transaction",
		);
	}
	const out: string[] = [];
	let current = "";
	let quoted = false;
	for (const ch of script) {
		if (ch === "'") quoted = !quoted;
		if (ch === ";" && !quoted) {
			if (current.trim()) out.push(current.trim());
			current = "";
		} else {
			current += ch;
		}
	}
	if (current.trim()) out.push(current.trim());
	return out;
}

/** What libsql's `Client.transaction` takes. */
type TxMode = "write" | "read" | "deferred";

const BEGIN: Record<TxMode, string> = {
	write: "BEGIN IMMEDIATE",
	read: "BEGIN TRANSACTION READONLY",
	deferred: "BEGIN DEFERRED",
};

/** Spare transaction connections kept open; withTx serializes, so one is the norm. */
const IDLE_TX_CONNECTIONS = 2;

/**
 * libsql's file client hands its connection to each `transaction()` and opens a
 * bare replacement lazily on next use (`reconnect()` does the same), dropping
 * every connection-level pragma: synchronous reverted to FULL, busy_timeout to
 * 0 (SQLITE_BUSY under contention) and foreign_keys to off. And the taken-over
 * connection is never closed: `Transaction.close()` only rolls back, so each
 * transaction stranded a native connection (the db file, `-wal` and `-shm`
 * descriptors) until the GC finalized it.
 *
 * So `transaction()` is not used on the library's client at all. A transaction
 * runs on a dedicated client of its own, opened with the pragmas, that stays
 * the owner of its one connection: `BEGIN` / `COMMIT` / `ROLLBACK` are plain
 * statements on it, and when the transaction ends the client goes back to a
 * small pool (or is closed, which closes the connection). The main client's
 * connection is never taken, so its pragmas hold without re-applying them.
 * `reconnect()` still replaces the connection and gets the pragmas again.
 */
function withConnectionPragmas(raw: Client, dbPath: string): Client {
	return pooledTransactions(raw, {
		open: () => createClient({ url: `file:${dbPath}` }),
		pragmas: CONNECTION_PRAGMAS,
		lockWaitMs: LOCK_WAIT_MS,
		// Every new connection opens the file by name again.
		beforeConnect: () => refuseLinkedProjectState(dbPath),
	});
}

export interface PooledTransactionsOptions {
	/** A new client on the same database, with the same options as `raw`. */
	open: () => Client;
	/** Connection-level pragmas, applied to each dedicated client and on `reconnect()`. */
	pragmas: string;
	/** Runs before any new connection is opened; throwing refuses it. */
	beforeConnect?: () => void;
	/**
	 * When set, a write transaction that finds the file locked by another
	 * connection waits for it without blocking the thread, for this long, and
	 * then fails with SQLITE_BUSY. Left out, SQLite's own wait (the connection's
	 * `busy_timeout`) blocks the thread.
	 */
	lockWaitMs?: number;
	/**
	 * Replace the main connection after any statement, batch or script on it
	 * fails busy. For a store whose writes go through that connection: the
	 * library leaves the failed statement unfinished, and every COMMIT on the
	 * connection fails after it. A caller that holds its own writer turn on the
	 * main client replaces it itself.
	 */
	replaceAfterBusy?: boolean;
}

/**
 * Wrap `raw` so `transaction()` runs on a dedicated, pooled client and never
 * takes over (and strands) the main connection; see {@link withConnectionPragmas}
 * for why. Every store that opens its own libsql client uses this, so none
 * leaks a connection per transaction.
 */
export function pooledTransactions(
	raw: Client,
	options: PooledTransactionsOptions,
): Client {
	const { pragmas } = options;
	const idle: Client[] = [];
	const open = new Set<Client>();
	let closed = false;

	const dedicated = async (): Promise<Client> => {
		const reused = idle.pop();
		if (reused) return reused;
		options.beforeConnect?.();
		const c = options.open();
		open.add(c);
		try {
			await c.executeMultiple(pragmas);
		} catch (e) {
			open.delete(c);
			c.close();
			throw e;
		}
		return c;
	};
	const release = (c: Client, clean: boolean) => {
		if (clean && !closed && idle.length < IDLE_TX_CONNECTIONS) {
			idle.push(c);
			return;
		}
		open.delete(c);
		c.close();
	};

	const begin = async (mode: TxMode = "write"): Promise<Transaction> => {
		if (closed) throw new Error("The client is closed");
		const conn = await dedicated();
		const wait = options.lockWaitMs;
		try {
			if (mode === "write" && wait)
				await waitingOffThread(
					conn,
					wait,
					async () => {
						options.beforeConnect?.();
						await conn.reconnect();
						await conn.executeMultiple(pragmas);
					},
					() => conn.execute(BEGIN[mode]),
				);
			else await conn.execute(BEGIN[mode]);
		} catch (e) {
			// A begin that met a lock started nothing, and the longer wait has put
			// a new connection in place. One without that wait is left unfinished.
			release(conn, mode === "write" && !!wait && isBusy(e));
			throw e;
		}
		let done = false;
		const finish = async (stmt: "COMMIT" | "ROLLBACK") => {
			if (done) throw new Error("The transaction is closed");
			try {
				await conn.execute(stmt);
				done = true;
				release(conn, true);
			} catch (e) {
				// A failed COMMIT leaves the transaction open: end it, then drop the connection.
				done = true;
				await conn.execute("ROLLBACK").catch(() => {});
				release(conn, false);
				throw e;
			}
		};
		const live = () => {
			if (done) throw new Error("The transaction is closed");
			return conn;
		};
		return {
			get closed() {
				return done;
			},
			execute: (stmt) => live().execute(stmt),
			batch: async (stmts) => {
				const c = live();
				const out = [];
				for (const stmt of stmts) out.push(await c.execute(stmt));
				return out;
			},
			// libsql's own executeMultiple rolls back an open transaction when it
			// ends, so a script runs statement by statement instead.
			executeMultiple: async (script) => {
				const c = live();
				for (const stmt of splitStatements(script)) await c.execute(stmt);
			},
			rollback: async () => {
				if (!done) await finish("ROLLBACK");
			},
			commit: () => finish("COMMIT"),
			close: () => {
				if (done) return;
				done = true;
				// A read-only caller only closes. End the transaction and keep the
				// connection: closing a libsql connection frees its descriptors only
				// when the collector runs, so a close per read would strand them.
				conn.execute("ROLLBACK").then(
					() => release(conn, true),
					() => release(conn, false),
				);
			},
		};
	};

	// Both calls act before either is awaited, so nothing runs on the new
	// connection ahead of its pragmas.
	const replaceMain = async () => {
		options.beforeConnect?.();
		await Promise.all([raw.reconnect(), raw.executeMultiple(pragmas)]);
	};
	const replacing =
		(run: (...args: unknown[]) => Promise<unknown>) =>
		(...args: unknown[]) =>
			run.apply(raw, args).catch(async (error: unknown) => {
				// The caller is told why its write failed, not why this did.
				if (isBusy(error)) await replaceMain().catch(() => {});
				throw error;
			});

	return new Proxy(raw, {
		get(target, prop) {
			if (prop === "transaction") return begin;
			if (
				options.replaceAfterBusy &&
				(prop === "execute" || prop === "batch" || prop === "executeMultiple")
			)
				return replacing(
					Reflect.get(target, prop, target) as (
						...args: unknown[]
					) => Promise<unknown>,
				);
			if (prop === "close") {
				return () => {
					closed = true;
					for (const c of open) c.close();
					open.clear();
					idle.length = 0;
					target.close();
				};
			}
			if (prop === "reconnect") return replaceMain;
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** What reads, and so never needs the writer's turn. Anything else may write. */
const READS = /^\s*(select|pragma|explain)\b/i;
/** A `WITH` query writes only if one of these is in it; a string that merely
 *  says one counts too, which errs towards a write. */
const WRITE_WORDS = /\b(insert|update|delete|replace)\b/i;

const isRead = (sql: string): boolean =>
	READS.test(sql) || (/^\s*with\b/i.test(sql) && !WRITE_WORDS.test(sql));

/**
 * A write made beside the transaction whose code is making it: through `db`,
 * `withTx` or another `db.transaction` instead of `tx`. The transaction holds
 * the writer's turn until that code returns, so waiting for the turn would hang
 * this write and every write after it, and running now would block the thread
 * on SQLite's lock. It is a bug in the caller and is refused at once.
 */
export class WriteInsideTransactionError extends Error {
	constructor() {
		super(
			"a database write inside an open transaction must go through its `tx`: through `db`, `withTx` or `db.transaction` it would wait for that transaction to end",
		);
		this.name = "WriteInsideTransactionError";
	}
}

const sqlOf = (statement: unknown): string =>
	typeof statement === "string"
		? statement
		: Array.isArray(statement)
			? String(statement[0])
			: String((statement as { sql?: unknown })?.sql ?? "");

/**
 * The one writer of a project database. Every write and every write
 * transaction takes its turn here, whether or not the caller asked for it:
 * libSQL's local calls block the thread, so a write that met an open
 * transaction would hold up the very code that has to end it, and fail with
 * SQLITE_BUSY after the busy timeout. Reads go straight through.
 */
function singleWriter(raw: Client) {
	let queue: Promise<unknown> = Promise.resolve();
	/** Set in the code of a transaction while it is open: that code holds the
	 *  turn already, and would wait for itself. */
	const holding = new AsyncLocalStorage<{ open: boolean }>();
	const inside = () => holding.getStore()?.open === true;

	/** Run a transaction's own code, marked as such until it ends. */
	const marked = async <T>(fn: () => Promise<T>): Promise<T> => {
		const mine = { open: true };
		try {
			return await holding.run(mine, fn);
		} finally {
			mine.open = false;
		}
	};

	const turn = <T>(fn: () => Promise<T>): Promise<T> => {
		if (inside()) return Promise.reject(new WriteInsideTransactionError());
		const next = queue.then(fn, fn); // a failed predecessor never blocks it
		// The caller still gets the rejection via `next`.
		queue = next.catch(() => {});
		return next;
	};

	/** Set while `withTx` opens its transaction: it has its turn already. */
	const taken = new AsyncLocalStorage<{ unused: boolean }>();
	const held = <T>(fn: () => Promise<T>): Promise<T> =>
		turn(() => taken.run({ unused: true }, fn));

	/** A transaction asked for outside `held`: it keeps the turn until it ends. */
	const ownTurn = (mode?: TxMode): Promise<Transaction> => {
		const started = Promise.withResolvers<Transaction>();
		const ended = Promise.withResolvers<void>();
		void turn(async () => {
			let tx: Transaction;
			try {
				tx = await raw.transaction(mode);
			} catch (e) {
				started.reject(e);
				return;
			}
			const ending =
				<A extends unknown[], R>(end: (...args: A) => R) =>
				(...args: A): R => {
					const out = end(...args);
					void Promise.resolve(out).then(
						() => ended.resolve(),
						() => ended.resolve(),
					);
					return out;
				};
			started.resolve({
				get closed() {
					return tx.closed;
				},
				execute: (stmt) => tx.execute(stmt),
				batch: (stmts) => tx.batch(stmts),
				executeMultiple: (script) => tx.executeMultiple(script),
				commit: ending(() => tx.commit()),
				rollback: ending(() => tx.rollback()),
				close: ending(() => tx.close()),
			});
			await ended.promise;
		}).catch((e) => started.reject(e)); // the turn itself refused
		return started.promise;
	};

	const client = new Proxy(raw, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			if (prop === "transaction")
				return (mode?: TxMode) => {
					if (mode === "read" || mode === "deferred")
						return value.call(target, mode);
					// The one `withTx` opens in the turn it holds.
					const mine = taken.getStore();
					if (mine?.unused) {
						mine.unused = false;
						return value.call(target, mode);
					}
					return ownTurn(mode);
				};
			if (prop === "execute")
				return (...args: unknown[]) =>
					isRead(sqlOf(args[0]))
						? value.apply(target, args)
						: turn(() =>
								waitingOffThread(
									target,
									LOCK_WAIT_MS,
									async () => {
										await target.reconnect();
									},
									() => value.apply(target, args),
								),
							);
			if (prop === "batch" || prop === "migrate" || prop === "executeMultiple")
				return (...args: unknown[]) => turn(() => value.apply(target, args));
			return value.bind(target);
		},
	});

	return { client, held, marked };
}

/**
 * Mark the code of every transaction opened on `db`, so a write it makes beside
 * its `tx` is refused (`WriteInsideTransactionError`).
 */
function guardTransactions(
	db: ProjectDb,
	marked: <T>(fn: () => Promise<T>) => Promise<T>,
): void {
	const open = db.transaction.bind(db);
	db.transaction = ((fn, config) =>
		open((tx) => marked(() => fn(tx)), config)) as ProjectDb["transaction"];
}

/**
 * There is no migration path between development versions: a database whose
 * recorded migrations are not all in this build's journal was written by
 * another version, and is refused before anything touches it.
 */
async function refuseOtherVersion(
	client: Client,
	migrationsFolder: string,
	dbPath: string,
): Promise<void> {
	const table = await client.execute(
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
	);
	if (table.rows.length === 0) return;
	const journal = JSON.parse(
		await readFile(join(migrationsFolder, "meta", "_journal.json"), "utf8"),
	) as { entries: { when: number }[] };
	const known = new Set(journal.entries.map((e) => e.when));
	const applied = await client.execute(
		"SELECT created_at FROM __drizzle_migrations",
	);
	if (applied.rows.every((r) => known.has(Number(r.created_at)))) return;
	throw new Error(
		`${dbPath} was written by another development version of mfw, and there is no migration path between them. Fix: stop the server and delete ${dbPath} (and its -wal and -shm files)`,
	);
}

/** Test/backup entry: open a specific db file with the same setup. */
export async function openDbAt(dbPath: string): Promise<ProjectDbHandle> {
	refuseLinkedProjectState(dbPath);
	await mkdir(dirname(dbPath), { recursive: true });
	const url = `file:${dbPath}`;
	const writer = singleWriter(
		withConnectionPragmas(createClient({ url }), dbPath),
	);
	const { client } = writer;
	const db = drizzle(client, { schema });
	guardTransactions(db, writer.marked);
	try {
		await openWriteAhead(client);
		await withVerifiedMigrations(import.meta.url, async (migrationsFolder) => {
			await refuseOtherVersion(client, migrationsFolder, dbPath);
			await migrate(db, { migrationsFolder });
		});
	} catch (error) {
		client.close();
		throw error;
	}

	const withTx = <T>(fn: (tx: ProjectDbTx) => Promise<T>): Promise<T> =>
		writer.held(() => db.transaction(fn));

	return { db, client, close: () => client.close(), withTx };
}
