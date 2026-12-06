import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ProjectDbHandle } from "@mfw/db/client";
import { engineKv, mergeJobs } from "@mfw/db/schema";
import { eq, inArray } from "drizzle-orm";
import { git } from "./git.ts";

/**
 * Landings that keep failing, as the host records them. From the second failure
 * in a row a landing is blocked: a note that no click puts away says so until
 * the work lands or its job ends, and the review and the desk say so too. All of
 * them read this record.
 *
 * A branch git refused to move is tried again only once the project folder has
 * changed, or after a long while, so it neither repeats its event on every tick
 * nor keeps interrupting the regression sweep with another verification.
 */

export const LANDING_BLOCK_KEY = "landing_blocked";

/** Failures in a row from which a landing is said to be blocked. */
export const BLOCKED_AFTER = 2;
/** A refused landing is tried again once the folder has changed, no sooner
 *  than this after the last try... */
export const CHANGED_GAP_MS = 15_000;
/** ...and, with nothing changed, this long after it: something may have changed
 *  that the folder's state does not show. */
export const IDLE_RETRY_MS = 15 * 60_000;
/** The most of git's answer that is kept. Its first lines say what is wrong. */
const SAID_CAP = 600;

export interface LandingBlock {
	jobId: number;
	runId: string;
	taskId: string | null;
	target: string;
	/** Failed tries in a row. */
	failures: number;
	/** Of those, the latest ones git or its check refused to move the branch,
	 *  with nothing else between. Absent on records of an earlier version. */
	refusals?: number;
	since: number;
	lastAt: number;
	/** The answer when the branch would not move: data, to be quoted. Null for
	 *  any other failure, whose words stay in the server log. */
	said: string | null;
	/** `said` is why mfw did not run git there, not git's answer. */
	notRun: boolean;
	/** `folderState` after the refusal; null for any other failure, which has
	 *  its own retries. */
	seen: string | null;
	/** Why the last try parked the job (`MergeQueue.park`): data, to be quoted.
	 *  Null for any other failure; absent on records of an earlier version. */
	why?: string | null;
}

/** Who refused, as it is said: git, mfw's check before it runs git, or neither:
 *  an error of any other kind. */
export type BlockedBy = "git" | "check" | "error";
export const blockedBy = (
	b: Pick<LandingBlock, "said" | "notRun">,
): BlockedBy => (b.said === null ? "error" : b.notRun ? "check" : "git");

/**
 * What refused the last failed try, where it did not end in a park: git or
 * mfw's check before it runs git, as the branch would not move, else an error
 * nothing expected. Null for a park, whose reason is `why`.
 */
export const refusalOf = (
	b: Pick<LandingBlock, "why" | "seen" | "notRun">,
): BlockedBy | null =>
	b.why != null ? null : b.seen === null ? "error" : b.notRun ? "check" : "git";

type Reader = Pick<ProjectDbHandle["db"], "select">;

const stored = async (db: Reader): Promise<Record<string, LandingBlock>> => {
	const [row] = await db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, LANDING_BLOCK_KEY));
	return (
		(row?.value as { jobs?: Record<string, LandingBlock> } | undefined)?.jobs ??
		{}
	);
};

/** The jobs among `ids` that can still land. */
const openJobs = async (db: Reader, ids: number[]): Promise<Set<number>> => {
	if (ids.length === 0) return new Set();
	const rows = await db
		.select({ id: mergeJobs.id, state: mergeJobs.state })
		.from(mergeJobs)
		.where(inArray(mergeJobs.id, ids));
	return new Set(
		rows
			.filter(
				(r) =>
					r.state !== "merged" &&
					r.state !== "cancelled" &&
					r.state !== "abandoned",
			)
			.map((r) => r.id),
	);
};

/** Every recorded failure of a job that can still land, oldest first. */
export async function landingFailures(db: Reader): Promise<LandingBlock[]> {
	const jobs = Object.values(await stored(db));
	const open = await openJobs(
		db,
		jobs.map((j) => j.jobId),
	);
	return jobs
		.filter((j) => open.has(j.jobId))
		.sort((a, b) => a.since - b.since || a.jobId - b.jobId);
}

/** The landings that are blocked now. */
export const blockedLandings = async (db: Reader): Promise<LandingBlock[]> =>
	(await landingFailures(db)).filter((j) => j.failures >= BLOCKED_AFTER);

