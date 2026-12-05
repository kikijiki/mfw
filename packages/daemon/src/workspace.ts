import { constants, type Stats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import {
	isAbsence,
	isRefusedPath,
	mayBeThere,
	treeFiles,
	unlooked,
} from "@mfw/board-core";
import { git, gitRaw } from "./git.ts";
import { repoConfigRefusal } from "./host-git/repo-config.ts";
import { PLAIN } from "./lead/plain-errors.ts";
import type { RunRegistry } from "./run-registry.ts";

/**
 * Read-only workspace browser over the project root or a run's workspace.
 *
 * Path containment is why this is a daemon service and not a tRPC router: a
 * lexical `startsWith(root)` check passes a symlink inside the tree that points
 * at `/etc`, and agents commit symlinks freely. Every path is first followed by
 * the tree's guard (`ConfinedDir`) so the check runs on the physical path, and
 * listings never follow symlinks (a link out of the tree is reported as a link).
 *
 * Reads are capped (default 1 MiB), binaries are refused with a marker, and
 * listings are capped so a `node_modules` directory cannot flood a response.
 */

/** A path that escaped the base directory; mapped to FORBIDDEN by the API. */
export class PathEscapeError extends Error {
	constructor(requested: string) {
		super(`path '${requested}' resolves outside the workspace`);
		this.name = "PathEscapeError";
	}
}

/**
 * What a page is told where a guard did not take `requested`: that it is
 * outside only where the refusal proves it, a name or a link that leads out.
 * Any other refusal, and any other error, says itself.
 */
export function outsideIfProven(e: unknown, requested: string): unknown {
	const leaves =
		isRefusedPath(e) &&
		(e.reason === "outside-path" || e.reason === "link-leaves");
	return leaves ? new PathEscapeError(requested) : e;
}

/** Missing file/dir/workspace; mapped to NOT_FOUND by the API. */
export class NotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NotFoundError";
	}
}

/**
 * A read of the repository that a page depends on did not answer. It is said,
 * never shown as an empty list, an empty diff or a clean tree. `detail` stays
 * on the server.
 */
export class RepoUnreadableError extends Error {
	constructor(readonly detail?: unknown) {
		super(PLAIN.repoUnreadable);
		this.name = "RepoUnreadableError";
	}
}

/**
 * What to throw where a status in `cwd` gave no answer: where mfw has a framed
 * refusal of the repository, that one, which a screen shows with its fix; else
 * that it could not be read, with the rest kept on the server.
 */
export async function unanswered(cwd: string, stderr: string): Promise<Error> {
	const refused = await repoConfigRefusal(cwd);
	return refused?.error ?? new RepoUnreadableError(refused?.message ?? stderr);
}

export type EntryKind = "file" | "dir" | "symlink" | "other";

export interface DirEntry {
	name: string;
	/** Base-relative, always with `/` separators. */
	path: string;
	kind: EntryKind;
	/** Bytes for files, null for anything else. Never followed for symlinks. */
	size: number | null;
	modifiedAt: number | null;
	/** Symlinks only: true when the target leaves the tree. Never followed. */
	escapes?: boolean;
}

export interface DirListing {
	/** "root" or the runId whose workspace was listed. */
	base: string;
	path: string;
	entries: DirEntry[];
	/** True when the directory has more entries than `MAX_ENTRIES`. */
	truncated: boolean;
}

export interface FileContents {
	path: string;
	size: number;
	/** Bytes actually returned (≤ `maxBytes`). */
	bytes: number;
	truncated: boolean;
	binary: boolean;
	text: string;
	/** Human-readable reason when `text` is empty despite a non-empty file. */
	marker: string | null;
}

export interface WorkspaceStatusFile {
	path: string;
	/** Porcelain XY codes: index status, work tree status. */
	index: string;
	worktree: string;
	/** Original path for renames/copies. */
	from?: string;
}

export interface FileDiff {
	path: string;
	status: "added" | "modified" | "deleted";
	oldText: string;
	newText: string;
	binary: boolean;
}

export interface WorkspaceStatus {
	base: string;
	branch: string | null;
	clean: boolean;
	files: WorkspaceStatusFile[];
}

export interface WorkspaceRef {
	runId: string;
	taskId: string | null;
	branch: string | null;
	path: string;
	state: string;
	label: string;
}

const DEFAULT_MAX_BYTES = 1024 * 1024;
const MAX_ENTRIES = 2000;
/** Bytes inspected for NUL before declaring a file binary (git's heuristic). */
const SNIFF_BYTES = 8000;
/** Per side, for `diffFile`. */
const MAX_DIFF_BYTES = 512 * 1024;

