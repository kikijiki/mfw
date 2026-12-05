/**
 * What one repository may act on, on this machine.
 *
 * A COPY MUST NEVER BE ABLE TO ACT ON ANYTHING OUTSIDE ITSELF. A project
 * database and a project folder are data that can be copied, shipped or left
 * over: the run ids, paths and project ids in them name machine-wide things
 * (tmux sessions, processes, workspaces, host records) that may be another
 * repository's. Whether this repository may act on them is decided here, and
 * `ownership-guards.test.ts` fails when a new way to act appears that nobody
 * has looked at.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, type Stats } from "node:fs";
import {
	lstat,
	readdir,
	readlink,
	realpath,
	stat,
	writeFile,
} from "node:fs/promises";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import { isAbsence, RefusedPathError } from "@mfw/board-core";

/** The record in a run clone's folder of which repository it was made for. */
export const WORKSPACE_MARKER = "mfw-workspace.json";

/**
 * The environment name that says which run folder started a process. The run
 * id alone cannot: a copied database names the same id.
 */
export const RUN_OWNER_ENV = "MFW_RUN_OWNER";

export const runOwnerToken = (runDir: string): string =>
	createHash("sha256").update(resolve(runDir)).digest("hex").slice(0, 32);

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/**
 * A name out of a project's files, about to become a path segment: it must
 * name something directly inside the folder it is joined to.
 */
const isSafeName = (value: string): boolean =>
	SAFE_NAME.test(value) && !value.includes("..");

export function assertSafeName(what: string, value: string): string {
	if (!isSafeName(value))
		throw new Error(`not a usable ${what}: it cannot name a file or folder`);
	return value;
}

export interface RepositoryPlaces {
	/** The repository this is about. */
	root: string;
	/** Where this machine keeps run clones, for every repository. */
	workspaceRoot: string;
}

/** This binding, and the runs it recorded under its bare id before bindings. */
interface RecordOwner {
	ref?: string;
	legacy?: { id: string; runIds: ReadonlySet<string> };
}

/**
 * The path with every link resolved, as far as it exists. Throws where it
 * cannot be followed for another reason than a missing name.
 */
function real(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync(absolute);
	} catch (e) {
		if (!isAbsence(e, absolute)) throw e;
		const parent = dirname(absolute);
		return parent === absolute
			? absolute
			: join(real(parent), basename(absolute));
	}
}

/** The steps from `root` down to `path`, or null when it is not below it. */
function below(root: string, path: string): string[] | null {
	const step = relative(root, path);
	if (step === "") return [];
	if (step === ".." || step.startsWith("../") || isAbsolute(step)) return null;
	return step.split("/");
}

/** The repository a run clone's folder says it was made for; "" when it cannot be read. */
function madeFor(cloneDir: string): string | null {
	try {
		const marker = JSON.parse(
			readFileSync(join(cloneDir, WORKSPACE_MARKER), "utf8"),
		) as { primaryRoot?: unknown };
		return typeof marker.primaryRoot === "string" ? marker.primaryRoot : "";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "";
	}
}

/**
 * Record that the run clones made for a moved project's runs are its own at its
 * new path: the owner's word (`mfw adopt-database`), and only for clones made
 * for the path it moved from.
 */
export async function moveRunClones(
	workspaceRoot: string,
	runIds: Iterable<string>,
	from: string,
	to: string,
): Promise<void> {
	for (const id of runIds) {
		if (!isSafeName(id)) continue;
		const cloneDir = join(workspaceRoot, id);
		if (madeFor(cloneDir) !== from) continue;
		const path = join(cloneDir, WORKSPACE_MARKER);
		const marker = JSON.parse(readFileSync(path, "utf8")) as object;
		await writeFile(path, JSON.stringify({ ...marker, primaryRoot: to }), {
			mode: 0o600,
		});
	}
}

/**
 * Whether a path a project recorded for one of its runs is this repository's:
 * inside the repository, or inside a run clone that was made for it (or that
 * is not there any more, where there is nothing to reach). Links are followed
 * first, so none carries a path out.
 */
export function isOwnRunPath(path: string, places: RepositoryPlaces): boolean {
	if (!isAbsolute(path)) return false;
	try {
		const target = real(path);
		if (below(real(places.root), target)) return true;
		const clone = below(real(places.workspaceRoot), target)?.[0];
		if (!clone) return false;
		const owner = madeFor(join(real(places.workspaceRoot), clone));
		return owner === null || owner === resolve(places.root);
	} catch {
		// What cannot be followed is not shown to be this repository's.
		return false;
	}
}

