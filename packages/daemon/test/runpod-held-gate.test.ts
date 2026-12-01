/**
 * While a run's result may be only on its RunPod Pod, no path of mfw's deletes
 * that Pod: every trigger of a delete, against every thing mfw can know about
 * the run at that moment. Each trigger also runs once with nothing held, and
 * must then delete, so a row cannot pass by never reaching its delete.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { openProjectDb } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { collectHostNotes } from "../src/host-notes.ts";
import { InboxService } from "../src/inbox.ts";
import { describeCard } from "../src/lead/cards.ts";
import type {
	RunPodAccountService,
	RunPodHeldPod,
	RunPodOwnerResolution,
} from "../src/runpod-account-service.ts";
import { RunPodAccountStore } from "../src/runpod-account-store.ts";
import {
	CAP_HELD,
	CAP_UNLISTED,
	describeCap,
	type HeldFacts,
	judgeHeld,
} from "../src/runpod-held.ts";
import {
	encodeRunPodOwnership,
	makeRunPodOwnership,
	RUNPOD_OWNERSHIP_ENV,
} from "../src/runpod-ownership.ts";
import type { RunPodProjectPolicy } from "../src/runpod-policy.ts";
import { makeTasks } from "./fixtures/board.ts";
import {
	accountFixture,
	FakeRunPodProvider,
	reconcilePolicy,
	testIntent,
	testOwner,
	untrackedPod,
} from "./fixtures/runpod-account.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	setSystemTime();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const MINUTE = 60_000;

const settled: RunPodOwnerResolution = {
	state: "unrecoverable",
	projectName: "project-a",
	reason: "terminal",
};
const running = (holdsResult: boolean): RunPodOwnerResolution => ({
	state: "active",
	projectName: "project-a",
	holdsResult,
});
const finalizing = (holdsResult: boolean): RunPodOwnerResolution => ({
	state: "ended",
	projectName: "project-a",
	holdsResult,
	resumeFinalization: () => {},
});
const unavailable: RunPodOwnerResolution = {
	state: "unavailable",
	projectName: "project-a",
	reason: "project_unavailable",
};
const gone = (
	reason: "run_missing" | "identity_mismatch" | "project_missing",
): RunPodOwnerResolution => ({
	state: "unrecoverable",
	projectName: "project-a",
	reason,
});

interface OwnerCase {
	name: string;
	/** Whether the account itself recorded that the agent was let start. */
	accountHolds: boolean;
	resolution: RunPodOwnerResolution | null;
	/** Nobody holds a result that mfw knows of: it only cannot ask. */
	cannotTell?: true;
}

/** Everything mfw can know of a run while its result may be only on the Pod. */
const OWNER_CASES: OwnerCase[] = [
	// The account recorded it: whatever else is known, or not.
	...(
		[
			["running", running(false)],
			["ended or finalizing", finalizing(false)],
			["settled", settled],
			["its run record gone", gone("run_missing")],
			["its record naming another lease", gone("identity_mismatch")],
			["its project detached", gone("project_missing")],
			["its project unable to attach", unavailable],
			["nothing to ask", null],
		] as const
	).map(([name, resolution]) => ({
		name: `recorded by the account, ${name}`,
		accountHolds: true,
		resolution,
	})),
	// Only the project knows it (an older lease, or the account's record lost).
	...(
		[
			["running", running(true)],
			["ended or finalizing", finalizing(true)],
			[
				"settled, result never recorded",
				{
					state: "holding",
					projectName: "project-a",
					reason: "result_not_recorded",
				},
			],
			[
				"waiting for the owner (another folder's, or unconfirmed)",
				{
					state: "holding",
					projectName: "project-a",
					reason: "waits_for_owner",
				},
			],
			["its project unable to attach, so mfw cannot tell", unavailable],
		] as const
	).map(([name, resolution]) => ({
		name: `known by the project, ${name}`,
		accountHolds: false,
		resolution: resolution as RunPodOwnerResolution,
		...(resolution === unavailable ? { cannotTell: true as const } : {}),
	})),
];

interface Ctx {
	provider: FakeRunPodProvider;
	account: RunPodAccountService;
	home: string;
	ref: string;
	podId: string;
	owner: { current: RunPodOwnerResolution | null };
	projectPolicy: { current: RunPodProjectPolicy | undefined };
}

interface Trigger {
	name: string;
	/** What the control row's project answers, with nothing held. */
	control: RunPodOwnerResolution | null;
	maxSpend?: number;
	/** A Pod the account has no lease for. */
	untracked?: boolean;
	/** The owner's own confirmed click, naming this Pod. */
	byOwner?: boolean;
	fire: (c: Ctx) => Promise<unknown>;
}

const pod = (c: Ctx) => {
	const found = c.provider.pods.find((candidate) => candidate.id === c.podId);
	if (!found) throw new Error("the Pod is not there");
	return found;
};

async function store(c: Ctx): Promise<RunPodAccountStore> {
	const opened = await RunPodAccountStore.open(
		c.home,
		reconcilePolicy.accountId,
	);
	cleanups.push(async () => opened.close());
	return opened;
}

const cleanupByOwner = (c: Ctx) =>
	c.account.requestCleanup({
		podId: c.podId,
		reason: "the owner asked",
		actor: "owner",
		confirmed: true,
		expectedOwnershipFingerprint: createHash("sha256")
			.update(pod(c).env[RUNPOD_OWNERSHIP_ENV] ?? "")
			.digest("hex"),
		expectedObservedAt: 0,
	});

const later = (minutes: number) =>
	setSystemTime(new Date(Date.now() + minutes * MINUTE));

/**
 * `minutes` go by with a look at least every five, as a running server's: a
 * longer step counts for no more than five.
 */
async function lookFor(
	minutes: number,
	look: () => Promise<unknown>,
): Promise<void> {
	for (let left = minutes; left > 0; left -= 5) {
		later(Math.min(5, left));
		await look();
	}
}

const TRIGGERS: Trigger[] = [
	{
		name: "the run's own teardown",
		control: null,
		fire: (c) =>
			c.account.command(c.ref, "teardown", {
				type: "dispose",
				reason: "run_finalization",
			}),
	},
	{
		name: "the owner's confirmed cleanup",
		byOwner: true,
		control: null,
		fire: cleanupByOwner,
	},
	{
		name: "observing a stopped Pod",
		control: null,
		fire: (c) => {
			pod(c).desiredStatus = "EXITED";
			return c.account.observe(c.ref);
		},
	},
	{
		name: "reconciling a stopped Pod",
		control: settled,
		fire: (c) => {
			pod(c).desiredStatus = "EXITED";
			return c.account.reconcile("t");
		},
	},
	{
		name: "observing a Pod its lease calls gone",
		control: null,
		fire: async (c) => {
			await (await store(c)).updateLease(c.ref, { phase: "absent" });
			return c.account.observe(c.ref);
		},
	},
	{
		name: "reconciling a Pod its lease calls failed",
		control: running(false),
		fire: async (c) => {
			await (await store(c)).updateLease(c.ref, { phase: "failed" });
			return c.account.reconcile("t");
		},
	},
	{
		name: "retrying a delete asked for before",
		control: running(false),
		fire: async (c) => {
			await (await store(c)).updateLease(c.ref, { phase: "terminating" });
			return c.account.reconcile("t");
		},
	},
	{
		name: "reconciling a run nobody can recover",
		control: settled,
		fire: (c) => c.account.reconcile("t"),
	},
	{
		name: "observing past the runtime limit",
		control: null,
		fire: (c) => {
			later(31);
			return c.account.observe(c.ref);
		},
	},
	{
		name: "reconciling past the runtime limit",
		control: running(false),
		fire: (c) => {
			later(31);
			return c.account.reconcile("t");
		},
	},
	{
		name: "reconciling past the spend limit",
		control: running(false),
		maxSpend: 0.1,
		fire: (c) => {
			later(20);
			return c.account.reconcile("t");
		},
	},
	{
		name: "a price cap lowered under the lease",
		control: running(false),
		fire: (c) => {
			c.projectPolicy.current = { maxHourlyPrice: 0.2 } as RunPodProjectPolicy;
			return c.account.reconcile("t");
		},
	},
	{
		name: "a Pod not carrying the lease's SSH key",
		control: running(false),
		fire: (c) => {
			pod(c).env.SSH_PUBLIC_KEY = "ssh-ed25519 AAAAsomethingelse";
			return c.account.reconcile("t");
		},
	},
	{
		name: "the account's hourly price cap",
		control: running(false),
		fire: (c) => {
			pod(c).costPerHr = 50;
			pod(c).adjustedCostPerHr = 50;
			return c.account.reconcile("t");
		},
	},
	{
		name: "a price that cannot be trusted",
		control: running(false),
		fire: (c) => {
			pod(c).costPerHr = null;
			pod(c).adjustedCostPerHr = null;
			return c.account.reconcile("t");
		},
	},
	{
		name: "the cleanup queue, for a Pod with no lease",
		control: gone("run_missing"),
		untracked: true,
		fire: async (c) => {
			await c.account.reconcile("t").catch(() => {});
			return c.account.reconcile("t");
		},
	},
	{
		name: "the owner's cleanup of a Pod with no lease",
		byOwner: true,
		control: null,
		untracked: true,
		fire: cleanupByOwner,
	},
];

async function context(trigger: Trigger): Promise<Ctx> {
	const provider = new FakeRunPodProvider();
	const owner: Ctx["owner"] = { current: running(false) };
	const projectPolicy: Ctx["projectPolicy"] = { current: undefined };
	const { account, home } = await accountFixture(provider, {
		resolveOwner: async () => owner.current as unknown as RunPodOwnerResolution,
		projectPolicy: () => projectPolicy.current,
		// No network here: the Pod's host key is what the policy says.
		resolveSshHostKey: async () => reconcilePolicy.sshHostPublicKey as string,
	});
	cleanups.push(async () => {
		await account.stop();
		await rm(home, { recursive: true, force: true });
	});
	if (trigger.untracked) {
		provider.pods.push(untrackedPod("untracked-1", "run-u", "project-a"));
		return {
			provider,
			account,
			home,
			ref: "",
			podId: "untracked-1",
			owner,
			projectPolicy,
		};
	}
	const intent = testIntent("run-1");
	const lease = await account.putLeaseIntent(
		trigger.maxSpend === undefined
			? intent
			: {
					...intent,
					requestedShape: {
						...intent.requestedShape,
						maxSpend: trigger.maxSpend,
					},
				},
	);
	await account.command(lease.ref, "provision", { type: "provision" });
	await account.command(lease.ref, "executing", {
		type: "phase",
		phase: "executing",
	});
	return {
		provider,
		account,
		home,
		ref: lease.ref,
		podId: provider.pods[0]?.id ?? "",
		owner,
		projectPolicy,
	};
}

