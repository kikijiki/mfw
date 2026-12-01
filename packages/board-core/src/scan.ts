import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ConfinedDir, type PinnedDir, RefusedPathError } from "./confined.ts";
import { ownsPath } from "./ownership.ts";
import { gitReportedError, QUIET_GIT, quietGitEnv } from "./quiet-git.ts";
import { readRefusal } from "./repository.ts";

/**
 * Reads the files of a directory that is not necessarily the board's, for the
 * checks that look outside it. Deterministic by construction: the file list is
 * sorted, ignored files are the repository's own (`git ls-files`, so
 * `.gitignore` is honoured), symlinks and submodules are never followed, and
 * binary or oversized files are skipped and counted rather than guessed at.
 */

export interface ScannedFile {
	/** Relative to the scanned root, `/`-separated. */
	path: string;
	text: string;
}

export interface SkippedFile {
	path: string;
	reason: "too-large" | "binary";
}

export interface ScanResult {
	files: ScannedFile[];
	skipped: SkippedFile[];
}

/** Directories never entered when `root` is not a git work tree. */
const WALK_SKIP = new Set([".git", "node_modules", "target"]);

/** What git says where it leaves a folder out of a listing and still ends well. */
const LEFT_OUT = /^warning: could not open directory/m;

/** The refusals of a repository git does not open either. */
const GIT_REFUSES: ReadonlySet<string> = new Set([
	"git-unopened",
	"git-made-folder",
]);

/**
 * The root's files as git lists them, or null where git is not what says: there
 * is none, or the root is in no repository. Any other failure is thrown, and so
 * is a listing git reports an error about, or says it left a folder out of:
 * walking the folder instead, or taking part of the listing, would let a check
 * pass on files it never read.
 */
function gitFiles(root: string): string[] | null {
	// An index that is not that repository's own lists nobody's files here. What
	// git itself will not open is left to the listing, which says so.
	const refusal = readRefusal(root);
	if (refusal && !GIT_REFUSES.has(refusal.reason)) throw refusal;
	const r = spawnSync(
		"git",
		[...QUIET_GIT, "ls-files", "-co", "--exclude-standard", "-z"],
		{ cwd: root, env: quietGitEnv(), maxBuffer: 1 << 28 },
	);
	if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
		return null;
	}
	const said = r.stderr?.toString("utf8") ?? "";
	if (r.status !== 0 && /^fatal: not a git repository/m.test(said)) return null;
	if (
		r.error ||
		r.status !== 0 ||
		gitReportedError(said) ||
		LEFT_OUT.test(said)
	) {
		throw new RefusedPathError("git-unlisted", "git-listing", {
			root,
			said: said.trim().slice(0, 600) || String(r.error ?? r.status),
		});
	}
	return r.stdout
		.toString("utf8")
		.split("\0")
		.filter((p) => p.length > 0);
}

async function walk(root: string, dir = ""): Promise<string[]> {
	const out: string[] = [];
	let entries: import("node:fs").Dirent[];
	try {
		entries = await readdir(join(root, dir), { withFileTypes: true });
	} catch {
		return out;
	}
	for (const e of entries) {
		const rel = dir ? `${dir}/${e.name}` : e.name;
		if (e.isDirectory()) {
			if (!WALK_SKIP.has(e.name)) out.push(...(await walk(root, rel)));
		} else if (e.isFile()) {
			out.push(rel);
		}
	}
	return out;
}

/** A scanned root: no link below it is ever followed, folders included. */
export function scanFiles(root: string, canonical?: string): ConfinedDir {
	return new ConfinedDir(root, {
		area: "check-root",
		links: "none",
		offLimits: (segments) => segments.some((s) => s.toLowerCase() === ".git"),
		...(canonical ? { pinned: () => canonical } : {}),
	});
}

/** The text of every file under `root` matching one of `globs`, sorted by path. */
export async function scanRoot(
	root: string,
	globs: readonly string[],
	opts: { maxBytes: number; files?: ConfinedDir },
): Promise<ScanResult> {
	const guard = opts.files ?? scanFiles(root);
	const listed = gitFiles(root) ?? (await walk(root));
	const wanted = [...new Set(listed)]
		.filter((p) => globs.some((g) => ownsPath(g, p)))
		.sort();
	const result: ScanResult = { files: [], skipped: [] };
	// Sorted paths: one folder is opened once for the run of files in it.
	let heldFolder: string | null = null;
	let dir: PinnedDir | null = null;
	try {
		for (const path of wanted) {
			const folder = dirname(path);
			if (heldFolder !== folder) {
				await dir?.close();
				heldFolder = folder;
				dir = await guard.pin(resolve(root, folder)).catch(() => null);
			}
			if (!dir) continue; // gone, or reached through a link
			const name = path.slice(path.lastIndexOf("/") + 1);
			let st: import("node:fs").Stats;
			try {
				st = await dir.lstat(name);
			} catch {
				continue; // listed by the index but gone from the work tree
			}
			if (!st.isFile()) continue; // symlink, directory, submodule: never followed
			if (st.size > opts.maxBytes) {
				result.skipped.push({ path, reason: "too-large" });
				continue;
			}
			let buf: Buffer;
			try {
				buf = await dir.readFile(name);
			} catch {
				continue; // it changed under the scan: not read
			}
			if (buf.subarray(0, 8000).includes(0)) {
				result.skipped.push({ path, reason: "binary" });
				continue;
			}
			result.files.push({ path, text: buf.toString("utf8") });
		}
	} finally {
		await dir?.close();
	}
	return result;
}
