import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { ulid } from "@mfw/db/ids";
import { git } from "../src/git.ts";
import { quarantineRef } from "../src/host-git/fetch.ts";
import { isPlainSentence, PLAIN } from "../src/lead/plain-errors.ts";
import { LifecycleService, TaskUnmergedError } from "../src/lifecycle.ts";
import { silentLogger } from "../src/log.ts";
import { RunRegistry } from "../src/run-registry.ts";
import { keptClones } from "../src/run-workspace/clone-record.ts";
import {
	configureRunWorkspace,
	createRunWorkspace,
	newestImportedWork,
	runWorkspaceOptions,
} from "../src/run-workspace/factory.ts";
import { MFW_EXCLUDE, makeTasks } from "./fixtures/board.ts";
import {
	agentWork,
	importResult,
	seedRun,
	useCheckClones,
} from "./support/check-clones.ts";

/**
 * A run whose work mfw cannot read: the import was refused, or the repository
 * does not answer. Its clone is then the only copy. Nothing may take "no work
 * found" for "no work": not the archive that comes before a removal, not a
 * continuation, and not closing the task.
 */

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanup.splice(0).reverse()) await c();
});

/** A task and its run; `files` is what the agent did, or null for none launched. */
async function world(files: Record<string, string> | null) {
	const root = await mkdtemp(join(tmpdir(), "mfw-work-kept-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	await git(["init", "-q", "-b", "main"], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "base.txt"), "base\n");
	await git(["add", "-A"], root);
	await git(["commit", "-q", "-m", "init"], root);
	await writeFile(join(root, ".git/info/exclude"), MFW_EXCLUDE);
	cleanup.push(useCheckClones(root));
	const mfwDir = join(root, ".mfw");
	const handle = await openProjectDb(mfwDir);
	cleanup.push(async () => handle.close());
	const bus = new EventBus();
	const registry = new RunRegistry({
		handle,
		bus,
		runsDir: join(mfwDir, "runs"),
	});
	const tasks = await makeTasks(handle, bus, mfwDir);
	const lifecycle = new LifecycleService({
		handle,
		bus,
		registry,
		tasks,
		projectRoot: root,
		integrationBranch: "main",
		log: silentLogger(),
	});
	tasks.closeGuard = lifecycle;
	const task = await tasks.create({ title: "work", status: "ready" });
	const runId = ulid();
	const clone = await seedRun(root, runId);
	if (files) await agentWork(clone.path, files);
	await registry.create({
		id: runId,
		kind: "task",
		taskId: task.id,
		label: "work",
		model: "sonnet",
		cwd: clone.path,
		workspacePath: clone.path,
		branch: clone.branch,
		baseSha: clone.baseSha,
	});
	await registry.finish(runId, "failed", "ended");
	return { root, tasks, lifecycle, registry, taskId: task.id, runId, clone };
}

/** A change the importer refuses, so the host holds none of the run's work. */
const REFUSED = {
	".gitattributes": "* -text\n",
	"work.txt": "the only copy\n",
};

async function refused() {
	const w = await world(REFUSED);
	const imported = await importResult(w.root, w.clone);
	expect([imported.sha, imported.failure]).toEqual([null, "validation"]);
	return w;
}

const kept = (path: string) =>
	existsSync(join(path, "work.txt")) &&
	readFileSync(join(path, "work.txt"), "utf8") === "the only copy\n";

describe("work whose import was refused", () => {
	test("is not archived as nothing: the archive before a removal throws", async () => {
		const w = await refused();
		await expect(
			createRunWorkspace(w.root).archive(w.clone, {
				runId: w.runId,
				taskId: w.taskId,
			}),
		).rejects.toThrow("cannot be saved");
		expect(kept(w.clone.path)).toBe(true);
	});

	test("survives a discard, which says it saved and removed nothing", async () => {
		const w = await refused();
		const out = await createRunWorkspace(w.root).discard(w.clone, {
			runId: w.runId,
			taskId: w.taskId,
		});
		expect(out).toEqual({ archive: null, removed: false, unsaved: true });
		expect(kept(w.clone.path)).toBe(true);
	});

	test("is not silently left behind by a continuation", async () => {
		const w = await refused();
		await expect(newestImportedWork(w.root, w.clone.path)).rejects.toThrow(
			"cannot be saved",
		);
	});

	test("keeps its task open until the owner discards, and the clone even then", async () => {
		const w = await refused();
		const closing = w.tasks.move(w.taskId, "done", "human");
		await expect(closing).rejects.toBeInstanceOf(TaskUnmergedError);
		await expect(w.tasks.move(w.taskId, "archived", "human")).rejects.toThrow(
			PLAIN.closeUnreadable,
		);
		// What a screen or a token is sent names no run and no path on the host.
		const refusal = (await w.tasks
			.move(w.taskId, "done", "human")
			.catch((e) => e)) as TaskUnmergedError;
		expect(isPlainSentence(refusal.message)).toBe(true);
		for (const sent of [refusal.message, refusal.fix.text]) {
			expect(sent).not.toContain(w.runId);
			expect(sent).not.toContain(w.root);
			expect(sent).not.toContain(w.clone.path);
		}
		await w.tasks.move(w.taskId, "done", "human", "give up", { discard: true });
		expect((await w.tasks.get(w.taskId))?.status).toBe("done");
		expect(kept(w.clone.path)).toBe(true);
	});
});

describe("a repository that does not answer", () => {
	/** A key the host's git allowlist refuses: every host git call then fails. */
	const refuseConfig = (root: string) =>
		git(["config", "core.pager", "cat"], root);

	test("is an error to the archive and to closing the task, never 'no work'", async () => {
		const w = await world({ "work.txt": "the only copy\n" });
		expect((await importResult(w.root, w.clone)).sha).not.toBeNull();
		await refuseConfig(w.root);
		const workspace = createRunWorkspace(w.root);
		await expect(
			workspace.archive(w.clone, { runId: w.runId, taskId: w.taskId }),
		).rejects.toThrow("refusing to run git");
		await expect(workspace.fetchResult(w.clone)).rejects.toThrow(
			"refusing to run git",
		);
		await expect(newestImportedWork(w.root, w.clone.path)).rejects.toThrow(
			"refusing to run git",
		);
		await expect(w.tasks.move(w.taskId, "done", "human")).rejects.toThrow(
			"refusing to run git",
		);
		expect(kept(w.clone.path)).toBe(true);
	});
});

describe("a clone with no import recorded", () => {
	/** As the server sees a run it has no snapshot to take from. */
	function noSnapshot(root: string) {
		const options = runWorkspaceOptions(root);
		if (!options) throw new Error("not attached");
		configureRunWorkspace(root, {
			...options,
			finalSnapshot: { available: () => false, run: async () => "failed" },
		});
		return options;
	}

	// A remote run stages from its own clone before its agent ever starts.
	test("that no agent was launched in has nothing to keep", async () => {
		const w = await world(null);
		noSnapshot(w.root);
		expect(await newestImportedWork(w.root, w.clone.path)).toBeNull();
		await w.tasks.move(w.taskId, "done", "human");
		const out = await createRunWorkspace(w.root).discard(w.clone, {
			runId: w.runId,
			taskId: w.taskId,
		});
		expect(out).toEqual({ archive: null, removed: true });
	});

	// Nothing refused it and nothing on disk speaks for it: only the record.
	test("after an agent ran keeps its task open and its clone", async () => {
		const w = await world({ "work.txt": "the only copy\n" });
		noSnapshot(w.root);
		await expect(
			w.tasks.move(w.taskId, "done", "human"),
		).rejects.toBeInstanceOf(TaskUnmergedError);
		await w.tasks.move(w.taskId, "done", "human", "give up", { discard: true });
		expect(kept(w.clone.path)).toBe(true);
	});

	// A finalize that stopped short of its import: the work is taken now.
	test("whose agent ran is imported first, and continued from what it left", async () => {
		const w = await world({ "work.txt": "the only copy\n" });
		const from = await newestImportedWork(w.root, w.clone.path);
		expect(from).not.toBeNull();
		const carried = await git(["show", `${from}:work.txt`], w.root);
		expect(carried.stdout).toBe("the only copy");
	});

	test("whose snapshot fails is not continued from the base", async () => {
		const w = await world({ "work.txt": "the only copy\n" });
		const options = runWorkspaceOptions(w.root);
		if (!options) throw new Error("not attached");
		configureRunWorkspace(w.root, {
			...options,
			finalSnapshot: { available: () => true, run: async () => "failed" },
		});
		await expect(newestImportedWork(w.root, w.clone.path)).rejects.toThrow(
			"cannot be saved",
		);
		expect(kept(w.clone.path)).toBe(true);
	});

	test("with a bundle the importer cannot read is kept", async () => {
		const w = await world({ "work.txt": "the only copy\n" });
		const options = noSnapshot(w.root);
		// The fixture keeps a run's host-side files beside its clone.
		const at = join(options.workspaceRoot, w.runId, "outbox", "result.bundle");
		await writeFile(at, "x");
		await expect(newestImportedWork(w.root, w.clone.path)).rejects.toThrow(
			"bundle header",
		);
		expect(kept(w.clone.path)).toBe(true);
	});

	// A remote continuation applies its work into the earlier run's clone.
	test("let in again after an import is not covered by that import", async () => {
		const w = await world({ "work.txt": "first\n" });
		expect((await importResult(w.root, w.clone)).sha).not.toBeNull();
		await agentWork(w.clone.path, { "work.txt": "the only copy\n" });
		await expect(newestImportedWork(w.root, w.clone.path)).rejects.toThrow(
			"cannot be saved",
		);
		const out = await createRunWorkspace(w.root).discard(w.clone, {
			runId: w.runId,
			taskId: w.taskId,
		});
		expect(out).toMatchObject({ removed: false, unsaved: true });
		expect(kept(w.clone.path)).toBe(true);
	});
});

describe("work the host does hold", () => {
	test("is archived, continued from and removed as before", async () => {
		const w = await world({ "work.txt": "the only copy\n" });
		const sha = (await importResult(w.root, w.clone)).sha as string;
		expect(await newestImportedWork(w.root, w.clone.path)).toBe(sha);
		const out = await createRunWorkspace(w.root).discard(w.clone, {
			runId: w.runId,
			taskId: w.taskId,
		});
		expect(out).toMatchObject({ removed: true, archive: { sha } });
		expect(existsSync(w.clone.path)).toBe(false);
	});
});

describe("a clone mfw would not remove", () => {
	const homeOf = (clonePath: string) => join(clonePath, "..", "..");

	test("is not counted while nobody has asked to remove it", async () => {
		const w = await world(REFUSED);
		await importResult(w.root, w.clone);
		expect(await keptClones(homeOf(w.clone.path))).toMatchObject({ count: 0 });
	});

	test("is counted, with what it takes on disk, after a discard kept it", async () => {
		const w = await refused();
		await createRunWorkspace(w.root).discard(w.clone, {
			runId: w.runId,
			taskId: w.taskId,
		});
		const kept = await keptClones(homeOf(w.clone.path));
		expect(kept).toMatchObject({ count: 1, partial: false });
		expect(kept.bytes).toBeGreaterThan("the only copy\n".length);
	});

	test("is counted after a forced removal was refused", async () => {
		const w = await refused();
		await expect(
			createRunWorkspace(w.root).remove(w.clone, { force: true }),
		).rejects.toThrow("cannot be saved");
		expect(await keptClones(homeOf(w.clone.path))).toMatchObject({ count: 1 });
	});

	// Taken once, and the project no longer holds it: the record still says
	// "taken", and the clone is the only copy again.
	test("is counted when the project has since lost what it took", async () => {
		const w = await world({ "work.txt": "the only copy\n" });
		expect((await importResult(w.root, w.clone)).sha).not.toBeNull();
		await git(["update-ref", "-d", quarantineRef(w.runId)], w.root);
		const out = await createRunWorkspace(w.root).discard(w.clone, {
			runId: w.runId,
			taskId: w.taskId,
		});
		expect(out).toMatchObject({ unsaved: true });
		expect(kept(w.clone.path)).toBe(true);
		expect(await keptClones(homeOf(w.clone.path))).toMatchObject({ count: 1 });
	});

	test("is counted when the record of it cannot be read", async () => {
		const w = await refused();
		await writeFile(
			join(w.clone.path, "..", "mfw-workspace.json"),
			"not a record",
		);
		expect(await keptClones(homeOf(w.clone.path))).toMatchObject({ count: 1 });
	});

	test("closing over work that cannot be read says the clone was kept", async () => {
		const w = await refused();
		const moved = await w.tasks.move(w.taskId, "done", "human", "give up", {
			discard: true,
		});
		expect(moved).toMatchObject({ status: "done", keptClone: true });
		expect(await keptClones(homeOf(w.clone.path))).toMatchObject({ count: 1 });
	});

	test("closing over work that could be saved does not", async () => {
		const w = await world({ "work.txt": "saved\n" });
		await importResult(w.root, w.clone);
		const moved = await w.tasks.move(w.taskId, "done", "human", "enough", {
			discard: true,
		});
		expect(moved.status).toBe("done");
		expect("keptClone" in moved).toBe(false);
		expect(await keptClones(homeOf(w.clone.path))).toMatchObject({ count: 0 });
	});
});
