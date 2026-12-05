/**
 * The owner's approval of a project's development environment, modelled on
 * `direnv allow` and `mise trust`, but kept by mfw and never in the host's own
 * direnv or mise state (`~/.local/share/direnv`, `~/.config/mise` are not
 * touched; the env-build sandbox has a private home).
 *
 * An approval names one commit and the exact bytes of every environment file
 * at it (dev-env-sources.ts), plus a hash of the project's `env` config, which
 * holds the setup commands. Evaluation happens only at that commit. A later
 * commit may reuse the evaluated environment only while every approved file,
 * and the set of environment files itself, is byte-identical; otherwise the
 * approval does not cover it and the owner is asked again.
 *
 * Files the evaluation itself reports reading (direnv's watch list: sourced
 * files, `watch_file`, `dotenv`) are added after the first evaluation as
 * `discovered`. They are part of the approved commit, so recording them adds
 * no trust; it widens what counts as drift.
 *
 * One JSON file per project under `$MFW_HOME/env/approvals`, written whole and
 * atomically under a cross-process lock, so the CLI and the daemon cannot
 * lose each other's decision.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { KeyedLock } from "@mfw/board-core";
import { writeFileAtomic } from "@mfw/core/fsatomic";
import { z } from "zod";
import { gitComplete } from "../git.ts";
import { loadDevEnv } from "./dev-env-cached.ts";
import { rootNamedPaths } from "./dev-env-plan.ts";
import { envHome } from "./dev-env-rules.ts";
import {
	DEPS_LOCKFILES,
	definitionHash,
	detectEnvSource,
	type EnvDetection,
	type EnvFile,
	EnvSourceError,
	type EnvSourceKind,
	type EnvSourceSetting,
	hashCommitFiles,
	resolveCommit,
} from "./dev-env-sources.ts";

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEX64 = /^[0-9a-f]{64}$/;

const EnvFileSchema = z.strictObject({
	path: z.string().min(1).max(4096),
	oid: z.string().regex(OBJECT_ID),
	sha256: z.string().regex(HEX64),
	defSha256: z.string().regex(HEX64).optional(),
});

export const EnvTrustRecordSchema = z.strictObject({
	version: z.literal(1),
	project: z.string().min(1).max(200),
	/** The primary checkout's real path: the key. */
	root: z.string().startsWith("/"),
	state: z.enum(["allowed", "denied"]),
	commit: z.string().regex(OBJECT_ID),
	source: z.enum(["direnv", "mise", "flake", "devenv"]).nullable(),
	files: z.array(EnvFileSchema).max(256),
	discovered: z.array(EnvFileSchema).max(256).default([]),
	/** Tracked paths the root environment files name (a `source`d script): protected too. */
	referenced: z.array(z.string().min(1).max(4096)).max(1024).default([]),
	/** sha256 of the project's canonical `env` config at approval. */
	configHash: z.string().regex(HEX64),
	at: z.string(),
	via: z.enum(["cli", "card"]),
});

export type EnvTrustRecord = z.infer<typeof EnvTrustRecordSchema>;

/** Key order carries no meaning in config. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.keys(value as object)
			.sort()
			.map(
				(k) =>
					`${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`,
			)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Whether the project's config runs setup commands, which need an approval of their own. */
export function hasSetup(config: unknown): boolean {
	const setup = (config as { setup?: unknown } | null | undefined)?.setup;
	return Array.isArray(setup) && setup.length > 0;
}

/** The hash an approval binds the project's `env` config to. */
export function envConfigHash(config: unknown): string {
	return sha256(`mfw-env-config:1\n${canonical(config ?? {})}`);
}

/** Every file an approval covers, static and discovered, by path. */
export function approvedFiles(record: EnvTrustRecord): EnvFile[] {
	const byPath = new Map<string, EnvFile>();
	for (const f of [...record.files, ...record.discovered])
		byPath.set(f.path, f);
	return [...byPath.values()].sort((a, b) =>
		a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
	);
}

/**
 * Identifies what was approved: the commit, the source, every file's bytes and
 * the config. The evaluated environment is cached under this.
 */
