import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { engineKv, events as eventsTable } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import {
	acceptedProject,
	checksOf,
	PROJECT_BASELINE_KEY,
	taskBaselineKey,
} from "../src/checks-baseline.ts";
import {
	forgetRetiredProofs,
	recordLandedChecks,
} from "../src/checks-on-main.ts";
import { git } from "../src/git.ts";
import { silentLogger } from "../src/log.ts";
import {
	Maintenance,
	type MaintenanceDeps,
	NotRedForError,
} from "../src/maintenance.ts";
import { readRepairRecord } from "../src/new-check-task.ts";
import { RunRegistry } from "../src/run-registry.ts";
import type { TaskService } from "../src/task-service.ts";
import type { VerificationPlan } from "../src/tasks/types.ts";
import { MFW_EXCLUDE, makeTasks } from "./fixtures/board.ts";
import { useCheckClones } from "./support/check-clones.ts";
import { OWNER } from "./support/owner.ts";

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

/** The checks the branch has never passed, as they are read now. */
const unmetNow = async () => {
	const unmet = await f.tasks.unmetChecks();
	return unmet.entries.length > 0
		? { since: unmet.since, checks: unmet.entries.map((e) => e.check) }
		: null;
};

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
	const ran = checksOf(
		(await f.tasks.savedChecks(over.verification ?? null)).plan,
	);
	await recordLandedChecks(f.handle, {
		taskId: task.id,
		sha,
		checks: ran,
		project,
		held: ran,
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
		expect(await unmetNow()).toBeNull();
	}, 60_000);

	test("retired while the branch is red for it, it keeps the branch red until it is seen passing", async () => {
		f = await fixture(files("legacy.txt"));
		const maint = f.maint();
		await landed("first");
		await dropLegacy();
		expect((await maint.regressionSweep()).mainRed).toBe(true);
		f.save(files("README.md"));
		for (let i = 0; i < 3; i++)
			expect((await maint.regressionSweep()).mainRed).toBe(true);
		await commit("restore", () => writeFile(join(f.root, "legacy.txt"), "x\n"));
		expect((await maint.regressionSweep()).mainRed).toBe(false);
	}, 60_000);

	test("one of two seen passing again leaves the branch red for the other", async () => {
		f = await fixture(files("legacy.txt", "README.md"));
		const maint = f.maint();
		await landed("first");
		await commit("drop both", async () => {
			await rm(join(f.root, "legacy.txt"));
			await rm(join(f.root, "README.md"));
		});
		expect((await maint.regressionSweep()).mainRed).toBe(true);
		f.save(files("README.md"));
		await commit("restore the readme", () =>
			writeFile(join(f.root, "README.md"), "# p\n"),
		);
		const r = await maint.regressionSweep();
		expect([r.mainRed, await maint.isMainRed()]).toEqual([true, true]);
	}, 60_000);

	test("put back later, it is new again: what landed meanwhile is not blamed", async () => {
		f = await fixture(files("legacy.txt"));
		const maint = f.maint();
		await landed("first");
		await maint.regressionSweep();
		f.save(files("README.md"));
		await maint.regressionSweep();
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
		const note = await unmetNow();
		expect(note?.checks).toEqual([{ files_exist: ["CHANGELOG.md"] }]);
		for (let i = 0; i < 4; i++)
			expect((await maint.regressionSweep()).escalated).toBe(false);
		expect((await unmetNow())?.since).toBe(note?.since as number);
		expect(f.repairs).toEqual([]);
		// Self-repair is off here: nothing is filed.
		expect((await f.tasks.list()).length).toBe(2);
	}, 60_000);

	test("with self-repair on, one ordinary task is filed to pass it, naming it", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint({ selfRepair: () => true });
		await landed("first");
		await maint.regressionSweep();
		f.save(files("README.md", "CHANGELOG.md"));
		await maint.regressionSweep();
		await maint.regressionSweep();
		const filed = (await f.tasks.list()).filter((t) => t.status !== "done");
		// No check is on the card: what a run of it is held to is what any
		// task's is, here the project's checks. Its text says what it is for.
		expect(filed.map((t) => [t.status, t.verification])).toEqual([
			["ready", null],
		]);
		expect(filed[0]?.body).toContain("CHANGELOG.md");
		expect((await f.tasks.savedChecks(null)).plan?.checks).toContainEqual({
			files_exist: ["CHANGELOG.md"],
		});
		expect((await readRepairRecord(f.handle.db)).id).toBe(
			filed[0]?.id as string,
		);
		// A second new check while that task is open files nothing more.
		f.save(files("README.md", "CHANGELOG.md", "LICENSE"));
		await maint.regressionSweep();
		expect((await f.tasks.list()).length).toBe(2);
		// The owner deletes it: its check is not filed again. The one it never
		// named gets a task of its own.
		await f.tasks.remove(filed[0]?.id as string);
		await maint.regressionSweep();
		await maint.regressionSweep();
		const [next, ...more] = (await f.tasks.list()).filter(
			(t) => t.status !== "done",
		);
		expect(more).toEqual([]);
		expect([
			next?.body.includes("LICENSE"),
			next?.body.includes("CHANGELOG"),
		]).toEqual([true, false]);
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
		expect(await unmetNow()).toBeNull();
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

/**
 * The task mfw files for checks the branch has never passed is an ordinary
 * one: once filed, nothing that happens to a check does anything to it.
 */
describe("the task filed for a new check is left alone", () => {
	const TITLE = "Make the integration branch pass a new check";
	const filed = async () =>
		(await f.tasks.list()).filter((t) => t.title === TITLE);
	const open = async () =>
		(await filed()).filter((t) => !["done", "archived"].includes(t.status));

	/** A task is landed and swept, then `names` are saved and swept. */
	async function asked(...names: string[]) {
		f = await fixture(files("README.md"));
		const maint = f.maint({ selfRepair: () => true });
		await landed("first");
		await maint.regressionSweep();
		f.save(files("README.md", ...names));
		await maint.regressionSweep();
		const [task] = await open();
		return { maint, id: task?.id as string };
	}
	const card = async (id: string) => {
		const task = await f.tasks.get(id);
		return [task?.status, task?.readyMode, task?.contentRev, task?.body];
	};

	for (const [what, change] of [
		["it is retired", async () => f.save(files("README.md"))],
		[
			"it passes by other work",
			async () => {
				await commit("changelog", () =>
					writeFile(join(f.root, "CHANGELOG.md"), "c\n"),
				);
			},
		],
		[
			"another check fails too",
			async () => f.save(files("README.md", "CHANGELOG.md", "LICENSE")),
		],
	] as const)
		for (const state of ["ready", "backlog"] as const)
			test(`${what}, while it is ${state}: not moved, not rewritten, none beside it`, async () => {
				const { maint, id } = await asked("CHANGELOG.md");
				if (state === "backlog") await f.tasks.move(id, "backlog", "human");
				await f.tasks.setPendingFeedback(id, "Also rename the helper.");
				const before = await card(id);
				await change();
				await maint.regressionSweep();
				await maint.regressionSweep();
				expect(await card(id)).toEqual(before);
				expect(f.tasks.pendingFeedback(id)).toBe("Also rename the helper.");
				expect((await filed()).map((t) => t.id)).toEqual([id]);
			}, 60_000);

	test("a check's hidden characters are written out in the task's text, never raw", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint({ selfRepair: () => true });
		await landed("first");
		await maint.regressionSweep();
		f.save({
			verifier: "deterministic",
			checks: [
				{ files_exist: ["README.md"] },
				{
					run: "test -f no-such # ‮gnp.exe⁦​ \u0007",
					expect_exit: 0,
				},
			],
		});
		await maint.regressionSweep();
		const [task] = await open();
		const body = task?.body ?? "";
		expect(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(body)).toBe(false);
		for (const code of ["202E", "2066", "200B", "2028", "0007"])
			expect(body).toContain(`U+${code}`);
	}, 60_000);

	test("while one runs on it, a retired check changes nothing of the claim", async () => {
		const { maint, id } = await asked("no-such-typo");
		const run = await f.registry.create({
			kind: "task",
			taskId: id,
			label: id,
			model: "sonnet",
			cwd: f.root,
		});
		expect(await f.tasks.tryClaim(id, run.id, 60_000)).toBe(true);
		f.save(files("README.md"));
		await maint.regressionSweep();
		expect(await f.tasks.get(id)).toMatchObject({
			status: "in_progress",
			claimedByRunId: run.id,
		});
	}, 60_000);

	test("once it is closed, only checks no task was filed for get one", async () => {
		const { maint, id } = await asked("CHANGELOG.md");
		f.save(files("README.md", "CHANGELOG.md", "LICENSE"));
		await maint.regressionSweep();
		await f.tasks.move(id, "archived", "human");
		for (let i = 0; i < 3; i++) await maint.regressionSweep();
		const [next, ...more] = await open();
		expect(more).toEqual([]);
		expect([
			next?.body.includes("LICENSE"),
			next?.body.includes("CHANGELOG"),
		]).toEqual([true, false]);
		await f.tasks.move(next?.id as string, "archived", "human");
		for (let i = 0; i < 3; i++) await maint.regressionSweep();
		expect(await open()).toEqual([]);
		expect((await filed()).length).toBe(2);
	}, 90_000);

	test("a check retired and put back is a new one to file for", async () => {
		const { maint, id } = await asked("CHANGELOG.md");
		await f.tasks.move(id, "archived", "human");
		f.save(files("README.md"));
		await maint.regressionSweep();
		f.save(files("README.md", "CHANGELOG.md"));
		await maint.regressionSweep();
		const now = await open();
		expect(now.length).toBe(1);
		expect(now[0]?.id).not.toBe(id);
	}, 60_000);

	test("with self-repair off meanwhile, nothing counts as asked for", async () => {
		f = await fixture(files("README.md"));
		let on = false;
		const maint = f.maint({ selfRepair: () => on });
		await landed("first");
		await maint.regressionSweep();
		f.save(files("README.md", "CHANGELOG.md"));
		await maint.regressionSweep();
		expect(await open()).toEqual([]);
		expect((await readRepairRecord(f.handle.db)).asked).toEqual([]);
		on = true;
		await maint.regressionSweep();
		expect((await open()).length).toBe(1);
	}, 60_000);

	test("while mfw's card cannot be read it may well be open: nothing is filed beside it", async () => {
		const { maint, id } = await asked("CHANGELOG.md");
		await writeFile(
			f.tasks.store.get(id)?.path as string,
			"---\ntitle: [\n---\n",
		);
		await f.tasks.refresh();
		expect(f.tasks.unreadableCards().map((c) => c.id)).toContain(id);
		f.save(files("README.md", "CHANGELOG.md", "LICENSE"));
		await maint.regressionSweep();
		await maint.regressionSweep();
		expect(await filed()).toEqual([]);
		expect((await readRepairRecord(f.handle.db)).id).toBe(id);
	}, 60_000);

	test("nothing is forgotten about a check whose task cannot be read", async () => {
		f = await fixture(null);
		const maint = f.maint({ selfRepair: () => true });
		const first = await landed("first", { verification: files("README.md") });
		await maint.regressionSweep();
		await f.tasks.edit(
			first,
			{ verification: files("README.md", "CHANGELOG.md") },
			{
				by: "owner",
				baseRev: (await f.tasks.get(first))?.contentRev as number,
			},
		);
		await maint.regressionSweep();
		const [task] = await open();
		await f.tasks.move(task?.id as string, "archived", "human");
		await maint.regressionSweep();
		const asked = (await readRepairRecord(f.handle.db)).asked;
		expect(asked.length).toBe(1);
		// Nothing but the card says the check is required, and it cannot be read.
		await f.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, taskBaselineKey(first))),
		);
		const path = f.tasks.store.get(first)?.path as string;
		const whole = await readFile(path, "utf8");
		await writeFile(path, "---\ntitle: [\n---\n");
		await f.tasks.refresh();
		expect(f.tasks.unreadableCards().map((c) => c.id)).toContain(first);
		await maint.regressionSweep();
		expect((await f.tasks.unmetChecks()).kept.length).toBe(1);
		expect((await readRepairRecord(f.handle.db)).asked).toEqual(asked);
		// Read again, it is still one a task was filed for: no second one.
		await writeFile(path, whole);
		await f.tasks.refresh();
		await maint.regressionSweep();
		expect((await f.tasks.unmetChecks()).entries.length).toBe(1);
		expect(await open()).toEqual([]);
	}, 90_000);

	test("a filing cut short before its card is made again, for the same checks", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint({ selfRepair: () => true });
		await landed("first");
		await maint.regressionSweep();
		f.save(files("README.md", "CHANGELOG.md"));
		const create = f.tasks.create.bind(f.tasks);
		f.tasks.create = async () => {
			f.tasks.create = create;
			throw new Error("the daemon dies here");
		};
		await expect(maint.regressionSweep()).rejects.toThrow("dies here");
		await maint.regressionSweep();
		await maint.regressionSweep();
		expect((await open()).map((t) => t.body.includes("CHANGELOG.md"))).toEqual([
			true,
		]);
		expect(await filed()).toHaveLength(1);
	}, 60_000);

	for (const when of ["after", "before"] as const)
		test(`a crash ${when} the card is written leaves one filed task, even as the failing checks change`, async () => {
			f = await fixture(files("README.md"));
			const maint = f.maint({ selfRepair: () => true });
			await landed("first");
			await maint.regressionSweep();
			f.save(files("README.md", "CHANGELOG.md"));
			const create = f.tasks.create.bind(f.tasks);
			f.tasks.create = async (...args) => {
				f.tasks.create = create;
				if (when === "after") await create(...args);
				throw new Error("the daemon dies here");
			};
			await expect(maint.regressionSweep()).rejects.toThrow("dies here");
			expect((await open()).length).toBe(when === "after" ? 1 : 0);
			// Other checks fail by the time a daemon looks again.
			f.save(files("README.md", "LICENSE"));
			await maint.regressionSweep();
			const now = await open();
			expect(now.length).toBe(1);
			expect(await filed()).toHaveLength(1);
			// Made before the crash, the card tells of what failed then. Not
			// made, it is made now and tells of what fails now.
			expect(now[0]?.body).toContain(
				when === "after" ? "CHANGELOG.md" : "LICENSE",
			);
			expect((await readRepairRecord(f.handle.db)).id).toBe(
				now[0]?.id as string,
			);
		}, 60_000);

	test("a task check on a landed task is looked at however many tasks land after it", async () => {
		f = await fixture(null);
		const maint = f.maint({ selfRepair: () => true });
		const first = await landed("first", { verification: files("README.md") });
		await maint.regressionSweep();
		await f.tasks.edit(
			first,
			{ verification: files("README.md", "CHANGELOG.md") },
			{
				by: "owner",
				baseRev: (await f.tasks.get(first))?.contentRev as number,
			},
		);
		await maint.regressionSweep();
		await landed("later", { verification: files("README.md") });
		await commit("changelog", () =>
			writeFile(join(f.root, "CHANGELOG.md"), "c\n"),
		);
		// A sample of one: the newest done task, which does not hold it.
		await maint.regressionSweep(1);
		expect(await unmetNow()).toBeNull();
	}, 60_000);

	test("what is stored about a failing check never holds the check itself", async () => {
		await asked("copy-nowhere.txt");
		const rows = await f.handle.db.select().from(engineKv);
		expect(
			rows
				.filter((r) => JSON.stringify(r.value).includes("copy-nowhere"))
				.map((r) => r.key),
		).toEqual([]);
	}, 60_000);
});

