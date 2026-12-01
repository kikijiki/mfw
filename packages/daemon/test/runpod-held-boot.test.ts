/**
 * The same through a real server: with nothing recorded by the account, what a
 * project's records say of a run keeps its Pod in every state the run can be
 * in, against what used to delete it.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunState } from "@mfw/db/schema";
import { boot } from "../src/boot.ts";
import { git } from "../src/git.ts";
import { silentLogger } from "../src/log.ts";
import { RUNPOD_OWNERSHIP_ENV } from "../src/runpod-ownership.ts";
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

type Orchestrator = Awaited<ReturnType<typeof boot>>;

async function fixture() {
	const provider = new FakeRunPodProvider();
	const home = await mkdtemp(join(tmpdir(), "mfw-held-boot-home-"));
	const root = await mkdtemp(join(tmpdir(), "mfw-held-boot-project-"));
	cleanups.push(async () => {
		await rm(home, { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	});
	await git(["init", "-q", "-b", "main", "."], root);
	// Never configure a repository that is not this fixture's own. The runner
	// names the repository to git, so git answers with its whole path.
	const asked = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
	expect((await git(asked, root)).stdout.trim()).toBe(
		join(await realpath(root), ".git"),
	);
	await git(["config", "user.email", "runpod@test"], root);
	await git(["config", "user.name", "runpod-test"], root);
	await writeFile(join(root, "app.ts"), "export const live = true;\n");
	await git(["add", "-A"], root);
	await git(["commit", "-qm", "init"], root);
	// A project that fails to attach is detached by its entry here.
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({ projects: [{ name: "held", root }] }),
	);
	const start = async () => {
		const started = await boot({
			projects: [{ name: "held", root }],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
			runpod: reconcilePolicy,
			runpodClient: provider,
		});
		cleanups.push(() => started.shutdown());
		return started;
	};
	return { provider, home, root, start };
}

/** A run of the project with a Pod, whose account records no held result. */
async function runWithPod(
	orchestrator: Orchestrator,
	f: Awaited<ReturnType<typeof fixture>>,
	opts: {
		/** The clone's record: the agent was let start and nothing came back. */
		awaited: boolean;
		/** Its folder is not this repository's, as in a copied database. */
		foreign?: boolean;
	},
) {
	const svc = orchestrator.get("held");
	const runId = "held-run";
	const { coordinator } = orchestrator.hostResources;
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
	const lease = await orchestrator.runpod.putLeaseIntent(
		testIntent(runId, svc.projectRef),
	);
	await orchestrator.runpod.command(lease.ref, "provision", {
		type: "provision",
	});
	const space = opts.foreign
		? await mkdtemp(join(tmpdir(), "mfw-held-boot-elsewhere-"))
		: join(f.home, "workspaces", runId);
	if (opts.foreign)
		cleanups.push(() => rm(space, { recursive: true, force: true }));
	const tree = join(space, "tree");
	await mkdir(tree, { recursive: true });
	await writeFile(
		join(space, "mfw-workspace.json"),
		JSON.stringify({
			primaryRoot: opts.foreign ? "/somewhere/else" : f.root,
			work: "untaken",
			...(opts.awaited ? { remoteBefore: null } : {}),
		}),
	);
	await svc.registry.create({
		id: runId,
		kind: "task",
		taskId: "MFW-99",
		label: "held",
		model: "sonnet",
		cwd: tree,
		workspacePath: tree,
		attempt: 1,
		executionTarget: "runpod",
		targetProjectId: svc.projectRef,
		targetLeaseRef: lease.ref,
	});
	return { svc, runId, ref: lease.ref };
}

/** Everything that deleted a Pod without asking what was on it, in turn. */
async function tryToDelete(
	orchestrator: Orchestrator,
	provider: FakeRunPodProvider,
	ref: string,
): Promise<void> {
	const { runpod } = orchestrator;
	const quietly = (fire: () => Promise<unknown>) => fire().catch(() => {});
	setSystemTime(new Date(Date.now() + 31 * 60_000));
	await quietly(() => runpod.reconcile("past the limit"));
	await quietly(() => runpod.observe(ref));
	await quietly(() =>
		runpod.command(ref, "teardown", {
			type: "dispose",
			reason: "run_finalization",
		}),
	);
	const pod = provider.pods[0];
	if (!pod) return;
	pod.desiredStatus = "EXITED";
	await quietly(() => runpod.observe(ref));
	await quietly(() => runpod.reconcile("stopped"));
	await quietly(() =>
		runpod.requestCleanup({
			podId: pod.id,
			reason: "the owner asked",
			actor: "owner",
			confirmed: true,
			expectedOwnershipFingerprint: createHash("sha256")
				.update(pod.env[RUNPOD_OWNERSHIP_ENV] ?? "")
				.digest("hex"),
			expectedObservedAt: 0,
		}),
	);
}

