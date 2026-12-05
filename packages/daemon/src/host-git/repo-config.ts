/**
 * The audit every host git call passes first: which repository git would take
 * (`repository.ts`), and an allowlist for that repository's own config.
 *
 * A denylist of keys that run programs cannot be complete: git 2.54 added
 * `hook.<name>.command`, which `core.hooksPath` does not disable. So the
 * repository's config files are read and refused unless each key is one this
 * list names. The operator's global and system config are theirs and are not
 * audited.
 *
 * The files are read with `git config --file`, which neither follows includes
 * nor runs anything. An unreadable config counts as a refusal.
 *
 * Git also goes into repositories inside the work tree (`gitlinks.ts`), where
 * their config decides what runs. They are held to the same rules.
 */
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	entryAt,
	errorText,
	type FoundRepository,
	foldersIn,
	looking,
	NO_IMPLICIT_BARE,
	NO_TRANSPORT_ENV,
	pathText,
	REPOSITORY_REDIRECTS,
	RefusedPathError,
	realPath,
	recordedAt,
	type StoreWatch,
	saidOf,
	shownBytes,
	storeRefusal,
	targetAt,
	whereThere,
} from "@mfw/board-core";
import { runProc } from "../proc.ts";
import { requireHostTool } from "../sandbox.ts";
import { hostGitEnv } from "./environment.ts";
import { gitlinksOf, stampOf } from "./gitlinks.ts";
import { findRepository } from "./repository.ts";

export interface RepoConfigRefusal {
	keys: string[];
	message: string;
	/** Set where the refusal is one of mfw's framed ones. */
	error?: RefusedPathError;
	/** Set for keys outside the list: which, and the first file with one. */
	disallowed?: { keys: string[]; file: string };
}

const EXACT = new Set([
	"core.repositoryformatversion",
	"core.filemode",
	"core.bare",
	"core.logallrefupdates",
	"core.ignorecase",
	"core.precomposeunicode",
	"core.symlinks",
	"core.sparsecheckout",
	"core.sparsecheckoutcone",
	// Inert: every host git call pins both with `-c`.
	"core.hookspath",
	"core.fsmonitor",
	"extensions.objectformat",
	"extensions.worktreeconfig",
	"extensions.refstorage",
	// What `git worktree add` writes for a worktree linked by relative paths.
	"extensions.relativeworktrees",
	"lfs.repositoryformatversion",
	"user.name",
	"user.email",
	"init.defaultbranch",
	"pull.rebase",
	"pull.ff",
	"push.default",
	"fetch.prune",
	"merge.conflictstyle",
	"diff.algorithm",
	"diff.renames",
	"rerere.enabled",
	"rerere.autoupdate",
	"uploadpack.allowanysha1inwant",
]);

/** `<section>.<subsection>.<variable>` shapes whose values are data. */
const SUBSECTION: readonly RegExp[] = [
	// The push target comes from the daemon home, never from `remote.*.url`.
	/^remote\..+\.(?:url|fetch|tagopt|prune)$/,
	/^branch\..+\.(?:remote|merge|rebase|description|vscode-merge-base)$/,
];
const SECTION: readonly RegExp[] = [
	// Ownership stamps the worktree code writes; data, never run.
	/^mfw\.owner-[a-z-]+$/,
	/^advice\.[a-z0-9-]+$/,
	/^color\.[a-z.-]+$/,
];

/** Section and variable names are case-insensitive; a subsection is not. */
function normalizeKey(key: string): string {
	const first = key.indexOf(".");
	const last = key.lastIndexOf(".");
	if (first < 0) return key.toLowerCase();
	if (first === last) return key.toLowerCase();
	return `${key.slice(0, first).toLowerCase()}${key.slice(first, last)}${key.slice(last).toLowerCase()}`;
}

export function isAllowedRepoConfigKey(key: string): boolean {
	const k = normalizeKey(key);
	return (
		EXACT.has(k) ||
		SUBSECTION.some((re) => re.test(k)) ||
		SECTION.some((re) => re.test(k))
	);
}

interface CachedAudit {
	stamp: string;
	keys: string[] | null;
}
const audits = new Map<string, CachedAudit>();
const MAX_CACHED = 512;

