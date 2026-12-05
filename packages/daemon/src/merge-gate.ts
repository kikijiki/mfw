import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
	commonDirText,
	RefusedPathError,
	realPath,
	textOf,
} from "@mfw/board-core";
import type { ProjectDbHandle } from "@mfw/db/client";
import { type brainActions, engineKv, mergeJobs } from "@mfw/db/schema";
import { and, eq } from "drizzle-orm";
import {
	HOST_EXECUTED_NESTED_DIRS,
	isDependencyPath,
	isHostExecutedPath,
	isPackageManifest,
} from "./brain-runtime/decision-rights.ts";
import {
	commitFollower,
	heldBytes,
	listedBytes,
	SYMLINK_MODE,
	type Tree,
	treeOf,
} from "./commit-links.ts";
import {
	canonicalJson,
	MANIFEST_EXEC_FIELDS,
} from "./containment/dev-env-sources.ts";
import { git, gitBytes, gitComplete } from "./git.ts";
import { ESCALATE_AFTER_SWEEPS } from "./maintenance.ts";

/**
 * The ask-first rule for merges that change what the host later executes
 * (decision rights, `host_executed_merge` and `publish_outward`). The merge
 * queue applies it to the commit about to land, from the host's own diff, so
 * it holds however the job got there.
 *
 * An approval is bound to a fingerprint of the protected content, not to a
 * branch name: a branch that moves after the owner said yes asks again. It is
 * single use, consumed in the transaction that records the merge.
 */

/** `brain_actions.tool` of a card the queue raised. Not an act tool: the brain cannot call it. */
export const HOST_MERGE_TOOL = "host_executed_merge";

/** `engine_kv` row holding the owner's approval for one run. */
export const hostMergeApprovalKey = (runId: string) =>
	`host_merge_approval:${runId}`;

export interface HostExecutedChange {
	/** The protected paths this change touches, sorted. */
	paths: string[];
	/** Identifies their exact new content. */
	fingerprint: string;
	/**
	 * Protected paths mfw cannot follow (a link through `/proc` or round in a
	 * loop, something that cannot be looked at, a `commondir` path it does not
	 * read), so every change is held.
	 */
	unfollowed?: string[];
	/**
	 * The tree has more links to follow than the gate follows (`MAX_LINKS_FOLLOWED`,
	 * `MAX_LINK_TARGETS`), so every change is held.
	 */
	tooManyLinks?: true;
	/**
	 * The changed files could not be listed, so `paths` names none of them.
	 * Nothing like this is put to a person to approve.
	 */
	unlisted?: true;
}

/** What a queue-raised card records in `effects.hostMerge`. */
export interface HostMergeHold {
	jobId: number;
	runId: string;
	fingerprint: string;
}

interface RawEntry {
	oldMode: string;
	newMode: string;
	oldOid: string;
	newOid: string;
	path: string;
}

function parseRawDiff(out: string): RawEntry[] {
	const fields = out.split("\0");
	const entries: RawEntry[] = [];
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const [oldMode, newMode, oldOid, newOid] = (fields[i] ?? "")
			.replace(/^:/, "")
			.split(" ");
		const path = fields[i + 1];
		if (!oldMode || !newMode || !oldOid || !newOid || !path) continue;
		entries.push({ oldMode, newMode, oldOid, newOid, path });
	}
	return entries;
}

async function readManifest(
	root: string,
	oid: string,
): Promise<Record<string, unknown>> {
	if (/^0+$/.test(oid)) return {};
	const parsed: unknown = JSON.parse(
		await gitComplete(["cat-file", "blob", oid], root),
	);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("not a JSON object");
	}
	return parsed as Record<string, unknown>;
}

/** Whether an executing field differs. A manifest that cannot be read counts as yes. */
async function manifestExecutionChanged(
	root: string,
	entry: RawEntry,
): Promise<boolean> {
	try {
		const [before, after] = await Promise.all([
			readManifest(root, entry.oldOid),
			readManifest(root, entry.newOid),
		]);
		return MANIFEST_EXEC_FIELDS.some(
			(f) => canonicalJson(before[f]) !== canonicalJson(after[f]),
		);
	} catch {
		return true;
	}
}

/** A path whose links mfw cannot follow: no path of a tree can be taken for it. */
const UNFOLLOWED = Symbol("unfollowed");

/**
 * How many paths the gate follows in one tree, and how many different link
 * targets it reads (one start of git each: a few milliseconds). Only links under
 * protected names, and those below what they reach, are followed, so a
 * repository that is not made to be slow has a handful.
 */
