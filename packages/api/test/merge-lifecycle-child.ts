import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { engineKv, mergeJobs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { type Point, pauseAt } from "./merge-lifecycle-faults.ts";
import {
	bootDaemon,
	type LifecycleFixture,
} from "./merge-lifecycle-fixture.ts";

/**
 * A daemon on the test's project, in its own process, that walks up to one
 * exact point, says so in the marker file, and stays there until the parent
 * sends SIGKILL. Nothing in it is told that it is about to die.
 */

export type KillPoint =
	/** A point of a landing (`merge-lifecycle-faults.ts`). */
	| { at: Point }
	/** The same, on the path that rebases first. */
	| { at: "rebased_unverified" | "rebased_before_ref" | "rebased_after_ref" }
	/** The owner's edit has rewritten the card; the seal still names the old one. */
	| { at: "reseal_before"; taskId: string }
	/** The card is sealed anew; the approval still covers the old words. */
	| { at: "reseal_after"; taskId: string }
	/** The edit and the approval that follows it are both written. */
	| { at: "edit_done"; taskId: string }
	/** A repeat approval has judged the card; the new seal is not written. */
	| { at: "renewal_before"; taskId: string };

export interface ChildConfig {
	root: string;
	home: string;
	marker: string;
	point: KillPoint;
}

const config = JSON.parse(process.argv[2] as string) as ChildConfig;
const orchestrator = await bootDaemon(config.root, config.home);
const svc = orchestrator.get("demo");
const handle = svc.handle;

/** Say where this process stands, and never move again. */
const stand = async (): Promise<never> => {
	await writeFile(config.marker, "here\n");
	// Keeps the process alive without doing anything.
	setInterval(() => {}, 1_000);
	return new Promise<never>(() => {});
};

const digest = async (path: string) =>
	createHash("sha256")
		.update(await readFile(path))
		.digest("hex");

/** Stand at the first transaction asked for once `when` holds. */
function standAtTransaction(when: () => Promise<boolean>): void {
	const real = handle.withTx.bind(handle);
	let armed = true;
	handle.withTx = (async (fn: Parameters<typeof real>[0]) => {
		if (armed && (await when())) {
			armed = false;
			await stand();
		}
		return real(fn);
	}) as typeof handle.withTx;
}

type Step = (...args: unknown[]) => Promise<unknown>;
const queue = svc.mergeQueue as unknown as Record<string, Step> & {
	deps: Record<string, Step>;
};
const point = config.point;

if ("taskId" in point) {
	const path = svc.tasks.store.get(point.taskId)?.path as string;
	const before = await digest(path);
	const rewritten = async () => (await digest(path)) !== before;
	const edit = () =>
		svc.tasks.edit(
			point.taskId,
			{ title: "renamed by the owner" },
			{
				source: "api",
				by: "owner",
			},
		);
	if (point.at === "reseal_before") {
		standAtTransaction(rewritten);
		await edit();
	} else if (point.at === "reseal_after") {
		const follow = svc.mergeQueue.contentChanged.bind(svc.mergeQueue);
		svc.mergeQueue.contentChanged = async (...args) => {
			if (await rewritten()) await stand();
			return follow(...args);
		};
		await edit();
	} else if (point.at === "edit_done") {
		await edit();
		await stand();
	} else {
		const [job] = await handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.taskId, point.taskId));
		const [kept] = await handle.db.select().from(engineKv);
		if (!job || !kept) throw new Error("no approval to renew");
		standAtTransaction(async () => true);
		await svc.mergeQueue.enqueue({
			runId: job.runId,
			taskId: point.taskId,
			branch: job.branch,
			targetBranch: job.targetBranch,
			ownerApproved: "review",
		});
	}
} else if (point.at.startsWith("rebased_")) {
	// The first merge reports a conflict, which sends the job down the rebase
	// path; the rebase, the check and every merge after it are the real ones.
	const merge = queue.tryMerge as Step;
	let first = true;
	queue.tryMerge = async (...args) => {
		if (!first) return merge.apply(queue, args);
		first = false;
		return null;
	};
	if (point.at === "rebased_unverified") {
		queue.deps.reverify = () => stand();
	} else {
		const at = point.at === "rebased_before_ref" ? "before_ref" : "after_ref";
		const { reached } = pauseAt({ svc } as unknown as LifecycleFixture, at);
		void reached.then(stand);
	}
	await svc.mergeQueue.tick();
} else {
	const { reached } = pauseAt(
		{ svc } as unknown as LifecycleFixture,
		point.at as Point,
	);
	void reached.then(stand);
	await svc.mergeQueue.tick();
}

// Only reached if the point was never passed.
process.exit(3);
