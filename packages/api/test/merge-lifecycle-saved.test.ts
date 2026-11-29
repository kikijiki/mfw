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
		// Taken out of the settings it is required of no merge, and the branch is
		// red for it all the same: the owner's stop of it is what ends that.
		await f.ok("settings.update", { patch: { mergeChecks: README } });
		expect(await maintenance().isMainRed()).toBe(true);
		const [item] = await maintenance().redItems();
		await f.ok("tasks.stopRequiring", { key: item?.key });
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
		// Self-repair is on by default: exactly one task is filed, asking for it.
		const filed = (await f.svc.tasks.list()).filter(
			(t) => t.title === "Make the integration branch pass a new check",
		);
		expect(
			filed.map((t) => [t.status, t.body.includes("CHANGELOG.md")]),
		).toEqual([["ready", true]]);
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

	test("approved again while the old approval's checks run: nothing lands on that pass", async () => {
		const run = await approved("work.txt", plan("test -d ."));
		const deps = (
			f.svc.mergeQueue as unknown as {
				deps: {
					verifyMerge: (
						job: unknown,
						sha: string,
						checks: { plan: { checks: object[] } },
					) => Promise<unknown>;
				};
			}
		).deps;
		const real = deps.verifyMerge;
		const ran: string[][] = [];
		deps.verifyMerge = async (job, sha, checks) => {
			const verdict = await real(job, sha, checks);
			ran.push(runsIn(checks.plan));
			if (ran.length === 1) {
				// The owner takes the task's check off and approves again: the
				// new approval runs less, so nothing else tells the two apart.
				await ownerSets(run.taskId, null);
				await f.approve(run.taskId);
				expect(await f.onMain(run.tip)).toBe(false);
			}
			return verdict;
		};
		await drainAll();
		expect(ran).toEqual([
			["test -f README.md", "test -d ."],
			["test -f README.md"],
		]);
		expect(await f.onMain(run.tip)).toBe(true);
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
			approveCommands: null,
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

// It is an ordinary task: nothing that happens to a check does anything to it.
describe("a check retired beside the task filed for it", () => {
	const REAL = "test -f CHANGELOG.md";
	const TYPO = "test -f no-such-typo";
	const settings = (...runs: string[]) =>
		f.ok("settings.update", { patch: { mergeChecks: plan(...runs) } });
	const openFiled = async () =>
		(await f.svc.tasks.list()).filter(
			(t) =>
				t.title === "Make the integration branch pass a new check" &&
				!["done", "archived"].includes(t.status),
		);
	const why = async () => (await notes("new_check_failing"))[0]?.card?.why;

	/** A landed task, then these checks saved and swept: the task mfw filed. */
	async function filedFor(...added: string[]) {
		await unattended();
		expect((await land(await ownerTask("first"))).landed).toBe(true);
		await maintenance().regressionSweep();
		await settings("test -f README.md", ...added);
		await maintenance().regressionSweep();
		const open = await openFiled();
		expect(open.length).toBe(1);
		return open[0]?.id as string;
	}

	test("a real check and a mistyped one: removing the typo is all the owner does, and the same task lands", async () => {
		const fix = await filedFor(REAL, TYPO);
		const before = await f.svc.tasks.get(fix);
		await settings("test -f README.md", REAL);
		const card = await f.svc.tasks.get(fix);
		// The card tells of the day it was filed, and is not written again.
		expect([card?.status, card?.contentRev, card?.body]).toEqual([
			"ready",
			before?.contentRev,
			before?.body,
		]);
		expect(await cardRuns(fix)).toEqual([]);
		expect((await land(fix, "CHANGELOG.md")).landed).toBe(true);
		expect((await land(await ownerTask("unrelated"))).landed).toBe(true);
		await maintenance().regressionSweep();
		expect(await notes("new_check_failing")).toEqual([]);
		expect(await openFiled()).toEqual([]);
	}, 300_000);

	for (const [who, set] of [
		["by nobody's click", unattended],
		["the owner approved", attended],
	] as const)
		test(`work ${who}, waiting to merge when the typo goes, lands on that merge`, async () => {
			await set();
			if (set === unattended)
				expect((await land(await ownerTask("first"))).landed).toBe(true);
			else {
				const first = await f.seedReview("first");
				await verified(first);
				await f.approve(first.taskId);
				await drainAll();
			}
			await maintenance().regressionSweep();
			await settings("test -f README.md", REAL, TYPO);
			await maintenance().regressionSweep();
			const fix = (await openFiled())[0]?.id as string;
			const run = await f.seedRun(fix, { file: "CHANGELOG.md" });
			if (set === unattended) await enqueue(run);
			else {
				await verified(run);
				await f.svc.tasks.move(fix, "review", "scheduler");
				await f.approve(fix);
			}
			await settings("test -f README.md", REAL);
			await drainAll();
			expect([await f.onMain(run.tip), await f.status(fix)]).toEqual([
				true,
				"done",
			]);
		}, 300_000);

	test("the typo alone, removed while the filed task waits to merge: its work lands like any", async () => {
		const fix = await filedFor(TYPO);
		const run = await f.seedRun(fix, { file: "attempt.txt" });
		await enqueue(run);
		await settings("test -f README.md");
		await drainAll();
		expect([await f.onMain(run.tip), await f.status(fix)]).toEqual([
			true,
			"done",
		]);
		await maintenance().regressionSweep();
		expect(await openFiled()).toEqual([]);
		expect(await notes("new_check_failing")).toEqual([]);
		expect(await notes("repair_task_idle")).toEqual([]);
	}, 300_000);

	test("other work landing that makes it pass leaves the filed task and its run alone, and says so once", async () => {
		const fix = await filedFor(REAL);
		const run = await f.svc.registry.create({
			kind: "task",
			taskId: fix,
			label: "working",
			model: "sonnet",
			cwd: f.root,
		});
		expect(await f.svc.tasks.tryClaim(fix, run.id, 60_000)).toBe(true);
		const stopped: string[] = [];
		const engine = f.svc.engine as unknown as {
			stop: (id: string) => Promise<void>;
		};
		engine.stop = async (id) => {
			stopped.push(id);
		};
		expect((await land(await ownerTask("add it"), "CHANGELOG.md")).landed).toBe(
			true,
		);
		expect(stopped).toEqual([]);
		expect(await f.svc.tasks.get(fix)).toMatchObject({
			status: "in_progress",
			claimedByRunId: run.id,
		});
		expect(await notes("new_check_failing")).toEqual([]);
		const idle = await notes("repair_task_idle");
		// An action note, so the desk shows it.
		expect(idle.map((n) => [n.attention, n.taskId])).toEqual([["act", fix]]);
		await f.ok("inbox.dismiss", { itemId: idle[0]?.id });
		await maintenance().regressionSweep();
		expect(await notes("repair_task_idle")).toEqual([]);
	}, 300_000);

	test("the note says what mfw's task is doing now, and what is refused meanwhile", async () => {
		const fix = await filedFor(REAL);
		expect(await why()).toContain("I filed one task to make it pass.");
		expect(await why()).toContain(
			"I refuse any merge whose result does not pass it.",
		);
		expect(await why()).toContain(
			"If the check is wrong, remove it in the project’s settings.",
		);
		await f.svc.tasks.move(fix, "backlog", "human");
		expect(await why()).toContain("Nobody is working on it now.");
		await f.svc.tasks.move(fix, "ready", "human");
		expect(await why()).not.toContain("Nobody is working on it now.");
		await f.ok("tasks.remove", { id: fix });
		expect(await why()).not.toContain("I filed one task");
		expect(await why()).toContain("I will not file another.");
		await maintenance().regressionSweep();
		// Deleted by the owner: not filed again for the same check.
		expect(await openFiled()).toEqual([]);
		// A newly failing check is one no task was filed for.
		await settings("test -f README.md", REAL, "test -f LICENSE");
		await maintenance().regressionSweep();
		const [next] = await openFiled();
		expect([
			next?.body.includes("LICENSE"),
			next?.body.includes("CHANGELOG"),
		]).toEqual([true, false]);
		expect(await why()).toContain("not filed for all of these");
	}, 300_000);
});

describe("a landing the daemon finishes after dying in it", () => {
	const DIE = new Error("the daemon dies here");
	/** Make the next call of `owner[name]` die, once. */
	const dieAt = (owner: Record<string, unknown>, name: string) => {
		const real = owner[name] as (...a: unknown[]) => unknown;
		owner[name] = async () => {
			owner[name] = real;
			throw DIE;
		};
	};
	const queue = () =>
		f.svc.mergeQueue as unknown as Record<string, unknown> & {
			deps: Record<string, unknown>;
		};

	for (const [where, crash] of [
		[
			"the branch moved, before anything was written",
			() => dieAt(queue(), "recordLanded"),
		],
		[
			"it was recorded, before the task was closed",
			() => dieAt(queue().deps, "onMerged"),
		],
	] as const)
		test(`${where}: what passed on it is still known to have passed`, async () => {
			await unattended(LEGACY);
			await f.commitOnMain("legacy.txt", "x\n");
			const id = await ownerTask("work");
			const run = await f.seedRun(id, { file: "work.txt" });
			await enqueue(run);
			crash();
			await f.svc.mergeQueue.tick().catch(() => {});
			await f.restart();
			await drainAll();
			expect([await f.onMain(run.tip), await f.status(id)]).toEqual([
				true,
				"done",
			]);
			// Nothing swept before the check broke: only the landing saw it pass.
			await gitOk(["rm", "-q", "legacy.txt"], f.root);
			await gitOk(["commit", "-q", "-m", "owner: drop it"], f.root);
			const sweep = await maintenance().regressionSweep();
			expect([sweep.mainRed, sweep.broken, sweep.unmet]).toEqual([
				true,
				[id],
				[],
			]);
		}, 200_000);
});

describe("a check retired while work that ran it is landing", () => {
	/** Run `change` once the branch has moved, while the landing still holds
	 *  the task. */
	function whileLanding(change: () => Promise<unknown>) {
		const deps = (
			f.svc.mergeQueue as unknown as {
				deps: { onLandedPaths: (...a: unknown[]) => Promise<void> };
			}
		).deps;
		const real = deps.onLandedPaths;
		const ran = { value: null as unknown };
		deps.onLandedPaths = async (...args) => {
			deps.onLandedPaths = real;
			ran.value = await change();
			await real(...args);
		};
		return ran;
	}

	test("a project check: nothing remembers that it passed, so put back it is new again", async () => {
		await unattended(plan("test -f README.md", "test -e legacy.txt"));
		await f.commitOnMain("legacy.txt", "x\n");
		const id = await ownerTask("work");
		const run = await f.seedRun(id, { file: "work.txt" });
		await enqueue(run);
		const ran = whileLanding(() =>
			f.ok("settings.update", { patch: { mergeChecks: README } }),
		);
		await drainAll();
		expect([await f.onMain(run.tip), ran.value !== null]).toEqual([true, true]);
		await gitOk(["rm", "-q", "legacy.txt"], f.root);
		await gitOk(["commit", "-q", "-m", "owner: drop it"], f.root);
		await f.ok("settings.update", {
			patch: { mergeChecks: plan("test -f README.md", "test -e legacy.txt") },
		});
		const sweep = await maintenance().regressionSweep();
		expect([sweep.mainRed, sweep.broken, sweep.unmet.length]).toEqual([
			false,
			[],
			1,
		]);
	}, 200_000);

	test("a task check, retired from the epic above the landing task: refused as a whole", async () => {
		await unattended();
		const { id: epic } = (await f.ok("tasks.create", {
			title: "the epic",
			type: "epic",
			status: "backlog",
			verification: plan("test -f README.md"),
		})) as { id: string };
		const child = await leadTask("a child", { parent: epic });
		const run = await f.seedRun(child, { file: "work.txt" });
		await enqueue(run);
		const key = (await f.svc.tasks.heldChecks(epic))?.[0]?.key as string;
		const ran = whileLanding(() =>
			f.api("tasks.retireCheck", { id: epic, key }),
		);
		await drainAll();
		expect((ran.value as { status: number }).status).toBe(409);
		// Not one of them changed: the epic, which was not landing, neither.
		expect([await cardRuns(epic), await cardRuns(child)]).toEqual([
			["test -f README.md"],
			["test -f README.md"],
		]);
		expect(await f.onMain(run.tip)).toBe(true);
		// Afterwards it goes through, for both.
		expect(await f.ok("tasks.retireCheck", { id: epic, key })).toEqual({
			tasks: [epic, child],
		});
	}, 200_000);
});

describe("a recurring definition never makes an unaccepted check accepted", () => {
	test("one found on the previous card, with no record, is not handed on", async () => {
		await unattended();
		const fire = async () =>
			(
				await f.svc.tasks.create({
					title: "weekly",
					source: "lifetime",
					lifetimeDefId: "weekly",
					status: "backlog",
					verification: plan("test -f README.md"),
				})
			).id;
		const one = await fire();
		await leadEdits(one, {
			verification: plan("test -f README.md", "test -d .mfw"),
		});
		// Its record is lost, and the card is seen again as it stands.
		await f.svc.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, taskBaselineKey(one))),
		);
		await f.svc.mergeQueue.taskChecksSeen(
			one,
			(await f.svc.tasks.get(one))?.verification ?? null,
		);
		const before = await f.svc.mergeQueue.taskBaseline(one);
		expect(before.unvouched.length).toBe(2);
		const two = await fire();
		expect(await cardRuns(two)).toEqual(["test -f README.md"]);
		expect(
			runsIn({ checks: (await f.svc.mergeQueue.taskBaseline(two)).required }),
		).toEqual([]);
	}, 200_000);
});

