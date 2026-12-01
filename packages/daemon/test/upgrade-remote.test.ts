import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { runs } from "@mfw/db/schema";
import pino from "pino";
import { boot } from "../src/boot.ts";
import { executionOwnerKey } from "../src/execution-target.ts";
import { projectClaim } from "../src/resources/claims.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import { sshRunRef } from "../src/ssh-execution-target.ts";
import {
	accountFixture,
	FakeRunPodProvider,
	reconcilePolicy,
	testIntent,
	untrackedPod,
} from "./fixtures/runpod-account.ts";
import {
	cleanDirs,
	copyKnownBefore,
	dirs,
	repo,
	seedLegacy,
	temp,
} from "./support/legacy-upgrade.ts";

/**
 * Remote runs live at an upgrade. The owner can always stop one and is told the
 * truth about it: a run its project records is watched and stopped as before;
 * one nobody can attribute is never contacted, and says so. SSH is a fake
 * transport, RunPod the fake provider.
 */

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await cleanDirs();
});

/** What the box is asked, and the errors the daemon logs. */
function fakes() {
	const asked: string[][] = [];
	const errors: string[] = [];
	const log = pino(
		{ level: "error" },
		{ write: (line: string) => void errors.push(line) },
	);
	const transport = () => ({
		run: async (argv: readonly string[]) => {
			asked.push([...argv]);
			return {
				stdout: argv.includes("observe") ? '{"state":"running"}' : "",
				stderr: "",
				exitCode: 0,
				truncated: false,
			};
		},
		runWithSecrets: async () => ({
			stdout: "",
			stderr: "",
			exitCode: 0,
			truncated: false,
		}),
		upload: async () => {},
		download: async () => new Uint8Array(),
	});
	return { asked, errors, log, transport };
}

async function sshHost(home: string): Promise<void> {
	await writeFile(
		join(home, "hosts.json"),
		JSON.stringify({
			version: 1,
			hosts: {
				box: {
					id: "box",
					address: "box.example",
					port: 2222,
					user: "agent",
					hostKey: `ssh-ed25519 ${Buffer.alloc(51, 1).toString("base64")}`,
					trust: "owned",
					sandbox: "none",
				},
			},
			observed: {
				box: {
					checkedAt: Date.now(),
					health: "ok",
					problems: [],
					uid: 1000,
					user: "agent",
					home: "/home/agent",
					path: "/usr/bin",
					bunPath: "/usr/bin/bun",
					gitPath: "/usr/bin/git",
					setsidPath: "/usr/bin/setsid",
					bwrapPath: null,
					sudo: "refused",
					bwrap: false,
					harnesses: {},
					gpus: 0,
					diskFreeBytes: null,
					memAvailableBytes: null,
				},
			},
		}),
	);
}

async function seedSshRun(home: string, root: string): Promise<string> {
	await sshHost(home);
	return seedLegacy(home, root, async (legacy) => {
		const ref = sshRunRef("box", executionOwnerKey(legacy.id, "R1", 1));
		const seeded = await legacy.run({
			runId: "R1",
			semaphores: ["serial"],
			target: "ssh",
			targetLeaseRef: ref,
			targetExecutionPath: `/home/agent/.mfw-runs/${ref.slice(-32)}/workspace`,
			workspacePath: null,
		});
		return seeded.leaseId as string;
	});
}

async function serve(
	home: string,
	projects: { name: string; root: string }[],
	fake: ReturnType<typeof fakes>,
	provider?: FakeRunPodProvider,
): Promise<Orchestrator> {
	const o = await boot({
		projects,
		mfwHome: home,
		log: fake.log,
		autostart: false,
		sshTransport: fake.transport,
		hostLiveness: { inspect: async () => "unknown" },
		...(provider ? { runpod: reconcilePolicy, runpodClient: provider } : {}),
	});
	running.push(o);
	for (const svc of o.list()) await svc.supervisor.reconcile();
	return o;
}

const remoteNotes = async (svc: ProjectServices) =>
	(await svc.inbox.list()).filter((i) =>
		i.id.startsWith("host_grant:remote_run"),
	);

const leaseState = async (o: Orchestrator, id: string) =>
	(await o.hostResources.coordinator.store.lease(id))?.state;

/** A copy the older version ran as its own: its database records the original's run. */
async function copiedProject(home: string): Promise<{
	copy: string;
	leaseId: string;
}> {
	const original = await repo();
	const leaseId = await seedSshRun(home, original);
	return { copy: await copyKnownBefore(home, original), leaseId };
}

