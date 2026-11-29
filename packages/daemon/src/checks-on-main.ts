import type { ProjectDbHandle, ProjectDbTx } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { eq, like } from "drizzle-orm";
import {
	type Check,
	checkKey,
	checksOf,
	distinct,
	PROJECT_BASELINE_KEY,
	readProjectBaseline,
	readTaskBaseline,
	taskBaselineKey,
	vouched,
} from "./checks-baseline.ts";
import { earlierRows, REGRESSIONS_KEY } from "./earlier-sweep-records.ts";
import type { ProjectChecks } from "./landing-checks.ts";
import { stopId, stopKey } from "./stopped-checks.ts";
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

/** A check some swept task is held to, and which of them are. */
export interface HeldCheck {
	check: Check;
	project: boolean;
	holders: string[];
}

/** The checks the sweep tracks as regressions now, with who holds each. */
export async function trackedRegressions(db: Reader): Promise<HeldCheck[]> {
	const stored = (await valueAt(db, REGRESSIONS_KEY)) as
		| Record<string, Partial<HeldCheck> | null>
		| undefined;
	return Object.values(stored ?? {}).flatMap((r) =>
		r?.check && Array.isArray(r.holders)
			? [{ check: r.check, project: r.project === true, holders: r.holders }]
			: [],
	);
}

/** One thing the branch is red for, as the owner can stop it
 *  (`Maintenance.stopRequiring`). */
export interface RedItem {
	/** Names it to that action. */
	key: string;
	/** The check; null for a row of an earlier version that names none mfw can
	 *  find (`earlier-sweep-records.ts`). */
	check: Check | null;
	/** That row: whose it was, and what it said failed (data), and whether a
	 *  sweep has looked for what it names and not found it: only then can it
	 *  be stopped. */
	earlier: { taskId: string; detail: string; unfound: boolean } | null;
	/** The owner had stopped requiring it, and it was listed again by something
	 *  other than the owner. */
	stoppedBefore: boolean;
}

/** Everything the branch is red for now, one entry per command or old row. */
export async function redItemsOf(
	db: Reader,
	stopped: { isStopped(check: Check): boolean },
): Promise<RedItem[]> {
	const items = new Map<string, RedItem>();
	for (const { check } of await trackedRegressions(db)) {
		const key = stopId(stopKey(check));
		items.set(key, {
			key,
			check,
			earlier: null,
			stoppedBefore: stopped.isStopped(check),
		});
	}
	const rows = earlierRows(await valueAt(db, REGRESSIONS_KEY));
	for (const [taskId, row] of rows)
		items.set(`earlier:${taskId}`, {
			key: `earlier:${taskId}`,
			check: null,
			earlier: { taskId, detail: row.detail, unfound: row.unfound === true },
			stoppedBefore: false,
		});
	return [...items.values()];
}

/** Where a check was last seen passing on the branch. */
export interface Proof {
	sha: string;
	/** One of the project's: forgotten when the project stops having it. */
	project: boolean;
}

export type Proofs = Record<string, Proof>;

const PROOFS_KEY = "checks_on_main";

const landedKey = (taskId: string): string => `checks_landed:${taskId}`;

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
 * The checks the owner accepted, by the host's own records: the project's, and
 * those on each of these tasks' floors that were accepted. Nothing a card says
 * about itself counts.
 */
export async function acceptedChecks(
	db: Reader,
	taskIds: readonly string[],
): Promise<Check[]> {
	const project = readProjectBaseline(await valueAt(db, PROJECT_BASELINE_KEY));
	const wanted = new Set(taskIds.map(taskBaselineKey));
	const rows = await db
		.select()
		.from(engineKv)
		.where(like(engineKv.key, `${taskBaselineKey("")}%`));
	return distinct([
		...checksOf(project?.checks.mergeChecks),
		...rows
			.filter((row) => wanted.has(row.key))
			.flatMap((row) => vouched(readTaskBaseline(row.value))),
	]);
}

/** The union the landing gate holds a task to: the project's checks, the ones
 *  on its card, and its floor as stored. */
