import { afterEach, describe, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { brainActions, engineKv, mergeJobs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { InjectedExecutorCrash } from "../../daemon/src/brain-runtime/executor.ts";
import { configPath, mutateConfig } from "../../daemon/src/config.ts";
import {
	mergeApprovalKey,
	readMergeApproval,
} from "../../daemon/src/merge-approval.ts";
import type { VerificationPlan } from "../../daemon/src/tasks/types.ts";
import { openTurn } from "../../daemon/test/support/brain-spawn.ts";
import { OWNER } from "../../daemon/test/support/owner.ts";
import {
	type DaemonOptions,
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * An approval carries the checks it was given for. The queue runs those, never
 * whatever the task or the project asks for when it gets round to landing; and
 * anyone but the owner changing them withdraws it. Real git, the real queue,
 * the real lead tools, and `run` checks executing under real bwrap (only the
 * systemd layer is a stand-in).
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const start = (options: DaemonOptions = {}) =>
	lifecycleFixture({ liveChecks: true, ...options });

const plan = (...checks: VerificationPlan["checks"]): VerificationPlan => ({
	verifier: "deterministic",
	checks,
});
const command = (run: string) => ({ run, expect_exit: 0 });

/** The task's own check: main must not hold a file called `poison`. */
const NO_POISON = plan(command("test ! -e poison"));

const PARKED_BY_THE_CHECK =
	"the merge commit failed verification: run: test ! -e poison";

/** Approved while main is red, so the job waits; main then gains `poison`, so
 *  the approved check fails on the merge commit. */
async function approvedThenPoisoned(): Promise<SeededRun> {
	const run = await f.seedReview();
	await f.svc.tasks.edit(run.taskId, { verification: NO_POISON });
	await f.setMainRed(true);
	await f.approve(run.taskId);
	await f.commitOnMain("poison", "x\n");
	return run;
}

/** Let the queue do all it will, retries included. */
async function settleQueue() {
	await f.setMainRed(false);
	for (let i = 0; i < 4; i++) {
		await f.drain();
		await f.svc.mergeQueue.retryParked();
	}
	await f.drain();
}

async function expectNotLanded(run: SeededRun) {
	await settleQueue();
	expect(await f.onMain(run.tip)).toBe(false);
	expect(await f.status(run.taskId)).not.toBe("done");
}

/** The approved check ran in the sandbox on the merge commit and said no: not a
 *  sandbox that refused to run it, which reads as a crash. */
async function expectTheCheckSaidNo() {
	const [parked] = await f.eventsOfType("merge.parked");
	expect(parked?.payload.reason).toBe(PARKED_BY_THE_CHECK);
	expect(parked?.payload.crashed).toBeUndefined();
}

const rev = (id: string) =>
	f.svc.tasks.store.get(id)?.file.frontmatter.rev as number;

let calls = 0;
/** One act-tool call as the lead makes it. A call the decision rights hold for
 *  the owner is approved: still the lead's change. */
async function leadAct(tool: string, args: Record<string, unknown>) {
	const turnRunId = await openTurn(f.svc);
	const r = await f.svc.brainRuntime.actions.act({
		turnRunId,
		tool,
		args: { rationale: `test ${++calls}`, ...args },
	});
	expect(r.rejection).toBeUndefined();
	if (r.status !== "held") {
		expect(r.status).toBe("applied");
		return { held: false };
	}
	const done = await f.svc.brainRuntime.actions.resolveHeld({
		by: OWNER,
		actionId: r.actionId,
		approve: true,
	});
	expect(done.rejection).toBeUndefined();
	return { held: true };
}

const leadSetsChecks = (id: string, verification: unknown) =>
	leadAct("update_task", {
		id,
		baseRev: rev(id),
		patch: { verification },
	});

const BY_THE_LEAD =
	"Approval withdrawn because the task was changed by the lead. Approve again to land it.";
const CHECKS_CHANGED =
	"Approval withdrawn because the project’s checks changed after it was given. Approve again to land it.";

const approvalOf = async (runId: string) => {
	const [row] = await f.svc.handle.db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, mergeApprovalKey(runId)));
	return readMergeApproval(row?.value);
};

/** Edit the daemon's config file as a person or a program would, not through
 *  the daemon. */
const editConfigFile = (entry: Record<string, unknown>) =>
	mutateConfig(f.home, (config) => {
		config.projects = [{ name: "demo", root: f.root, ...entry }];
	});

/** The project's own default check, the one the approval is given under. */
const PROJECT_NO_POISON = { project: { mergeChecks: NO_POISON } };

async function approvedUnderProjectChecks(): Promise<SeededRun> {
	const run = await f.seedReview();
	await f.setMainRed(true);
	await f.approve(run.taskId);
	await f.commitOnMain("poison", "x\n");
	return run;
}

async function expectWithdrawn(run: SeededRun, sentence: string) {
	await expectNotLanded(run);
	const job = await f.job(run.runId);
	expect(job?.state).toBe("cancelled");
	expect(job?.error).toBe(sentence);
}

/** The lead's other tools that change what an approved task asks for, each
 *  called as the lead calls it. */
describe("the lead's tools that reshape an approved task withdraw the approval", () => {
	const part = (title: string, extra: Record<string, unknown> = {}) => ({
		title,
		type: "implementation",
		size: "s",
		...extra,
	});
	test.each([
		[
			"split_task keeping it as an epic",
			(id: string) =>
				leadAct("split_task", {
					id,
					into: [part("first half"), part("second half")],
					keep_original: "epic",
				}),
		],
		[
			"create_tasks under it",
			(id: string) =>
				leadAct("create_tasks", { tasks: [part("child", { parent: id })] }),
		],
		[
			"reparent moving a task under it",
			async (id: string) => {
				const other = await f.svc.tasks.create({
					title: "other",
					status: "backlog",
				});
				return leadAct("reparent", { id: other.id, parent: id });
			},
		],
		[
			"update_task rewriting its criteria",
			(id: string) =>
				leadAct("update_task", {
					id,
					baseRev: rev(id),
					patch: { acceptance: [{ text: "something easier" }] },
				}),
		],
	] as const)(
		"%s",
		async (_name, act) => {
			f = await start();
			const run = await f.seedReview();
			// An epic can hold tasks: every case starts from one that can be split.
			await f.svc.tasks.edit(run.taskId, { verification: NO_POISON });
			await f.setMainRed(true);
			await f.approve(run.taskId);
			await act(run.taskId);
			const job = await f.job(run.runId);
			expect([job?.state, job?.error]).toEqual(["cancelled", BY_THE_LEAD]);
			await expectNotLanded(run);
		},
		90_000,
	);

	test("a spec the lead writes late, for a task approved meanwhile, is the lead's change", async () => {
		f = await start();
		const executor = (
			f.svc.brainRuntime.actions as unknown as {
				deps: {
					executor: {
						deps: { crashAt?: (point: string) => void };
						execute(actionId: string): Promise<{ status: string }>;
					};
				};
			}
		).deps.executor;
		// The daemon dies after the task is written and before its spec is.
		executor.deps.crashAt = (point) => {
			if (point === "board.after_write")
				throw new InjectedExecutorCrash(point as never);
		};
		const turnRunId = await openTurn(f.svc);
		await expect(
			f.svc.brainRuntime.actions.act({
				turnRunId,
				tool: "create_tasks",
				args: {
					rationale: "a task with a spec",
					tasks: [part_("new work", "Do the easy thing.")],
				},
			}),
		).rejects.toThrow(InjectedExecutorCrash);
		executor.deps.crashAt = undefined;
		const task = (await f.svc.tasks.list()).find((t) => t.title === "new work");
		const id = task?.id as string;
		await f.svc.tasks.move(id, "review", "scheduler");
		const run = await f.seedRun(id);
		await f.setMainRed(true);
		await f.approve(id);
		// The replay writes the spec the owner never saw.
		const [action] = await f.svc.handle.db
			.select()
			.from(brainActions)
			.where(eq(brainActions.tool, "create_tasks"));
		await executor.execute(action?.id as string);
		expect((await f.svc.tasks.getSpec(id))?.body).toContain("easy thing");
		const job = await f.job(run.runId);
		expect([job?.state, job?.error]).toEqual(["cancelled", BY_THE_LEAD]);
	}, 90_000);
});

const part_ = (title: string, spec: string) => ({
	title,
	spec,
	type: "implementation",
	size: "s",
});

describe("the note about a merge that could not land", () => {
	test("names the branch of the job, not the project's or a fixed one", async () => {
		f = await start();
		const run = await f.seedReview();
		await f.setMainRed(true);
		await f.approve(run.taskId);
		// The job's own record: it lands on `trunk` whatever the project does.
		await f.svc.handle.db
			.update(mergeJobs)
			.set({ state: "parked", targetBranch: "trunk", parkRetries: 99 })
			.where(eq(mergeJobs.runId, run.runId));
		const note = (await f.svc.inbox.list()).find(
			(item) => item.kind === "merge_parked",
		);
		expect(note?.card?.title).toBe(
			"A finished task could not be brought onto “trunk”",
		);
	}, 90_000);
});

describe("approving again a job queued before the checks were kept", () => {
	/** The record as it was before this: no substance, no checks. */
	const asBefore = async (runId: string) => {
		const key = mergeApprovalKey(runId);
		const [row] = await f.svc.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, key));
		const {
			checks: _c,
			policies: _p,
			substance: _s,
			...old
		} = row?.value as Record<string, unknown>;
		await f.svc.handle.db
			.update(engineKv)
			.set({ value: old })
			.where(eq(engineKv.key, key));
	};

	test("a card changed by hand since is refused, not taken in unseen", async () => {
		f = await start();
		const run = await f.seedReview();
		await f.setMainRed(true);
		await f.approve(run.taskId);
		await asBefore(run.runId);
		const card = f.svc.tasks.store.get(run.taskId)?.path as string;
		const text = await readFile(card, "utf8");
		await writeFile(card, `${text}\nTyped by hand.\n`);
		// Before any scan has seen it.
		const reply = await f.approveReply(run.taskId);
		expect([reply.status, reply.message]).toEqual([
			409,
			"The task changed after you approved it, so that approval is withdrawn. Check the task, then approve again.",
		]);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		await settleQueue();
		expect(await f.onMain(run.tip)).toBe(false);
	}, 90_000);

	test("an untouched card is approved anew, with the checks as they are", async () => {
		f = await start();
		const run = await f.seedReview();
		await f.setMainRed(true);
		await f.approve(run.taskId);
		await asBefore(run.runId);
		await f.approve(run.taskId);
		expect((await approvalOf(run.runId))?.checks).not.toBeNull();
		await settleQueue();
		expect(await f.onMain(run.tip)).toBe(true);
	}, 90_000);
});