/** Largest image the file viewer will serve as bytes. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const FILE_IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".avif": "image/avif",
};

/** The content type served for a viewer image; null for anything that is not one (never guessed from content). */
export const viewerImageMime = (path: string): string | null =>
	FILE_IMAGE_MIME[extname(path).toLowerCase()] ?? null;

export class WorkspaceService {
	constructor(private readonly deps: { root: string; registry: RunRegistry }) {}

	/** Workspaces that still exist on disk, for the base picker. */
	async workspaces(): Promise<WorkspaceRef[]> {
		const rows = await this.deps.registry.list();
		const out: WorkspaceRef[] = [];
		for (const run of rows) {
			// A brain turn's scratch dir is not a workspace anyone should base work on.
			if (!run.workspacePath || run.kind === "brain") continue;
			try {
				await stat(run.workspacePath);
			} catch {
				continue; // finalized and cleaned up
			}
			out.push({
				runId: run.id,
				taskId: run.taskId,
				branch: run.branch,
				path: run.workspacePath,
				state: run.state,
				label: run.label,
			});
		}
		return out.reverse(); // registry.list() is oldest-first
	}

	async listDir(input: { path?: string; runId?: string }): Promise<DirListing> {
		const base = await this.baseDir(input.runId);
		const dir = await this.resolveWithin(base, input.path);
		const st = await stat(dir);
		if (!st.isDirectory()) {
			throw new NotFoundError(`${input.path ?? "."} is not a directory`);
		}

		const tree = treeFiles(base);
		const names = (
			await tree.readdir(dir).catch((e) => {
				throw outsideIfProven(e, input.path ?? ".");
			})
		).map((e) => e.name);
		const truncated = names.length > MAX_ENTRIES;
		const entries: DirEntry[] = [];
		for (const name of names.sort().slice(0, MAX_ENTRIES)) {
			const full = join(dir, name);
			// lstat, never stat: symlinks must not be followed.
			let info: Stats;
			try {
				info = await tree.lstat(full);
			} catch {
				continue; // vanished between readdir and lstat (live workspace)
			}
			const kind: EntryKind = info.isSymbolicLink()
				? "symlink"
				: info.isDirectory()
					? "dir"
					: info.isFile()
						? "file"
						: "other";
			entries.push({
				name,
				path: toPosix(relative(base, full)),
				kind,
				size: kind === "file" ? info.size : null,
				modifiedAt: info.mtimeMs,
				...(kind === "symlink"
					? { escapes: await this.linkEscapes(base, full) }
					: {}),
			});
		}
		entries.sort(
			(a, b) =>
				Number(b.kind === "dir") - Number(a.kind === "dir") ||
				a.name.localeCompare(b.name),
		);
		return {
			base: input.runId ?? "root",
			path: toPosix(relative(base, dir)),
			entries,
			truncated,
		};
	}

	async readFile(input: {
		path: string;
		runId?: string;
		maxBytes?: number;
	}): Promise<FileContents> {
		const max = Math.min(
			Math.max(input.maxBytes ?? DEFAULT_MAX_BYTES, 1),
			DEFAULT_MAX_BYTES,
		);
		const base = await this.baseDir(input.runId);
		const file = await this.resolveWithin(base, input.path);
		const st = await stat(file);
		if (st.isDirectory()) {
			throw new NotFoundError(`${input.path} is a directory, not a file`);
		}

		const want = Math.min(st.size, max);
		const buf = await this.read(base, file, want, input.path);
		const relPath = toPosix(relative(base, file));
		if (buf.subarray(0, SNIFF_BYTES).includes(0)) {
			return {
				path: relPath,
				size: st.size,
				bytes: 0,
				truncated: false,
				binary: true,
				text: "",
				marker: "binary file (contains NUL bytes), not rendered",
			};
		}
		const truncated = st.size > want;
		return {
			path: relPath,
			size: st.size,
			bytes: want,
			truncated,
			binary: false,
			text: new TextDecoder().decode(buf),
			marker: truncated
				? `truncated: showing the first ${want} of ${st.size} bytes`
				: null,
		};
	}

