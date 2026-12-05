/**
 * A RunPod Pod that a listing gives no price, or a price of 0, may well be
 * billing. mfw shows its price as unknown, goes on charging the spend ledger an
 * estimate for it, and no cap check takes it as free. Nothing is deleted on an
 * estimate.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { rm } from "node:fs/promises";
import { createClient } from "@libsql/client";
import type {
	RunPodAccountService,
	RunPodOwnerResolution,
} from "../src/runpod-account-service.ts";
import type { RunPodPod } from "../src/runpod-client.ts";
import { CAP_UNPRICED_HELD, describeHeldCost } from "../src/runpod-held.ts";
import {
	accountFixture,
	FakeRunPodProvider,
	reconcilePolicy,
	testIntent,
} from "./fixtures/runpod-account.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	setSystemTime();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const later = (minutes: number) =>
	setSystemTime(new Date(Date.now() + minutes * 60_000));

const running: RunPodOwnerResolution = {
	state: "active",
	projectName: "project-a",
	holdsResult: false,
};

/** A fake whose new Pods can be listed with no price from the start. */
class UnpricedProvider extends FakeRunPodProvider {
	createdAt: number | null | undefined;
	override async createPod(
		input: Parameters<FakeRunPodProvider["createPod"]>[0],
	): Promise<RunPodPod> {
		const pod = await super.createPod(input);
		if (this.createdAt !== undefined) {
			pod.costPerHr = this.createdAt;
			pod.adjustedCostPerHr = this.createdAt;
		}
		return pod;
	}
}

interface Ctx {
	provider: UnpricedProvider;
	account: RunPodAccountService;
	home: string;
	ref: string;
}

async function reopen(c: Ctx): Promise<void> {
	await c.account.stop();
	const { account } = await accountFixture(c.provider, {
		mfwHome: c.home,
		resolveOwner: async () => running,
		resolveSshHostKey: async () => reconcilePolicy.sshHostPublicKey as string,
	});
	cleanups.push(() => account.stop());
	c.account = account;
}

/** One lease with its Pod. `listedAt` is what RunPod says of its price at create. */
async function rented(
	options: { listedAt?: number | null; maxSpend?: number } = {},
): Promise<Ctx> {
	const provider = new UnpricedProvider();
	provider.createdAt = options.listedAt;
	const { account, home } = await accountFixture(provider, {
		resolveOwner: async () => running,
		resolveSshHostKey: async () => reconcilePolicy.sshHostPublicKey as string,
	});
	cleanups.push(async () => {
		await account.stop();
		await rm(home, { recursive: true, force: true });
	});
	const intent = testIntent("run-1");
	const lease = await account.putLeaseIntent({
		...intent,
		requestedShape: {
			...intent.requestedShape,
			...(options.maxSpend ? { maxSpend: options.maxSpend } : {}),
		},
	});
	await account.command(lease.ref, "provision", { type: "provision" });
	return { provider, account, home, ref: lease.ref };
}

/** Rented and listed at $0.50, with its agent started and its result held. */
async function held(options: { maxSpend?: number } = {}): Promise<Ctx> {
	const c = await rented(options);
	await c.account.command(c.ref, "executing", {
		type: "phase",
		phase: "executing",
	});
	await c.account.holdResult(c.ref);
	await c.account.reconcile("listed at 0.50");
	return c;
}

const price = (c: Ctx, usd: number | null) => {
	for (const pod of c.provider.pods) {
		pod.costPerHr = usd;
		pod.adjustedCostPerHr = usd;
	}
};
const pass = (c: Ctx) => c.account.reconcile("pass").catch(() => {});
const cost = async (c: Ctx) => {
	const found = await c.account.leaseCost(c.ref);
	return found
		? { hourlyUsd: found.hourlyUsd, estimate: found.estimate === true }
		: null;
};

describe.each([
	["no price", null],
	["a price of 0", 0],
] as const)("a Pod listed with %s", (_what, unpriced) => {
	test("costs, to the ledger, what was last listed, as an estimate", async () => {
		const c = await held();
		expect(await cost(c)).toEqual({ hourlyUsd: 0.5, estimate: false });
		price(c, unpriced);
		await pass(c);
		expect(await cost(c)).toEqual({ hourlyUsd: 0.5, estimate: true });
		c.provider.pods = [];
		await pass(c);
		expect(await cost(c)).toEqual({ hourlyUsd: 0.5, estimate: true });
	});

	test("is shown with its price unknown", async () => {
		const c = await held();
		price(c, unpriced);
		await pass(c);
		const unknown = {
			costPerHr: null,
			hourlyBurn: null,
			estimatedInfrastructureCost: null,
		};
		expect((await c.account.readModel()).pods[0]).toMatchObject(unknown);
		expect((await c.account.status()).liveHourlyBurn).toBeNull();
		const [listed] = await c.account.heldPods();
		expect(listed?.hourlyUsd).toBeNull();
		expect(listed?.spentUsd).toBeNull();
		expect(describeHeldCost(listed as never)).toBe("its price is not known");
		c.provider.pods = [];
		await pass(c);
		const left = await c.account.readModel();
		expect(left.pods[0]).toMatchObject(unknown);
		expect((await c.account.heldPods())[0]?.hourlyUsd).toBeNull();
	});

	test("is not taken as free by a new rent", async () => {
		const c = await held();
		price(c, unpriced);
		const other = await c.account.putLeaseIntent(testIntent("run-2"));
		await expect(
			c.account.command(other.ref, "provision-2", { type: "provision" }),
		).rejects.toMatchObject({ code: "unknown_live_burn" });
		expect(c.provider.creates).toBe(1);
		// A lease no Pod was ever made for is charged nothing.
		expect(await c.account.leaseCost(other.ref)).toBeNull();
	});

	test("held, is said to leave the hard caps unenforced, and is not deleted", async () => {
		const c = await held();
		price(c, unpriced);
		await pass(c);
		expect(c.account.capNotEnforced()).toBe(CAP_UNPRICED_HELD);
		expect(c.provider.deletes).toEqual([]);
	});
});

