/**
 * No run is ever held silently or for ever: every run state against every way
 * a run can be judged not this repository's. Each case either moves on by
 * itself, or the desk has a note about it whose action ends the hold. Finished
 * work is never held only because its remote machine or clone is out of reach.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { ulid } from "@mfw/db/ids";
import {
	brainActions,
	dispatchAdmissions,
	mergeJobs,
	type RunState,
	runs,
} from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { runAdoptCommand } from "../src/adopt-cli.ts";
import { boot } from "../src/boot.ts";
import { git } from "../src/git.ts";
import type { InboxItem } from "../src/inbox.ts";
import { silentLogger } from "../src/log.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import {
	approvedOnReview,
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

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const name of sessions.splice(0)) tmux("kill-session", "-t", `=${name}`);
	await cleanDirs();
});

/**
 * The merge job a run can have waiting, in every state a job can wait in.
 * "parked, out of retries" is a parked job the queue has given up on, and
 * "held for approval" one that changes what the host executes.
 */
type Job =
	| "queued"
	| "merging"
	| "rebasing"
	| "reverifying"
	| "parked"
	| "parked, out of retries"
	| "held for approval";

interface Shape {
	state: RunState;
	job: Job | null;
}

/** Each state a run can be in, with each job it can have waiting. */
const SHAPES: Shape[] = [
	{ state: "starting", job: null },
	{ state: "running", job: null },
	{ state: "ended", job: null },
	{ state: "finalizing", job: null },
	{ state: "merging", job: "queued" },
	{ state: "merging", job: "merging" },
	{ state: "merging", job: "rebasing" },
	{ state: "merging", job: "reverifying" },
	{ state: "merging", job: "parked" },
	{ state: "merging", job: "parked, out of retries" },
	{ state: "merging", job: "held for approval" },
	// A crash between the run's last state change and its job.
	{ state: "merging", job: null },
	// A crash the other way round: the job is there, the run never moved on.
	{ state: "running", job: "queued" },
	{ state: "finalizing", job: "queued" },
	// Accepted at review: the run is over and its job still waits.
	{ state: "completed", job: "queued" },
	{ state: "completed", job: "parked" },
	{ state: "completed", job: null },
	{ state: "failed", job: null },
	{ state: "killed", job: null },
	{ state: "interrupted", job: null },
	{ state: "rate_limited", job: null },
	{ state: "needs_review", job: null },
	{ state: "finalize_error", job: null },
];

const LIVE: readonly RunState[] = [
	"starting",
	"running",
	"ended",
	"finalizing",
];

/** Every way a run can be judged not this repository's. */
const REASONS = [
	/** Its row names another binding, and this machine has no record of one. */
	"row names another project",
	/** Its clone was under a folder that is not there (a renamed mfw home). */
	"clone folder gone",
	/** Its recorded folder exists, inside another repository. */
	"folder in another repository",
	/** A session of its name was started in another folder (local runs only). */
	"session started elsewhere",
	/** This machine's own records give the run to another repository. */
	"host records another repository",
] as const;
type Reason = (typeof REASONS)[number];

/** Only this one makes the finished work somebody else's to land. */
const claimedElsewhere = (reason: Reason) =>
	reason === "host records another repository";

interface Seeded extends Shape {
	runId: string;
	leaseId: string;
	file: string;
}

/** The job's row. A held job always has its card, so mfw's own queue raises it: seeded as one only where the queue never takes the job. */
function jobRow(job: Job, claimed: boolean) {
	if (job === "parked") return { state: "parked" as const, parkRetries: 1 };
	if (job === "parked, out of retries")
		return { state: "parked" as const, parkRetries: 3 };
	if (job === "held for approval")
		return {
			state: claimed ? ("held" as const) : ("queued" as const),
			parkRetries: 0,
		};
	return { state: job, parkRetries: 0 };
}