export const MAX_LINKS_FOLLOWED = 5_000;
export const MAX_LINK_TARGETS = 2_000;

/** Time slice in ms before yielding back to the event loop. */
const SLICE_MS = 8;

class TooManyLinks extends Error {}

const turn = () => new Promise<void>((done) => setImmediate(done));

/** What the owner is told of a tree past either limit, and how it ends. */
export const TOO_MANY_LINKS = {
	has: `more links than mfw follows in one merge (${MAX_LINKS_FOLLOWED.toLocaleString("en-US")} links, or ${MAX_LINK_TARGETS.toLocaleString("en-US")} different targets)`,
	wayOut:
		"To end this, commit fewer links under the folders mfw protects (such as .claude or .github/workflows) and below what those links reach. Until then every merge of such a tree is held the same way.",
};

/** What leaves a path unfollowed, and how that ends. */
export const UNFOLLOWED_LINKS = {
	why: "through /proc or /dev/fd, round in a loop, past something that cannot be looked at, or by a commondir path it does not read",
	wayOut:
		"To end this, mend each in a commit: a link that reaches the real file, permission to look at what is on the way, or a plain path in the commondir file. Until the tree that lands holds none of them, every merge of it is held the same way.",
};

/** How much of a path's name a card or a job's reason keeps. */
const SHOWN_PATH = 200;

/** The first `most` paths, each cut where a repository made it very long. */
export const shownPaths = (paths: readonly string[], most: number): string[] =>
	paths.slice(0, most).map((path) => {
		const points = Array.from(path.slice(0, SHOWN_PATH + 1));
		return path.length > SHOWN_PATH
			? `${points.slice(0, SHOWN_PATH).join("")}…`
			: path;
	});

/**
 * Follows a path as a program in the merged checkout would, the disk answering
 * for what git does not track. Gives the place reached as a path of the tree
 * (`""`: the whole of it), or null for none of it. Links of one folder with one
 * target are followed once. Throws past either limit.
 */
function follower(root: string, tree: Tree) {
	const top = heldBytes(realPath(root) ?? root);
	const reach = commitFollower(
		root,
		tree,
		top,
		() => undefined,
		undefined,
		(read) => {
			if (read >= MAX_LINK_TARGETS) throw new TooManyLinks();
		},
	);
	const known = new Map<string, string | null | typeof UNFOLLOWED>();
	let asked = 0;
	let slice = performance.now();
	return async (path: string): Promise<string | null | typeof UNFOLLOWED> => {
		if (++asked > MAX_LINKS_FOLLOWED) throw new TooManyLinks();
		if (performance.now() - slice >= SLICE_MS) {
			await turn();
			slice = performance.now();
		}
		const entry = tree.entries.get(path);
		const alike =
			entry?.mode === SYMLINK_MODE
				? `${posix.dirname(path)}\0${entry.oid}`
				: `\0\0${path}`;
		const was = known.get(alike);
		if (was !== undefined) return was;
		const to = await reach(path);
		// Only what is proven not to be there is nothing: a program that counts
		// the links its own way may get past a loop.
		const at = typeof to === "object" ? to.at : UNFOLLOWED;
		known.set(alike, at);
		return at;
	};
}

type Follow = ReturnType<typeof follower>;

/** What of a tree the host would execute by way of its links. */
interface Reached {
	/** Paths of the tree, and folders of it, a change below which counts. */
	paths: Set<string>;
	/** What a `package.json` link leads to: judged as a manifest. */
	manifests: Set<string>;
	/** Protected paths that could not be followed. */
	unfollowed: string[];
}

/**
 * Adds the links at or below a folder of the tree, each folder looked into once
 * however often it is asked for.
 */
function linksBelow(links: readonly string[]) {
	interface Folder {
		links: string[];
		folders: string[];
	}
	const folders = new Map<string, Folder>();
	const all = new Set(links);
	const folder = (path: string): Folder => {
		let found = folders.get(path);
		if (found) return found;
		found = { links: [], folders: [] };
		folders.set(path, found);
		if (path !== ".") folder(posix.dirname(path)).folders.push(path);
		return found;
	};
	for (const link of links) folder(posix.dirname(link)).links.push(link);
	const given = new Set<string>();
	return (at: string, add: (link: string) => void): void => {
		if (all.has(at)) add(at);
		const left = [at];
		for (let path = left.pop(); path !== undefined; path = left.pop()) {
			const found = given.has(path) ? undefined : folders.get(path);
			if (!found) continue;
			given.add(path);
			for (const link of found.links) add(link);
			for (const sub of found.folders) left.push(sub);
		}
	};
}