const STATES: RunState[] = [
	"starting",
	"running",
	"ended",
	"finalizing",
	"merging",
	"completed",
	"failed",
	"killed",
	"interrupted",
	"rate_limited",
	"needs_review",
	"finalize_error",
];

describe("a result that may be only on the Pod is known in every run state", () => {
	for (const state of STATES) {
		test(`a run that is ${state}`, async () => {
			const f = await fixture();
			const orchestrator = await f.start();
			const { svc, runId, ref } = await runWithPod(orchestrator, f, {
				awaited: true,
			});
			if (state !== "starting") await svc.registry.transition(runId, state);
			await tryToDelete(orchestrator, f.provider, ref);
			expect(f.provider.deletes).toEqual([]);
			expect(f.provider.pods).toHaveLength(1);
		});
	}

	test("a run that ended unconfirmed, whose record says nothing is awaited", async () => {
		const f = await fixture();
		const orchestrator = await f.start();
		const { svc, runId, ref } = await runWithPod(orchestrator, f, {
			awaited: false,
		});
		await svc.registry.recordTargetLifecycle({
			runId,
			operationId: `${runId}/stop/unconfirmed`,
			phase: "control",
			status: "failed",
			lifecycleState: "unconfirmed",
			targetKind: "runpod",
			targetLeaseRef: ref,
		});
		await svc.registry.transition(runId, "ended");
		await tryToDelete(orchestrator, f.provider, ref);
		expect(f.provider.deletes).toEqual([]);
	});

	test("a run whose folder is another repository's, which the registry withholds", async () => {
		const f = await fixture();
		const orchestrator = await f.start();
		const { svc, runId, ref } = await runWithPod(orchestrator, f, {
			awaited: false,
			foreign: true,
		});
		await svc.registry.transition(runId, "failed");
		expect((await svc.registry.get(runId))?.workspacePath).toBeNull();
		await tryToDelete(orchestrator, f.provider, ref);
		expect(f.provider.deletes).toEqual([]);
		await expect(orchestrator.detach("held")).rejects.toThrow(
			/still only on its RunPod Pod/,
		);
	});

	// "Could not read" is not "there is no such run". Nothing is recorded as
	// held here, so what keeps the Pod from the account's own passes is that
	// distinction alone: with records that can be read, the same passes delete it.
	test.each([
		["cannot be read", true, 0],
		["can be read", false, 1],
	] as const)("the account's passes over a finished run whose records %s", async (_what, unreadable, deletes) => {
		const f = await fixture();
		const orchestrator = await f.start();
		const { svc, runId, ref } = await runWithPod(orchestrator, f, {
			awaited: false,
		});
		await svc.registry.transition(runId, "completed");
		const get = svc.registry.get.bind(svc.registry);
		let reads = 0;
		svc.registry.get = async (id: string) => {
			reads += 1;
			if (unreadable) throw new Error("database is locked");
			return get(id);
		};
		setSystemTime(new Date(Date.now() + 31 * 60_000));
		await orchestrator.runpod.reconcile("a pass").catch(() => {});
		await orchestrator.runpod.observe(ref).catch(() => {});
		await orchestrator.runpod.reconcile("another").catch(() => {});
		svc.registry.get = get;
		expect(reads).toBeGreaterThan(0);
		expect(f.provider.deletes).toHaveLength(deletes);
	});

	test("with nothing awaited, the same sequence deletes the Pod", async () => {
		const f = await fixture();
		const orchestrator = await f.start();
		const { svc, runId, ref } = await runWithPod(orchestrator, f, {
			awaited: false,
		});
		await svc.registry.transition(runId, "completed");
		await tryToDelete(orchestrator, f.provider, ref);
		expect(f.provider.deletes).toHaveLength(1);
	});

	test("shutdown lets the RunPod pass under way finish before any project database closes", async () => {
		const f = await fixture();
		const orchestrator = await f.start();
		const { svc } = await runWithPod(orchestrator, f, { awaited: true });
		await svc.registry.transition("held-run", "running");
		let release = () => {};
		const waiting = new Promise<void>((resolve) => {
			release = resolve;
		});
		const list = f.provider.listPods.bind(f.provider);
		let held = true;
		f.provider.listPods = async () => {
			if (held) await waiting;
			return list();
		};
		const happened: string[] = [];
		const get = svc.registry.get.bind(svc.registry);
		svc.registry.get = async (id: string) => {
			happened.push("read");
			return get(id);
		};
		const close = svc.handle.close.bind(svc.handle);
		svc.handle.close = () => {
			happened.push("closed");
			return close();
		};
		const pass = orchestrator.runpod.reconcile("under way");
		const down = orchestrator.shutdown();
		await Bun.sleep(100);
		held = false;
		release();
		await Promise.allSettled([pass, down]);
		expect(happened).toContain("read");
		expect(happened).toContain("closed");
		expect(happened.lastIndexOf("read")).toBeLessThan(
			happened.indexOf("closed"),
		);
	}, 30_000);

	test("with no desk that opens, the account still says what it is keeping and what to do", async () => {
		const f = await fixture();
		const first = await f.start();
		const { svc, runId, ref } = await runWithPod(first, f, { awaited: true });
		// As a launch records it, before the agent starts.
		await first.runpod.holdResult(ref);
		await svc.registry.transition(runId, "failed");
		await first.shutdown();
		const projectDb = join(f.root, ".mfw", "mfw.db");
		await rm(projectDb, { force: true });
		await rm(`${projectDb}-wal`, { force: true });
		await rm(`${projectDb}-shm`, { force: true });
		await writeFile(projectDb, "not a sqlite database");
		setSystemTime(new Date(Date.now() + 5 * 3_600_000));
		const restarted = await f.start();
		expect(restarted.projects.size).toBe(0);
		const said = (await restarted.runpod.heldPods()).map(
			(held) =>
				`${held.verdict.state} ${held.facts.owner} ${held.facts.limits.join("+")}`,
		);
		expect(said).toEqual(["act not_attached runtime+spend"]);
	});

	// It used to tell the owner of a working agent to delete its Pod.
	test("a refused detach over a working agent's Pod asks only to wait", async () => {
		const f = await fixture();
		const orchestrator = await f.start();
		const { svc, runId, ref } = await runWithPod(orchestrator, f, {
			awaited: true,
		});
		await orchestrator.runpod.holdResult(ref);
		await svc.registry.transition(runId, "running");
		await orchestrator.runpod.reconcile("working");
		const said = await orchestrator.detach("held").then(
			() => "detached",
			(error: Error) => error.message,
		);
		expect(said).toBe(
			"not detached: a run of 'held' has a result that is, as far as mfw knows, still only on its RunPod Pod, and with the project detached mfw could not bring it back. Detach once mfw has the result. mfw takes a Pod as gone once RunPod has not listed it for 10 minutes.",
		);
		expect(f.provider.deletes).toEqual([]);
	});

	// The server hands the desk the account's count: without that it would
	// leave the whole cap to the kept Pods.
	test("the desk's cap note counts the Pods mfw has no record of renting", async () => {
		const f = await fixture();
		const orchestrator = await f.start();
		await runWithPod(orchestrator, f, { awaited: true });
		await orchestrator.runpod.reconcile("kept");
		const [kept] = f.provider.pods;
		if (!kept) throw new Error("no Pod");
		f.provider.pods.push({
			...kept,
			id: "someone-elses",
			env: {},
			costPerHr: 2.8,
			adjustedCostPerHr: 2.8,
		});
		await orchestrator.runpod.reconcile("over");
		const note = (await orchestrator.get("held").inbox.list()).find((item) =>
			item.id.startsWith("host_grant:runpod_cap"),
		);
		expect(note?.detail).toContain(
			"1 Pod that mfw has no record of renting counts toward the caps too.",
		);
		expect(note?.detail).not.toMatch(/would be|within|remov/i);
		expect(f.provider.deletes).toEqual([]);
	});

	test("what the project said once is on the desk, and holds when the project cannot attach", async () => {
		const f = await fixture();
		const first = await f.start();
		const { svc, runId, ref } = await runWithPod(first, f, { awaited: true });
		await svc.registry.transition(runId, "failed");
		await first.runpod.reconcile("once");
		const notes = await first.get("held").inbox.list();
		const note = notes.find((item) =>
			item.id.startsWith("host_grant:pod_held"),
		);
		expect(note?.severity).toBe("critical");
		expect(note?.detail).toContain("mfw has not deleted it");
		expect(note?.detail).toContain("delete it at RunPod");
		expect(note?.detail).toContain("destroys");
		expect(note?.detail).toContain("$0.50 an hour");
		await first.shutdown();

		const projectDb = join(f.root, ".mfw", "mfw.db");
		await rm(projectDb, { force: true });
		await rm(`${projectDb}-wal`, { force: true });
		await rm(`${projectDb}-shm`, { force: true });
		await writeFile(projectDb, "not a sqlite database");
		const restarted = await f.start();
		expect(restarted.projects.size).toBe(0);
		await tryToDelete(restarted, f.provider, ref);
		expect(f.provider.deletes).toEqual([]);
		await expect(restarted.detach("held")).rejects.toThrow(
			/still only on its RunPod Pod/,
		);
		// The owner takes what they need and deletes it at RunPod. mfw takes it
		// as gone once listing after listing has missed it.
		f.provider.pods.splice(0);
		await expect(restarted.detach("held")).rejects.toThrow(
			/not listed it for 10 minutes/,
		);
		setSystemTime(new Date(Date.now() + 5 * 60_000));
		await restarted.runpod.reconcile("still not listed");
		setSystemTime(new Date(Date.now() + 5 * 60_000));
		await restarted.detach("held");
	});
});