/** The keys of one config file, or null when it cannot be read. */
async function keysOf(path: string): Promise<string[] | null> {
	let stamp: string;
	// `git config --file` would block on a FIFO until its timeout.
	try {
		stamp = stampOf(path);
		if (stamp === "absent") return [];
		if (!statSync(path).isFile()) return null;
	} catch {
		// What cannot be looked at is not a config that names nothing.
		return null;
	}
	const hit = audits.get(path);
	if (hit?.stamp === stamp) return hit.keys;
	const r = await runProc(
		[
			requireHostTool("git"),
			...NO_IMPLICIT_BARE,
			"config",
			"--file",
			path,
			"--list",
			"--name-only",
			"-z",
		],
		{
			// Outside any repository: a hostile `core.worktree` must not break the read.
			cwd: "/",
			env: {
				PATH: process.env.PATH ?? "",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				HOME: "/nonexistent",
				...NO_TRANSPORT_ENV,
			},
		},
	);
	const keys =
		r.exitCode === 0 && !r.truncated
			? r.stdout.split("\0").filter(Boolean)
			: null;
	if (audits.size >= MAX_CACHED) audits.clear();
	// Re-stat: a file that changed during the read is not cached as clean.
	if (stampOf(path) === stamp) audits.set(path, { stamp, keys });
	return keys;
}

type Audit =
	| { repository: FoundRepository | null }
	| { refusal: RepoConfigRefusal };

/** Which repositories inside a work tree to check beside the one git takes. */
export type Inside = "none" | "recorded" | "present";

/**
 * The repository a command run in `cwd` with `env` would use, checked, or why
 * it must not run. A caller runs its command on what is named here. `inside` is
 * for a command git may go further with: the repositories `recorded` in that
 * one, and in theirs, or every one `present` in its work tree. `stores` also
 * looks through the large-file and annex stores of the repository and of those
 * recorded in it, which takes as long as they are large.
 */
export async function auditRepository(
	cwd: string,
	env: Record<string, string>,
	opts: { inside?: Inside; stores?: boolean; queued?: () => void } = {},
): Promise<Audit> {
	const { inside = "none", stores = false, queued } = opts;
	const watch: Stores = stores ? { queued } : false;
	// Thrown by a path on the way that mfw does not use, or cannot look up.
	const thrown = (e: unknown): RepoConfigRefusal => {
		if (!(e instanceof RefusedPathError)) throw e;
		return { keys: [], message: errorText(e), error: e };
	};
	const audit = await auditOne(cwd, env, watch).catch((e: unknown) => ({
		refusal: thrown(e),
	}));
	if (inside === "none" || "refusal" in audit || !audit.repository) {
		return audit;
	}
	const outer = audit.repository;
	const refusal = await (inside === "recorded"
		? recordedRefusal(outer, env, watch)
		: presentRefusal(outer, env)
	).catch(thrown);
	return refusal ? { refusal } : audit;
}

/** Whether the large-file stores are looked through, and who hears of a wait. */
type Stores = false | StoreWatch;

/** The repository git takes in `cwd`, and its config. */
async function auditOne(
	cwd: string,
	env: Record<string, string>,
	stores: Stores = false,
): Promise<Audit> {
	// First: git would sit on a pipe or a device until it was ended.
	const special = specialFileNear(cwd);
	if (special) return { refusal: unreadable(special) };
	const found = await findRepository(cwd, env);
	if ("refusal" in found) {
		const error = found.refusal;
		// A key can be why git cannot open it: the key is the better thing to name.
		const key =
			error.reason === "git-unopened" ? await configRefusalNear(cwd) : null;
		return {
			refusal: key ?? { keys: [], message: errorText(error), error },
		};
	}
	if (!found.repository) return found;
	const refusal = await configRefusal(found.repository);
	if (refusal) return { refusal };
	if (!stores) return found;
	const { gitDir, commonDir } = found.repository;
	const part = await storeRefusal(gitDir, commonDir, undefined, stores);
	return part
		? { refusal: { keys: [], message: errorText(part), error: part } }
		: found;
}

/**
 * Why host git must not run in `cwd`, or null when nothing stands against it:
 * the repository there and every one git could go into from it. Attaching a
 * project also asks about its `stores`, and hears where that has to wait.
 */
