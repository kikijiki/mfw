/**
 * Your own record of where a board's check roots are on this computer:
 * `board-roots.json` in your mfw home, keyed by the board file's real path and
 * the root's name. It says what folders a board may read, so it counts only
 * from outside every repository: nothing a repository holds can write it, or
 * stand in for it. `mfw-board roots set` is what writes it.
 */

import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	quoted,
	type RootSettings,
	sameFolder,
	writeFileAtomic,
} from "@mfw/board-core";
import type { MfwProject } from "./project.ts";

const FILE = "board-roots.json";

interface RootRecord {
	/** The real folder the owner chose. */
	path: string;
	/** What board.yaml said for the root at that time. */
	declared: string;
}

/** Board file (real path) to its recorded roots. */
type RootBook = Record<string, Record<string, RootRecord>>;

type Env = Record<string, string | undefined>;

/** `path` with its deepest existing part resolved: where writing it would land. */
function lands(path: string): string {
	const rest: string[] = [];
	for (let at = path; ; at = dirname(at)) {
		try {
			return join(realpathSync(at), ...rest);
		} catch {
			if (dirname(at) === at) return path;
			rest.unshift(at.slice(dirname(at).length).replace(/^\//, ""));
		}
	}
}

const within = (base: string, path: string): boolean => {
	const rel = relative(base, path);
	return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
};

/** The file your record is kept in, refused when a repository could write it. */
export function ownerRootsFile(env: Env, boardRoot: string): string {
	const user = env.HOME || homedir();
	const home = env.MFW_HOME || join(user, ".local", "share", "mfw");
	if (!isAbsolute(home)) {
		throw new Error(
			`your check roots are kept in your mfw home, and MFW_HOME is not an absolute path: ${quoted(home)}`,
		);
	}
	const file = join(resolve(home), FILE);
	const real = lands(file);
	// A home folder (or /) kept in git is yours, not a project's repository.
	const yours = new Set(["/", lands(resolve(user))]);
	let inside = within(lands(boardRoot), real);
	for (let at = dirname(real); !inside; at = dirname(at)) {
		inside = !yours.has(at) && existsSync(join(at, ".git"));
		if (dirname(at) === at) break;
	}
	if (inside) {
		throw new Error(
			`your check roots would be kept inside a git repository or the board itself, where repository content could write them, so mfw-board will not use that file. Fix: point MFW_HOME at a folder outside every repository.\n  the file: ${quoted(real)}`,
		);
	}
	return real;
}

const isRecord = (v: unknown): v is RootRecord => {
	const r = v as RootRecord | null;
	return (
		typeof r?.path === "string" &&
		isAbsolute(r.path) &&
		typeof r.declared === "string"
	);
};

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/** The record; empty when there is no file. A damaged one is an error. */
export async function readRootBook(file: string): Promise<RootBook> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw e;
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		data = undefined;
	}
	const boards = isObject(data) && data.version === 1 ? data.boards : undefined;
	if (
		isObject(boards) &&
		Object.values(boards).every(
			(roots) => isObject(roots) && Object.values(roots).every(isRecord),
		)
	) {
		return boards as RootBook;
	}
	throw new Error(
		`your record of check roots is damaged. Fix it or delete it, then record the folders again.\n  the file: ${quoted(file)}`,
	);
}

export async function writeRootBook(
	file: string,
	boards: RootBook,
): Promise<void> {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	await writeFileAtomic(
		file,
		`${JSON.stringify({ version: 1, boards }, null, 2)}\n`,
	);
}

/** What a board is known by in the record: the real path of its board file. */
export const boardKey = (project: MfwProject): string =>
	realpathSync(project.configPath);

/** Nothing a shell reads as more than one plain word. */
const PLAIN_PATH = /^\/[A-Za-z0-9._/+@-]*$/;

export function rootSettings(
	project: MfwProject,
	boards: RootBook,
	ctx: { env: Env; cwd: string },
): RootSettings {
	const key = boardKey(project);
	const named = ctx.env.MFW_BOARD;
	return {
		recorded: (name) => boards[key]?.[name],
		recordedForAnother: (dir) =>
			Object.entries(boards).find(
				([board, roots]) =>
					board !== key &&
					Object.values(roots).some((r) => sameFolder(r.path, dir)),
			)?.[0],
		envNamesBoard:
			!!named && lands(resolve(ctx.cwd, named)) === lands(project.configPath),
		recordCommand: (name, folder) => {
			// The command is something to run: only plain paths go into it.
			const config = !project.named
				? ""
				: PLAIN_PATH.test(project.configPath)
					? ` --config ${project.configPath}`
					: null;
			const target = PLAIN_PATH.test(folder) ? folder : "<folder>";
			const command = `mfw-board${config ?? ""} roots set ${name} ${target}`;
			return config === null
				? `${command}   (run it in the board's folder)`
				: command;
		},
	};
}
