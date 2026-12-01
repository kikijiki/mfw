/**
 * Whether what leads git from a folder to its repository, and every part of
 * that repository, is that folder's own. A copy or an unpacked archive can
 * bring a `.git` file, a `commondir`, a link or a list of borrowed objects, and
 * git follows each of them into whatever they name: another repository's index
 * and branches are then written, or its objects read. So a pointer is followed
 * only where the repository it leads to records this very folder.
 */
import { spawnSync } from "node:child_process";
import {
	type Dirent,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { RefusedPathError } from "./confined.ts";
import { NO_IMPLICIT_BARE, NO_TRANSPORT_ENV } from "./quiet-git.ts";
import {
	errorText,
	type RefusalArea,
	type RefusalCode,
} from "./refusal-text.ts";

export const isAtOrUnder = (path: string, folder: string): boolean =>
	path === folder || path.startsWith(`${folder}${sep}`);

const real = (path: string): string | null => {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
};

const refused = (
	code: RefusalCode,
	area: RefusalArea,
	facts: ConstructorParameters<typeof RefusedPathError>[2],
) => new RefusedPathError(code, area, facts);

/** Longer than anything git writes in one of these files. */
const MAX_SMALL_FILE = 64 * 1024;

/** What one of git's small files holds, without its last line end, or null. */
function smallFile(file: string): string | null {
	try {
		const st = statSync(file);
		if (!st.isFile() || st.size > MAX_SMALL_FILE) return null;
		return readFileSync(file, "utf8").replace(/[\r\n]+$/, "");
	} catch {
		return null;
	}
}

/** The git directory the `.git` in `folder` leads to, as git reads it. */
function leadsTo(folder: string): string | null {
	const dot = join(folder, ".git");
	try {
		if (statSync(dot).isDirectory()) return real(dot);
	} catch {
		return null;
	}
	const named = /^gitdir: (.+)$/.exec(smallFile(dot) ?? "")?.[1];
	return named ? real(resolve(folder, named)) : null;
}

/** The nearest folder at or above `cwd` whose `.git` leads to `gitDir`. */
function pointingFolder(cwd: string, gitDir: string): string | null {
	for (let at = realpathSync(cwd); ; at = dirname(at)) {
		if (leadsTo(at) === gitDir) return at;
		if (at === dirname(at)) return null;
	}
}

/**
 * Every folder the git directory's own config files name as its work tree, or
 * null where git cannot read them. `git config --file` follows no include and
 * runs nothing.
 */
function recordedWorkTrees(gitDir: string, git: string): string[] | null {
	const trees: string[] = [];
	for (const name of ["config", "config.worktree"]) {
		const file = join(gitDir, name);
		if (!existsSync(file)) continue;
		if (smallFile(file) === null) return null;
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
				encoding: "utf8",
				timeout: 10_000,
			},
		);
		if (r.status === 1) continue; // not set
		if (r.status !== 0) return null;
		for (const value of r.stdout.split("\0").slice(0, -1)) {
			trees.push(resolve(gitDir, value));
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
	const gitDir = realpathSync(found.gitDir);
	const commonDir = realpathSync(found.commonDir);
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
				target: readlinkSync(dot),
			}),
		};
	}
	if (found.workTree && realpathSync(found.workTree) !== folder) {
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
		if (!found.workTree && !isAtOrUnder(realpathSync(cwd), gitDir)) {
			const trees = recordedWorkTrees(gitDir, git);
			const wrong = trees?.find((tree) => real(tree) !== folder);
			if (!trees || wrong !== undefined) return another(wrong);
		}
		return { byGitFile: false };
	}
	if (commonDir !== gitDir) {
		// A linked worktree: the repository's record of it names this `.git`.
		const record = smallFile(join(gitDir, "gitdir"));
		if (dirname(gitDir) !== join(commonDir, "worktrees") || record === null) {
			return unproven();
		}
		const named = resolve(gitDir, record);
		return real(named) === dot ? { byGitFile: true } : another(named);
	}
	const trees = recordedWorkTrees(gitDir, git);
	if (!trees?.length) return unproven();
	const wrong = trees.find((tree) => real(tree) !== folder);
	return wrong === undefined ? { byGitFile: true } : another(wrong);
}

/**
 * Folders of a git directory not looked through: mfw's git runs no hook, writes
 * no large-file or annex store, and goes into a submodule's repository only as
 * a repository checked by itself.
 */
const NOT_WALKED: ReadonlySet<string> = new Set([
	"hooks",
	"lfs",
	"modules",
	"annex",
]);

/** Links that may lead elsewhere: the hooks, and a file git only reads. */
const MAY_LEAD_OUT: readonly string[] = ["hooks", join("info", "exclude")];

/**
 * A part of the git directory that is another's: a link that leads out of it,
 * which git writes through, or objects borrowed from elsewhere.
 */
export function borrowedPart(
	gitDir: string,
	commonDir: string,
): RefusedPathError | null {
	const own = [...new Set([realpathSync(gitDir), realpathSync(commonDir)])];
	const inside = (path: string) => own.some((dir) => isAtOrUnder(path, dir));
	const queue = [...own];
	const seen = new Set(queue);
	const walk = (folder: string) => {
		if (seen.has(folder)) return;
		seen.add(folder);
		queue.push(folder);
	};
	for (const folder of queue) {
		let entries: Dirent[];
		try {
			entries = readdirSync(folder, { withFileTypes: true });
		} catch (e) {
			// Gone since it was listed: git removes its own as it works.
			if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
			return refused("git-unopened", "git-repository", {
				root: folder,
				said: errorText(e),
			});
		}
		for (const entry of entries) {
			const path = join(folder, entry.name);
			if (entry.isSymbolicLink()) {
				if (
					own.some((dir) =>
						MAY_LEAD_OUT.some((name) => path === join(dir, name)),
					)
				) {
					continue;
				}
				const leads = real(path);
				if (!leads || !inside(leads)) {
					return refused("git-part-linked", "git-part", {
						path,
						target: leads ?? readlinkSync(path),
					});
				}
				if (statSync(leads).isDirectory()) walk(leads);
			} else if (
				entry.isDirectory() &&
				!(own.includes(folder) && NOT_WALKED.has(entry.name))
			) {
				walk(path);
			}
		}
	}
	for (const name of ["alternates", "http-alternates"]) {
		const file = join(commonDir, "objects", "info", name);
		if (!existsSync(file)) continue;
		const text = smallFile(file);
		const line = text?.split("\n").find((l) => l !== "" && !l.startsWith("#"));
		if (text === null || line !== undefined) {
			return refused("git-borrowed-objects", "git-objects", {
				path: file,
				...(line === undefined ? {} : { target: line }),
			});
		}
	}
	return null;
}