	/**
	 * Raw bytes of an image in the base, for `<img>`. Same containment as
	 * `readFile` (realpath inside the base); only image extensions, capped at
	 * `MAX_IMAGE_BYTES`.
	 */
	async readImage(input: {
		path: string;
		runId?: string;
	}): Promise<{ data: Buffer; mime: string; size: number }> {
		const mime = viewerImageMime(input.path);
		if (!mime) throw new NotFoundError(`${input.path} is not an image`);
		const base = await this.baseDir(input.runId);
		const file = await this.resolveWithin(base, input.path);
		const st = await stat(file);
		if (!st.isFile()) throw new NotFoundError(`${input.path} is not a file`);
		if (st.size > MAX_IMAGE_BYTES) {
			throw new NotFoundError(`${input.path} is too large to serve`);
		}
		const data = await this.read(base, file, st.size, input.path);
		return { data: Buffer.from(data), mime, size: st.size };
	}

	async gitStatus(input: { runId?: string } = {}): Promise<WorkspaceStatus> {
		const base = await this.gitBaseDir(input.runId);
		const head = await git(["symbolic-ref", "--short", "-q", "HEAD"], base);
		// gitRaw, not `git()`: that trims stdout, and porcelain records start
		// with a status character that is often a space (" M path").
		const porcelain = await gitRaw(["status", "--porcelain", "-z"], base);
		// A status git did not give whole is not one that found nothing changed.
		if (!porcelain.ok || porcelain.truncated) {
			throw await unanswered(base, porcelain.stderr);
		}
		const files: WorkspaceStatusFile[] = [];
		const parts = porcelain.stdout.split("\0").filter((p) => p.length > 0);
		for (let i = 0; i < parts.length; i++) {
			const record = parts[i] as string;
			const index = record[0] ?? " ";
			const worktree = record[1] ?? " ";
			const path = record.slice(3);
			// Renames/copies emit the original path as the next NUL-separated field.
			let from: string | undefined;
			if (index === "R" || index === "C") {
				from = parts[++i] as string;
			}
			files.push({ path, index, worktree, ...(from ? { from } : {}) });
		}
		return {
			base: input.runId ?? "root",
			branch: head.exitCode === 0 && head.stdout ? head.stdout : null,
			clean: files.length === 0,
			files,
		};
	}

	/**
	 * Both sides of one dirty file: HEAD against what is on disk now (index and
	 * workspace changes combined).
	 *
	 * `fromPath` is the pre-rename path from a `gitStatus` row; without it a
	 * rename reads as "added", since the new path never existed at HEAD.
	 */
	async diffFile(input: {
		path: string;
		runId?: string;
		fromPath?: string;
	}): Promise<FileDiff> {
		const base = await this.gitBaseDir(input.runId);
		const relPath = stripLeadingSlashes(input.path);
		const oldPath = input.fromPath
			? stripLeadingSlashes(input.fromPath)
			: relPath;

		let newText = "";
		let exists = true;
		let oversize = false;
		try {
			const file = await this.resolveWithin(base, relPath);
			const st = await stat(file);
			if (st.isDirectory()) {
				throw new NotFoundError(`${relPath} is a directory, not a file`);
			}
			if (st.size > MAX_DIFF_BYTES) oversize = true;
			const want = Math.min(st.size, MAX_DIFF_BYTES);
			newText = new TextDecoder().decode(
				await this.read(base, file, want, relPath),
			);
		} catch (e) {
			if (e instanceof NotFoundError) exists = false;
			else throw e;
		}

		// After the containment check above, which refuses a path that leaves.
		const head = await this.headSide(base, oldPath);
		const tracked = head !== null;
		if (head?.oversize) oversize = true;

		if (!tracked && !exists) {
			throw new NotFoundError(`no such path: ${relPath}`);
		}

		const oldText = head?.text ?? "";
		// A side too large to carry is not compared: a cut one would draw a
		// difference that is not there, or hide one that is.
		const binary = oversize || containsNul(oldText) || containsNul(newText);

		return {
			path: relPath,
			status: !tracked ? "added" : !exists ? "deleted" : "modified",
			oldText: binary ? "" : oldText,
			newText: binary ? "" : newText,
			binary,
		};
	}

	/** The file at HEAD; null only when HEAD is known not to have it. */
	private async headSide(
		base: string,
		path: string,
	): Promise<{ text: string; oversize: boolean } | null> {
		const head = await gitRaw(["rev-parse", "--verify", "-q", "HEAD"], base);
		// Exit 1: no commit yet.
		if (head.exitCode === 1) return null;
		if (head.exitCode !== 0) throw new RepoUnreadableError(head.stderr);
		const entry = await gitRaw(
			["--literal-pathspecs", "ls-tree", "-z", head.stdout.trim(), "--", path],
			base,
		);
		if (entry.exitCode !== 0 || entry.truncated) {
			throw new RepoUnreadableError(entry.stderr);
		}
		const [, type, oid] =
			/^\d+ (blob|tree|commit) ([0-9a-f]+)\t/.exec(entry.stdout) ?? [];
		if (!oid || type === "tree") return null;
		if (type === "commit") {
			return { text: `Subproject commit ${oid}\n`, oversize: false };
		}
		const body = await gitRaw(["cat-file", "blob", oid], base, {
			maxOutputBytes: MAX_DIFF_BYTES,
			partial: true,
		});
		if (body.truncated) return { text: "", oversize: true };
		if (body.exitCode !== 0) throw new RepoUnreadableError(body.stderr);
		return { text: body.stdout, oversize: false };
	}

