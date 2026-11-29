import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { ulid } from "@mfw/db/ids";
import { dispatchAdmissions, engineKv, resources } from "@mfw/db/schema";
import {
	combinedWith,
	policyDigest,
	projectChecksOf,
} from "../../src/check-policy.ts";
import { git } from "../../src/git.ts";
import {
	type MergeApproval,
	mergeApprovalKey,
} from "../../src/merge-approval.ts";
import { projectClaim, projectPoolId } from "../../src/resources/claims.ts";
import { openResourceStore } from "../../src/resources/store.ts";
import type { Claim } from "../../src/resources/types.ts";
import { RunRegistry } from "../../src/run-registry.ts";

/**
 * Data as the version before project bindings stored it: everything on the
 * host and in a project's own database is filed under the bare identity of
 * `.mfw/state/project.json`, and the host's project row states no canonical
 * root.
 */

export const dirs: string[] = [];

/**
 * What an approval on the review screen keeps, for a merge job a test inserts
 * by hand, in a project whose checks nobody has changed. A job with no record
 * of the checks it covers is withdrawn, which is not what these tests are about.
 */
export async function approvedOnReview(
	db: ProjectDbHandle["db"],
	runId: string,
	commit: string,
): Promise<void> {
	const saved = projectChecksOf({});
	const approval: MergeApproval = {
		by: "owner:review",
		runId,
		commit,
		verified: false,
		at: Date.now(),
		card: null,
		substance: null,
		checks: combinedWith(saved, null),
		policies: [policyDigest(saved)],
		ownerReviewed: true,
	};
	await db.insert(engineKv).values({
		key: mergeApprovalKey(runId),
		value: approval,
		updatedAt: new Date(),
	});
}

export async function cleanDirs(): Promise<void> {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
}

export async function temp(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	dirs.push(dir);
	return dir;
}

export async function repo(): Promise<string> {
	const root = await temp("mfw-up-repo-");
	await git(["init", "-q", "-b", "main", "."], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "app.ts"), "export const x = 1;\n");
	await git(["add", "app.ts"], root);
	await git(["commit", "-qm", "init"], root);
	return root;
}

/**
 * A copy the older version already ran as a project of its own: given a new
 * identity, attached, and so known to this machine at its own path. Its
 * database still records the original's runs, leases and ids, and the upgrade
 * takes it as the copy's, so every one of those ids reaches the host ledger.
 */
export async function copyKnownBefore(
	home: string,
	original: string,
): Promise<string> {
	const copy = join(await temp("mfw-up-copy-"), "repo");
	await cp(original, copy, { recursive: true });
	const id = crypto.randomUUID();
	await writeFile(
		join(copy, ".mfw", "state", "project.json"),
		JSON.stringify({ id, createdAt: 1 }),
	);
	const store = await openResourceStore(home, {
		processBootId: "before-upgrade",
		kernelBootId: null,
	});
	try {
		await store.registerProject({
			id,
			createdAt: 1,
			root: copy,
			displayName: "copy",
			metadata: { integrationBranch: "main" },
		});
	} finally {
		store.close();
	}
	return copy;
}

export interface LegacyRun {
	runId: string;
	taskId?: string;
	/** Project semaphores it holds (or waits for), each with `max` slots. */
	semaphores?: string[];
	max?: number;
	/** Host or account claims held beside them. */
	claims?: Claim[];
	target?: "local" | "ssh" | "runpod";
	targetLeaseRef?: string;
	targetExecutionPath?: string;
	/** The local clone; the repository itself when not given, none when null. */
	workspacePath?: string | null;
	hostId?: string;
	/** Not granted: a queued task, with a waiter and no run. */
	queued?: boolean;
	/** The project's database does not record it: nobody can say whose it is. */
	unrecorded?: boolean;
}

export interface Legacy {
	id: string;
	/** Seeds one run (or queued task) and returns its host lease id. */
	run(spec: LegacyRun): Promise<{ leaseId: string | null; waiterId: string }>;
}

