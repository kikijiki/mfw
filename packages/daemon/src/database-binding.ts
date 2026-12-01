import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createClient } from "@libsql/client";
import {
	BUSY_TIMEOUT_PRAGMA,
	openProjectDb,
	type ProjectDbHandle,
} from "@mfw/db/client";
import { engineKv, runs } from "@mfw/db/schema";
import { type AnyColumn, and, eq, inArray, sql } from "drizzle-orm";
import { assertPlainStateDir } from "./ownership.ts";
import { type ProjectBinding, projectRef } from "./project-binding.ts";
import type { DatabaseRecord, ResourceStore } from "./resources/store.ts";

/**
 * A project database belongs to ONE binding (`project-binding.ts`). A database
 * lives inside the repository, so a copied or moved repository brings one that
 * names another project's runs, leases, Pods and merges. This host records, in
 * its own storage outside the repository, the random id it wrote into the
 * database it took for each binding. A database that does not carry both that
 * id and the binding is FOREIGN: no row of it is read. It is moved aside,
 * never deleted, and the project starts with a fresh one.
 *
 * One exception, once: a database with no identity at a path this host already
 * knew the project at before databases had identities is that project's own.
 */

const IDENTITY_KEY = "database_identity";
const DB_FILE = "mfw.db";
/** SQLite's own files beside a database: replayed into whatever takes its name. */
const JOURNALS = ["-wal", "-shm", "-journal"].map((end) => `${DB_FILE}${end}`);
/** Everything that is the database's own, and goes with it. */
const MOVED = [DB_FILE, ...JOURNALS, "runs"];
const SET_ASIDE_DIR = "set-aside";

interface DatabaseIdentity {
	databaseId: string;
	ref: string;
}

export type DatabaseRecords = Pick<
	ResourceStore,
	"databaseRecord" | "databaseHolder" | "databaseMade" | "putDatabaseRecord"
>;

const exists = async (path: string) =>
	lstat(path).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);

/**
 * A short read of the database file at `path`: no migration, nothing kept open.
 * Another process may have the file for a moment, so it waits for a lock as
 * long as a project database's own connections do, and no longer.
 */
async function readRows<T>(
	path: string,
	read: (client: ReturnType<typeof createClient>) => Promise<T>,
): Promise<T> {
	const client = createClient({ url: `file:${path}` });
	try {
		await client.execute(BUSY_TIMEOUT_PRAGMA);
		return await read(client);
	} finally {
		client.close();
	}
}

/**
 * The identity written in the database file at `path`, or null when it carries
 * none. Runs no migration and reads that one row. A file that cannot be read
 * throws: it is never taken for a database without an identity.
 */
export async function readDatabaseIdentity(
	path: string,
): Promise<DatabaseIdentity | null> {
	return readRows(path, async (client) => {
		const table = await client.execute(
			"SELECT 1 FROM sqlite_master WHERE type='table' AND name='engine_kv'",
		);
		if (table.rows.length === 0) return null;
		const found = await client.execute({
			sql: "SELECT value FROM engine_kv WHERE key=?",
			args: [IDENTITY_KEY],
		});
		const raw = found.rows[0]?.value;
		if (raw === undefined) return null;
		const value = JSON.parse(String(raw)) as Partial<DatabaseIdentity>;
		// A row that is there and unusable is an identity that matches nothing.
		return {
			databaseId: typeof value?.databaseId === "string" ? value.databaseId : "",
			ref: typeof value?.ref === "string" ? value.ref : "",
		};
	});
}

async function stamp(
	handle: ProjectDbHandle,
	identity: DatabaseIdentity,
): Promise<void> {
	const value = { ...identity };
	await handle.db
		.insert(engineKv)
		.values({ key: IDENTITY_KEY, value, updatedAt: new Date() })
		.onConflictDoUpdate({
			target: engineKv.key,
			set: { value, updatedAt: new Date() },
		});
}

/** A folder of its own under `.mfw/set-aside`, not yet made. */
const newAsideFolder = (mfwDir: string, now = Date.now()): string =>
	join(
		mfwDir,
		SET_ASIDE_DIR,
		`${new Date(now).toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`,
	);

