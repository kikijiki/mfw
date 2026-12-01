import {
	blobBytes,
	blobSizes,
	type ChangedEntry,
	ChangeUnreadableError,
	changedEntries,
	changedLineCounts,
	decodedText,
	GITLINK,
	isAbsent,
	PLAIN_DIFF,
	readBytes,
} from "./run-change.ts";

/**
 * The files of a change as a person reviews them. Every changed file is listed,
 * and each is one of three kinds: shown inline, read in pages, or one whose
 * contents cannot be shown at all, which an approval has to name. Nothing is
 * left out and nothing is shown cut short.
 */

/** A change of more files than this is not listed in part: it is unreadable. */
const MAX_CHANGED_FILES = 20_000;
/** A side up to this is shown inline, both sides together... */
const INLINE_FILE_BYTES = 192 * 1024;
const INLINE_FILE_LINES = 4_000;
/** ...until the files before it have used this much; the rest are paged. */
const INLINE_TOTAL_BYTES = 2 * 1024 * 1024;
/** A side past this is not put on a screen, in pages or at all. */
const SHOWABLE_BYTES = 16 * 1024 * 1024;
/** One page of a paged file, in UTF-16 units. */
const PAGE_UNITS = 100_000;

interface ReviewSide {
	mode: string;
	/** Null for a submodule, whose content is not in this repository. */
	bytes: number | null;
	/** The blob's id; a submodule's is the commit it points at. */
	hash: string;
}

type UnshownWhy = "binary" | "submodule" | "too_large";

export interface ReviewFile {
	/** Selects the file: the hex of its path's exact bytes. */
	key: string;
	/** The path for a person: hidden characters and non-text bytes written out. */
	path: string;
	oldPath: string;
	status: "added" | "modified" | "deleted" | "renamed";
	/** A moved file whose contents are the very same: only its name changed. */
	contentsUnchanged: boolean;
	/** Both sides whole, when inline; empty when paged or not shown. */
	oldText: string;
	newText: string;
	/** Its contents cannot be shown: see `unshown`. */
	binary: boolean;
	unshown: {
		why: UnshownWhy;
		old: ReviewSide | null;
		new: ReviewSide | null;
	} | null;
	/** Too much for one screen: every line of its diff is read in pages. */
	paged: boolean;
	/** Set when the file's mode changed, which no line of text shows. */
	mode: { from: string; to: string } | null;
	/** Lines added and removed; null where there are no lines to count. */
	added: number | null;
	removed: number | null;
}

/** One file's facts, before any content is read. */
export interface FileFacts {
	entry: ChangedEntry;
	lines: { added: number; removed: number } | null;
	old: ReviewSide | null;
	new: ReviewSide | null;
	unshown: UnshownWhy | null;
}

const isBlob = (mode: string, oid: string) =>
	!isAbsent(oid) && mode !== GITLINK;

/** Every changed file of `base`..`commit`, with all that approval depends on. */
export async function changeFacts(
	root: string,
	base: string,
	commit: string,
): Promise<FileFacts[]> {
	const entries = await changedEntries(root, base, commit);
	if (entries.length > MAX_CHANGED_FILES) {
		throw new ChangeUnreadableError(
			"unreadable",
			`${entries.length} files changed, more than can be listed`,
		);
	}
	const counts = await changedLineCounts(root, base, commit);
	if (counts.length !== entries.length) {
		throw new ChangeUnreadableError("unreadable", "the two listings disagree");
	}
	const sizes = await blobSizes(
		root,
		entries.flatMap((e) => [
			...(isBlob(e.oldMode, e.oldOid) ? [e.oldOid] : []),
			...(isBlob(e.newMode, e.newOid) ? [e.newOid] : []),
		]),
	);
	return entries.map((entry, i) => {
		const side = (mode: string, oid: string): ReviewSide | null =>
			isAbsent(oid) ? null : { mode, hash: oid, bytes: sizes.get(oid) ?? null };
		const old = side(entry.oldMode, entry.oldOid);
		const now = side(entry.newMode, entry.newOid);
		const lines = counts[i] ?? null;
		const submodule = entry.oldMode === GITLINK || entry.newMode === GITLINK;
		const large = [old, now].some((s) => (s?.bytes ?? 0) > SHOWABLE_BYTES);
		return {
			entry,
			lines,
			old,
			new: now,
			unshown: submodule
				? "submodule"
				: lines === null
					? "binary"
					: large
						? "too_large"
						: null,
		};
	});
}

