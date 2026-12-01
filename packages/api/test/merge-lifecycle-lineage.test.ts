import { afterEach, describe, expect, test } from "bun:test";
import { engineKv, runSteps } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { recordProvenance } from "../../daemon/src/brain-runtime/provenance.ts";
import { mutateConfig } from "../../daemon/src/config.ts";
import { openTurn } from "../../daemon/test/support/brain-spawn.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * What lands without the owner, and how often the owner is asked. The checks
 * they accepted are a floor every unattended landing runs beside what is saved,
 * so the ordinary flows need no click, and nothing anyone else does can leave a
 * check out. In the safety cases `main` holds `poison`: a check lost on the way
 * is a poisoned landing. Real services and bwrap.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const plan = (...run: string[]) => ({
	verifier: "deterministic" as const,
	checks: run.map((r) => ({ run: r, expect_exit: 0 })),
});
const NO_POISON = plan("test ! -e poison");
const README = plan("test -f README.md");
const OFF = { assistance: { changeReview: "off" as const } };

let calls = 0;
async function lead(tool: string, args: Record<string, unknown>) {
	if (tool === "split_task")
		args.into = (args.into as object[]).map((c) => ({
			type: "implementation",
			size: "s",
			...c,
		}));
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
		args: { rationale: `call ${++calls}`, ...args },
	});
}

