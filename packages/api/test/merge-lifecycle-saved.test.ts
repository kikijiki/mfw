import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOk } from "@mfw/daemon/git";
import { engineKv, runSteps } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { buildPrompts } from "../../daemon/src/boot.ts";
import { recordProvenance } from "../../daemon/src/brain-runtime/provenance.ts";
import { taskBaselineKey } from "../../daemon/src/checks-baseline.ts";
import { mutateConfig } from "../../daemon/src/config.ts";
import type { Maintenance } from "../../daemon/src/maintenance.ts";
import { noteLandedDefinitions } from "../../daemon/src/recurring-checks.ts";
import { openTurn } from "../../daemon/test/support/brain-spawn.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * The saved checks, as everything reads them: a check the owner retires is
 * retired everywhere at once, and one they add reaches what is still waiting.
 * Real services, the real router over HTTP, and checks run under bwrap.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const plan = (...run: string[]) => ({
	verifier: "deterministic" as const,
	checks: run.map((r) => ({ run: r, expect_exit: 0 })),
});
const LEGACY = plan("test -e legacy.txt");
const README = plan("test -f README.md");
const OFF = { assistance: { changeReview: "off" as const } };

const unattended = async (mergeChecks: unknown = README) => {
	f = await lifecycleFixture({
		liveChecks: true,
		project: { ...OFF, mergeChecks: mergeChecks as never },
	});
};
const attended = async (mergeChecks: unknown = README) => {
	f = await lifecycleFixture({
		liveChecks: true,
		project: { mergeChecks: mergeChecks as never },
	});
};

const maintenance = () =>
	(f.svc as unknown as { maintenance: Maintenance }).maintenance;

const runsIn = (value: { checks: object[] } | null | undefined) =>
	(value?.checks ?? []).map((c) =>
		"run" in c ? (c.run as string) : JSON.stringify(c),
	);
const cardRuns = async (id: string) =>
	runsIn((await f.svc.tasks.get(id))?.verification);

/** The run's verification passed under the checks saved now. */
async function verified(run: SeededRun) {
	const task = await f.svc.tasks.get(run.taskId);
	await f.svc.mergeQueue.recordVerifiedChecks(
		run.runId,
		await f.svc.tasks.savedChecks(task?.verification ?? null),
	);
	await f.svc.handle.withTx((tx) =>
		tx.insert(runSteps).values({
			runId: run.runId,
			step: "verify",
			seq: 1,
			status: "done",
			result: { passed: true, checks: [] },
			startedAt: new Date(),
			finishedAt: new Date(),
		}),
	);
}

/** The enqueue finalize and auto-merge make: nobody clicked. */
async function enqueue(run: SeededRun) {
	await verified(run);
	await f.svc.tasks.reclaimForRetry(run.taskId, run.runId);
	await f.svc.registry.transition(run.runId, "merging");
	return f.svc.mergeQueue.enqueue({
		runId: run.runId,
		taskId: run.taskId,
		branch: (await f.svc.registry.get(run.runId))?.branch as string,
		targetBranch: "main",
		requireVerified: true,
	});
}

async function drainAll() {
	for (let i = 0; i < 3; i++) {
		await f.drain();
		await f.svc.mergeQueue.retryParked();
	}
	await f.drain();
}

async function land(id: string, file?: string) {
	const run = await f.seedRun(id, file ? { file } : {});
	await enqueue(run);
	await drainAll();
	return { run, landed: await f.onMain(run.tip) };
}

const ownerTask = async (title: string, verification?: unknown) =>
	(
		(await f.ok("tasks.create", {
			title,
			status: "ready",
			...(verification ? { verification } : {}),
		})) as { id: string }
	).id;

const ownerSets = async (id: string, verification: unknown) =>
	f.ok("tasks.update", {
		id,
		patch: { verification },
		baseRev: (await f.svc.tasks.get(id))?.contentRev,
	});

let calls = 0;
async function lead(tool: string, args: Record<string, unknown>) {
	if (tool === "create_tasks")
		args.tasks = (args.tasks as object[]).map((c) => ({
			type: "implementation",
			size: "s",
			...c,
		}));
	const turnRunId = await openTurn(f.svc);
	const session = await f.svc.brainRuntime.currentSession();
	await recordProvenance(
		f.svc.handle,
		session?.id as string,
		["host", "owner_board"],
		Date.now(),
	);
	return f.svc.brainRuntime.actions.act({
		turnRunId,
		tool,
		args: { rationale: `saved ${++calls}`, ...args },
	});
}