export function envFingerprint(
	record: Pick<
		EnvTrustRecord,
		"root" | "commit" | "source" | "files" | "configHash"
	>,
): string {
	// The environment's definition only: a package lockfile is keyed apart
	// (`lockfileKey`), so a lockfile-only change keeps the evaluated environment.
	const files = record.files
		.flatMap((f) => {
			const h = definitionHash(f);
			return h === null ? [] : [`${f.path}\0${h}`];
		})
		.sort();
	return sha256(
		[
			"mfw-env:2",
			record.root,
			record.commit,
			record.source ?? "",
			record.configHash,
			...files,
		].join("\n"),
	);
}

/** Identifies the package lockfiles (and `package.json`) an install reads, at one commit. */
export function lockfileKey(files: readonly EnvFile[]): string {
	return sha256(
		[
			"mfw-deps:1",
			...files
				.filter((f) => DEPS_LOCKFILES.includes(f.path))
				.map((f) => `${f.path}\0${f.sha256}`)
				.sort(),
		].join("\n"),
	);
}

export { envHome };

const projectKey = (root: string): string => sha256(root).slice(0, 24);

export class EnvTrustStore {
	private readonly dir: string;
	private readonly lock: KeyedLock;

	constructor(readonly mfwHome: string) {
		// Nothing is created until something is written: the doctor reads this.
		this.dir = join(envHome(mfwHome), "approvals");
		this.lock = new KeyedLock(join(envHome(mfwHome), "locks"));
	}

	private path(root: string): string {
		return join(this.dir, `${projectKey(root)}.json`);
	}

	/** The record for a project, or null. A malformed file reads as no approval. */
	read(root: string): EnvTrustRecord | null {
		let text: string;
		try {
			text = readFileSync(this.path(root), "utf8");
		} catch {
			return null;
		}
		try {
			const parsed = EnvTrustRecordSchema.parse(JSON.parse(text));
			return parsed.root === root ? parsed : null;
		} catch {
			return null;
		}
	}

	private async write(record: EnvTrustRecord): Promise<void> {
		const valid = EnvTrustRecordSchema.parse(record);
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		await writeFileAtomic(
			this.path(valid.root),
			`${JSON.stringify(valid, null, 2)}\n`,
			{ mode: 0o600 },
		);
	}

	/** Replace the project's record with `record`, under the project's lock. */
	async put(record: EnvTrustRecord): Promise<void> {
		await this.lock.with(projectKey(record.root), () => this.write(record));
	}

	/**
	 * Add the files an evaluation reported reading, only if the record still
	 * approves the same thing: a re-allow or deny in between wins.
	 */
	async addDiscovered(
		root: string,
		fingerprint: string,
		discovered: EnvFile[],
	): Promise<EnvTrustRecord | null> {
		return this.lock.with(projectKey(root), async () => {
			const cur = this.read(root);
			if (cur?.state !== "allowed" || envFingerprint(cur) !== fingerprint) {
				return null;
			}
			const known = new Set(cur.files.map((f) => f.path));
			const next: EnvTrustRecord = {
				...cur,
				discovered: discovered
					.filter((f) => !known.has(f.path))
					.sort((a, b) => (a.path < b.path ? -1 : 1)),
			};
			await this.write(next);
			return next;
		});
	}
}

export interface EnvApprovalInput {
	project: string;
	root: string;
	/** A full commit id. */
	commit: string;
	setting: EnvSourceSetting;
	config: unknown;
	via: EnvTrustRecord["via"];
	now?: () => Date;
}

/** How many paths an approval keeps of those the environment files name. */
const MAX_REFERENCED = 1024;

/**
 * Why nobody could approve the environment `detection` found: one of its files
 * names a path that cannot be followed and may come back into the tree, so no
 * list of files covers it. Null where there is no such path.
 */
async function unapprovable(
	root: string,
	commit: string,
	detection: EnvDetection,
): Promise<Extract<EnvDetection, { kind: "unsupported" }> | null> {
	if (detection.kind === "none" || detection.kind === "unsupported") {
		return null;
	}
	try {
		await rootNamedPaths(root, commit);
		return null;
	} catch (e) {
		if (!(e instanceof EnvSourceError)) throw e;
		return {
			kind: "unsupported",
			files: detection.files,
			reason: e.message,
			fix: e.fix,
		};
	}
}