const save = (
	handle: ProjectDbHandle,
	change: (jobs: Record<string, LandingBlock>, db: Reader) => Promise<void>,
): Promise<void> =>
	handle.withTx(async (tx) => {
		const jobs = await stored(tx);
		await change(jobs, tx);
		const value = { jobs };
		await tx
			.insert(engineKv)
			.values({ key: LANDING_BLOCK_KEY, value, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value, updatedAt: new Date() },
			});
	});

/**
 * Count one more failed try. `news` says whether the record now says something
 * it did not: a first failure, the one that makes it blocked, or other words
 * from git.
 */
export async function noteLandingFailure(
	handle: ProjectDbHandle,
	job: {
		id: number;
		runId: string;
		taskId: string | null;
		targetBranch: string;
	},
	failure: {
		said: string | null;
		notRun?: boolean;
		seen: string | null;
		at: number;
		why?: string;
	},
): Promise<{ news: boolean }> {
	const capped = (words: string | null | undefined) =>
		words == null ? null : [...words.trim()].slice(0, SAID_CAP).join("");
	const said = capped(failure.said);
	let news = true;
	await save(handle, async (jobs, db) => {
		const open = await openJobs(
			db,
			Object.values(jobs).map((j) => j.jobId),
		);
		for (const [id, other] of Object.entries(jobs))
			if (!open.has(other.jobId)) delete jobs[id];
		const before = jobs[String(job.id)];
		const failures = (before?.failures ?? 0) + 1;
		news =
			failures === 1 || failures === BLOCKED_AFTER || before?.said !== said;
		jobs[String(job.id)] = {
			jobId: job.id,
			runId: job.runId,
			taskId: job.taskId,
			target: job.targetBranch,
			failures,
			refusals:
				failure.seen === null
					? 0
					: (before?.failures ? (before.refusals ?? 0) : 0) + 1,
			since: before?.failures ? before.since : failure.at,
			lastAt: failure.at,
			said,
			notRun: failure.notRun === true,
			seen: failure.seen,
			why: capped(failure.why),
		};
	});
	return { news };
}

/**
 * The job is no longer said to keep failing: it landed, it waits on something
 * with a note of its own, or another try was asked for. What its last failed
 * try met stays on record while it can still land (`failing-choice.ts`).
 */
export async function restLandingBlock(
	handle: ProjectDbHandle,
	jobId: number,
): Promise<void> {
	if (!(await stored(handle.db))[String(jobId)]?.failures) return;
	await save(handle, async (jobs) => {
		const job = jobs[String(jobId)];
		if (job) jobs[String(jobId)] = { ...job, failures: 0 };
	});
}

/** Whether a job whose landing failed before may be tried again at `now`. */
export async function retryDue(
	block: LandingBlock,
	now: number,
	folder: () => Promise<string>,
): Promise<boolean> {
	// The second try comes at once, and another failure's retries are its own:
	// a park before a refusal does not use the refusal's second try up.
	if (block.seen === null) return true;
	if ((block.refusals ?? block.failures) < BLOCKED_AFTER) return true;
	const since = now - block.lastAt;
	if (since >= IDLE_RETRY_MS) return true;
	return since >= CHANGED_GAP_MS && (await folder()) !== block.seen;
}

/** git's lock files that stop a branch from being moved. */
const LOCKS = {
	own: ["index.lock", "HEAD.lock"],
	shared: ["packed-refs.lock"],
};

/**
 * What can stand in the way of moving `target` in `root`, as one value: the
 * files git sees there, what is checked out, where the branch is, and git's
 * lock files. It decides only when to try again, never what lands.
 */
export async function folderState(
	root: string,
	target: string,
): Promise<string> {
	const answer = async (args: string[]) => {
		const r = await git(args, root, { env: { GIT_OPTIONAL_LOCKS: "0" } });
		return r.exitCode === 0 ? r.stdout : `exit ${r.exitCode}`;
	};
	const parts = [
		await answer(["status", "--porcelain", "-z", "--untracked-files=all"]),
		await answer(["rev-parse", "HEAD"]),
		await answer(["rev-parse", "--verify", "-q", `refs/heads/${target}`]),
	];
	const [own = ".git", shared = own] = (
		await answer(["rev-parse", "--git-dir", "--git-common-dir"])
	).split("\n");
	for (const [dir, names] of [
		[own, LOCKS.own],
		[shared, [...LOCKS.shared, `refs/heads/${target}.lock`]],
	] as const)
		for (const name of names)
			parts.push(String(existsSync(resolve(root, dir, name))));
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
