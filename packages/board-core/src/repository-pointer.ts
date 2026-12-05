/**
 * Whether what leads git from a folder to its repository, and every part of
 * that repository, is that folder's own. A copy or an unpacked archive can
 * bring a `.git` file, a `commondir`, a link or a list of borrowed objects, and
 * git follows each of them into whatever they name: another repository's index
 * and branches are then written, or its objects read. So a pointer is followed
 * only where the repository it leads to records this very folder.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { RefusedPathError } from "./confined.ts";
import { entryAt, targetAt, unlessAbsent } from "./presence.ts";
import { NO_IMPLICIT_BARE, NO_TRANSPORT_ENV } from "./quiet-git.ts";
import type { RefusalArea, RefusalCode } from "./refusal-text.ts";
import { linkedOut } from "./repository-links.ts";
import {
	fromFolder,
	pathText,
	realPath,
	shownBytes,
	unlooked,
	whereThere,
	writtenIn,
} from "./repository-path.ts";

export const isAtOrUnder = (path: string, folder: string): boolean =>
	path === folder || path.startsWith(`${folder}${sep}`);

/** The bytes of a link's own target, for a message. */
const targetOf = (link: string): string =>
	shownBytes(readlinkSync(link, { encoding: "buffer" }));

const refused = (
	code: RefusalCode,
	area: RefusalArea,
	facts: ConstructorParameters<typeof RefusedPathError>[2],
) => new RefusedPathError(code, area, facts);

/** Longer than anything git writes in one of these files. */
const MAX_SMALL_FILE = 64 * 1024;

/** All git takes off the end of a path in one of its files: no other space. */
function withoutLineEnds<T extends Uint8Array>(bytes: T): T {
	let end = bytes.length;
	while (end > 0 && (bytes[end - 1] === 10 || bytes[end - 1] === 13)) end--;
	return bytes.subarray(0, end) as T;
}

/**
 * What one of git's small files holds, without its last line end; undefined
 * where it is proven that there is none, null where what is there is no small
 * file. Throws where mfw cannot tell.
 */
function smallFile(file: string): Buffer | null | undefined {
	const st = targetAt(file);
	if (!st) return undefined;
	if (!st.isFile() || st.size > MAX_SMALL_FILE) return null;
	const bytes = unlessAbsent(file, () => readFileSync(file));
	return bytes === null ? undefined : withoutLineEnds(bytes);
}

/** The path one of git's small files holds, or null where it cannot be read. */
export function namedIn(file: string): string | null {
	const held = smallFile(file);
	return held ? pathText(held) : null;
}

/**
 * The path the `commondir` file of `gitDir` names, as git reads it: its bytes
 * without the line ends at their end. Null where there is none; throws for one
 * that cannot be read, or names a path mfw does not use.
 */
export function namedCommonDir(gitDir: string): string | null {
	const file = join(gitDir, "commondir");
	if (!entryAt(file)) return null;
	const held = smallFile(file);
	if (!held) {
		throw refused("git-part-unread", "git-unread", {
			path: file,
			said: "it is no small file that can be read",
		});
	}
	return commonDirText(held);
}

/**
 * What the bytes of a `commondir` file name, in git's order: the line ends come
 * off the end of the file, and what is left is read up to a NUL.
 */
export function commonDirText(bytes: Uint8Array): string {
	const held = withoutLineEnds(bytes);
	const nul = held.indexOf(0);
	return pathText(nul < 0 ? held : held.subarray(0, nul));
}

/** How a `.git` file begins; the path git is led to follows. */
const GIT_FILE = Buffer.from("gitdir: ");

/** The path a `.git` file names, or null where it is none. Throws for an odd one. */
export function namedByGitFile(dot: string): string | null {
	const held = smallFile(dot);
	if (!held?.subarray(0, GIT_FILE.length).equals(GIT_FILE)) return null;
	const path = held.subarray(GIT_FILE.length);
	return path.length === 0 || path.includes(10) ? null : pathText(path);
}

/** The git directory the `.git` in `folder` leads to, as git reads it. */
function leadsTo(folder: string): string | null {
	const dot = join(folder, ".git");
	// Followed first: `statSync` would follow a link as mfw's own process.
	const real = whereThere(dot);
	if (real === null) return null;
	if (targetAt(real)?.isDirectory()) return real;
	const named = namedByGitFile(dot);
	return named === null
		? null
		: writtenIn(dot, () => whereThere(fromFolder(folder, named)));
}

