import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { engineKv, events as eventsTable } from "@mfw/db/schema";
import {
	acceptedProject,
	checksOf,
	PROJECT_BASELINE_KEY,
} from "../src/checks-baseline.ts";
import { recordLandedChecks } from "../src/checks-on-main.ts";
import { git } from "../src/git.ts";
import { silentLogger } from "../src/log.ts";
import {
	Maintenance,
	type MaintenanceDeps,
	readUnmet,
} from "../src/maintenance.ts";
import { RunRegistry } from "../src/run-registry.ts";
import type { TaskService } from "../src/task-service.ts";
import type { VerificationPlan } from "../src/tasks/types.ts";
import { MFW_EXCLUDE, makeTasks } from "./fixtures/board.ts";
import { useCheckClones } from "./support/check-clones.ts";

/**
 * The sweep runs the checks saved NOW, and blames only what can be to blame: a
 * check the branch has been seen to pass may regress; one it never passed is
 * new, or changed, and no landed task is responsible for it.
 */

const files = (...names: string[]): VerificationPlan => ({
	verifier: "deterministic",
	checks: names.map((n) => ({ files_exist: [n] })),
});

interface F {
	root: string;
	handle: ProjectDbHandle;
	tasks: TaskService;
	registry: RunRegistry;
	/** What the project's saved checks are from now on. */
	save: (plan: VerificationPlan | null) => void;
	maint: (over?: Partial<MaintenanceDeps>) => Maintenance;
	repairs: string[];
	cleanup: () => Promise<void>;
}

let f: F;
afterEach(async () => {
	await f?.cleanup();
});

async function fixture(initial: VerificationPlan | null): Promise<F> {
	const root = await mkdtemp(join(tmpdir(), "mfw-saved-sweep-"));
	await git(["init", "-q", "-b", "main"], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "legacy.txt"), "x\n");
	await writeFile(join(root, "README.md"), "# p\n");
	await git(["add", "-A"], root);
	await git(["commit", "-q", "-m", "init"], root);
	await writeFile(join(root, ".git/info/exclude"), MFW_EXCLUDE);
	const mfwDir = join(root, ".mfw");
	await mkdir(mfwDir, { recursive: true });
	const handle = await openProjectDb(mfwDir);
	const bus = new EventBus();
	let saved = initial;
	const tasks = await makeTasks(handle, bus, mfwDir, "MFW", () => saved);
	const registry = new RunRegistry({
		handle,
		bus,
		runsDir: join(mfwDir, "runs"),
	});
	await git(["add", "-A", "--", ".mfw"], root);
	await git(["commit", "-q", "-m", "board"], root);
	const dropClones = useCheckClones(root);
	const repairs: string[] = [];
	return {
		root,
		handle,
		tasks,
		registry,
		repairs,
		save: (plan) => {
			saved = plan;
		},
		maint: (over = {}) =>
			new Maintenance({
				handle,
				bus,
				tasks,
				registry,
				log: silentLogger(),
				projectRoot: root,
				integrationBranch: "main",
				startRepair: async (id) => {
					repairs.push(id);
					return null;
				},
				...over,
			}),
		cleanup: async () => {
			await dropClones();
			handle.close();
			await rm(root, { recursive: true, force: true });
		},
	};
}

const head = async () =>
	(await git(["rev-parse", "HEAD"], f.root)).stdout.trim();

const commit = async (message: string, change: () => Promise<unknown>) => {
	await change();
	await git(["add", "-A"], f.root);
	await git(["commit", "-q", "-m", message], f.root);
	return head();
};

/** A task landed as the queue lands one: the run, the record of what passed on
 *  the merge commit, and the merge event. */
