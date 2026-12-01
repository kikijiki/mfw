import { createHash } from "node:crypto";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	rmdir,
	symlink,
} from "node:fs/promises";
import {
	dirname,
	isAbsolute,
	join,
	normalize,
	relative,
	resolve,
	sep,
} from "node:path";
import { writeFileAtomic } from "@mfw/core/fsatomic";
import { z } from "zod";
// By path: this file is bundled for remote machines, and that module imports nothing.
import { NO_IMPLICIT_BARE } from "../../board-core/src/quiet-git.ts";
import { ExecutionEnvironmentBuilder } from "./execution-environment.ts";
import { git, gitRaw } from "./git.ts";
import { runProc } from "./proc.ts";
import {
	recordCloneUntaken,
	recordRemoteBroughtNothing,
	remoteResultAwaited,
} from "./run-workspace/clone-record.ts";

const DEFAULT_MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const FORMAT_VERSION = 1 as const;

const EntrySchema = z.object({
	path: z.string().min(1),
	type: z.enum(["file", "symlink"]),
	mode: z.union([z.literal(0o644), z.literal(0o755), z.literal(0o777)]),
	size: z.number().int().nonnegative(),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	content: z.string(),
	source: z.enum(["tracked", "untracked", "required"]),
});

const BundleSchema = z.object({
	version: z.literal(FORMAT_VERSION),
	kind: z.enum(["stage", "collection"]),
	branch: z.string().min(1),
	baseSha: z.string().regex(/^[a-f0-9]{40,64}$/),
	stageDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.nullable(),
	baseline: z.array(EntrySchema),
	snapshot: z.array(EntrySchema),
	digest: z.string().regex(/^[a-f0-9]{64}$/),
});

export type RemoteWorkspaceEntry = z.infer<typeof EntrySchema>;
export type RemoteWorkspaceBundle = z.infer<typeof BundleSchema>;

export interface RemoteWorkspaceLimits {
	maxTransferBytes?: number;
	maxFileBytes?: number;
}

export interface CreateRemoteStageOptions extends RemoteWorkspaceLimits {
	canonicalPath: string;
	runDir: string;
	branch: string;
	baseSha: string;
	/**
	 * Stage from commits in this trusted repository instead of reading the
	 * canonical tree with git: a run's clone is agent-writable, and the host
	 * never runs git in it. `rev` is what the stage snapshot holds (the base,
	 * or the run's imported work when it is continued).
	 */
	source?: { repo: string; rev: string };
}

export interface MaterializeRemoteStageOptions extends RemoteWorkspaceLimits {
	stagePath: string;
	executionPath: string;
	/** Explicit image tool path; defaults to the conventional Linux location. */
	gitPath?: string;
	setup?: {
		argv: readonly string[];
		environment?: Readonly<Record<string, string>>;
		timeoutMs?: number;
	};
}

export interface CreateRemoteCollectionOptions extends RemoteWorkspaceLimits {
	executionPath: string;
	runDir: string;
	stagePath: string;
	/** Ignored files required by the driver, most notably MFW_REPORT.json. */
	requiredPaths?: readonly string[];
}

export interface ApplyRemoteCollectionOptions extends RemoteWorkspaceLimits {
	canonicalPath: string;
	runDir: string;
	stagePath: string;
	collectionPath: string;
}

export interface CollectionApplyResult {
	changed: string[];
	unchanged: string[];
	evidencePath: string;
	receiptPath: string;
}

export class RemoteWorkspaceError extends Error {
	constructor(
		readonly code:
			| "invalid_path"
			| "unsafe_entry"
			| "size_limit"
			| "hash_mismatch"
			| "not_fresh"
			| "setup_failed"
			| "stage_mismatch",
		message: string,
	) {
		super(message);
		this.name = "RemoteWorkspaceError";
	}
}

export class RemoteCollectionConflictError extends Error {
	constructor(
		readonly paths: string[],
		readonly evidencePath: string,
	) {
		super(
			`remote collection conflicts with local review state: ${paths.join(", ")}`,
		);
		this.name = "RemoteCollectionConflictError";
	}
}

export class RemoteCollectionPartialError extends Error {
	constructor(
		readonly appliedPaths: string[],
		readonly evidencePath: string,
	) {
		super(
			`remote collection was interrupted after ${appliedPaths.length} path(s); evidence was preserved`,
		);
		this.name = "RemoteCollectionPartialError";
	}
}