const leadTask = async (title: string, over: object = {}) => {
	const out = await lead("create_tasks", {
		tasks: [{ title, status: "ready", ...over }],
	});
	expect(out.status).toBe("applied");
	return (out as unknown as { result: { ids: string[] } }).result
		.ids[0] as string;
};

const leadEdits = async (id: string, patch: object) =>
	f.svc.tasks.editByBrain(id, patch, {
		baseRev: (await f.svc.tasks.get(id))?.contentRev as number,
		actionId: `saved-edit-${++calls}`,
	});

const notes = async (kind: string) =>
	(await f.svc.inbox.list()).filter((i) => i.kind === kind);

describe("a retired project check is retired everywhere, with the same daemon", () => {
	test("the sweep, a run's own checks, the agent's brief and the next merge all read the saved set", async () => {
		await unattended(LEGACY);
		await f.commitOnMain("legacy.txt", "x\n");
		const first = await land(await ownerTask("first"));
		expect(first.landed).toBe(true);
		expect((await maintenance().regressionSweep()).mainRed).toBe(false);

		await f.ok("settings.update", { patch: { mergeChecks: README } });
		const id = await ownerTask("refactor: drop legacy.txt");
		expect(runsIn((await f.svc.tasks.savedChecks(null)).plan)).toEqual([
			"test -f README.md",
		]);
		const brief = await buildPrompts(f.svc.tasks, f.svc.registry).task(id);
		expect(brief).toContain("test -f README.md");
		expect(brief).not.toContain('legacy.txt"');
		const b = await land(id, "rm:legacy.txt");
		expect(b.landed).toBe(true);

		const sweep = await maintenance().regressionSweep();
		expect([sweep.mainRed, sweep.broken, sweep.unmet]).toEqual([false, [], []]);
		expect((await land(await ownerTask("next work"))).landed).toBe(true);
		expect(await notes("main_red")).toEqual([]);
	}, 200_000);

	test("a real regression is still found, with the AI's second opinion asked and no database error", async () => {
		await unattended(LEGACY);
		await f.commitOnMain("legacy.txt", "x\n");
		const first = await land(await ownerTask("first"));
		expect(first.landed).toBe(true);
		await maintenance().regressionSweep();
		await gitOk(["rm", "-q", "legacy.txt"], f.root);
		await gitOk(["commit", "-q", "-m", "owner: drop it"], f.root);
		// Writes beside the sweep, as the daemon's other work makes them.
		const [sweep] = await Promise.all([
			maintenance().regressionSweep(),
			...Array.from({ length: 5 }, (_, i) =>
				f.svc.handle.withTx(async (tx) => {
					await tx.insert(engineKv).values({
						key: `beside:${i}`,
						value: {},
						updatedAt: new Date(),
					});
					await Bun.sleep(20);
				}),
			),
		]);
		expect([sweep.mainRed, sweep.broken]).toEqual([true, [first.run.taskId]]);
		// And retiring it releases the red branch at once.
		await f.ok("settings.update", { patch: { mergeChecks: README } });
		expect(await maintenance().isMainRed()).toBe(false);
		expect((await land(await ownerTask("next work"))).landed).toBe(true);
	}, 200_000);

	test("a new check main does not pass: one note, nothing frozen or blamed, and only work that passes it lands", async () => {
		await unattended();
		expect((await land(await ownerTask("first"))).landed).toBe(true);
		await maintenance().regressionSweep();
		await f.ok("settings.update", {
			patch: { mergeChecks: plan("test -f README.md", "test -f CHANGELOG.md") },
		});
		const sweep = await maintenance().regressionSweep();
		expect([sweep.mainRed, sweep.broken, sweep.unmet.length]).toEqual([
			false,
			[],
			1,
		]);
		await maintenance().regressionSweep();
		const note = await notes("new_check_failing");
		expect(note.map((n) => [n.attention, n.detail])).toEqual([
			["act", "test -f CHANGELOG.md"],
		]);
		expect(note[0]?.card?.why).toContain("No landed task is to blame");
		// Self-repair is on by default or off: a filed task carries the check.
		const filed = (await f.svc.tasks.list()).filter(
			(t) => t.title === "Make the integration branch pass a new check",
		);
		expect(filed.length).toBeLessThanOrEqual(1);
		expect((await land(await ownerTask("unrelated"))).landed).toBe(false);
		expect((await land(await ownerTask("add it"), "CHANGELOG.md")).landed).toBe(
			true,
		);
		await maintenance().regressionSweep();
		expect(await notes("new_check_failing")).toEqual([]);
	}, 200_000);
});