async function presentIn(dir: string): Promise<string[]> {
	const present: string[] = [];
	for (const name of MOVED)
		if (await exists(join(dir, name))) present.push(name);
	return present;
}

/**
 * Where what is in the way now goes: `earlier`, the folder a move that was
 * interrupted had started to fill, unless something there has the same name.
 * Nothing is ever moved onto something else. Null when there is nothing to move.
 */
async function asideFolderFor(
	mfwDir: string,
	earlier: string | null,
): Promise<string | null> {
	const present = await presentIn(mfwDir);
	if (present.length === 0) return null;
	if (earlier) {
		const taken = await presentIn(earlier);
		if (!present.some((name) => taken.includes(name))) return earlier;
	}
	return newAsideFolder(mfwDir);
}

/**
 * Move the database and the run directories into `folder`. Nothing is deleted
 * or opened.
 */
async function moveAside(mfwDir: string, folder: string): Promise<void> {
	await assertPlainStateDir(dirname(mfwDir));
	await mkdir(folder, { recursive: true });
	for (const name of await presentIn(mfwDir))
		await rename(join(mfwDir, name), join(folder, name));
}

interface BoundDatabase {
	handle: ProjectDbHandle;
	/** The folder a database that was not this binding's is in, if one was set aside. */
	setAside: string | null;
}

/** The database of one binding: its own, or a fresh one with any other set aside. */
export async function openBoundDatabase(input: {
	mfwDir: string;
	binding: ProjectBinding;
	/** This host knew the project at this path before bindings (`claimProject`). */
	preBinding: boolean;
	records: DatabaseRecords;
}): Promise<BoundDatabase> {
	const { mfwDir, records } = input;
	await assertPlainStateDir(dirname(mfwDir));
	const ref = projectRef(input.binding);
	const record = await records.databaseRecord(ref);
	const owned = {
		ref,
		projectId: input.binding.projectId,
		root: input.binding.root,
	};
	const write = (
		databaseId: string,
		state: DatabaseRecord["state"],
		setAside: string | null,
	) => records.putDatabaseRecord({ ...owned, databaseId, state, setAside });

	const verdict = await judge(mfwDir, ref, record, input.preBinding);
	if (verdict.kind === "own") {
		const handle = await openProjectDb(mfwDir);
		if (record?.state !== "ours")
			await write(verdict.databaseId, "ours", record?.setAside ?? null);
		return { handle, setAside: record?.setAside ?? null };
	}

	let setAside = record?.setAside ?? null;
	const databaseId =
		verdict.kind === "stamp" ? verdict.databaseId : randomUUID();
	// With no database file, stray journal files must not be replayed into the
	// new one; run folders alone are left where they are.
	const stray = async () => {
		for (const name of JOURNALS)
			if (await exists(join(mfwDir, name))) return true;
		return false;
	};
	if (
		verdict.kind === "foreign" ||
		(verdict.kind === "absent" && (await stray()))
	) {
		const into = await asideFolderFor(
			mfwDir,
			record?.state === "moving" ? record.setAside : null,
		);
		if (into) {
			// Written first: a crash during the move still leaves the note, and
			// where the files are.
			await write(databaseId, "moving", into);
			await moveAside(mfwDir, into);
			setAside = into;
		}
	}
	// Recorded before it is written, so a crash between the two is finished
	// next time rather than read as someone else's database.
	await write(databaseId, "stamping", setAside);
	const handle = await openProjectDb(mfwDir);
	try {
		await stamp(handle, { databaseId, ref });
		await write(databaseId, "ours", setAside);
	} catch (error) {
		handle.close();
		throw error;
	}
	return { handle, setAside };
}

type Verdict =
	| { kind: "own"; databaseId: string }
	| { kind: "stamp"; databaseId: string }
	| { kind: "absent" }
	| { kind: "foreign" };

