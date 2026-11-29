/**
 * `openat` for the host (docs/agent-config.md, "Host access"). In a directory a
 * run can write, a name may be a link, a FIFO or a second name of a host file,
 * and may change between a check and the next use of its path. So each name is
 * resolved inside a directory that is already open, never following a final
 * link, and what is checked is the descriptor that is then used.
 *
 * Linux only, like the sandbox: `/proc/self/fd/<n>/<name>` is the `openat`.
 */

import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	type Stats,
} from "node:fs";

/** Linux `O_PATH`: a handle on the entry itself, which opens nothing. */
const O_PATH = 0o10000000;
const DIR_FLAGS =
	constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const READ_FLAGS =
	constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

class UnsafeEntryError extends Error {
	/** What is wrong, without the path: callers say where in their own words. */
	readonly problem: string;
	constructor(path: string, problem: string) {
		super(`${path} ${problem}`);
		this.name = "UnsafeEntryError";
		this.problem = problem;
	}
}

/** A name as the directory holds it: bytes, which need not be text. */
type EntryName = string | Buffer;

/** The path that resolves `name` inside the open directory `dirFd`. */
export function at(dirFd: number, name: EntryName): Buffer {
	const bytes = Buffer.from(name);
	if (
		bytes.length === 0 ||
		bytes.includes(0x2f) ||
		bytes.toString("latin1") === "." ||
		bytes.toString("latin1") === ".."
	) {
		throw new UnsafeEntryError(bytes.toString("hex"), "is not a single name");
	}
	return Buffer.concat([Buffer.from(`/proc/self/fd/${dirFd}/`), bytes]);
}

/** Open a real directory. A link, or anything else, is refused. */
export function openDir(path: string | Buffer): number {
	return openSync(path, DIR_FLAGS);
}

export function withDir<T>(path: string | Buffer, use: (fd: number) => T): T {
	const fd = openDir(path);
	try {
		return use(fd);
	} finally {
		closeSync(fd);
	}
}

export function listNames(dirFd: number): Buffer[] {
	const names = readdirSync(`/proc/self/fd/${dirFd}`, {
		encoding: "buffer",
	}) as unknown as Uint8Array[];
	// Bun gives plain byte arrays here, whose `toString` is not a Buffer's.
	return names.map((n) => Buffer.from(n)).sort(Buffer.compare);
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The name as text, or null when its bytes are not UTF-8. */
export function nameText(name: Buffer): string | null {
	try {
		return utf8.decode(name);
	} catch {
		return null;
	}
}

export function lstatAt(dirFd: number, name: EntryName): Stats | null {
	try {
		return lstatSync(at(dirFd, name));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

const ownUid = () => process.getuid?.() ?? -1;

/** What a plain file of ours with one name must be, or why this one is not. */
function plainFileProblem(st: Stats): string | null {
	if (!st.isFile()) return "is not a regular file";
	if (st.uid !== ownUid()) return "belongs to another user";
	if (st.nlink !== 1) return "has another name (a hard link)";
	return null;
}

/**
 * The first `maxBytes` of a plain file in an open directory; null when there is
 * none. Anything that is not one, or is longer, is refused.
 */
export function readPlainAt(
	dirFd: number,
	name: EntryName,
	maxBytes: number,
): Buffer | null {
	let fd: number;
	try {
		fd = openSync(at(dirFd, name), READ_FLAGS);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return null;
		throw new UnsafeEntryError(String(name), "is a link or cannot be opened");
	}
	try {
		const st = fstatSync(fd);
		const problem = plainFileProblem(st);
		if (problem) throw new UnsafeEntryError(String(name), problem);
		if (st.size > maxBytes) {
			throw new UnsafeEntryError(String(name), "is too large");
		}
		const buffer = Buffer.alloc(st.size);
		let read = 0;
		while (read < buffer.length) {
			const n = readSync(fd, buffer, read, buffer.length - read, read);
			if (n === 0) break;
			read += n;
		}
		return buffer.subarray(0, read);
	} finally {
		closeSync(fd);
	}
}

/**
 * Set a plain, singly named file of ours back to mode 600, through a handle
 * that opens nothing. True when it was something else. Anything that is not
 * such a file is left alone.
 */
export function restoreMode(dirFd: number, name: string, uid: number): boolean {
	let held: number;
	try {
		held = openSync(at(dirFd, name), O_PATH | constants.O_NOFOLLOW);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw err;
	}
	try {
		const st = fstatSync(held);
		if (!st.isFile() || st.uid !== uid || st.nlink !== 1) return false;
		if ((st.mode & 0o7777) === 0o600) return false;
		chmodSync(`/proc/self/fd/${held}`, 0o600);
		return true;
	} finally {
		closeSync(held);
	}
}

/**
 * Give the owner its own access to a real directory of its own again. A sandbox
 * owns what it writes, so it can leave modes that stop the host from looking,
 * renaming or deleting. A link, and anything else, is left alone.
 */
export function reopenDir(path: string | Buffer): void {
	let held: number;
	try {
		held = openSync(path, O_PATH | constants.O_NOFOLLOW);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
		throw err;
	}
	try {
		const st = fstatSync(held);
		if (!st.isDirectory() || st.uid !== ownUid()) return;
		if ((st.mode & 0o700) !== 0o700) {
			chmodSync(`/proc/self/fd/${held}`, 0o700);
		}
	} finally {
		closeSync(held);
	}
}

function reopenTree(path: string | Buffer): void {
	reopenDir(path);
	withDir(path, (fd) => {
		for (const name of listNames(fd)) {
			if (lstatAt(fd, name)?.isDirectory()) reopenTree(at(fd, name));
		}
	});
}

/**
 * Delete a tree a sandbox wrote, whatever modes it left. Only once nothing can
 * write it any more. No link is followed.
 */
export function removeSpentTree(path: string): void {
	try {
		rmSync(path, { recursive: true, force: true });
	} catch {
		reopenTree(path);
		rmSync(path, { recursive: true, force: true });
	}
}

/**
 * Move one login file by name, mode 600, without ever opening it for reading.
 * The source is held by a handle that opens nothing, checked on that handle,
 * and the moved entry must be the very file that was checked. A rename follows
 * neither final name, so a link at the destination is replaced, not followed.
 */
export function moveLoginFile(
	fromDir: string,
	toDir: string,
	name: string,
	maxBytes: number,
): void {
	withDir(fromDir, (from) =>
		withDir(toDir, (to) => {
			const source = `${fromDir}/${name}`;
			const held = openSync(at(from, name), O_PATH | constants.O_NOFOLLOW);
			try {
				const st = fstatSync(held);
				const problem = st.isSymbolicLink()
					? "is a link"
					: (plainFileProblem(st) ??
						(st.size === 0
							? "is empty"
							: st.size > maxBytes
								? "is far too large to be a login file"
								: null));
				if (problem) throw new UnsafeEntryError(source, problem);
				chmodSync(`/proc/self/fd/${held}`, 0o600);
				renameSync(at(from, name), at(to, name));
				const moved = lstatAt(to, name);
				if (!moved || moved.ino !== st.ino || moved.dev !== st.dev) {
					rmSync(at(to, name), { force: true });
					throw new UnsafeEntryError(source, "changed while it was moved");
				}
			} finally {
				closeSync(held);
			}
		}),
	);
}