async function world(reason: Reason, shapes: Shape[] = SHAPES) {
	const home = await temp("mfw-held-home-");
	const root = await repo();
	const neighbour = await repo();
	const base = (await git(["rev-parse", "HEAD"], root)).stdout.trim();
	const seeded: Seeded[] = shapes.map((shape, i) => ({
		...shape,
		runId: ulid(),
		leaseId: "",
		// An agent's settings are what the host executes.
		file:
			shape.job === "held for approval"
				? ".claude/settings.json"
				: `work-${i}.ts`,
	}));
	await seedLegacy(home, root, async (legacy) => {
		for (const [i, run] of seeded.entries()) {
			const out = await legacy.run({
				runId: run.runId,
				semaphores: [`slot-${i}`],
				workspacePath: null,
			});
			run.leaseId = out.leaseId as string;
		}
	});
	const db = await openProjectDb(join(root, ".mfw"));
	const neighbourFile = join(neighbour, "theirs.ts");
	await writeFile(neighbourFile, "export const theirs = 1;\n");
	for (const run of seeded) {
		let work: string | null = null;
		if (run.job) {
			// Verified work as the host imports it: a commit in this repository.
			await git(["checkout", "-q", "-b", `mfw/${run.runId}`, base], root);
			await mkdir(dirname(join(root, run.file)), { recursive: true });
			await writeFile(join(root, run.file), "export {};\n");
			await git(["add", "-f", run.file], root);
			await git(["commit", "-qm", `work ${run.file}`], root);
			work = (await git(["rev-parse", "HEAD"], root)).stdout.trim();
			await git(["checkout", "-q", "main"], root);
			await git(["update-ref", `refs/mfw/quarantine/${run.runId}`, work], root);
		}
		const inNeighbour = join(neighbour, ".mfw", "runs", run.runId, "tree");
		if (reason === "folder in another repository") {
			await mkdir(inNeighbour, { recursive: true });
			await writeFile(join(inNeighbour, "keep.ts"), "export {};\n");
		}
		const elsewhere =
			reason === "clone folder gone"
				? join(`${home}-before-rename`, "workspaces", run.runId, "tree")
				: reason === "folder in another repository"
					? inNeighbour
					: null;
		await db.db
			.update(runs)
			.set({
				state: run.state,
				branch: `mfw/${run.runId}`,
				baseSha: base,
				...(elsewhere
					? { workspacePath: elsewhere, targetExecutionPath: elsewhere }
					: {}),
				...(reason === "row names another project"
					? { targetProjectId: "another-binding" }
					: {}),
				...(LIVE.includes(run.state) ? {} : { finishedAt: new Date() }),
			})
			.where(eq(runs.id, run.runId));
		if (run.job && work) {
			await db.db.insert(mergeJobs).values({
				runId: run.runId,
				branch: `mfw/${run.runId}`,
				targetBranch: "main",
				...jobRow(run.job, claimedElsewhere(reason)),
				verifiedSha: work,
				enqueuedAt: new Date(),
				updatedAt: new Date(),
			});
			await approvedOnReview(db.db, run.runId, work);
		}
		if (reason === "session started elsewhere") {
			const started = tmux(
				"new-session",
				"-d",
				"-s",
				`mfw_${run.runId}`,
				"-c",
				neighbour,
				"exec sleep 120",
			);
			expect(started.exitCode).toBe(0);
			sessions.push(`mfw_${run.runId}`);
		}
	}
	db.close();

	// The desk under test: the repository itself, or a copy an older version ran.
	const desk =
		reason === "host records another repository"
			? await copyKnownBefore(home, root)
			: root;
	const o = await boot({
		projects: [{ name: "desk", root: desk }],
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" },
	});
	running.push(o);
	return {
		o,
		svc: o.get("desk"),
		desk,
		root,
		neighbour,
		neighbourFile,
		seeded,
	};
}