	// ------------------------------------------------------------------
	// containment
	// ------------------------------------------------------------------

	/**
	 * Where host git may run for a request: the project root only. A run's
	 * clone is agent-writable, and git there would run what its config names;
	 * its changes are read from the imported result, on the run's page.
	 */
	private async gitBaseDir(runId?: string): Promise<string> {
		if (runId) {
			throw new NotFoundError(
				`run ${runId}'s clone is not read with host git: see its changes on the run`,
			);
		}
		return this.baseDir();
	}

	/** The physical directory a request is scoped to. */
	private async baseDir(runId?: string): Promise<string> {
		if (!runId) return this.realOrThrow(this.deps.root, "project root");
		const run = await this.deps.registry.get(runId);
		if (!run) throw new NotFoundError(`unknown run ${runId}`);
		if (!run.workspacePath) {
			throw new NotFoundError(`run ${runId} has no workspace`);
		}
		return this.realOrThrow(run.workspacePath, `workspace of run ${runId}`);
	}

	private async realOrThrow(path: string, what: string): Promise<string> {
		try {
			return await realpath(path);
		} catch {
			throw new NotFoundError(`${what} does not exist: ${path}`);
		}
	}

	/**
	 * The first `length` bytes of a file `resolveWithin` named. A live agent can
	 * swap a folder for a link between that check and this open, so the open goes
	 * through the tree's guard, which follows no link out of `base`.
	 */
	private async read(
		base: string,
		file: string,
		length: number,
		requested: string,
	): Promise<Uint8Array> {
		const buf = new Uint8Array(length);
		const handle = await treeFiles(base)
			.openFile(file, constants.O_RDONLY)
			.catch((e) => {
				throw outsideIfProven(e, requested);
			});
		try {
			if (length > 0) await handle.read(buf, 0, length, 0);
		} finally {
			await handle.close();
		}
		return buf;
	}

	/**
	 * Resolve a caller-supplied path against `base` and verify it stays inside:
	 * `<base>/link` with `link -> /etc` passes any lexical prefix test. The
	 * links are followed by the tree's guard, one name at a time, not by
	 * `realpath`. Absolute inputs are treated as base-relative (`/etc/passwd`
	 * means `<base>/etc/passwd`).
	 */
	private async resolveWithin(base: string, rel?: string): Promise<string> {
		const requested = rel ?? "";
		const target = resolve(base, stripLeadingSlashes(requested));
		try {
			const real = await treeFiles(base).realPath(target);
			await lstat(real);
			return real;
		} catch (e) {
			if (isRefusedPath(e)) {
				// What is not there is only missing, wherever its name leads.
				const leaves =
					e.reason === "outside-path" || e.reason === "link-leaves";
				if (!leaves || mayBeThere(target)) throw outsideIfProven(e, requested);
			} else if (!isAbsence(e, target)) {
				// What could not be looked at is not called missing.
				throw unlooked(target, e, "tree");
			}
			throw new NotFoundError(`no such path: ${requested || "."}`);
		}
	}

	/** Does a symlink point out of the tree? The flag is for the UI; the refusal
	 *  is in `resolveWithin`. A dangling link escapes nothing. */
	private async linkEscapes(base: string, link: string): Promise<boolean> {
		try {
			await treeFiles(base).realPath(link);
			return false;
		} catch (e) {
			if (!isRefusedPath(e)) return false;
			if (e.reason === "link-process") return true;
			return e.reason === "link-leaves" && mayBeThere(link);
		}
	}
}

function toPosix(p: string): string {
	return p.split(sep).join("/");
}

/** Slashes only: a backslash is a letter of a name here. */
function stripLeadingSlashes(p: string): string {
	return p.replace(/^\/+/, "");
}

/** Same NUL-sniff heuristic as `readFile`, over already-decoded text. */
function containsNul(text: string): boolean {
	return text.slice(0, SNIFF_BYTES).includes("\0");
}