describe("retiring from an epic is one step against landings", () => {
	test("a landing that starts midway waits for all of it: every task changed", async () => {
		await unattended();
		const { id: epic } = (await f.ok("tasks.create", {
			title: "the epic",
			type: "epic",
			status: "backlog",
			verification: plan("test -f README.md"),
		})) as { id: string };
		const child = await leadTask("a child", { parent: epic });
		const grandchild = await leadTask("a grandchild", { parent: child });
		const key = (await f.svc.tasks.heldChecks(epic))?.[0]?.key as string;

		// The queue's own landing of the last task, begun from outside the
		// retirement, once the first has been written.
		const first = Promise.withResolvers<void>();
		const order: string[] = [];
		const landing = first.promise.then(() =>
			f.svc.mergeQueue.gate.land(grandchild, async () => {
				order.push("landing");
				await Bun.sleep(150);
			}),
		);
		const queue = f.svc.mergeQueue;
		const real = queue.retireTaskCheck.bind(queue);
		queue.retireTaskCheck = async (...args) => {
			await real(...args);
			order.push(`retired ${args[0]}`);
			first.resolve();
			await Bun.sleep(100);
		};
		const reply = await f.api("tasks.retireCheck", { id: epic, key });
		await landing;
		expect(reply.status).toBe(200);
		expect(order).toEqual([
			`retired ${epic}`,
			`retired ${child}`,
			`retired ${grandchild}`,
			"landing",
		]);
		expect(await f.svc.tasks.heldChecks(epic)).toEqual([]);
	}, 200_000);
});