/**
 * Whether two paths are one folder on disk, as through a bind mount: the
 * "other" project then IS this one, and its identity is not to be replaced.
 */
export async function isSameFolder(a: string, b: string): Promise<boolean> {
	// A path that cannot be looked at is not shown to be the other, and stops
	// nothing: the server's lock on a folder is on the file it opens there.
	const [first, second] = await Promise.all(
		[a, b].map((path) => stat(path).catch(() => null)),
	);
	return (
		!!first && !!second && first.dev === second.dev && first.ino === second.ino
	);
}

/**
 * What a RunPod lease costs, asked for the reference a run row records: only
 * when the account recorded that lease for this binding (or its own older run).
 * Another project's spend is never read, charged or shown from here.
 */
export async function leaseCostFor<Cost>(
	account: {
		leaseOwner(
			ref: string,
		): Promise<{ projectId: string; runId: string } | null>;
		leaseCost(ref: string): Promise<Cost>;
	},
	leaseRef: string,
	self: RecordOwner,
): Promise<Cost | null> {
	const owner = await account.leaseOwner(leaseRef);
	const own =
		owner &&
		!recordedElsewhere(
			{ id: owner.runId, targetProjectId: owner.projectId },
			self,
		);
	return own ? account.leaseCost(leaseRef) : null;
}

/**
 * Whether a run was recorded for another project or repository path than this
 * one. `legacy` holds the runs this project recorded under its bare id before
 * projects were bound to their repository.
 */
export function recordedElsewhere(
	run: { id: string; targetProjectId: string | null },
	self: RecordOwner,
): boolean {
	if (!run.targetProjectId || !self.ref || run.targetProjectId === self.ref)
		return false;
	return !(
		self.legacy &&
		run.targetProjectId === self.legacy.id &&
		self.legacy.runIds.has(run.id)
	);
}

/** One binding this machine filed a project database under. */
export interface BindingRecord {
	ref: string;
	projectId: string;
	root: string;
}

/** What this machine's own records say about who was given a run. */
export interface RunClaims {
	/** Every binding's lease that names the run. */
	leasesNaming(input: {
		runId: string;
	}): Promise<readonly { projectId: string }[]>;
	/** The bindings the host filed THIS desk's database under on its way here: a move the owner adopted adds one. */
	lineage(): Promise<readonly BindingRecord[]>;
	/** Where the host knows a binding, or a bare project id, to be. */
	rootOf(refOrId: string): Promise<string | null>;
}

/**
 * The other repository this machine's own records give a run to, or null. It is
 * the one thing that holds FINISHED work: landing it acts only on this
 * repository (and the remote this repository is set to push to), so a remote
 * machine or a clone that is merely out of reach holds nothing, and neither
 * does what the project's database says about itself. A record under a binding
 * this desk's database went through on its way here is this desk's own: that
 * is the project before the owner's move. One it was taken to since is not.
 */
export async function claimedByAnother(
	runId: string,
	claims: RunClaims,
	self: { ref: string; projectId: string },
	places: RepositoryPlaces,
): Promise<{ root: string | null } | null> {
	const lineage = await claims.lineage();
	const own = new Set([
		self.ref,
		self.projectId,
		...lineage.flatMap((b) => [b.ref, b.projectId]),
	]);
	const other = (await claims.leasesNaming({ runId })).find(
		(lease) => !own.has(lease.projectId),
	);
	if (other) return { root: await claims.rootOf(other.projectId) };
	// The host's own record in a run clone of whom it was made for.
	if (!isSafeName(runId)) return null;
	const owner = madeFor(join(places.workspaceRoot, runId));
	const ours = new Set([places.root, ...lineage.map((b) => b.root)]);
	return owner === null || ours.has(owner) ? null : { root: owner || null };
}

/**
 * A repository ships a link, or something else, where mfw writes, moves and
 * deletes files, so it will not go through it, and changes nothing. A path
 * refusal like the guard's own: the names are the repository's, so the message
 * is mfw's fixed sentence and the paths are shown only in quotes. It keeps that
 * class's name, which is what the API and the desk know a path refusal by.
 */
export class StateFolderRefused extends RefusedPathError {
	constructor(
		reason: "link-forbidden" | "link-leaves" | "not-a-folder",
		area: "state" | "board",
		/** The folder the path had to stay in. */
		root: string,
		path: string,
		/** For a link: which part of the path it is, and where it leads. */
		about: { link?: string; target?: string } = {},
	) {
		super(reason, area, { root, path, ...about });
	}
}

