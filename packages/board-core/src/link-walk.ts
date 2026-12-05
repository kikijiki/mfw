/**
 * Following a path's links one name at a time, as the kernel does, on names
 * held byte for byte (latin1), so that any name can be passed.
 *
 * It stops at a place that is each process's own: `/proc`, `/dev/fd` and their
 * like. What a path through one reaches depends on who follows it (`self`,
 * `cwd`, `fd`), so following it here would check one thing while another
 * program used another.
 */
import { lstatSync, readlinkSync, statfsSync } from "node:fs";
import { join } from "node:path";

/** Like the kernel's: more links than this on one path is a loop. */
const MAX_LINKS = 40;

/** What Linux's `statfs` calls a procfs, wherever one is mounted. */
const PROCFS = 0x9fa0;

const PER_PROCESS: readonly string[] = [
	"/proc",
	"/dev/fd",
	"/dev/stdin",
	"/dev/stdout",
	"/dev/stderr",
	"/dev/tty",
];

/** Asked of every name on every path followed, so settled early for most. */
const perProcess = (path: string): boolean =>
	(path.startsWith("/proc") || path.startsWith("/dev/")) &&
	PER_PROCESS.some((own) => path === own || path.startsWith(`${own}/`));

/** A name of ASCII alone is the same in text and byte for byte. */
const BEYOND_ASCII = /[\x80-\uffff]/;

const onDisk = (name: string): string | Buffer =>
	BEYOND_ASCII.test(name) ? Buffer.from(name, "latin1") : name;

/** Bun drops no byte order mark with `ignoreBOM`, and fails on what is no text. */
const STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `bytes` as text, or null where they are none: nothing is put in their place. */
export function strictText(bytes: Uint8Array): string | null {
	try {
		return STRICT.decode(bytes);
	} catch {
		return null;
	}
}

/** Bytes for a message: what is no text as `%XX`, the rest as it reads. */
export function shownBytes(bytes: Uint8Array): string {
	let out = "";
	for (let at = 0; at < bytes.length; ) {
		const lead = bytes[at] as number;
		const length =
			lead < 0x80 ? 1 : lead < 0xc2 ? 0 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
		const one = length ? strictText(bytes.subarray(at, at + length)) : null;
		if (one === null) {
			out += `%${lead.toString(16).toUpperCase().padStart(2, "0")}`;
			at += 1;
		} else {
			out += one;
			at += length;
		}
	}
	return out;
}

/** What one name is, without following it. `own`: a link in a procfs. */
export type Held = { link: Buffer } | "folder" | "file" | "nothing" | "own";

function onTheDisk(folder: string, path: string): Held {
	const st = lstatSync(onDisk(path), { throwIfNoEntry: false });
	if (!st) return "nothing";
	if (!st.isSymbolicLink()) return st.isDirectory() ? "folder" : "file";
	// A link that lives in a procfs is each follower's own.
	if (statfsSync(onDisk(folder)).type === PROCFS) return "own";
	return { link: readlinkSync(onDisk(path), { encoding: "buffer" }) };
}

/** Where a path leads, or why it was followed no further. */
export type Walked =
	/** It names this, with no link left on the way. */
	| { at: string }
	/**
	 * Nothing is there; this is what a write through it would make. `from` is
	 * the first name that is not there. Where the rest of the path goes up again
	 * (`climbs`), no program gets past it.
	 */
	| { missing: string; from: string; climbs: boolean }
	/** It goes on past this, which is no folder, to what would be `beyond`. */
	| { throughFile: string; beyond: string }
	/** The links on the way go round. */
	| { loop: string }
	/**
	 * It reaches a place of each process's own; `link` led there, if one did,
	 * `onward` are the names the path goes on with, and `climbs` is true if any
	 * uncollapsed `..` segment remained on the way there or after it.
	 */
	| {
			perProcess: string;
			link: string | null;
			onward?: string[];
			climbs?: boolean;
	  }
	/** This link holds a target that the caller does not take. */
	| { odd: string; target: Buffer };

/**
 * Optional shortcut for a caller whose tree is already indexed (such as a
 * commit's `Tree`): given the current directory `at` and a non-empty run of
 * plain segments (no `""`, `"."` or `".."`), returns how many leading segments
 * are known to be plain real folders (no symlinks, files, missing entries or
 * per-process places) and the resulting directory path, or null.
 */
export type WalkJump = (
	at: string,
	plain: readonly string[],
) => { count: number; to: string } | null;

/**
 * Follows the absolute `path`. Throws where a part cannot be looked at.
 * `held` says what a name is where the caller knows better than the disk (a
 * commit that is not checked out); it answers nothing for any other name.
 */
export function walkLinks(
	path: Buffer,
	takes: (target: Buffer) => boolean = () => true,
	held?: (path: string) => Held | undefined,
	jump?: WalkJump,
): Walked {
	const stack = path.toString("latin1").split("/").reverse();
	let at = "/";
	let link: string | null = null;
	let links = 0;
	while (stack.length > 0) {
		const name = stack.pop() as string;
		if (name === "" || name === ".") continue;
		if (name === "..") {
			const slash = at.lastIndexOf("/");
			at = slash <= 0 ? "/" : at.slice(0, slash);
			continue;
		}
		if (jump && stack.length > 0) {
			const plain: string[] = [name];
			for (let i = stack.length - 1; i >= 0; i--) {
				const seg = stack[i] as string;
				if (seg === "" || seg === "." || seg === "..") break;
				plain.push(seg);
			}
			if (plain.length > 1) {
				const jumped = jump(at, plain);
				if (jumped && jumped.count > 0) {
					stack.length -= jumped.count - 1;
					at = jumped.to;
					continue;
				}
			}
		}
		const next = at === "/" ? `/${name}` : `${at}/${name}`;
		if (perProcess(next)) {
			const rest = stack.slice().reverse();
			return {
				perProcess: next,
				link,
				onward: rest,
				climbs: rest.includes(".."),
			};
		}
		const is = held?.(next) ?? onTheDisk(at, next);
		if (is === "own") return { perProcess: next, link };
		if (is === "nothing") {
			const rest = stack.slice().reverse();
			const climbs = rest.includes("..");
			const missing = join(next, ...rest);
			return perProcess(missing)
				? { perProcess: missing, link, climbs }
				: { missing, from: next, climbs };
		}
		if (typeof is === "object") {
			if (++links > MAX_LINKS) return { loop: next };
			if (!takes(is.link)) return { odd: next, target: is.link };
			link = next;
			const to = is.link.toString("latin1");
			if (to.startsWith("/")) at = "/";
			const parts = to.split("/");
			for (let i = parts.length - 1; i >= 0; i--) {
				stack.push(parts[i] as string);
			}
			continue;
		}
		if (stack.length > 0 && is !== "folder") {
			const rest = stack.slice().reverse();
			return { throughFile: next, beyond: join(next, ...rest) };
		}
		at = next;
	}
	return { at };
}

/** A name held byte for byte, as the text it is where it is any. */
export const textOf = (name: string): string =>
	BEYOND_ASCII.test(name) ? Buffer.from(name, "latin1").toString() : name;