/** Everything the server does by itself, a few times over. */
async function supervise(svc: ProjectServices) {
	for (let i = 0; i < 3; i++) {
		await svc.admission.reconcile();
		await svc.supervisor.reconcile();
		await svc.supervisor.pass();
	}
	await svc.mergeQueue.resetInFlight();
	// The maintenance loop's part: a parked job within its budget goes again.
	await svc.mergeQueue.retryParked();
	for (let i = 0; i < 40; i++)
		if ((await svc.mergeQueue.tick()) === "idle") break;
}

const OPEN_JOB = [
	"queued",
	"merging",
	"rebasing",
	"reverifying",
	"held",
	"parked",
];

/** What is still pending for a run on this desk; empty when nothing is. */
async function pending(svc: ProjectServices, runId: string): Promise<string[]> {
	const out: string[] = [];
	const run = await svc.registry.get(runId);
	if (!run) return out;
	if ([...LIVE, "merging"].includes(run.state)) out.push(`run ${run.state}`);
	const [job] = await svc.handle.db
		.select()
		.from(mergeJobs)
		.where(eq(mergeJobs.runId, runId));
	if (job && OPEN_JOB.includes(job.state)) out.push(`job ${job.state}`);
	const admissions = await svc.handle.db
		.select()
		.from(dispatchAdmissions)
		.where(eq(dispatchAdmissions.runId, runId));
	// A finished run's admission lets go of what it held.
	for (const a of admissions)
		if (
			!["released", "cancelled", "failed", "launched"].includes(a.state) &&
			![...LIVE, "merging"].includes(run.state)
		)
			out.push(`admission ${a.state}`);
	return out;
}

/** The notes about a run that sit on the desk, each with the actions it offers. */
async function notesAbout(
	svc: ProjectServices,
	runId: string,
): Promise<InboxItem[]> {
	// A held merge's card names its run only in the call it holds.
	const cards = new Set(
		(await svc.handle.db.select().from(brainActions))
			.filter((a) => (a.args as { runId?: string }).runId === runId)
			.map((a) => a.id),
	);
	return (await svc.inbox.list()).filter(
		(i) =>
			(i.runId === runId || (i.requestId && cards.has(i.requestId))) &&
			i.attention === "act" &&
			!i.deferred,
	);
}

/** The actions in the order an owner would take them. */
const ACTIONS = [
	"confirm_gone",
	"stop_remote",
	"approve",
	"abandon_merge",
] as const;

/** Press one action of the notes, as the desk does. Null when they offer none. */
async function press(
	svc: ProjectServices,
	notes: InboxItem[],
): Promise<string | null> {
	for (const action of ACTIONS) {
		const note = notes.find((n) =>
			n.card?.options.some((o) => o.id === action),
		);
		if (!note) continue;
		const runId = note.runId as string;
		if (action === "confirm_gone") await svc.engine.confirmRemoteGone(runId);
		else if (action === "stop_remote")
			await svc.engine.endRemoteUnconfirmed(runId);
		else if (action === "approve")
			await svc.brainRuntime.actions.resolveHeld({
				by: OWNER,
				actionId: note.requestId as string,
				approve: true,
			});
		else await svc.mergeQueue.abandon(note.mergeJobId as number);
		return action;
	}
	return null;
}

/** Jobs that, unclaimed, land with nobody asked. */
const LANDS_BY_ITSELF: readonly (Job | null)[] = [
	"queued",
	"merging",
	"rebasing",
	"reverifying",
	"parked",
];

const label = (s: Shape) =>
	s.job ? `${s.state} with a merge job ${s.job}` : s.state;

const shape = (state: RunState): Shape[] => [{ state, job: "queued" }];