describe("an SSH run its project records", () => {
	test("is watched without errors, and Stop reaches its machine", async () => {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		await seedSshRun(home, root);
		const fake = fakes();
		const o = await serve(home, [{ name: "demo", root }], fake);
		const svc = o.get("demo");

		expect((await svc.supervisor.pass()).errors).toBe(0);
		expect(fake.asked.some((a) => a.includes("observe"))).toBe(true);
		expect((await svc.registry.get("R1"))?.state).toBe("running");
		expect(await remoteNotes(svc)).toEqual([]);

		fake.asked.length = 0;
		// The desk note's narrow stop never touches a run that can be reached.
		await expect(svc.engine.endRemoteUnconfirmed("R1")).rejects.toThrow();
		expect(fake.asked).toEqual([]);
		await svc.engine.stop("R1");
		expect(fake.asked.some((a) => a.includes("control"))).toBe(true);
		expect(fake.errors).toEqual([]);
	});

	test("is still its own after a second restart", async () => {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		await seedSshRun(home, root);
		const first = await serve(home, [{ name: "demo", root }], fakes());
		await first.shutdown();
		running.length = 0;
		const fake = fakes();
		const o = await serve(home, [{ name: "demo", root }], fake);
		expect([...o.get("demo").legacyRunIds]).toEqual(["R1"]);
		await o.get("demo").engine.stop("R1");
		expect(fake.asked.some((a) => a.includes("control"))).toBe(true);
	});
});

describe("an SSH run nobody can attribute", () => {
	test("is never contacted, errors no pass, and the desk names it with no command", async () => {
		const home = await temp("mfw-up-home-");
		const { copy } = await copiedProject(home);
		const fake = fakes();
		const o = await serve(home, [{ name: "copy", root: copy }], fake);
		const svc = o.get("copy");

		for (let pass = 0; pass < 3; pass++)
			expect((await svc.supervisor.pass()).errors).toBe(0);
		expect(fake.asked).toEqual([]);
		expect(fake.errors).toEqual([]);
		const [note, ...rest] = await remoteNotes(svc);
		expect(rest).toEqual([]);
		expect(note?.severity).toBe("critical");
		expect(note?.runId).toBe("R1");
		expect(note?.detail).toContain("R1");
		expect(note?.detail).toContain("this machine has no record of its own");
		// What the database says of the machine is quoted as the project's own words.
		expect(
			note?.card?.quotes.find((q) => q.text.includes("ssh.box."))?.by,
		).toBe("repo");
		expect(note?.detail).not.toContain("pkill");
		expect(note?.card?.options.map((x) => x.id)).toEqual([
			"stop_remote",
			"open",
		]);
	});

	test("Stop ends it unconfirmed: nothing contacted or claimed killed, and what it holds stays held until the owner confirms", async () => {
		const home = await temp("mfw-up-home-");
		const { copy, leaseId } = await copiedProject(home);
		const fake = fakes();
		const o = await serve(home, [{ name: "copy", root: copy }], fake);
		const svc = o.get("copy");
		await svc.resources.register({ id: "serial", maxConcurrent: 1 });
		const canStart = async () =>
			(
				await o.hostResources.coordinator.canAdmit({
					projectId: svc.projectRef,
					claims: [projectClaim(svc.projectRef, "serial")],
				})
			).status;

		// The note's button, then the run page's Stop: both end it the same way.
		await svc.engine.endRemoteUnconfirmed("R1");
		await svc.engine.stop("R1");
		const run = await svc.registry.get("R1");
		expect(run?.state).toBe("ended");
		expect(run?.targetLifecycleState).toBe("unconfirmed");
		expect(run?.targetAbsenceConfirmedAt).toBeNull();
		expect(run?.outcome).toBeNull();
		expect(run?.killReason).toBeNull();
		expect(run?.note).toContain("did not stop it");

		for (let pass = 0; pass < 3; pass++)
			expect((await svc.supervisor.pass()).errors).toBe(0);
		await svc.admission.releaseRun("R1");
		await svc.admission.reconcile();
		expect((await svc.registry.get("R1"))?.state).toBe("ended");
		expect(await leaseState(o, leaseId)).not.toBe("released");
		expect(await canStart()).toBe("blocked");
		expect(fake.asked).toEqual([]);
		expect(fake.errors).toEqual([]);
		const [note] = await remoteNotes(svc);
		expect(note?.card?.options.map((x) => x.id)).toEqual([
			"confirm_gone",
			"open",
		]);

		await svc.engine.confirmRemoteGone("R1");
		expect((await svc.supervisor.pass()).errors).toBe(0);
		await svc.supervisor.pass();
		expect(["interrupted", "failed", "needs_review"]).toContain(
			(await svc.registry.get("R1"))?.state as string,
		);
		// The lease is the original's: the copy's owner closes the copy's run, and
		// frees nothing of it.
		expect(await leaseState(o, leaseId)).not.toBe("released");
		expect(await canStart()).toBe("blocked");
		expect(await remoteNotes(svc)).toEqual([]);
		expect((await svc.supervisor.pass()).errors).toBe(0);
		expect(fake.asked).toEqual([]);
	});

	for (const state of ["ended", "finalizing"] as const)
		test(`one already ${state} at the upgrade is named too, and can be moved on`, async () => {
			const home = await temp("mfw-up-home-");
			const { copy, leaseId } = await copiedProject(home);
			const database = await openProjectDb(join(copy, ".mfw"));
			await database.db.update(runs).set({ state });
			database.close();
			const fake = fakes();
			const o = await serve(home, [{ name: "copy", root: copy }], fake);
			const svc = o.get("copy");
			expect((await svc.supervisor.pass()).errors).toBe(0);
			const [note] = await remoteNotes(svc);
			expect(note?.card?.options.map((x) => x.id)).toContain("stop_remote");

			await svc.engine.stop("R1");
			expect((await svc.registry.get("R1"))?.targetLifecycleState).toBe(
				"unconfirmed",
			);
			expect(await leaseState(o, leaseId)).not.toBe("released");
			await svc.engine.confirmRemoteGone("R1");
			await svc.supervisor.pass();
			await svc.supervisor.pass();
			expect(await leaseState(o, leaseId)).not.toBe("released");
			expect(fake.asked).toEqual([]);
		});

	test("only a run that ended unconfirmed can be confirmed", async () => {
		const home = await temp("mfw-up-home-");
		const { copy } = await copiedProject(home);
		const o = await serve(home, [{ name: "copy", root: copy }], fakes());
		await expect(o.get("copy").engine.confirmRemoteGone("R1")).rejects.toThrow(
			"not waiting",
		);
	});

	test("detaching reports no cleanup errors, contacts nothing, and keeps what it holds", async () => {
		const home = await temp("mfw-up-home-");
		const { copy, leaseId } = await copiedProject(home);
		const fake = fakes();
		const o = await serve(home, [{ name: "copy", root: copy }], fake);
		await o.detach("copy");
		expect(fake.asked).toEqual([]);
		expect(await leaseState(o, leaseId)).not.toBe("released");
	});
});