function sha256(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function canonicalBundleInput(
	bundle: Omit<RemoteWorkspaceBundle, "digest">,
): string {
	return JSON.stringify(bundle);
}

function withDigest(
	bundle: Omit<RemoteWorkspaceBundle, "digest">,
): RemoteWorkspaceBundle {
	return { ...bundle, digest: sha256(canonicalBundleInput(bundle)) };
}

function checkedLimit(value: number | undefined, fallback: number): number {
	const resolved = value ?? fallback;
	if (!Number.isSafeInteger(resolved) || resolved <= 0) {
		throw new RangeError(
			"remote workspace limits must be positive safe integers",
		);
	}
	return resolved;
}

function safeRelativePath(path: string): string {
	if (
		!path ||
		path.includes("\0") ||
		isAbsolute(path) ||
		path.includes("\\") ||
		normalize(path) !== path ||
		path === "." ||
		path.split("/").some((part) => part === "" || part === "..")
	) {
		throw new RemoteWorkspaceError(
			"invalid_path",
			"workspace payload contains an invalid relative path",
		);
	}
	return path;
}

/** Board and daemon state stay excluded; delivered rules and trigger code stay visible. */
export function isRemoteWorkspacePathAllowed(path: string): boolean {
	let safe: string;
	try {
		safe = safeRelativePath(path);
	} catch {
		return false;
	}
	// At any depth: a folder with a `.git` in it is a repository to git.
	if (safe.split("/").some((part) => part.toLowerCase() === ".git")) {
		return false;
	}
	if (safe === ".mfw/AGENTS.md") return true;
	if (safe === ".mfw/triggers" || safe.startsWith(".mfw/triggers/")) {
		return true;
	}
	return safe !== ".mfw" && !safe.startsWith(".mfw/");
}

function assertInside(root: string, path: string): void {
	const rel = relative(root, path);
	if (
		rel === "" ||
		(!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
	) {
		return;
	}
	throw new RemoteWorkspaceError(
		"unsafe_entry",
		"workspace entry escapes its execution root",
	);
}

function isMissingPath(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === "ENOENT"
	);
}

function assertSafeSymlink(path: string, target: string): void {
	if (target.includes("\0") || isAbsolute(target)) {
		throw new RemoteWorkspaceError(
			"unsafe_entry",
			`workspace symlink '${path}' has an unsafe target`,
		);
	}
	const resolved = normalize(join(dirname(path), target));
	if (
		resolved === ".." ||
		resolved.startsWith(`..${sep}`) ||
		isAbsolute(resolved)
	) {
		throw new RemoteWorkspaceError(
			"unsafe_entry",
			`workspace symlink '${path}' escapes the workspace`,
		);
	}
}

async function assertNoSymlinkParents(
	root: string,
	path: string,
): Promise<void> {
	const parts = path.split("/").slice(0, -1);
	let current = root;
	for (const part of parts) {
		current = join(current, part);
		try {
			if ((await lstat(current)).isSymbolicLink()) {
				throw new RemoteWorkspaceError(
					"unsafe_entry",
					`workspace entry '${path}' traverses a symlinked directory`,
				);
			}
		} catch (error) {
			if (error instanceof RemoteWorkspaceError) throw error;
			if (isMissingPath(error)) return;
			throw new RemoteWorkspaceError(
				"unsafe_entry",
				`workspace entry '${path}' has an unreadable parent`,
			);
		}
	}
}

function decoded(
	entry: RemoteWorkspaceEntry,
	maxFileBytes: number,
): Uint8Array {
	const bytes = Uint8Array.from(Buffer.from(entry.content, "base64"));
	if (bytes.byteLength !== entry.size || bytes.byteLength > maxFileBytes) {
		throw new RemoteWorkspaceError(
			"size_limit",
			`workspace entry '${entry.path}' violates its declared size`,
		);
	}
	if (sha256(bytes) !== entry.sha256) {
		throw new RemoteWorkspaceError(
			"hash_mismatch",
			`workspace entry '${entry.path}' failed hash verification`,
		);
	}
	return bytes;
}

function entryIdentity(entry: RemoteWorkspaceEntry | undefined): string | null {
	return entry
		? `${entry.type}:${entry.mode}:${entry.size}:${entry.sha256}`
		: null;
}

function indexEntries(
	entries: readonly RemoteWorkspaceEntry[],
): Map<string, RemoteWorkspaceEntry> {
	const index = new Map<string, RemoteWorkspaceEntry>();
	for (const entry of entries) {
		if (!isRemoteWorkspacePathAllowed(entry.path) || index.has(entry.path)) {
			throw new RemoteWorkspaceError(
				"unsafe_entry",
				"workspace payload contains a protected or duplicate path",
			);
		}
		index.set(entry.path, entry);
	}
	return index;
}

async function readEntry(
	root: string,
	path: string,
	source: RemoteWorkspaceEntry["source"],
	maxFileBytes: number,
): Promise<RemoteWorkspaceEntry | null> {
	if (!isRemoteWorkspacePathAllowed(path)) return null;
	const absolute = resolve(root, path);
	assertInside(root, absolute);
	await assertNoSymlinkParents(root, path);
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(absolute);
	} catch (error) {
		if (isMissingPath(error)) return null;
		throw new RemoteWorkspaceError(
			"unsafe_entry",
			`workspace entry '${path}' cannot be inspected safely`,
		);
	}
	let bytes: Uint8Array;
	let type: RemoteWorkspaceEntry["type"];
	let mode: RemoteWorkspaceEntry["mode"];
	if (info.isSymbolicLink()) {
		const target = await readlink(absolute);
		assertSafeSymlink(path, target);
		bytes = new TextEncoder().encode(target);
		type = "symlink";
		mode = 0o777;
	} else if (info.isFile()) {
		if (info.size > maxFileBytes) {
			throw new RemoteWorkspaceError(
				"size_limit",
				`workspace entry '${path}' exceeds the per-file limit`,
			);
		}
		bytes = await readFile(absolute);
		type = "file";
		mode = (info.mode & 0o111) !== 0 ? 0o755 : 0o644;
	} else {
		throw new RemoteWorkspaceError(
			"unsafe_entry",
			`workspace entry '${path}' is not a regular file or symlink`,
		);
	}
	if (bytes.byteLength > maxFileBytes) {
		throw new RemoteWorkspaceError(
			"size_limit",
			`workspace entry '${path}' exceeds the per-file limit`,
		);
	}
	return {
		path,
		type,
		mode,
		size: bytes.byteLength,
		sha256: sha256(bytes),
		content: Buffer.from(bytes).toString("base64"),
		source,
	};
}