describe("the owner's change keeps the approval, and the approved checks still run", () => {
	const ownerLoosensTask = (id: string) =>
		f.ok("tasks.update", {
			id,
			patch: { verification: plan(command("true")) },
		});

	test("the task's checks", async () => {
		f = await start();
		const run = await approvedThenPoisoned();
		await ownerLoosensTask(run.taskId);
		expect((await f.job(run.runId))?.state).toBe("queued");
		expect((await approvalOf(run.runId))?.checks?.plan?.checks).toContainEqual(
			command("test ! -e poison"),
		);
		await expectNotLanded(run);
		await expectTheCheckSaidNo();
	}, 90_000);

	test("approving again takes the new checks, and those run", async () => {
		f = await start();
		const run = await approvedThenPoisoned();
		await ownerLoosensTask(run.taskId);
		await f.approve(run.taskId);
		await settleQueue();
		expect(await f.onMain(run.tip)).toBe(true);
		expect(await f.status(run.taskId)).toBe("done");
	}, 90_000);

	test("approving again while the old checks run: the old pass lands nothing", async () => {
		f = await start();
		const run = await f.seedReview();
		await f.setMainRed(true);
		await f.approve(run.taskId);
		await f.setMainRed(false);
		const hooks = (
			f.svc.mergeQueue as unknown as {
				deps: {
					verifyMerge: (...args: unknown[]) => Promise<{ passed: boolean }>;
				};
			}
		).deps;
		const real = hooks.verifyMerge;
		hooks.verifyMerge = async (...args) => {
			const verdict = await real(...args);
			hooks.verifyMerge = real;
			// The owner asks for more while the approved checks are running.
			await f.ok("tasks.update", {
				id: run.taskId,
				patch: { verification: plan(command("false")) },
			});
			await f.approve(run.taskId);
			return verdict;
		};
		const head = await f.mainHead();
		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
		expect(await f.mainHead()).toBe(head);
		await expectNotLanded(run);
	}, 90_000);

	// A replaced set of project checks never runs: an approval waiting when the
	// owner replaces them runs the new ones.
	test("the project's checks, changed in the settings: the new ones are what runs", async () => {
		f = await start(PROJECT_NO_POISON);
		const run = await approvedUnderProjectChecks();
		await f.ok("settings.update", { patch: { mergeChecks: null } });
		expect((await f.job(run.runId))?.state).toBe("queued");
		await f.setMainRed(false);
		await settleQueue();
		expect(await f.onMain(run.tip)).toBe(true);
	}, 90_000);

	test("an owner's settings change does not take in an edit made by hand before it", async () => {
		f = await start(PROJECT_NO_POISON);
		const run = await approvedUnderProjectChecks();
		await editConfigFile({ mergeChecks: null });
		await f.ok("settings.update", { patch: { checkPrefix: "env" } });
		await expectWithdrawn(run, CHECKS_CHANGED);
	}, 90_000);
});