/** A RunPod lease and its Pod as the older version made them, with its run. */
async function seedPodRun(options: { recorded: boolean }): Promise<{
	home: string;
	root: string;
	provider: FakeRunPodProvider;
	ref: string;
	podId: string;
}> {
	const provider = new FakeRunPodProvider();
	const { account, home } = await accountFixture(provider);
	dirs.push(home);
	const root = await repo();
	const id = crypto.randomUUID();
	await account.start();
	const lease = await account.putLeaseIntent(testIntent("R1", id));
	await account.command(lease.ref, "old/provision", { type: "provision" });
	await account.stop();
	// Where a run's clone lives: under this machine's workspace folder.
	const workspace = join(home, "workspaces", "R1", "tree");
	await mkdir(workspace, { recursive: true });
	await seedLegacy(
		home,
		root,
		(legacy) =>
			legacy.run({
				runId: "R1",
				taskId: "MFW-99",
				semaphores: ["serial"],
				target: "runpod",
				targetLeaseRef: lease.ref,
				workspacePath: workspace,
				unrecorded: !options.recorded,
			}),
		id,
	);
	const podId = provider.pods[0]?.id;
	if (!podId) throw new Error("no pod");
	return { home, root, provider, ref: lease.ref, podId };
}

const podNotes = async (svc: ProjectServices) =>
	(await svc.inbox.list()).filter((i) => i.id.startsWith("host_grant:pods"));

describe("a RunPod run its project records", () => {
	test("is observed and adopted, with no note, and its Pod can be disposed of", async () => {
		const seeded = await seedPodRun({ recorded: true });
		const o = await serve(
			seeded.home,
			[{ name: "demo", root: seeded.root }],
			fakes(),
			seeded.provider,
		);
		const svc = o.get("demo");
		await o.runpod.reconcile("test");
		expect(seeded.provider.deletes).toEqual([]);
		expect(o.runpod.gate.status().open).toBe(true);
		expect(await podNotes(svc)).toEqual([]);
		expect(await remoteNotes(svc)).toEqual([]);
		expect(await o.runpod.observe(seeded.ref)).not.toBeNull();
		await o.runpod.command(seeded.ref, "x/dispose", {
			type: "dispose",
			reason: "run ended",
		});
		expect(seeded.provider.deletes).toEqual([seeded.podId]);
	});
});