describe("every delete path against every run state", () => {
	for (const trigger of TRIGGERS) {
		test(`${trigger.name}: deletes when nothing is held`, async () => {
			const c = await context(trigger);
			c.owner.current = trigger.control;
			await trigger.fire(c).catch(() => {});
			expect(c.provider.deletes).toEqual([c.podId]);
		});

		for (const ownerCase of OWNER_CASES) {
			// A Pod with no lease has nothing the account could have recorded
			// the hold under.
			if (trigger.untracked && ownerCase.accountHolds) continue;
			// Where mfw knows of no result and only cannot ask, the owner's own
			// click is theirs to make. Everything automatic waits.
			if (trigger.byOwner && ownerCase.cannotTell) {
				test(`${trigger.name}: goes through, ${ownerCase.name}`, async () => {
					const c = await context(trigger);
					c.owner.current = ownerCase.resolution;
					await trigger.fire(c);
					expect(c.provider.deletes).toEqual([c.podId]);
				});
				continue;
			}
			test(`${trigger.name}: keeps the Pod, ${ownerCase.name}`, async () => {
				const c = await context(trigger);
				if (ownerCase.accountHolds) await c.account.holdResult(c.ref);
				c.owner.current = ownerCase.resolution;
				await trigger.fire(c).catch(() => {});
				await c.account.reconcile("after").catch(() => {});
				expect(c.provider.deletes).toEqual([]);
				expect(c.provider.pods.map((p) => p.id)).toEqual([c.podId]);
			});
		}
	}
});

// The gate would refuse the delete either way; asked for it, the whole pass
// would end there, with the other Pods not looked at.
describe("a held Pod that stopped is kept by the pass, not only refused to it", () => {
	test("the pass goes on to the other Pods, and finishes", async () => {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		const other = await c.account.putLeaseIntent(testIntent("run-2"));
		await c.account.command(other.ref, "provision-2", { type: "provision" });
		const second = c.provider.pods.find((p) => p.id !== c.podId)?.id as string;
		for (const p of c.provider.pods) p.desiredStatus = "EXITED";
		c.owner.current = settled;
		await c.account.reconcile("both stopped");
		expect(c.provider.deletes).toEqual([second]);
		expect(c.provider.pods.map((p) => p.id)).toEqual([c.podId]);
		expect((await c.account.heldPods()).map((held) => held.facts.pod)).toEqual([
			"stopped",
		]);
	});
});

describe("a held Pod over a limit is stopped and collected, then deleted", () => {
	const cases = [
		["observing past the runtime limit", "runtime"],
		["reconciling past the spend limit", "spend"],
		["a price cap lowered under the lease", "policy"],
		["the account's hourly price cap", "policy"],
		["a price that cannot be trusted", "policy"],
	] as const;
	for (const [name, why] of cases) {
		test(`${name}: the run is asked to stop (${why}) and stays reachable`, async () => {
			const trigger = TRIGGERS.find((t) => t.name === name) as Trigger;
			const c = await context(trigger);
			await c.account.holdResult(c.ref);
			expect(await c.account.stopRequested(c.ref)).toBeNull();
			await trigger.fire(c).catch(() => {});
			expect(await c.account.stopRequested(c.ref)).not.toBeNull();
			// The result can still be brought back: the lease is in a phase a
			// collection can use.
			await c.account.command(c.ref, "collecting", {
				type: "phase",
				phase: "collecting",
			});
			expect(await c.account.connection(c.ref)).not.toBeNull();
			await c.account.releaseResult(c.ref, "downloaded");
			expect(await c.account.stopRequested(c.ref)).toBeNull();
			await c.account.command(c.ref, "teardown", {
				type: "dispose",
				reason: "run_finalization",
			});
			expect(c.provider.deletes).toEqual([c.podId]);
		});
	}

	test("the account's Pod count cap asks the newest held run to stop and says caps are not enforced meanwhile", async () => {
		const trigger = TRIGGERS[0] as Trigger;
		const c = await context(trigger);
		await c.account.holdResult(c.ref);
		pod(c).costPerHr = 50;
		pod(c).adjustedCostPerHr = 50;
		await c.account.reconcile("t").catch(() => {});
		expect(c.account.capNotEnforced()).toContain("not being enforced");
		expect(c.account.capNotEnforced()).toContain("result");
		expect(c.account.gate.gate()).not.toBeNull();
		expect(c.provider.deletes).toEqual([]);
	});
});

describe("the hold is durable", () => {
	test("it outlives the process, and a project's word alone is recorded", async () => {
		const trigger = TRIGGERS.find(
			(t) => t.name === "reconciling a run nobody can recover",
		) as Trigger;
		const c = await context(trigger);
		// Only the project says so, once.
		c.owner.current = finalizing(true);
		await c.account.reconcile("t");
		await c.account.stop();
		const restarted = await accountFixture(c.provider, {
			mfwHome: c.home,
			resolveOwner: async () => gone("project_missing"),
		});
		cleanups.push(() => restarted.account.stop());
		await restarted.account.reconcile("t");
		expect(c.provider.deletes).toEqual([]);
	});

	test("only a recorded result ends it", async () => {
		const trigger = TRIGGERS[0] as Trigger;
		const c = await context(trigger);
		await c.account.holdResult(c.ref);
		// The project saying it holds nothing does not take the hold away.
		c.owner.current = settled;
		await c.account.reconcile("t");
		expect(c.provider.deletes).toEqual([]);
		await c.account.releaseResult(c.ref, "downloaded");
		await c.account.reconcile("t");
		expect(c.provider.deletes).toEqual([c.podId]);
	});

	test("an upgrade holds every lease whose agent may have started", async () => {
		const trigger = TRIGGERS[0] as Trigger;
		const c = await context(trigger);
		await c.account.stop();
		const { createClient } = await import("@libsql/client");
		const db = createClient({ url: `file:${c.account.dbPath}` });
		await db.execute("DROP TABLE held_results");
		await db.execute("PRAGMA user_version=8");
		db.close();
		const restarted = await accountFixture(c.provider, {
			mfwHome: c.home,
			resolveOwner: async () => settled,
		});
		cleanups.push(() => restarted.account.stop());
		await restarted.account.reconcile("t");
		expect(c.provider.deletes).toEqual([]);
	});
});

describe("what the owner is told", () => {
	test("a kept Pod: what it costs, its limit, and why it is kept", async () => {
		const trigger = TRIGGERS[0] as Trigger;
		const c = await context(trigger);
		await c.account.holdResult(c.ref);
		// A healthy run's Pod is nothing to tell.
		await c.account.reconcile("t");
		expect(await c.account.heldPods()).toEqual([]);
		c.owner.current = settled;
		later(150);
		await c.account.reconcile("t");
		const [held, ...rest] = await c.account.heldPods();
		expect(rest).toEqual([]);
		expect(held).toMatchObject({
			podId: c.podId,
			projectId: "project-a",
			runId: "run-1",
			facts: { owner: "run_over", pod: "running" },
			verdict: { state: "act", dismissable: false },
			hourlyUsd: 0.5,
			spendLimitUsd: 1,
			runtimeLimitMinutes: 30,
			overSpend: true,
			overRuntime: true,
		});
		expect(held?.spentUsd).toBeCloseTo(1.25, 1);
		expect(c.provider.deletes).toEqual([]);
	});

	// Keeping it is not enough: it is not taken back for work, and it is said.
	test.each([
		"waits_for_owner",
		"result_not_recorded",
	] as const)("a run nobody is about to finish (%s) keeps its Pod as it is, and says so", async (reason) => {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		c.owner.current = {
			state: "holding",
			projectName: "project-a",
			reason,
		};
		const before = (await c.account.readModel(2_000)).audit.length;
		await c.account.reconcile("t");
		const after = (await c.account.readModel(2_000)).audit;
		const made = JSON.stringify(after.slice(0, after.length - before));
		expect(made).toContain("retain_owned_pod");
		expect(made).not.toContain('"decision":"adopt"');
		expect(await c.account.heldPods()).toMatchObject([
			{
				facts: {
					owner: reason === "waits_for_owner" ? "waits_for_owner" : "run_over",
				},
				verdict: { state: "act" },
			},
		]);
	});

	test("a held Pod that vanished at RunPod is said, and not as mfw's delete", async () => {
		const trigger = TRIGGERS[0] as Trigger;
		const c = await context(trigger);
		await c.account.holdResult(c.ref);
		c.provider.pods.splice(0);
		c.owner.current = settled;
		await c.account.reconcile("t");
		await lookFor(10, () => c.account.reconcile("t"));
		expect(await c.account.heldPods()).toMatchObject([
			{ podId: c.podId, verdict: { state: "lost", dismissable: true } },
		]);
		expect(await c.account.deletions(0)).toEqual([]);
	});

	test("every delete outside a run's own teardown is on record to be told", async () => {
		const trigger = TRIGGERS.find(
			(t) => t.name === "reconciling a run nobody can recover",
		) as Trigger;
		const c = await context(trigger);
		c.owner.current = settled;
		await c.account.reconcile("t");
		expect(await c.account.deletions(0)).toMatchObject([
			{ podId: c.podId, why: "terminal", projectId: "project-a" },
		]);
	});

	test("a Pod with no lease that was deleted is told too", async () => {
		const trigger = TRIGGERS.find(
			(t) => t.name === "the cleanup queue, for a Pod with no lease",
		) as Trigger;
		const c = await context(trigger);
		c.owner.current = gone("run_missing");
		await trigger.fire(c).catch(() => {});
		expect(await c.account.deletions(0)).toMatchObject([
			{ podId: c.podId, why: "untracked", projectId: "project-a" },
		]);
	});

	test("a delete to be told is not crowded out by many ordinary teardowns", async () => {
		const trigger = TRIGGERS.find(
			(t) => t.name === "reconciling a run nobody can recover",
		) as Trigger;
		const c = await context(trigger);
		c.owner.current = settled;
		await c.account.reconcile("t");
		const written = await store(c);
		later(1);
		for (let i = 0; i < 120; i++) {
			const operationId = `teardown-${i}`;
			await written.recordOperationIntent({
				operationId,
				leaseRef: c.ref,
				kind: "delete",
				request: { podId: `old-${i}`, reason: "run_finalization" },
			});
			await written.finishOperation(operationId, "completed", { result: {} });
		}
		expect(await c.account.deletions(0)).toMatchObject([
			{ podId: c.podId, why: "terminal" },
		]);
	});

	test("the run's own teardown and the owner's click are not told again", async () => {
		const first = await context(TRIGGERS[0] as Trigger);
		await (TRIGGERS[0] as Trigger).fire(first);
		expect(await first.account.deletions(0)).toEqual([]);
		const second = await context(TRIGGERS[1] as Trigger);
		second.owner.current = null;
		await cleanupByOwner(second);
		expect(second.provider.deletes).toEqual([second.podId]);
		expect(await second.account.deletions(0)).toEqual([]);
	});

	/** The refusal of the owner's own click on a held Pod. */
	async function refusal(owner: RunPodOwnerResolution): Promise<string> {
		const c = await context(TRIGGERS[1] as Trigger);
		c.owner.current = owner;
		await c.account.holdResult(c.ref);
		const refused = await cleanupByOwner(c).then(
			() => null,
			(error: Error & { code?: string }) => error,
		);
		expect(refused?.code).toBe("result_held");
		expect(c.provider.deletes).toEqual([]);
		return refused?.message ?? "";
	}

	// It used to tell the owner of a working agent's Pod to delete it.
	test("a refused cleanup of a healthy run's Pod asks nothing, and never to delete it", async () => {
		const said = await refusal(running(true));
		expect(said).toBe(
			"mfw will not delete this Pod: a run's result may be only on it. Nothing is asked of you: mfw deletes the Pod itself once it has brought the result back.",
		);
	});

	test("a refused cleanup of a stopped run's Pod says what to do, and what that destroys", async () => {
		const said = await refusal(settled);
		expect(said).toStartWith("mfw will not delete this Pod");
		expect(said).toContain("The run has stopped");
		expect(said).toContain("then delete it at RunPod");
		expect(said).toContain("Deleting it destroys");
	});
});

