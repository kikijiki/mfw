import { createHash } from "node:crypto";
import { join } from "node:path";
import { type ConfinedDir, isRefusedPath } from "@mfw/board-core";

/** Names inside a task's directory, beside `task.md`. Trivial enough to
 * inline rather than depend on anything for. */
const SPEC_FILE = "spec.md";
const ATTACHMENTS_DIR = "files";
const TASK_FILE = "task.md";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * The optional parts of a task directory: `spec.md` and `files/*`.
 *
 * Plain files beside `task.md`, outside the parsed/hashed task record so they
 * cannot make a task "malformed". Functions take the board's guard and the task
 * directory; the caller pins the directory against a title-driven rename
 * (`TaskIndex.withTaskDir`).
 *
 * A spec goes into the task's prompt and attachments are served over HTTP, so
 * a task's optional parts are its own files: nothing reached through them may
 * lie outside the task's folder, wherever in the board a link would lead.
 *
 * Caps are sanity limits: attachments are committed to the project branch, so
 * an unbounded upload is a permanent addition to history.
 */
export const CAPS = {
	/** A spec is a design note, not a manual. */
	specBytes: 256 * 1024,
	/** One attachment: a screenshot, a log, a small dataset. */
	attachmentBytes: 5 * 1024 * 1024,
	/** All of one task's attachments together. */
	attachmentsTotalBytes: 25 * 1024 * 1024,
	/** Attachments per task. */
	attachmentCount: 50,
} as const;

/** Refused input the caller should show as-is (maps to a 400, not a 500). */
export class ExtrasError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ExtrasError";
	}
}

/**
 * What every spec/attachment write on a flat board refuses with: a flat task
 * is one file (`tasks/DEMO-1.md`), so it has no directory of its own to hold
 * anything beside it.
 */
export function flatBoardError(): ExtrasError {
	return new ExtrasError(
		"spec and attachments are not supported by a flat board: " +
			"a flat task is one file, with no directory of its own",
	);
}

/** A missing file is an ordinary answer; a refused one must be told. */
function unlessRefused<T>(otherwise: T): (e: unknown) => T {
	return (e) => {
		if (isRefusedPath(e)) throw e;
		return otherwise;
	};
}

/**
 * Is `dir` a directory-layout task's own directory? Every such directory
 * holds the primary file it was scanned through. A flat board's type
 * directory — what `dirname()` of a flat task's path is — holds the task
 * files themselves and no `task.md`, so nothing of a task's own lives there.
 */
async function isTaskDir(board: ConfinedDir, dir: string): Promise<boolean> {
	return board
		.stat(join(dir, TASK_FILE))
		.then(() => true, unlessRefused(false));
}

/** The guard for the task's own folder, or null when `dir` is not one. */
async function ownFiles(
	board: ConfinedDir,
	dir: string,
): Promise<ConfinedDir | null> {
	if (!(await isTaskDir(board, dir))) return null;
	return board.narrow(dir, "task");
}

/** What `getSpec` returns: the text and the token to save it back against. */
export interface SpecDoc {
	body: string;
	/** sha256 of the file's bytes; `""` when the task has no spec yet. */
	hash: string;
	exists: boolean;
}

export interface AttachmentInfo {
	name: string;
	size: number;
	/** Milliseconds since epoch. */
	modifiedAt: number;
}

// --- spec -------------------------------------------------------------------

const NO_SPEC: SpecDoc = { body: "", hash: "", exists: false };

async function specIn(own: ConfinedDir, dir: string): Promise<SpecDoc> {
	return own
		.readText(join(dir, SPEC_FILE))
		.then(
			(body) => ({ body, hash: sha256(body), exists: true }),
			unlessRefused(NO_SPEC),
		);
}

export async function readSpec(
	board: ConfinedDir,
	dir: string,
): Promise<SpecDoc> {
	const own = await ownFiles(board, dir);
	return own ? specIn(own, dir) : NO_SPEC;
}

/**
 * Write (or remove, when `body` is blank) the spec. `baseHash` is the hash the
 * caller last read; on mismatch returns null so the caller can surface the
 * current text instead of overwriting.
 */
export async function writeSpec(
	board: ConfinedDir,
	dir: string,
	body: string,
	baseHash: string | undefined,
): Promise<SpecDoc | null> {
	const own = await ownFiles(board, dir);
	if (!own) throw flatBoardError();
	if (Buffer.byteLength(body, "utf8") > CAPS.specBytes) {
		throw new ExtrasError(
			`a spec is capped at ${CAPS.specBytes / 1024} KiB, split the work or link a file`,
		);
	}
	const current = await specIn(own, dir);
	if (baseHash !== undefined && baseHash !== current.hash) return null;
	if (body.trim() === "") {
		await own.removeWithin(join(dir, SPEC_FILE), { force: true });
		return NO_SPEC;
	}
	await own.writeAtomic(join(dir, SPEC_FILE), body);
	return { body, hash: sha256(body), exists: true };
}

