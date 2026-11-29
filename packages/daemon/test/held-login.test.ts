/**
 * Held runs and the one Codex login. The login is the machine's; a run is one
 * binding's. A held run is never said to be waiting for the login, a wait is
 * never taken for a hold or for work, and a held run that has the login says so.
 * A claim states the desk that made it: no other desk gives it up under the same
 * run id, while it holds its own run of that id, through every pass after the
 * owner closes that run, or when it gives a start up. Adopting a database leaves
 * a lent login where it is.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { ulid } from "@mfw/db/ids";
import { dispatchAdmissions, mergeJobs, runSteps, runs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { runAdoptCommand } from "../src/adopt-cli.ts";
import { boot } from "../src/boot.ts";
import { mutateConfig } from "../src/config.ts";
import {
	acquireCodexLogin,
	claimCodexLogin,
	lendCodexLogin,
	readCodexHold,
	releaseCodexLogin,
} from "../src/containment/codex-checkout.ts";
import {
	codexCheckoutDir,
	fleetLoginDir,
} from "../src/containment/fleet-paths.ts";
import { collectGlance, type GlanceSource } from "../src/lead/glance.ts";
import { LOGIN_WAIT_NOTE_MS } from "../src/lead/run-phase.ts";
import { collectTask, type TaskSource } from "../src/lead/task-source.ts";
import { silentLogger } from "../src/log.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import { seedFleetLogin } from "./support/fleet-login.ts";
import { cleanDirs, repo, temp } from "./support/legacy-upgrade.ts";

const running: Orchestrator[] = [];
afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await cleanDirs();
});

async function serve(home: string, root: string): Promise<Orchestrator> {
	const o = await boot({
		projects: [{ name: "demo", root }],
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" },
	});
	running.push(o);
	return o;
}

async function stop(o: Orchestrator): Promise<void> {
	await o.shutdown();
	running.splice(running.indexOf(o), 1);
}

/** Whose a run's row says it is: this desk's binding, or another's (a copy's database). */
type Whose = "ours" | "another";

/** A finished run whose review has waited long for the login. */
async function waitingReview(svc: ProjectServices, whose: Whose) {
	const task = await svc.tasks.create({
		title: `reviewed (${whose})`,
		body: "x",
		status: "ready",
	} as never);
	const runId = ulid();
	await svc.registry.create({
		id: runId,
		kind: "task",
		taskId: task.id,
		label: task.id,
		model: "gpt-5",
		cwd: svc.root,
		targetProjectId: whose === "ours" ? svc.projectRef : "f".repeat(64),
	});
	await svc.handle.db
		.update(runs)
		.set({ state: "finalizing" })
		.where(eq(runs.id, runId));
	const since = Date.now() - LOGIN_WAIT_NOTE_MS - 60_000;
	await svc.handle.db.insert(runSteps).values({
		runId,
		step: "critic",
		seq: 1,
		status: "waiting",
		result: { waitingFor: "codex_login", holder: "task", since },
		startedAt: new Date(since),
	});
	return { runId, taskId: task.id };
}

/** What every surface says of the desk's runs. */
async function seen(svc: ProjectServices, taskId: string) {
	const items = await svc.inbox.list();
	const glance = await collectGlance(svc as unknown as GlanceSource, {
		items,
		now: Date.now(),
	});
	const sheet = await collectTask(
		svc as unknown as TaskSource,
		{ id: taskId },
		items,
		Date.now(),
	);
	return {
		waitNotes: items.filter((i) => i.kind === "login_wait").map((i) => i.id),
		heldNotes: items.filter((i) => i.kind === "host_grant").map((i) => i.runId),
		working: glance.counts.working,
		reviewsWaiting: glance.counts.reviewsWaiting,
		sheetWaits: sheet?.runs.rows.map((r) => r.waits ?? null),
		health: await svc.health.snapshot().then((h) => h.runs.held),
		held: (await svc.registry.heldRuns()).map((r) => r.id),
	};
}