describe("what is said is what is true on the latest look", () => {
	/** A held Pod's notes as short lines, so a failure names no live object. */
	const said = async (c: Ctx) =>
		(await c.account.heldPods()).map(
			(held) => `${held.verdict.state} ${held.facts.owner} ${held.facts.pod}`,
		);
	const healthy = async () => {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		await c.account.reconcile("healthy");
		return c;
	};

	// Each of these once left its reason behind, which then told the owner to
	// delete a healthy running agent's Pod.
	const PASSING: [string, (c: Ctx) => void, (c: Ctx) => void][] = [
		[
			"a project that cannot be attached",
			(c) => {
				c.owner.current = unavailable;
			},
			(c) => {
				c.owner.current = running(false);
			},
		],
		[
			"a project that cannot be read",
			(c) => {
				c.owner.current = { ...unavailable, reason: "records_unreadable" };
			},
			(c) => {
				c.owner.current = running(false);
			},
		],
		[
			"a Pod reported stopped",
			(c) => {
				pod(c).desiredStatus = "EXITED";
			},
			(c) => {
				pod(c).desiredStatus = "RUNNING";
			},
		],
		[
			"a run its record called settled",
			(c) => {
				c.owner.current = settled;
			},
			(c) => {
				c.owner.current = running(false);
			},
		],
		[
			"a price policy lowered and put back",
			(c) => {
				c.projectPolicy.current = {
					maxHourlyPrice: 0.2,
				} as RunPodProjectPolicy;
			},
			(c) => {
				c.projectPolicy.current = undefined;
			},
		],
		[
			"a price over the account's cap, once",
			(c) => {
				pod(c).costPerHr = 1.9;
				pod(c).adjustedCostPerHr = 1.9;
			},
			(c) => {
				pod(c).costPerHr = 0.5;
				pod(c).adjustedCostPerHr = 0.4;
			},
		],
		[
			"one listing that left it out",
			(c) => {
				c.provider.listPods = async () => [];
			},
			(c) => {
				c.provider.listPods = FakeRunPodProvider.prototype.listPods;
			},
		],
	];
	for (const [name, fault, mend] of PASSING) {
		test(`after ${name}, nothing is left of it`, async () => {
			const c = await healthy();
			fault(c);
			await c.account.reconcile("faulty").catch(() => {});
			expect(await said(c)).toHaveLength(1);
			mend(c);
			for (let i = 0; i < 3; i++) await c.account.reconcile("mended");
			expect(await said(c)).toEqual([]);
			expect(await c.account.stopRequested(c.ref)).toBeNull();
			expect(c.provider.deletes).toEqual([]);
		});
	}

	test("a fault is said by what is true during it, before any pass has run", async () => {
		const c = await healthy();
		// The note reads the project as it is asked, not as a pass last saw it.
		c.owner.current = settled;
		expect(await said(c)).toEqual(["act run_over running"]);
		c.owner.current = running(false);
		expect(await said(c)).toEqual([]);
	});

	test("a listing that failed says mfw cannot tell, and clears when one works", async () => {
		const c = await healthy();
		c.provider.listFailure = new Error("RunPod is down");
		await c.account.reconcile("down").catch(() => {});
		expect(await said(c)).toEqual(["unsure working unchecked"]);
		c.provider.listFailure = null;
		await c.account.reconcile("up");
		expect(await said(c)).toEqual([]);
	});

	test("a try at the result that failed is no longer said once the next begins", async () => {
		const c = await healthy();
		c.owner.current = finalizing(false);
		await c.account.noteResultKept(c.ref, "collect_retrying");
		expect(await said(c)).toEqual(["working bringing_back running"]);
		await c.account.command(c.ref, "again", {
			type: "phase",
			phase: "collecting",
		});
		expect(await said(c)).toEqual([]);
		await c.account.noteResultKept(c.ref, "collect_gave_up");
		expect(await said(c)).toEqual(["act bringing_back running"]);
	});

	test("past a limit it is mfw's to work on, then, getting nowhere, the owner's", async () => {
		const c = await healthy();
		later(31);
		await c.account.reconcile("over");
		expect(await said(c)).toEqual(["working working running"]);
		await lookFor(15, () => c.account.reconcile("still over"));
		expect(await said(c)).toEqual(["act working running"]);
		expect(await c.account.stopRequested(c.ref)).toBe("runtime");
	});
});

describe("one listing that misses a held Pod concludes nothing", () => {
	/** With the real key files, so that removing one has its real effect. */
	async function keyed(owner: RunPodOwnerResolution) {
		const provider = new FakeRunPodProvider();
		const answer: Ctx["owner"] = { current: running(false) };
		const { account, home } = await accountFixture(provider, {
			sshKeyBootstrap: undefined,
			resolveOwner: async () => answer.current as RunPodOwnerResolution,
			resolveSshHostKey: async () => reconcilePolicy.sshHostPublicKey as string,
		});
		cleanups.push(async () => {
			await account.stop();
			await rm(home, { recursive: true, force: true });
		});
		const lease = await account.putLeaseIntent(testIntent("blink"));
		await account.command(lease.ref, "provision", { type: "provision" });
		await account.command(lease.ref, "executing", {
			type: "phase",
			phase: "executing",
		});
		await account.holdResult(lease.ref);
		await account.reconcile("first");
		answer.current = owner;
		const connects = () =>
			account.connection(lease.ref).then(
				(c) => (c ? "connects" : "no connection"),
				(e) => `refused: ${(e as Error).message.slice(0, 60)}`,
			);
		const phase = async () =>
			(await account.readModel()).pods.find((p) => p.leaseRef === lease.ref)
				?.phase;
		const states = async () =>
			(await account.heldPods()).map(
				(h) => `${h.verdict.state} ${h.facts.pod}`,
			);
		return { provider, account, ref: lease.ref, connects, phase, states };
	}

	const OWNING: [string, RunPodOwnerResolution][] = [
		["running", running(true)],
		["finishing", finalizing(true)],
		[
			"over, its result never brought back",
			{
				state: "holding",
				projectName: "project-a",
				reason: "result_not_recorded",
			},
		],
	];

	for (const [name, owner] of OWNING) {
		test(`missed once and listed again, with the run ${name}: as it was, and reachable`, async () => {
			const k = await keyed(owner);
			const pods = k.provider.pods.splice(0);
			await k.account.reconcile("blink");
			expect(await k.states()).toEqual(["unsure unlisted"]);
			expect(await k.phase()).toBe("executing");
			k.provider.pods.push(...pods);
			await k.account.reconcile("back");
			expect(await k.connects()).toBe("connects");
			expect((await k.states()).join()).not.toContain("unlisted");
			expect(k.provider.deletes).toEqual([]);
		});

		test(`taken as gone after ten minutes, then listed again, with the run ${name}: taken back`, async () => {
			const k = await keyed(owner);
			const pods = k.provider.pods.splice(0);
			await k.account.reconcile("blink");
			await k.account.observe(k.ref);
			await lookFor(10, () => k.account.reconcile("still gone"));
			expect(await k.states()).toEqual(["lost gone"]);
			expect(await k.phase()).toBe("absent");
			k.provider.pods.push(...pods);
			await k.account.reconcile("back");
			expect(await k.phase()).not.toBe("absent");
			expect(await k.connects()).toBe("connects");
			expect((await k.states()).join()).not.toContain("lost");
			expect(k.provider.deletes).toEqual([]);
		});
	}

	test("nothing else concludes it from one listing either", async () => {
		const k = await keyed(running(true));
		k.provider.pods.splice(0);
		expect((await k.account.observe(k.ref))?.observedShape?.phase).toBe(
			"executing",
		);
		await expect(
			k.account.command(k.ref, "teardown", {
				type: "dispose",
				reason: "run_finalization",
			}),
		).rejects.toMatchObject({ code: "result_held" });
		// Detaching asks the same thing: one listing is not a Pod that is gone.
		expect(await k.account.leaseHasNoPod(k.ref)).toBe(false);
		await lookFor(5, () => k.account.leaseHasNoPod(k.ref));
		later(5);
		expect(await k.account.leaseHasNoPod(k.ref)).toBe(true);
	});

	// A sleeping host or a stopped server: two listings, hours apart, say
	// nothing about the time between them.
	test("a clock that jumps does not make two misses count", async () => {
		const k = await keyed(running(true));
		k.provider.pods.splice(0);
		await k.account.reconcile("blink");
		later(11);
		expect(await k.account.leaseHasNoPod(k.ref)).toBe(false);
		later(10 * 60);
		await k.account.reconcile("still missing");
		expect(await k.phase()).toBe("absent");
	});

	// `connection()` lists the account too: what it sees is a sighting.
	test("a Pod that any listing shows starts the count over, also one for a connection", async () => {
		const k = await keyed(running(true));
		const pods = k.provider.pods.splice(0);
		await k.account.reconcile("blink");
		k.provider.pods.push(...pods);
		later(5);
		await k.account.connection(k.ref);
		k.provider.pods.splice(0);
		later(6);
		expect(await k.account.leaseHasNoPod(k.ref)).toBe(false);
		later(5);
		expect(await k.account.leaseHasNoPod(k.ref)).toBe(false);
		later(5);
		expect(await k.account.leaseHasNoPod(k.ref)).toBe(true);
	});

	test("a Pod seen again starts the ten minutes over", async () => {
		const k = await keyed(running(true));
		const pods = k.provider.pods.splice(0);
		await k.account.reconcile("blink");
		k.provider.pods.push(...pods);
		later(6);
		await k.account.reconcile("back");
		k.provider.pods.splice(0);
		later(6);
		await k.account.reconcile("blink again");
		expect(await k.states()).toEqual(["unsure unlisted"]);
	});
});