async function baseEntries(
	root: string,
	baseSha: string,
	maxFileBytes: number,
): Promise<RemoteWorkspaceEntry[]> {
	const parent = await mkdtemp(join(dirname(root), ".mfw-stage-base-"));
	// A detached git worktree of a trusted commit: git's own temporary checkout.
	const checkout = join(parent, "checkout");
	const added = await git(
		["worktree", "add", "--detach", checkout, baseSha],
		root,
	);
	if (added.exitCode !== 0) {
		await rm(parent, { recursive: true, force: true });
		throw new RemoteWorkspaceError(
			"stage_mismatch",
			"could not materialize the recorded base commit",
		);
	}
	try {
		const paths = await listing(["ls-files", "--cached", "-z"], checkout);
		const entries: RemoteWorkspaceEntry[] = [];
		for (const path of paths.split("\0").filter(Boolean).sort()) {
			const entry = await readEntry(checkout, path, "tracked", maxFileBytes);
			if (entry) entries.push(entry);
		}
		return entries;
	} finally {
		await git(["worktree", "remove", "--force", checkout], root);
		await rm(parent, { recursive: true, force: true });
	}
}

/** A full `-z` path listing of a workspace; a listing past the cap is an error. */
export const listWorkspacePaths = (args: string[], cwd: string) =>
	listing(args, cwd);

async function listing(args: string[], cwd: string): Promise<string> {
	const result = await gitRaw(args, cwd, { timeoutMs: 60_000 });
	if (result.exitCode !== 0) {
		throw new RemoteWorkspaceError(
			"stage_mismatch",
			"could not enumerate workspace content",
		);
	}
	// The output is tail-kept: a cut listing would silently drop files.
	if (result.truncated) {
		throw new RemoteWorkspaceError(
			"stage_mismatch",
			"the workspace listing is larger than the output cap",
		);
	}
	return result.stdout;
}