describe("a RunPod Pod nobody can attribute", () => {
	test("is left running; the note names it with no command, and the banner says why", async () => {
		const seeded = await seedPodRun({ recorded: false });
		const o = await serve(
			seeded.home,
			[{ name: "demo", root: seeded.root }],
			fakes(),
			seeded.provider,
		);
		const svc = o.get("demo");
		// A pass over it is complete: nothing failed.
		await o.runpod.reconcile("test");
		expect(seeded.provider.deletes).toEqual([]);
		const gate = o.runpod.gate.status();
		expect(gate.open).toBe(false);
		expect(JSON.stringify(gate)).not.toContain("configured but unavailable");
		const [note] = await podNotes(svc);
		expect(note?.detail).toContain(seeded.podId);
		expect(note?.detail).not.toContain("runpodctl");
		expect(note?.hostTarget).toBe("runpod");
	});

	test("detaching another project is not an error because of it", async () => {
		const seeded = await seedPodRun({ recorded: false });
		const o = await serve(
			seeded.home,
			[{ name: "demo", root: seeded.root }],
			fakes(),
			seeded.provider,
		);
		await o.attach({ name: "second", root: await repo() });
		await o.detach("second");
		expect(seeded.provider.deletes).toEqual([]);
	});

	/** Pods provisioned as the older version did: every owner trusted. */
	async function provisioned(owners: readonly string[]) {
		const provider = new FakeRunPodProvider();
		const { account, home } = await accountFixture(provider);
		dirs.push(home);
		await account.start();
		const pods: string[] = [];
		for (const [index, owner] of owners.entries()) {
			const lease = await account.putLeaseIntent(
				testIntent(`run-${index}`, owner),
			);
			await account.command(lease.ref, `${index}/provision`, {
				type: "provision",
			});
			pods.push(provider.pods.at(-1)?.id as string);
			await Bun.sleep(2);
		}
		await account.stop();
		return { provider, home, pods };
	}

	const later = async (
		seeded: Awaited<ReturnType<typeof provisioned>>,
		maxConcurrentPods: number,
	) =>
		(
			await accountFixture(seeded.provider, {
				mfwHome: seeded.home,
				policy: { ...reconcilePolicy, maxConcurrentPods },
				isBoundOwner: (owner) => owner.projectId !== "nobody",
				resolveOwner: async () => ({
					state: "active",
					projectName: "mine",
					holdsResult: false,
				}),
			})
		).account;

	test("the account's caps are still enforced on the Pods mfw may delete", async () => {
		const seeded = await provisioned(["nobody", "mine", "mine"]);
		const account = await later(seeded, 2);
		await account.reconcile("test");
		// The newest of mfw's own goes; the one nobody owns is never the one.
		expect(seeded.provider.deletes).toEqual([seeded.pods[2] as string]);
		expect(account.capNotEnforced()).toBeNull();
		await account.stop();
	});

	test("caps that cannot be met are said, not silently dropped", async () => {
		const seeded = await provisioned(["nobody", "nobody", "mine"]);
		const account = await later(seeded, 1);
		await account.reconcile("test");
		expect(seeded.provider.deletes).toEqual([seeded.pods[2] as string]);
		expect(account.capNotEnforced()).toContain("not being enforced");
		expect(account.gate.status().open).toBe(false);
		await account.stop();
	});

	test("the desk's note says the caps are not being enforced", async () => {
		const seeded = await seedPodRun({ recorded: false });
		// Four live Pods against the stored cap of three, none of them anyone's.
		for (const name of ["second-pod", "third-pod", "fourth-pod"])
			seeded.provider.pods.push(
				untrackedPod(name, `run-of-${name}`, crypto.randomUUID()),
			);
		const o = await boot({
			projects: [{ name: "demo", root: seeded.root }],
			mfwHome: seeded.home,
			log: fakes().log,
			autostart: false,
			runpod: reconcilePolicy,
			runpodClient: seeded.provider,
		});
		running.push(o);
		await o.runpod.reconcile("test");
		expect(seeded.provider.deletes).toEqual([]);
		const [note] = await podNotes(o.get("demo"));
		expect(note?.detail).toContain("not being enforced");
		expect(note?.detail).toContain("second-pod");
	});
});