describe("a held Pod is told of whatever the configuration says", () => {
	async function heldThen(policy: unknown) {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		await c.account.stop();
		const { account } = await accountFixture(c.provider, {
			mfwHome: c.home,
			policy: policy as never,
		});
		cleanups.push(() => account.stop());
		return { c, account };
	}

	test.each([
		["RunPod turned off", { enabled: false }, "runpod_off"],
		[
			"RunPod turned off, naming no account",
			{ enabled: false, accountId: "another-account" },
			"runpod_off",
		],
		[
			"another RunPod account",
			{ ...reconcilePolicy, accountId: "another-account" },
			"other_account",
		],
	] as const)("%s", async (_name, policy, why) => {
		const { c, account } = await heldThen(policy);
		later(5 * 60);
		const [held, ...rest] = await account.heldPods();
		expect(rest).toEqual([]);
		expect(held?.podId).toBe(c.podId);
		expect(held?.facts.unchecked).toBe(why);
		expect(held?.verdict.state).toBe("act");
		expect(held?.verdict.todo).toContain("destroys");
		expect(held?.overSpend).toBe(true);
		expect(c.provider.deletes).toEqual([]);
	});

	test("with nothing held, a configuration without RunPod makes no files", async () => {
		const provider = new FakeRunPodProvider();
		const { account, home } = await accountFixture(provider, {
			policy: { enabled: false } as never,
		});
		cleanups.push(async () => {
			await account.stop();
			await rm(home, { recursive: true, force: true });
		});
		expect(await account.heldPods()).toEqual([]);
		expect(existsSync(join(home, "runpod"))).toBe(false);
	});
});

// A held Pod's clocks are this server's own: what was true while mfw was off,
// or before it looked, is not time it had to act in.
describe("the owner is asked from what this server has seen and tried", () => {
	const first = async (c: Ctx) => {
		const [held] = await c.account.heldPods();
		return held
			? {
					state: held.verdict.state,
					nowhere: /got nowhere/.test(held.verdict.now),
					limits: held.facts.limits.join("+"),
				}
			: null;
	};

	test("after hours off, a Pod far past its limit is not said to have defeated mfw", async () => {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		later(9 * 60);
		expect(await first(c)).toMatchObject({ state: "working", nowhere: false });
		// mfw then asks, and goes on getting nowhere.
		expect(await c.account.stopRequested(c.ref)).not.toBeNull();
		await lookFor(16, () => c.account.stopRequested(c.ref));
		expect(await first(c)).toMatchObject({ state: "act", nowhere: true });
	});

	test("watched that long and never able to ask, it asks the owner and claims no try", async () => {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		later(61);
		await c.account.reconcile("sees it past its limit");
		await lookFor(16, () => c.account.reconcile("still sees it"));
		expect(await first(c)).toMatchObject({ state: "act", nowhere: false });
	});

	/** Another Pod whose ownership record cannot be read: every pass stops there. */
	const malformed = (c: Ctx) =>
		c.provider.pods.push({
			...pod(c),
			id: "malformed",
			env: { [RUNPOD_OWNERSHIP_ENV]: "garbage" },
		});

	test.each([
		[
			"a policy that no longer allows it",
			"policy",
			async (c: Ctx) => {
				c.projectPolicy.current = {
					allowedImages: ["other/image:9"],
				} as unknown as RunPodProjectPolicy;
				malformed(c);
			},
		],
		[
			"a cap",
			"caps",
			async (c: Ctx) => {
				pod(c).costPerHr = 50;
				pod(c).adjustedCostPerHr = 50;
				// One whole pass asks for it; every later one stops at the other Pod.
				await c.account.reconcile("over the cap");
				malformed(c);
			},
		],
	] as const)("past %s, it asks the owner though another record stops every pass", async (_what, limit, arrange) => {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		await c.account.reconcile("good");
		await arrange(c);
		// Nothing reads the list in between: the passes alone start the clock.
		for (const minutes of [1, 5, 5, 5]) {
			later(minutes);
			await c.account.reconcile("stops early").catch(() => {});
		}
		const said = await first(c);
		expect(said?.limits).toContain(limit);
		expect(said?.state).toBe("act");
	});
});

// How long a Pod has been watched past a limit is on record, so no number of
// restarts starts it over. What mfw says it has asked is this server's alone.
describe("the watched time outlives the server, and no clock jump adds to it", () => {
	async function heldPast(minutes = 31): Promise<Ctx> {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		later(minutes);
		return c;
	}

	/** The server stops, and another starts over the same records. */
	async function restart(c: Ctx): Promise<void> {
		await c.account.stop();
		const { account } = await accountFixture(c.provider, {
			mfwHome: c.home,
			resolveOwner: async () =>
				c.owner.current as unknown as RunPodOwnerResolution,
			projectPolicy: () => c.projectPolicy.current,
			resolveSshHostKey: async () => reconcilePolicy.sshHostPublicKey as string,
		});
		cleanups.push(() => account.stop());
		c.account = account;
	}

	const read = async (c: Ctx) => {
		const [held] = await c.account.heldPods();
		return held as RunPodHeldPod;
	};
	const watched = async (c: Ctx) =>
		(await (await store(c)).openHolds())[0]?.watched ?? null;
	const pass = (c: Ctx) => c.account.reconcile("periodic");

	test("restarted every 14 minutes, it still ends by asking the owner", async () => {
		const c = await heldPast();
		const states: string[] = [];
		for (let life = 0; life < 3; life++) {
			await restart(c);
			await pass(c);
			await lookFor(13, () => pass(c));
			states.push((await read(c)).verdict.state);
			later(1);
		}
		expect(states).toEqual(["working", "act", "act"]);
	});

	test("after a restart, one long past its limit does not go back to asking nothing", async () => {
		const c = await heldPast();
		await pass(c);
		await lookFor(20, () => pass(c));
		expect((await read(c)).verdict.state).toBe("act");
		await restart(c);
		// Before this server has listed anything, and after.
		expect((await read(c)).verdict.state).toBe("act");
		await pass(c);
		const said = await read(c);
		expect(said.verdict.state).toBe("act");
		expect(said.verdict.now).not.toContain("got nowhere");
	});

	test("hours with the server off add five minutes and no more", async () => {
		const c = await heldPast();
		await pass(c);
		await lookFor(5, () => pass(c));
		await c.account.stop();
		later(10 * 60);
		await restart(c);
		await pass(c);
		await lookFor(4, () => pass(c));
		expect((await read(c)).verdict.state).toBe("working");
		later(1);
		await pass(c);
		expect((await read(c)).verdict.state).toBe("act");
	});

	test("a clock set back adds nothing, and takes nothing away", async () => {
		const c = await heldPast();
		await pass(c);
		await lookFor(10, () => pass(c));
		const before = (await watched(c))?.coveredMs ?? 0;
		later(-5);
		await pass(c);
		expect((await watched(c))?.coveredMs).toBe(before);
		await lookFor(5, () => pass(c));
		expect((await watched(c))?.coveredMs).toBe(before + 5 * MINUTE);
	});

	test("one request and a clock that jumps ten hours is not ten hours of asking", async () => {
		const c = await heldPast();
		await pass(c);
		await c.account.stopRequested(c.ref);
		later(10 * 60);
		// Nothing was asked in between: reading shows no asking at all.
		expect((await read(c)).facts.askedForMs).toBe(0);
		await c.account.stopRequested(c.ref);
		const said = await read(c);
		expect(said.facts.askedForMs).toBe(5 * MINUTE);
		expect(said.verdict.now).not.toContain("has been asking");
	});

	test("asked again and again, it says for how long it asked, and no longer", async () => {
		const c = await heldPast();
		await pass(c);
		await c.account.stopRequested(c.ref);
		await lookFor(20, () => c.account.stopRequested(c.ref));
		const said = await read(c);
		expect(said.facts.askedForMs).toBe(20 * MINUTE);
		expect(said.verdict.now).toContain(
			"mfw has been asking its run to stop for 20 minutes",
		);
		// The requests end. Time passing is not more asking.
		later(4);
		expect((await read(c)).facts.askedForMs).toBe(20 * MINUTE);
	});

	test("what an earlier server asked is not said of this one", async () => {
		const c = await heldPast();
		await pass(c);
		await lookFor(20, () => c.account.stopRequested(c.ref));
		await restart(c);
		await pass(c);
		const said = await read(c);
		expect(said.verdict.state).toBe("act");
		expect(said.facts.askedForMs).toBeNull();
		expect(said.verdict.now).not.toContain("has been asking");
	});

	/** A held Pod past nothing of its own, asked to stop by the account's cap. */
	async function heldOverCapAlone(): Promise<Ctx> {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		c.provider.pods.push({
			...pod(c),
			id: "someone-elses",
			env: {},
			costPerHr: 5,
			adjustedCostPerHr: 5,
		});
		return c;
	}

	test("one past a cap alone keeps its watched time over a restart", async () => {
		const c = await heldOverCapAlone();
		await pass(c);
		await lookFor(10, () => pass(c));
		await restart(c);
		// Before this server's first pass it does not know the cap asks: that
		// is no reason to forget how long it has.
		await c.account.heldPods();
		await c.account.stopRequested(c.ref);
		await pass(c);
		await lookFor(5, () => pass(c));
		const said = await read(c);
		expect(said.facts.limits).toEqual(["caps"]);
		expect(said.verdict.state).toBe("act");
	});

	test("a pass that could not judge the caps forgets nothing", async () => {
		const c = await heldOverCapAlone();
		await pass(c);
		await lookFor(10, () => pass(c));
		expect((await read(c)).facts.limits).toEqual(["caps"]);
		// A cleanup that fails: that pass sets the caps aside.
		c.provider.pods.push(untrackedPod("untracked-9", "run-u", "project-a"));
		c.provider.deleteFailures = 100;
		c.owner.current = running(false);
		await pass(c).catch(() => {});
		await pass(c).catch(() => {});
		// Those passes did set the caps aside.
		expect((await c.account.heldPods())[0]?.facts.limits ?? []).toEqual([]);
		expect((await watched(c))?.coveredMs).toBeGreaterThanOrEqual(10 * MINUTE);
	});

	test("once it is past nothing, the watched time is forgotten", async () => {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		c.projectPolicy.current = {
			allowedImages: ["other/image:9"],
		} as unknown as RunPodProjectPolicy;
		await pass(c);
		await lookFor(10, () => pass(c));
		expect(await watched(c)).not.toBeNull();
		c.projectPolicy.current = undefined;
		await pass(c);
		expect(await watched(c)).toBeNull();
	});

	test("with passes an hour apart, the watched time still grows", async () => {
		const provider = new FakeRunPodProvider();
		const { account, home } = await accountFixture(provider, {
			policy: { ...reconcilePolicy, reconcileIntervalMs: 3_600_000 },
			resolveOwner: async () => running(true),
			watchBeatMs: 10,
		});
		cleanups.push(async () => {
			await account.stop();
			await rm(home, { recursive: true, force: true });
		});
		await account.start();
		const lease = await account.putLeaseIntent(testIntent("run-1"));
		await account.command(lease.ref, "provision", { type: "provision" });
		await account.holdResult(lease.ref);
		later(31);
		await lookFor(20, () => Bun.sleep(60));
		const opened = await RunPodAccountStore.open(
			home,
			reconcilePolicy.accountId,
		);
		cleanups.push(async () => opened.close());
		expect(
			(await opened.openHolds())[0]?.watched?.coveredMs,
		).toBeGreaterThanOrEqual(15 * MINUTE);
	});

	// fed47962c kept the time, and not which taking of the hold it was for.
	test("a database written by fed47962c opens, with its holds, and counts again", async () => {
		const c = await heldPast();
		await pass(c);
		await lookFor(10, () => pass(c));
		await c.account.stop();
		const db = createClient({ url: `file:${c.account.dbPath}` });
		await db.execute("ALTER TABLE held_results DROP COLUMN over_watched_of");
		const old = await db.execute(
			"SELECT over_seen_at, over_watched_ms FROM held_results",
		);
		db.close();
		expect(Number(old.rows[0]?.over_watched_ms)).toBe(10 * MINUTE);
		await restart(c);
		const holds = await (await store(c)).openHolds();
		expect(holds.map((hold) => [hold.leaseRef, hold.watched])).toEqual([
			[c.ref, null],
		]);
		await pass(c);
		await lookFor(5, () => pass(c));
		expect((await watched(c))?.coveredMs).toBe(5 * MINUTE);
	});

	test("a database from before the time was kept opens, with its holds", async () => {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		await c.account.stop();
		const db = createClient({ url: `file:${c.account.dbPath}` });
		await db.execute("ALTER TABLE held_results DROP COLUMN over_seen_at");
		await db.execute("ALTER TABLE held_results DROP COLUMN over_watched_ms");
		db.close();
		await restart(c);
		const holds = await (await store(c)).openHolds();
		expect(holds.map((hold) => [hold.leaseRef, hold.watched])).toEqual([
			[c.ref, null],
		]);
	});
});