async function listedSnapshot(
	root: string,
	maxFileBytes: number,
	requiredPaths: readonly string[] = [],
): Promise<RemoteWorkspaceEntry[]> {
	const tracked = await listing(
		["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
		root,
	);
	const trackedSet = new Set(
		(await listing(["ls-files", "--cached", "-z"], root))
			.split("\0")
			.filter(Boolean),
	);
	const paths = new Map<string, RemoteWorkspaceEntry["source"]>();
	for (const path of tracked.split("\0").filter(Boolean)) {
		paths.set(path, trackedSet.has(path) ? "tracked" : "untracked");
	}
	for (const path of requiredPaths) {
		safeRelativePath(path);
		if (!isRemoteWorkspacePathAllowed(path)) {
			throw new RemoteWorkspaceError(
				"invalid_path",
				`required collection path '${path}' is protected`,
			);
		}
		paths.set(path, paths.get(path) ?? "required");
	}
	const entries: RemoteWorkspaceEntry[] = [];
	for (const [path, source] of [...paths].sort(([left], [right]) =>
		left.localeCompare(right),
	)) {
		// Still in the index, but its place is now a folder, or a parent of it a
		// file: the tracked file is gone, and what replaced it is listed itself.
		if (source === "tracked" && (await replaced(root, path))) continue;
		const entry = await readEntry(root, path, source, maxFileBytes);
		if (entry) entries.push(entry);
	}
	return entries;
}

function validateBundle(
	raw: string,
	limits: RemoteWorkspaceLimits = {},
): RemoteWorkspaceBundle {
	const maxTransferBytes = checkedLimit(
		limits.maxTransferBytes,
		DEFAULT_MAX_TRANSFER_BYTES,
	);
	if (Buffer.byteLength(raw) > maxTransferBytes) {
		throw new RemoteWorkspaceError(
			"size_limit",
			"remote workspace payload exceeds the transfer limit",
		);
	}
	let bundle: RemoteWorkspaceBundle;
	try {
		bundle = BundleSchema.parse(JSON.parse(raw));
	} catch (error) {
		throw new RemoteWorkspaceError(
			"hash_mismatch",
			`remote workspace payload is malformed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const { digest, ...unsigned } = bundle;
	if (sha256(canonicalBundleInput(unsigned)) !== digest) {
		throw new RemoteWorkspaceError(
			"hash_mismatch",
			"remote workspace manifest digest does not match",
		);
	}
	const maxFileBytes = checkedLimit(
		limits.maxFileBytes,
		DEFAULT_MAX_FILE_BYTES,
	);
	let decodedBytes = 0;
	for (const entry of [...bundle.baseline, ...bundle.snapshot]) {
		safeRelativePath(entry.path);
		decodedBytes += decoded(entry, maxFileBytes).byteLength;
		if (decodedBytes > maxTransferBytes) {
			throw new RemoteWorkspaceError(
				"size_limit",
				"remote workspace decoded content exceeds the transfer limit",
			);
		}
	}
	indexEntries(bundle.baseline);
	indexEntries(bundle.snapshot);
	return bundle;
}

async function writeBundle(
	path: string,
	bundle: RemoteWorkspaceBundle,
	limits: RemoteWorkspaceLimits,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const raw = `${JSON.stringify(bundle)}\n`;
	validateBundle(raw, limits);
	await writeFileAtomic(path, raw, { mode: 0o600 });
}

async function loadBundle(
	path: string,
	limits: RemoteWorkspaceLimits = {},
): Promise<RemoteWorkspaceBundle> {
	return validateBundle(await readFile(path, "utf8"), limits);
}

const downloads = (runDir: string) =>
	join(runDir, "remote-workspace", "collections");

/** Added to the name of a download until it has been shown to be whole. */
const UNVERIFIED = ".unverified";

/**
 * The downloads in a run's folder; null when that cannot be told. Only `whole`
 * ones are results this machine has. The rest are kept to be looked at.
 */
async function downloaded(
	runDir: string,
): Promise<{ whole: string[]; unverified: string[] } | null> {
	try {
		const names = await readdir(downloads(runDir));
		return {
			whole: names.filter((name) => name.endsWith(".json")),
			unverified: names.filter((name) => name.endsWith(`.json${UNVERIFIED}`)),
		};
	} catch (error) {
		return isMissingPath(error) ? { whole: [], unverified: [] } : null;
	}
}

/**
 * A result downloaded from a remote host that was never wholly applied: the run
 * folder may then be its only copy on this machine. Yes whenever it cannot be
 * told.
 */
export async function holdsUnappliedResult(runDir: string): Promise<boolean> {
	const found = await downloaded(runDir);
	if (found === null) return true;
	const names = [...found.whole, ...found.unverified];
	if (names.length === 0) return false;
	try {
		const path = join(runDir, "remote-workspace", "collection-receipt.json");
		const receipt = JSON.parse(await readFile(path, "utf8")) as {
			collectionDigest?: unknown;
		};
		const applied = `${String(receipt.collectionDigest)}.json`;
		if (!found.whole.includes(applied)) return true;
		const at = (await lstat(path)).mtimeMs;
		for (const name of names) {
			if (name === applied) continue;
			// One that arrived after the last whole application.
			if ((await lstat(join(downloads(runDir), name))).mtimeMs > at) {
				return true;
			}
		}
		return false;
	} catch {
		return true;
	}
}

/**
 * Whether a remote run's work may exist only on the remote host: its agent was
 * let start, its result is not applied, and no download of it has been shown to
 * be whole. The remote copy must not be disposed of while this holds.
 */
export async function remoteResultUnrecorded(
	run: { executionTarget: string; workspacePath: string | null },
	runDir: string,
): Promise<boolean> {
	if (run.executionTarget === "local" || !run.workspacePath) return false;
	if (!remoteResultAwaited(run.workspacePath)) return false;
	return ((await downloaded(runDir))?.whole.length ?? 0) === 0;
}

/** Capture the canonical workspace without ignored files or protected .mfw state. */
export async function createRemoteStage(
	opts: CreateRemoteStageOptions,
): Promise<{ stagePath: string; digest: string }> {
	const maxFileBytes = checkedLimit(opts.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
	const source = opts.source;
	const [baseline, snapshot] = source
		? await Promise.all([
				baseEntries(source.repo, opts.baseSha, maxFileBytes),
				baseEntries(source.repo, source.rev, maxFileBytes),
			])
		: await Promise.all([
				baseEntries(opts.canonicalPath, opts.baseSha, maxFileBytes),
				listedSnapshot(opts.canonicalPath, maxFileBytes),
			]);
	const bundle = withDigest({
		version: FORMAT_VERSION,
		kind: "stage",
		branch: opts.branch,
		baseSha: opts.baseSha,
		stageDigest: null,
		baseline,
		snapshot,
	});
	const stagePath = join(opts.runDir, "remote-workspace", "stage.json");
	await writeBundle(stagePath, bundle, opts);
	return { stagePath, digest: bundle.digest };
}

async function ensureFresh(path: string): Promise<void> {
	try {
		const info = await lstat(path);
		if (!info.isDirectory() || info.isSymbolicLink()) {
			throw new RemoteWorkspaceError(
				"not_fresh",
				"remote execution mirror is not a real directory",
			);
		}
		const entries = await readdir(path);
		if (entries.length > 0) {
			throw new RemoteWorkspaceError(
				"not_fresh",
				"remote execution mirror is not empty",
			);
		}
	} catch (error) {
		if (error instanceof RemoteWorkspaceError) throw error;
		if (!isMissingPath(error)) {
			throw new RemoteWorkspaceError(
				"not_fresh",
				"remote execution mirror cannot be inspected safely",
			);
		}
		await mkdir(path, { recursive: true, mode: 0o700 });
	}
}

async function materializeEntries(
	root: string,
	entries: readonly RemoteWorkspaceEntry[],
	maxFileBytes: number,
): Promise<void> {
	const regular = entries.filter((entry) => entry.type === "file");
	const links = entries.filter((entry) => entry.type === "symlink");
	for (const entry of [...regular, ...links]) {
		const destination = resolve(root, entry.path);
		assertInside(root, destination);
		await assertNoSymlinkParents(root, entry.path);
		await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
		const bytes = decoded(entry, maxFileBytes);
		if (entry.type === "file") {
			await writeFileAtomic(destination, bytes, { mode: entry.mode });
			await chmod(destination, entry.mode);
		} else {
			const target = new TextDecoder().decode(bytes);
			assertSafeSymlink(entry.path, target);
			await symlink(target, destination);
		}
	}
}

/** Materialize a genuinely empty mirror and create a clean synthetic Git root. */
export async function materializeRemoteStage(
	opts: MaterializeRemoteStageOptions,
): Promise<void> {
	const bundle = await loadBundle(opts.stagePath, opts);
	if (bundle.kind !== "stage") {
		throw new RemoteWorkspaceError("stage_mismatch", "payload is not a stage");
	}
	await ensureFresh(opts.executionPath);
	await materializeEntries(
		opts.executionPath,
		bundle.snapshot,
		checkedLimit(opts.maxFileBytes, DEFAULT_MAX_FILE_BYTES),
	);
	const environment = new ExecutionEnvironmentBuilder().build();
	const gitPath = opts.gitPath ?? "/usr/bin/git";
	if (!isAbsolute(gitPath)) {
		throw new RemoteWorkspaceError(
			"setup_failed",
			"remote Git tool path must be absolute",
		);
	}
	const commands: string[][] = [
		["init", "-b", bundle.branch],
		["config", "user.name", "mfw remote mirror"],
		["config", "user.email", "mfw@invalid"],
		["add", "-A"],
		["commit", "--allow-empty", "-m", `mfw staged ${bundle.baseSha}`],
	];
	for (const command of commands) {
		const result = await runProc([gitPath, ...NO_IMPLICIT_BARE, ...command], {
			cwd: opts.executionPath,
			env: environment,
			timeoutMs: 60_000,
		});
		if (result.exitCode !== 0) {
			throw new RemoteWorkspaceError(
				"setup_failed",
				"could not initialize remote execution mirror",
			);
		}
	}
	await mkdir(join(opts.executionPath, ".git", "mfw"), { recursive: true });
	await writeFileAtomic(
		join(opts.executionPath, ".git", "mfw", "stage.json"),
		`${JSON.stringify({
			baseSha: bundle.baseSha,
			branch: bundle.branch,
			digest: bundle.digest,
		})}\n`,
	);
	if (opts.setup) {
		if (opts.setup.argv.length === 0) {
			throw new RemoteWorkspaceError(
				"setup_failed",
				"configured workspace setup argv is empty",
			);
		}
		const setupEnvironment = new ExecutionEnvironmentBuilder(
			opts.setup.environment,
		).build();
		await mkdir(setupEnvironment.HOME as string, {
			recursive: true,
			mode: 0o700,
		});
		const result = await runProc([...opts.setup.argv], {
			cwd: opts.executionPath,
			env: setupEnvironment,
			timeoutMs: opts.setup.timeoutMs ?? 10 * 60_000,
		});
		if (result.exitCode !== 0 || result.timedOut) {
			throw new RemoteWorkspaceError(
				"setup_failed",
				result.timedOut
					? "configured workspace setup exceeded its deadline"
					: `configured workspace setup exited with code ${result.exitCode}`,
			);
		}
	}
}

/** Produce review evidence before touching the canonical merge candidate. */
export async function createRemoteCollection(
	opts: CreateRemoteCollectionOptions,
): Promise<{ collectionPath: string; digest: string }> {
	const stage = await loadBundle(opts.stagePath, opts);
	if (stage.kind !== "stage") {
		throw new RemoteWorkspaceError("stage_mismatch", "payload is not a stage");
	}
	const maxFileBytes = checkedLimit(opts.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
	const snapshot = await listedSnapshot(
		opts.executionPath,
		maxFileBytes,
		opts.requiredPaths ?? ["MFW_REPORT.json"],
	);
	const bundle = withDigest({
		version: FORMAT_VERSION,
		kind: "collection",
		branch: stage.branch,
		baseSha: stage.baseSha,
		stageDigest: stage.digest,
		baseline: stage.snapshot,
		snapshot,
	});
	const collectionDir = join(opts.runDir, "remote-workspace", "collections");
	const collectionPath = join(collectionDir, `${bundle.digest}.json`);
	await writeBundle(collectionPath, bundle, opts);
	return { collectionPath, digest: bundle.digest };
}

/** What is at `path` without following anything, or null when nothing is. */
async function kindAt(path: string): Promise<"folder" | "other" | null> {
	try {
		return (await lstat(path)).isDirectory() ? "folder" : "other";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
}

/**
 * The file or link at `path`, or null when there is none: also when a folder
 * stands there, or a file stands where one of its parents would be. Both are
 * what a result that turns one into the other finds.
 */
async function currentEntryForPath(
	root: string,
	path: string,
	maxFileBytes: number,
): Promise<RemoteWorkspaceEntry | null> {
	await assertNoSymlinkParents(root, path).catch(async (error) => {
		if (!(await fileAbove(root, path))) throw error;
	});
	if (await fileAbove(root, path)) return null;
	if ((await kindAt(resolve(root, path))) === "folder") return null;
	return readEntry(root, path, "required", maxFileBytes);
}

/** Whether a folder now stands at `path`, or a file where a parent was. */
async function replaced(root: string, path: string): Promise<boolean> {
	if (!isRemoteWorkspacePathAllowed(path)) return false;
	if ((await fileAbove(root, path)) !== null) return true;
	return (await kindAt(resolve(root, path))) === "folder";
}

/** The nearest parent of `path` that is a file or link rather than a folder. */
async function fileAbove(root: string, path: string): Promise<string | null> {
	const parts = path.split("/");
	for (let i = 1; i < parts.length; i++) {
		const parent = parts.slice(0, i).join("/");
		const kind = await kindAt(resolve(root, parent));
		if (kind === null) return null;
		if (kind === "other") {
			const link = (await lstat(resolve(root, parent))).isSymbolicLink();
			return link ? null : parent;
		}
	}
	return null;
}

/**
 * The paths to be written that something local is in the way of: a file where a
 * folder must be, or a folder holding anything the result does not remove.
 */
async function blocked(
	root: string,
	written: readonly string[],
	removed: ReadonlySet<string>,
): Promise<string[]> {
	const out: string[] = [];
	const goes = async (dir: string): Promise<boolean> => {
		for (const name of await readdir(resolve(root, dir))) {
			const child = `${dir}/${name}`;
			if ((await kindAt(resolve(root, child))) === "folder") {
				if (!(await goes(child))) return false;
			} else if (!removed.has(child)) return false;
		}
		return true;
	};
	for (const path of written) {
		const above = await fileAbove(root, path);
		if (above !== null && !removed.has(above)) out.push(path);
		else if (above === null) {
			const there = await kindAt(resolve(root, path));
			if (there === "folder" && !(await goes(path))) out.push(path);
		}
	}
	return out;
}

/** Remove the folders a removal left empty, up to the root. */
async function pruneEmpty(root: string, path: string): Promise<void> {
	for (let at = dirname(path); at !== "."; at = dirname(at)) {
		try {
			await rmdir(resolve(root, at));
		} catch {
			return;
		}
	}
}

/** Remove a folder that now holds only empty folders, and nothing else. */
async function removeEmptyTree(path: string): Promise<void> {
	if ((await kindAt(path)) !== "folder") return;
	for (const name of await readdir(path)) {
		await removeEmptyTree(join(path, name));
	}
	await rmdir(path);
}

async function replaceEntry(
	root: string,
	entry: RemoteWorkspaceEntry,
	maxFileBytes: number,
): Promise<void> {
	const destination = resolve(root, entry.path);
	assertInside(root, destination);
	await assertNoSymlinkParents(root, entry.path);
	await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
	const bytes = decoded(entry, maxFileBytes);
	// Never a recursive removal: what is in a folder in the way stays.
	await removeEmptyTree(destination);
	if (entry.type === "file") {
		await rm(destination, { force: true });
		await writeFileAtomic(destination, bytes, { mode: entry.mode });
		await chmod(destination, entry.mode);
		return;
	}
	const target = new TextDecoder().decode(bytes);
	assertSafeSymlink(entry.path, target);
	const tempDir = await mkdtemp(join(dirname(destination), ".mfw-link-"));
	const temporary = join(tempDir, "link");
	try {
		await symlink(target, temporary);
		await rm(destination, { force: true });
		await rename(temporary, destination);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

/** The staged snapshot and a collection of it, each whole and of one another. */
async function loadResult(
	opts: Omit<ApplyRemoteCollectionOptions, "canonicalPath" | "runDir">,
) {
	const [stage, collection] = await Promise.all([
		loadBundle(opts.stagePath, opts),
		loadBundle(opts.collectionPath, opts),
	]);
	if (
		stage.kind !== "stage" ||
		collection.kind !== "collection" ||
		collection.stageDigest !== stage.digest ||
		collection.baseSha !== stage.baseSha ||
		collection.branch !== stage.branch
	) {
		throw new RemoteWorkspaceError(
			"stage_mismatch",
			"collection does not belong to the recorded stage",
		);
	}
	return { stage, collection };
}

/**
 * Puts a downloaded result into the run's folder. It takes the name that counts
 * only when it is all there: it reads as one bundle, its digests hold, it is of
 * this run's stage, and it is the one the remote side named. Only then does this
 * machine have the result, whether or not it can be applied; until then the
 * remote copy is the only good one. Throws otherwise, and keeps what came down.
 */
export async function keepDownload(opts: {
	runDir: string;
	digest: string;
	bytes: Uint8Array;
	maxTransferBytes?: number;
}): Promise<{
	stagePath: string;
	collectionPath: string;
	maxTransferBytes?: number;
}> {
	// The remote side named it, and it becomes a file name here.
	if (!/^[a-f0-9]{64}$/.test(opts.digest)) {
		throw new RemoteWorkspaceError(
			"hash_mismatch",
			"the remote collection's digest is not a digest",
		);
	}
	await mkdir(downloads(opts.runDir), { recursive: true, mode: 0o700 });
	const collectionPath = join(downloads(opts.runDir), `${opts.digest}.json`);
	const unverified = `${collectionPath}${UNVERIFIED}`;
	await writeFileAtomic(unverified, opts.bytes, { mode: 0o600 });
	const result = {
		stagePath: join(opts.runDir, "remote-workspace", "stage.json"),
		collectionPath,
		maxTransferBytes: opts.maxTransferBytes,
	};
	const { collection } = await loadResult({
		...result,
		collectionPath: unverified,
	});
	if (collection.digest !== opts.digest) {
		throw new RemoteWorkspaceError(
			"hash_mismatch",
			"the download is not the collection the remote host named",
		);
	}
	await rename(unverified, collectionPath);
	return result;
}

/**
 * Three-way application against the staged snapshot. A retry sees local equal
 * to remote and is a no-op; independent local+remote edits conflict before any
 * write. The downloaded collection remains as review evidence on every path.
 */
export async function applyRemoteCollection(
	opts: ApplyRemoteCollectionOptions,
): Promise<CollectionApplyResult> {
	const { stage, collection } = await loadResult(opts);
	const maxFileBytes = checkedLimit(opts.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
	const baseline = indexEntries(collection.baseline);
	const remote = indexEntries(collection.snapshot);
	const paths = [...new Set([...baseline.keys(), ...remote.keys()])].sort();
	const local = new Map<string, RemoteWorkspaceEntry | null>();
	for (const path of paths) {
		local.set(
			path,
			await currentEntryForPath(opts.canonicalPath, path, maxFileBytes),
		);
	}
	const conflicts: string[] = [];
	const changes: string[] = [];
	const unchanged: string[] = [];
	for (const path of paths) {
		const before = entryIdentity(baseline.get(path));
		const desired = entryIdentity(remote.get(path));
		const current = entryIdentity(local.get(path) ?? undefined);
		if (desired === current || desired === before) {
			unchanged.push(path);
			continue;
		}
		if (current === before) changes.push(path);
		else conflicts.push(path);
	}
	// Removals first, so what becomes a file or a folder finds its place free.
	const removed = new Set(changes.filter((path) => !remote.has(path)));
	const written = changes.filter((path) => remote.has(path));
	conflicts.push(...(await blocked(opts.canonicalPath, written, removed)));
	if (conflicts.length > 0) {
		throw new RemoteCollectionConflictError(conflicts, opts.collectionPath);
	}
	// Nothing imports a remote result: once applied, the clone may be its only
	// copy on this machine. A result the same as what the agent was given has
	// none of its work in it.
	const brought = paths.some(
		(path) =>
			entryIdentity(baseline.get(path)) !== entryIdentity(remote.get(path)),
	);
	if (brought) recordCloneUntaken(opts.canonicalPath);
	const applied: string[] = [];
	try {
		for (const path of removed) {
			await assertNoSymlinkParents(opts.canonicalPath, path);
			await rm(resolve(opts.canonicalPath, path), { force: true });
			await pruneEmpty(opts.canonicalPath, path);
			applied.push(path);
		}
		for (const path of written) {
			await replaceEntry(
				opts.canonicalPath,
				remote.get(path) as RemoteWorkspaceEntry,
				maxFileBytes,
			);
			applied.push(path);
		}
	} catch {
		throw new RemoteCollectionPartialError(applied, opts.collectionPath);
	}
	const receiptPath = join(
		opts.runDir,
		"remote-workspace",
		"collection-receipt.json",
	);
	await writeFileAtomic(
		receiptPath,
		`${JSON.stringify({
			stageDigest: stage.digest,
			collectionDigest: collection.digest,
			changed: changes,
			unchanged,
		})}\n`,
		{ mode: 0o600 },
	);
	if (!brought) recordRemoteBroughtNothing(opts.canonicalPath);
	return {
		changed: changes,
		unchanged,
		evidencePath: opts.collectionPath,
		receiptPath,
	};
}
