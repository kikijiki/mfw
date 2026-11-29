import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { boot } from "../src/boot.ts";
import { silentLogger } from "../src/log.ts";
import { projectClaim } from "../src/resources/claims.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import { cleanDirs, repo, seedLegacy, temp } from "./support/legacy-upgrade.ts";

/**
 * Upgrading with work live: a resource limit must never count less than what
 * is running. These boot the real daemon over data in the older shape.
 */

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await cleanDirs();
});

async function upgrade(
	home: string,
	projects: { name: string; root: string }[],
): Promise<Orchestrator> {
	const o = await boot({
		projects,
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
		// The seeded runs are alive: their sessions are not faked.
		hostLiveness: { inspect: async () => "live" },
	});
	running.push(o);
	return o;
}

async function stop(o: Orchestrator): Promise<void> {
	await o.shutdown();
	running.splice(running.indexOf(o), 1);
}

const semaphore = async (svc: ProjectServices, name: string) => {
	const found = (await svc.resources.list()).find((r) => r.id === name);
	if (!found) throw new Error(`no resource ${name}`);
	return {
		free: found.free,
		holders: found.holders.map((h) => h.runId),
	};
};

/** Whether a second run of this desk could start on its semaphore now. */
const canStart = async (o: Orchestrator, svc: ProjectServices, name: string) =>
	(
		await o.hostResources.coordinator.canAdmit({
			projectId: svc.projectRef,
			claims: [projectClaim(svc.projectRef, name)],
		})
	).status;

const leaseNotes = async (svc: ProjectServices) =>
	(await svc.inbox.list()).filter((i) => i.id.startsWith("host_grant:leases"));

describe("a run recorded in the project's own database keeps its limits", () => {
	test("a semaphore of one is still full, held by that run, and shown so", async () => {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		const seeded = await seedLegacy(home, root, (legacy) =>
			legacy.run({ runId: "R1", semaphores: ["serial"] }),
		);
		const o = await upgrade(home, [{ name: "demo", root }]);
		const svc = o.get("demo");

		expect(await semaphore(svc, "serial")).toEqual({
			free: 0,
			holders: ["R1"],
		});
		expect(await canStart(o, svc, "serial")).toBe("blocked");
		// Moved to the binding: it is this project's lease from here on.
		const lease = await o.hostResources.coordinator.store.lease(
			seeded.leaseId as string,
		);
		expect(lease?.projectId).toBe(svc.projectRef);
		expect(await leaseNotes(svc)).toEqual([]);
		// A resource budget sees what the old run holds.
		expect(await o.hostResources.resourcesHeldBy(svc.projectRef, "R1")).toEqual(
			["serial"],
		);
	});

	test("it is released when that run ends, and the next one can start", async () => {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		const seeded = await seedLegacy(home, root, (legacy) =>
			legacy.run({ runId: "R1", semaphores: ["serial"] }),
		);
		const o = await upgrade(home, [{ name: "demo", root }]);
		const svc = o.get("demo");
		await svc.registry.transition("R1", "completed");
		await svc.admission.releaseRun("R1");

		const lease = await o.hostResources.coordinator.store.lease(
			seeded.leaseId as string,
		);
		expect(lease?.state).toBe("released");
		expect(await canStart(o, svc, "serial")).toBe("grantable");
		expect(await semaphore(svc, "serial")).toEqual({ free: 1, holders: [] });
	});

	test("a queued task waits for the new pool, and stays moved after a restart", async () => {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		const waiting = await seedLegacy(home, root, async (legacy) => {
			await legacy.run({ runId: "R1", semaphores: ["serial"] });
			return legacy.run({ runId: "R2", semaphores: ["serial"], queued: true });
		});
		let o = await upgrade(home, [{ name: "demo", root }]);
		const check = async () => {
			const svc = o.get("demo");
			const waiter = o.hostResources.coordinator
				.readModel()
				.waiters.find((w) => w.id === waiting.waiterId);
			expect(waiter?.projectId).toBe(svc.projectRef);
			expect(waiter?.claims.map((c) => c.poolId)).toEqual([
				projectClaim(svc.projectRef, "serial").poolId,
			]);
		};
		await check();
		// The same request again is the same waiter, not a conflict.
		const svc = o.get("demo");
		const waiter = o.hostResources.coordinator
			.readModel()
			.waiters.find((w) => w.id === waiting.waiterId);
		if (!waiter) throw new Error("no waiter");
		const again = await o.hostResources.coordinator.putWaiter({
			requestKey: waiter.requestKey,
			projectId: svc.projectRef,
			claims: [projectClaim(svc.projectRef, "serial")],
		});
		expect(again.id).toBe(waiter.id);
		await stop(o);
		o = await upgrade(home, [{ name: "demo", root }]);
		// (The seeded local run has no session, so boot recovery ends it and a
		// restart releases it; what must stay is where the queued request waits.)
		await check();
	});

	test("an operator hold on the old pool holds the new one, and clearing it sticks", async () => {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		await seedLegacy(home, root, (legacy) =>
			legacy.run({ runId: "R1", semaphores: ["serial"], max: 2 }),
		);
		const { openResourceStore } = await import("../src/resources/store.ts");
		const { readProjectIdentity } = await import(
			"../src/resources/identity.ts"
		);
		const id = (await readProjectIdentity(join(root, ".mfw")))?.id as string;
		const store = await openResourceStore(home, {
			processBootId: "before-upgrade",
			kernelBootId: null,
		});
		await store.placeHold({
			poolId: projectClaim(id, "serial").poolId,
			reason: "operator",
			actor: "owner",
		});
		store.close();

		let o = await upgrade(home, [{ name: "demo", root }]);
		const svc = o.get("demo");
		const pool = projectClaim(svc.projectRef, "serial").poolId;
		expect(await canStart(o, svc, "serial")).toBe("parked");
		await o.hostResources.coordinator.clearOperatorHold(pool);
		expect(await canStart(o, svc, "serial")).toBe("grantable");
		await stop(o);
		o = await upgrade(home, [{ name: "demo", root }]);
		expect(await canStart(o, o.get("demo"), "serial")).toBe("grantable");
	});
});