async function judge(
	mfwDir: string,
	ref: string,
	record: DatabaseRecord | null,
	preBinding: boolean,
): Promise<Verdict> {
	const path = join(mfwDir, DB_FILE);
	const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!file) return { kind: "absent" };
	// A link could lead to another project's database: it is not even opened.
	if (!file.isFile()) return { kind: "foreign" };
	// SQLite would read and write through a linked journal.
	for (const name of JOURNALS) {
		const journal = await lstat(join(mfwDir, name)).catch(() => null);
		if (journal && !journal.isFile()) return { kind: "foreign" };
	}
	// Nothing this host recorded or knew could make it ours: not opened either.
	if (!record && !preBinding) return { kind: "foreign" };
	// A move that was interrupted before this file left: it is the one moving.
	if (record?.state === "moving") return { kind: "foreign" };
	const found = await readDatabaseIdentity(path);
	if (record) {
		if (found && found.databaseId === record.databaseId) {
			if (found.ref === ref)
				return { kind: "own", databaseId: record.databaseId };
			// The owner's adoption, interrupted before the new binding was written.
			if (record.state === "stamping")
				return { kind: "stamp", databaseId: record.databaseId };
		}
		if (!found && record.state === "stamping")
			return { kind: "stamp", databaseId: record.databaseId };
		return { kind: "foreign" };
	}
	return found
		? { kind: "foreign" }
		: { kind: "stamp", databaseId: randomUUID() };
}

/**
 * Whether `mfwDir` holds a database written before databases had identities: a
 * plain file, with no linked journal, that states none. One that cannot be read
 * is not taken for one.
 */
export async function holdsEarlierDatabase(mfwDir: string): Promise<boolean> {
	for (const name of [DB_FILE, ...JOURNALS]) {
		const file = await lstat(join(mfwDir, name)).catch(() => null);
		if (file ? !file.isFile() : name === DB_FILE) return false;
	}
	return (
		(await readDatabaseIdentity(join(mfwDir, DB_FILE)).catch(
			() => "unreadable",
		)) === null
	);
}

/**
 * Whether the host can tell that the folder at `root`, which states a project
 * id it knows at another path, is the newcomer there, so giving it another id
 * displaces nothing: it holds no history at all, or the database it carries is
 * one this host itself made for that id at another path. Anything else could be
 * the project itself, seen second, and is the owner's to say.
 */
export async function isProvenNewcomer(
	mfwDir: string,
	input: { root: string; projectId: string },
	records: Pick<DatabaseRecords, "databaseMade">,
): Promise<boolean> {
	const path = join(mfwDir, DB_FILE);
	if (!(await exists(path))) {
		for (const name of [...JOURNALS, "runs", SET_ASIDE_DIR])
			if (await exists(join(mfwDir, name))) return false;
		return true;
	}
	// A linked database or journal is never opened to ask what it is.
	for (const name of [DB_FILE, ...JOURNALS]) {
		const file = await lstat(join(mfwDir, name)).catch(() => null);
		if (file && !file.isFile()) return false;
	}
	const found = await readDatabaseIdentity(path).catch(() => null);
	if (!found?.databaseId) return false;
	const made = await records.databaseMade(found.databaseId, found.ref);
	return (
		made !== null &&
		made.projectId === input.projectId &&
		made.root !== input.root
	);
}

// Adoption: the owner's word that a database is this project's, after a move,
// or after this machine's records of it were lost.

/** The binding this host recorded a database for. */
export interface DatabaseOrigin {
	ref: string;
	root: string;
	projectId: string;
}

export interface AdoptionPlan {
	/** The folder that holds the database: a set-aside one, or `.mfw` itself. */
	folder: string;
	databaseId: string;
	/** Null when this host has no record of creating it. */
	from: DatabaseOrigin | null;
	/**
	 * What its runs on this machine may be filed under when `from` is null: the
	 * binding it says it was made for, and the project id the repository states.
	 */
	filedUnder: string[];
	runs: number;
	/** Runs that are not over, as the database records them. */
	openRuns: { id: string; state: string; target: string }[];
	openRunCount: number;
	openAdmissions: number;
	pendingMerges: number;
	/** Set-aside folders that could be taken back instead, by name. */
	others: string[];
}