/**
 * What the version before this one stored: regressions by task, and the last
 * tip a whole sweep passed on. Neither says which checks passed.
 */
describe("an upgrade from records that name tasks, not checks", () => {
	const LEGACY = files("legacy.txt");

	/** The board as that version left it: nothing here is known per check. */
	async function oldRecords(over: {
		greenSha?: string;
		broken?: string[];
		red?: boolean;
		/** What a row called failing, when not the legacy file. */
		details?: Record<string, string>;
	}) {
		for (const key of ["checks_on_main", "checks_landed:MFW-1", "main_red"])
			await f.handle.db.delete(engineKv).where(eq(engineKv.key, key));
		const rows: { key: string; value: Record<string, unknown> }[] = [];
		if (over.greenSha)
			rows.push({
				key: "sweep_last_green_sha",
				value: { sha: over.greenSha, at: 1 },
			});
		rows.push({
			key: "sweep_regressions",
			value: Object.fromEntries(
				(over.broken ?? []).map((id) => [
					id,
					{
						since: 1,
						attempts: 2,
						lastCheckedAt: 1,
						// As that version wrote it: what the verifier calls each.
						detail: over.details?.[id] ?? "files_exist: legacy.txt",
					},
				]),
			),
		});
		if (over.red)
			rows.push({ key: "main_red", value: { red: true, since: 1 } });
		for (const row of rows)
			await f.handle.db
				.insert(engineKv)
				.values({ ...row, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value: row.value, updatedAt: new Date() },
				});
	}

	test("main already red, with a commit where it passed: it stays red, sweep after sweep", async () => {
		f = await fixture(LEGACY);
		const maint = f.maint();
		const id = await landed("first");
		const green = await head();
		await dropLegacy();
		await oldRecords({ greenSha: green, broken: [id], red: true });
		for (let i = 0; i < 3; i++) {
			const r = await maint.regressionSweep();
			expect([r.mainRed, r.broken, r.unmet]).toEqual([true, [id], []]);
			expect(await maint.isMainRed()).toBe(true);
		}
	}, 60_000);

	test("main already red and no sweep ever passed: the old verdict stands", async () => {
		f = await fixture(LEGACY);
		const maint = f.maint();
		const id = await landed("first");
		await dropLegacy();
		await oldRecords({ broken: [id], red: true });
		for (let i = 0; i < 2; i++) {
			const r = await maint.regressionSweep();
			expect([r.mainRed, r.broken, r.unmet]).toEqual([true, [id], []]);
			// The two sweeps before the upgrade count: this is the third.
			expect(r.escalated).toBe(true);
		}
		await commit("restore", () => writeFile(join(f.root, "legacy.txt"), "x\n"));
		expect((await maint.regressionSweep()).mainRed).toBe(false);
	}, 60_000);

	test("broken after the last old sweep, not yet noticed: found", async () => {
		f = await fixture(LEGACY);
		const maint = f.maint();
		const id = await landed("first");
		const green = await head();
		await dropLegacy();
		await oldRecords({ greenSha: green });
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.unmet]).toEqual([true, []]);
		expect(r.broken).toEqual([]);
		expect(id).toBeDefined();
	}, 60_000);

	test("a check that did not pass at that commit either was never passed", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint();
		await landed("first");
		await oldRecords({ greenSha: await head() });
		f.save(files("README.md", "CHANGELOG.md"));
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.broken, r.unmet.length]).toEqual([false, [], 1]);
	}, 60_000);

	test("the old commit speaks once: a check added after the first sweep is new", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint();
		await landed("first");
		const green = await head();
		await dropLegacy();
		await oldRecords({ greenSha: green });
		expect((await maint.regressionSweep()).mainRed).toBe(false);
		f.save(files("README.md", "legacy.txt"));
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.unmet.length]).toEqual([false, 1]);
	}, 60_000);

	test("the first sweep's second opinion calls it flaky: the next one still knows it passed", async () => {
		f = await fixture(LEGACY);
		const id = await landed("first");
		const green = await head();
		await dropLegacy();
		await oldRecords({ greenSha: green, broken: [id], red: true });
		let verdict: "flaky" | "regression" = "flaky";
		const maint = f.maint({
			diagnose: {
				enabled: true,
				diagnose: async () => ({ status: "ok", verdict }),
			},
		});
		expect((await maint.regressionSweep()).unmet).toEqual([]);
		verdict = "regression";
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.broken, r.unmet]).toEqual([true, [id], []]);
	}, 60_000);

	test("a retirement before the first sweep loses nothing of the old records", async () => {
		f = await fixture(files("legacy.txt", "README.md"));
		const maint = f.maint();
		const id = await landed("first");
		const green = await head();
		await dropLegacy();
		await oldRecords({ greenSha: green, broken: [id], red: true });
		f.save(LEGACY);
		expect(await maint.isMainRed()).toBe(true);
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.broken]).toEqual([true, [id]]);
	}, 60_000);

	test("a row naming a check that cannot be found any more keeps the branch red", async () => {
		f = await fixture(LEGACY);
		const maint = f.maint();
		const id = await landed("first");
		await dropLegacy();
		await oldRecords({ broken: [id], red: true });
		// The check is gone from the settings, and the card never held it.
		f.save(files("README.md"));
		// Until a sweep has looked for what it names, it cannot be stopped: that
		// sweep may find it.
		const [item] = await maint.redItems();
		const key = item?.key as string;
		expect(await maint.stopView(key)).toBeNull();
		await expect(maint.stopRequiring(OWNER, key)).rejects.toThrow(
			NotRedForError,
		);
		expect(await maint.isMainRed()).toBe(true);
		for (let i = 0; i < 3; i++) {
			const r = await maint.regressionSweep();
			expect([r.mainRed, r.broken]).toEqual([true, [id]]);
			expect(await maint.isMainRed()).toBe(true);
		}
		expect((await maint.stopView(key))?.earlier?.taskId).toBe(id);
	}, 60_000);

	test("a row naming two checks, one of them gone, keeps both: the one found passing lifts nothing", async () => {
		f = await fixture(LEGACY);
		const maint = f.maint();
		const id = await landed("first");
		await dropLegacy();
		await oldRecords({
			broken: [id],
			red: true,
			details: { [id]: "files_exist: legacy.txt, files_exist: gone.txt" },
		});
		expect((await maint.regressionSweep()).mainRed).toBe(true);
		expect(await maint.redItems()).toHaveLength(2);
		await commit("restore", () => writeFile(join(f.root, "legacy.txt"), "x\n"));
		expect((await maint.regressionSweep()).mainRed).toBe(true);
		const left = await maint.redItems();
		expect(left.map((i) => i.earlier?.taskId)).toEqual([id]);
	}, 60_000);

	test("one stop of a check leaves the branch red, at once, while an old row remains", async () => {
		f = await fixture(LEGACY);
		const stopped: string[] = [];
		const maint = f.maint({
			stopCheck: async (_by, command) => {
				stopped.push(command);
			},
		});
		const id = await landed("first");
		await dropLegacy();
		await oldRecords({
			broken: [id, "MFW-99"],
			red: true,
			details: { "MFW-99": "files_exist: gone.txt" },
		});
		expect((await maint.regressionSweep()).mainRed).toBe(true);
		const items = await maint.redItems();
		expect(items.map((i) => i.earlier?.taskId ?? "check").sort()).toEqual([
			"MFW-99",
			"check",
		]);
		const check = items.find((i) => i.check)?.key as string;
		await maint.stopRequiring(OWNER, check);
		expect(stopped).toHaveLength(1);
		// Before any sweep: the row alone still holds the branch red.
		expect(await maint.isMainRed()).toBe(true);
		expect((await maint.redItems()).map((i) => i.earlier?.taskId)).toEqual([
			"MFW-99",
		]);
	}, 60_000);

	test("a row whose task is gone keeps the branch red", async () => {
		f = await fixture(files("README.md"));
		const maint = f.maint();
		const id = await landed("first", { verification: LEGACY });
		await dropLegacy();
		await oldRecords({ broken: [id], red: true });
		await f.tasks.remove(id);
		for (let i = 0; i < 2; i++) {
			expect((await maint.regressionSweep()).mainRed).toBe(true);
			expect(await maint.isMainRed()).toBe(true);
		}
	}, 60_000);
});