// A listing that leaves a held Pod out proves nothing: it may be billing.
describe("a held Pod the latest listing left out is not free", () => {
	async function held(): Promise<Ctx> {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		await c.account.reconcile("listed");
		return c;
	}
	const view = async (c: Ctx) => {
		const model = await c.account.readModel();
		return {
			row: model.pods.find((p) => p.podId === c.podId),
			totals: model.costs.providerInfrastructure,
		};
	};
	/** The Pod is left out of listings from here on. */
	async function unlist(c: Ctx) {
		c.provider.pods.splice(
			c.provider.pods.findIndex((p) => p.id === c.podId),
			1,
		);
		await c.account.reconcile("left out");
	}

	test("listed, it is priced as listed", async () => {
		const c = await held();
		const { row, totals } = await view(c);
		expect(row).toMatchObject({ priceBasis: "listing", hourlyBurn: 0.5 });
		expect(totals).toMatchObject({ hourlyBurn: 0.5, lastListedPods: 0 });
	});

	test("left out, it shows its last listed price, marked, and counts at it", async () => {
		const c = await held();
		await unlist(c);
		later(30);
		const { row, totals } = await view(c);
		expect(row).toMatchObject({
			priceBasis: "last_listed",
			costPerHr: 0.5,
			hourlyBurn: 0.5,
		});
		// It may have run all along.
		expect(row?.estimatedInfrastructureCost).toBeGreaterThanOrEqual(0.25);
		expect(totals).toMatchObject({
			costPerHr: 0.5,
			// mfw keeps no adjusted price to go by.
			adjustedCostPerHr: null,
			hourlyBurn: 0.5,
			lastListedPods: 1,
		});
	});

	test("taken as gone, it shows what it was, and leaves the hourly total", async () => {
		const c = await held();
		await unlist(c);
		await lookFor(10, () => c.account.reconcile("still left out"));
		const { row, totals } = await view(c);
		expect(row).toMatchObject({
			priceBasis: "gone",
			costPerHr: 0.5,
			hourlyBurn: 0.5,
		});
		expect(totals).toMatchObject({ hourlyBurn: 0, lastListedPods: 0 });
	});

	test("with no price ever listed, it is unknown, and so is the total", async () => {
		const c = await held();
		pod(c).costPerHr = null;
		pod(c).adjustedCostPerHr = null;
		await c.account.reconcile("no price").catch(() => {});
		await unlist(c);
		const { row, totals } = await view(c);
		expect(row?.priceBasis).toBe("last_listed");
		expect(row?.hourlyBurn).toBeNull();
		expect(row?.costPerHr).toBeNull();
		expect(row?.estimatedInfrastructureCost).toBeNull();
		expect(totals.hourlyBurn).toBeNull();
		expect(totals.estimatedCost).toBeNull();
	});

	test("with RunPod turned off, the totals are unknown while a Pod is held", async () => {
		const c = await held();
		await c.account.stop();
		const { account } = await accountFixture(c.provider, {
			mfwHome: c.home,
			policy: { enabled: false } as never,
		});
		cleanups.push(() => account.stop());
		const totals = async () =>
			(await account.readModel()).costs.providerInfrastructure;
		expect(await totals()).toMatchObject({
			costPerHr: null,
			adjustedCostPerHr: null,
			hourlyBurn: null,
			estimatedCost: null,
		});
	});

	/** Another run asks for a Pod. Its own price may be up to `$1` an hour. */
	async function rent(c: Ctx, run = "run-2") {
		const other = await c.account.putLeaseIntent(testIntent(run));
		return c.account.command(other.ref, `provision-${run}`, {
			type: "provision",
		});
	}
	/** The held Pod, listed once at a price near the cap of $3, then left out. */
	async function unlistedDear(c: Ctx) {
		pod(c).costPerHr = 2.5;
		pod(c).adjustedCostPerHr = 2.5;
		await c.account.reconcile("dear");
		await unlist(c);
	}

	test("no Pod is rented as though it cost nothing", async () => {
		const c = await held();
		await unlistedDear(c);
		await expect(rent(c)).rejects.toMatchObject({ code: "aggregate_burn_cap" });
		expect(c.provider.creates).toBe(1);
	});

	test("nor as though it were not there, under a cap on the number of Pods", async () => {
		const provider = new FakeRunPodProvider();
		const { account, home } = await accountFixture(provider, {
			policy: { ...reconcilePolicy, maxConcurrentPods: 1 },
			resolveOwner: async () => running(true),
		});
		cleanups.push(async () => {
			await account.stop();
			await rm(home, { recursive: true, force: true });
		});
		const first = await account.putLeaseIntent(testIntent("run-1"));
		await account.command(first.ref, "provision", { type: "provision" });
		await account.holdResult(first.ref);
		provider.pods.splice(0);
		await account.reconcile("left out");
		const second = await account.putLeaseIntent(testIntent("run-2"));
		const ask = () =>
			account.command(second.ref, "provision-2", { type: "provision" });
		await expect(ask()).rejects.toMatchObject({ code: "concurrency_cap" });
		// Taken as gone, it counts no longer.
		await lookFor(10, () => account.reconcile("still left out"));
		await ask();
		expect(provider.creates).toBe(2);
	});

	test("over a cap only with it counted: dispatch closes, and no other Pod goes", async () => {
		const c = await held();
		// A second Pod of mfw's own, with no result on it: one it may delete.
		await rent(c);
		await unlist(c);
		expect(c.account.capNotEnforced()).toBeNull();
		const lease = (await (await store(c)).listLeases()).find(
			(l) => l.ref === c.ref,
		);
		expect(lease?.phase).not.toBe("absent");
		await (await store(c)).updateLease(c.ref, { observedHourlyPrice: 2.8 });
		await c.account.reconcile("over with it");
		expect(c.account.capNotEnforced()).toBe(CAP_UNLISTED);
		expect(c.account.gate.status().open).toBe(false);
		expect(c.provider.deletes).toEqual([]);
		const said = describeCap(CAP_UNLISTED);
		expect(said.asks).toBe(false);
	});
});