export class AdoptionRefused extends Error {
	constructor(
		message: string,
		/** Names out of the repository, for the caller to print as data. */
		readonly names: readonly string[] = [],
	) {
		super(message);
		this.name = "AdoptionRefused";
	}
}

/** Whether the folder at `root` still holds the project, or its database. */
async function stillThere(
	from: DatabaseOrigin,
	databaseId: string,
	readIdentity: (root: string) => Promise<string | null>,
): Promise<boolean> {
	if ((await readIdentity(from.root)) === from.projectId) return true;
	const db = join(from.root, ".mfw", DB_FILE);
	if (!(await exists(db))) return false;
	// One that cannot be read may be it.
	const found = await readDatabaseIdentity(db).catch(() => "unreadable");
	return (
		found === "unreadable" ||
		(found as DatabaseIdentity | null)?.databaseId === databaseId
	);
}

interface Candidate {
	folder: string;
	/** The name the owner gives to pick it; "" for the one in `.mfw` itself. */
	name: string;
	databaseId: string;
	/** The binding the database says it was made for. */
	stampedRef: string | null;
	from: DatabaseOrigin | null;
	/** Why it is never taken back here, or null. */
	refused: AdoptionRefused | null;
}

/** How many databases are looked at: a repository can ship any number of folders. */
const MAX_CANDIDATES = 200;

async function candidateIn(
	folder: string,
	name: string,
	input: AdoptionInput,
): Promise<Candidate | null> {
	const path = join(folder, DB_FILE);
	const file = await lstat(path).catch(() => null);
	if (!file?.isFile()) return null;
	const found = await readDatabaseIdentity(path).catch(() => undefined);
	if (found === undefined) return null;
	const from = found?.databaseId
		? await input.records.databaseMade(found.databaseId, found.ref)
		: null;
	// A database is one binding's at a time: this one may be another's by now.
	const holder = found?.databaseId
		? await input.records.databaseHolder(found.databaseId)
		: null;
	const elsewhere =
		holder &&
		holder.ref !== found?.ref &&
		holder.ref !== projectRef(input.binding)
			? holder
			: null;
	return {
		folder,
		name,
		// The id it states is the repository's word. It is kept only where this
		// host can say where the database came from; otherwise it gets an id of
		// its own, so that nothing filed under the stated one becomes its history.
		databaseId: from && found?.databaseId ? found.databaseId : randomUUID(),
		stampedRef: found?.ref || null,
		from,
		refused: from
			? await whyNot(found?.databaseId ?? "", from, elsewhere, input)
			: null,
	};
}

/**
 * Why a database this host made may not be taken back. Filed since under
 * another binding, what is here was copied before it got there. And one whose
 * project is still where this host made it is that project's.
 */
async function whyNot(
	databaseId: string,
	from: DatabaseOrigin,
	elsewhere: DatabaseOrigin | null,
	input: AdoptionInput,
): Promise<AdoptionRefused | null> {
	const there = (origin: DatabaseOrigin) =>
		stillThere(origin, databaseId, input.identityAt);
	if (elsewhere)
		return (await there(elsewhere))
			? copyRefusal(elsewhere)
			: new AdoptionRefused(
					`This machine has since taken that database to ${elsewhere.root}, so the one here is a copy from before that, and it is not taken back. To attach this repository as a project of its own, delete .mfw/state/project.json in it.`,
				);
	return from.root !== input.binding.root && (await there(from))
		? copyRefusal(from)
		: null;
}

interface AdoptionInput {
	binding: ProjectBinding;
	records: DatabaseRecords;
	/** The project id the repository at a path states, or null. */
	identityAt: (root: string) => Promise<string | null>;
	/** The set-aside folder the owner named. */
	named?: string;
}

