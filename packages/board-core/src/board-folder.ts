/**
 * The way to a board folder somebody named: a setting of mfw's, `--config` or
 * `MFW_BOARD`. The path is theirs, so it may lead anywhere. A link on the way
 * need not be theirs: one that a git repository carries may not take the board
 * outside that repository. A link the repository does not carry is its owner's.
 * The server and the board CLI judge with this one function.
 */

import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { RefusedPathError } from "./confined.ts";
import { entryAt, unlessAbsentLater } from "./presence.ts";
import { gitReportedError, QUIET_GIT, quietGitEnv } from "./quiet-git.ts";
import type { RefusalCode, RefusalFacts } from "./refusal-text.ts";
import { readRefusal } from "./repository.ts";
import {
	heldPath,
	looking,
	pathText,
	realPath,
	saidOf,
} from "./repository-path.ts";

/** Like the kernel's: more links than this on one path is a loop. */
const MAX_LINKS = 40;

/** How git's listing begins the entry of a symbolic link. */
const LINK_MODE = Buffer.from("120000 ");

interface JudgeOptions {
	/** The git to ask (default: `git` on PATH). */
	git?: string;
}

/**
 * Whether the repository at `repo` carries a link at `rel`; null when git cannot
 * say. It can exit 0 and list nothing when it could not read what it had to (a
 * folded folder whose tree is missing), so a reported error is no answer either.
 */
async function carriesLink(
	repo: string,
	rel: string,
	git: string,
): Promise<boolean | null> {
	try {
		// An index that is not that repository's own says nothing about it.
		if (readRefusal(repo, git)) return null;
		const child = Bun.spawn(
			[git, ...QUIET_GIT, "ls-files", "--stage", "-z", "--", rel],
			{
				cwd: repo,
				env: quietGitEnv(),
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [listed, said] = await Promise.all([
			new Response(child.stdout).arrayBuffer(),
			new Response(child.stderr).text(),
		]);
		if ((await child.exited) !== 0 || gitReportedError(said)) {
			return null;
		}
		// "<mode> <object> <stage>\t<path>": a path below `rel` is listed too, so
		// only a link entry for exactly this name counts, compared as bytes.
		const entries = Buffer.from(listed);
		const wanted = Buffer.from(rel);
		for (let from = 0; from < entries.length; ) {
			const end = entries.indexOf(0, from);
			const entry = entries.subarray(from, end === -1 ? entries.length : end);
			from = end === -1 ? entries.length : end + 1;
			const path = entry.subarray(entry.indexOf(9) + 1);
			if (entry.subarray(0, 7).equals(LINK_MODE) && path.equals(wanted)) {
				return true;
			}
		}
		return false;
	} catch {
		return null;
	}
}

/** The nearest folder at or above `dir` that is a git work tree, or null. */
function enclosingRepository(dir: string): string | null {
	for (let at = dir; ; at = dirname(at)) {
		if (entryAt(join(at, ".git"))) return at;
		if (dirname(at) === at) return null;
	}
}

const within = (base: string, path: string): boolean => {
	const rel = relative(base, path);
	return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
};

const parts = (path: string): string[] =>
	path.split(sep).filter((p) => p !== "" && p !== ".");

/**
 * Where `boardDir` really is, if it may be used. The path is walked one name at
 * a time, so every link on the way is judged where it lies, including a link
 * reached only through another one.
 */
export async function judgeBoardLinks(
	boardDir: string,
	opts: JudgeOptions = {},
): Promise<string> {
	const board = heldPath(resolve(boardDir));
	const refuse = (reason: RefusalCode, about: RefusalFacts): never => {
		throw new RefusedPathError(reason, "board-folder", about);
	};
	const queue = parts(board);
	// Always a path with no link in it.
	let at: string = sep;
	let followed = 0;
	while (queue.length > 0) {
		const name = queue.shift() as string;
		if (name === "..") {
			at = dirname(at);
			continue;
		}
		const next = join(at, name);
		const st = await unlessAbsentLater(next, lstat(next)).catch((e: unknown) =>
			refuse("git-part-unread", { path: board, said: saidOf(e) }),
		);
		// Not there: the final `realpath` says so.
		if (!st) break;
		if (!st.isSymbolicLink()) {
			at = next;
			continue;
		}
		if (++followed > MAX_LINKS) refuse("link-loop", { path: board });
		const repo = looking(next, () => enclosingRepository(at));
		if (repo) {
			const link = relative(repo, next);
			const carried = await carriesLink(repo, link, opts.git ?? "git");
			if (carried !== false) {
				const leads = realPath(next) ?? (await realpath(next));
				if (!within(repo, leads)) {
					refuse(carried ? "board-link-committed" : "board-link-unknown", {
						root: repo,
						path: board,
						link,
						target: leads,
					});
				}
			}
		}
		const to = pathText(await readlink(next, { encoding: "buffer" }));
		if (isAbsolute(to)) at = sep;
		queue.unshift(...parts(to));
	}
	// Where it leads nowhere, `realpath` says what is wrong with it.
	return realPath(board) ?? (await realpath(board));
}
