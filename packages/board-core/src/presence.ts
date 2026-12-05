/**
 * Whether something is there, wherever the answer decides what mfw audits or
 * follows. Two failures prove that nothing is: that no entry of a name exists
 * (`ENOENT`), and that something which is no folder stands in the way
 * (`ENOTDIR`), where the links on the way lead every process there alike, since
 * nothing can be below it. Every other failure (a name or a path too long, no
 * permission, a loop, a failing disk, one not named here) leaves open what git,
 * which reaches places a folder and a link at a time, would find. It is thrown,
 * for the caller to refuse. `existsSync` answers no to all of them, and is not
 * used.
 */
import { lstatSync, type Stats, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { walkLinks } from "./link-walk.ts";

/**
 * Whether the way to `path` is stopped, for every process alike, by a name that
 * is missing or by something that is no folder. Not where it goes through a
 * place of each process's own, and not where that cannot be walked.
 */
function stopsShort(path: string | Buffer): boolean {
	// Joined as it is: a `..` after a link goes up from where the link leads.
	const whole =
		typeof path === "string" && !isAbsolute(path)
			? `${process.cwd()}/${path}`
			: path;
	try {
		const end = walkLinks(Buffer.from(whole));
		return "throughFile" in end || "missing" in end;
	} catch {
		return false;
	}
}

/** Whether `e`, which a look at `path` failed with, proves nothing is there. */
export function isAbsence(e: unknown, path: string | Buffer): boolean {
	const code = (e as NodeJS.ErrnoException | null)?.code;
	return code === "ENOENT" || (code === "ENOTDIR" && stopsShort(path));
}

/** What `look` finds at `path`, or null where it is proven there is nothing. */
export function unlessAbsent<T>(
	path: string | Buffer,
	look: () => T,
): T | null {
	try {
		return look();
	} catch (e) {
		if (isAbsence(e, path)) return null;
		throw e;
	}
}

/** The same for a look that takes its time. */
export const unlessAbsentLater = <T>(
	path: string | Buffer,
	look: Promise<T>,
): Promise<T | null> =>
	look.catch((e: unknown) => {
		if (isAbsence(e, path)) return null;
		throw e;
	});

/** What is at `path` itself, or null where it is proven that nothing is. */
export const entryAt = (path: string | Buffer): Stats | null =>
	unlessAbsent(path, () => lstatSync(path, { throwIfNoEntry: false })) ?? null;

/** The same of what `path` leads to. */
export const targetAt = (path: string | Buffer): Stats | null =>
	unlessAbsent(path, () => statSync(path, { throwIfNoEntry: false })) ?? null;

/**
 * Whether something may be where `path` leads: all but proof that nothing is.
 * For where "there" is the careful answer.
 */
export function mayBeThere(path: string): boolean {
	try {
		return targetAt(path) !== null;
	} catch {
		return true;
	}
}