export async function repoConfigRefusal(
	cwd: string,
	opts: { stores?: boolean; queued?: () => void } = {},
): Promise<RepoConfigRefusal | null> {
	const audit = await auditRepository(cwd, hostGitEnv(), {
		inside: "recorded",
		...opts,
	});
	return "refusal" in audit ? audit.refusal : null;
}

const MAX_NESTED = 200;

const insideUnknown = (folder: string, said: string): RepoConfigRefusal => {
	const error = new RefusedPathError("git-inside-unknown", "git-inside", {
		path: folder,
		said,
	});
	return { keys: [], message: errorText(error), error };
};

/**
 * The environment git has inside a repository it goes into: it asks which that
 * is as its own, without the variables the command was given.
 */
function ownEnv(env: Record<string, string>): Record<string, string> {
	const own = { ...env };
	for (const name of REPOSITORY_REDIRECTS) delete own[name];
	return own;
}

/**
 * The repository git takes in a folder inside a work tree, held to the rules
 * the project's own is held to, or why it is refused.
 */
async function auditInside(
	folder: string,
	real: string,
	env: Record<string, string>,
	stores: Stores = false,
): Promise<{ repository: FoundRepository } | { refusal: RepoConfigRefusal }> {
	const audit = await auditOne(folder, env, stores);
	if ("refusal" in audit) {
		const { disallowed } = audit.refusal;
		return {
			refusal: disallowed ? insideConfig(folder, disallowed) : audit.refusal,
		};
	}
	const found = audit.repository;
	return found?.workTree === real
		? { repository: found }
		: { refusal: insideUnknown(folder, "git takes another repository there") };
}

/**
 * Why a repository recorded inside this one is refused, or one recorded inside
 * that, and so on inward.
 */
async function recordedRefusal(
	outer: FoundRepository,
	env: Record<string, string>,
	stores: Stores,
): Promise<RepoConfigRefusal | null> {
	const own = ownEnv(env);
	const seen = new Set<string>();
	const queue = [{ repository: outer, env }];
	for (let next = queue.shift(); next; next = queue.shift()) {
		const { workTree } = next.repository;
		if (!workTree) continue;
		const links = await gitlinksOf({ ...next.repository, workTree }, next.env);
		if ("refusal" in links) {
			const error = links.refusal;
			return { keys: [], message: errorText(error), error };
		}
		for (const path of links.paths) {
			const folder = join(workTree, path);
			// As git: with nothing at `.git` there is no repository to go into.
			// Walked, so that no link on the way is followed as mfw's own.
			const dot = join(folder, ".git");
			if (recordedAt(folder, () => whereThere(dot)) === null) continue;
			const real = realPath(folder);
			if (real === null) return insideUnknown(folder, "it cannot be followed");
			if (seen.has(real)) continue;
			seen.add(real);
			if (seen.size > MAX_NESTED) {
				return insideUnknown(
					folder,
					`there are more than ${MAX_NESTED} of them`,
				);
			}
			const audit = await auditInside(folder, real, own, stores);
			if ("refusal" in audit) return audit.refusal;
			queue.push({ repository: audit.repository, env: own });
		}
	}
	return null;
}

/**
 * Why a repository anywhere in this one's work tree is refused. Git goes into
 * none but a folder that holds a `.git`, whatever records it and whenever it
 * did, and reaches none through a link. Folders are read by their bytes: any
 * name will do for one that holds no repository.
 */
async function presentRefusal(
	outer: FoundRepository,
	env: Record<string, string>,
): Promise<RepoConfigRefusal | null> {
	const { workTree } = outer;
	if (!workTree) return null;
	const own = ownEnv(env);
	const top = Buffer.from(workTree);
	const folders: Buffer[] = [top];
	let found = 0;
	for (const folder of folders) {
		let inner: Buffer[];
		let holds: boolean;
		try {
			holds =
				folder !== top && entryAt(Buffer.concat([folder, DOT_GIT])) !== null;
			inner = await foldersIn(folder);
		} catch (e) {
			return insideUnknown(shownBytes(folder), saidOf(e));
		}
		for (const path of inner) {
			if (!path.subarray(folder.length).equals(DOT_GIT)) folders.push(path);
		}
		if (!holds) continue;
		const path = pathText(folder);
		if (++found > MAX_NESTED) {
			return insideUnknown(path, `there are more than ${MAX_NESTED} of them`);
		}
		const real = realPath(path);
		if (real === null) return insideUnknown(path, "it cannot be followed");
		const audit = await auditInside(path, real, own);
		if ("refusal" in audit) return audit.refusal;
	}
	return null;
}