// --- attachments ------------------------------------------------------------

/**
 * An attachment name is a single, shell-safe path segment: no separators, no
 * leading dot (avoids `.tmp-*` scratch files and dotfiles), no NUL, bounded.
 * Rejected rather than rewritten, which would break the user's markdown link.
 */
const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._ +()@=,-]{0,119}$/;

export function assertAttachmentName(name: string): void {
	if (!NAME_RE.test(name) || name.includes("..")) {
		throw new ExtrasError(
			"attachment names must be 1-120 characters of letters, digits and " +
				"`._ +()@=,-`, starting with a letter, digit or underscore",
		);
	}
}

function attachmentsDir(dir: string): string {
	return join(dir, ATTACHMENTS_DIR);
}

async function attachmentsIn(
	own: ConfinedDir,
	dir: string,
): Promise<AttachmentInfo[]> {
	const names = await own
		.readdir(attachmentsDir(dir))
		.then((entries) => entries.map((e) => e.name), unlessRefused<string[]>([]));
	const out: AttachmentInfo[] = [];
	for (const name of names.sort()) {
		if (name.startsWith(".")) continue;
		// One that vanished is skipped; one that leads away is refused by name.
		const st = await own
			.stat(join(attachmentsDir(dir), name))
			.catch(unlessRefused(null));
		if (!st?.isFile()) continue;
		out.push({ name, size: st.size, modifiedAt: st.mtimeMs });
	}
	return out;
}

export async function listAttachments(
	board: ConfinedDir,
	dir: string,
): Promise<AttachmentInfo[]> {
	const own = await ownFiles(board, dir);
	return own ? attachmentsIn(own, dir) : [];
}

/** Add or replace one attachment, enforcing every cap before touching disk. */
export async function putAttachment(
	board: ConfinedDir,
	dir: string,
	name: string,
	bytes: Uint8Array,
): Promise<AttachmentInfo> {
	const own = await ownFiles(board, dir);
	if (!own) throw flatBoardError();
	assertAttachmentName(name);
	if (bytes.byteLength === 0) throw new ExtrasError("attachment is empty");
	if (bytes.byteLength > CAPS.attachmentBytes) {
		throw new ExtrasError(
			`attachment is ${bytes.byteLength} bytes; the limit is ${CAPS.attachmentBytes / 1024 / 1024} MiB per file`,
		);
	}
	const existing = await attachmentsIn(own, dir);
	const replaced = existing.find((a) => a.name === name);
	if (!replaced && existing.length >= CAPS.attachmentCount) {
		throw new ExtrasError(
			`a task holds at most ${CAPS.attachmentCount} attachments`,
		);
	}
	const total =
		existing.reduce((n, a) => n + a.size, 0) -
		(replaced?.size ?? 0) +
		bytes.byteLength;
	if (total > CAPS.attachmentsTotalBytes) {
		throw new ExtrasError(
			`this would take the task's attachments to ${total} bytes; the limit is ${CAPS.attachmentsTotalBytes / 1024 / 1024} MiB in total`,
		);
	}
	await own.writeAtomic(join(attachmentsDir(dir), name), bytes, {
		parents: true,
	});
	return { name, size: bytes.byteLength, modifiedAt: Date.now() };
}

export async function readAttachment(
	board: ConfinedDir,
	dir: string,
	name: string,
): Promise<Buffer | null> {
	const own = await ownFiles(board, dir);
	if (!own) return null;
	assertAttachmentName(name);
	return own
		.readFile(join(attachmentsDir(dir), name))
		.catch(unlessRefused(null));
}

export async function deleteAttachment(
	board: ConfinedDir,
	dir: string,
	name: string,
): Promise<boolean> {
	const own = await ownFiles(board, dir);
	if (!own) throw flatBoardError();
	assertAttachmentName(name);
	const path = join(attachmentsDir(dir), name);
	const there = await own.stat(path).then(() => true, unlessRefused(false));
	if (!there) return false;
	await own.removeWithin(path, { force: true });
	// Remove an empty `files/`: git does not track empty dirs, so it would differ across checkouts.
	// Not empty, or already gone: `rmdir` refuses both, and that is fine.
	await own.removeEmptyDir(attachmentsDir(dir)).catch(unlessRefused(undefined));
	return true;
}