describe("a wait for the login beside a held run", () => {
	test("a review of this desk's own that waits is a wait: not held, no agent at work", async () => {
		const o = await serve(await temp("mfw-hl-home-"), await repo());
		const svc = o.get("demo");
		const mine = await waitingReview(svc, "ours");

		expect(await seen(svc, mine.taskId)).toEqual({
			waitNotes: [`login_wait:review:${mine.runId}`],
			heldNotes: [],
			working: 0,
			reviewsWaiting: 1,
			sheetWaits: ["task"],
			health: 0,
			held: [],
		});
	}, 60_000);

	test("a held run's old wait is no wait: its note is the held one, and nothing says it waits for the login", async () => {
		const o = await serve(await temp("mfw-hl-home-"), await repo());
		const svc = o.get("demo");
		const theirs = await waitingReview(svc, "another");

		expect(await seen(svc, theirs.taskId)).toEqual({
			waitNotes: [],
			heldNotes: [theirs.runId],
			working: 0,
			reviewsWaiting: 0,
			sheetWaits: [null],
			health: 1,
			held: [theirs.runId],
		});
	}, 60_000);
});

describe("a held run and the codex login itself", () => {
	const note = async (svc: ProjectServices, runId: string) =>
		(await svc.inbox.list()).find(
			(i) => i.kind === "host_grant" && i.runId === runId,
		);
	const SAYS = "It has the Codex login";

	/** A local run of this desk's that ended unconfirmed, with the login lent to it. */
	async function unconfirmed(svc: ProjectServices, whose: Whose) {
		const runId = ulid();
		await svc.registry.create({
			id: runId,
			kind: "task",
			label: "unconfirmed",
			model: "gpt-5",
			cwd: svc.root,
			targetProjectId: whose === "ours" ? svc.projectRef : "f".repeat(64),
		});
		await svc.handle.db
			.update(runs)
			.set(
				whose === "ours"
					? { state: "ended", targetLifecycleState: "unconfirmed" }
					: { state: "running" },
			)
			.where(eq(runs.id, runId));
		return runId;
	}

	test("its note says it has the login, for as long as it does", async () => {
		const home = await temp("mfw-hl-home-");
		seedFleetLogin(home, "codex");
		const o = await serve(home, await repo());
		const svc = o.get("demo");
		const runId = await unconfirmed(svc, "ours");

		expect((await note(svc, runId))?.detail).not.toContain(SAYS);
		const ticket = acquireCodexLogin(home, { what: "task", runId });
		const held = await note(svc, runId);
		expect(JSON.stringify(held)).toContain(SAYS);
		releaseCodexLogin(home, ticket);
		expect(JSON.stringify(await note(svc, runId))).not.toContain(SAYS);
	}, 60_000);

	test("a run another binding recorded is never said to have it: the login is that binding's run's", async () => {
		const home = await temp("mfw-hl-home-");
		seedFleetLogin(home, "codex");
		const o = await serve(home, await repo());
		const svc = o.get("demo");
		// A copy carries the original's run ids.
		const runId = await unconfirmed(svc, "another");
		const ticket = acquireCodexLogin(home, { what: "task", runId });

		expect(JSON.stringify(await note(svc, runId))).not.toContain(SAYS);
		releaseCodexLogin(home, ticket);
	}, 60_000);

	test("whatever a desk does by itself about a run it holds, the claim on the login under that id stays", async () => {
		const home = await temp("mfw-hl-home-");
		seedFleetLogin(home, "codex");
		const o = await serve(home, await repo());
		const svc = o.get("demo");
		const runId = await unconfirmed(svc, "another");
		await svc.handle.db.insert(mergeJobs).values({
			runId,
			branch: "mfw/x",
			targetBranch: "main",
			state: "parked",
			enqueuedAt: new Date(),
			updatedAt: new Date(),
		});
		// The original's run, allowed to start and not yet launched.
		claimCodexLogin(home, { what: "task", runId });
		const claimed = readCodexHold(home);
		expect(claimed?.claimed).toBe(true);

		for (let i = 0; i < 3; i++) {
			await svc.admission.reconcile();
			await svc.supervisor.reconcile();
			await svc.supervisor.pass();
		}
		await svc.mergeQueue.resetInFlight();
		await svc.maintenance.gc({ keepRuns: 0, retentionDays: -1 });
		expect(readCodexHold(home)).toEqual(claimed);
		// The owner's own two steps on the held run's note.
		await svc.engine.stop(runId);
		expect(readCodexHold(home)).toEqual(claimed);
		await svc.engine.confirmRemoteGone(runId);
		expect((await svc.registry.heldRuns()).map((r) => r.id)).toEqual([]);
		expect(readCodexHold(home)).toEqual(claimed);
	}, 60_000);
});

