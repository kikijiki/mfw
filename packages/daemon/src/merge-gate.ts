import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { ProjectDbHandle } from "@mfw/db/client";
import { type brainActions, engineKv, mergeJobs } from "@mfw/db/schema";
import { and, eq } from "drizzle-orm";
import {
	isDependencyPath,
	isHostExecutedPath,
	isPackageManifest,
} from "./brain-runtime/decision-rights.ts";
import {
	canonicalJson,
	MANIFEST_EXEC_FIELDS,
} from "./containment/dev-env-sources.ts";
import { git, gitComplete } from "./git.ts";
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

const SYMLINK_MODE = "120000";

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

interface TreeEntry {
	mode: string;
	oid: string;
	path: string;
}

/** Every file, link and submodule of `commit`'s tree. */
async function treeOf(root: string, commit: string): Promise<TreeEntry[]> {
	const listing = await gitComplete(
		["ls-tree", "-r", "-z", "--full-tree", commit],
		root,
	);
	return listing.split("\0").flatMap((record) => {
		const tab = record.indexOf("\t");
		const [mode, , oid] = record.slice(0, tab).split(" ");
		return tab < 0 || !mode || !oid
			? []
			: [{ mode, oid, path: record.slice(tab + 1) }];
	});
}

/** Where the tree's protected symlinks point, as repository paths. */
async function protectedLinkTargets(
	root: string,
	tree: readonly TreeEntry[],
): Promise<string[]> {
	const targets: string[] = [];
	for (const { mode, oid, path } of tree) {
		if (mode !== SYMLINK_MODE || !isHostExecutedPath(path)) continue;
		const link = await gitComplete(["cat-file", "blob", oid], root);
		const target = posix.normalize(posix.join(posix.dirname(path), link));
		if (!target.startsWith("..")) targets.push(target);
	}
	return targets;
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
 */
async function repositoryPaths(
	root: string,
	tree: readonly TreeEntry[],
): Promise<string[]> {
	const files = new Map(tree.map((e) => [e.path, e]));
	const folders = new Set<string>();
	for (const { path } of tree) {
		for (let at = posix.dirname(path); at !== "."; at = posix.dirname(at)) {
			folders.add(at);
		}
	}
	const found: string[] = [];
	for (const { path } of tree) {
		if (posix.basename(path) !== "HEAD") continue;
		const at = posix.dirname(path);
		const under = (name: string) => posix.join(at, name);
		const there = (name: string) =>
			files.has(under(name)) || folders.has(under(name));
		const common = files.get(under("commondir"));
		if (!common && !(there("objects") && there("refs"))) continue;
		found.push(...REPOSITORY_PARTS.map(under));
		if (!common) continue;
		const named = (
			await gitComplete(["cat-file", "blob", common.oid], root)
		).trim();
		const target = posix.normalize(posix.join(at, named));
		// A folder of its own that it names is the repository's, all of it.
		if (
			!posix.isAbsolute(named) &&
			!target.startsWith("..") &&
			target !== posix.normalize(at)
		) {
			found.push(target === "." ? "" : target);
		}
	}
	return found;
}

/** Whether `path` is `at` or lies under it; the tree's root holds everything. */
const isAtOrUnder = (path: string, at: string): boolean =>
	at === "" || path === at || path.startsWith(`${at}/`);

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
	let targets: string[];
	let repositories: string[];
	try {
		entries = parseRawDiff(
			await gitComplete(
				[
					"diff-tree",
					"-r",
					"-z",
					"--raw",
					"--no-renames",
					"--abbrev=40",
					from,
					to,
				],
				root,
			),
		);
		const landing = await treeOf(root, to);
		targets = await protectedLinkTargets(root, landing);
		repositories = await repositoryPaths(root, landing);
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
	for (const e of entries) {
		if (
			isHostExecutedPath(e.path) ||
			isExtra(e.path) ||
			e.oldMode === SYMLINK_MODE ||
			e.newMode === SYMLINK_MODE ||
			targets.some((t) => e.path === t || e.path.startsWith(`${t}/`)) ||
			repositories.some((p) => isAtOrUnder(e.path, p)) ||
			(isPackageManifest(e.path) && (await manifestExecutionChanged(root, e)))
		) {
			hit.push(e);
		}
	}
	hit.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	if (hit.length === 0) return null;
	const hash = createHash("sha256");
	for (const e of hit) hash.update(`${e.newMode} ${e.newOid} ${e.path}\0`);
	return {
		paths: hit.map((e) => e.path),
		fingerprint: `sha256:${hash.digest("hex")}`,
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