describe("a lease nobody can attribute counts against every pool of that name", () => {
	test("it blocks this desk and every other desk with the same resource, and is shown", async () => {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		const other = await repo();
		const seeded = await seedLegacy(home, root, async (legacy) => {
			// A recorded run defines the resource; the second lease is nobody's.
			await legacy.run({ runId: "R0", semaphores: ["other"] });
			return legacy.run({
				runId: "GONE",
				semaphores: ["serial"],
				unrecorded: true,
			});
		});
		const o = await upgrade(home, [
			{ name: "demo", root },
			{ name: "second", root: other },
		]);
		const [demo, second] = [o.get("demo"), o.get("second")];
		await demo.resources.register({ id: "serial", maxConcurrent: 1 });
		await second.resources.register({ id: "serial", maxConcurrent: 1 });
		await second.resources.register({ id: "unrelated", maxConcurrent: 1 });

		for (const svc of [demo, second]) {
			expect(await canStart(o, svc, "serial")).toBe("blocked");
			expect(await semaphore(svc, "serial")).toEqual({
				free: 0,
				holders: ["GONE"],
			});
			const [note] = await leaseNotes(svc);
			expect(note?.detail).toContain("counts against every");
			expect(note?.detail).not.toContain("nothing releases");
		}
		expect(await canStart(o, second, "unrelated")).toBe("grantable");
		expect(
			(await o.hostResources.coordinator.store.lease(seeded.leaseId as string))
				?.state,
		).not.toBe("released");

		// The owner's force unlock, from either desk, frees it everywhere.
		expect(await second.resources.forceRelease("serial")).toEqual({
			released: 1,
		});
		for (const svc of [demo, second]) {
			expect(await canStart(o, svc, "serial")).toBe("grantable");
			expect(await leaseNotes(svc)).toEqual([]);
		}
	});

	test("with its project not attached, it still counts and a desk is told", async () => {
		const home = await temp("mfw-up-home-");
		const gone = await repo();
		await seedLegacy(home, gone, (legacy) =>
			legacy.run({ runId: "R1", semaphores: ["serial"] }),
		);
		const o = await upgrade(home, [{ name: "second", root: await repo() }]);
		const second = o.get("second");
		await second.resources.register({ id: "serial", maxConcurrent: 1 });
		expect(await canStart(o, second, "serial")).toBe("blocked");
		expect(await leaseNotes(second)).toHaveLength(1);
		// Attaching its project moves it there, and only there.
		const first = await o.attach({ name: "first", root: gone });
		expect(await canStart(o, first, "serial")).toBe("blocked");
		expect(await canStart(o, second, "serial")).toBe("grantable");
		expect(await leaseNotes(second)).toEqual([]);
	});

	test("a copy with a fresh identity cannot take the original's lease with its database", async () => {
		const home = await temp("mfw-up-home-");
		const original = await repo();
		const seeded = await seedLegacy(home, original, (legacy) =>
			legacy.run({ runId: "R1", semaphores: ["serial"] }),
		);
		const { cp, rm } = await import("node:fs/promises");
		const copy = join(await temp("mfw-up-copy-"), "repo");
		await cp(original, copy, { recursive: true });
		await rm(join(copy, ".mfw", "state", "project.json"));

		const o = await upgrade(home, [{ name: "copy", root: copy }]);
		const lease = await o.hostResources.coordinator.store.lease(
			seeded.leaseId as string,
		);
		expect(lease?.projectId).not.toBe(o.get("copy").projectRef);
		expect(o.get("copy").legacyRunIds.size).toBe(0);
		(await openProjectDb(join(original, ".mfw"))).close();
	});

	test("a machine that never knew the project attributes nothing to it", async () => {
		const first = await temp("mfw-up-home-");
		const root = await repo();
		await seedLegacy(first, root, (legacy) =>
			legacy.run({ runId: "R1", semaphores: ["serial"], target: "ssh" }),
		);
		const o = await upgrade(await temp("mfw-up-home-"), [
			{ name: "demo", root },
		]);
		expect(o.get("demo").legacyRunIds.size).toBe(0);
	});
});
