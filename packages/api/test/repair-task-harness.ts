import { runSteps } from "@mfw/db/schema";
import { recordProvenance } from "../../daemon/src/brain-runtime/provenance.ts";
import type { Maintenance } from "../../daemon/src/maintenance.ts";
import { openTurn } from "../../daemon/test/support/brain-spawn.ts";
import { lifecycleFixture, type SeededRun } from "./merge-lifecycle-fixture.ts";

/** What the tests of the task mfw files drive it with. */

export const TITLE = "Make the integration branch pass a new check";

export async function repairHarness(
	project: string[] = ["test -f README.md"],
	files: Record<string, string> = {},
	/** A project the owner never accepted the checks of. */
	opts: { neverAccepted?: boolean } = {},
) {
	const plan = (...run: string[]) => ({
		verifier: "deterministic" as const,
		checks: run.map((r) => ({ run: r, expect_exit: 0 })),
	});
	const f = await lifecycleFixture({
		liveChecks: true,
		...(opts.neverAccepted ? { projectNeverAccepted: true } : {}),
		project: {
			assistance: { changeReview: "off" },
			mergeChecks: plan(...project) as never,
		},
	});
	for (const [file, content] of Object.entries(files))
		await f.commitOnMain(file, content);

	const maintenance = () =>
		(f.svc as unknown as { maintenance: Maintenance }).maintenance;

	/** The commands a run of the task started now is judged by. */
	const judgedBy = async (id: string): Promise<string[]> => {
		const started = await f.svc.mergeQueue.startingChecks(id);
		return (started?.started.plan?.checks ?? []).map((c) =>
			"run" in c ? c.run : JSON.stringify(c),
		);
	};

	/** The run's verification passed under the checks it is judged by now. */
	const verified = async (run: SeededRun) => {
		const started = await f.svc.mergeQueue.startingChecks(run.taskId);
		if (!started) throw new Error("no checks to record");
		await f.svc.mergeQueue.recordVerifiedChecks(run.runId, started.started);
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
	};

	/** The enqueue finalize and auto-merge make: nobody clicked. */
	const enqueue = async (run: SeededRun) => {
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
	};

	const drainAll = async () => {
		for (let i = 0; i < 3; i++) {
			await f.drain();
			await f.svc.mergeQueue.retryParked();
		}
		await f.drain();
	};

	const land = async (id: string, file?: string) => {
		const status = await f.status(id);
		if (status !== "ready" && status !== "review")
			await f.svc.tasks.move(id, "ready", "scheduler");
		const run = await f.seedRun(id, file ? { file } : {});
		await enqueue(run);
		await drainAll();
		return { run, landed: await f.onMain(run.tip) };
	};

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

	/** The owner saves the project's checks. */
	const ownerSaves = (...runs: string[]) =>
		f.ok("settings.update", { patch: { mergeChecks: plan(...runs) } });

	const filed = async () =>
		(await f.svc.tasks.list()).filter((t) => t.title === TITLE);

	const notes = async (kind: string) =>
		(await f.svc.inbox.list()).filter((i) => (i.kind as string) === kind);

	const why = async () =>
		(await notes("new_check_failing"))[0]?.card?.why ?? "";

	/**
	 * A landed task of the owner's, then checks of the owner's own on it that
	 * main does not pass: the sweep files a task for them.
	 */
	const filedFor = async (...added: string[]) => {
		const holder = await ownerTask("the holder");
		if (!(await land(holder, "holder.txt")).landed)
			throw new Error("the holder did not land");
		await maintenance().regressionSweep();
		await ownerSets(holder, plan(...added));
		await maintenance().regressionSweep();
		const [task] = await filed();
		if (!task) throw new Error("no task was filed");
		return { holder, fix: task.id };
	};

	let calls = 0;
	/** The lead's own tool, in a session that read nothing untrusted. */
	const lead = async (tool: string, args: Record<string, unknown>) => {
		const turnRunId = await openTurn(f.svc);
		const session = await f.svc.brainRuntime.currentSession();
		await recordProvenance(
			f.svc.handle,
			session?.id as string,
			["host", "owner_board"],
			Date.now(),
		);
		return (await f.svc.brainRuntime.actions.act({
			turnRunId,
			tool,
			args: { rationale: `repair ${++calls}`, ...args },
		})) as unknown as { status: string; result?: { ids?: string[] } };
	};
	const spec = (title: string) => ({
		title,
		type: "implementation",
		size: "s",
		status: "ready",
	});

	/** Who the task screen says created the card. */
	const createdBy = async (id: string): Promise<string | undefined> => {
		const shown = (await f.query("lead.task", { id })) as {
			history: { rows: { kind: string; by: string }[] };
		};
		return shown.history.rows.find((r) => r.kind === "created")?.by;
	};

	/** The tasks the settings offer to retire checks from. */
	const holders = async () =>
		(
			(await f.query("tasks.heldCheckHolders", {})) as {
				holders: {
					id: string;
					checks: { key: string; lines: { value: string }[] }[];
				}[];
			}
		).holders;

	return {
		f,
		plan,
		judgedBy,
		verified,
		enqueue,
		drainAll,
		land,
		ownerTask,
		ownerSets,
		ownerSaves,
		filed,
		notes,
		why,
		filedFor,
		lead,
		spec,
		createdBy,
		holders,
	};
}

export type RepairHarness = Awaited<ReturnType<typeof repairHarness>>;