describe("anyone else's change of the project's checks withdraws the approval", () => {
	test.each([
		["the merge checks removed", { mergeChecks: null }],
		[
			"the merge checks replaced",
			{ mergeChecks: plan({ diff_against_base: true }) },
		],
		[
			"a check prefix that passes everything",
			{ mergeChecks: NO_POISON, checkPrefix: "true #" },
		],
	])(
		"the config file edited by hand: %s",
		async (_name, entry) => {
			f = await start(PROJECT_NO_POISON);
			const run = await approvedUnderProjectChecks();
			// No restart: it counts before the daemon applies it.
			await editConfigFile(entry);
			await expectWithdrawn(run, CHECKS_CHANGED);
		},
		90_000,
	);

	test.each([
		["the merge checks removed", { mergeChecks: null }],
		["the check prefix added", { mergeChecks: NO_POISON, checkPrefix: "env" }],
	])(
		"edited while the daemon is down: %s",
		async (_name, project) => {
			f = await start(PROJECT_NO_POISON);
			const run = await approvedUnderProjectChecks();
			await f.restart(() => editConfigFile(project), project);
			await expectWithdrawn(run, CHECKS_CHANGED);
		},
		90_000,
	);

	test("approving again over a hand edit nobody has seen is refused", async () => {
		f = await start(PROJECT_NO_POISON);
		const run = await approvedUnderProjectChecks();
		await editConfigFile({ mergeChecks: null });
		// Before any scan or tick.
		const reply = await f.approveReply(run.taskId);
		expect([reply.status, reply.message]).toEqual([
			409,
			"The task changed after you approved it, so that approval is withdrawn. Check the task, then approve again.",
		]);
		await expectNotLanded(run);
		expect((await f.job(run.runId))?.error).toBe(CHECKS_CHANGED);
	}, 90_000);

	test("a settings change that names no owner", async () => {
		f = await start(PROJECT_NO_POISON);
		const run = await approvedUnderProjectChecks();
		await f.svc.settings.update({ mergeChecks: null });
		// At once, before any scan or tick.
		expect((await f.job(run.runId))?.error).toBe(CHECKS_CHANGED);
		await expectNotLanded(run);
	}, 90_000);

	test("a config file that cannot be read lands nothing", async () => {
		f = await start(PROJECT_NO_POISON);
		await approvedUnderProjectChecks();
		await writeFile(configPath(f.home), "{ not json");
		const head = await f.mainHead();
		await f.setMainRed(false);
		await f.drain().catch(() => []);
		expect(await f.mainHead()).toBe(head);
		await rm(configPath(f.home));
	}, 90_000);

	test("an API token cannot send checks or settings at all", async () => {
		f = await start();
		const run = await approvedThenPoisoned();
		f.as({
			kind: "token",
			id: "token:t1",
			tokenId: "t1",
			name: "ci",
			scopes: ["board:write", "runs:act"],
			project: null,
			projectRef: null,
		});
		for (const [path, input] of [
			[
				"tasks.update",
				{ id: run.taskId, patch: { verification: plan(command("true")) } },
			],
			["settings.update", { patch: { mergeChecks: null } }],
		] as const)
			expect((await f.api(path, input)).status).toBe(403);
		expect((await f.job(run.runId))?.state).toBe("queued");
	}, 90_000);
});

