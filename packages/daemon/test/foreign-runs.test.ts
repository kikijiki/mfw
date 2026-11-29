/**
 * A run that is not this repository's is left alone: its row is held, nothing
 * of it is stopped, swept, read or finalized. Real tmux on the test run's
 * private socket, and harmless processes under temporary folders carrying a
 * random run id, so a machine-wide match can only ever find these.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { access, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { ulid } from "@mfw/db/ids";
import { mergeJobs, runs } from "@mfw/db/schema";
import { boot } from "../src/boot.ts";
import { git } from "../src/git.ts";
import { findLeftoverProcesses } from "../src/leftover-processes.ts";
import { silentLogger } from "../src/log.ts";
import { isOwnRunPath } from "../src/ownership.ts";
import type { Orchestrator } from "../src/services.ts";
import {
	cleanDirs,
	copyKnownBefore,
	repo,
	seedLegacy,
	temp,
} from "./support/legacy-upgrade.ts";
import { OWNER } from "./support/owner.ts";

const SOCKET = process.env.MFW_TMUX_SOCKET as string;
const tmux = (...args: string[]) =>
	Bun.spawnSync(["tmux", "-L", SOCKET, ...args]);

const running: Orchestrator[] = [];
const sessions: string[] = [];
const agents: number[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const name of sessions.splice(0)) tmux("kill-session", "-t", `=${name}`);
	// Only the processes this file started.
	for (const pid of agents.splice(0))
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	await cleanDirs();
});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const there = (path: string) =>
	access(path).then(
		() => true,
		() => false,
	);

/**
 * A harmless "agent" in a tmux session started in `runDir`, marked with the
 * run id like a real one. The returned pid is proven to be found by the sweep's
 * own scan (the canary): a test that kills nothing because it started nothing
 * would pass for the wrong reason.
 */
async function liveAgent(runId: string, runDir: string): Promise<number> {
	if (!SOCKET || SOCKET === "mfw") throw new Error("needs a private socket");
	await mkdir(runDir, { recursive: true });
	const script = join(await temp("mfw-agent-"), "agent.ts");
	await writeFile(script, "await Bun.sleep(120_000);\n");
	const started = tmux(
		"new-session",
		"-d",
		"-s",
		`mfw_${runId}`,
		"-c",
		runDir,
		"-e",
		`MFW_RUN_ID=${runId}`,
		`exec ${process.execPath} ${script}`,
	);
	expect(started.exitCode).toBe(0);
	sessions.push(`mfw_${runId}`);
	const deadline = Date.now() + 5_000;
	for (;;) {
		const found = await findLeftoverProcesses({
			id: runId,
			workspacePath: null,
			owner: { token: "canary", unmarked: true },
		});
		const agent = found.find((p) => p.command.includes(script));
		if (agent) {
			agents.push(agent.pid);
			return agent.pid;
		}
		if (Date.now() > deadline) throw new Error("the canary agent never ran");
		await Bun.sleep(50);
	}
}

async function serve(
	home: string,
	projects: { name: string; root: string }[],
): Promise<Orchestrator> {
	const o = await boot({
		projects,
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" },
	});
	running.push(o);
	return o;
}

/** Everything the server does by itself for a project, a few times over. */
async function supervise(o: Orchestrator, name: string) {
	const svc = o.get(name);
	let errors = 0;
	for (let i = 0; i < 4; i++) {
		await svc.admission.reconcile();
		await svc.supervisor.reconcile();
		errors += (await svc.supervisor.pass()).errors;
	}
	return errors;
}

async function original(shape: { kind: string; workspace: boolean }) {
	const runId = ulid();
	const home = await temp("mfw-up-home-");
	const root = await repo();
	const tree = join(root, ".mfw", "runs", runId, "tree");
	const leaseId = (await seedLegacy(
		home,
		root,
		async (legacy) =>
			(
				await legacy.run({
					runId,
					semaphores: ["serial"],
					workspacePath: tree,
				})
			).leaseId,
	)) as string;
	const runDir = join(root, ".mfw", "runs", runId);
	const agent = await liveAgent(runId, runDir);
	if (shape.workspace) {
		await mkdir(tree, { recursive: true });
		await writeFile(join(tree, "work-in-progress.ts"), "export {};\n");
	}
	if (shape.kind !== "task") {
		const db = await openProjectDb(join(root, ".mfw"));
		await db.client.execute({
			sql: "UPDATE runs SET kind=?",
			args: [shape.kind],
		});
		db.close();
	}
	return { home, root, runId, runDir, tree, agent, leaseId };
}