// What a cap note may say of the Pods mfw has no record of renting: how many
// the latest listing counts, and nothing about what removing any would do. A
// claim that it would be enough sends the owner to destroy something, and
// listings, prices and records cannot make it certain.
describe("what the cap note says of Pods mfw has no record of renting", () => {
	type Policy = Partial<typeof reconcilePolicy>;
	type Owner = (project: string) => RunPodOwnerResolution;

	/** Two held runs, rented under the usual caps. */
	async function twoHeld(second = "project-a", owner?: Owner) {
		const provider = new FakeRunPodProvider();
		const answer: { current: Owner } = {
			current: owner ?? (() => running(false)),
		};
		const options = {
			resolveOwner: async (record: { project: string }) =>
				answer.current(record.project),
		};
		const first = await accountFixture(provider, options);
		let account = first.account;
		const home = first.home;
		cleanups.push(async () => {
			await account.stop();
			await rm(home, { recursive: true, force: true });
		});
		const refs: string[] = [];
		for (const [run, project] of [
			["run-1", "project-a"],
			["run-2", second],
		] as const) {
			const lease = await account.putLeaseIntent(testIntent(run, project));
			await account.command(lease.ref, `provision-${run}`, {
				type: "provision",
			});
			await account.holdResult(lease.ref);
			refs.push(lease.ref);
		}
		await account.reconcile("both listed");
		const [kept, other] = provider.pods.slice() as [
			(typeof provider.pods)[number],
			(typeof provider.pods)[number],
		];
		return {
			provider,
			answer,
			refs,
			kept,
			other,
			get account() {
				return account;
			},
			/** The caps as the owner then sets them. */
			async caps(policy: Policy) {
				await account.stop();
				account = (
					await accountFixture(provider, {
						...options,
						mfwHome: home,
						policy: { ...reconcilePolicy, ...policy },
					})
				).account;
			},
			/** A Pod of someone else's, at this price. */
			stranger(price: number, id = "someone-elses") {
				provider.pods.push({
					...kept,
					id,
					env: {},
					costPerHr: price,
					adjustedCostPerHr: price,
				});
			},
			/** Left out of listings from here on. */
			unlist(pod: { id: string }) {
				provider.pods = provider.pods.filter((p) => p.id !== pod.id);
			},
			pass: () => account.reconcile("pass").catch(() => {}),
			store: async () => {
				const opened = await RunPodAccountStore.open(
					home,
					reconcilePolicy.accountId,
				);
				cleanups.push(async () => opened.close());
				return opened;
			},
		};
	}
	type World = Awaited<ReturnType<typeof twoHeld>>;

	/** The sentence of the owner's cap note, or none. */
	async function capSentence(w: World): Promise<string> {
		const account = w.account;
		const notes = await collectHostNotes({
			binding: { id: "p", root: "/p" } as never,
			leases: [],
			unownedPods: async () => [],
			capProblem: () => account.capNotEnforced(),
			unrentedPods: () => account.unrentedListed(),
		});
		return notes.find((n) => n.what === "runpod_cap")?.sentence ?? "";
	}

	const ONE =
		"As of RunPod's latest listing, 1 Pod that mfw has no record of renting counts toward the caps too.";
	/** Anything that says or implies what removing a Pod would do. */
	const PROMISES = /would|within|enough|bring|meet|remov|did not rent/i;

	/** Over $1.20 an hour, with a stranger's $0.50 beside $1.00 of mfw's. */
	async function overWithAStranger(): Promise<World> {
		const w = await twoHeld();
		await w.caps({ maxAggregateHourlyPrice: 1.2 });
		w.stranger(0.5);
		await w.pass();
		expect(w.account.capNotEnforced()).toBe(CAP_HELD);
		return w;
	}

	test("it counts one, and says nothing of removing it", async () => {
		const w = await overWithAStranger();
		const sentence = await capSentence(w);
		expect(sentence).toContain(ONE);
		expect(sentence).not.toMatch(PROMISES);
	});

	test("it counts two", async () => {
		const w = await twoHeld();
		w.stranger(1.5, "someone-elses");
		w.stranger(1.5, "someone-elses-too");
		await w.pass();
		const sentence = await capSentence(w);
		expect(sentence).toContain(
			"2 Pods that mfw has no record of renting count toward the caps too.",
		);
		expect(sentence).not.toMatch(PROMISES);
	});

	test.each<[string, (w: World) => Promise<void>]>([
		[
			"one carrying mfw's mark, of another account of its",
			async (w) => {
				(w.provider.pods.at(-1) as { env: Record<string, string> }).env = {
					[RUNPOD_OWNERSHIP_ENV]: encodeRunPodOwnership(
						makeRunPodOwnership(
							reconcilePolicy.ownershipNamespace,
							"another-account",
							testOwner("run-x", "project-a"),
							"create-x",
							randomUUID(),
						),
					),
				};
			},
		],
		[
			"one a lease names, listed without mfw's mark",
			async (w) => {
				const lease = await w.account.putLeaseIntent(testIntent("run-3"));
				await (await w.store()).updateLease(lease.ref, {
					phase: "provisioning",
					providerPodId: "someone-elses",
				});
			},
		],
		[
			"one held for a result, with no lease",
			async (w) => {
				await (await w.store()).holdResult({
					subject: "pod:someone-elses",
					leaseRef: null,
					ownerKey: "project-a/run-x/1",
					projectId: "project-a",
					projectName: "project-a",
					runId: "run-x",
				});
			},
		],
		[
			"one on a cleanup record",
			async (w) => {
				const store = await w.store();
				await store.enqueueCleanup({
					podId: "someone-elses",
					pod: w.provider.pods.at(-1) as never,
					ownershipEncoded: "a-record",
					projectId: "project-a",
					runId: "run-x",
					taskId: null,
					attempt: 1,
					ownerKey: "project-a/run-x/1",
				});
			},
		],
	])("it does not count %s", async (_what, arrange) => {
		const w = await overWithAStranger();
		await arrange(w);
		expect(await capSentence(w)).not.toContain("no record of renting");
	});

	test("it is as of the latest listing, with no pass in between", async () => {
		const w = await overWithAStranger();
		w.unlist({ id: "someone-elses" });
		await w.account.podPresent(w.kept.id);
		expect(await capSentence(w)).not.toContain("no record of renting");
		w.stranger(0.5);
		await w.account.podPresent(w.kept.id);
		expect(await capSentence(w)).toContain(ONE);
	});

	test("after a listing that failed it counts nothing", async () => {
		const w = await overWithAStranger();
		w.provider.listFailure = new Error("RunPod did not answer");
		await w.pass();
		expect(await capSentence(w)).not.toContain("no record of renting");
	});

	test("the count is no part of the reason saved for closing dispatch", async () => {
		const w = await overWithAStranger();
		expect(w.account.gate.status().open).toBe(false);
		expect(w.account.gate.status().reason).not.toMatch(
			/no record of renting|did not rent/,
		);
	});

	// The two ways a claim was last shown falsely, and every mix of caps,
	// prices and what the listing shows.
	test("no cap note ever says what removing a Pod would do", async () => {
		const promised: string[] = [];
		const look = async (w: World, what: string) => {
			const sentence = await capSentence(w);
			const reason = w.account.gate.status().reason ?? "";
			for (const text of [sentence, reason])
				if (/would be|within (its|their|the) |enough|did not rent/i.test(text))
					promised.push(`${what}: ${text}`);
		};
		// A Pod with no hold, its project unavailable, left out of one listing.
		const a = await twoHeld("project-b");
		const records = await a.store();
		await records.releaseResult(a.refs[1] as string, "project-b/run-2/1", "t");
		a.answer.current = (project) =>
			project === "project-b" ? unavailable : running(false);
		await a.caps({ maxConcurrentPods: 1 });
		a.stranger(0.1);
		a.unlist(a.other);
		await a.pass();
		await look(a, "left out, no hold, project unavailable");
		// A held Pod mfw only keeps, dearer since it was taken, then left out.
		const b = await twoHeld();
		await b.caps({ maxAggregateHourlyPrice: 1.2 });
		b.answer.current = () => ({
			state: "holding",
			projectName: "project-a",
			reason: "result_not_recorded",
		});
		b.other.costPerHr = 0.9;
		await b.pass();
		b.unlist(b.other);
		b.stranger(0.8);
		await b.pass();
		await look(b, "dearer while only kept, then left out");
		for (const maxConcurrentPods of [1, 2, 3])
			for (const maxAggregateHourlyPrice of [0.75, 1.2, 3])
				for (const price of [0.4, 2.5])
					for (const second of ["listed", "left out", "unpriced"] as const) {
						const w = await twoHeld();
						await w.caps({ maxConcurrentPods, maxAggregateHourlyPrice });
						w.stranger(price);
						if (second === "left out") w.unlist(w.other);
						if (second === "unpriced") {
							w.other.costPerHr = null;
							w.other.adjustedCostPerHr = null;
						}
						await w.pass();
						await look(
							w,
							`${maxConcurrentPods} Pods, $${maxAggregateHourlyPrice}, stranger $${price}, ${second}`,
						);
					}
		expect(promised.slice(0, 4)).toEqual([]);
		expect(promised.length).toBe(0);
	}, 60_000);
});

// The page calls it the last listed price, and the caps count a Pod a listing
// leaves out at it: so every listing that shows a Pod saves what it showed, also
// one on a path that only keeps the Pod.
describe("the last listed price is the latest a listing showed", () => {
	/** A held Pod, listed at $0.50. */
	async function listedAt50(): Promise<Ctx> {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		await c.account.reconcile("listed at 0.50");
		return c;
	}
	const price = (c: Ctx, usd: number | null) => {
		pod(c).costPerHr = usd;
		pod(c).adjustedCostPerHr = usd;
	};
	/** The Pod is left out of a listing, and what is then said of its price. */
	async function afterLeftOut(c: Ctx) {
		const shown = pod(c);
		c.provider.pods = c.provider.pods.filter((p) => p !== shown);
		await c.account.podPresent(c.podId);
		const model = await c.account.readModel();
		const row = model.pods.find((p) => p.podId === c.podId);
		return {
			basis: row?.priceBasis,
			row: row?.costPerHr,
			held: (await c.account.heldPods()).find((p) => p.podId === c.podId)
				?.hourlyUsd,
		};
	}
	const pass = (c: Ctx) => c.account.reconcile("pass").catch(() => {});

	const PATHS: [string, (c: Ctx) => Promise<unknown>][] = [
		[
			"of a run that is over, which mfw only keeps",
			(c) => {
				c.owner.current = {
					state: "holding",
					projectName: "project-a",
					reason: "result_not_recorded",
				};
				return pass(c);
			},
		],
		[
			"of a project that cannot be loaded",
			(c) => {
				c.owner.current = unavailable;
				return pass(c);
			},
		],
		[
			"of a Pod RunPod reports stopped",
			(c) => {
				pod(c).desiredStatus = "EXITED";
				return pass(c);
			},
		],
		[
			"of a record that names no repository",
			async (c) => {
				await c.account.stop();
				const { account } = await accountFixture(c.provider, {
					mfwHome: c.home,
					isBoundOwner: () => false,
					resolveOwner: async () => running(false),
				});
				cleanups.push(() => account.stop());
				c.account = account;
				return pass(c);
			},
		],
		[
			"in a pass that stops early over another record",
			(c) => {
				c.provider.pods.push({
					...pod(c),
					id: "malformed",
					env: { [RUNPOD_OWNERSHIP_ENV]: "garbage" },
				});
				return pass(c);
			},
		],
		["in a listing no pass made", (c) => c.account.podPresent(c.podId)],
	];

	test.each(PATHS)("%s", async (_what, look) => {
		const c = await listedAt50();
		price(c, 0.9);
		await look(c);
		expect(await afterLeftOut(c)).toEqual({
			basis: "last_listed",
			row: 0.9,
			held: 0.9,
		});
	});

	test("a listing that showed no price leaves it unknown", async () => {
		const c = await listedAt50();
		c.owner.current = {
			state: "holding",
			projectName: "project-a",
			reason: "result_not_recorded",
		};
		price(c, null);
		await pass(c);
		expect(await afterLeftOut(c)).toEqual({
			basis: "last_listed",
			row: null,
			held: null,
		});
	});

	test("of a Pod with no lease, on its cleanup record", async () => {
		const c = await context({
			...(TRIGGERS[0] as Trigger),
			untracked: true,
		});
		// Queued for removal, which RunPod does not carry out; then found to
		// hold a result, and only kept.
		c.provider.retainDeletes = true;
		c.owner.current = gone("run_missing");
		await pass(c);
		c.owner.current = running(true);
		await pass(c);
		price(c, 0.9);
		await pass(c);
		const shown = pod(c);
		c.provider.pods = c.provider.pods.filter((p) => p !== shown);
		await c.account.podPresent(c.podId);
		const row = (await c.account.readModel()).pods.find(
			(p) => p.podId === c.podId,
		);
		expect(row?.costPerHr).toBe(0.9);
	});

	test("the caps count it at that price", async () => {
		const c = await listedAt50();
		const second = await c.account.putLeaseIntent(testIntent("run-2"));
		await c.account.command(second.ref, "provision-2", { type: "provision" });
		await c.account.holdResult(second.ref);
		await c.account.stop();
		const { account } = await accountFixture(c.provider, {
			mfwHome: c.home,
			policy: { ...reconcilePolicy, maxAggregateHourlyPrice: 1.2 },
			resolveOwner: async () => ({
				state: "holding",
				projectName: "project-a",
				reason: "result_not_recorded",
			}),
		});
		cleanups.push(() => account.stop());
		c.account = account;
		const dear = c.provider.pods[1] as (typeof c.provider.pods)[number];
		dear.costPerHr = 0.9;
		await pass(c);
		c.provider.pods = c.provider.pods.filter((p) => p !== dear);
		await pass(c);
		// $0.50 listed and $0.90 last listed, over $1.20.
		expect(c.account.capNotEnforced()).toBe(CAP_UNLISTED);
		expect(c.provider.deletes).toEqual([]);
	});
});