/**
 * The owner retires a check while a pass is running it. The pass makes nothing
 * of it: no red, no note, and no memory that it passed.
 */
describe("a check retired while the sweep runs", () => {
	/** A pass in which `legacy.txt` is retired while README.md is looked at:
	 *  the brain's second opinion is asked in the middle of the pass. */
	async function retiredMidSweep(failing: "legacy.txt" | "README.md") {
		f = await fixture(files("legacy.txt", "README.md"));
		await landed("first");
		await f.maint().regressionSweep();
		await commit(`drop ${failing}`, () => rm(join(f.root, failing)));
		const maint: Maintenance = f.maint({
			diagnose: {
				enabled: true,
				diagnose: async () => {
					f.save(files("README.md"));
					// As the queue tells of a change: what is gone is forgotten.
					await forgetRetiredProofs(f.handle, [{ files_exist: ["README.md"] }]);
					return { status: "ok", verdict: "regression" };
				},
			},
		});
		const sweep = await maint.regressionSweep();
		return { maint, sweep };
	}

	test("one it found broken: the branch is not red for it", async () => {
		const { maint, sweep } = await retiredMidSweep("legacy.txt");
		expect([sweep.mainRed, sweep.broken, sweep.unmet]).toEqual([false, [], []]);
		expect(await maint.isMainRed()).toBe(false);
	}, 60_000);

	test("one it found passing, before it was retired: put back, it is new again", async () => {
		// README.md fails, so the opinion is asked after legacy.txt has passed.
		await retiredMidSweep("README.md");
		await commit("restore the readme", () =>
			writeFile(join(f.root, "README.md"), "# p\n"),
		);
		await dropLegacy();
		f.save(files("README.md", "legacy.txt"));
		const maint = f.maint();
		const r = await maint.regressionSweep();
		expect([r.mainRed, r.broken, r.unmet.length]).toEqual([false, [], 1]);
	}, 60_000);
});
