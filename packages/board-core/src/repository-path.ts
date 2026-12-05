/**
 * The one way a path that decides what mfw audits comes in: a git or common
 * directory, a work tree, a repository recorded inside one, a link in a git
 * directory and what it leads to. Git and the file system give such a path as
 * bytes. It is taken as text only where the text names the very same thing for
 * every program that reads it: the bytes decode strictly, with nothing put in
 * place of what is no text, and hold no backslash, which Bun's `realpath` reads
 * as a separator. Anything else is refused, and never looked for under what a
 * looser reading of it would spell: that may name another folder, which would
 * be checked while git used this one. Links are followed here, so that every
 * one on the way is held to the same.
 */
import { isAbsolute } from "node:path";
import { isRefusedPath, RefusedPathError } from "./confined.ts";
import {
	shownBytes,
	strictText,
	textOf,
	type Walked,
	walkLinks,
} from "./link-walk.ts";
import { errorText, type RefusalArea } from "./refusal-text.ts";

/** `bytes` as the text that names the very same thing, or null where none does. */
export const exactText = (bytes: Uint8Array): string | null =>
	bytes.includes(0x5c) ? null : strictText(bytes);

export { shownBytes };

/** Why nothing is made of `path`: mfw could not look at it, and `e` says why. */
export const unlooked = (
	path: string | Buffer,
	e: unknown,
	area: RefusalArea = "git-unread",
): RefusedPathError =>
	e instanceof RefusedPathError
		? e
		: new RefusedPathError("git-part-unread", area, {
				path: shownBytes(Buffer.from(path)),
				said: saidOf(e),
			});

/** `look` at `path`, with any way it fails said as a refusal. */
export function looking<T>(
	path: string | Buffer,
	look: () => T,
	area?: RefusalArea,
): T {
	try {
		return look();
	} catch (e) {
		throw unlooked(path, e, area);
	}
}

/** Why the path `bytes` name is not used; `area` where the way out differs. */
export const oddPath = (
	bytes: Uint8Array,
	area: RefusalArea = "git-path",
): RefusedPathError =>
	new RefusedPathError("git-odd-path", area, { path: shownBytes(bytes) });

/**
 * What a failed file call said, without the path it quotes: Bun writes U+FFFD
 * there for bytes that are no text, so the path is given apart (`shownBytes`).
 */
export function saidOf(e: unknown): string {
	const quoted = (e as { path?: unknown } | null)?.path;
	const said = errorText(e);
	return typeof quoted === "string" ? said.replace(` '${quoted}'`, "") : said;
}

/** The path `bytes` name, as text; throws why it has none. */
export function pathText(bytes: Uint8Array): string {
	const text = exactText(bytes);
	if (text === null) throw oddPath(bytes);
	return text;
}

/**
 * A path mfw was handed as text (a setting, a folder to run in) held to the same
 * rule. Throws why it is not used.
 */
export function heldPath(path: string): string {
	const bytes = Buffer.from(path);
	// Half a character has no bytes of its own: it would come back as another.
	if (bytes.toString() !== path) throw oddPath(bytes);
	pathText(bytes);
	return path;
}

/** Where a path leads, or why it leads nowhere and how far it got. */
export type Followed =
	/** It names this, with no link left on the way. */
	| { at: string }
	/** Nothing is there; this is what a write through it would make. */
	| { missing: string }
	/** It goes on past this, which is no folder. */
	| { throughFile: string }
	/** The links on the way go round. */
	| { loop: string };

/** Why `path` is not used: it reaches `target`, which each process has its own of. */
export const perProcessPath = (
	path: Buffer,
	walked: { perProcess: string; link: string | null },
): RefusedPathError =>
	new RefusedPathError("link-process", "git-process", {
		path: shownBytes(path),
		...(walked.link === null ? {} : { link: textOf(walked.link) }),
		target: textOf(walked.perProcess),
	});

/**
 * `path` as git takes it from `folder`, with nothing collapsed: a `..` after a
 * link goes up from where the link leads, as `resolve` would not have it.
 */
export const fromFolder = (folder: string, path: string): string =>
	isAbsolute(path) ? path : `${folder}/${path}`;

/**
 * Follows `path`, which is absolute, as the kernel does. Throws where it, or a
 * link on the way, leads through a path mfw does not use or a place of each
 * process's own, and where a part cannot be looked at.
 */
export function follow(path: string): Followed {
	const asked = Buffer.from(heldPath(path));
	const walked: Walked = looking(path, () =>
		walkLinks(asked, (target) => exactText(target) !== null),
	);
	if ("perProcess" in walked) throw perProcessPath(asked, walked);
	if ("odd" in walked) {
		throw new RefusedPathError("git-odd-path", "git-path", {
			link: textOf(walked.odd),
			target: shownBytes(walked.target),
		});
	}
	if ("at" in walked) return { at: textOf(walked.at) };
	if ("missing" in walked) return { missing: textOf(walked.missing) };
	if ("throughFile" in walked) {
		return { throughFile: textOf(walked.throughFile) };
	}
	return { loop: textOf(walked.loop) };
}

/** What `path` names with no link on the way, or null where it names nothing. */
export function realPath(path: string): string | null {
	const followed = follow(path);
	return "at" in followed ? followed.at : null;
}

/**
 * Where `path` leads, or null where it is proven that nothing is there: a name
 * on the way is missing, or something that is no folder stands in it. For
 * wherever "nothing" lets something pass, which a null of `realPath` must not:
 * that covers a loop too.
 */
export function whereThere(path: string): string | null {
	const followed = follow(path);
	if ("loop" in followed) {
		const facts = { path, target: followed.loop };
		throw new RefusedPathError("link-loop", "git-part", facts);
	}
	return "at" in followed ? followed.at : null;
}

/**
 * `look`, on the way to the repository recorded at `folder`: a refusal says
 * which folder, and where the way is stuck, the way out of recording it.
 */
export function recordedAt<T>(folder: string, look: () => T): T {
	try {
		return look();
	} catch (e) {
		if (!(e instanceof RefusedPathError)) throw e;
		const stuck = e.reason === "link-loop" || e.reason === "git-part-unread";
		const area = stuck ? "git-recorded-path" : e.area;
		throw new RefusedPathError(e.reason, area, { ...e.facts, root: folder });
	}
}

/** `look`, at something written in `file`: a refusal of it says which file. */
export function writtenIn<T>(file: string, look: () => T): T {
	try {
		return look();
	} catch (e) {
		if (!(e instanceof RefusedPathError)) throw e;
		throw new RefusedPathError(e.reason, e.area, { ...e.facts, root: file });
	}
}

/**
 * `whereThere` for a path that is no git directory's: a refusal says what it is
 * to mfw, and the way out of that.
 */
export function whereThereAs(
	path: string,
	area: "check-root-path" | "pinned-file",
): string | null {
	try {
		return whereThere(path);
	} catch (e) {
		if (!isRefusedPath(e)) throw e;
		throw new RefusedPathError(e.reason, area, e.facts);
	}
}