/** The run's verification passed under the task's checks as they are now. */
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
async function automatic(run: SeededRun) {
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

/** Ready, verified, queued by nobody and worked: whether it landed. */
async function autoLand(taskId: string) {
	if ((await f.status(taskId)) !== "ready")
		await f.svc.tasks.move(taskId, "ready", "scheduler");
	const run = await f.seedRun(taskId);
	await verified(run);
	const out = await automatic(run);
	await drainAll();
	return { run, out, landed: await f.onMain(run.tip) };
}

const ownerTask = async (title: string, verification?: unknown) =>
	(
		(await f.ok("tasks.create", {
			title,
			status: "ready",
			...(verification ? { verification } : {}),
		})) as { id: string }
	).id;

const runsOf = async (id: string) =>
	((await f.svc.tasks.get(id))?.verification?.checks ?? []).map((c) =>
		"run" in c ? c.run : JSON.stringify(c),
	);

const fresh = async (mergeChecks: unknown = README) => {
	f = await lifecycleFixture({
		liveChecks: true,
		project: { ...OFF, mergeChecks: mergeChecks as never },
	});
};

const poisonMain = () => f.commitOnMain("poison", "x\n");

/** The owner's clicks the rule may ask for. None is made unless a test says. */
const clicks = async () =>
	(await f.svc.inbox.list()).filter(
		(i) => i.attention === "act" && i.severity !== "info",
	);

/** Landed by itself, and nothing waits for the owner. */
async function landsAlone(taskId: string) {
	const tried = await autoLand(taskId);
	expect([tried.out.queued, tried.landed]).toEqual([true, true]);
	expect(await f.status(taskId)).toBe("done");
	expect(await clicks()).toEqual([]);
	return tried;
}

const edit = async (id: string, patch: object, action: string) => {
	const task = await f.svc.tasks.get(id);
	await f.svc.tasks.editByBrain(id, patch, {
		baseRev: task?.contentRev as number,
		actionId: action,
	});
};

const leadTask = async (title: string, over: object = {}) => {
	const out = await lead("create_tasks", {
		tasks: [{ title, status: "ready", ...over }],
	});
	expect(out.status).toBe("applied");
	return (out as unknown as { result: { ids: string[] } }).result
		.ids[0] as string;
};

const tokenPrincipal = {
	kind: "token",
	id: "tok",
	tokenId: "tok",
	name: "t",
	scopes: ["status:read", "board:read", "board:write", "runs:act"],
	project: null,
} as never;
const OWNER = { kind: "owner", id: "o1", sessionId: "s1" } as const;

const acceptProject = async () => {
	const shown = await f.svc.mergeQueue.projectChecks();
	await f.ok("settings.acceptProjectChecks", {
		hash: shown.hash,
		approveCommands: null,
	});
	await drainAll();
};

describe("the ordinary flows ask the owner for nothing", () => {
	test("a new project: the owner's task", async () => {
		await fresh();
		await landsAlone(await ownerTask("do the work"));
	}, 120_000);

	test("a task the lead wrote, with or without checks of its own", async () => {
		await fresh();
		await landsAlone(await leadTask("a lead task"));
		await landsAlone(
			await leadTask("another", {
				verification: plan("test -d .mfw"),
			}),
		);
	}, 120_000);

	test("a token's task and a trigger's", async () => {
		await fresh();
		f.as(tokenPrincipal);
		const { id } = (await f.ok("tasks.create", {
			title: "from a token",
			status: "backlog",
		})) as { id: string };
		f.as(OWNER);
		await landsAlone(id);
		const fired = await f.svc.tasks.create({
			title: "weekly",
			source: "lifetime",
			lifetimeDefId: "weekly",
			status: "ready",
		});
		await landsAlone(fired.id);
	}, 120_000);

	test("a split: no question, each part carries the checks and lands", async () => {
		await fresh();
		const id = await ownerTask("do the work", plan("test -d .mfw"));
		await f.svc.tasks.move(id, "backlog", "human");
		const out = await lead("split_task", {
			id,
			into: [
				{ title: "do the first half of the work", body: "half one" },
				{ title: "do the second half of the work", body: "half two" },
			],
			keep_original: "archive",
		});
		expect(out.status).toBe("applied");
		const parts = (await f.svc.tasks.list()).filter(
			(t) => t.splitFromId === id,
		);
		expect(parts).toHaveLength(2);
		for (const part of parts) {
			expect(await runsOf(part.id)).toEqual(["test -d .mfw"]);
			await landsAlone(part.id);
		}
	}, 180_000);

	test("a merge: no question, the union lands", async () => {
		await fresh();
		const a = await ownerTask("one", plan("test -d .mfw"));
		const b = await ownerTask("two");
		const out = await lead("merge_tasks", {
			ids: [b, a],
			into: { title: "do all of it together", body: "everything" },
		});
		expect(out.status).toBe("applied");
		const merged = (await f.svc.tasks.list()).find(
			(t) => t.title === "do all of it together",
		);
		expect(await runsOf(merged?.id as string)).toEqual(["test -d .mfw"]);
		await landsAlone(merged?.id as string);
	}, 120_000);

	test("an owner's task the lead rewrote, and one it added a check to", async () => {
		await fresh();
		const id = await ownerTask("tidy the docs", plan("test -d .mfw"));
		await edit(id, { body: "tidy them well" }, "e1");
		await edit(
			id,
			{ verification: plan("test -d .mfw", "test -f README.md") },
			"e2",
		);
		await landsAlone(id);
	}, 120_000);

	test("a check taken off that still passes: it runs, work lands, one note to read", async () => {
		await fresh();
		const id = await ownerTask("do the work", NO_POISON);
		await edit(id, { verification: plan("true") }, "w1");
		const tried = await autoLand(id);
		expect(tried.landed).toBe(true);
		expect(await clicks()).toEqual([]);
		const note = (await f.svc.inbox.list()).find(
			(i) => i.kind === "checks_kept",
		);
		expect([note?.attention, note?.detail]).toEqual([
			"know",
			"test ! -e poison",
		]);
	}, 120_000);

	test("the owner adds a project check in the settings: used at once, no restart", async () => {
		await fresh();
		await f.ok("settings.update", {
			patch: { mergeChecks: plan("test -f README.md", "test -d .mfw") },
		});
		await landsAlone(await ownerTask("do the work"));
	}, 120_000);

	test("a project check removed outside mfw that still passes: work lands under both", async () => {
		await fresh(NO_POISON);
		await mutateConfig(f.home, (c) => {
			c.projects = [{ name: "demo", root: f.root, mergeChecks: README }];
		});
		const tried = await autoLand(await ownerTask("do the work"));
		expect(tried.landed).toBe(true);
		// The note about the project is there to read, and holds nothing.
		const note = (await f.svc.inbox.list()).find(
			(i) => i.kind === "project_checks",
		);
		expect([note?.severity, note?.detail.includes("poi")]).toEqual([
			"attention",
			true,
		]);
	}, 120_000);
});

describe("nothing accepted is left out, whoever tries", () => {
	for (const [how, make] of [
		[
			"a split",
			async (id: string) => {
				await f.svc.tasks.move(id, "backlog", "human");
				await lead("split_task", {
					id,
					into: [
						{
							title: "do the first half of the work",
							body: "half one",
							verification: README,
						},
						{ title: "do the second half of the work", body: "half two" },
					],
					keep_original: "archive",
				});
				return (await f.svc.tasks.list()).find((t) => t.splitFromId === id)
					?.id as string;
			},
		],
		[
			"a merge with a plain task",
			async (id: string) => {
				const plain = await ownerTask("tidy the docs");
				await lead("merge_tasks", {
					ids: [plain, id],
					into: { title: "do all of it together", body: "everything" },
				});
				return (await f.svc.tasks.list()).find(
					(t) => t.title === "do all of it together",
				)?.id as string;
			},
		],
		[
			"a child filed under it",
			async (id: string) =>
				(
					await f.svc.tasks.createBatch(
						[{ title: "a part", type: "implementation", parentId: id }],
						{ actionId: "c1" },
					)
				)[0]?.id as string,
		],
		[
			"a follow-up of its run",
			async (id: string) =>
				(
					await f.svc.tasks.create({
						title: "found on the way",
						source: "followup",
						discoveredFrom: id,
						status: "ready",
					})
				).id,
		],
		[
			"the lead weakening it",
			async (id: string) => {
				await edit(id, { verification: plan("true") }, "w1");
				return id;
			},
		],
		[
			"a hand edit of the card",
			async (id: string) => {
				const path = f.svc.tasks.store.get(id)?.path as string;
				const text = await Bun.file(path).text();
				await Bun.write(path, text.replace("test ! -e poison", "echo ok"));
				await f.svc.tasks.refresh();
				return id;
			},
		],
		[
			"a token's change, then a restart",
			async (id: string) => {
				await f.svc.tasks.edit(
					id,
					{ verification: plan("true") },
					{ token: { id: "t1", mayDispatch: true } },
				);
				await f.restart();
				return id;
			},
		],
		[
			"a hand edit while the daemon is down",
			async (id: string) => {
				const path = f.svc.tasks.store.get(id)?.path as string;
				await f.restart(async () => {
					const text = await Bun.file(path).text();
					await Bun.write(path, text.replace("test ! -e poison", "echo ok"));
				});
				return id;
			},
		],
		[
			"a caller that names no author",
			async (id: string) => {
				await f.svc.tasks.edit(id, { verification: plan("true") });
				return id;
			},
		],
	] as const) {
		test(`${how}: the poisoned work never lands`, async () => {
			await fresh();
			const checked = await ownerTask("do the guarded work", NO_POISON);
			await poisonMain();
			const id = await make(checked);
			const tried = await autoLand(id);
			expect(tried.landed).toBe(false);
			expect(await f.status(id)).not.toBe("done");
		}, 180_000);
	}

	test("a check taken off that fails goes to the owner, who is told", async () => {
		await fresh();
		const id = await ownerTask("do the work", NO_POISON);
		await edit(id, { verification: plan("true") }, "w1");
		await poisonMain();
		const tried = await autoLand(id);
		expect(tried.landed).toBe(false);
		expect(await f.status(id)).toBe("review");
		const shown = await f.svc.review.bundle(id);
		expect(shown.checkPlan?.since).toBe("accepted");
		expect(shown.checkPlan?.was?.map((l) => l.value)).toContain(
			"test ! -e poison",
		);
		// The owner's one answer for this task: it lands under what was shown.
		await f.approve(id);
		await drainAll();
		expect(await f.onMain(tried.run.tip)).toBe(true);
		// And what they were shown is the task's floor now: it is not asked again.
		expect(
			(await f.svc.mergeQueue.taskBaseline(id)).required.map((c) =>
				"run" in c ? c.run : "",
			),
		).toEqual(["true"]);
		await f.ok("tasks.move", { id, to: "ready" });
		await landsAlone(id);
	}, 120_000);

	test("when the saved checks fail too it is an ordinary failed merge", async () => {
		await fresh();
		const id = await ownerTask("do the work", NO_POISON);
		await edit(id, { verification: plan("test -e nowhere") }, "w1");
		await poisonMain();
		const run = await f.seedRun(id);
		await verified(run);
		await automatic(run);
		await f.drain();
		// Not held up for the owner over the old check: parked, to be retried.
		expect((await f.job(run.runId))?.state).toBe("parked");
	}, 120_000);

	test("an approval that names no checks does not lower the task's floor", async () => {
		await fresh();
		const task = await f.svc.tasks.create(
			{
				title: "task",
				status: "ready",
				readyMode: "manual",
				verification: README,
			},
			{ by: "owner" },
		);
		// The lead takes off a check the project runs anyway: nothing is left out.
		await edit(task.id, { verification: null }, "w1");
		await f.svc.tasks.move(task.id, "review", "scheduler");
		const run = await f.seedRun(task.id);
		// Over the API it is no approval at all.
		const reply = await f.api("tasks.approve", {
			id: task.id,
			checksHash: undefined,
		});
		expect(reply.status).toBe(409);
		expect(await f.job(run.runId)).toBeNull();
		// And the queue, asked without them, takes the approval of unchanged
		// checks and accepts nothing by it.
		await f.svc.mergeQueue.enqueue({
			runId: run.runId,
			taskId: task.id,
			branch: (await f.svc.registry.get(run.runId))?.branch as string,
			targetBranch: "main",
			ownerApproved: "review",
		});
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(true);
		expect(
			(await f.svc.mergeQueue.taskBaseline(task.id)).required,
		).toHaveLength(1);
	}, 120_000);

	test("the lead archiving an open checked task asks first; a token cannot", async () => {
		await fresh();
		const id = await ownerTask("do the guarded work", NO_POISON);
		await f.svc.tasks.move(id, "backlog", "human");
		const out = await lead("set_status", {
			id,
			to: "archived",
			reason: "obsolete",
		});
		expect(JSON.stringify(out)).toContain('"status":"held"');
		f.as(tokenPrincipal);
		const reply = await f.api("tasks.move", { id, to: "archived" });
		f.as(OWNER);
		expect(reply.status).toBe(403);
		// The service refuses it too, whatever reaches it.
		await expect(
			f.svc.tasks.move(id, "archived", "human", undefined, {
				token: { id: "tok", mayDispatch: true },
			}),
		).rejects.toThrow("needs the owner");
		expect(await f.status(id)).toBe("backlog");
	}, 60_000);

	test("a card from before floors were kept: what it holds at load stays required", async () => {
		await fresh();
		const id = await ownerTask("do the guarded work", NO_POISON);
		await f.svc.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, `checks_baseline:task:${id}`)),
		);
		await f.restart();
		// Weakened afterwards, by hand, with the daemon down: no write of mfw's.
		const path = f.svc.tasks.store.get(id)?.path as string;
		await f.restart(async () => {
			const text = await Bun.file(path).text();
			await Bun.write(path, text.replace("test ! -e poison", "echo ok"));
		});
		await poisonMain();
		expect((await autoLand(id)).landed).toBe(false);
	}, 120_000);

	test("a deleted task's floor passes to no card that takes its number", async () => {
		await fresh();
		const id = await ownerTask("do the work", NO_POISON);
		const path = f.svc.tasks.store.get(id)?.path as string;
		const text = await Bun.file(path).text();
		await f.svc.tasks.remove(id, "owner");
		expect((await f.svc.mergeQueue.taskBaseline(id)).required).toEqual([]);
		await Bun.write(path, text.replace("test ! -e poison", "test -d .mfw"));
		await f.svc.tasks.refresh();
		expect(
			(await f.svc.mergeQueue.taskBaseline(id)).required.map((c) =>
				"run" in c ? c.run : "",
			),
		).toEqual(["test -d .mfw"]);
	}, 60_000);
});

