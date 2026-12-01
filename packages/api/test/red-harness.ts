import { expect } from "bun:test";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { mutateConfig } from "../../daemon/src/config.ts";
import type { Maintenance } from "../../daemon/src/maintenance.ts";
import { dismissTheRed, redWayOut } from "./hold-way-out.ts";
import { type RepairHarness, repairHarness } from "./repair-task-harness.ts";

/** A branch that is red, for the tests of what may lift it. */

/** Fails once somebody commits a non-empty `flag.txt`. */
export const R = "! test -s flag.txt";

export async function redHarness(
	opts: {
		/** How many landed tasks of the owner's carry the check. */
		holders?: number;
		/** The check is the project's; one plain task has landed. */
		project?: boolean;
		check?: string;
		files?: Record<string, string>;
		/** The commit that makes the check fail: a file and its content. */
		breakWith?: [string, string];
		/** The owner never accepted the project's checks (with `project`). */
		neverAccepted?: boolean;
	} = {},
) {
	const check = opts.check ?? R;
	const h: RepairHarness = await repairHarness(
		opts.project ? ["test -f README.md", check] : ["test -f README.md"],
		opts.files,
		{ neverAccepted: opts.neverAccepted === true },
	);
	const maintenance = () =>
		(h.f.svc as unknown as { maintenance: Maintenance }).maintenance;
	const deps = () =>
		(maintenance() as unknown as { deps: Record<string, unknown> }).deps;
	/** No repair agent: what a started repair does is not under test. Again
	 *  after a restart. */
	const quiet = () => {
		deps().startRepair = async () => null;
	};
	quiet();
	const sweep = () => maintenance().regressionSweep();
	const isRed = () => maintenance().isMainRed();

	const holders: string[] = [];
	const count = opts.project ? 1 : (opts.holders ?? 1);
	for (let i = 0; i < count; i++) {
		const id = await h.ownerTask(
			`holder ${i}`,
			opts.project ? undefined : h.plan(check),
		);
		if (opts.neverAccepted) {
			// Nothing lands unasked here: the owner approves it on its review.
			const run = await h.f.seedReview(`approved ${i}`, { file: `ok${i}.txt` });
			await h.f.approve(run.taskId);
			await h.drainAll();
			expect(await h.f.onMain(run.tip)).toBe(true);
		} else expect((await h.land(id, `ok${i}.txt`)).landed).toBe(true);
		holders.push(id);
		await sweep();
	}
	await h.f.commitOnMain(...(opts.breakWith ?? ["flag.txt", "x\n"]));
	expect((await sweep()).mainRed).toBe(true);

	/** The commands the branch is tracked as red for. */
	const redFor = async (): Promise<string[]> => {
		const [row] = await h.f.svc.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, "sweep_regressions"));
		return Object.values(
			(row?.value ?? {}) as Record<string, { check?: { run?: string } }>,
		).flatMap((r) => (r.check?.run ? [r.check.run] : []));
	};

	/** Red before and after one more sweep, and for the same check; and, with
	 *  both of the owner's dismissals tried each time, the way out is in front
	 *  of them both before and after it. */
	const stillRed = async () => {
		expect([await isRed(), await redFor()]).toEqual([true, [check]]);
		await redWayOut(h);
		await dismissTheRed(h);
		await redWayOut(h);
		expect((await sweep()).mainRed).toBe(true);
		expect([await isRed(), await redFor()]).toEqual([true, [check]]);
		await dismissTheRed(h);
		await redWayOut(h);
	};

	/** Ordinary work asks to land: whether it did. */
	const offers = async (title: string, file: string) => {
		const id = await h.ownerTask(title);
		const run = await h.f.seedRun(id, { file });
		await h.enqueue(run);
		await h.drainAll();
		return h.f.onMain(run.tip);
	};

	/** The owner's retire button on one holder, for the check. */
	const retireOn = async (id: string) => {
		const found = (await h.holders()).find((x) => x.id === id);
		const entry = found?.checks.find((c) =>
			c.lines.some((l) => l.value === check),
		);
		if (!entry) throw new Error(`settings offer no ${check} on ${id}`);
		await h.f.ok("tasks.retireCheck", { id, key: entry.key });
	};

	/** The second opinion the sweep asks of the brain. */
	const diagnose = (verdict: "flaky" | "environment" | "regression") => {
		deps().diagnose = {
			enabled: true,
			diagnose: async () => ({ status: "ok", verdict }),
		};
	};

	/** The config file changes by a route that is not the owner's save. */
	const hostSetsPrefix = (checkPrefix: string) =>
		mutateConfig(h.f.home, (config) => {
			const entry = config.projects.find((p) => p.name === "demo");
			if (entry) entry.checkPrefix = checkPrefix;
		});

	return {
		h,
		check,
		holders,
		maintenance,
		sweep,
		isRed,
		redFor,
		stillRed,
		offers,
		retireOn,
		diagnose,
		hostSetsPrefix,
		quiet,
	};
}

export type RedHarness = Awaited<ReturnType<typeof redHarness>>;
