import { existsSync, readFileSync } from "node:fs";
import "./support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runGroups } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { git } from "../src/git.ts";
import { LocalExecutionTarget } from "../src/local-execution-target.ts";
import type { CloneRunWorkspace } from "../src/run-workspace/clone-impl.ts";
import {
	configureRunWorkspace,
	createRunWorkspace,
	newestImportedWork,
	projectWorkspacePort,
	runWorkspaceOptions,
} from "../src/run-workspace/factory.ts";
import { sweepRoleClones } from "../src/run-workspace/role-clone.ts";
import { VerifierClones } from "../src/run-workspace/verifier-clone.ts";
import { type GroupFixture, groupFixture } from "./support/group-fixture.ts";

/**
 * The one copy of a run's work, and every path that deletes a run's clone or
 * run directory. The run here is one the host cannot take a result from and
 * that nothing on disk speaks for: what a remote run is, and what a local one
 * becomes once its run directory has gone. Only the clone's own record is left
 * to say that it holds work.
 */

let fx: GroupFixture | undefined;
afterEach(async () => {
	await fx?.cleanup();
	fx = undefined;
}, 60_000);

const ENDED = ["completed", "failed", "killed", "finalize_error"];
const OWNER = "human" as const;

/** The host has no snapshot to take of `held`, and no file of theirs says so. */
function holdBack(f: GroupFixture, held: ReadonlySet<string>) {
	const options = runWorkspaceOptions(f.root);
	if (!options?.finalSnapshot) throw new Error("not attached");
	const real = options.finalSnapshot;
	configureRunWorkspace(f.root, {
		...options,
		finalSnapshot: {
			available: (id) => (held.has(id) ? false : real.available(id)),
			run: (id) => real.run(id),
		},
	});
}

interface Victim {
	f: GroupFixture;
	runId: string;
	taskId: string;
	tree: string;
}

/** The agent's own committed file, still only in the clone. */
const kept = (v: Victim) =>
	existsSync(join(v.tree, "feature.txt")) &&
	readFileSync(join(v.tree, "feature.txt"), "utf8").includes(v.runId);

async function untaken(
	opts: { live?: (v: Victim) => Promise<void> } = {},
): Promise<Victim> {
	const f = await groupFixture();
	fx = f;
	const held = new Set<string>();
	holdBack(f, held);
	// Alive after its commit, so it can be killed with the work in place.
	if (opts.live) await f.control({ lingerMs: 60_000 });
	const taskId = await f.task("remote work");
	const spawned = await f.spawn(taskId);
	const [runId] = (spawned.result?.runIds ?? []) as string[];
	if (!runId) throw new Error("no run");
	held.add(runId);
	await f.svc.scheduler.tick();
	const run = await f.svc.registry.get(runId);
	const v = { f, runId, taskId, tree: run?.workspacePath as string };
	await f.until(async () => existsSync(join(v.tree, "feature.txt")), {
		what: "the agent's work",
	});
	await opts.live?.(v);
	await f.until(
		async () => {
			const row = await f.svc.registry.get(runId);
			return ENDED.includes(row?.state ?? "");
		},
		{ what: "the run to settle", timeoutMs: 60_000 },
	);
	return v;
}

/** What gc of an older build, or a person, leaves: no run directory at all. */
const dropRunDir = (v: Victim) =>
	rm(v.f.svc.registry.runDir(v.runId), { recursive: true, force: true });

const quietly = (p: Promise<unknown>) =>
	p.then(
		() => null,
		(e: Error) => e,
	);

/** Every way a settled run's clone, or what speaks for it, is deleted. */
const PATHS: [string, (v: Victim) => Promise<unknown>][] = [
	[
		"maintenance gc: workspace removal and run-directory pruning",
		(v) => v.f.svc.maintenance.gc({ keepRuns: 0, retentionDays: 0 }),
	],
	[
		"the maintenance tick",
		(v) => v.f.svc.maintenance.tick(undefined, { exclusive: true }),
	],
	[
		"discarding the run",
		(v) => v.f.svc.lifecycle.discardRun(v.runId, OWNER, "discard"),
	],
	[
		"discarding the task",
		(v) => v.f.svc.lifecycle.discardTask(v.taskId, OWNER),
	],
	[
		"closing the task with discard",
		(v) =>
			v.f.svc.tasks.move(v.taskId, "done", OWNER, "close", { discard: true }),
	],
	[
		"archiving the task with discard",
		(v) =>
			v.f.svc.tasks.move(v.taskId, "archived", OWNER, "drop", {
				discard: true,
			}),
	],
	[
		"a forced removal",
		async (v) => {
			const run = await v.f.svc.registry.get(v.runId);
			return createRunWorkspace(v.f.root).remove(
				{
					path: v.tree,
					branch: run?.branch as string,
					baseSha: run?.baseSha as string,
				},
				{ force: true, deleteBranch: true },
			);
		},
	],
	[
		"rolling back a preparation",
		async (v) => {
			const run = await v.f.svc.registry.get(v.runId);
			const target = new LocalExecutionTarget({
				projectRoot: v.f.root,
				workspaces: {
					...projectWorkspacePort(v.f.root),
					remove: (handle: Parameters<CloneRunWorkspace["remove"]>[0]) =>
						createRunWorkspace(v.f.root).remove(handle, { force: true }),
				},
			} as never);
			return target.rollbackPreparation(
				{ reuse: null } as never,
				{
					workspace: {
						canonicalPath: v.tree,
						executionPath: v.tree,
						branch: run?.branch as string,
						baseSha: run?.baseSha as string,
					},
				} as never,
			);
		},
	],
	[
		"a restart, its reconcile and its sweeps",
		async (v) => {
			await v.f.restart();
			holdBack(v.f, new Set([v.runId]));
			await v.f.svc.supervisor.pass();
			const workspaces = join(v.f.home, "workspaces");
			await sweepRoleClones(v.f.root, async () => false, {
				launchGraceMs: 0,
				orphanAgeMs: 0,
			});
			await new VerifierClones({
				workspaceRoot: workspaces,
				primaryRoot: v.f.root,
				orphanAgeMs: 0,
			}).sweep();
		},
	],
	["detaching the project", (v) => v.f.orchestrator.detach("grp")],
];

