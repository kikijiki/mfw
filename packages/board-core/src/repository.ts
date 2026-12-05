/**
 * Which repository git takes from a folder, and which of them mfw will use.
 * The server and the board tool each ask git (`REPOSITORY_QUESTION`, with
 * `QUIET_GIT`, so that asking runs nothing) and judge the answer here, so that
 * what is checked is what git would use. A search of mfw's own once checked one
 * repository while git used another.
 *
 * Refused: a folder that ordinary files make a repository (git itself refuses
 * it, `NO_IMPLICIT_BARE`), a `.git` that is a link, a git directory kept in a
 * work tree under another name, which ordinary files can change, and a pointer
 * or a part that nothing shows to be that folder's (`repository-pointer.ts`).
 */
import { spawnSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { RefusedPathError } from "./confined.ts";
import { entryAt } from "./presence.ts";
import { QUIET_GIT, quietGitEnv } from "./quiet-git.ts";
import { errorText } from "./refusal-text.ts";
import {
	heldPath,
	oddPath,
	pathText,
	realPath,
	shownBytes,
	whereThere,
} from "./repository-path.ts";
import {
	borrowedPart,
	isAtOrUnder,
	judgePointer,
} from "./repository-pointer.ts";

export interface FoundRepository {
	gitDir: string;
	commonDir: string;
	/** Null where the folder asked about is inside the git directory itself. */
	workTree: string | null;
	/**
	 * Set where a `.git` file led to `gitDir` and the repository's own record
	 * shows the folder to be its work tree.
	 */
	byGitFile?: boolean;
}

export interface JudgeOptions {
	/** The git that reads a config file. */
	git?: string;
	/**
	 * The caller named the repository itself (`GIT_DIR`), so nothing in a folder
	 * chose it.
	 */
	named?: boolean;
}

/** A repository, none, or why what git would take is not used. */
export type FoundOrRefused =
	| { repository: FoundRepository | null }
	| { refusal: RefusedPathError };

export const REPOSITORY_QUESTION: readonly string[] = [
	"rev-parse",
	"--is-inside-work-tree",
	"--path-format=absolute",
	"--git-dir",
	"--git-common-dir",
	// Last: it fails inside a git directory, after the others have answered.
	"--show-toplevel",
];

/** The nearest folder above `path` that has a `.git`: the work tree it lies in. */
function workTreeHolding(path: string): string | null {
	for (let at = dirname(path); ; at = dirname(at)) {
		const dot = join(at, ".git");
		// Followed as git would: `existsSync` follows a link as mfw's own.
		if (entryAt(dot) && whereThere(dot)) return at;
		if (at === dirname(at)) return null;
	}
}

/** Why the repository git named is not one mfw will use, or null. */
function misplaced(found: FoundRepository): RefusedPathError | null {
	if (found.workTree) {
		const dot = join(found.workTree, ".git");
		if (entryAt(dot)?.isSymbolicLink()) {
			return new RefusedPathError("git-linked", "git-link", {
				link: dot,
				target: shownBytes(readlinkSync(dot, { encoding: "buffer" })),
			});
		}
	}
	for (const dir of new Set([found.gitDir, found.commonDir])) {
		const real = realPath(dir) ?? dir;
		const holder = workTreeHolding(real);
		if (!holder) continue;
		const own = join(holder, ".git");
		// Its `.git` may be a link of the owner's to where the store is kept.
		const store = realPath(own) ?? own;
		if (!isAtOrUnder(real, store)) {
			return new RefusedPathError("git-in-tree", "git-store", {
				root: holder,
				path: real,
			});
		}
	}
	return null;
}

/** Every rule here, as a refusal also where one is thrown along the way. */
function judged(
	cwd: string,
	found: FoundRepository,
	options: JudgeOptions,
): FoundOrRefused {
	try {
		return heldToRules(cwd, found, options);
	} catch (e) {
		if (e instanceof RefusedPathError) return { refusal: e };
		return {
			refusal: new RefusedPathError("git-part-unread", "git-unread", {
				path: found.gitDir,
				said: errorText(e),
			}),
		};
	}
}

/** The repository git named in `cwd`, held to every rule here, or why not. */
function heldToRules(
	cwd: string,
	found: FoundRepository,
	options: JudgeOptions,
): FoundOrRefused {
	const place = misplaced(found);
	if (place) return { refusal: place };
	if (options.named) return { repository: found };
	const pointer = judgePointer(cwd, found, options.git ?? "git");
	if ("refusal" in pointer) return pointer;
	const part = borrowedPart(found.gitDir, found.commonDir);
	if (part) return { refusal: part };
	return {
		repository: pointer.byGitFile ? { ...found, byGitFile: true } : found,
	};
}

/**
 * Why mfw will not read the repository git takes in `cwd`, for a read of its own
 * (`QUIET_GIT`) that no runner checks first; null for one it takes, or none.
 */
export function readRefusal(cwd: string, git = "git"): RefusedPathError | null {
	const asked = spawnSync(git, [...QUIET_GIT, ...REPOSITORY_QUESTION], {
		cwd,
		env: quietGitEnv() as NodeJS.ProcessEnv,
		timeout: 10_000,
	});
	// No git here, or no such folder: the read itself says so.
	if ((asked.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
		return null;
	}
	const found = judgeRepository(
		cwd,
		{
			exitCode: asked.status,
			stdout: asked.stdout ?? Buffer.alloc(0),
			stderr: asked.stderr?.toString() ?? "",
		},
		{ git },
	);
	return "refusal" in found ? found.refusal : null;
}

/** The lines of git's answer, as bytes. */
function linesOf(bytes: Uint8Array): Uint8Array[] {
	const lines: Uint8Array[] = [];
	let from = 0;
	for (;;) {
		const end = bytes.indexOf(10, from);
		if (end === -1) return [...lines, bytes.subarray(from)];
		lines.push(bytes.subarray(from, end));
		from = end + 1;
	}
}

/**
 * What git answered, as paths mfw uses, or why one of them is not
 * (`repository-path.ts`).
 */
function answered(
	cwd: string,
	exitCode: number | null,
	lines: Uint8Array[],
): { repository: FoundRepository } | { refusal: RefusedPathError } {
	const [inside = new Uint8Array(), gitDir, commonDir, top] = lines;
	try {
		// Four answers and the end of the last line, or three where git has no
		// work tree to name: more means a path that holds a line break.
		if (lines.length > (exitCode === 0 ? 5 : 4))
			throw oddPath(Buffer.from(cwd));
		heldPath(cwd);
		const tree = Buffer.from(inside).toString() === "true" && top?.length;
		return {
			repository: {
				gitDir: pathText(gitDir as Uint8Array),
				commonDir: pathText(commonDir as Uint8Array),
				workTree: tree ? pathText(top as Uint8Array) : null,
			},
		};
	} catch (e) {
		if (e instanceof RefusedPathError) return { refusal: e };
		throw e;
	}
}

/**
 * What git's answer to `REPOSITORY_QUESTION`, asked in `cwd`, means. Its
 * output is taken as the bytes it wrote. Anything git does not clearly answer is
 * a refusal: no command runs unchecked.
 */
export function judgeRepository(
	cwd: string,
	answer: { exitCode: number | null; stdout: Uint8Array; stderr: string },
	options: JudgeOptions = {},
): FoundOrRefused {
	const lines = linesOf(answer.stdout);
	const said = answer.stderr.trim();
	const outsideTree = /this operation must be run in a work tree/.test(said);
	if (
		(answer.exitCode === 0 || outsideTree) &&
		lines[1]?.length &&
		lines[2]?.length
	) {
		const named = answered(cwd, answer.exitCode, lines);
		return "refusal" in named ? named : judged(cwd, named.repository, options);
	}
	if (/^fatal: not a git repository/m.test(said)) return { repository: null };
	const made = /cannot use bare repository '(.*)' \(safe\.bareRepository/.exec(
		said,
	)?.[1];
	return {
		refusal: made
			? new RefusedPathError("git-made-folder", "git-folder", { path: made })
			: new RefusedPathError("git-unopened", "git-repository", {
					root: cwd,
					said: said.slice(0, 600) || `git ended with ${answer.exitCode}`,
				}),
	};
}