// Telling the owner how long is never worth a Pod left running.
describe("a watched time that cannot be written", () => {
	async function failing() {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		later(31);
		await c.account.reconcile("over");
		const records = (c.account as unknown as { store: RunPodAccountStore })
			.store;
		records.setHeldWatched = async () => {
			throw new Error("database or disk is full");
		};
		later(1);
		return c;
	}

	test("does not swallow the request that the run stop", async () => {
		const c = await failing();
		expect(await c.account.stopRequested(c.ref)).toBe("runtime");
	});

	test("is kept by this server, and the note still turns critical", async () => {
		const c = await failing();
		await lookFor(20, async () => {
			await c.account.reconcile("still over");
			await c.account.stopRequested(c.ref);
		});
		const [held] = await c.account.heldPods();
		expect(held?.facts.watchedForMs).toBeGreaterThanOrEqual(15 * MINUTE);
		expect(held?.verdict.state).toBe("act");
		expect(held?.verdict.now).toContain("mfw has been asking its run to stop");
	});
});

describe("a hold taken again", () => {
	async function watched() {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		later(31);
		await c.account.reconcile("over");
		await lookFor(10, () => c.account.reconcile("still over"));
		const records = await store(c);
		expect((await records.openHolds())[0]?.watched?.coveredMs).toBeGreaterThan(
			0,
		);
		return { c, records };
	}

	test("starts its watched time fresh", async () => {
		const { c, records } = await watched();
		await c.account.releaseResult(c.ref, "downloaded");
		await c.account.holdResult(c.ref);
		expect((await records.openHolds())[0]?.watched).toBeNull();
	});

	// A server from before the time was kept takes a hold again without
	// clearing columns it does not know. This is its statement.
	test("starts fresh though an earlier version was the one that took it", async () => {
		const { c } = await watched();
		await c.account.releaseResult(c.ref, "downloaded");
		later(60);
		const db = createClient({ url: `file:${c.account.dbPath}` });
		await db.execute({
			sql: `UPDATE held_results SET since = ?, unlisted_since = NULL,
				unlisted_seen_at = NULL, unlisted_ms = NULL, over_since = NULL,
				collect_failed_at = NULL, gave_up_at = NULL,
				released_at = NULL, released_why = NULL`,
			args: [Date.now()],
		});
		db.close();
		expect((await (await store(c)).openHolds())[0]?.watched).toBeNull();
		expect((await c.account.heldPods())[0]?.facts.watchedForMs).toBe(0);
	});
});

describe("the look between passes", () => {
	async function beating(policy: unknown = reconcilePolicy) {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		await c.account.stop();
		const { account } = await accountFixture(c.provider, {
			mfwHome: c.home,
			policy: policy as never,
			resolveOwner: async () => running(true),
			watchBeatMs: 10,
		});
		cleanups.push(() => account.stop());
		await account.start();
		return { c, account };
	}

	test("stops when the account quiesces", async () => {
		const { account } = await beating();
		let looks = 0;
		const inner = account as unknown as {
			watchHolds(...a: unknown[]): unknown;
		};
		const watch = inner.watchHolds.bind(account);
		inner.watchHolds = (...a) => {
			looks++;
			return watch(...a);
		};
		await Bun.sleep(80);
		expect(looks).toBeGreaterThan(0);
		await account.quiesce();
		const before = looks;
		await Bun.sleep(80);
		expect(looks).toBe(before);
	});

	test("one under way is finished before the account has quiesced", async () => {
		const { account } = await beating();
		let release = () => {};
		const waiting = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered = false;
		(account as unknown as { watchHolds(): Promise<void> }).watchHolds =
			async () => {
				entered = true;
				await waiting;
			};
		while (!entered) await Bun.sleep(5);
		let quiet = false;
		const quiesced = account.quiesce().then(() => {
			quiet = true;
		});
		await Bun.sleep(60);
		expect(quiet).toBe(false);
		release();
		await quiesced;
		expect(quiet).toBe(true);
	});

	// Another account's note is judged without the current policy: so is the
	// time it is said to have been past its limits.
	test("counts another account's Pod past only what its note says it is", async () => {
		const { account } = await beating({
			...reconcilePolicy,
			accountId: "another-account",
			allowedImages: ["other/image:1"],
		});
		// Rented under a policy that allowed it; its 30 minutes end at 30.
		await lookFor(31, () => Bun.sleep(40));
		const [held] = await account.heldPods();
		expect(held?.facts.unchecked).toBe("other_account");
		expect(held?.facts.limits).toEqual(["runtime"]);
		expect(held?.facts.watchedForMs).toBeLessThanOrEqual(5 * MINUTE);
		expect(held?.verdict.now).not.toContain("past what it was allowed for");
	});
});

describe("a project's own cap on the number of Pods", () => {
	test("counts a held Pod of the project that the listing leaves out", async () => {
		const provider = new FakeRunPodProvider();
		const { account, home } = await accountFixture(provider, {
			resolveOwner: async () => running(true),
			projectPolicy: () => ({ maxConcurrentPods: 1 }) as RunPodProjectPolicy,
		});
		cleanups.push(async () => {
			await account.stop();
			await rm(home, { recursive: true, force: true });
		});
		const first = await account.putLeaseIntent(testIntent("run-1"));
		await account.command(first.ref, "provision", { type: "provision" });
		await account.holdResult(first.ref);
		provider.pods.splice(0);
		await account.reconcile("left out");
		const second = await account.putLeaseIntent(testIntent("run-2"));
		await expect(
			account.command(second.ref, "provision-2", { type: "provision" }),
		).rejects.toMatchObject({ code: "project_concurrency_cap" });
		expect(provider.creates).toBe(1);
	});
});

describe("once the account has stopped", () => {
	test("nothing lists the account or opens its records again", async () => {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		expect(c.account.stopping.aborted).toBe(false);
		await c.account.stop();
		expect(c.account.stopping.aborted).toBe(true);
		const listed = c.provider.listCalls;
		for (const ask of [
			() => c.account.connection(c.ref),
			() => c.account.observe(c.ref),
			() => c.account.podPresent(c.podId),
			() => c.account.stopRequested(c.ref),
			() => c.account.leaseHasNoPod(c.ref),
			() => c.account.heldPods(),
			() => c.account.reconcile("after"),
		]) {
			await expect(ask()).rejects.toThrow("has stopped");
		}
		expect(c.provider.listCalls).toBe(listed);
		expect((c.account as unknown as { store: unknown }).store === null).toBe(
			true,
		);
	});

	test("one already under way when the stop begins finishes first", async () => {
		const c = await context(TRIGGERS[0] as Trigger);
		const list = c.provider.listPods.bind(c.provider);
		let release = () => {};
		const waiting = new Promise<void>((resolve) => {
			release = resolve;
		});
		c.provider.listPods = async () => {
			await waiting;
			return list();
		};
		const under = c.account.connection(c.ref).then(
			() => "finished",
			(error: Error) => error.message,
		);
		await Bun.sleep(20);
		const stopped = c.account.stop();
		release();
		await stopped;
		expect(await under).toBe("finished");
	});
});

// The page offers no delete for any of these, healthy ones included.
describe("the account's own page marks every Pod a result may be on", () => {
	test("from before anything is wrong with it", async () => {
		const c = await context(TRIGGERS[0] as Trigger);
		const row = async () =>
			(await c.account.readModel()).pods.find((p) => p.podId === c.podId);
		expect((await row())?.resultHeld).toBe(false);
		await c.account.holdResult(c.ref);
		expect(await c.account.heldPods()).toEqual([]);
		expect((await row())?.resultHeld).toBe(true);
		await c.account.releaseResult(c.ref, "downloaded");
		expect((await row())?.resultHeld).toBe(false);
	});
});