async function landed(
	title: string,
	over: { verification?: VerificationPlan; event?: boolean } = {},
): Promise<string> {
	const task = await f.tasks.create(
		{
			title,
			...(over.verification ? { verification: over.verification } : {}),
		},
		{ by: "owner" },
	);
	const run = await f.registry.create({
		kind: "task",
		taskId: task.id,
		label: task.id,
		model: "sonnet",
		cwd: f.root,
	});
	await f.registry.finish(run.id, "completed", "merged");
	await f.tasks.move(task.id, "done", "scheduler");
	const sha = await commit(title, () =>
		writeFile(join(f.root, `${task.id}.txt`), title),
	);
	const project = checksOf((await f.tasks.savedProjectChecks()).mergeChecks);
	await recordLandedChecks(f.handle, {
		taskId: task.id,
		sha,
		checks: checksOf(
			(await f.tasks.savedChecks(over.verification ?? null)).plan,
		),
		project,
	});
	if (over.event !== false)
		await f.handle.db.insert(eventsTable).values({
			ts: new Date(),
			type: "merge.completed",
			taskId: task.id,
			runId: run.id,
			payload: { sha, target: "main" },
		});
	return task.id;
}

const dropLegacy = () =>
	commit("drop legacy", () => rm(join(f.root, "legacy.txt")));

describe("a retired check", () => {
	test("is run by nothing: no red, nobody blamed, with the same daemon", async () => {
		f = await fixture(files("legacy.txt"));
		const maint = f.maint();
		await landed("first");
		expect((await maint.regressionSweep()).mainRed).toBe(false);
		f.save(files("README.md"));
		await landed("refactor: drop legacy");
		await dropLegacy();
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.broken, r.unmet, r.infra]).toEqual([
			false,
			[],
			[],
			[],
		]);
		expect(f.repairs).toEqual([]);
		expect(await readUnmet(f.handle.db)).toBeNull();
	}, 60_000);

	test("releases a red branch it alone was holding, without waiting for a sweep", async () => {
		f = await fixture(files("legacy.txt"));
		const maint = f.maint();
		await landed("first");
		await dropLegacy();
		expect((await maint.regressionSweep()).mainRed).toBe(true);
		f.save(files("README.md"));
		await maint.releaseRetiredChecks();
		expect(await maint.isMainRed()).toBe(false);
	}, 60_000);

	test("does not release a red branch another check still holds", async () => {
		f = await fixture(files("legacy.txt", "README.md"));
		const maint = f.maint();
		await landed("first");
		await commit("drop both", async () => {
			await rm(join(f.root, "legacy.txt"));
			await rm(join(f.root, "README.md"));
		});
		expect((await maint.regressionSweep()).mainRed).toBe(true);
		f.save(files("README.md"));
		await maint.releaseRetiredChecks();
		expect(await maint.isMainRed()).toBe(true);
	}, 60_000);

	test("put back later, it is new again: what landed meanwhile is not blamed", async () => {
		f = await fixture(files("legacy.txt"));
		const maint = f.maint();
		await landed("first");
		await maint.regressionSweep();
		f.save(files("README.md"));
		await maint.releaseRetiredChecks();
		await landed("refactor");
		await dropLegacy();
		await maint.regressionSweep();
		f.save(files("README.md", "legacy.txt"));
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.broken, r.unmet.length]).toEqual([false, [], 1]);
	}, 60_000);

	test("still accepted and only taken out of the file, it is still run: the floor", async () => {
		f = await fixture(files("legacy.txt"));
		await f.handle.db.insert(engineKv).values({
			key: PROJECT_BASELINE_KEY,
			value: acceptedProject({
				mergeChecks: files("legacy.txt"),
				checkPrefix: null,
			}),
			updatedAt: new Date(),
		});
		const maint = f.maint();
		const id = await landed("first");
		await maint.regressionSweep();
		f.save(files("README.md"));
		await dropLegacy();
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.broken]).toEqual([true, [id]]);
	}, 60_000);
});