describe("the task's card and the board's config, edited behind the daemon", () => {
	const cardOf = (id: string) => f.svc.tasks.store.get(id)?.path as string;
	const replaceIn = async (path: string, from: string, to: string) => {
		const text = await readFile(path, "utf8");
		expect(text).toContain(from);
		await writeFile(path, text.replaceAll(from, to));
	};

	test("the card's check edited by hand", async () => {
		f = await start();
		const run = await approvedThenPoisoned();
		await replaceIn(cardOf(run.taskId), "test ! -e poison", "test 1 = 1");
		await f.svc.tasks.refresh();
		await expectNotLanded(run);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 90_000);

	test("the card's check edited while the daemon is down", async () => {
		f = await start();
		const run = await approvedThenPoisoned();
		const card = cardOf(run.taskId);
		await f.restart(() => replaceIn(card, "test ! -e poison", "test 1 = 1"));
		await expectNotLanded(run);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 90_000);

	test("board.yaml edited so the card's checks are no longer a field of a task", async () => {
		f = await start();
		const run = await approvedThenPoisoned();
		await f.restart(() =>
			replaceIn(
				join(f.root, "board.yaml"),
				"verification: { type: json, optional: true }",
				"unused_checks: { type: json, optional: true }",
			),
		);
		await expectNotLanded(run);
	}, 90_000);
});

describe("a changed verification plan does not keep the approval", () => {
	test("unchanged, the approved check runs and stops the landing", async () => {
		f = await start();
		const run = await approvedThenPoisoned();
		await expectNotLanded(run);
		await expectTheCheckSaidNo();
	}, 90_000);

	test.each([
		["only diff_against_base", plan({ diff_against_base: true })],
		["a check that always passes", plan(command("true"))],
		["only a file it expects", plan({ files_exist: ["README.md"] })],
	])(
		"the lead leaves %s",
		async (_name, next) => {
			f = await start();
			const run = await approvedThenPoisoned();
			await leadSetsChecks(run.taskId, next);
			// At once, before any scan or tick.
			const job = await f.job(run.runId);
			await expectNotLanded(run);
			expect(job?.state).toBe("cancelled");
			expect(job?.error).toBe(BY_THE_LEAD);
		},
		90_000,
	);
});
