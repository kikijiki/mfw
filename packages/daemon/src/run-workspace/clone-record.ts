/**
 * The one record of whether a run's clone holds work the project does not. It
 * is a field of the clone's host marker, so it lives exactly as long as the
 * clone: nothing in the run directory, which gc prunes, has to survive for it.
 *
 *  - `none`: made by the host, and no agent's work has been let into it.
 *  - `untaken`: an agent could write it, or a remote host's work was applied.
 *  - `taken`: that work was imported into the project.
 *
 * A remote agent writes on another machine, so its clone is `untaken` from
 * before it starts, with what it was before kept in `remoteBefore` until the
 * result is here: applied (the clone holds it) or empty (it is as it was).
 *
 * A marker without the field says nothing, and nothing said is not "no work".
 * A removal that was refused on this record is noted in it (`keptAt`), so the
 * disk those clones take can be told.
 */
import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { WORKSPACE_MARKER } from "../ownership.ts";

export type CloneWork = "none" | "untaken" | "taken";

/** Replace a marker whole: half a record is one nobody can read. */
export function writeMarkerFile(path: string, marker: object): void {
	const next = `${path}.next`;
	writeFileSync(next, JSON.stringify(marker), { mode: 0o600 });
	renameSync(next, path);
}

/**
 * Record, before it can happen, that work not in the project may reach the
 * clone around `tree`: call it before an agent can write there and before a
 * remote host's result is applied. A tree with no clone marker is not a clone.
 * Throws when there is a marker that cannot be updated, so the work is not let
 * in unrecorded.
 */
export function recordCloneUntaken(tree: string): void {
	editRecord(tree, (marker) => ({
		...marker,
		work: "untaken",
		remoteBefore: undefined,
	}));
}

/** Call before a remote agent can start: its work may be nowhere else yet. */
export function recordRemoteStarting(tree: string): void {
	editRecord(tree, (marker) =>
		marker.remoteBefore !== undefined
			? marker
			: { ...marker, work: "untaken", remoteBefore: marker.work ?? null },
	);
}

/**
 * No work of the remote agent exists anywhere that is not here: it never
 * started, or its whole result is the same as what it was given.
 */
export function recordRemoteBroughtNothing(tree: string): void {
	editRecord(tree, (marker) =>
		marker.remoteBefore === undefined
			? marker
			: {
					...marker,
					work: marker.remoteBefore ?? undefined,
					remoteBefore: undefined,
				},
	);
}

/**
 * Whether a remote agent was let start and its result has not been applied
 * here. A record that is there and cannot be read answers yes.
 */
export function remoteResultAwaited(tree: string): boolean {
	const path = join(dirname(tree), WORKSPACE_MARKER);
	if (!lstatSync(path, { throwIfNoEntry: false })) return false;
	try {
		const marker = JSON.parse(readFileSync(path, "utf8")) as MarkerWork;
		return marker.remoteBefore !== undefined;
	} catch {
		return true;
	}
}

interface MarkerWork {
	work?: CloneWork;
	/** Null for a clone whose record said nothing. */
	remoteBefore?: CloneWork | null;
}

/**
 * Change the record of the clone around `tree`. A tree with no clone marker is
 * not a clone. Throws when there is a marker that cannot be updated, so nothing
 * goes ahead unrecorded.
 */
function editRecord(tree: string, edit: (marker: MarkerWork) => MarkerWork) {
	const path = join(dirname(tree), WORKSPACE_MARKER);
	if (!lstatSync(path, { throwIfNoEntry: false })) return;
	writeMarkerFile(path, edit(JSON.parse(readFileSync(path, "utf8"))));
}

/** The clones mfw was asked to remove and kept, and the disk they take. */
export interface KeptClones {
	count: number;
	bytes: number;
	/** The size was not read to the end: `bytes` is the least they take. */
	partial: boolean;
}

/** How far the size is read before it is given as a floor. */
const SIZE_ENTRY_LIMIT = 200_000;
const SIZE_TIME_LIMIT_MS = 5_000;
/** Throwaway clones with sweeps of their own: never a run's only copy. */
const THROWAWAY = /^(ro|verify)-/;

/** A record that is there and says nothing keeps its clone too. */
async function isKept(dir: string): Promise<boolean> {
	let text: string;
	try {
		text = await readFile(join(dir, WORKSPACE_MARKER), "utf8");
	} catch {
		return false;
	}
	try {
		return (
			typeof (JSON.parse(text) as { keptAt?: unknown }).keptAt === "number"
		);
	} catch {
		return true;
	}
}

/**
 * Read under `$MFW_HOME/workspaces`. Only names and sizes are looked at, and no
 * link is followed: what is inside was written by agents.
 */
export async function keptClones(workspaceRoot: string): Promise<KeptClones> {
	const names = await readdir(workspaceRoot).catch(
		(e: NodeJS.ErrnoException) => {
			if (e.code === "ENOENT") return [] as string[];
			throw e;
		},
	);
	const kept: string[] = [];
	for (const name of names) {
		const dir = join(workspaceRoot, name);
		if (!THROWAWAY.test(name) && (await isKept(dir))) kept.push(dir);
	}
	const until = Date.now() + SIZE_TIME_LIMIT_MS;
	let bytes = 0;
	let seen = 0;
	let partial = false;
	const pending = [...kept];
	while (pending.length > 0) {
		if (seen >= SIZE_ENTRY_LIMIT || Date.now() > until) {
			partial = true;
			break;
		}
		const path = pending.pop() as string;
		seen++;
		const stat = await lstat(path).catch(() => null);
		if (!stat) {
			partial = true;
			continue;
		}
		bytes += stat.blocks * 512;
		if (!stat.isDirectory()) continue;
		const entries = await readdir(path).catch(() => {
			partial = true;
			return [] as string[];
		});
		for (const entry of entries) pending.push(join(path, entry));
	}
	return { count: kept.length, bytes, partial };
}