describe("finished work that is no longer held still keeps to this repository", () => {
	// It only looks foreign, so it will land: stop must not seem to prevent that.
	for (const reason of [
		"row names another project",
		"clone folder gone",
		"folder in another repository",
	] as const)
		test(`stop on a run waiting to merge, ${reason}, is refused as for any other`, async () => {
			const w = await world(reason, shape("merging"));
			const [run] = w.seeded as [Seeded];

			await expect(w.svc.engine.stop(run.runId)).rejects.toThrow(
				/waiting to land/,
			);

			const [job] = await w.svc.handle.db.select().from(mergeJobs);
			expect([
				job?.state,
				(await w.svc.registry.get(run.runId))?.state,
			]).toEqual(["queued", "merging"]);
		}, 60_000);

	test("a conflict never rebases in a folder that is not this repository's", async () => {
		// The job's own branch is its source, the older worktree layout: a
		// conflict would be rebased in the folder the run row records.
		const w = await world("folder in another repository", shape("merging"));
		const [run] = w.seeded as [Seeded];
		const theirs = join(w.neighbour, ".mfw", "runs", run.runId, "tree");
		await git(["init", "-q", "-b", `mfw/${run.runId}`, "."], theirs);
		await git(["config", "user.email", "t@t"], theirs);
		await git(["config", "user.name", "t"], theirs);
		await git(["add", "keep.ts"], theirs);
		await git(["commit", "-qm", "theirs"], theirs);
		const before = (await git(["reflog"], theirs)).stdout;
		await git(["update-ref", "-d", `refs/mfw/quarantine/${run.runId}`], w.desk);
		await writeFile(join(w.desk, run.file), "export const other = 2;\n");
		await git(["add", run.file], w.desk);
		await git(["commit", "-qm", "main moved the same file"], w.desk);

		await supervise(w.svc);

		const [job] = await w.svc.handle.db.select().from(mergeJobs);
		expect([job?.state, job?.error]).toEqual([
			"parked",
			"merge conflict and no run workspace to rebase",
		]);
		expect((await git(["reflog"], theirs)).stdout).toBe(before);
	}, 60_000);

	test("a run clone this machine made for another repository holds its merge, with or without a lease", async () => {
		const w = await world("row names another project", []);
		const base = (await git(["rev-parse", "HEAD"], w.desk)).stdout.trim();
		const runId = ulid();
		await git(["commit", "-q", "--allow-empty", "-m", "work"], w.desk);
		const work = (await git(["rev-parse", "HEAD"], w.desk)).stdout.trim();
		await git(["update-ref", `refs/mfw/quarantine/${runId}`, work], w.desk);
		await git(["reset", "-q", "--hard", base], w.desk);
		// The host's own record of whom the clone was made for.
		const clone = join(w.o.mfwHome, "workspaces", runId);
		await mkdir(clone, { recursive: true });
		await writeFile(
			join(clone, "mfw-workspace.json"),
			JSON.stringify({ primaryRoot: w.neighbour }),
		);
		await w.svc.registry.create({
			id: runId,
			kind: "task",
			label: "theirs",
			model: "sonnet",
			cwd: w.desk,
			branch: "mfw/theirs",
			baseSha: base,
		});
		await w.svc.handle.db
			.update(runs)
			.set({ state: "merging" })
			.where(eq(runs.id, runId));
		await w.svc.handle.db.insert(mergeJobs).values({
			runId,
			branch: "mfw/theirs",
			targetBranch: "main",
			state: "queued",
			verifiedSha: work,
			enqueuedAt: new Date(),
			updatedAt: new Date(),
		});

		await supervise(w.svc);

		const [job] = await w.svc.handle.db.select().from(mergeJobs);
		expect(job?.state).toBe("queued");
		const [note] = await notesAbout(w.svc, runId);
		expect(note?.detail).toContain(w.neighbour);
	}, 60_000);

	// A record the host wrote and cannot read says nothing in this desk's favour.
	for (const [what, marker] of [
		["is not what the host writes", "{ not json"],
		["names no repository", "{}"],
	] as const)
		test(`a run clone whose marker ${what} holds the merge`, async () => {
			const w = await world("row names another project", []);
			const base = (await git(["rev-parse", "HEAD"], w.desk)).stdout.trim();
			const runId = ulid();
			await git(["commit", "-q", "--allow-empty", "-m", "work"], w.desk);
			const work = (await git(["rev-parse", "HEAD"], w.desk)).stdout.trim();
			await git(["update-ref", `refs/mfw/quarantine/${runId}`, work], w.desk);
			await git(["reset", "-q", "--hard", base], w.desk);
			const clone = join(w.o.mfwHome, "workspaces", runId);
			await mkdir(clone, { recursive: true });
			await writeFile(join(clone, "mfw-workspace.json"), marker);
			await w.svc.registry.create({
				id: runId,
				kind: "task",
				label: "whose",
				model: "sonnet",
				cwd: w.desk,
				branch: "mfw/whose",
				baseSha: base,
			});
			await w.svc.handle.db
				.update(runs)
				.set({ state: "merging" })
				.where(eq(runs.id, runId));
			await w.svc.handle.db.insert(mergeJobs).values({
				runId,
				branch: "mfw/whose",
				targetBranch: "main",
				state: "queued",
				verifiedSha: work,
				enqueuedAt: new Date(),
				updatedAt: new Date(),
			});

			await supervise(w.svc);

			const [job] = await w.svc.handle.db.select().from(mergeJobs);
			expect(job?.state).toBe("queued");
			expect((await notesAbout(w.svc, runId)).map((n) => n.mergeJobId)).toEqual(
				[job?.id as number],
			);
		}, 60_000);

	test("a held job whose commit is already on this branch can still be ended", async () => {
		const w = await world("host records another repository", shape("merging"));
		const [run] = w.seeded as [Seeded];
		await git(["merge", "-q", "--no-ff", `mfw/${run.runId}`], w.desk);
		await supervise(w.svc);
		const [note] = await notesAbout(w.svc, run.runId);
		expect(note?.card?.options.map((o) => o.id)).toContain("abandon_merge");

		await w.svc.mergeQueue.abandon(note?.mergeJobId as number);
		await supervise(w.svc);

		const [job] = await w.svc.handle.db.select().from(mergeJobs);
		expect(job?.state).toBe("cancelled");
		expect(await pending(w.svc, run.runId)).toEqual([]);
		expect(
			(await w.o.hostResources.coordinator.store.lease(run.leaseId))?.state,
		).toBe("active");
	}, 60_000);

	test("after a move the owner adopted, what the old path recorded is this desk's own", async () => {
		const home = await temp("mfw-held-home-");
		const root = await repo();
		let o = await boot({
			projects: [{ name: "desk", root }],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
		});
		running.push(o);
		const before = o.get("desk");
		const base = (await git(["rev-parse", "HEAD"], root)).stdout.trim();
		await git(["checkout", "-q", "-b", "mfw/finished"], root);
		await writeFile(join(root, "remote-work.ts"), "export {};\n");
		await git(["add", "remote-work.ts"], root);
		await git(["commit", "-qm", "remote work"], root);
		const work = (await git(["rev-parse", "HEAD"], root)).stdout.trim();
		await git(["checkout", "-q", "main"], root);
		const runId = ulid();
		await git(["update-ref", `refs/mfw/quarantine/${runId}`, work], root);
		// A finished SSH run with the lease it was admitted on, since released.
		const store = o.hostResources.coordinator;
		await o.hostResources.putDefinition({
			id: "gpu",
			accounting: "slot",
			provisioning: "static",
			capacity: 1n,
			enabled: true,
			draining: false,
			version: 1n,
		});
		const waiter = await store.putWaiter({
			requestKey: `${before.projectRef}/T-1/x`,
			projectId: before.projectRef,
			claims: [o.hostResources.claimFor("gpu")],
		});
		const granted = await store.tryGrant(waiter.id);
		if ("kind" in granted) throw new Error("not granted");
		await store.activate(granted, {
			runId,
			sessionId: "remote:ssh",
			kernelBootId: null,
		});
		expect(await store.release(granted, "finished")).toBe(true);
		await before.registry.create({
			id: runId,
			kind: "task",
			label: "finished work",
			model: "sonnet",
			cwd: root,
			branch: "mfw/finished",
			baseSha: base,
			executionTarget: "ssh",
			targetProjectId: before.projectRef,
		});
		await before.handle.db
			.update(runs)
			.set({ state: "merging" })
			.where(eq(runs.id, runId));
		await before.handle.db.insert(mergeJobs).values({
			runId,
			branch: "mfw/finished",
			targetBranch: "main",
			state: "queued",
			verifiedSha: work,
			enqueuedAt: new Date(),
			updatedAt: new Date(),
		});
		await approvedOnReview(before.handle.db, runId, work);
		await o.shutdown();
		running.splice(0);

		const moved = join(await temp("mfw-held-moved-"), "repo");
		await rename(root, moved);
		expect(
			await runAdoptCommand([moved], {
				home,
				env: {},
				out: () => {},
				err: () => {},
				ask: async () => "yes",
			}),
		).toBe(0);
		o = await boot({
			projects: [{ name: "desk", root: moved }],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
		});
		running.push(o);
		const svc = o.get("desk");
		await supervise(svc);

		const [job] = await svc.handle.db.select().from(mergeJobs);
		expect(job?.state).toBe("merged");
	}, 120_000);
});

