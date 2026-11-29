/**
 * Launch-time pinning of bind sources.
 *
 * The compiler checks each source's real path, but anything that can rename
 * inside the source's parent could swap it for a symlink before bwrap follows
 * it. Each source is therefore opened once, without following a final symlink,
 * and the open descriptor is what bwrap mounts (`--bind-fd`, `--ro-bind-fd`).
 *
 * `O_NOFOLLOW` covers only the last component, so the descriptor's own path is
 * read back and must equal the declared one. That catches a swapped parent.
 */

import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readlinkSync,
} from "node:fs";
import { liftFd } from "./fd-lift.ts";

/** Linux `O_PATH`; node does not export it. */
const O_PATH = 0o10000000;
const O_CLOEXEC = 0o2000000;

const PIN_FILE_FLAGS = O_PATH | O_CLOEXEC | constants.O_NOFOLLOW;

const PIN_OPEN_FLAGS = PIN_FILE_FLAGS | constants.O_DIRECTORY;

/** One bind the launcher must pass to bwrap on an exact child descriptor. */
export interface PinnedBind {
	/** The descriptor number the child must receive this source on. */
	fd: number;
	/** The declared real path on the host. */
	source: string;
	/** The mount point inside the sandbox. */
	dest: string;
	writable: boolean;
	label: string;
	/** A single file (an agent config entry); otherwise a directory. */
	file?: boolean;
}

/** Which directory a pin really is: a path can be replaced, an inode cannot. */
export interface PinIdentity {
	dest: string;
	dev: string;
	ino: string;
}

/** The identity of each open pin, read from its descriptor. */
export function pinIdentities(
	binds: readonly PinnedBind[],
	parentFds: readonly number[],
): PinIdentity[] {
	return binds.map((bind, i) => {
		const st = fstatSync(parentFds[i] as number, { bigint: true });
		return { dest: bind.dest, dev: String(st.dev), ino: String(st.ino) };
	});
}

export function samePins(
	a: readonly PinIdentity[],
	b: readonly PinIdentity[],
): boolean {
	return (
		a.length === b.length &&
		a.every(
			(p, i) =>
				p.dest === b[i]?.dest && p.dev === b[i]?.dev && p.ino === b[i]?.ino,
		)
	);
}

export class PinnedBindError extends Error {
	readonly label: string;
	constructor(label: string, detail: string) {
		super(`cannot pin ${label}: ${detail}`);
		this.name = "PinnedBindError";
		this.label = label;
	}
}

export interface OpenPins {
	/** Parent descriptors, in the same order as the binds. */
	parentFds: number[];
	close(): void;
	/**
	 * Forget the descriptors without closing them, because a successful spawn
	 * now owns them. Bun closes numeric stdio entries itself (`spawnSync` at
	 * once, `spawn` at exit or finalization), and a second close could hit
	 * whatever reused the number.
	 */
	release(): void;
}

/**
 * Open and verify every source, or throw with nothing left open. The caller
 * must keep the result open until the child has been spawned.
 */
export function openPinnedBinds(binds: readonly PinnedBind[]): OpenPins {
	const parentFds: number[] = [];
	const close = () => {
		for (const fd of parentFds.splice(0)) closeSync(fd);
	};
	try {
		for (const bind of binds) {
			let fd: number;
			try {
				fd = openSync(bind.source, bind.file ? PIN_FILE_FLAGS : PIN_OPEN_FLAGS);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code ?? "open failed";
				throw new PinnedBindError(
					bind.label,
					`${bind.source} is not a real ${bind.file ? "file" : "directory"} (${code})`,
				);
			}
			fd = liftFd(fd);
			parentFds.push(fd);
			if (bind.file) {
				// `O_PATH` opens a link itself; a writable file with a second name
				// would change something this launch never mounted.
				const st = fstatSync(fd);
				const mine = process.getuid?.() ?? st.uid;
				if (
					!st.isFile() ||
					(bind.writable && (st.nlink !== 1 || st.uid !== mine))
				) {
					throw new PinnedBindError(
						bind.label,
						`${bind.source} is not a plain file of yours with one name`,
					);
				}
			}
			const actual = readlinkSync(`/proc/self/fd/${fd}`);
			if (actual !== bind.source) {
				throw new PinnedBindError(
					bind.label,
					`${bind.source} resolved to ${actual}`,
				);
			}
		}
	} catch (err) {
		close();
		throw err;
	}
	return {
		parentFds,
		close,
		release: () => {
			parentFds.length = 0;
		},
	};
}
