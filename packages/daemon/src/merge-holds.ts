import type { ProjectDbHandle } from "@mfw/db/client";
import { engineKv, mergeJobs, runs } from "@mfw/db/schema";
import { desc, eq, isNotNull } from "drizzle-orm";
import { git } from "./git.ts";

/**
 * What holds merges, as the host records it. The merge queue stops on a reading
 * from here, and the note with the way out is built from the same one: while
 * the queue holds, that note is there (`InboxItem.holds`).
 */

type Reader = Pick<ProjectDbHandle["db"], "select">;

const valueAt = async (db: Reader, key: string): Promise<unknown> => {
	const [row] = await db.select().from(engineKv).where(eq(engineKv.key, key));
	return row?.value;
};

const write = (
	handle: ProjectDbHandle,
	key: string,
	value: Record<string, unknown>,
): Promise<void> =>
	handle.withTx(async (tx) => {
		await tx
			.insert(engineKv)
			.values({ key, value, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value, updatedAt: new Date() },
			});
	});

export const RED_KEY = "main_red";

/** The red branch's record, as the sweep writes it (`Maintenance`). */
export interface RedRow {
	red?: boolean;
	since?: number;
	causeTaskId?: string;
	repairRunId?: string;
	incidentId?: string;
	escalated?: boolean;
	/** The branch it is red about: only its check passing there, or the owner's
	 *  stop of it, ends the red. */
	branch?: string;
}

/** The record while merges are held for a red branch; null while they are not. */
export async function redHold(
	db: Reader,
): Promise<(RedRow & { red: true }) | null> {
	const value = (await valueAt(db, RED_KEY)) as RedRow | undefined;
	return value?.red === true ? { ...value, red: true } : null;
}

/** The branch work lands on, as the host recorded it. */
interface LandingBranchRow {
	branch: string;
	/** Set while merges are held because a start found this checked out
	 *  instead; null: no branch was. */
	found?: string | null;
}

const BRANCH_KEY = "landing_branch";

const branchRow = async (db: Reader): Promise<LandingBranchRow | null> => {
	const value = (await valueAt(db, BRANCH_KEY)) as LandingBranchRow | undefined;
	return typeof value?.branch === "string" ? value : null;
};

/** The branch work lands on, as the host recorded it; null when none is. */
export const landingBranch = async (db: Reader): Promise<string | null> =>
	(await branchRow(db))?.branch ?? null;

/** The branch checked out in `root`; null when none is. */
async function checkedOut(root: string): Promise<string | null> {
	const head = await git(["symbolic-ref", "-q", "HEAD"], root);
	const ref = head.stdout.trim();
	return head.exitCode === 0 && ref.startsWith("refs/heads/")
		? ref.slice("refs/heads/".length)
		: null;
}

/** The branch the newest run, else the newest merge, worked on. */
async function lastWorkedOn(db: Reader): Promise<string | null> {
	const [run] = await db
		.select({ branch: runs.integrationBranch })
		.from(runs)
		.where(isNotNull(runs.integrationBranch))
		.orderBy(desc(runs.id))
		.limit(1);
	if (run?.branch) return run.branch;
	const [job] = await db
		.select({ branch: mergeJobs.targetBranch })
		.from(mergeJobs)
		.orderBy(desc(mergeJobs.id))
		.limit(1);
	return job?.branch ?? null;
}

/**
 * The branch this start works on. A saved one (the project's config) is it.
 * With none saved, mfw keeps the one it recorded: at its first start the one it
 * last worked on, else the one `checkout` picks. So a start with anything else
 * checked out, a detached HEAD too, moves nothing; merges are held
 * (`checkoutHold`) until that branch is checked out. A pick of a branch that is
 * nowhere is not recorded: the next start picks again. A red recorded before
 * reds named a branch is stamped with the one it was found on.
 */
export async function settleLandingBranch(
	handle: ProjectDbHandle,
	opts: {
		root: string;
		saved: string | undefined;
		/** What a start picks from the checkout, and whether such a branch is. */
		checkout: () => Promise<{ name: string; exists: boolean }>;
		/** Throws for a name that must not be used: nothing records it. */
		accept: (branch: string) => string;
	},
): Promise<string> {
	const recorded = await branchRow(handle.db);
	const before = recorded?.branch ?? (await lastWorkedOn(handle.db));
	const picked =
		opts.saved === undefined && before === null ? await opts.checkout() : null;
	const branch = opts.accept(opts.saved ?? before ?? (picked?.name as string));
	if (picked?.exists !== false) {
		const here = await checkedOut(opts.root);
		await write(handle, BRANCH_KEY, {
			branch,
			...(opts.saved !== undefined || here === branch ? {} : { found: here }),
		});
	}
	const red = await redHold(handle.db);
	if (red && !red.branch)
		await write(handle, RED_KEY, { ...red, branch: before ?? branch });
	return branch;
}

export interface CheckoutHold {
	/** Where mfw lands. */
	branch: string;
	/** What the start found checked out; null: no branch. */
	found: string | null;
}

/**
 * Merges are held from a start that found another checkout than the branch mfw
 * lands on, until that branch is checked out again. Once it has been, what the
 * owner checks out while mfw runs holds nothing.
 */
export async function checkoutHold(
	db: Reader,
	root: string,
): Promise<CheckoutHold | null> {
	const row = await branchRow(db);
	if (row?.found === undefined) return null;
	if ((await checkedOut(root)) === row.branch) return null;
	return { branch: row.branch, found: row.found };
}

/** The same reading, by the queue: a checkout that is back ends the hold. */
export async function releaseCheckoutHold(
	handle: ProjectDbHandle,
	root: string,
): Promise<CheckoutHold | null> {
	const row = await branchRow(handle.db);
	if (row?.found === undefined) return null;
	const hold = await checkoutHold(handle.db, root);
	if (!hold) await write(handle, BRANCH_KEY, { branch: row.branch });
	return hold;
}