describe("no run is held silently or for ever", () => {
	for (const reason of REASONS)
		test(reason, async () => {
			const w = await world(reason);
			const otherLeases = claimedElsewhere(reason)
				? w.seeded.map((s) => s.leaseId)
				: [];
			const neighbourBefore = await readFile(w.neighbourFile, "utf8");
			await supervise(w.svc);

			const silent: string[] = [];
			const heldMerges: string[] = [];
			const stuck: string[] = [];
			for (const run of w.seeded) {
				const waits = await pending(w.svc, run.runId);
				if (!claimedElsewhere(reason) && LANDS_BY_ITSELF.includes(run.job)) {
					// Finished work lands by itself.
					const [job] = await w.svc.handle.db
						.select()
						.from(mergeJobs)
						.where(eq(mergeJobs.runId, run.runId));
					if (job?.state !== "merged")
						heldMerges.push(`${label(run)}: job ${job?.state}`);
				}
				if (
					waits.length > 0 &&
					(await notesAbout(w.svc, run.runId)).length === 0
				)
					silent.push(`${label(run)}: ${waits.join(", ")}`);
			}
			expect(heldMerges).toEqual([]);
			expect(silent).toEqual([]);

			// The notes' own actions end every hold, a few presses at most.
			for (const run of w.seeded) {
				const pressed: string[] = [];
				for (let i = 0; i < 4; i++) {
					if ((await pending(w.svc, run.runId)).length === 0) break;
					// No action a note offers may be refused.
					const action = await press(
						w.svc,
						await notesAbout(w.svc, run.runId),
					).catch((e: Error) => `refused: ${e.message.slice(0, 80)}`);
					if (!action) break;
					pressed.push(action);
					if (action.startsWith("refused")) break;
					await supervise(w.svc);
				}
				const left = await pending(w.svc, run.runId);
				const notes = await notesAbout(w.svc, run.runId);
				const held = notes.filter((n) => n.id.startsWith("host_grant:"));
				if (left.length > 0 || held.length > 0)
					stuck.push(
						`${label(run)} after [${pressed.join(", ")}]: ${left.join(", ") || "nothing pending"}; held notes ${held.length}`,
					);
			}
			expect(stuck).toEqual([]);
			// And nothing keeps a place among the runs the desk may have at once.
			expect((await w.svc.scheduler.status()).inFlight).toBe(0);

			// Nothing outside the desk was touched.
			for (const name of sessions)
				expect(tmux("has-session", "-t", `=${name}`).exitCode).toBe(0);
			expect(await readFile(w.neighbourFile, "utf8")).toBe(neighbourBefore);
			for (const leaseId of otherLeases)
				expect(
					(await w.o.hostResources.coordinator.store.lease(leaseId))?.state,
				).toBe("active");
		}, 180_000);
});