const DOT_GIT = Buffer.from("/.git");

function insideConfig(
	folder: string,
	disallowed: { keys: string[]; file: string },
): RepoConfigRefusal {
	const error = new RefusedPathError("git-inside-config", "git-inside", {
		path: folder,
		root: disallowed.file,
		said: disallowed.keys.join(", "),
	});
	return { keys: disallowed.keys, message: errorText(error), error };
}

const unreadable = (file: string): RepoConfigRefusal => ({
	keys: [file],
	message: `refusing to run git: cannot read ${file}. Fix: repair that file with \`git config --file\`.`,
});

/** What a folder git is run in, or one above it, holds at `path`. */
const inRunFolder = (path: string) =>
	looking(path, () => targetAt(path), "git-lookup");

/** The nearest `.git` above `cwd` that leads to something, whatever it is. */
function dotGitNear(cwd: string): { dot: string; folder: boolean } | null {
	// Where `cwd` is no folder nothing runs there, and the command says so.
	if (!inRunFolder(cwd)?.isDirectory()) return null;
	for (let at = cwd; ; at = dirname(at)) {
		const dot = join(at, ".git");
		const st = inRunFolder(dot);
		if (st) {
			if (!st.isDirectory() && !st.isFile()) return { dot, folder: false };
			return { dot, folder: st.isDirectory() };
		}
		if (at === dirname(at)) return null;
	}
}

/**
 * What git would open at the nearest `.git` that is neither a file nor, for
 * `.git` itself, a folder: a pipe or a device. It can only refuse a call.
 */
function specialFileNear(cwd: string): string | null {
	const near = dotGitNear(cwd);
	if (!near) return null;
	const { dot, folder } = near;
	const special = (file: string) => {
		const st = inRunFolder(file);
		return st !== null && !st.isFile();
	};
	if (!folder) return special(dot) ? dot : null;
	return (
		["HEAD", "commondir", "config", "config.worktree"]
			.map((name) => join(dot, name))
			.find(special) ?? null
	);
}

/**
 * What the config of the nearest `.git` folder above `cwd` is refused for, for
 * a repository git could not open. It can only name why the call is refused,
 * never let one through.
 */
async function configRefusalNear(
	cwd: string,
): Promise<RepoConfigRefusal | null> {
	const near = dotGitNear(cwd);
	return near?.folder
		? configRefusal({
				gitDir: near.dot,
				commonDir: near.dot,
				workTree: dirname(near.dot),
			})
		: null;
}

/**
 * Git writes `core.worktree` for a submodule, and it moves the work tree. It is
 * allowed only where a `.git` file led to the repository and its own record
 * shows the folder to be its work tree (`byGitFile`): the folder git then works
 * in has been checked, whatever else the key says.
 */
async function configRefusal(
	dirs: FoundRepository,
): Promise<RepoConfigRefusal | null> {
	const owns = (key: string) =>
		dirs.byGitFile === true && normalizeKey(key) === "core.worktree";
	const files = new Set([
		join(dirs.commonDir, "config"),
		join(dirs.commonDir, "config.worktree"),
		join(dirs.gitDir, "config.worktree"),
	]);
	const bad = new Set<string>();
	let where = "";
	for (const file of files) {
		const keys = await keysOf(file);
		if (keys === null) return unreadable(file);
		for (const key of keys) {
			if (isAllowedRepoConfigKey(key) || owns(key)) continue;
			bad.add(key);
			where ||= file;
		}
	}
	if (bad.size === 0) return null;
	const keys = [...bad].sort();
	return {
		keys,
		disallowed: { keys, file: where },
		message: `refusing to run git: the repository's config sets keys mfw does not allow (${keys.join(", ")}). Fix: remove them with \`git config --unset\`, or move them to your global git config if you set them yourself.`,
	};
}