describe("a Pod listed at a price of 0 that mfw could delete", () => {
	test("is left running, and the hard caps are not said to hold", async () => {
		const c = await rented();
		price(c, 0);
		await pass(c);
		expect(c.account.capNotEnforced()).toContain("a price of 0");
		expect(c.provider.deletes).toEqual([]);
		price(c, 0.5);
		await pass(c);
		expect(c.account.capNotEnforced()).toBeNull();
	});

	test("is not deleted for a spend limit that only an estimate passes", async () => {
		const c = await rented({ maxSpend: 0.1 });
		price(c, 0);
		later(20);
		await pass(c);
		expect(c.provider.deletes).toEqual([]);
	});
});

describe("the price kept for the estimate", () => {
	test("is the latest positive one listed, and survives a restart", async () => {
		const c = await held();
		price(c, 0.9);
		await pass(c);
		price(c, null);
		await pass(c);
		await reopen(c);
		expect(await cost(c)).toEqual({ hourlyUsd: 0.9, estimate: true });
		price(c, 0);
		await pass(c);
		expect(await cost(c)).toEqual({ hourlyUsd: 0.9, estimate: true });
		price(c, 0.7);
		await pass(c);
		expect(await cost(c)).toEqual({ hourlyUsd: 0.7, estimate: false });
	});

	/** The account database as the code before this column left it. */
	async function olderDatabase(c: Ctx, sql: string[] = []): Promise<void> {
		const path = (await c.account.status()).dbPath;
		await c.account.stop();
		const client = createClient({ url: `file:${path}` });
		await client.execute("ALTER TABLE leases DROP COLUMN last_priced_hourly");
		for (const statement of sql) await client.execute(statement);
		client.close();
		await reopen(c);
	}

	test("is taken from the listed price in a database from before", async () => {
		const c = await held();
		price(c, 0.9);
		await pass(c);
		await olderDatabase(c);
		price(c, null);
		await pass(c);
		expect(await cost(c)).toEqual({ hourlyUsd: 0.9, estimate: true });
	});

	test("is taken from the adopted shape where a database from before had lost it", async () => {
		const c = await held();
		await olderDatabase(c, ["UPDATE leases SET observed_hourly_price = NULL"]);
		expect(await cost(c)).toEqual({ hourlyUsd: 0.5, estimate: true });
	});
});

describe.each([
	["no price", null],
	["a price of 0", 0],
] as const)("a Pod never priced, listed with %s", (_what, unpriced) => {
	test("is counted at the most its run may pay for one", async () => {
		const c = await rented({ listedAt: unpriced });
		expect(await cost(c)).toEqual({ hourlyUsd: 1, estimate: true });
		await reopen(c);
		expect(await cost(c)).toEqual({ hourlyUsd: 1, estimate: true });
	});
});

describe("a held Pod's own spend limit", () => {
	test("is judged on the estimate: the run is asked to stop, and the note says whose figure it is", async () => {
		const c = await held({ maxSpend: 0.1 });
		price(c, 0);
		await pass(c);
		// Left out from here on, so that no cap pass is what asks.
		c.provider.pods = [];
		await pass(c);
		expect(await c.account.stopRequested(c.ref)).toBeNull();
		later(20);
		await pass(c);
		expect(await c.account.stopRequested(c.ref)).toBe("spend");
		const [listed] = await c.account.heldPods();
		expect(listed?.hourlyUsd).toBeNull();
		expect(listed?.verdict.why).toContain(
			"by mfw's estimate, it is past its spend limit",
		);
		expect(c.provider.deletes).toEqual([]);
	});

	test("with a price listed, is said without the estimate", async () => {
		const c = await held({ maxSpend: 0.1 });
		later(20);
		await pass(c);
		expect((await c.account.heldPods())[0]?.verdict.why).toContain(
			"it is past its spend limit",
		);
	});
});