describe("the project's checks: asked once, for every task, by their own action", () => {
	test("after an upgrade: every merge waits, one action releases them all", async () => {
		f = await lifecycleFixture({
			liveChecks: true,
			project: { ...OFF, mergeChecks: README },
			projectNeverAccepted: true,
		});
		const first = await autoLand(await ownerTask("one"));
		const second = await autoLand(await ownerTask("two"));
		expect([first.landed, second.landed]).toEqual([false, false]);
		const notes = (await f.svc.inbox.list()).filter(
			(i) => i.kind === "project_checks",
		);
		expect(notes).toHaveLength(1);
		expect(notes[0]?.detail).toContain("2 merges wait for this one answer");
		expect((await f.job(first.run.runId))?.state).toBe("queued");
		await acceptProject();
		expect([
			await f.onMain(first.run.tip),
			await f.onMain(second.run.tip),
		]).toEqual([true, true]);
		expect(await clicks()).toEqual([]);
	}, 180_000);

	test("an old project check that fails: both wait, one action, both land", async () => {
		await fresh(NO_POISON);
		await f.restart(
			() =>
				mutateConfig(f.home, (c) => {
					c.projects = [{ name: "demo", root: f.root, mergeChecks: README }];
				}),
			{ ...OFF, mergeChecks: README },
		);
		await poisonMain();
		const x = await autoLand(await ownerTask("task x"));
		const y = await autoLand(await ownerTask("task y"));
		expect([x.landed, y.landed]).toEqual([false, false]);
		expect((await f.svc.mergeQueue.projectChecks()).waiting).toBe(2);
		await acceptProject();
		expect([await f.onMain(x.run.tip), await f.onMain(y.run.tip)]).toEqual([
			true,
			true,
		]);
	}, 180_000);

	test("approving one task accepts nothing for the project", async () => {
		await fresh(NO_POISON);
		await f.restart(
			() =>
				mutateConfig(f.home, (c) => {
					c.projects = [{ name: "demo", root: f.root, mergeChecks: null }];
				}),
			{ ...OFF, mergeChecks: null },
		);
		const before = await f.svc.mergeQueue.projectBaseline();
		const x = await f.svc.tasks.create(
			{
				title: "task x",
				status: "review",
				readyMode: "manual",
				verification: README,
			},
			{ by: "owner" },
		);
		const run = await f.seedRun(x.id);
		await f.approve(x.id);
		await drainAll();
		expect(await f.onMain(run.tip)).toBe(true);
		expect(await f.svc.mergeQueue.projectBaseline()).toEqual(before);
		await poisonMain();
		const y = await autoLand(await ownerTask("task y"));
		expect(y.landed).toBe(false);
	}, 120_000);

	test("saved checks that tighten are what runs, before any restart", async () => {
		await fresh();
		await poisonMain();
		await f.ok("settings.update", { patch: { mergeChecks: NO_POISON } });
		const one = await autoLand(await ownerTask("work one"));
		expect(one.landed).toBe(false);
		// A second change: the checks two versions old never run alone.
		await f.ok("settings.update", {
			patch: { mergeChecks: plan("test -d .mfw", "false") },
		});
		const two = await autoLand(await ownerTask("work two"));
		expect(two.landed).toBe(false);
	}, 180_000);

	test("a manual approval waiting when the owner saves new checks is judged by them", async () => {
		await fresh();
		await f.setMainRed(true);
		const task = await f.seedReview();
		await f.approve(task.taskId);
		await poisonMain();
		await f.ok("settings.update", { patch: { mergeChecks: NO_POISON } });
		await f.setMainRed(false);
		await drainAll();
		expect(await f.onMain(task.tip)).toBe(false);
	}, 120_000);

	test("a new check prefix cannot run beside the old: one question for the project", async () => {
		await fresh();
		await mutateConfig(f.home, (c) => {
			c.projects = [
				{ name: "demo", root: f.root, mergeChecks: README, checkPrefix: "env" },
			];
		});
		const tried = await autoLand(await ownerTask("do the work"));
		expect(tried.landed).toBe(false);
		await acceptProject();
		expect(await f.onMain(tried.run.tip)).toBe(true);
	}, 120_000);

	test("with no accepted check at all, nothing lands until a check is added once", async () => {
		await fresh(null);
		const a = await autoLand(await ownerTask("one"));
		const b = await autoLand(await ownerTask("two"));
		expect([a.landed, b.landed]).toEqual([false, false]);
		await f.ok("settings.update", { patch: { mergeChecks: README } });
		await drainAll();
		expect([await f.onMain(a.run.tip), await f.onMain(b.run.tip)]).toEqual([
			true,
			true,
		]);
	}, 180_000);

	test("a waiting merge never keeps another from landing, in the same pass", async () => {
		await fresh(null);
		await f.setMainRed(true);
		const runs = [];
		for (const [title, checks] of [
			["no check at all", undefined],
			["has one", README],
		] as const) {
			const id = await ownerTask(title, checks);
			const run = await f.seedRun(id);
			await verified(run);
			await automatic(run);
			runs.push(run);
		}
		await f.setMainRed(false);
		// One tick: the first waits, the second lands.
		expect(await f.svc.mergeQueue.tick()).toBe("merged");
		expect(await f.onMain(runs[1]?.tip as string)).toBe(true);
		expect(await f.onMain(runs[0]?.tip as string)).toBe(false);
	}, 120_000);

	test("accepting names the checks shown: a stale hash is refused", async () => {
		f = await lifecycleFixture({ projectNeverAccepted: true });
		const reply = await f.api("settings.acceptProjectChecks", {
			hash: "0".repeat(64),
			approveCommands: null,
		});
		expect(reply.status).toBe(409);
		expect(await f.svc.mergeQueue.projectBaseline()).toBeNull();
	}, 60_000);

	test("checks replaced while an approved landing runs: it goes round again", async () => {
		await fresh();
		await f.setMainRed(true);
		const task = await f.seedReview();
		await f.approve(task.taskId);
		await poisonMain();
		await f.setMainRed(false);
		const hooks = (
			f.svc.mergeQueue as unknown as {
				deps: { verifyMerge: (...a: unknown[]) => Promise<unknown> };
			}
		).deps;
		const real = hooks.verifyMerge;
		hooks.verifyMerge = async (...args) => {
			const verdict = await real(...args);
			hooks.verifyMerge = real;
			await f.ok("settings.update", { patch: { mergeChecks: NO_POISON } });
			return verdict;
		};
		await drainAll();
		expect(await f.onMain(task.tip)).toBe(false);
	}, 120_000);
});
