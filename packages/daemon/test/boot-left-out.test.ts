/**
 * What the starting screen says it costs to start without a project whose check
 * never ends, by taking its entry out of config.json: each sentence, through a
 * real boot. (That another repository's agent session is neither stopped nor
 * counted is in `ownership-gaps.test.ts`.)
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { recordSpend } from "@mfw/db/spend";
import { boot, type ProjectConfig } from "../src/boot.ts";
import { saveConfig } from "../src/config.ts";
import { git } from "../src/git.ts";
import { silentLogger } from "../src/log.ts";
import {
	FakeRunPodProvider,
	reconcilePolicy,
	reconcileRequest,
	testIntent,
} from "./fixtures/runpod-account.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	setSystemTime();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function temp(prefix: string): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), prefix));
	cleanups.push(() => rm(path, { recursive: true, force: true }));
	return path;
}

async function repo(name: string): Promise<string> {
	const root = await temp(`mfw-left-out-${name}-`);
	await git(["init", "-q", "-b", "main", "."], root);
	// Never configure a repository that is not this fixture's own.
	const asked = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
	expect((await git(asked, root)).stdout.trim()).toBe(
		join(await realpath(root), ".git"),
	);
	await git(["config", "user.email", "left@test"], root);
	await git(["config", "user.name", "left-test"], root);
	await writeFile(join(root, "app.ts"), "export const ok = true;\n");
	await git(["add", "-A"], root);
	await git(["commit", "-qm", "init"], root);
	return root;
}

const BUDGET = "runpod:main";
/** Ten times the longest a Pod may run under the policy, and well past its spend. */
const PAST_BOTH_LIMITS_MS = 10 * reconcilePolicy.maxRuntimeMinutes * 60_000;

async function fixture() {
	const provider = new FakeRunPodProvider();
	const home = await temp("mfw-left-out-home-");
	const stays: ProjectConfig = { name: "stays", root: await repo("stays") };
	const out: ProjectConfig = { name: "out", root: await repo("out") };
	const start = async (projects: ProjectConfig[]) => {
		// The entry is taken out of config.json by hand: no detach is made.
		await saveConfig(
			{
				projects,
				budgets: {
					resources: { [BUDGET]: { window: "month", limitUsd: 100 } },
				},
			},
			home,
		);
		const started = await boot({
			projects,
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
			runpod: reconcilePolicy,
			runpodClient: provider,
		});
		cleanups.push(() => started.shutdown());
		return started;
	};
	return { provider, home, stays, out, start };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Orchestrator = Awaited<ReturnType<Fixture["start"]>>;

const spend = (
	db: Parameters<typeof recordSpend>[0],
	usd: number,
): Promise<unknown> =>
	recordSpend(db, {
		kind: "resource",
		accountKey: BUDGET,
		source: "runpod_billing",
		usd,
		ts: new Date(),
	});

const used = async (o: Orchestrator): Promise<number> => {
	const found = (await o.get("stays").budgets.list()).find(
		(b) => b.key === BUDGET,
	);
	if (!found) throw new Error("no machine budget");
	return found.used;
};

/** A run of the project left out, with a Pod and nothing awaited from it. */
async function runWithPod(o: Orchestrator, f: Fixture) {
	const svc = o.get("out");
	const runId = "out-run";
	const { coordinator } = o.hostResources;
	const poolId = `runpod.${reconcilePolicy.accountId}`;
	const waiter = await coordinator.putWaiter({
		requestKey: `admit-${runId}`,
		projectId: svc.projectRef,
		claims: [
			{ poolId, dimension: "burn", amount: reconcileRequest.maxHourlyPrice },
			{ poolId, dimension: "pods", amount: 1 },
		],
	});
	const grant = await coordinator.tryGrant(waiter.id);
	if ("kind" in grant) throw new Error(`held: ${grant.status}`);
	await coordinator.activate(grant, { runId });
	const lease = await o.runpod.putLeaseIntent(
		testIntent(runId, svc.projectRef),
	);
	await o.runpod.command(lease.ref, "provision", { type: "provision" });
	const space = join(f.home, "workspaces", runId);
	await mkdir(join(space, "tree"), { recursive: true });
	await writeFile(
		join(space, "mfw-workspace.json"),
		JSON.stringify({ primaryRoot: f.out.root, work: "untaken" }),
	);
	await svc.registry.create({
		id: runId,
		kind: "task",
		taskId: "MFW-1",
		label: "left out",
		model: "sonnet",
		cwd: join(space, "tree"),
		workspacePath: join(space, "tree"),
		attempt: 1,
		executionTarget: "runpod",
		targetProjectId: svc.projectRef,
		targetLeaseRef: lease.ref,
	});
	return lease.ref;
}

describe("starting without a project", () => {
	test("what was counted of its spending stays; what it spends meanwhile does not count", async () => {
		const f = await fixture();
		const first = await f.start([f.stays, f.out]);
		await spend(first.get("stays").handle.db, 10);
		await spend(first.get("out").handle.db, 40);
		expect(await used(first)).toBeCloseTo(50, 6);
		await first.shutdown();

		const without = await f.start([f.stays]);
		expect(await used(without)).toBeCloseTo(50, 6);
		const theirs = await openProjectDb(join(f.out.root, ".mfw"));
		await spend(theirs.db, 30);
		theirs.close();
		expect(await used(without)).toBeCloseTo(50, 6);
		await without.shutdown();

		// Put back, it counts again, the meanwhile included.
		const again = await f.start([f.stays, f.out]);
		expect(await used(again)).toBeCloseTo(80, 6);
	}, 60_000);

	test("its running Pod is not deleted, even past its limits, and no Pod is rented meanwhile", async () => {
		const f = await fixture();
		const first = await f.start([f.stays, f.out]);
		const ref = await runWithPod(first, f);
		expect(f.provider.pods).toHaveLength(1);
		await first.shutdown();

		const without = await f.start([f.stays]);
		const quietly = (fire: () => Promise<unknown>) => fire().catch(() => {});
		setSystemTime(new Date(Date.now() + PAST_BOTH_LIMITS_MS));
		await quietly(() => without.runpod.reconcile("past the limits"));
		await quietly(() => without.runpod.observe(ref));
		expect(f.provider.deletes).toEqual([]);
		expect(without.runpod.gate.status()).toMatchObject({
			open: false,
			reason: expect.stringContaining("configured but unavailable"),
		});
		// Stopped at RunPod it is kept all the same, though renting opens again:
		// which is why the screen says "while one is running".
		const pod = f.provider.pods[0];
		if (!pod) throw new Error("the Pod is gone");
		pod.desiredStatus = "EXITED";
		await without.runpod.reconcile("stopped");
		expect(f.provider.deletes).toEqual([]);
		expect(f.provider.pods).toHaveLength(1);
		expect(without.runpod.gate.status().open).toBe(true);
	}, 60_000);

	test("with the project there, the same Pod past its limits is deleted", async () => {
		const f = await fixture();
		const first = await f.start([f.stays, f.out]);
		await runWithPod(first, f);
		await first.shutdown();
		const with_ = await f.start([f.stays, f.out]);
		setSystemTime(new Date(Date.now() + PAST_BOTH_LIMITS_MS));
		await with_.runpod.reconcile("past the limit").catch(() => {});
		expect(f.provider.deletes.length).toBeGreaterThan(0);
	}, 60_000);
});
