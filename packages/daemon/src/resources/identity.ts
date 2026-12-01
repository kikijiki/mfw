import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { stateFiles } from "@mfw/board-core";
import type { ProjectIdentity } from "./host-types.ts";

export async function readKernelBootId(): Promise<string | null> {
	try {
		const value = await readFile("/proc/sys/kernel/random/boot_id", "utf8");
		const id = value.trim();
		return id || null;
	} catch {
		return null;
	}
}

/**
 * The longest id taken from a repository's file, in UTF-16 code units: mfw
 * writes UUIDs, and the id is shown and filed under all over the host.
 */
const MAX_PROJECT_ID = 128;

/** The identity on disk, or null when there is none yet. A corrupt one throws. */
export async function readProjectIdentity(
	mfwDir: string,
): Promise<ProjectIdentity | null> {
	const path = join(mfwDir, "state", "project.json");
	const state = stateFiles(mfwDir);
	let raw: string | null = null;
	try {
		raw = await state.readText(path);
	} catch (error) {
		if ((error as { code?: string }).code !== "ENOENT") throw error;
	}
	if (raw !== null) {
		let parsed: Partial<ProjectIdentity>;
		try {
			parsed = JSON.parse(raw) as Partial<ProjectIdentity>;
		} catch (error) {
			throw new Error(`project identity metadata is corrupt at ${path}`, {
				cause: error,
			});
		}
		if (
			typeof parsed.id === "string" &&
			parsed.id.length > 0 &&
			parsed.id.length <= MAX_PROJECT_ID &&
			typeof parsed.createdAt === "number" &&
			Number.isFinite(parsed.createdAt)
		) {
			return { id: parsed.id, createdAt: parsed.createdAt };
		}
		throw new Error(`project identity metadata is invalid at ${path}`);
	}
	return null;
}

/** Stable, path/name-independent identity stored with the project's metadata. */
export async function stableProjectIdentity(
	mfwDir: string,
	now = Date.now(),
): Promise<ProjectIdentity> {
	return (
		(await readProjectIdentity(mfwDir)) ?? renewProjectIdentity(mfwDir, now)
	);
}

/**
 * Give the folder an identity of its own, in place of any it carries. A new
 * identity has been granted nothing and nothing on the host is filed under it.
 */
export async function renewProjectIdentity(
	mfwDir: string,
	now = Date.now(),
): Promise<ProjectIdentity> {
	const path = join(mfwDir, "state", "project.json");
	const identity = { id: crypto.randomUUID(), createdAt: now };
	await stateFiles(mfwDir).writeAtomic(
		path,
		`${JSON.stringify(identity, null, 2)}\n`,
		{ parents: true },
	);
	return identity;
}