describe("a check the owner adds after approving applies to the waiting merge", () => {
	const approved = async (file: string, taskPlan?: unknown) => {
		await attended();
		const run = await f.seedReview("do the work", { file });
		if (taskPlan) await ownerSets(run.taskId, taskPlan);
		await verified(run);
		await f.approve(run.taskId);
		return run;
	};

	test("one the work does not pass stops it", async () => {
		const run = await approved("poison");
		await ownerSets(run.taskId, plan("test ! -e poison"));
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(false);
	}, 120_000);

	test("one it passes costs nothing: it lands on the same approval", async () => {
		const run = await approved("work.txt");
		await ownerSets(run.taskId, plan("test ! -e poison"));
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(true);
	}, 120_000);

	test("one they remove still runs for that merge", async () => {
		const run = await approved("poison", plan("test ! -e poison"));
		await ownerSets(run.taskId, null);
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(false);
	}, 120_000);

	test("one added while the approved checks run sends the job round again", async () => {
		const run = await approved("poison");
		const result = await whileVerifying(run, () =>
			ownerSets(run.taskId, plan("test ! -e poison")),
		);
		expect(result).toEqual({ landed: false, ran: true });
	}, 120_000);
});

/** Make `change` after the merge commit passed and before the branch moves. */
async function whileVerifying(run: SeededRun, change: () => Promise<unknown>) {
	const deps = (
		f.svc.mergeQueue as unknown as {
			deps: { verifyMerge: (...a: unknown[]) => Promise<unknown> };
		}
	).deps;
	const real = deps.verifyMerge;
	let ran = false;
	deps.verifyMerge = async (...args) => {
		const verdict = await real(...args);
		deps.verifyMerge = real;
		await change();
		ran = true;
		return verdict;
	};
	await drainAll();
	return { landed: await f.onMain(run.tip), ran };
}

describe("checks that change while an unattended landing is being verified", () => {
	const add = plan("test -f README.md", "test ! -e poison");
	const WAYS: [string, (id: string) => Promise<unknown>][] = [
		[
			"the owner's settings add one",
			() => f.ok("settings.update", { patch: { mergeChecks: add } }),
		],
		[
			"a hand edit of the config file adds one",
			() =>
				mutateConfig(f.home, (c) => {
					c.projects = [{ name: "demo", root: f.root, mergeChecks: add }];
				}),
		],
		["the owner adds a task check", (id) => ownerSets(id, add)],
	];
	for (const [name, change] of WAYS)
		test(name, async () => {
			await unattended();
			const id = await ownerTask("work");
			const run = await f.seedRun(id, { file: "poison" });
			await enqueue(run);
			// What is checked at the end is the rule's own last reading: without
			// it the set that passed would move the branch.
			expect(await whileVerifying(run, () => change(id))).toEqual({
				landed: false,
				ran: true,
			});
		}, 120_000);
});

describe("one action retires an inherited check from an epic and everything under it", () => {
	test("also one the lead took off the epic, and new children no longer get it", async () => {
		await unattended();
		const { id: epic } = (await f.ok("tasks.create", {
			title: "the epic",
			type: "epic",
			status: "backlog",
			verification: plan("test -e legacy.txt"),
		})) as { id: string };
		await leadEdits(epic, { verification: null });
		const child = await leadTask("a child", { parent: epic });
		const grandchild = await leadTask("a grandchild", { parent: child });
		expect(await cardRuns(child)).toEqual(["test -e legacy.txt"]);

		const held = await f.svc.tasks.heldChecks(epic);
		expect(held?.map((h) => [h.lines[0]?.value, h.here, h.below])).toEqual([
			["test -e legacy.txt", true, 2],
		]);
		const key = held?.[0]?.key as string;
		f.as({
			kind: "token",
			id: "tok",
			tokenId: "tok",
			name: "t",
			scopes: ["status:read", "board:read", "board:write", "runs:act"],
			project: null,
		} as never);
		expect((await f.api("tasks.retireCheck", { id: epic, key })).status).toBe(
			403,
		);
		f.as({ kind: "owner", id: "o1", sessionId: "s1" });
		expect(await f.ok("tasks.retireCheck", { id: epic, key })).toEqual({
			tasks: [epic, child, grandchild],
		});
		expect(await f.svc.tasks.heldChecks(epic)).toEqual([]);
		expect([await cardRuns(child), await cardRuns(grandchild)]).toEqual([
			[],
			[],
		]);
		const next = await leadTask("a later child", { parent: epic });
		expect(await cardRuns(next)).toEqual([]);
		expect((await land(next)).landed).toBe(true);
	}, 180_000);
});

