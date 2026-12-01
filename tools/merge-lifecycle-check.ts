/**
 * The merge job's life through the PRODUCTION BUILD, part of `smoke:agent`:
 * the built server's own supervisor and queue merge real git commits, and the
 * owner approves and rejects over HTTP.
 *
 * The finished runs are seeded (a branch in the project and its run row), not
 * made by the fake agent: finishing a real run needs the snapshot sandbox,
 * whose systemd scope this smoke's stand-in does not cover.
 */

import { join } from "node:path";
import { openProjectDb } from "../packages/db/src/client.ts";
import { ulid } from "../packages/db/src/ids.ts";
import { engineKv, mergeJobs, runs } from "../packages/db/src/schema.ts";
import { recordRunChecks } from "./screenshots/runChecks.ts";

const REASON = "not what the smoke asked for";
const LANDED = "This has already landed on “main”. To undo it, revert it.";

type Mutate = <T>(procedure: string, json: unknown) => Promise<T>;

export async function mergeLifecycleChecks(opts: {
	mutate: Mutate;
	query: Mutate;
	project: string;
	root: string;
	/** Somewhere outside the project for the temporary worktrees. */
	scratch: string;
}): Promise<[string, boolean][]> {
	const { mutate, root } = opts;
	const git = (cwd: string, ...args: string[]) => {
		const r = Bun.spawnSync(
			["git", "-c", "user.name=smoke", "-c", "user.email=s@s.invalid", ...args],
			{ cwd, stdout: "pipe", stderr: "pipe" },
		);
		return { ok: r.exitCode === 0, out: r.stdout.toString().trim() };
	};
	const must = (cwd: string, ...args: string[]) => {
		const r = git(cwd, ...args);
		if (!r.ok) throw new Error(`git ${args.join(" ")} failed`);
		return r.out;
	};
	const onMain = (tip: string) =>
		git(root, "merge-base", "--is-ancestor", tip, "refs/heads/main").ok;
	const handle = await openProjectDb(join(root, ".mfw"));

	/** A task waiting in review, with one finished run on a real branch. */
	const seed = async (name: string) => {
		const task = await mutate<{ id: string }>("tasks.create", {
			project: "smoke",
			title: `merge ${name}`,
			body: "seeded",
			status: "review",
		});
		const branch = `mfw/smoke-${name}`;
		const tree = join(opts.scratch, name);
		const base = must(root, "rev-parse", "refs/heads/main");
		must(root, "worktree", "add", "-q", "-b", branch, tree, "main");
		await Bun.write(join(tree, `${name}.txt`), `${name}\n`);
		must(tree, "add", `${name}.txt`);
		must(tree, "commit", "-q", "-m", `smoke ${name}`);
		const tip = must(tree, "rev-parse", "HEAD");
		must(root, "worktree", "remove", "--force", tree);
		const runId = ulid();
		// The host holds a run's work as its quarantine ref: it is what the
		// review shows, and what the queue merges.
		must(root, "update-ref", `refs/mfw/quarantine/${runId}`, tip);
		await handle.withTx(async (tx) => {
			await tx.insert(runs).values({
				id: runId,
				kind: "task",
				taskId: task.id,
				label: name,
				model: "sonnet",
				cwd: root,
				state: "completed",
				branch,
				baseSha: base,
				integrationBranch: "main",
				verifiedSha: tip,
				startedAt: new Date(),
				finishedAt: new Date(),
			});
			await recordRunChecks(tx, runId);
		});
		return { taskId: task.id, runId, tip };
	};
	const setRed = (red: boolean) =>
		handle.withTx(async (tx) => {
			await tx
				.insert(engineKv)
				.values({ key: "main_red", value: { red }, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value: { red }, updatedAt: new Date() },
				});
		});
	const jobState = async (runId: string) =>
		(await handle.db.select().from(mergeJobs)).find((j) => j.runId === runId)
			?.state;
	const until = async (done: () => boolean | Promise<boolean>) => {
		for (let i = 0; i < 300; i++) {
			if (await done()) return true;
			await Bun.sleep(100);
		}
		return false;
	};
	/** As the review screen approves: naming the commit and checks it showed. */
	const approve = async (taskId: string) => {
		const shown = await opts.query<{
			change: { commit?: string };
			checkPlan: { hash: string } | null;
		}>("review.bundle", { project: "smoke", taskId });
		await mutate("tasks.approve", {
			project: "smoke",
			id: taskId,
			commit: shown.change.commit,
			checksHash: shown.checkPlan?.hash,
		});
	};
	const refusal = (procedure: string, json: unknown) =>
		mutate(procedure, json).then(
			() => "accepted",
			(e: Error) => e.message,
		);

	try {
		// Withdrawn while main is red, then main goes green.
		await setRed(true);
		const withdrawn = await seed("withdrawn");
		await approve(withdrawn.taskId);
		await mutate("tasks.reject", {
			project: "smoke",
			id: withdrawn.taskId,
			reason: REASON,
		});
		await setRed(false);

		// Approved after it in the same queue, so its landing proves the queue
		// ran past the withdrawn job.
		const kept = await seed("kept");
		await approve(kept.taskId);
		const landed = await until(
			async () => (await jobState(kept.runId)) === "merged",
		);
		let late = "";
		await until(async () => {
			late = await refusal("tasks.reject", {
				project: "smoke",
				id: kept.taskId,
				reason: REASON,
			});
			return !late.includes("landing right now");
		});
		return [
			[
				"approved work lands on main through the built server's queue",
				landed && onMain(kept.tip),
			],
			[
				"work rejected while main was red never lands",
				!onMain(withdrawn.tip) &&
					(await jobState(withdrawn.runId)) === "cancelled",
			],
			[
				"a rejection after landing is refused with its sentence",
				late.includes(LANDED) && onMain(kept.tip),
			],
		];
	} finally {
		handle.close();
	}
}
