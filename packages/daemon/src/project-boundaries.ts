/**
 * What the server accepts as a project's folders when it attaches one. The
 * guard itself is `@mfw/board-core`'s `confined.ts`, applied wherever a file is
 * used; this decides the two things only the host knows: where the board folder
 * the owner configured really is, and that `.mfw/` is made of real folders, so
 * a repository that fails is refused at attach with one plain reason.
 */

import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	ConfinedDir,
	judgeBoardLinks,
	pinBoardFolder,
	RefusedPathError,
	stateFiles,
} from "@mfw/board-core";
import { requireHostTool } from "./sandbox.ts";

/** The repository's own git folder, for the one file the server keeps there. */
export function gitDirFiles(root: string): ConfinedDir {
	return new ConfinedDir(join(root, ".git"), {
		area: "gitdir",
		links: "none",
	});
}

const inside = (base: string, path: string): boolean => {
	const rel = relative(base, path);
	return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
};

/**
 * Where the configured board folder really is, if the server may use it.
 *
 * `boardDir` comes from mfw's own configuration, which only the owner writes,
 * so it may be anywhere. What stands on the way to it need not be the owner's:
 *  - inside the code repository, it must resolve inside that repository;
 *  - anywhere else, `judgeBoardLinks` (the board CLI's rule too): a link that a
 *    repository carries may not take it outside that repository.
 */
async function judgeBoardFolder(
	repoRoot: string,
	boardDir: string,
): Promise<string> {
	const board = resolve(boardDir);
	const repo = resolve(repoRoot);
	const real = await realpath(board);
	const repoReal = await realpath(repo);
	if (inside(repo, board) || inside(repoReal, board)) {
		if (!inside(repoReal, real)) {
			throw new RefusedPathError("board-leaves-repository", "board-folder", {
				root: repo,
				path: board,
				target: real,
			});
		}
		return real;
	}
	return judgeBoardLinks(board, { git: requireHostTool("git") });
}

/** Judge the board folder and hold every later use to the same place. */
export async function acceptBoardFolder(
	repoRoot: string,
	boardDir: string,
): Promise<() => void> {
	return pinBoardFolder(boardDir, await judgeBoardFolder(repoRoot, boardDir));
}

/**
 * What the server keeps under `.mfw/`. Each is checked again where it is used;
 * this is the one clear refusal at attach.
 */
const STATE_PLACES = [
	"",
	"state",
	"state/tasks",
	"state/project.json",
	"state/board.json",
	"state/board-location.json",
	".board",
	".board/locks",
	".board/state",
	"locks",
	"runs",
	"brain",
	"backups",
	"server.lock",
	// Not the database: `database-binding.ts` moves a linked one aside as it is,
	// unread, and no connection is opened through a link.
];

export function assertRealStateFolder(mfwDir: string): void {
	const state = stateFiles(mfwDir);
	for (const place of STATE_PLACES) state.checkSync(join(mfwDir, place));
}