/** Writes what the older version would have left behind for the repository at `root`. */
export async function seedLegacy<T>(
	home: string,
	root: string,
	seed: (legacy: Legacy) => Promise<T>,
	id: string = crypto.randomUUID(),
): Promise<T> {
	await mkdir(join(root, ".mfw", "state"), { recursive: true });
	await writeFile(
		join(root, ".mfw", "state", "project.json"),
		JSON.stringify({ id, createdAt: 1 }),
	);
	const store = await openResourceStore(home, {
		processBootId: "before-upgrade",
		kernelBootId: null,
	});
	const handle = await openProjectDb(join(root, ".mfw"));
	try {
		await store.registerProject({
			id,
			createdAt: 1,
			root,
			displayName: "demo",
			metadata: { integrationBranch: "main" },
		});
		const registry = new RunRegistry({
			handle,
			bus: new EventBus(),
			runsDir: join(root, ".mfw", "runs"),
		});
		const defined = new Set<string>();
		return await seed({
			id,
			async run(spec) {
				const taskId = spec.taskId ?? `T-${spec.runId}`;
				const max = spec.max ?? 1;
				const claims: Claim[] = [...(spec.claims ?? [])];
				for (const name of spec.semaphores ?? []) {
					if (!defined.has(name)) {
						defined.add(name);
						await store.definePool({
							id: projectPoolId(id, name),
							title: name,
							dimensions: [
								{
									kind: "slot",
									name: "slot",
									total: max,
									units: Array.from({ length: max }, (_, i) => `s${i}`),
								},
							],
						});
						await handle.db
							.insert(resources)
							.values({
								id: name,
								name,
								type: "fixed",
								cost: "free",
								maxConcurrent: max,
								createdAt: new Date(),
							})
							.onConflictDoNothing();
					}
					claims.push(projectClaim(id, name));
				}
				const admissionId = ulid();
				const requestKey = `${id}/${taskId}/${admissionId}`;
				const waiter = await store.putWaiter({
					requestKey,
					projectId: id,
					claims,
				});
				let leaseId: string | null = null;
				let fence: number | null = null;
				if (!spec.queued) {
					const granted = await store.tryGrant(waiter.id);
					if ("kind" in granted)
						throw new Error(`not granted: ${JSON.stringify(granted)}`);
					const remote = spec.target === "ssh" || spec.target === "runpod";
					await store.activate(
						granted.id,
						granted.fence,
						spec.runId,
						15 * 60_000,
						{
							runId: spec.runId,
							sessionId: remote ? "remote:ssh" : `mfw_${spec.runId}`,
							kernelBootId: null,
						},
					);
					leaseId = granted.id;
					fence = granted.fence;
				}
				if (!spec.unrecorded) {
					if (!spec.queued) {
						await registry.create({
							id: spec.runId,
							kind: "task",
							taskId,
							label: `run ${spec.runId}`,
							model: "sonnet",
							cwd: root,
							...(spec.workspacePath === null
								? {}
								: {
										workspacePath: spec.workspacePath ?? root,
										branch: "mfw/x",
										baseSha: "0".repeat(40),
									}),
							executionTarget: spec.target ?? "local",
							targetProjectId: id,
							...(spec.targetLeaseRef
								? { targetLeaseRef: spec.targetLeaseRef }
								: {}),
							...(spec.targetExecutionPath
								? { targetExecutionPath: spec.targetExecutionPath }
								: {}),
							...(spec.hostId ? { hostId: spec.hostId } : {}),
						});
						await registry.transition(spec.runId, "running");
					}
					await handle.db.insert(dispatchAdmissions).values({
						id: admissionId,
						taskId,
						runId: spec.runId,
						actor: "scheduler",
						state: spec.queued ? "waiting_host" : "launched",
						requestKey,
						requirementsHash: "seeded",
						resolution: {
							kind: spec.target ?? "local",
							requirements: {
								projectSemaphores: (spec.semaphores ?? []).map((name) => ({
									scope: "project",
									id: name,
									amount: 1,
								})),
								executionHost: [],
								localStaging: [],
								targetCapacity: [],
							},
						},
						waiterId: waiter.id,
						waiterGeneration: String(waiter.sequence),
						hostLeaseId: leaseId,
						hostFence: fence === null ? null : String(fence),
						createdAt: new Date(),
						updatedAt: new Date(),
					});
				}
				return { leaseId, waiterId: waiter.id };
			},
		});
	} finally {
		handle.close();
		store.close();
	}
}
