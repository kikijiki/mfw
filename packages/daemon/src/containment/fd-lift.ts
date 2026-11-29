/**
 * Move a descriptor out of the range a child's descriptors are numbered in.
 *
 * `Bun.spawn` puts each numeric `stdio` entry on its child number one after
 * another. When a source's number is also a later child number, it is
 * overwritten before it is copied, and the child silently gets another file. For
 * a sandbox that means bwrap mounting a directory other than the one the host
 * opened and checked. So everything a sandbox inherits is held above
 * {@link CHILD_FD_CEILING}, and the launcher refuses anything that is not.
 */

import { dlopen, FFIType } from "bun:ffi";
import { closeSync } from "node:fs";

/** No sandbox launch numbers a child descriptor this high. */
export const CHILD_FD_CEILING = 512;

const F_DUPFD_CLOEXEC = 1030;

let libc: ReturnType<typeof open> | null = null;

function open() {
	return dlopen("libc.so.6", {
		fcntl: {
			args: [FFIType.i32, FFIType.i32, FFIType.i64],
			returns: FFIType.i32,
		},
	});
}

/**
 * The same open file on a number at or above the ceiling. Takes ownership of
 * `fd`: it is closed, also when this throws.
 */
export function liftFd(fd: number): number {
	if (fd >= CHILD_FD_CEILING) return fd;
	libc ??= open();
	const high = libc.symbols.fcntl(
		fd,
		F_DUPFD_CLOEXEC,
		BigInt(CHILD_FD_CEILING),
	);
	closeSync(fd);
	if (high < CHILD_FD_CEILING) {
		throw new Error(
			`cannot move a descriptor above ${CHILD_FD_CEILING}; raise the open file limit (ulimit -n)`,
		);
	}
	return high;
}
