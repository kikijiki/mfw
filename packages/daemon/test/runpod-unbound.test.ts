import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot } from "../src/boot.ts";
import { git } from "../src/git.ts";
import { silentLogger } from "../src/log.ts";
import { isProjectRef } from "../src/project-binding.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import {
	accountFixture,
	FakeRunPodProvider,
	reconcilePolicy,
	testIntent,
	untrackedPod,
} from "./fixtures/runpod-account.ts";

/**
 * A RunPod record whose owner is not a project binding (an earlier version
 * filed it under the bare id) must never make the daemon stop, delete or adopt
 * the Pod, and a Pod left running that way must not go unsaid.
 */

const dirs: string[] = [];
const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function temp(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	dirs.push(dir);
	return dir;
}

async function repo(): Promise<string> {
	const root = await temp("mfw-rp-repo-");
	await git(["init", "-q", "-b", "main", "."], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "app.ts"), "export const x = 1;\n");
	await git(["add", "app.ts"], root);
	await git(["commit", "-qm", "init"], root);
	return root;
}

async function serve(
	home: string,
	provider: FakeRunPodProvider,
	projects: { name: string; root: string }[] = [],
): Promise<Orchestrator> {
	const o = await boot({
		projects,
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
		runpod: reconcilePolicy,
		runpodClient: provider,
	});
	running.push(o);
	return o;
}

const hostNotes = async (svc: ProjectServices) =>
	(await svc.inbox.list()).filter((i) => i.kind === "host_grant");

describe("an unbound RunPod record", () => {
	test("a live untracked Pod filed under a bare id is retained even though that id was detached", async () => {
		const home = await temp("mfw-rp-home-");
		const provider = new FakeRunPodProvider();
		const root = await repo();
		const o = await serve(home, provider);
		const svc = await o.attach({ name: "demo", root });
		// The tombstone an earlier version left: by the bare id.
		await o.runpod.markProjectDetached(svc.projectId, "demo");
		provider.pods.push(untrackedPod("old-pod", "old-run", svc.projectId));

		await o.runpod.reconcile("test").catch(() => {});

		expect(provider.deletes).toEqual([]);
		expect(provider.pods).toHaveLength(1);
		expect(o.runpod.gate.status().open).toBe(false);
		const [note] = await hostNotes(svc);
		expect(note?.detail).toContain("old-pod");
		expect(note?.severity).toBe("critical");
	});

	test("a tracked lease under a bare id is neither deleted nor adopted, running or stopped", async () => {
		for (const status of ["RUNNING", "EXITED"]) {
			const provider = new FakeRunPodProvider();
			// The account service as an earlier version used it: every owner trusted.
			const { account, home } = await accountFixture(provider);
			dirs.push(home);
			await account.start();
			const lease = await account.putLeaseIntent(
				testIntent("old-run", "bare-project-id"),
			);
			await account.command(lease.ref, "old/provision", { type: "provision" });
			await account.stop();
			const [pod] = provider.pods;
			if (!pod) throw new Error("no pod");
			provider.pods[0] = { ...pod, desiredStatus: status };

			const o = await serve(home, provider);
			await o.runpod.reconcile("test").catch(() => {});
			await o.runpod.observe(lease.ref).catch(() => {});
			await expect(
				o.runpod.command(lease.ref, "x/dispose", {
					type: "dispose",
					reason: "run ended",
				}),
			).rejects.toThrow();

			expect(provider.deletes).toEqual([]);
			expect(provider.pods).toHaveLength(1);
			expect(o.runpod.gate.status().open).toBe(false);
			const unbound = await o.runpod.unboundPods();
			expect(unbound.map((p) => p.podId)).toEqual([pod.id]);
			await o.shutdown();
			running.splice(running.indexOf(o), 1);
		}
	});

	test("a Pod bound to a binding that is not attached is retained", async () => {
		const home = await temp("mfw-rp-home-");
		const provider = new FakeRunPodProvider();
		const other = "ab".repeat(32);
		expect(isProjectRef(other)).toBe(true);
		provider.pods.push(untrackedPod("elsewhere", "run", other));
		const o = await serve(home, provider);
		const svc = await o.attach({ name: "demo", root: await repo() });
		await o.runpod.reconcile("test").catch(() => {});
		expect(provider.deletes).toEqual([]);
		expect((await hostNotes(svc))[0]?.detail).toContain("elsewhere");
	});

	test("what a detached binding left running is still cleaned up: that was the owner's detach", async () => {
		const home = await temp("mfw-rp-home-");
		const provider = new FakeRunPodProvider();
		const o = await serve(home, provider);
		const svc = await o.attach({ name: "demo", root: await repo() });
		const ref = svc.projectRef;
		provider.pods.push(untrackedPod("own-pod", "own-run", ref));
		await o.detach("demo").catch(() => {});
		await o.runpod.reconcile("test").catch(() => {});
		expect(provider.deletes).toEqual(["own-pod"]);
	});
});
