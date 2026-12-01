/**
 * What the live verification script (`verify-runpod-live.ts`) may delete. It
 * calls the provider itself, past the account service and its delete check, so
 * it keeps two rules of its own: only a namespace the script makes, and never a
 * Pod that an account database holds a result on. Where it cannot read one, it
 * deletes nothing.
 */
import { Database } from "bun:sqlite";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { RunPodPod } from "./runpod-client.ts";
import {
	decodeRunPodOwnership,
	RUNPOD_OWNERSHIP_ENV,
} from "./runpod-ownership.ts";

/** What every namespace the script makes begins with. */
export const LIVE_NAMESPACE_PREFIX = "mfw-live-";

export function liveNamespace(name: string): string {
	if (!/^mfw-live-[a-zA-Z0-9-]{1,64}$/.test(name)) {
		throw new Error(
			`only a namespace this script made, beginning ${LIVE_NAMESPACE_PREFIX}, can be swept`,
		);
	}
	return name;
}

interface Held {
	podIds: Set<string>;
	ownerKeys: Set<string>;
}

/** Everything any account database under these homes holds a result on. */
async function heldIn(homes: readonly string[]): Promise<Held> {
	const held: Held = { podIds: new Set(), ownerKeys: new Set() };
	for (const home of homes) {
		const root = join(home, "runpod");
		const accounts = await readdir(root).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return [] as string[];
				throw error;
			},
		);
		for (const account of accounts) {
			const path = join(root, account, "account.db");
			const there = await stat(path).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
				throw error;
			});
			if (there?.isFile()) readHolds(path, held);
		}
	}
	return held;
}

/** Reads only: this script never changes an account's records. */
function readHolds(path: string, into: Held): void {
	const db = new Database(path, { readonly: true });
	try {
		const table = db
			.query(
				"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'held_results'",
			)
			.get();
		// A database from before results were held records none.
		if (!table) return;
		const rows = db
			.query(
				`SELECT held_results.subject AS subject,
					held_results.owner_key AS ownerKey,
					leases.provider_pod_id AS podId
				FROM held_results
				LEFT JOIN leases ON leases.ref = held_results.lease_ref
				WHERE held_results.released_at IS NULL`,
			)
			.all() as { subject: string; ownerKey: string; podId: string | null }[];
		for (const row of rows) {
			if (row.subject.startsWith("pod:")) into.podIds.add(row.subject.slice(4));
			if (row.podId) into.podIds.add(row.podId);
			into.ownerKeys.add(row.ownerKey);
		}
	} finally {
		db.close();
	}
}

/**
 * Deletes the one Pod of a live-verification namespace, and returns whether
 * there was one. Asks the records again on every call.
 */
export async function sweepNamespace(
	provider: {
		listPods(): Promise<RunPodPod[]>;
		deletePod(id: string): Promise<unknown>;
	},
	namespace: string,
	homes: readonly string[],
): Promise<boolean> {
	const wanted = liveNamespace(namespace);
	const owned = (await provider.listPods()).flatMap((pod) => {
		const ownership = decodeRunPodOwnership(pod.env[RUNPOD_OWNERSHIP_ENV]);
		return ownership?.ns === wanted ? [{ pod, ownership }] : [];
	});
	if (owned.length > 1) {
		throw new Error("live namespace exceeded the hard one-Pod invariant");
	}
	const [only] = owned;
	if (!only) return false;
	const held = await heldIn(homes);
	if (
		held.podIds.has(only.pod.id) ||
		held.ownerKeys.has(only.ownership.owner)
	) {
		throw new Error(
			`Pod ${only.pod.id} holds a run's result and is not deleted`,
		);
	}
	await provider.deletePod(only.pod.id);
	return true;
}