const linkIn = (root: string, path: string) => ({ link: relative(root, path) });

/** The same, with where the link leads: read to be quoted, never followed. */
async function leadsOut(root: string, path: string) {
	const target =
		(await realpath(path).catch(() => null)) ??
		(await readlink(path).then(
			(to) => resolve(dirname(path), to),
			() => undefined,
		));
	return { ...linkIn(root, path), target };
}

/** What of `.mfw` a repository may commit, and so may link to within itself. */
const COMMITTED = new Set(["config.yaml", "AGENTS.md", "lifetime", "triggers"]);
/** The database and its journals: a link there is moved aside as it is (`database-binding.ts`). */
const DATABASE_FILE = /^mfw\.db(-wal|-shm|-journal)?$/;
/** mfw's own folders, and how far down none of their entries may be a link. */
const HOST_FOLDERS: Record<string, number> = {
	state: 8,
	locks: 8,
	backups: 8,
	".board": 8,
	// What is inside a run's folder, or an old set-aside one, is never followed.
	runs: 1,
	brain: 1,
	"set-aside": 1,
};

const found = (path: string): Promise<Stats | null> =>
	lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});

/** A link that ends at something inside `within`. A dangling one does not. */
async function staysInside(path: string, within: string): Promise<boolean> {
	const end = await realpath(path).catch(() => null);
	return end !== null && below(real(within), end) !== null;
}

async function noLinks(
	dir: string,
	depth: number,
	root: string,
): Promise<void> {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isSymbolicLink()) {
			throw new StateFolderRefused(
				"link-forbidden",
				"state",
				root,
				path,
				linkIn(root, path),
			);
		}
		if (entry.isDirectory() && depth > 1) {
			await noLinks(path, depth - 1, root);
		}
	}
}

/** Each entry that is a link has to end inside `within`. */
async function linksStayInside(
	paths: readonly string[],
	within: string,
	area: "state" | "board",
): Promise<void> {
	for (const path of paths) {
		const entry = await found(path);
		if (entry?.isSymbolicLink() && !(await staysInside(path, within)))
			throw new StateFolderRefused(
				"link-leaves",
				area,
				within,
				path,
				await leadsOut(within, path),
			);
	}
}

const entriesOf = async (dir: string): Promise<string[]> => {
	if (!(await found(dir))?.isDirectory()) return [];
	return (await readdir(dir)).map((name) => join(dir, name));
};

/**
 * `.mfw` is where the host writes, moves and deletes, and it is repository
 * content. Throws unless it is a real folder and nothing mfw keeps in it is a
 * link. Asked when a project is attached, and again before anything is moved
 * or deleted there, since a pull can put a link in later.
 */
export async function assertPlainStateDir(root: string): Promise<void> {
	const mfwDir = join(root, ".mfw");
	const top = await found(mfwDir);
	if (!top) return;
	if (!top.isDirectory())
		throw new StateFolderRefused(
			top.isSymbolicLink() ? "link-forbidden" : "not-a-folder",
			"state",
			root,
			mfwDir,
			top.isSymbolicLink() ? linkIn(root, mfwDir) : {},
		);
	for (const name of await readdir(mfwDir)) {
		if (DATABASE_FILE.test(name)) continue;
		const path = join(mfwDir, name);
		const entry = await found(path);
		if (!entry) continue;
		if (entry.isSymbolicLink()) {
			if (COMMITTED.has(name) && (await staysInside(path, root))) continue;
			throw new StateFolderRefused(
				COMMITTED.has(name) ? "link-leaves" : "link-forbidden",
				"state",
				root,
				path,
				COMMITTED.has(name) ? await leadsOut(root, path) : linkIn(root, path),
			);
		}
		const depth = HOST_FOLDERS[name];
		if (depth !== undefined) {
			if (!entry.isDirectory())
				throw new StateFolderRefused("not-a-folder", "state", root, path);
			await noLinks(path, depth, root);
		} else if (COMMITTED.has(name) && entry.isDirectory())
			await linksStayInside(await entriesOf(path), root, "state");
	}
}

/**
 * The board's files are renamed and rewritten by the host. Throws when one of
 * its places is a link that leads out of the board folder.
 */
export async function assertBoardStaysInside(boardDir: string): Promise<void> {
	const places = ["board.yaml", "tasks", "adrs"].map((n) => join(boardDir, n));
	await linksStayInside(places, boardDir, "board");
	await linksStayInside(
		await entriesOf(join(boardDir, "tasks")),
		boardDir,
		"board",
	);
}
