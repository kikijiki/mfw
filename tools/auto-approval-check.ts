/**
 * Automatic approvals on the BUILT server, across a long stop:
 *
 *  - a run waiting to merge, behind a red branch, whose claim's lease ran out
 *    while the server was down, still lands once the branch is green: the run
 *    holds the claim, whatever the clock says;
 *  - one whose claim was given back during the stop is cancelled by the first
 *    scan, while the branch is still red, and nothing lands.
 *
 * The finished runs and their approvals are seeded as the finalize step writes
 * them: an agent's run cannot be finished without the sandbox. The claim is
 * the board's own, taken with a lease that is already over.
 *
 *   MFW_BASE_PATH=/ bun run build   (in apps/start)
 *   bun run tools/auto-approval-check.ts
 *
 * Everything runs in a throwaway home.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadBoardConfig } from "../packages/board-core/src/index.ts";
import {
	policyDigest,
	projectChecksOf,
} from "../packages/daemon/src/check-policy.ts";
import { combinedPlan } from "../packages/daemon/src/landing-checks.ts";
import { silentLogger } from "../packages/daemon/src/log.ts";
import { mergeApprovalKey } from "../packages/daemon/src/merge-approval.ts";
import { TaskIndex } from "../packages/daemon/src/tasks/index.ts";
import { openProjectDb } from "../packages/db/src/client.ts";
import { ulid } from "../packages/db/src/ids.ts";
import { engineKv, mergeJobs, runs } from "../packages/db/src/schema.ts";
import { freePort, startDevServer, trpc } from "./screenshots/server.ts";

const ROOT = resolve(import.meta.dir, "..");
mkdirSync(join(ROOT, ".work"), { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "auto-approval-run-"));
const home = join(work, "mfw-home");
mkdirSync(home, { recursive: true });
const NAME = "auto";
const repo = join(work, NAME);

const which = (cmd: string) => {
	const path = Bun.which(cmd);
	return path ? dirname(path) : "";
};
const start = async () =>
	startDevServer({
		appDir: join(ROOT, "apps", "start"),
		port: await freePort(),
		built: true,
		logFile: join(work, "server.log"),
		env: {
			MFW_HOME: home,
			HOME: work,
			TZ: "UTC",
			PATH: ["bun", "git", "bwrap", "flock"]
				.map(which)
				.filter(Boolean)
				.join(":"),
		},
	});

let failed = 0;
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed++;
};
const git = (cwd: string, ...args: string[]) => {
	const r = spawnSync(
		"git",
		["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args],
		{ encoding: "utf8" },
	);
	return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr };
};
const must = (cwd: string, ...args: string[]) => {
	const r = git(cwd, ...args);
	if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.err}`);
	return r.out;
};
const onTrunk = (tip: string) =>
	git(repo, "merge-base", "--is-ancestor", tip, "refs/heads/trunk").ok;

let server = await start();
let handle: Awaited<ReturnType<typeof openProjectDb>> | null = null;
try {
	mkdirSync(repo, { recursive: true });
	must(repo, "init", "-q", "-b", "trunk");
	writeFileSync(join(repo, "README.md"), "x\n");
	must(repo, "add", ".");
	must(repo, "commit", "-q", "-m", "init");
	await trpc(server.base, "system.addProject", {
		name: NAME,
		root: repo,
		integrationBranch: "trunk",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
	handle = await openProjectDb(join(repo, ".mfw"));
	const db = handle;
	const setRed = (red: boolean) =>
		db.withTx((tx) =>
			tx
				.insert(engineKv)
				.values({ key: "main_red", value: { red }, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value: { red }, updatedAt: new Date() },
				}),
		);
	await setRed(true);

	const seed = async (label: string) => {
		const task = await trpc<{ id: string }>(server.base, "tasks.create", {
			project: NAME,
			title: `automatic ${label}`,
			body: "seeded",
			status: "ready",
		});
		const branch = `mfw/auto-${label}`;
		const tree = join(work, label);
		const base = must(repo, "rev-parse", "refs/heads/trunk");
		must(repo, "worktree", "add", "-q", "-b", branch, tree, "trunk");
		writeFileSync(join(tree, `${label}.txt`), `${label}\n`);
		must(tree, "add", `${label}.txt`);
		must(tree, "commit", "-q", "-m", `work ${label}`);
		const tip = must(tree, "rev-parse", "HEAD");
		must(repo, "worktree", "remove", "--force", tree);
		const runId = ulid();
		const index = new TaskIndex({
			boardDir: repo,
			stateDir: join(repo, ".mfw"),
			config: await loadBoardConfig(join(repo, "board.yaml")),
			taskKey: task.id.slice(0, task.id.lastIndexOf("-")),
			log: silentLogger(),
		});
		await index.load();
		await db.withTx(async (tx) => {
			await tx.insert(runs).values({
				id: runId,
				kind: "task",
				taskId: task.id,
				label,
				model: "sonnet",
				cwd: repo,
				state: "merging",
				branch,
				baseSha: base,
				integrationBranch: "trunk",
				verifiedSha: tip,
				startedAt: new Date(),
			});
		});
		// The board's own claim, with a lease of a millisecond.
		if (!(await index.claim(task.id, runId, 1)))
			throw new Error("could not claim");
		// The server's scan takes the claim in first: written from outside, it
		// would read as a move made by hand. The daemon claims long before it
		// queues.
		await Bun.sleep(6_000);
		const facts = await index.statusAndClaimNow(task.id);
		await db.withTx(async (tx) => {
			await tx.insert(engineKv).values({
				key: mergeApprovalKey(runId),
				value: {
					by: "auto",
					runId,
					commit: tip,
					verified: true,
					at: Date.now(),
					card: facts?.card ?? null,
					substance: facts?.substance ?? null,
					// The project was added with the default checks.
					checks: {
						plan: combinedPlan(
							projectChecksOf({}).mergeChecks,
							facts?.verification ?? null,
						),
						prefix: null,
					},
					policies: [policyDigest(projectChecksOf({}))],
				},
				updatedAt: new Date(),
			});
			await tx.insert(mergeJobs).values({
				runId,
				taskId: task.id,
				branch,
				targetBranch: "trunk",
				verifiedSha: tip,
				enqueuedAt: new Date(),
				updatedAt: new Date(),
			});
		});
		return { taskId: task.id, runId, tip, index };
	};

	const job = async (runId: string) =>
		(await db.db.select().from(mergeJobs)).find((j) => j.runId === runId);
	const until = async (done: () => Promise<boolean>, ms = 30_000) => {
		const t0 = Date.now();
		while (Date.now() - t0 < ms) {
			if (await done()) return true;
			await Bun.sleep(200);
		}
		return false;
	};

	const kept = await seed("kept");
	const lost = await seed("lost");
	// Several of the server's own passes with the claims as they are.
	await Bun.sleep(7_000);
	check(
		(await job(kept.runId))?.state === "queued" &&
			(await job(lost.runId))?.state === "queued",
		"both automatic approvals wait behind the red branch",
	);

	await server.stop();
	// The long stop: the leases are long over, and one claim is given back.
	await Bun.sleep(3_000);
	await lost.index.load();
	await lost.index.releaseClaim(lost.taskId, lost.runId, "ready", "lapsed");
	server = await start();

	check(
		await until(async () => (await job(lost.runId))?.state === "cancelled"),
		`the scan cancels the one whose claim is gone, branch still red (${(await job(lost.runId))?.state}: ${(await job(lost.runId))?.error})`,
	);
	check(
		(await job(lost.runId))?.error ===
			"Landing is cancelled because the task no longer belongs to the approved run.",
		"with the reason: the claim",
	);
	await Bun.sleep(5_000);
	check(
		(await job(kept.runId))?.state === "queued",
		`the one whose lease merely ran out still waits (${(await job(kept.runId))?.state}: ${(await job(kept.runId))?.error})`,
	);
	await setRed(false);
	check(
		await until(async () => (await job(kept.runId))?.state === "merged"),
		`it lands once the branch is green (${(await job(kept.runId))?.state}: ${(await job(kept.runId))?.error})`,
	);
	check(onTrunk(kept.tip), "its commit is on trunk");
	check(!onTrunk(lost.tip), "the cancelled one never lands");
} finally {
	handle?.close();
	await server.stop();
	if (failed === 0) rmSync(work, { recursive: true, force: true });
}
console.log(
	failed === 0
		? "auto-approval: all passed"
		: `auto-approval: ${failed} FAILED (kept ${work})`,
);
process.exit(failed === 0 ? 0 : 1);
