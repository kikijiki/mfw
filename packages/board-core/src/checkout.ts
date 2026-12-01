/**
 * Whether two paths name the same folder: literally, or the same folder of
 * another checkout of one repository (a linked worktree of it). Two folders of
 * one repository are two folders.
 */

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const real = (path: string): string => {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
};

interface Checkout {
	/** The repository's own git folder, shared by all its checkouts. */
	repository: string;
	/** Where the folder is within this checkout. */
	within: string;
}

/**
 * The checkout `dir` is in. A `.git` file counts only as a linked worktree the
 * repository itself records: its record is under that repository's
 * `worktrees/` and names this file back, so a folder cannot claim to be one.
 */
function checkoutOf(dir: string): Checkout | null {
	for (let at = dir; ; at = dirname(at)) {
		const dot = join(at, ".git");
		try {
			const within = relative(at, dir);
			if (lstatSync(dot).isDirectory()) {
				return { repository: real(dot), within };
			}
			const text = readFileSync(dot, "utf8").replace(/^gitdir:\s*/, "");
			const record = real(resolve(at, text.trim()));
			const named = (file: string) =>
				real(resolve(record, readFileSync(join(record, file), "utf8").trim()));
			const repository = named("commondir");
			return named("gitdir") === real(dot) &&
				dirname(record) === join(repository, "worktrees")
				? { repository, within }
				: null;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
		}
		if (dirname(at) === at) return null;
	}
}

export function sameFolder(a: string, b: string): boolean {
	const [x, y] = [real(a), real(b)];
	if (x === y) return true;
	const [first, second] = [checkoutOf(x), checkoutOf(y)];
	return (
		first !== null &&
		second !== null &&
		first.repository === second.repository &&
		first.within === second.within
	);
}