/**
 * Follows every protected link of the tree, link after link, and every link
 * below what one of them reaches. `also` are paths to follow whatever the tree
 * holds under their names.
 */
async function reachedByLinks(
	tree: Tree,
	follow: Follow,
	isExtra: (path: string) => boolean,
	also: readonly string[],
): Promise<Reached> {
	const links = [...tree.entries]
		.filter(([, e]) => e.mode === SYMLINK_MODE)
		.map(([path]) => path);
	const out: Reached = {
		paths: new Set(),
		manifests: new Set(),
		unfollowed: [],
	};
	const queue = new Set(also);
	const below = linksBelow(links);
	/** The link a path that is only the way to a protected folder stands for. */
	const standsFor = new Map<string, string>();
	let slice = performance.now();
	for (const link of links) {
		if (performance.now() - slice >= SLICE_MS) {
			await turn();
			slice = performance.now();
		}
		const text = textOf(link);
		if (isHostExecutedPath(text) || isExtra(text)) queue.add(link);
		// A link on the way to a protected folder, such as `.github`.
		const name = posix.basename(text).toLowerCase();
		for (const [outer, inner] of HOST_EXECUTED_NESTED_DIRS) {
			if (name !== outer) continue;
			const path = `${link}/${heldBytes(inner)}`;
			standsFor.set(path, link);
			queue.add(path);
		}
		if (isPackageManifest(text)) {
			const to = await follow(link);
			if (typeof to === "string") out.manifests.add(to);
			// Which file holds its commands cannot be told.
			if (to === UNFOLLOWED) queue.add(link);
		}
	}
	// A set grows while it is walked, and gives each path once.
	for (const path of queue) {
		if (performance.now() - slice >= SLICE_MS) {
			await turn();
			slice = performance.now();
		}
		const to = await follow(path);
		if (to === null) continue;
		if (to === UNFOLLOWED) {
			out.unfollowed.push(textOf(standsFor.get(path) ?? path));
			out.paths.add("");
			continue;
		}
		out.paths.add(to);
		// Everything is held already: nothing below it needs following.
		if (to === "") continue;
		below(to, (link) => queue.add(link));
	}
	return out;
}

/** What git reads of a folder it takes for a repository. */
const REPOSITORY_PARTS = [
	"HEAD",
	"commondir",
	"config",
	"config.worktree",
	"objects",
	"refs",
	"info",
	"hooks",
	"modules",
	"worktrees",
];

/**
 * The paths that make a folder of the tree a repository to git, or that git
 * reads once it is one: a `HEAD` beside a `commondir`, or beside `objects` and
 * `refs`. Anyone's git run in such a folder may take it, and run what its
 * config names; mfw's own does not (`NO_IMPLICIT_BARE`). Judged by name alone.
 * `follow` are those to follow through the tree's links too; `unfollowed` the
 * `commondir` files whose folder cannot be told, so that every file counts.
 */
async function repositoryPaths(
	root: string,
	tree: Tree,
	follow: Follow,
): Promise<{ named: string[]; follow: string[]; unfollowed: string[] }> {
	const found: string[] = [];
	const further: string[] = [];
	const unfollowed: string[] = [];
	/** Any file of the tree may be in the folder `commondir` names. */
	const untold = (commondir: string) => {
		found.push("");
		unfollowed.push(textOf(commondir));
	};
	let slice = performance.now();
	let scanned = 0;
	for (const path of tree.entries.keys()) {
		if (++scanned % 1000 === 0 && performance.now() - slice >= SLICE_MS) {
			await turn();
			slice = performance.now();
		}
		if (posix.basename(path) !== "HEAD") continue;
		const at = posix.dirname(path);
		const under = (name: string) => posix.join(at, name);
		const there = (name: string) =>
			tree.entries.has(under(name)) || tree.folders.has(under(name));
		let common = tree.entries.get(under("commondir"));
		if (!common && !(there("objects") && there("refs"))) continue;
		const parts = REPOSITORY_PARTS.map(under);
		found.push(...parts);
		further.push(...parts);
		if (!common) continue;
		if (common.mode === SYMLINK_MODE) {
			const to = await follow(under("commondir"));
			common = typeof to === "string" ? tree.entries.get(to) : undefined;
		}
		const named = common
			? commonDirIn(await gitBytes(["cat-file", "blob", common.oid], root))
			: null;
		if (named === null) {
			untold(under("commondir"));
			continue;
		}
		// Taken from the repository's folder as git takes it, nothing collapsed.
		const folder = posix.isAbsolute(named)
			? heldBytes(named)
			: `${at}/${heldBytes(named)}`;
		const to = await follow(folder);
		if (to === UNFOLLOWED) {
			untold(under("commondir"));
			continue;
		}
		// A folder of its own that it names is the repository's, all of it.
		if (to === (at === "." ? "" : at)) continue;
		further.push(folder);
		if (to === "") found.push("");
	}
	return { named: found, follow: further, unfollowed };
}