/** The nearest folder at or above `cwd` whose `.git` leads to `gitDir`. */
function pointingFolder(cwd: string, gitDir: string): string | null {
	for (let at = realPath(cwd) ?? cwd; ; at = dirname(at)) {
		if (leadsTo(at) === gitDir) return at;
		if (at === dirname(at)) return null;
	}
}

/** A work tree, and the config file that names it. */
interface Recorded {
	file: string;
	path: string;
}

const isAt = ({ file, path }: Recorded, folder: string): boolean =>
	writtenIn(file, () => realPath(path)) === folder;

/**
 * Every folder the git directory's own config files name as its work tree, or
 * null where git cannot read them. `git config --file` follows no include and
 * runs nothing.
 */
function recordedWorkTrees(gitDir: string, git: string): Recorded[] | null {
	const trees: Recorded[] = [];
	for (const name of ["config", "config.worktree"]) {
		const file = join(gitDir, name);
		const held = smallFile(file);
		if (held === undefined) continue;
		if (held === null) return null;
		const r = spawnSync(
			git,
			[...NO_IMPLICIT_BARE, "config", "--file", file, "-z", "--get-all"].concat(
				"core.worktree",
			),
			{
				cwd: "/",
				env: {
					PATH: process.env.PATH ?? "",
					HOME: "/nonexistent",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
					...NO_TRANSPORT_ENV,
				},
				timeout: 10_000,
			},
		);
		if (r.status === 1) continue; // not set
		if (r.status !== 0) return null;
		for (let start = 0, end: number; ; start = end + 1) {
			end = r.stdout.indexOf(0, start);
			if (end === -1) break;
			const named = pathText(r.stdout.subarray(start, end));
			trees.push({ file, path: fromFolder(gitDir, named) });
		}
	}
	return trees;
}

export interface Pointed {
	gitDir: string;
	commonDir: string;
	workTree: string | null;
}

/**
 * What the pointer rule found: refused, or that the folder owns the repository.
 * `byGitFile` where a `.git` file led there and the repository's own record
 * showed the folder to be its work tree.
 */
export type PointerJudgement =
	| { refusal: RefusedPathError }
	| { byGitFile: boolean };

/**
 * Whether the folder git took the repository from owns it. Its `.git` is the git
 * directory itself, with no `commondir`; or a file naming a linked worktree's
 * part that the repository records as this folder's; or a file naming a git
 * directory whose own config names this folder as its work tree (a submodule,
 * and a git directory kept apart that was told so).
 */
export function judgePointer(
	cwd: string,
	found: Pointed,
	git: string,
): PointerJudgement {
	const gitDir = realPath(found.gitDir);
	const commonDir = realPath(found.commonDir);
	if (gitDir === null || commonDir === null) {
		return {
			refusal: refused("git-unproven", "git-pointer", {
				root: cwd,
				target: found.gitDir,
			}),
		};
	}
	const folder = pointingFolder(cwd, gitDir);
	const unproven = () => ({
		refusal: refused("git-unproven", "git-pointer", {
			root: folder ?? cwd,
			target: gitDir,
		}),
	});
	const another = (named?: string) => ({
		refusal: refused("git-other-folder", "git-pointer-other", {
			root: folder ?? cwd,
			target: gitDir,
			...(named === undefined ? {} : { path: named }),
		}),
	});
	if (!folder) return unproven();
	const dot = join(folder, ".git");
	// Also where git answers with no work tree, as it does for a bare one.
	if (lstatSync(dot).isSymbolicLink()) {
		return {
			refusal: refused("git-linked", "git-link", {
				link: dot,
				target: targetOf(dot),
			}),
		};
	}
	if (found.workTree && realPath(found.workTree) !== folder) {
		return another(found.workTree);
	}
	if (statSync(dot).isDirectory()) {
		if (commonDir !== gitDir) {
			return {
				refusal: refused("git-commondir", "git-part", {
					path: join(gitDir, "commondir"),
					target: commonDir,
				}),
			};
		}
		// Git answers with no work tree where its config puts one elsewhere.
		if (!found.workTree && !isAtOrUnder(realPath(cwd) ?? cwd, gitDir)) {
			const trees = recordedWorkTrees(gitDir, git);
			const wrong = trees?.find((tree) => !isAt(tree, folder));
			if (!trees || wrong !== undefined) return another(wrong?.path);
		}
		return { byGitFile: false };
	}
	if (commonDir !== gitDir) {
		// A linked worktree: the repository's record of it names this `.git`.
		const record = namedIn(join(gitDir, "gitdir"));
		if (dirname(gitDir) !== join(commonDir, "worktrees") || record === null) {
			return unproven();
		}
		const named = fromFolder(gitDir, record);
		const led = writtenIn(join(gitDir, "gitdir"), () => realPath(named));
		return led === dot ? { byGitFile: true } : another(named);
	}
	const trees = recordedWorkTrees(gitDir, git);
	if (!trees?.length) return unproven();
	const wrong = trees.find((tree) => !isAt(tree, folder));
	return wrong === undefined ? { byGitFile: true } : another(wrong.path);
}