const sideText = async (
	root: string,
	side: ReviewSide | null,
): Promise<string> =>
	side ? decodedText(await blobBytes(root, side.hash, side.bytes ?? 0)) : "";

const tooManyLines = (text: string): boolean => {
	let lines = 0;
	for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
		if (++lines > INLINE_FILE_LINES) return true;
	}
	return false;
};

const statusOf = (code: string): ReviewFile["status"] =>
	code.startsWith("A")
		? "added"
		: code.startsWith("D")
			? "deleted"
			: code.startsWith("R")
				? "renamed"
				: "modified";

/** The files as the review screen is sent them: inline while that stays small. */
export async function reviewFiles(
	root: string,
	facts: readonly FileFacts[],
): Promise<ReviewFile[]> {
	const out: ReviewFile[] = [];
	let spent = 0;
	for (const f of facts) {
		const { entry } = f;
		const cost = (f.old?.bytes ?? 0) + (f.new?.bytes ?? 0);
		let inline =
			f.unshown === null &&
			Math.max(f.old?.bytes ?? 0, f.new?.bytes ?? 0) <= INLINE_FILE_BYTES &&
			spent + cost <= INLINE_TOTAL_BYTES;
		let oldText = "";
		let newText = "";
		if (inline) {
			oldText = await sideText(root, f.old);
			newText = await sideText(root, f.new);
			if (tooManyLines(oldText) || tooManyLines(newText)) {
				inline = false;
				oldText = "";
				newText = "";
			} else spent += cost;
		}
		out.push({
			key: entry.newPath.key,
			path: entry.newPath.shown,
			oldPath: entry.oldPath.shown,
			status: statusOf(entry.code),
			contentsUnchanged:
				statusOf(entry.code) === "renamed" && f.old?.hash === f.new?.hash,
			oldText,
			newText,
			binary: f.unshown !== null,
			unshown:
				f.unshown === null ? null : { why: f.unshown, old: f.old, new: f.new },
			paged: f.unshown === null && !inline,
			mode:
				f.old && f.new && f.old.mode !== f.new.mode
					? { from: f.old.mode, to: f.new.mode }
					: null,
			added: f.lines?.added ?? null,
			removed: f.lines?.removed ?? null,
		});
	}
	return out;
}

/** The whole diff of one file that can be shown, as unified diff lines. */
async function fileDiffText(root: string, f: FileFacts): Promise<string> {
	if (f.old && f.new) {
		if (f.old.hash === f.new.hash) return "";
		// Two blobs, so no path or attribute has any say in how they are read.
		const out = decodedText(
			await readBytes(
				root,
				["diff", ...PLAIN_DIFF, "--text", "-U3", f.old.hash, f.new.hash],
				4 * SHOWABLE_BYTES,
			),
		);
		const first = out.indexOf("\n@@");
		if (first < 0) {
			throw new ChangeUnreadableError("unreadable", "a file's diff is empty");
		}
		return out.slice(first + 1);
	}
	const mark = f.new ? "+" : "-";
	const text = await sideText(root, f.new ?? f.old);
	if (text === "") return "";
	const ended = text.endsWith("\n");
	const body = (ended ? text.slice(0, -1) : text)
		.split("\n")
		.map((line) => `${mark}${line}`)
		.join("\n");
	return `${body}\n${ended ? "" : "\\ No newline at end of file\n"}`;
}

/**
 * `text` in pages that put back together are `text`: broken after a line where
 * one fits, and within a line, between two characters, only when it must be.
 */
function pagesOfText(text: string, units = PAGE_UNITS): string[] {
	const pages: string[] = [];
	let from = 0;
	while (text.length - from > units) {
		let to = text.lastIndexOf("\n", from + units - 1) + 1;
		if (to <= from) {
			to = from + units;
			// Never between the two halves of one character.
			const last = text.charCodeAt(to - 1);
			if (last >= 0xd800 && last <= 0xdbff) to -= 1;
		}
		pages.push(text.slice(from, to));
		from = to;
	}
	if (from < text.length || pages.length === 0) pages.push(text.slice(from));
	return pages;
}

export interface ReviewPage {
	/** From 0. */
	page: number;
	pages: number;
	text: string;
}

export async function reviewFilePage(
	root: string,
	f: FileFacts,
	page: number,
): Promise<ReviewPage> {
	const pages = pagesOfText(await fileDiffText(root, f));
	const at = Math.min(Math.max(Math.trunc(page) || 0, 0), pages.length - 1);
	return { page: at, pages: pages.length, text: pages[at] as string };
}