/** The folder a `commondir` file names to git, or null for a path mfw does not use. */
function commonDirIn(bytes: Uint8Array): string | null {
	try {
		return commonDirText(bytes);
	} catch (e) {
		if (e instanceof RefusedPathError) return null;
		throw e;
	}
}

/**
 * Whether a path is one of `folders` or lies under one; the tree's root (`""`)
 * holds everything. Costs the folders of the path, however many are asked.
 */
function atOrUnder(folders: ReadonlySet<string>): (path: string) => boolean {
	if (folders.has("")) return () => true;
	return (path) => {
		for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
			if (folders.has(path.slice(0, end))) return true;
		}
		return false;
	};
}

/**
 * The protected part of `from..to`, or null when there is none. A symlink
 * change always counts, and so does a change behind a protected symlink. A
 * diff too large to list counts too, bound to the exact tree.
 */
export async function hostExecutedChange(
	root: string,
	from: string,
	to: string,
	/**
	 * This project's own protected paths: what its approved dev environment
	 * covers (`protectedEnvPaths`), such as a file the `.envrc` sources.
	 */
	extraProtected: readonly string[] | ((path: string) => boolean) = [],
): Promise<HostExecutedChange | null> {
	const isExtra =
		typeof extraProtected === "function"
			? extraProtected
			: (p: string) => extraProtected.includes(p);
	let entries: RawEntry[];
	let protectedBy: string[];
	let reached: Reached;
	let tooManyLinks = false;
	try {
		entries = parseRawDiff(
			await listedBytes(root, [
				"diff-tree",
				"-r",
				"-z",
				"--raw",
				"--no-renames",
				"--abbrev=40",
				from,
				to,
			]),
		);
		const landing = await treeOf(root, to);
		const follow = follower(root, landing);
		try {
			const repositories = await repositoryPaths(root, landing, follow);
			const listedExtra =
				typeof extraProtected === "function"
					? []
					: extraProtected.map(heldBytes);
			reached = await reachedByLinks(landing, follow, isExtra, [
				...listedExtra,
				...repositories.follow,
			]);
			reached.unfollowed.push(...repositories.unfollowed);
			protectedBy = [...repositories.named, ...reached.paths];
		} catch (e) {
			if (!(e instanceof TooManyLinks)) throw e;
			// What was not followed may reach any file.
			tooManyLinks = true;
			reached = { paths: new Set(), manifests: new Set(), unfollowed: [] };
			protectedBy = [""];
		}
	} catch (e) {
		const tree = await git(["rev-parse", "--verify", `${to}^{tree}`], root);
		if (tree.exitCode !== 0) throw e;
		return {
			paths: ["(the changed files could not be listed)"],
			fingerprint: `tree:${tree.stdout.trim()}`,
			unlisted: true,
		};
	}
	const hit: RawEntry[] = [];
	const guarded = atOrUnder(new Set(protectedBy));
	let slice = performance.now();
	for (const e of entries) {
		if (performance.now() - slice >= SLICE_MS) {
			await turn();
			slice = performance.now();
		}
		const path = textOf(e.path);
		if (
			isHostExecutedPath(path) ||
			isExtra(path) ||
			e.oldMode === SYMLINK_MODE ||
			e.newMode === SYMLINK_MODE ||
			guarded(e.path) ||
			((isPackageManifest(path) || reached.manifests.has(e.path)) &&
				(await manifestExecutionChanged(root, e)))
		) {
			hit.push(e);
		}
	}
	hit.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	if (hit.length === 0) return null;
	const hash = createHash("sha256");
	for (const e of hit) {
		hash.update(`${e.newMode} ${e.newOid} ${textOf(e.path)}\0`);
	}
	return {
		paths: hit.map((e) => textOf(e.path)),
		fingerprint: `sha256:${hash.digest("hex")}`,
		...(reached.unfollowed.length > 0
			? { unfollowed: [...new Set(reached.unfollowed)].sort() }
			: {}),
		...(tooManyLinks ? { tooManyLinks: true as const } : {}),
	};
}

