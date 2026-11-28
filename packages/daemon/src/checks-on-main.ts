import type { ProjectDbHandle, ProjectDbTx } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import {
	type Check,
	checkKey,
	checksOf,
	distinct,
	PROJECT_BASELINE_KEY,
	readProjectBaseline,
	readTaskBaseline,
	taskBaselineKey,
} from "./checks-baseline.ts";
import type { ProjectChecks } from "./landing-checks.ts";
import type { VerificationPlan } from "./tasks/types.ts";

/**
 * What is known about checks on the integration branch, for the regression
 * sweep (`maintenance.ts`).
 *
 * The sweep runs what a landing without a click would run now
 * (`automatic-landing.ts`): the saved checks and the accepted ones. A check
 * can have regressed only if mfw has seen it pass on the branch: at the merge
 * commit of a landing, or at a tip the sweep checked. One never seen passing is
 * new, or changed (a changed check is another check), and no landing can be
 * held responsible for it.
 */

/** Where a check was last seen passing on the branch. */
export interface Proof {
	sha: string;
	/** One of the project's: forgotten when the project stops having it. */
	project: boolean;
}

export type Proofs = Record<string, Proof>;

export const PROOFS_KEY = "checks_on_main";

export const landedKey = (taskId: string): string => `checks_landed:${taskId}`;

type Reader = Pick<ProjectDbHandle["db"], "select">;

const valueAt = async (db: Reader, key: string): Promise<unknown> => {
	const [row] = await db.select().from(engineKv).where(eq(engineKv.key, key));
	return row?.value;
};

const write = async (
	tx: ProjectDbTx,
	key: string,
	value: Record<string, unknown>,
) => {
	await tx
		.insert(engineKv)
		.values({ key, value, updatedAt: new Date() })
		.onConflictDoUpdate({
			target: engineKv.key,
			set: { value, updatedAt: new Date() },
		});
};

export const readProofs = async (db: Reader): Promise<Proofs> =>
	((await valueAt(db, PROOFS_KEY)) as Proofs | undefined) ?? {};

/** The keys of the project's checks now: the saved ones and the accepted. */
export async function projectCheckSet(
	db: Reader,
	saved: ProjectChecks,
): Promise<Check[]> {
	const accepted = readProjectBaseline(await valueAt(db, PROJECT_BASELINE_KEY));
	return distinct([
		...checksOf(saved.mergeChecks),
		...checksOf(accepted?.checks.mergeChecks),
	]);
}

/**
 * Every check a task is held to now: the project's, the ones on its card, and
 * its floor.
 */
export async function taskCheckSet(
	db: Reader,
	project: readonly Check[],
	taskId: string,
	plan: VerificationPlan | null,
): Promise<Check[]> {
	const stored = await valueAt(db, taskBaselineKey(taskId));
	const floor = stored === undefined ? [] : readTaskBaseline(stored).required;
	return distinct([...project, ...checksOf(plan), ...floor]);
}

/** The checks seen passing at `sha`. */
export function provenAt(
	handle: ProjectDbHandle,
	sha: string,
	checks: readonly Check[],
	project: readonly Check[],
): Promise<void> {
	if (checks.length === 0) return Promise.resolve();
	const shared = new Set(project.map(checkKey));
	return handle.withTx(async (tx) => {
		const proofs = await readProofs(tx);
		for (const check of checks) {
			const key = checkKey(check);
			proofs[key] = { sha, project: shared.has(key) };
		}
		await write(tx, PROOFS_KEY, proofs);
	});
}

/**
 * Forget that the project's former checks ever passed. One taken away and put
 * back is new again: what landed while it was away never had to pass it.
 */
export function forgetRetiredProofs(
	handle: ProjectDbHandle,
	project: readonly Check[],
): Promise<void> {
	const have = new Set(project.map(checkKey));
	return handle.withTx(async (tx) => {
		const proofs = await readProofs(tx);
		const kept = Object.entries(proofs).filter(
			([key, proof]) => !proof.project || have.has(key),
		);
		if (kept.length === Object.keys(proofs).length) return;
		await write(tx, PROOFS_KEY, Object.fromEntries(kept));
	});
}

/** A task's work landed at `sha` after `checks` passed on that merge commit. */
export async function recordLandedChecks(
	handle: ProjectDbHandle,
	landed: {
		taskId: string | null;
		sha: string;
		checks: readonly Check[];
		project: readonly Check[];
	},
): Promise<void> {
	await provenAt(handle, landed.sha, landed.checks, landed.project);
	const { taskId } = landed;
	if (!taskId) return;
	await handle.withTx((tx) =>
		write(tx, landedKey(taskId), {
			sha: landed.sha,
			keys: landed.checks.map(checkKey),
		}),
	);
}

/** The checks the task's own landing ran; none when mfw has no record. */
export async function landedChecks(
	db: Reader,
	taskId: string,
): Promise<ReadonlySet<string>> {
	const v = (await valueAt(db, landedKey(taskId))) as
		| { keys?: unknown }
		| undefined;
	return new Set(Array.isArray(v?.keys) ? (v.keys as string[]) : []);
}
