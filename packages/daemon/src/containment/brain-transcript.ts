/**
 * What of a brain turn survives to the next one: its transcript, and nothing
 * else (design "Role profiles", review P7 M4).
 *
 * Each turn gets a private copy. When it ends, the host copies the newest
 * transcript into a store the sandbox never mounts and records its hash. The
 * next turn gets that file back only if the hash still matches. If it does not,
 * nothing is restored, `--resume` fails, and the runtime starts a fresh
 * generation from its durable rows.
 *
 * A turn can still write its own transcript while it runs, and the next
 * `--resume` loads that. It is inherent in resuming, and the host's taint ledger
 * and per-action rights checks do not depend on the transcript.
 */

import { createHash } from "node:crypto";
import { closeSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { builtinHarnessRegistry } from "@mfw/plugin-api/harness-registry";
import { isProjectRef } from "../project-binding.ts";
import type { FleetCli } from "./agent-profile.ts";
import {
	at,
	listNames,
	lstatAt,
	nameText,
	openDir,
	readPlainAt,
} from "./pinned-fs.ts";
import { readRegularFile } from "./safe-file.ts";

function transcriptDir(cli: FleetCli): string {
	const dir = builtinHarnessRegistry().byFleetCli(cli).fleet.transcriptDir;
	if (!dir) throw new Error(`the ${cli} manifest names no transcript dir`);
	return dir;
}

/** The one directory of each CLI that holds resumable sessions. */
export const BRAIN_TRANSCRIPT_DIR: Readonly<Record<FleetCli, string>> = {
	claude: transcriptDir("claude"),
	codex: transcriptDir("codex"),
};

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_WALK_ENTRIES = 10_000;
const MAX_WALK_DEPTH = 6;
const TRANSCRIPT = "transcript.jsonl";
const META = "meta.json";

const sha256 = (data: Uint8Array) =>
	createHash("sha256").update(data).digest("hex");

/**
 * A session id is read from a project's database, which a copy carries too: the
 * folder is the BINDING's (`projectRef`), so one repository never reads,
 * overwrites or deletes another's conversation by naming its session. A store
 * an earlier version kept under the id alone is nobody's and is left as it is.
 */
const brainStateRoot = (mfwHome: string, owner: string, session: string) => {
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) {
		throw new Error(`invalid brain session id ${session}`);
	}
	if (!isProjectRef(owner)) {
		throw new Error("a brain transcript belongs to one project binding");
	}
	return join(mfwHome, "agents-state", "brain-by-project", owner, session);
};

/** Host-only: no sandbox ever binds this directory. */
export function brainTranscriptStore(
	mfwHome: string,
	owner: string,
	session: string,
	cli: FleetCli,
): string {
	return join(brainStateRoot(mfwHome, owner, session), cli);
}

/**
 * The newest plain `.jsonl` in the open directory `dirFd`, with its content.
 * Every directory is opened inside its open parent without following a link,
 * and a file is read through the same handle that is checked: no path is
 * looked at and then opened again.
 */
function newestTranscript(
	dirFd: number,
): { rel: string; content: Buffer } | null {
	let seen = 0;
	let best: { rel: string; mtimeMs: number; content: Buffer } | null = null;
	const walk = (fd: number, rel: string, depth: number): void => {
		for (const raw of listNames(fd)) {
			if (++seen > MAX_WALK_ENTRIES) return;
			const name = nameText(raw);
			if (name === null) continue;
			const st = lstatAt(fd, raw);
			if (!st) continue;
			const childRel = rel ? `${rel}/${name}` : name;
			try {
				if (st.isDirectory() && depth < MAX_WALK_DEPTH) {
					const child = openDir(at(fd, raw));
					try {
						walk(child, childRel, depth + 1);
					} finally {
						closeSync(child);
					}
				} else if (
					st.isFile() &&
					name.endsWith(".jsonl") &&
					(!best || st.mtimeMs > best.mtimeMs)
				) {
					const content = readPlainAt(fd, raw, MAX_TRANSCRIPT_BYTES);
					if (content) best = { rel: childRel, mtimeMs: st.mtimeMs, content };
				}
			} catch {
				// A link, a second name, or too large: not a transcript to keep.
			}
		}
	};
	walk(dirFd, "", 0);
	return best;
}