/** `engine_kv` row behind the notify-after `dependency_change` inbox items. */
export const DEPENDENCY_CHANGES_KEY = "dependency_changes";
const MAX_DEPENDENCY_CHANGES = 20;

export interface DependencyChange {
	sha: string;
	runId: string;
	taskId: string | null;
	branch: string;
	target: string;
	paths: string[];
	at: number;
}

/** Dependency files in `from..to` that landed without a card. */
export async function landedDependencyPaths(
	root: string,
	from: string,
	to: string,
	held: readonly string[],
): Promise<string[]> {
	const listed = await gitComplete(
		["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, to],
		root,
	);
	return listed
		.split("\0")
		.filter((p) => p && isDependencyPath(p) && !held.includes(p))
		.sort();
}

export function readDependencyChanges(value: unknown): DependencyChange[] {
	const changes = (value as { changes?: unknown } | null | undefined)?.changes;
	return Array.isArray(changes) ? (changes as DependencyChange[]) : [];
}

/** Keep the newest few, in the transaction that records the merge. */
export async function recordDependencyChange(
	tx: Tx,
	change: DependencyChange,
): Promise<void> {
	const [row] = await tx
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, DEPENDENCY_CHANGES_KEY));
	const value = {
		changes: [...readDependencyChanges(row?.value), change].slice(
			-MAX_DEPENDENCY_CHANGES,
		),
	};
	await tx
		.insert(engineKv)
		.values({ key: DEPENDENCY_CHANGES_KEY, value, updatedAt: new Date() })
		.onConflictDoUpdate({
			target: engineKv.key,
			set: { value, updatedAt: new Date() },
		});
}

type Tx = Parameters<Parameters<ProjectDbHandle["withTx"]>[0]>[0];

/** Record a single-use approval for this run's exact protected content. */
export async function recordHostMergeApproval(
	tx: Tx,
	runId: string,
	fingerprint: string,
	actionId: string,
	/** The commit the decision was made on, for the audit trail. */
	commit?: string,
): Promise<void> {
	const key = hostMergeApprovalKey(runId);
	const value = {
		fingerprint,
		actionId,
		...(commit ? { commit } : {}),
		at: Date.now(),
	};
	await tx
		.insert(engineKv)
		.values({ key, value, updatedAt: new Date() })
		.onConflictDoUpdate({
			target: engineKv.key,
			set: { value, updatedAt: new Date() },
		});
}

/** The card no longer holds a merge: the job was settled or removed since the card was raised. */
export class HostMergeGoneError extends Error {
	constructor(cardId: string) {
		super(`card ${cardId} holds no merge`);
		this.name = "HostMergeGoneError";
	}
}

/**
 * The job's side of the owner's answer, inside the transaction that moves the
 * card out of `held`, so an answer and its effect cannot separate.
 */
export async function applyHostMergeDecision(
	tx: Tx,
	row: Pick<typeof brainActions.$inferSelect, "id" | "effects">,
	approved: boolean,
	reason: string,
): Promise<void> {
	const hold = (row.effects as { hostMerge?: HostMergeHold } | null)?.hostMerge;
	if (!hold) {
		// With no job to find, there is nothing to approve; a "no" still clears the card.
		if (!approved) return;
		throw new HostMergeGoneError(row.id);
	}
	const now = new Date();
	if (approved) {
		await recordHostMergeApproval(tx, hold.runId, hold.fingerprint, row.id);
		await tx
			.update(mergeJobs)
			.set({ state: "queued", error: null, updatedAt: now })
			.where(and(eq(mergeJobs.id, hold.jobId), eq(mergeJobs.state, "held")));
		return;
	}
	await tx
		.update(mergeJobs)
		.set({
			state: "parked",
			// At the budget: `retryParked` must not turn a "no" into another try.
			parkRetries: ESCALATE_AFTER_SWEEPS,
			error: `the owner declined this merge of host-executed files: ${reason}`,
			updatedAt: now,
		})
		.where(and(eq(mergeJobs.id, hold.jobId), eq(mergeJobs.state, "held")));
}