/** What `allow` would record, for the card and the CLI to show before it does. */
export async function proposeApproval(
	input: Omit<EnvApprovalInput, "via" | "now">,
): Promise<{ detection: EnvDetection; configHash: string }> {
	const found = await detectEnvSource(input.root, input.commit, input.setting, {
		lockfiles: hasSetup(input.config),
	});
	const detection =
		(await unapprovable(input.root, input.commit, found)) ?? found;
	return { detection, configHash: envConfigHash(input.config) };
}

/**
 * The files the cached evaluation of this very approval watched. A new approval
 * of the same bytes reuses that result, so it will not be reported again.
 */
async function watchedBy(
	store: EnvTrustStore,
	record: EnvTrustRecord,
): Promise<EnvFile[]> {
	const capture = await loadDevEnv(
		store.mfwHome,
		record.root,
		envFingerprint(record),
	);
	if (!capture || capture.watches.length === 0) return [];
	return hashCommitFiles(record.root, record.commit, capture.watches, {
		through: "follow",
	});
}

/** Approve the environment at one commit. An unsupported setup cannot be approved. */
export async function allowEnv(
	store: EnvTrustStore,
	input: EnvApprovalInput,
): Promise<EnvTrustRecord> {
	const { detection, configHash } = await proposeApproval(input);
	if (detection.kind === "unsupported") {
		throw new Error(`${detection.reason}. Fix: ${detection.fix}`);
	}
	const source = detection.kind === "none" ? null : detection.kind;
	const record: EnvTrustRecord = {
		version: 1,
		project: input.project,
		root: input.root,
		state: "allowed",
		commit: input.commit,
		source,
		files: detection.files,
		discovered: [],
		// Nothing is evaluated without a source, so nothing it names can be read.
		referenced: (
			await rootNamedPaths(input.root, input.commit).catch((e) => {
				if (source === null && e instanceof EnvSourceError) return [];
				throw e;
			})
		).slice(0, MAX_REFERENCED),
		configHash,
		at: (input.now ?? (() => new Date()))().toISOString(),
		via: input.via,
	};
	const known = new Set(record.files.map((f) => f.path));
	record.discovered = (await watchedBy(store, record)).filter(
		(f) => !known.has(f.path),
	);
	await store.put(record);
	return record;
}

/** Refuse the project's environment until it is allowed again. */
export async function denyEnv(
	store: EnvTrustStore,
	input: Omit<EnvApprovalInput, "setting">,
): Promise<EnvTrustRecord> {
	const record: EnvTrustRecord = {
		version: 1,
		project: input.project,
		root: input.root,
		state: "denied",
		commit: input.commit,
		source: null,
		files: [],
		discovered: [],
		referenced: [],
		configHash: envConfigHash(input.config),
		at: (input.now ?? (() => new Date()))().toISOString(),
		via: input.via,
	};
	await store.put(record);
	return record;
}

/** What an approval does not cover of what is evaluated at its own commit. */
export interface Narrower {
	paths: string[];
	/** Set where that cannot be told at all. */
	why?: string;
}

/**
 * Whether an approval covers less than mfw now finds the evaluation of its own
 * commit to read: one written before links were followed as the sandbox
 * follows them. Null where it covers all of it, which an approval written now
 * always does, so the owner is asked at most once.
 */
async function narrowerThanNow(
	store: EnvTrustStore,
	record: EnvTrustRecord,
): Promise<Narrower | null> {
	if (record.source === null) return null;
	let needed: string[];
	try {
		needed = [
			...(await rootNamedPaths(record.root, record.commit)).slice(
				0,
				MAX_REFERENCED,
			),
			...(await watchedBy(store, record)).map((f) => f.path),
		];
	} catch (e) {
		const readable = await resolveCommit(record.root, record.commit).then(
			() => true,
			() => false,
		);
		if (readable && !(e instanceof EnvSourceError)) throw e;
		const why = readable
			? (e as EnvSourceError).message
			: "that commit cannot be read any more";
		return {
			paths: [],
			why: `mfw cannot check what the environment reads at the approved commit: ${why}`,
		};
	}
	const covers = envProtection(record);
	const paths = [...new Set(needed)]
		.filter((p) => !DEPS_LOCKFILES.includes(p) && !covers(p))
		.sort();
	return paths.length > 0 ? { paths } : null;
}