// The desk showed a critical "delete the Pods" beside "nothing is asked of you".
describe("the account over its caps, and what each Pod's note says", () => {
	// A note that asks nothing must not stand among those that are urgent.
	test("a cap note that asks nothing is not urgent, and one that asks is", async () => {
		const root = await mkdtemp(join(tmpdir(), "mfw-held-inbox-"));
		cleanups.push(() => rm(root, { recursive: true, force: true }));
		const handle = await openProjectDb(join(root, ".mfw"));
		cleanups.push(async () => handle.close());
		const tasks = await makeTasks(handle, new EventBus(), join(root, ".mfw"));
		const urgency = async (problem: string) => {
			const inbox = new InboxService({
				handle,
				project: "demo",
				tasks,
				hostNotes: () =>
					collectHostNotes({
						binding: { id: "p", root: "/p" } as never,
						leases: [],
						unownedPods: async () => [],
						capProblem: () => problem,
					}),
			});
			return (await inbox.list()).map((item) => item.severity);
		};
		expect(await urgency(CAP_HELD)).toEqual(["info"]);
		expect(await urgency("another cap problem")).toEqual(["critical"]);
	});

	/** Two healthy runs, a cap of two Pods, and a Pod that is not mfw's. */
	async function overCaps(externalPrice: number) {
		const c = await context(TRIGGERS[0] as Trigger);
		await c.account.holdResult(c.ref);
		const other = await c.account.putLeaseIntent(testIntent("run-2"));
		await c.account.command(other.ref, "provision-2", { type: "provision" });
		await c.account.holdResult(other.ref);
		c.provider.pods.push({
			...pod(c),
			id: "someone-elses",
			env: {},
			costPerHr: externalPrice,
			adjustedCostPerHr: externalPrice,
		});
		return c;
	}

	/** The cap note as the account's desk has it now. */
	const capNote = async (c: Ctx) =>
		(
			await collectHostNotes({
				binding: { id: "p", root: "/p" } as never,
				leases: [],
				unownedPods: async () => [],
				capProblem: () => c.account.capNotEnforced(),
				unrentedPods: () => c.account.unrentedListed(),
				heldPods: () => c.account.heldPods(),
			})
		).find((n) => n.what === "runpod_cap");

	test("when only kept Pods are left to act on, the cap note asks nothing of its own", async () => {
		const c = await overCaps(2.5);
		await c.account.reconcile("over");
		expect(c.account.capNotEnforced()).toBe(CAP_HELD);
		const cap = await capNote(c);
		expect(cap?.informs).toBe(true);
		expect(cap?.sentence).not.toMatch(
			/need you|you delete|delete (it|them) at/i,
		);
		const held = (
			await collectHostNotes({
				binding: { id: "p", root: "/p" } as never,
				leases: [],
				unownedPods: async () => [],
				heldPods: () => c.account.heldPods(),
			})
		).filter((n) => n.what === "pod_held");
		expect(held.length).toBeGreaterThan(0);
		for (const note of held)
			expect(note.sentence).toContain("Nothing is asked of you now.");
	});

	// The kept Pods are not all of the sum: that is said, as a count.
	test("it does not leave the blame with the kept Pods alone, and asks no delete", async () => {
		const c = await overCaps(2.5);
		await c.account.reconcile("over");
		const sentence = (await capNote(c))?.sentence ?? "";
		expect(sentence).toContain("1 Pod that mfw has no record of renting");
		expect(sentence).not.toMatch(/remov|delet\w* (it|them|the Pods?)\b|would/i);
		expect(c.provider.deletes).toEqual([]);
		// The note of Pods no project owns carries the cap as the pass said it.
		const [unowned] = (
			await collectHostNotes({
				binding: { id: "p", root: "/p" } as never,
				leases: [],
				unownedPods: async () => [
					{ podId: "someone-elses", runId: "r", reason: "unbound" } as never,
				],
				capProblem: () => c.account.capNotEnforced(),
			})
		).filter((n) => n.what === "pods");
		expect(unowned?.sentence).toContain(`Also, ${CAP_HELD}.`);
		expect(unowned?.sentence).not.toContain("..");
	});

	test("with kept Pods alone over it, no other Pod is spoken of", async () => {
		const c = await overCaps(0);
		c.provider.pods.pop();
		for (const rented of c.provider.pods) {
			rented.costPerHr = 2;
			rented.adjustedCostPerHr = 2;
		}
		await c.account.reconcile("over");
		expect(c.account.capNotEnforced()).toBe(CAP_HELD);
		expect((await capNote(c))?.sentence).not.toContain("renting");
	});

	test("when it would be over without every kept Pod, it asks, with what removing destroys", async () => {
		const c = await overCaps(50);
		await c.account.reconcile("over").catch(() => {});
		const problem = c.account.capNotEnforced();
		expect(problem).not.toBeNull();
		expect(problem).not.toBe(CAP_HELD);
		const [cap] = (
			await collectHostNotes({
				binding: { id: "p", root: "/p" } as never,
				leases: [],
				unownedPods: async () => [],
				capProblem: () => problem,
			})
		).filter((n) => n.what === "runpod_cap");
		expect(cap?.informs).toBeUndefined();
		expect(cap?.sentence).toContain(
			"Removing a Pod destroys whatever is on it",
		);
	});
});

describe("the desk note of a kept or lost Pod", () => {
	const facts: HeldFacts = {
		owner: "run_over",
		pod: "running",
		unchecked: null,
		keyMismatch: false,
		limits: ["spend", "runtime"],
		overForMs: 3_600_000,
		watchedForMs: 3_600_000,
		askedForMs: 3_600_000,
		collectFailed: false,
		gaveUp: false,
	};
	const held = (over: Partial<HeldFacts> = {}): RunPodHeldPod => {
		const now = { ...facts, ...over };
		return {
			podId: "pod-1",
			projectId: "project-a",
			projectName: "project-a",
			runId: "run-1",
			since: 0,
			facts: now,
			verdict: judgeHeld(now) as NonNullable<ReturnType<typeof judgeHeld>>,
			hourlyUsd: 0.5,
			spentUsd: 12.25,
			spendLimitUsd: 2,
			runtimeLimitMinutes: 30,
			overSpend: true,
			overRuntime: true,
		};
	};
	const note = async (pods: RunPodHeldPod) => {
		const [made] = await collectHostNotes({
			binding: { id: "p", root: "/p" } as never,
			leases: [],
			unownedPods: async () => [],
			heldPods: async () => [pods],
		});
		const row = (label: string) =>
			made?.data.find((d) => d.label === label)?.text;
		return {
			...(made as NonNullable<typeof made>),
			why: row("Past what it was allowed"),
			cost: row("What it costs") ?? row("What it cost"),
		};
	};

	test("says what is true, what to do, and what it costs", async () => {
		const pod = held();
		const said = await note(pod);
		expect(said.what).toBe("pod_held");
		expect(said.held).toBe("act");
		expect(said.sentence).toBe(`${pod.verdict.now} ${pod.verdict.todo}`);
		expect(said.cost).toBe(
			"$0.50 an hour, about $12.25 so far; past this run's spend limit of $2.00 and past its runtime limit of 30 minutes",
		);
		expect(said.why).toBe(
			"it is past its spend limit; it is past its runtime limit",
		);
	});

	// "Needs you" is said where mfw is still asking the run to stop, or still
	// asking RunPod: the card's own line must not say nothing will happen.
	test.each([
		["a stop that gets nowhere", { owner: "working" }],
		["a listing that fails", { pod: "unchecked", unchecked: "listing_failed" }],
		["a run that has stopped", {}],
	] as [
		string,
		Partial<HeldFacts>,
	][])("the card of %s asks the owner to act and claims no more", async (_what, over) => {
		const made = await note(held(over));
		expect(made.held).toBe("act");
		const card = describeCard({ kind: "host_grant" } as never, {
			kind: "host_grant",
			note: made,
		});
		expect(card.why).toBe("It may be costing money, and mfw asks you to act.");
	});

	// A Pod's id and a run's come from the provider and from records: a row of
	// either labelled as mfw's own words is not checked as something copied.
	test("labels the Pod and run rows as copied, and mfw's own rows as its own", async () => {
		const [made] = await collectHostNotes({
			binding: { id: "p", root: "/p" } as never,
			leases: [],
			unownedPods: async () => [],
			heldPods: async () => [held()],
		});
		expect(made?.data.map((d) => [d.label, d.by])).toEqual([
			["Pod", "record"],
			["Run", "record"],
			["Past what it was allowed", "host"],
			["What it costs", "host"],
		]);
	});

	test("of a Pod that is gone can be put away only once its run has stopped", async () => {
		const done = await note(held({ pod: "gone", limits: [] }));
		expect(done.what).toBe("pod_lost");
		expect(done.dismissable).toBe(true);
		const going = await note(
			held({ pod: "gone", limits: [], owner: "working" }),
		);
		expect(going.dismissable).toBeUndefined();
	});

	// The desk labels each row with who wrote it: only what was copied is said
	// to be copied, never mfw's own reasons and sums.
	test("marks its reasons and sums as mfw's, and only the ids as copied", async () => {
		const by = Object.fromEntries(
			(await note(held())).data.map((d) => [d.label, d.by]),
		);
		expect(by).toEqual({
			Pod: "record",
			Run: "record",
			"Past what it was allowed": "host",
			"What it costs": "host",
		});
		const [deleted] = await collectHostNotes({
			binding: { id: "p", root: "/p" } as never,
			leases: [],
			unownedPods: async () => [],
			deletedPods: async () => [{ podId: "pod-9", why: "terminal", at: 0 }],
		});
		expect(deleted?.data.map((d) => d.by)).toEqual(["host"]);
	});

	test("says a price it does not know is not known", async () => {
		expect((await note({ ...held(), hourlyUsd: null })).cost).toBe(
			"its price is not known",
		);
	});
});

describe("there is one way to delete a Pod", () => {
	test("the account service deletes in one place, behind the gate", () => {
		const source = readFileSync(
			join(import.meta.dir, "..", "src", "runpod-account-service.ts"),
			"utf8",
		);
		expect(source.match(/client\.deletePod\(/g)).toHaveLength(1);
		const gate = source.slice(
			source.indexOf("private async deleteAtProvider("),
		);
		expect(gate.slice(0, 600)).toMatch(
			/await this\.refuseHeldDelete\([\s\S]*client\.deletePod\(/,
		);
	});

	test("no other part of the server can reach the provider's delete", async () => {
		const root = join(import.meta.dir, "..", "src");
		const found: string[] = [];
		for (const file of new Bun.Glob("**/*.ts").scanSync(root)) {
			if (/\.deletePod\(/.test(readFileSync(join(root, file), "utf8")))
				found.push(file);
		}
		expect(found.sort()).toEqual(
			[
				// The one gate.
				"runpod-account-service.ts",
				// The owner-run live check's sweep: only a namespace that check made,
				// and never a Pod an account holds a result on (its own tests).
				"runpod-live-sweep.ts",
				// `resources/builtin/runpod.ts` is called by the bridge with a
				// delete that refuses (below), and by tests.
				"resources/builtin/runpod.ts",
			].sort(),
		);
		const bridge = readFileSync(
			join(root, "resources/runpod-bridge.ts"),
			"utf8",
		);
		expect(bridge).not.toMatch(/client\.deletePod\(/);
	});
});
