/**
 * Following the links of a commit that is not checked out, as a program would
 * in a checkout of it. Every path here is held as git wrote it, byte for byte
 * (latin1), so that two names that are no text stay two names; `textOf` gives
 * the text of one.
 */
import { posix } from "node:path";
import {
	type Held,
	type Walked,
	type WalkJump,
	walkLinks,
} from "@mfw/board-core";
import { gitBytes } from "./git.ts";

export const SYMLINK_MODE = "120000";
const SUBMODULE_MODE = "160000";

/** Time slice in ms before yielding back to the event loop. */
const SLICE_MS = 8;
const turn = () => new Promise<void>((done) => setImmediate(done));

/** `text` held as git writes it. */
export const heldBytes = (text: string): string =>
	Buffer.from(text).toString("latin1");

/** The longest path and the longest name a system call takes (Linux). */
const PATH_MAX = 4095;
const NAME_MAX = 255;

/**
 * Whether a system call could be given `path`, held byte for byte. A longer
 * one names nothing, and is not worth taking apart.
 */
export const canBeNamed = (path: string): boolean =>
	path.length <= PATH_MAX &&
	path.split("/").every((name) => name.length <= NAME_MAX);

interface TreeEntry {
	mode: string;
	oid: string;
}

/** A commit's tree: its files, links and submodules, and the folders of them. */
export interface Tree {
	entries: Map<string, TreeEntry>;
	folders: Set<string>;
	/** True when `entries` and `folders` share no path (always true for valid git trees). */
	disjoint: boolean;
}

export async function listedBytes(
	root: string,
	args: string[],
): Promise<string> {
	return Buffer.from(await gitBytes(args, root)).toString("latin1");
}

export async function treeOf(root: string, commit: string): Promise<Tree> {
	const listing = await listedBytes(root, [
		"ls-tree",
		"-r",
		"-z",
		"--full-tree",
		commit,
	]);
	const entries = new Map<string, TreeEntry>();
	const folders = new Set<string>();
	let slice = performance.now();
	let count = 0;
	for (const record of listing.split("\0")) {
		if (++count % 2000 === 0 && performance.now() - slice >= SLICE_MS) {
			await turn();
			slice = performance.now();
		}
		const tab = record.indexOf("\t");
		const [mode, , oid] = record.slice(0, tab).split(" ");
		if (tab < 0 || !mode || !oid) continue;
		const path = record.slice(tab + 1);
		entries.set(path, { mode, oid });
		for (let at = posix.dirname(path); at !== "."; at = posix.dirname(at)) {
			if (folders.has(at)) break;
			folders.add(at);
		}
	}
	let disjoint = true;
	for (const path of entries.keys()) {
		if (folders.has(path)) {
			disjoint = false;
			break;
		}
	}
	return { entries, folders, disjoint };
}

/**
 * The first link of the tree on the way of `path`, as written, or null. Looked
 * for one folder at a time, so a path costs no more than the folders it names.
 * Handles `/work/...` (when `top` is given), `./`, `//`, and `..` before the
 * first link.
 */
export function linkOnTheWay(
	tree: Tree,
	path: string,
	top = "",
): string | null {
	let at = path.startsWith("/") ? "/" : top || "/";
	const prefix = top ? `${top}/` : "/";
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			const slash = at.lastIndexOf("/");
			at = slash <= 0 ? "/" : at.slice(0, slash);
			continue;
		}
		at = at === "/" ? `/${part}` : `${at}/${part}`;
		if (!at.startsWith(prefix)) continue;
		const rel = at.slice(prefix.length);
		if (tree.entries.get(rel)?.mode === SYMLINK_MODE) return rel;
		// Only a folder of the tree has anything of the tree below it.
		if (!tree.folders.has(rel)) return null;
	}
	return null;
}

/** A link whose target has not been read yet. */
class Unread extends Error {
	constructor(readonly oid: string) {
		super(oid);
	}
}

/**
 * Fast-jump over contiguous plain folder chains inside `top` when `tree` is
 * disjoint and `top` is not under `/proc` or `/dev/`. Since `tree.folders` is
 * prefix-closed and disjoint from `tree.entries`, any prefix in `tree.folders`
 * is guaranteed to contain only real folders (no symlinks, files, missing
 * entries or per-process paths).
 */
function folderJumper(tree: Tree, top: string): WalkJump | undefined {
	if (!tree.disjoint || top.startsWith("/proc") || top.startsWith("/dev/")) {
		return undefined;
	}
	const topPrefix = `${top}/`;
	return (at, plain) => {
		let baseRel: string;
		if (at === top) {
			baseRel = "";
		} else if (at.startsWith(topPrefix)) {
			baseRel = at.slice(topPrefix.length);
		} else {
			return null;
		}
		const joined = plain.join("/");
		const full = baseRel ? `${baseRel}/${joined}` : joined;
		if (tree.folders.has(full)) {
			return { count: plain.length, to: `${topPrefix}${full}` };
		}
		const lastLen = (plain[plain.length - 1] as string).length;
		if (plain.length > 1) {
			const parent = full.slice(0, full.length - lastLen - 1);
			if (tree.folders.has(parent)) {
				return { count: plain.length - 1, to: `${topPrefix}${parent}` };
			}
		}
		if (plain.length <= 2) return null;
		// Monotonic binary search over 1 .. plain.length - 2.
		const ends: number[] = [];
		let pos = baseRel ? baseRel.length + 1 : 0;
		for (let i = 0; i < plain.length - 1; i++) {
			pos += (plain[i] as string).length;
			ends.push(pos);
			pos += 1; // "/"
		}
		let lo = 0;
		let hi = plain.length - 1;
		while (lo + 1 < hi) {
			const mid = (lo + hi) >> 1;
			if (tree.folders.has(full.slice(0, ends[mid - 1] as number))) {
				lo = mid;
			} else {
				hi = mid;
			}
		}
		if (lo === 0) return null;
		const hit = full.slice(0, ends[lo - 1] as number);
		return { count: lo, to: `${topPrefix}${hit}` };
	};
}