describe("a check the branch has never passed", () => {
	test("added after the landings: not red, nobody blamed, one note, no repair of a landed task", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint();
		await landed("first");
		await landed("second");
		await maint.regressionSweep();
		f.save(files("README.md", "CHANGELOG.md"));
		const first = await maint.regressionSweep();
		expect([first.mainRed, first.broken, first.unmet.length]).toEqual([
			false,
			[],
			1,
		]);
		const note = await readUnmet(f.handle.db);
		expect(note?.checks.map((c) => c.check)).toEqual([
			{ files_exist: ["CHANGELOG.md"] },
		]);
		for (let i = 0; i < 4; i++)
			expect((await maint.regressionSweep()).escalated).toBe(false);
		expect((await readUnmet(f.handle.db))?.since).toBe(note?.since as number);
		expect(f.repairs).toEqual([]);
		// Self-repair is off here: nothing is filed.
		expect((await f.tasks.list()).length).toBe(2);
	}, 60_000);

	test("with self-repair on, one ordinary task is filed to pass it, carrying it", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint({ selfRepair: () => true });
		await landed("first");
		await maint.regressionSweep();
		f.save(files("README.md", "CHANGELOG.md"));
		await maint.regressionSweep();
		await maint.regressionSweep();
		const filed = (await f.tasks.list()).filter((t) => t.status !== "done");
		expect(filed.map((t) => [t.status, t.verification?.checks])).toEqual([
			["ready", [{ files_exist: ["CHANGELOG.md"] }]],
		]);
		expect((await readUnmet(f.handle.db))?.fixTaskId).toBe(filed[0]?.id);
		// A second new check while that task is open files nothing more.
		f.save(files("README.md", "CHANGELOG.md", "LICENSE"));
		await maint.regressionSweep();
		expect((await f.tasks.list()).length).toBe(2);
		// The owner deletes it: the same checks are not filed again.
		await f.tasks.remove(filed[0]?.id as string);
		await maint.regressionSweep();
		expect((await f.tasks.list()).length).toBe(1);
	}, 60_000);

	test("a CHANGED check is a new one: the task that passed the old one is not blamed", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint();
		await landed("first");
		await maint.regressionSweep();
		f.save(files("README.rst"));
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.broken, r.unmet.length]).toEqual([false, [], 1]);
	}, 60_000);

	test("once it passes the note goes, and from then on it can regress", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint();
		await landed("first");
		f.save(files("README.md", "CHANGELOG.md"));
		expect((await maint.regressionSweep()).unmet.length).toBe(1);
		await commit("changelog", () =>
			writeFile(join(f.root, "CHANGELOG.md"), "c\n"),
		);
		expect((await maint.regressionSweep()).unmet).toEqual([]);
		expect(await readUnmet(f.handle.db)).toBeNull();
		await commit("drop changelog", () => rm(join(f.root, "CHANGELOG.md")));
		const r = await maint.regressionSweep();
		// The first task's landing never ran it, so it is not listed for it.
		expect([r.mainRed, r.broken]).toEqual([true, []]);
	}, 60_000);
});

describe("who a real regression names", () => {
	test("only the tasks whose own landing ran the check", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint();
		const before = await landed("landed before the check existed");
		await maint.regressionSweep();
		f.save(files("README.md", "legacy.txt"));
		const after = await landed("landed with it");
		await dropLegacy();
		const r = await maint.regressionSweep();
		expect(r.mainRed).toBe(true);
		expect(r.broken).toEqual([after]);
		expect(r.broken).not.toContain(before);
	}, 60_000);

	test("the one merge after the commit where it passed is the cause, not the merge that passed it", async () => {
		f = await fixture(null);
		const maint = f.maint();
		const owns = await landed("owns the check", {
			verification: files("legacy.txt"),
		});
		// Another task, not held to it, removes the file.
		await dropLegacy();
		const culprit = await f.tasks.create({ title: "culprit" });
		await f.handle.db.insert(eventsTable).values({
			ts: new Date(),
			type: "merge.completed",
			taskId: culprit.id,
			runId: "r-culprit",
			payload: { sha: await head(), target: "main" },
		});
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.broken]).toEqual([true, [owns]]);
		expect(f.repairs).toEqual([culprit.id]);
	}, 60_000);
});

describe("saved checks that cannot be read", () => {
	test("blame nobody and leave the branch as it was", async () => {
		f = await fixture(files("README.md"));
		await landed("first");
		const maint = f.maint();
		await maint.regressionSweep();
		const broken = Object.create(f.tasks) as TaskService;
		broken.savedProjectChecks = async () => {
			throw new Error("unreadable config");
		};
		broken.list = f.tasks.list.bind(f.tasks);
		const r = await f.maint({ tasks: broken }).regressionSweep();
		expect([r.checked, r.mainRed, r.broken]).toEqual([0, false, []]);
		expect(r.infra.length).toBe(1);
	}, 60_000);
});