/** The one database to take back and what else could be, or why none can be chosen. */
async function choose(
	input: AdoptionInput,
): Promise<{ chosen: Candidate; others: string[] }> {
	const mfwDir = join(input.binding.root, ".mfw");
	const ref = projectRef(input.binding);
	const record = await input.records.databaseRecord(ref);
	const aside = join(mfwDir, SET_ASIDE_DIR);
	const names = (await readdir(aside).catch(() => [] as string[]))
		.sort()
		.reverse()
		.slice(0, MAX_CANDIDATES);
	const found: Candidate[] = [];
	for (const name of names) {
		const candidate = await candidateIn(join(aside, name), name, input);
		if (candidate) found.push(candidate);
	}
	// A project moved, or one attach refused, and so never attached here: its
	// database never left.
	const inPlace = await candidateIn(mfwDir, "", input);
	if (
		inPlace &&
		inPlace.databaseId !== record?.databaseId &&
		(inPlace.from ? inPlace.from.ref !== ref : record === null)
	)
		found.unshift(inPlace);

	if (input.named !== undefined) {
		const named = found.find((c) => c.name === input.named);
		if (!named)
			throw new AdoptionRefused(
				"No database that can be read is set aside under that name.",
			);
		if (named.refused) throw named.refused;
		return { chosen: named, others: [] };
	}
	if (found.length === 0)
		throw new AdoptionRefused(
			"mfw set no database aside for this repository, so there is nothing to adopt.",
		);
	// Ones this host made, then ones it knows nothing of. Never a copy's.
	const free = found.filter((c) => !c.refused);
	const known = free.filter((c) => c.from);
	const pool = known.length > 0 ? known : free;
	const [only, ...more] = pool;
	if (only && more.length === 0) return { chosen: only, others: [] };
	const refused = found.find((c) => c.refused)?.refused;
	if (!only && refused) throw refused;
	// Of several, the one set aside last, what was in use until then; with no
	// record at all, the one still in place.
	const last =
		pool.find((c) => c.folder === record?.setAside) ??
		(record === null ? pool.find((c) => c.name === "") : undefined);
	if (last)
		return {
			chosen: last,
			others: namesOf(pool.filter((c) => c !== last)),
		};
	throw new AdoptionRefused(
		"Several databases here could be taken back. Run the command again with one of the names listed above after the repository path.",
		namesOf(pool),
	);
}

/** The set-aside folders among them, by name: data out of the repository. */
const namesOf = (candidates: readonly Candidate[]): string[] =>
	candidates
		.map((c) => c.name)
		.filter(Boolean)
		.slice(0, 20);

const copyRefusal = (origin: DatabaseOrigin) =>
	new AdoptionRefused(
		`The project that database belongs to is still at ${origin.root}, so this repository is a copy of it, not that project moved. A copy keeps its own history.`,
	);

/** Open runs listed by name; the rest are counted. */
const LISTED_RUNS = 20;

const OPEN_RUNS =
	"state IN ('starting','running','ended','finalizing','merging')";

/** What adopting a database for `binding` would take. Changes nothing. */
export async function planAdoption(
	input: AdoptionInput,
): Promise<AdoptionPlan> {
	const { chosen, others } = await choose(input);
	return readRows(join(chosen.folder, DB_FILE), async (client) => {
		const count = async (sql: string): Promise<number> =>
			Number((await client.execute(sql)).rows[0]?.n ?? 0);
		// Cut where it is read: an id out of this file can be any size.
		const open = await client.execute(
			`SELECT substr(id,1,80) AS id, substr(state,1,20) AS state, substr(execution_target,1,40) AS target FROM runs WHERE ${OPEN_RUNS} ORDER BY id LIMIT ${LISTED_RUNS}`,
		);
		return {
			folder: chosen.folder,
			databaseId: chosen.databaseId,
			from: chosen.from,
			filedUnder: [
				...(chosen.stampedRef ? [chosen.stampedRef] : []),
				input.binding.projectId,
			],
			runs: await count("SELECT COUNT(*) AS n FROM runs"),
			openRuns: open.rows.map((row) => ({
				id: String(row.id),
				state: String(row.state),
				target: String(row.target),
			})),
			openRunCount: await count(
				`SELECT COUNT(*) AS n FROM runs WHERE ${OPEN_RUNS}`,
			),
			openAdmissions: await count(
				"SELECT COUNT(*) AS n FROM dispatch_admissions WHERE state NOT IN ('released','cancelled','failed')",
			),
			pendingMerges: await count(
				"SELECT COUNT(*) AS n FROM merge_jobs WHERE state NOT IN ('merged','abandoned','cancelled')",
			),
			others,
		};
	});
}