/**
 * Keep the turn's transcript. Call only after its sandbox has exited. False
 * when there was none to keep, and an earlier one then stays as it was.
 */
export async function commitBrainTranscript(
	turnState: string,
	store: string,
	cli: FleetCli,
): Promise<boolean> {
	const dir = BRAIN_TRANSCRIPT_DIR[cli];
	let found: ReturnType<typeof newestTranscript> = null;
	try {
		const fd = openDir(join(turnState, dir));
		try {
			found = newestTranscript(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
	if (!found) return false;
	await mkdir(store, { recursive: true, mode: 0o700 });
	await chmod(store, 0o700);
	const tmp = join(store, `${TRANSCRIPT}.tmp`);
	await writeFile(tmp, found.content, { mode: 0o600 });
	await rename(tmp, join(store, TRANSCRIPT));
	const meta = join(store, `${META}.tmp`);
	await writeFile(
		meta,
		JSON.stringify({
			version: 1,
			rel: `${dir}/${found.rel}`,
			sha256: sha256(found.content),
		}),
		{ mode: 0o600 },
	);
	await rename(meta, join(store, META));
	return true;
}

/**
 * Write `rel` below `root`, making each directory inside its open parent. A
 * link anywhere on the way refuses; the file itself is always new.
 */
function writeBelow(root: string, rel: string, content: Buffer): void {
	const parts = rel.split("/");
	const file = parts.pop() as string;
	mkdirSync(root, { recursive: true, mode: 0o700 });
	let fd = openDir(root);
	try {
		for (const part of parts) {
			try {
				mkdirSync(at(fd, part), { mode: 0o700 });
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			}
			const next = openDir(at(fd, part));
			closeSync(fd);
			fd = next;
		}
		// Whatever has this name goes; a directory there is a refusal.
		rmSync(at(fd, file), { force: true });
		writeFileSync(at(fd, file), content, { mode: 0o600, flag: "wx" });
	} finally {
		closeSync(fd);
	}
}

function safeRel(rel: unknown): rel is string {
	if (typeof rel !== "string" || rel.startsWith("/")) return false;
	const clean = normalize(rel);
	const root = clean.split("/")[0];
	return (
		clean === rel &&
		!clean.split("/").includes("..") &&
		clean.endsWith(".jsonl") &&
		Object.values(BRAIN_TRANSCRIPT_DIR).includes(root as string)
	);
}

/** Put the stored transcript into a new turn's private state. */
export async function restoreBrainTranscript(
	store: string,
	turnState: string,
): Promise<"none" | "restored" | "tampered"> {
	const rawMeta = await readRegularFile(join(store, META), 4096);
	const bytes = await readFile(join(store, TRANSCRIPT)).catch(() => null);
	if (!rawMeta && !bytes) return "none";
	if (!rawMeta || !bytes) return "tampered";
	let meta: { rel?: unknown; sha256?: unknown };
	try {
		meta = JSON.parse(rawMeta.buffer.toString("utf8"));
	} catch {
		return "tampered";
	}
	if (!safeRel(meta.rel) || meta.sha256 !== sha256(bytes)) return "tampered";
	try {
		writeBelow(turnState, meta.rel, bytes);
	} catch {
		return "tampered";
	}
	return "restored";
}

/**
 * Give a moved project the conversations stored for its earlier binding: the
 * owner's word (`mfw adopt-database`). Nothing is written over.
 */
export async function moveBrainTranscripts(
	mfwHome: string,
	from: string,
	to: string,
): Promise<void> {
	const [source, target] = [from, to].map((owner) =>
		dirname(brainStateRoot(mfwHome, owner, "any")),
	) as [string, string];
	if (await lstat(target).catch(() => null)) return;
	await rename(source, target).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
}

/** A session retired or rolled over: nothing of it is resumed again. */
export async function removeBrainTranscripts(
	mfwHome: string,
	owner: string,
	session: string,
): Promise<void> {
	await rm(brainStateRoot(mfwHome, owner, session), {
		recursive: true,
		force: true,
	});
}