/**
 * A `hooks` that is a link leading out of the git directory. mfw's git runs no
 * hook, but `git init` writes the sample hooks through such a link: asked
 * before a command that does.
 */
export function hooksLeadOut(
	gitDir: string,
	commonDir: string,
): RefusedPathError | null {
	const own = [gitDir, commonDir].map((dir) => realPath(dir) ?? dir);
	for (const dir of new Set(own)) {
		const hooks = join(dir, "hooks");
		if (!entryAt(hooks)?.isSymbolicLink()) continue;
		const leads = realPath(hooks);
		if (leads === null || !own.some((one) => isAtOrUnder(leads, one))) {
			return refused("git-part-linked", "git-part", {
				path: hooks,
				target: targetOf(hooks),
			});
		}
	}
	return null;
}

/**
 * Why `git init` must not run in `cwd`, where git took `found`: it writes
 * through a `hooks` link and through a `.git` link. A `.git` folder there, a
 * repository yet or not, must be its own throughout: git init follows its
 * links, and a `commondir` in it to another folder. Another folder named to the
 * command is not looked at.
 */
export function initRefusal(
	cwd: string,
	found: Pointed | null,
): RefusedPathError | null {
	const dot = join(cwd, ".git");
	try {
		const taken = found && hooksLeadOut(found.gitDir, found.commonDir);
		if (taken) return taken;
		const st = entryAt(dot);
		if (st?.isSymbolicLink()) {
			return refused("git-linked", "git-link", {
				link: dot,
				target: targetOf(dot),
			});
		}
		return st?.isDirectory()
			? (borrowedPart(dot, dot) ?? hooksLeadOut(dot, dot))
			: null;
	} catch (e) {
		return unlooked(dot, e);
	}
}

/**
 * A part of the git directory that is another's: a link that leads out of it,
 * which git writes through, a `commondir` that does not lead to `commonDir`, or
 * objects borrowed from elsewhere. What lies below the stores is
 * `storeRefusal`'s. Throws for a path on the way that mfw does not use.
 */
export function borrowedPart(
	gitDir: string,
	commonDir: string,
): RefusedPathError | null {
	const linked = linkedOut(gitDir, commonDir);
	if (linked) return linked;
	// Git's answer shows where this file led git, not what it will lead to.
	const common = namedCommonDir(gitDir);
	if (common !== null) {
		const file = join(gitDir, "commondir");
		const named = fromFolder(gitDir, common);
		const led = writtenIn(file, () => realPath(named));
		if (led === null || led !== realPath(commonDir)) {
			return refused("git-commondir", "git-part", {
				path: file,
				target: named,
			});
		}
	}
	for (const name of ["alternates", "http-alternates"]) {
		const file = join(commonDir, "objects", "info", name);
		const held = smallFile(file);
		if (held === undefined) continue;
		// Any line that names something borrows; what it names is only shown.
		const line = held
			?.toString("latin1")
			.split("\n")
			.find((l) => l !== "" && !l.startsWith("#"));
		if (held === null || line !== undefined) {
			return refused("git-borrowed-objects", "git-objects", {
				path: file,
				...(line === undefined
					? {}
					: { target: shownBytes(Buffer.from(line, "latin1")) }),
			});
		}
	}
	return null;
}