/**
 * The owner's word that this is the project: its runs on this machine, filed
 * under any of `filedUnder`, are the new binding's, and the folders recorded
 * inside the repository at `movedFrom` have moved with it. Remote machines stay
 * with the old binding.
 */
async function followMove(
	handle: ProjectDbHandle,
	ref: string,
	filedUnder: string[],
	movedFrom: string | null,
	root: string,
): Promise<void> {
	const local = eq(runs.executionTarget, "local");
	await handle.db
		.update(runs)
		.set({ targetProjectId: ref })
		.where(and(local, inArray(runs.targetProjectId, filedUnder)));
	if (movedFrom === null) return;
	const moved = (column: AnyColumn) =>
		sql<string>`CASE WHEN ${column} = ${movedFrom} OR substr(${column}, 1, ${movedFrom.length + 1}) = ${`${movedFrom}/`} THEN ${root} || substr(${column}, ${movedFrom.length + 1}) ELSE ${column} END`;
	await handle.db
		.update(runs)
		.set({
			workspacePath: moved(runs.workspacePath),
			cwd: moved(runs.cwd),
			targetExecutionPath: moved(runs.targetExecutionPath),
		})
		.where(local);
}

/** What the database being adopted names that the host files things under. */
interface AdoptedIds {
	runIds: ReadonlySet<string>;
	requestKeys: ReadonlySet<string>;
}

/**
 * Make the planned database this binding's. The one in use is set aside in
 * turn, so no history is lost or written over. `takeOver` moves what this host
 * filed under the binding it recorded for the database; it runs FIRST and can
 * run again, so a crash at any later step leaves nothing counted too low, and
 * running the command again finishes. Only with that binding's records does
 * anything move: secret grants, arming, tokens and remote machines never do.
 */
export async function applyAdoption(input: {
	mfwDir: string;
	binding: ProjectBinding;
	plan: AdoptionPlan;
	records: DatabaseRecords;
	takeOver: (from: DatabaseOrigin, ids: AdoptedIds) => Promise<number>;
}): Promise<{ replaced: string | null; moved: number }> {
	const { mfwDir, plan } = input;
	await assertPlainStateDir(dirname(mfwDir));
	const ref = projectRef(input.binding);
	const from = plan.from && plan.from.ref !== ref ? plan.from : null;
	const ids = await readRows(join(plan.folder, DB_FILE), async (client) => {
		const column = async (sql: string) =>
			new Set((await client.execute(sql)).rows.map((r) => String(r.v)));
		return {
			runIds: await column("SELECT id AS v FROM runs"),
			requestKeys: await column(
				"SELECT request_key AS v FROM dispatch_admissions",
			),
		};
	});
	const moved = from ? await input.takeOver(from, ids) : 0;

	let replaced: string | null = null;
	if (plan.folder !== mfwDir) {
		replaced = await asideFolderFor(mfwDir, null);
		if (replaced) await moveAside(mfwDir, replaced);
		for (const name of await presentIn(plan.folder))
			await rename(join(plan.folder, name), join(mfwDir, name));
	}
	const record = (state: DatabaseRecord["state"]) =>
		input.records.putDatabaseRecord(
			{
				ref,
				databaseId: plan.databaseId,
				projectId: input.binding.projectId,
				root: input.binding.root,
				state,
				setAside: null,
			},
			from?.ref,
		);
	await record("stamping");
	const handle = await openProjectDb(mfwDir);
	try {
		await stamp(handle, { databaseId: plan.databaseId, ref });
		// The owner's word that this is the project: its runs on this machine are
		// this binding's now. Its remote machines stay with the old one.
		if (from)
			// An earlier version recorded its runs under the bare identity.
			await followMove(
				handle,
				ref,
				[from.ref, from.projectId],
				from.root,
				input.binding.root,
			);
		else if (!plan.from)
			await followMove(handle, ref, plan.filedUnder, null, input.binding.root);
	} finally {
		handle.close();
	}
	await record("ours");
	return { replaced, moved };
}