describe("a copy the older version ran, while the original's local run is live", () => {
	for (const shape of [
		{ kind: "task", workspace: true },
		{ kind: "task", workspace: false },
		{ kind: "repair", workspace: true },
		{ kind: "plan", workspace: true },
	])
		test(`holds its row and stops nothing by itself (${shape.kind}, workspace ${shape.workspace ? "on disk" : "gone"})`, async () => {
			const it = await original(shape);
			const copy = await copyKnownBefore(it.home, it.root);
			const o = await serve(it.home, [
				{ name: "original", root: it.root },
				{ name: "copy", root: copy },
			]);
			// A desk whose checks nobody has accepted asks about that too. This
			// one's owner has, so the held run is the only question there is.
			const queue = o.get("copy").mergeQueue;
			await queue.acceptProjectChecks(
				OWNER,
				(await queue.projectChecks()).hash,
			);

			expect(await supervise(o, "copy")).toBe(0);

			expect(alive(it.agent)).toBe(true);
			expect(tmux("has-session", "-t", `=mfw_${it.runId}`).exitCode).toBe(0);
			const svc = o.get("copy");
			expect((await svc.registry.get(it.runId))?.state).toBe("running");
			expect((await o.get("original").registry.get(it.runId))?.state).toBe(
				"running",
			);
			if (shape.workspace)
				expect(await there(join(it.tree, "work-in-progress.ts"))).toBe(true);
			expect(
				(await o.hostResources.coordinator.store.lease(it.leaseId))?.state,
			).toBe("active");
			const notes = (await svc.inbox.list()).filter((i) =>
				i.id.startsWith("host_grant:remote_run"),
			);
			expect(notes.map((n) => n.runId)).toEqual([it.runId]);
			// It holds its place here until the owner acts, so it waits on the
			// desk and cannot be put away.
			expect([notes[0]?.severity, notes[0]?.attention]).toEqual([
				"attention",
				"act",
			]);
			expect(notes[0]?.card?.options.map((o) => o.id)).toEqual([
				"stop_remote",
				"open",
			]);
			expect(notes[0]?.title).toBe(
				"a run here is held: it may be another folder's",
			);
			// And it is the only thing this desk asks.
			expect(
				(await svc.inbox.list())
					.filter((i) => i.attention === "act")
					.map((i) => i.id),
			).toEqual([notes[0]?.id as string]);
			expect(notes[0]?.detail).toContain("another folder");
			expect(notes[0]?.detail).not.toContain("pkill");
			expect(notes[0]?.detail).not.toContain("tmux kill");
		});

	test("Stop, steering and detaching the copy leave the original's agent running", async () => {
		const it = await original({ kind: "repair", workspace: true });
		const copy = await copyKnownBefore(it.home, it.root);
		const o = await serve(it.home, [
			{ name: "original", root: it.root },
			{ name: "copy", root: copy },
		]);
		const svc = o.get("copy");

		await svc.engine.stop(it.runId);
		await expect(svc.engine.hold(it.runId, true)).rejects.toThrow();
		await expect(svc.engine.killRun(it.runId, "manual")).rejects.toThrow();
		await supervise(o, "copy");
		expect(alive(it.agent)).toBe(true);

		// Even the owner's word that it is gone sweeps nothing of another folder.
		await svc.engine.confirmRemoteGone(it.runId);
		expect(await supervise(o, "copy")).toBe(0);
		expect(alive(it.agent)).toBe(true);
		expect(tmux("has-session", "-t", `=mfw_${it.runId}`).exitCode).toBe(0);
		expect(await there(join(it.tree, "work-in-progress.ts"))).toBe(true);

		await o.detach("copy");
		expect(alive(it.agent)).toBe(true);
	});
});

describe("a run whose session was started in another folder", () => {
	test("is held even when its row reads as this repository's own", async () => {
		const runId = ulid();
		const home = await temp("mfw-up-home-");
		const root = await repo();
		await seedLegacy(home, root, async (legacy) => {
			await legacy.run({ runId, semaphores: ["serial"] });
		});
		const elsewhere = join(await temp("mfw-other-"), ".mfw", "runs", runId);
		const agent = await liveAgent(runId, elsewhere);
		const o = await serve(home, [{ name: "demo", root }]);

		expect(await supervise(o, "demo")).toBe(0);
		expect(alive(agent)).toBe(true);
		expect((await o.get("demo").registry.get(runId))?.state).toBe("running");
		await o.get("demo").engine.stop(runId);
		expect(alive(agent)).toBe(true);
	});
});