describe("a claim on the login under a held run's id, after the owner closes that run", () => {
	/** The desk that made the claim: not the one the owner closes the run on. */
	const ORIGINAL = "e".repeat(64);
	// A claim states its desk. One that states none is a launcher's own, and no
	// desk gives that up by a run's id either.
	for (const filed of ["another desk", "no desk"] as const) {
		for (const from of [
			"running",
			"ended",
			"finalizing",
			"starting",
		] as const) {
			test(`stays through every later pass: a ${from} run, a claim filed by ${filed}`, async () => {
				const home = await temp("mfw-hl-home-");
				seedFleetLogin(home, "codex");
				const o = await serve(home, await repo());
				const svc = o.get("demo");
				const runId = ulid();
				await svc.registry.create({
					id: runId,
					kind: "task",
					label: "copied",
					model: "gpt-5",
					cwd: svc.root,
					targetProjectId: "f".repeat(64),
				});
				await svc.handle.db
					.update(runs)
					.set({ state: from })
					.where(eq(runs.id, runId));
				// The ORIGINAL's run of this id: allowed to start, not yet launched.
				claimCodexLogin(home, {
					what: "task",
					runId,
					...(filed === "another desk" ? { desk: ORIGINAL } : {}),
				});
				const claimed = readCodexHold(home);
				expect(claimed?.runId).toBe(runId);

				await svc.engine.stop(runId);
				await svc.engine.confirmRemoteGone(runId);
				expect(readCodexHold(home)).toEqual(claimed);
				for (let i = 0; i < 3; i++) {
					await svc.admission.reconcile();
					await svc.supervisor.reconcile();
					await svc.supervisor.pass();
				}
				// The passes did finish the closed run here, which frees its slots.
				expect((await svc.registry.get(runId))?.state).not.toBe(from);
				expect(readCodexHold(home)).toEqual(claimed);
				await svc.admission.releaseRun(runId);
				await svc.engine.abortPreparedTaskRun("T-1", runId, "gave up");
				expect(readCodexHold(home)).toEqual(claimed);
			}, 60_000);
		}
	}

	/** A start this desk gives up: with the row it wrote, or before it wrote one. */
	for (const row of ["a starting run of another desk", "no run row"] as const) {
		test(`stays when this desk gives a start up (${row})`, async () => {
			const home = await temp("mfw-hl-home-");
			seedFleetLogin(home, "codex");
			const o = await serve(home, await repo());
			const svc = o.get("demo");
			const task = await svc.tasks.create({
				title: "given up",
				body: "x",
				status: "ready",
			} as never);
			const runId = ulid();
			if (row !== "no run row") {
				await svc.registry.create({
					id: runId,
					kind: "task",
					taskId: task.id,
					label: task.id,
					model: "gpt-5",
					cwd: svc.root,
					targetProjectId: "f".repeat(64),
				});
			}
			claimCodexLogin(home, { what: "task", runId, desk: ORIGINAL });
			const claimed = readCodexHold(home);

			await svc.engine.abortPreparedTaskRun(task.id, runId, "gave up");

			expect(readCodexHold(home)).toEqual(claimed);
		}, 60_000);
	}

	test("stays when a desk with a pending admission of that id compensates it", async () => {
		const home = await temp("mfw-hl-home-");
		seedFleetLogin(home, "codex");
		const o = await serve(home, await repo());
		const svc = o.get("demo");
		const task = await svc.tasks.create({
			title: "admitted",
			body: "x",
			status: "ready",
		} as never);
		const runId = ulid();
		const at = new Date();
		await svc.handle.db.insert(dispatchAdmissions).values({
			id: ulid(),
			taskId: task.id,
			runId,
			actor: "scheduler",
			resolution: { kind: "local" },
			requirementsHash: "x",
			requestKey: `admission:${runId}`,
			state: "compensating",
			compensationTarget: "cancelled",
			createdAt: at,
			updatedAt: at,
		} as never);
		claimCodexLogin(home, { what: "task", runId, desk: ORIGINAL });
		const claimed = readCodexHold(home);

		await svc.admission.reconcile();

		const [row] = await svc.handle.db.select().from(dispatchAdmissions);
		expect(row?.state).toBe("cancelled");
		expect(readCodexHold(home)).toEqual(claimed);
	}, 60_000);

	/** The other side: what a desk claimed itself, it does give back. */
	test("a desk gives its own claim back: when its run is over, and when it gives a start up", async () => {
		const home = await temp("mfw-hl-home-");
		seedFleetLogin(home, "codex");
		const o = await serve(home, await repo());
		const svc = o.get("demo");
		const over = ulid();
		await svc.registry.create({
			id: over,
			kind: "task",
			label: "over",
			model: "gpt-5",
			cwd: svc.root,
			targetProjectId: svc.projectRef,
		});
		await svc.handle.db
			.update(runs)
			.set({ state: "ended" })
			.where(eq(runs.id, over));
		claimCodexLogin(home, { what: "task", runId: over, desk: svc.projectRef });
		for (let i = 0; i < 3; i++) await svc.supervisor.pass();
		expect(readCodexHold(home)).toBeNull();

		// Given up before a row was written: there is nothing but the claim.
		const task = await svc.tasks.create({
			title: "mine",
			body: "x",
			status: "ready",
		} as never);
		const unwritten = ulid();
		claimCodexLogin(home, {
			what: "task",
			runId: unwritten,
			desk: svc.projectRef,
		});
		await svc.engine.abortPreparedTaskRun(task.id, unwritten, "gave up");
		expect(readCodexHold(home)).toBeNull();
	}, 60_000);
});