export type EnvStatus =
	/** The commit declares no environment (or `env.source` is `none`). */
	| { state: "none" }
	| { state: "unsupported"; reason: string; fix: string }
	| { state: "not_approved"; detection: EnvDetection }
	| { state: "denied"; record: EnvTrustRecord }
	| {
			state: "drifted";
			record: EnvTrustRecord;
			detection: EnvDetection;
			/** Approved or new environment files whose bytes differ, or that came or went. */
			changed: string[];
			configChanged: boolean;
			/** The approval covers less than is evaluated at the commit it names. */
			narrower?: Narrower;
	  }
	| {
			state: "approved";
			record: EnvTrustRecord;
			fingerprint: string;
			source: EnvSourceKind | null;
			/** The commit asked about: dependencies are installed from its lockfiles. */
			commit: string;
			/** The package lockfiles and `package.json` at that commit (with `env.setup`). */
			lockfiles: EnvFile[];
			/** Package lockfiles that differ from the approved commit's: no approval needed. */
			lockfilesChanged: string[];
	  };

/**
 * Pure: the paths whose environment definition differs between the approval
 * and `now`. A package lockfile never does; a `package.json` only by its
 * executing fields.
 */
export function changedFiles(
	approved: readonly EnvFile[],
	now: readonly EnvFile[],
): string[] {
	const defs = (files: readonly EnvFile[]) =>
		new Map(
			files.flatMap((f) => {
				const h = definitionHash(f);
				return h === null ? [] : [[f.path, h] as const];
			}),
		);
	const a = defs(approved);
	const b = defs(now);
	const out = new Set<string>();
	for (const [p, h] of a) if (b.get(p) !== h) out.add(p);
	for (const [p, h] of b) if (a.get(p) !== h) out.add(p);
	return [...out].sort();
}

/**
 * Which paths in `referenced` (excluding package lockfiles) changed between
 * `fromCommit` and `toCommit`. Returns null if `fromCommit` cannot be compared
 * (e.g. commit gone), so `narrowerThanNow` can report why.
 */
async function changedReferenced(
	root: string,
	fromCommit: string,
	toCommit: string,
	referenced: readonly string[],
): Promise<string[] | null> {
	if (fromCommit === toCommit) return [];
	const paths = referenced.filter((p) => !DEPS_LOCKFILES.includes(p));
	if (paths.length === 0) return [];
	const out: string[] = [];
	try {
		for (let i = 0; i < paths.length; i += 200) {
			const chunk = paths.slice(i, i + 200);
			const raw = await gitComplete(
				[
					"diff-tree",
					"-r",
					"-z",
					"--name-only",
					"--no-renames",
					fromCommit,
					toCommit,
					"--",
					...chunk,
				],
				root,
			);
			for (const p of raw.split("\0")) {
				if (p) out.push(p);
			}
		}
	} catch {
		return null;
	}
	return out;
}

/**
 * Whether the approval covers `commit`. Reads only the primary's objects.
 * `commit` may be the approved one or any later one.
 */