/**
 * Where a program that finds `tree` at the folder `top` gets by a path: the tree
 * answers for the names it holds, and `elsewhere` for every other (undefined:
 * the disk). A path is taken from `top` unless absolute, nothing in it
 * collapsed. Gives `at`, the place the path names as a path of the tree (`""`
 * for `top` itself or a folder around it, null outside it), with `there` false
 * where a missing name or a file in the way leaves nothing at it; `loop`;
 * `unfollowed` where who follows it decides, or a part cannot be looked at; or
 * `may-return` where the caller's `comesBack` says the way may lead back to
 * the tree by a route nothing here can tell.
 */
export function commitFollower(
	root: string,
	tree: Tree,
	top: string,
	elsewhere: (path: string) => Held | undefined,
	comesBack?: (walked: Walked) => boolean,
	/** Asked before each link target is read; a throw of it is passed on. */
	reading?: (soFar: number) => void,
) {
	const targets = new Map<string, Buffer>();
	const jump = folderJumper(tree, top);
	const held = (path: string): Held | undefined => {
		if (!path.startsWith(`${top}/`)) return elsewhere(path);
		const name = path.slice(top.length + 1);
		const entry = tree.entries.get(name);
		if (!entry) {
			return tree.folders.has(name) ? "folder" : elsewhere(path);
		}
		if (entry.mode === SUBMODULE_MODE) return "folder";
		if (entry.mode !== SYMLINK_MODE) return "file";
		const link = targets.get(entry.oid);
		if (!link) throw new Unread(entry.oid);
		// No checkout can make such a link.
		if (link.length > PATH_MAX) throw new Error("a link target too long");
		return { link };
	};
	const placeOf = (reached: string): string | null => {
		if (reached === "/" || `${top}/`.startsWith(`${reached}/`)) return "";
		return reached.startsWith(`${top}/`) ? reached.slice(top.length + 1) : null;
	};
	return async (
		path: string,
	): Promise<
		{ at: string | null; there: boolean } | "loop" | "unfollowed" | "may-return"
	> => {
		const from = path.startsWith("/") ? path : `${top}/${path}`;
		for (;;) {
			try {
				const walked = walkLinks(
					Buffer.from(from, "latin1"),
					() => true,
					held,
					jump,
				);
				if (comesBack?.(walked)) return "may-return";
				if ("at" in walked) return { at: placeOf(walked.at), there: true };
				if ("missing" in walked) {
					return { at: placeOf(walked.missing), there: false };
				}
				if ("throughFile" in walked) {
					return { at: placeOf(walked.beyond), there: false };
				}
				return "loop" in walked ? "loop" : "unfollowed";
			} catch (e) {
				if (!(e instanceof Unread)) return "unfollowed";
				reading?.(targets.size);
				targets.set(
					e.oid,
					Buffer.from(await gitBytes(["cat-file", "blob", e.oid], root)),
				);
			}
		}
	};
}

/**
 * Whether the names after a place of each process's own may lead back: a
 * `..`, or something below a process's folder or one of its descriptors
 * (including `/dev/stdin`, `/dev/stdout`, `/dev/stderr`).
 */
function wayBackFrom(
	place: string,
	onward: readonly string[],
	climbs = false,
): boolean {
	if (climbs || onward.includes("..")) return true;
	const names = [...place.split("/"), ...onward].filter(
		(n) => n !== "" && n !== ".",
	);
	return names.some(
		(name, i) =>
			((name === "cwd" ||
				name === "root" ||
				name === "stdin" ||
				name === "stdout" ||
				name === "stderr") &&
				i + 1 < names.length) ||
			(name === "fd" && i + 2 < names.length),
	);
}

/**
 * A follower for a sandbox that holds the commit at `top` and nothing of the
 * repository's anywhere else. What stands outside the tree is not known, so a
 * way that has left it is taken no further: a `..` after that, or a way back
 * through a process's own folder, `may-return`.
 */
export const sandboxFollower = (root: string, tree: Tree, top: string) =>
	commitFollower(
		root,
		tree,
		top,
		(path) => (`${top}/`.startsWith(`${path}/`) ? "folder" : "nothing"),
		(walked) => {
			if ("perProcess" in walked) {
				return wayBackFrom(
					walked.perProcess,
					walked.onward ?? [],
					walked.climbs === true,
				);
			}
			return (
				"missing" in walked &&
				walked.climbs &&
				!walked.from.startsWith(`${top}/`)
			);
		},
	);