describe("adopting a database while the codex login is lent", () => {
	test("takes the history to the new path and leaves the record and the lent file as they are", async () => {
		const home = await temp("mfw-hl-home-");
		seedFleetLogin(home, "codex");
		const root = await repo();
		const o = await serve(home, root);
		const runId = ulid();
		await o.get("demo").registry.create({
			id: runId,
			kind: "task",
			label: "has the login",
			model: "gpt-5",
			cwd: root,
			targetProjectId: o.get("demo").projectRef,
		});
		await stop(o);
		await mutateConfig(home, (c) => {
			c.projects.push({ name: "demo", root });
		});
		// Lent to that run, whose sandbox outlives the server.
		const ticket = acquireCodexLogin(home, { what: "task", runId });
		const lent = join(codexCheckoutDir(home), crypto.randomUUID(), "root");
		mkdirSync(lent, { recursive: true, mode: 0o700 });
		lendCodexLogin(home, ticket, lent);
		const record = join(home, "agents-state", "fleet", "codex.checkout.json");
		const before = [
			readFileSync(record, "utf8"),
			readFileSync(join(lent, "auth.json"), "utf8"),
		];
		const to = join(await temp("mfw-hl-moved-"), "repo");
		await rename(root, to);

		const err: string[] = [];
		const code = await runAdoptCommand([to], {
			home,
			env: {},
			out: () => {},
			err: (line) => err.push(line),
			ask: async () => "yes",
		});

		expect([code, err]).toEqual([0, []]);
		expect([
			readFileSync(record, "utf8"),
			readFileSync(join(lent, "auth.json"), "utf8"),
		]).toEqual(before);
		expect(() =>
			readFileSync(join(fleetLoginDir(home, "codex"), "auth.json")),
		).toThrow();
		const back = await serve(home, to);
		expect((await back.get("demo").registry.get(runId))?.label).toBe(
			"has the login",
		);
		releaseCodexLogin(home, ticket);
	}, 60_000);
});