describe("work only the clone holds", () => {
	test.each(PATHS)(
		"outlives %s, with its run directory gone",
		async (_name, path) => {
			const v = await untaken();
			await dropRunDir(v);
			// A refusal is as good as a no-op here: only the work matters.
			await quietly(path(v));
			expect(kept(v)).toBe(true);
		},
		120_000,
	);

	test("outlives a scope watchdog kill", async () => {
		const v = await untaken({
			live: async ({ f, runId }) => {
				const run = await f.svc.registry.get(runId);
				await (
					f.svc.supervisor as unknown as {
						kill(r: unknown, why: string, stats: unknown): Promise<void>;
					}
				).kill(run, "watchdog-scope", { killed: [] });
			},
		});
		expect((await v.f.svc.registry.get(v.runId))?.killReason).toBe(
			"watchdog-scope",
		);
		await v.f.svc.maintenance.gc({ keepRuns: 0, retentionDays: 0 });
		expect(kept(v)).toBe(true);
	}, 120_000);

	test("outlives losing to another attempt", async () => {
		const f = await groupFixture();
		fx = f;
		const held = new Set<string>();
		holdBack(f, held);
		const taskId = await f.task("compete");
		const proposed = await f.act("spawn_attempts", {
			taskId,
			variants: [{ model: "sonnet" }, { model: "opus" }],
			selection: "first_verified",
		});
		const [first, second] = (proposed.result?.runIds ?? []) as string[];
		const groupId = String(proposed.result?.groupId);
		held.add(second as string);
		await f.svc.scheduler.tick();
		const loser = await f.svc.registry.get(second as string);
		const v = {
			f,
			taskId,
			runId: second as string,
			tree: loser?.workspacePath as string,
		};
		await f.until(
			async () => {
				await f.svc.mergeQueue.tick();
				const [g] = await f.svc.handle.db
					.select()
					.from(runGroups)
					.where(eq(runGroups.id, groupId));
				const row = await f.svc.registry.get(v.runId);
				return g?.status === "merged" && ENDED.includes(row?.state ?? "");
			},
			{ what: "the winner to merge", timeoutMs: 90_000 },
		);
		expect((await git(["show", "main:feature.txt"], f.root)).stdout).toContain(
			first as string,
		);
		await f.svc.supervisor.pass();
		await dropRunDir(v);
		await f.svc.supervisor.pass();
		await f.svc.maintenance.gc({ keepRuns: 0, retentionDays: 0 });
		expect(kept(v)).toBe(true);
	}, 180_000);

	test("keeps its run directory through gc: a later import may need it", async () => {
		const v = await untaken();
		const dir = v.f.svc.registry.runDir(v.runId);
		await v.f.svc.maintenance.gc({ keepRuns: 0, retentionDays: 0 });
		expect(existsSync(dir)).toBe(true);
	}, 120_000);

	test("is not continued from the base, before or after its run directory goes", async () => {
		const v = await untaken();
		for (const step of [async () => {}, () => dropRunDir(v)]) {
			await step();
			await expect(newestImportedWork(v.f.root, v.tree)).rejects.toThrow(
				"cannot be saved",
			);
		}
	}, 120_000);

	// "I cannot tell" is never "nothing there".
	test.each([
		["a record that is not readable", "not json"],
		["a record that says nothing about the work", "strip"],
	])(
		"is kept through a discard with %s",
		async (_what, body) => {
			const v = await untaken();
			await dropRunDir(v);
			const marker = join(dirname(v.tree), "mfw-workspace.json");
			if (body === "strip") {
				const { work: _work, ...rest } = JSON.parse(
					readFileSync(marker, "utf8"),
				);
				await writeFile(marker, JSON.stringify(rest));
			} else await writeFile(marker, body);
			await quietly(v.f.svc.lifecycle.discardRun(v.runId, OWNER, "discard"));
			await quietly(v.f.svc.maintenance.gc({ keepRuns: 0, retentionDays: 0 }));
			expect(kept(v)).toBe(true);
		},
		120_000,
	);
});