const heldUnder = (
	project: readonly Check[],
	plan: VerificationPlan | null,
	floor: unknown,
): Check[] =>
	distinct([
		...project,
		...checksOf(plan),
		...(floor === undefined ? [] : readTaskBaseline(floor).required),
	]);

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
	return heldUnder(project, plan, await valueAt(db, taskBaselineKey(taskId)));
}

/** Who carries a check of their own, besides the project. */
export interface Carrier {
	/** A task's id, or a recurring definition's (`recurring-checks.ts`). */
	id: string;
	/** A recurring definition's title; a task's is on its card. */
	title?: string;
	checks: Check[];
}

/** Every carrier now (`TaskService.carriedChecks`). */
export interface Carried {
	carriers: Carrier[];
	/** Tasks whose card cannot be read: they carry their floor, and what else
	 *  their card holds cannot be told. */
	unreadable: ReadonlySet<string>;
}

/** What each of these tasks is held to besides the project's checks, by the
 *  same union as `taskCheckSet`, with the floors read at once. */
export async function ownCheckSets(
	db: Reader,
	tasks: readonly { id: string; plan: VerificationPlan | null }[],
): Promise<Carrier[]> {
	const rows = await db
		.select()
		.from(engineKv)
		.where(like(engineKv.key, `${taskBaselineKey("")}%`));
	const floors = new Map(rows.map((row) => [row.key, row.value as unknown]));
	return tasks.map(({ id, plan }) => ({
		id,
		checks: heldUnder([], plan, floors.get(taskBaselineKey(id))),
	}));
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

/** Forget that the checks `which` names ever passed. */
export function forgetProofs(
	handle: ProjectDbHandle,
	which: (check: Check) => boolean,
): Promise<void> {
	return handle.withTx(async (tx) => {
		const proofs = await readProofs(tx);
		// A proof is kept under the check itself, as one value (`checkKey`).
		const kept = Object.entries(proofs).filter(
			([key]) => !which(JSON.parse(key) as Check),
		);
		if (kept.length === Object.keys(proofs).length) return;
		await write(tx, PROOFS_KEY, Object.fromEntries(kept));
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

/**
 * The checks that passed on a merge commit about to become the branch's tip.
 * Written BEFORE the branch moves, so that whoever finishes the landing, a
 * daemon started after a crash included, knows what passed there.
 */
export const passedOnKey = (runId: string): string => `landing_passed:${runId}`;

type PassedOn = { sha: string; checks: Check[] };

export function notePassedOn(
	handle: ProjectDbHandle,
	runId: string,
	passed: PassedOn,
): Promise<void> {
	return handle.withTx((tx) => write(tx, passedOnKey(runId), passed));
}

/** What passed on `sha`; null when it is not the commit that was checked. */
export async function passedOn(
	db: Reader,
	runId: string,
	sha: string,
): Promise<Check[] | null> {
	const v = (await valueAt(db, passedOnKey(runId))) as
		| Partial<PassedOn>
		| undefined;
	return v?.sha === sha && Array.isArray(v.checks) ? v.checks : null;
}

/** A task's work landed at `sha` after `checks` passed on that merge commit. */
export async function recordLandedChecks(
	handle: ProjectDbHandle,
	landed: {
		taskId: string | null;
		sha: string;
		checks: readonly Check[];
		project: readonly Check[];
		/** The checks still held now. One retired while the work landed is not
		 *  remembered as passing: put back, it is new again. */
		held: readonly Check[];
	},
): Promise<void> {
	const held = new Set(landed.held.map(checkKey));
	await provenAt(
		handle,
		landed.sha,
		landed.checks.filter((c) => held.has(checkKey(c))),
		landed.project,
	);
	const { taskId } = landed;
	if (!taskId) return;
	await handle.withTx((tx) =>
		write(tx, landedKey(taskId), {
			sha: landed.sha,
			keys: landed.checks.map(checkKey),
		}),
	);
}

/** An earlier version held the task as broken for this check: it is one the
 *  task answers for, as one its landing ran. */
export function heldBroken(
	handle: ProjectDbHandle,
	taskId: string,
	check: Check,
): Promise<void> {
	return handle.withTx(async (tx) => {
		const keys = new Set(await landedChecks(tx, taskId));
		keys.add(checkKey(check));
		await write(tx, landedKey(taskId), { keys: [...keys] });
	});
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