describe("the next task of a recurring definition", () => {
	const fire = async (...template: string[]) =>
		(
			await f.svc.tasks.create({
				title: "weekly",
				source: "lifetime",
				lifetimeDefId: "weekly",
				status: "backlog",
				...(template.length ? { verification: plan(...template) } : {}),
			})
		).id;

	test("takes over only what the owner accepted", async () => {
		await unattended();
		const one = await fire("test -f README.md");
		await leadEdits(one, {
			verification: plan("test -f README.md", "test -d lead"),
		});
		// Nothing was accepted: the definition's own check is all there is.
		const two = await fire("test -f README.md");
		expect(await cardRuns(two)).toEqual(["test -f README.md"]);
		await ownerSets(two, plan("test -f README.md", "test -d .mfw"));
		const three = await fire("test -f README.md");
		expect(await cardRuns(three)).toEqual([
			"test -f README.md",
			"test -d .mfw",
		]);
	}, 120_000);

	/** An instance whose two definition checks the owner accepted, with one of
	 *  their own added: a save that changes nothing accepts nothing. */
	const acceptedInstance = async () => {
		const one = await fire("test -f README.md", "test -d .mfw");
		await ownerSets(
			one,
			plan("test -f README.md", "test -d .mfw", "test -d ."),
		);
	};

	test("a check the owner drops from the definition is dropped", async () => {
		await unattended();
		await acceptedInstance();
		const two = await fire("test -d .mfw");
		expect(await cardRuns(two)).toEqual(["test -d .mfw", "test -d ."]);
	}, 120_000);

	test("but not after a landing has touched the definitions: the drop may not be theirs", async () => {
		await unattended();
		await acceptedInstance();
		await noteLandedDefinitions(f.svc.handle, [".mfw/lifetime/weekly.md"]);
		const two = await fire("test -d .mfw");
		expect(await cardRuns(two)).toEqual([
			"test -d .mfw",
			"test -f README.md",
			"test -d .",
		]);
		// And it stays at the next one.
		expect(await cardRuns(await fire("test -d .mfw"))).toContain(
			"test -f README.md",
		);
	}, 120_000);
});

describe("a task whose check record is lost", () => {
	test("with no accepted project check, its own `true` does not let it land", async () => {
		await unattended(null);
		const id = await leadTask("work", { verification: plan("true") });
		await f.svc.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, taskBaselineKey(id))),
		);
		const tried = await land(id);
		expect(tried.landed).toBe(false);
		expect((await f.job(tried.run.runId))?.state).toBe("queued");
	}, 120_000);
});

describe("a project that checks only that something changed", () => {
	test("is told once, to read, and not again after the owner has seen it", async () => {
		await unattended();
		expect(await notes("default_check")).toEqual([]);
		await mutateConfig(f.home, (c) => {
			c.projects = [{ name: "demo", root: f.root }];
		});
		await f.ok("settings.acceptProjectChecks", {
			hash: (await f.svc.mergeQueue.projectChecks()).hash,
		});
		const [note] = await notes("default_check");
		expect([note?.attention, note?.card?.why]).toEqual([
			"know",
			"Add your test command so unattended merges are protected.",
		]);
		expect(await notes("default_check")).toHaveLength(1);
		await f.ok("inbox.dismiss", { itemId: note?.id });
		await f.restart();
		expect(await notes("default_check")).toEqual([]);
		// A landing is never held for it.
		await writeFile(join(f.root, "x.txt"), "x");
		await rm(join(f.root, "x.txt"));
		expect((await land(await ownerTask("work"))).landed).toBe(true);
	}, 120_000);
});