describe("a copy the older version ran, with a merge of the original's still waiting", () => {
	for (const state of ["queued", "merging"] as const)
		test(`neither lands, records nor ends it (${state})`, async () => {
			const runId = ulid();
			const home = await temp("mfw-up-home-");
			const root = await repo();
			await seedLegacy(home, root, async (legacy) => {
				await legacy.run({
					runId,
					semaphores: ["serial"],
					workspacePath: null,
				});
			});
			const base = (await git(["rev-parse", "HEAD"], root)).stdout.trim();
			await git(["commit", "-q", "--allow-empty", "-m", "work"], root);
			const work = (await git(["rev-parse", "HEAD"], root)).stdout.trim();
			const db = await openProjectDb(join(root, ".mfw"));
			await db.db.update(runs).set({ state: "merging", baseSha: base });
			await db.db.insert(mergeJobs).values({
				runId,
				branch: "main",
				targetBranch: "main",
				state,
				verifiedSha: work,
				enqueuedAt: new Date(),
				updatedAt: new Date(),
			});
			db.close();
			const copy = await copyKnownBefore(home, root);
			const o = await serve(home, [{ name: "copy", root: copy }]);
			const queue = o.get("copy").mergeQueue;

			await queue.resetInFlight();
			expect(await queue.tick()).toBe("idle");

			const [job] = await o.get("copy").handle.db.select().from(mergeJobs);
			expect(job?.state).toBe(state);
			expect((await o.get("copy").registry.get(runId))?.state).toBe("merging");
		});
});

describe("a run whose row names a folder in another repository", () => {
	async function pointedElsewhere(state: "running" | "ended") {
		const runId = ulid();
		const home = await temp("mfw-up-home-");
		const root = await repo();
		const other = await repo();
		const tree = join(other, ".mfw", "runs", runId, "tree");
		await mkdir(tree, { recursive: true });
		const report = join(tree, "MFW_REPORT.json");
		await writeFile(report, '{"summary":"the other repository\'s"}');
		await seedLegacy(home, root, async (legacy) => {
			await legacy.run({ runId, semaphores: ["serial"] });
		});
		const db = await openProjectDb(join(root, ".mfw"));
		await db.db
			.update(runs)
			.set({ workspacePath: tree, targetExecutionPath: tree, state });
		db.close();
		const o = await serve(home, [{ name: "demo", root }]);
		return { runId, report, svc: o.get("demo"), o };
	}

	for (const state of ["running", "ended"] as const)
		test(`is held without errors, and nothing there is read or changed (${state})`, async () => {
			const it = await pointedElsewhere(state);

			expect(await supervise(it.o, "demo")).toBe(0);

			const row = await it.svc.registry.get(it.runId);
			expect(row?.state).toBe(state);
			expect([row?.workspacePath, row?.targetExecutionPath]).toEqual([
				null,
				null,
			]);
			expect(row && (await it.svc.engine.outOfReach(row))).toBe(true);
			expect(await there(it.report)).toBe(true);
			// No screen or tool is handed the other repository's folder either.
			expect(
				(await it.svc.registry.list({})).map((r) => r.workspacePath),
			).toEqual([null]);
		});

	test("a link inside the repository that leads out of it is outside it", async () => {
		const root = await repo();
		const other = await repo();
		const places = { root, workspaceRoot: await temp("mfw-clones-") };
		await symlink(other, join(root, "way-out"));
		expect(isOwnRunPath(join(root, "way-out", "tree"), places)).toBe(false);
		expect(isOwnRunPath(join(root, "sub", "tree"), places)).toBe(true);
		expect(isOwnRunPath(join(root, "..", "x"), places)).toBe(false);
		const clone = join(places.workspaceRoot, "R1");
		expect(isOwnRunPath(join(clone, "tree"), places)).toBe(true);
		await mkdir(clone);
		await writeFile(
			join(clone, "mfw-workspace.json"),
			JSON.stringify({ primaryRoot: other }),
		);
		expect(isOwnRunPath(join(clone, "tree"), places)).toBe(false);
		await writeFile(join(clone, "mfw-workspace.json"), "not json");
		expect(isOwnRunPath(join(clone, "tree"), places)).toBe(false);
	});
});