export async function envStatusAt(input: {
	store: EnvTrustStore;
	root: string;
	commit: string;
	setting: EnvSourceSetting;
	config: unknown;
}): Promise<EnvStatus> {
	const detection = await detectEnvSource(
		input.root,
		input.commit,
		input.setting,
		{ lockfiles: hasSetup(input.config) },
	);
	if (detection.kind === "unsupported") {
		return {
			state: "unsupported",
			reason: detection.reason,
			fix: detection.fix,
		};
	}
	const record = input.store.read(input.root);
	if (detection.kind === "none" && !hasSetup(input.config)) {
		// Nothing to evaluate or install. A denial still stands for a later commit that adds one.
		return { state: "none" };
	}
	/** The owner is not asked about what nobody could approve. */
	const ask = async (status: EnvStatus): Promise<EnvStatus> => {
		const bad = await unapprovable(input.root, input.commit, detection);
		return bad
			? { state: "unsupported", reason: bad.reason, fix: bad.fix }
			: status;
	};
	if (!record) return ask({ state: "not_approved", detection });
	if (record.state === "denied") return { state: "denied", record };
	const discoveredNow = await hashCommitFiles(
		input.root,
		input.commit,
		record.discovered.map((f) => f.path),
	);
	const refChanged =
		record.source !== null
			? await changedReferenced(
					input.root,
					record.commit,
					input.commit,
					record.referenced,
				)
			: [];
	const changed = [
		...new Set([
			...changedFiles(approvedFiles(record), [
				...detection.files,
				...discoveredNow,
			]),
			...(refChanged ?? []),
		]),
	].sort();
	const configChanged = envConfigHash(input.config) !== record.configHash;
	const sourceChanged =
		record.source !== (detection.kind === "none" ? null : detection.kind);
	if (changed.length > 0 || configChanged || sourceChanged) {
		return ask({
			state: "drifted",
			record,
			detection,
			changed,
			configChanged,
		});
	}
	const narrower = await narrowerThanNow(input.store, record);
	if (narrower) {
		return ask({
			state: "drifted",
			record,
			detection,
			changed,
			configChanged,
			narrower,
		});
	}
	if (record.source !== null && input.commit !== record.commit) {
		let nowNamed: string[];
		try {
			nowNamed = (await rootNamedPaths(input.root, input.commit)).slice(
				0,
				MAX_REFERENCED,
			);
		} catch (e) {
			if (!(e instanceof EnvSourceError)) throw e;
			return { state: "unsupported", reason: e.message, fix: e.fix };
		}
		const covers = envProtection(record);
		const newlyReached = nowNamed
			.filter((p) => !DEPS_LOCKFILES.includes(p) && !covers(p))
			.sort();
		if (newlyReached.length > 0) {
			return ask({
				state: "drifted",
				record,
				detection,
				changed: newlyReached,
				configChanged,
			});
		}
	}
	const lockfiles = detection.files.filter((f) =>
		DEPS_LOCKFILES.includes(f.path),
	);
	const before = new Map(record.files.map((f) => [f.path, f.sha256]));
	const lockfilesChanged = [
		...new Set([
			...lockfiles
				.filter((f) => before.get(f.path) !== f.sha256)
				.map((f) => f.path),
			...record.files
				.filter((f) => DEPS_LOCKFILES.includes(f.path))
				.filter((f) => !lockfiles.some((l) => l.path === f.path))
				.map((f) => f.path),
		]),
	].sort();
	return {
		state: "approved",
		record,
		fingerprint: envFingerprint(record),
		source: record.source,
		commit: input.commit,
		lockfiles,
		lockfilesChanged,
	};
}

/**
 * Whether a merge changing `path` is ask-first for this approval: its own
 * files, and anything a nix or mise evaluation can read without naming it in
 * a root file: every `*.nix` at any depth for a nix source, and mise's
 * `.config/mise/` (its `conf.d` included) for a mise source.
 */
export function envProtection(
	record: EnvTrustRecord | null,
): (path: string) => boolean {
	const exact = new Set(protectedEnvPaths(record));
	if (record?.state !== "allowed") return () => false;
	const nix =
		record.source === "flake" ||
		record.source === "devenv" ||
		record.source === "direnv";
	const mise = record.source === "mise" || record.source === "direnv";
	const named = new Set(record.referenced);
	return (path) =>
		exact.has(path) ||
		named.has(path) ||
		(nix && path.toLowerCase().endsWith(".nix")) ||
		(mise && path.startsWith(".config/mise/"));
}

/**
 * What the merge gate protects for an approval now: `envProtection`, and what
 * an approval that covers less than is read at its own commit missed. The host
 * may run that whether or not the owner has answered yet.
 */
export async function envProtectionNow(
	store: EnvTrustStore,
	record: EnvTrustRecord | null,
): Promise<(path: string) => boolean> {
	const own = envProtection(record);
	if (record?.state !== "allowed") return own;
	const narrower = await narrowerThanNow(store, record);
	if (narrower?.why) return () => true;
	const missed = new Set(narrower?.paths ?? []);
	return missed.size === 0 ? own : (path) => own(path) || missed.has(path);
}

/**
 * Repository paths an approval protects: a merge changing one is ask-first.
 * Package lockfiles and `package.json` are not among them: a lockfile change
 * is notify-after and reinstalls in its sandbox, and the merge gate already
 * holds a `package.json` whose executing fields change.
 */
export function protectedEnvPaths(record: EnvTrustRecord | null): string[] {
	if (record?.state !== "allowed") return [];
	return approvedFiles(record)
		.map((f) => f.path)
		.filter((p) => !DEPS_LOCKFILES.includes(p));
}
