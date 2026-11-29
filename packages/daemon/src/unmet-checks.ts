import { createHash } from "node:crypto";
import type { ProjectDbHandle } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { stableJson } from "./check-policy.ts";
import { type Check, checkKey } from "./checks-baseline.ts";
import {
	type Carried,
	type HeldCheck,
	projectCheckSet,
	readProofs,
} from "./checks-on-main.ts";
import type { ProjectChecks } from "./landing-checks.ts";

/**
 * The checks that are required now and have never been seen to pass on the
 * integration branch: what the owner is told about them, and what the sweep
 * runs again. Nothing here gates a merge or starts or stops work.
 *
 * Only what was OBSERVED is stored: a check ran on the branch, failed, and has
 * never been seen to pass. It is kept as a digest and who carried it, never the
 * check itself. Whether it is still required is read live: the project's saved
 * and accepted checks, else every live task and recurring definition that
 * carries it, whether or not it did when the check was observed (`Carried`).
 * So however a check starts or stops being required, no event has to reach
 * this: the next reading finds it, or does not.
 */

const UNMET_KEY = "sweep_unmet";

/** Names a check without being able to give it back. */
const checkDigest = (check: Check): string =>
	createHash("sha256").update(checkKey(check)).digest("hex");

type Observation = { id: string; holders: string[] };
type Observed = { since: number; seen: Observation[] };

/** The two things read off the project, both as of now. */
export interface UnmetBoard {
	savedProjectChecks(): Promise<ProjectChecks>;
	carried(): Promise<Carried>;
}

type Db = ProjectDbHandle["db"];

const isStrings = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every((x) => typeof x === "string");

async function readObserved(db: Db): Promise<Observed | null> {
	const [row] = await db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, UNMET_KEY));
	const v = row?.value as Partial<Observed> | undefined;
	if (!v || typeof v.since !== "number" || !Array.isArray(v.seen)) return null;
	const seen = v.seen.filter(
		(o) => typeof o?.id === "string" && isStrings(o.holders),
	);
	return seen.length > 0 ? { since: v.since, seen } : null;
}

type Required = HeldCheck | "unknown" | null;

/** A carrier with its checks by digest. */
type Digested = { id: string; checks: Map<string, Check> };

/**
 * The check a digest names, taken from a place that requires it now; null when
 * nothing does. `unknown`: a task that carried it cannot be read, and nothing
 * else says. That is never read as "no longer required".
 */
function requiredNow(
	project: readonly Check[],
	carriers: readonly Digested[],
	unreadable: ReadonlySet<string>,
	observed: Observation,
): Required {
	const shared = project.find((c) => checkDigest(c) === observed.id);
	if (shared)
		return { check: shared, project: true, holders: observed.holders };
	const by = carriers.filter((c) => c.checks.has(observed.id));
	const unread = observed.holders.filter((id) => unreadable.has(id));
	const check = by[0]?.checks.get(observed.id);
	if (check)
		return {
			check,
			project: false,
			holders: [...new Set([...by.map((c) => c.id), ...unread])].sort(),
		};
	return unread.length > 0 ? "unknown" : null;
}

export interface Unmet {
	since: number;
	/** Every check that is required now and has never been seen to pass. */
	entries: (HeldCheck & { id: string })[];
	/** The observations that still say something: those of `entries`, and those
	 *  of which it cannot be told just now whether anything requires them. */
	kept: Observation[];
}

async function judge(
	db: Db,
	board: UnmetBoard,
	seen: readonly Observation[],
): Promise<Omit<Unmet, "since">> {
	// Unreadable saved checks throw: they are never read as "nothing remains".
	const project = await projectCheckSet(db, await board.savedProjectChecks());
	const proofs = await readProofs(db);
	const carried = await board.carried();
	const carriers = carried.carriers.map(({ id, checks }) => ({
		id,
		checks: new Map(checks.map((c) => [checkDigest(c), c])),
	}));
	const entries: Unmet["entries"] = [];
	const kept: Observation[] = [];
	for (const observed of seen) {
		const required = requiredNow(
			project,
			carriers,
			carried.unreadable,
			observed,
		);
		if (required === null) continue;
		if (required === "unknown") {
			kept.push(observed);
			continue;
		}
		if (proofs[checkKey(required.check)]) continue;
		entries.push({ ...required, id: observed.id });
		kept.push({ id: observed.id, holders: required.holders });
	}
	return { entries, kept };
}

/** The checks that are required now and have never passed. Read, never stored. */
export async function unmetNow(db: Db, board: UnmetBoard): Promise<Unmet> {
	const observed = await readObserved(db);
	if (!observed) return { since: 0, entries: [], kept: [] };
	return { since: observed.since, ...(await judge(db, board, observed.seen)) };
}

/**
 * Add what was just seen failing, drop what was seen passing and what nothing
 * requires any more. Only observations are written.
 */
export async function observeChecks(
	handle: ProjectDbHandle,
	board: UnmetBoard,
	now: number,
	saw: { failed?: readonly HeldCheck[]; passed?: readonly Check[] } = {},
): Promise<void> {
	const before = await readObserved(handle.db);
	const seen = new Map((before?.seen ?? []).map((o) => [o.id, o]));
	for (const entry of saw.failed ?? []) {
		const id = checkDigest(entry.check);
		const holders = new Set([
			...(seen.get(id)?.holders ?? []),
			...entry.holders,
		]);
		seen.set(id, { id, holders: [...holders].sort() });
	}
	for (const check of saw.passed ?? []) seen.delete(checkDigest(check));
	if (!before && seen.size === 0) return;
	const { kept } = await judge(handle.db, board, [...seen.values()]);
	if (kept.length === 0) {
		if (before)
			await handle.withTx((tx) =>
				tx.delete(engineKv).where(eq(engineKv.key, UNMET_KEY)),
			);
		return;
	}
	const ids = (of: readonly Observation[]) => of.map((o) => o.id).sort();
	const value: Record<string, unknown> = {
		since:
			before && stableJson(ids(before.seen)) === stableJson(ids(kept))
				? before.since
				: now,
		seen: kept,
	} satisfies Observed;
	if (stableJson(value) === stableJson(before)) return;
	await handle.withTx(async (tx) => {
		await tx
			.insert(engineKv)
			.values({ key: UNMET_KEY, value, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value, updatedAt: new Date() },
			});
	});
}
