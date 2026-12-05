import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitOk } from "../src/git.ts";
import {
	applyRemoteCollection,
	createRemoteCollection,
	createRemoteStage,
	holdsUnappliedResult,
	keepDownload,
	materializeRemoteStage,
	RemoteCollectionConflictError,
	remoteResultUnrecorded,
} from "../src/remote-workspace.ts";
import {
	recordRemoteBroughtNothing,
	recordRemoteStarting,
	remoteResultAwaited,
} from "../src/run-workspace/clone-record.ts";
import { createRunWorkspace } from "../src/run-workspace/factory.ts";
import { seedRun, useCheckClones } from "./support/check-clones.ts";
import { type GroupFixture, groupFixture } from "./support/group-fixture.ts";

/**
 * A remote run's work exists on the remote host until this machine holds it.
 * The clone's own record says so from before the agent starts, whatever then
 * happens to the download or to applying it.
 */

// Each test seeds a real run clone with dozens of git calls: seconds on a busy
// machine. The limit only ends a hung one.
setDefaultTimeout(30_000);

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const c of cleanup.splice(0).reverse()) await c();
});

const RUN = "01REMOTE0000000000000000AA";

/** A real run clone, as dispatch seeds it, and a "remote" mirror of its stage. */
async function world() {
	const base = await mkdtemp(join(tmpdir(), "mfw-remote-kept-"));
	cleanup.push(() => rm(base, { recursive: true, force: true }));
	const root = join(base, "project");
	await mkdir(join(root, "lib"), { recursive: true });
	await gitOk(["init", "-q", "-b", "main"], root);
	await gitOk(["config", "user.email", "t@t.invalid"], root);
	await gitOk(["config", "user.name", "t"], root);
	await writeFile(join(root, "util.txt"), "base util\n");
	await writeFile(join(root, "lib", "a.txt"), "base a\n");
	await gitOk(["add", "-A"], root);
	await gitOk(["commit", "-q", "-m", "base"], root);
	cleanup.push(useCheckClones(root));
	const clone = await seedRun(root, RUN);
	const runDir = join(base, "run");
	await mkdir(runDir);
	const stage = await createRemoteStage({
		canonicalPath: clone.path,
		runDir,
		branch: clone.branch,
		baseSha: clone.baseSha,
		source: { repo: root, rev: clone.baseSha },
	});
	const remote = join(base, "remote");
	await materializeRemoteStage({
		stagePath: stage.stagePath,
		executionPath: remote,
		gitPath: Bun.which("git") as string,
	});
	const collect = () =>
		createRemoteCollection({
			executionPath: remote,
			runDir,
			stagePath: stage.stagePath,
			requiredPaths: [],
		});
	const apply = (collectionPath: string) =>
		applyRemoteCollection({
			canonicalPath: clone.path,
			runDir,
			stagePath: stage.stagePath,
			collectionPath,
		});
	const held = () => createRunWorkspace(root).untakenWork(clone);
	const unrecorded = () =>
		remoteResultUnrecorded(
			{ executionTarget: "ssh", workspacePath: clone.path },
			runDir,
		);
	return { root, clone, runDir, remote, collect, apply, held, unrecorded };
}

describe("before and after a remote agent", () => {
	test("from before it starts, the clone says its work may be elsewhere", async () => {
		const w = await world();
		expect(await w.held()).toBeNull();
		recordRemoteStarting(w.clone.path);
		expect(await w.held()).not.toBeNull();
		expect(remoteResultAwaited(w.clone.path)).toBe(true);
		// Nothing of it is on this machine.
		expect(await w.unrecorded()).toBe(true);
		await expect(
			createRunWorkspace(w.root).remove(w.clone, { force: true }),
		).rejects.toThrow("cannot be saved");
	});

	test("an agent that never started leaves the clone as it was", async () => {
		const w = await world();
		recordRemoteStarting(w.clone.path);
		recordRemoteStarting(w.clone.path);
		recordRemoteBroughtNothing(w.clone.path);
		expect(await w.held()).toBeNull();
		expect(remoteResultAwaited(w.clone.path)).toBe(false);
	});

	test("a result that changed nothing leaves nothing to keep", async () => {
		const w = await world();
		recordRemoteStarting(w.clone.path);
		await w.apply((await w.collect()).collectionPath);
		expect(await w.held()).toBeNull();
		expect(await w.unrecorded()).toBe(false);
		expect(await holdsUnappliedResult(w.runDir)).toBe(false);
	});

	test("an applied change stays held, and is no longer awaited", async () => {
		const w = await world();
		recordRemoteStarting(w.clone.path);
		await writeFile(join(w.remote, "util.txt"), "AGENT WORK\n");
		const { collectionPath } = await w.collect();
		await w.apply(collectionPath);
		expect(await w.held()).not.toBeNull();
		expect(remoteResultAwaited(w.clone.path)).toBe(false);
		expect(await holdsUnappliedResult(w.runDir)).toBe(false);
		// Applied again, changing nothing now: the work is still in the clone.
		await w.apply(collectionPath);
		expect(await w.held()).not.toBeNull();
	});
});

describe("a result that changes what is a file and what is a folder", () => {
	test("a file that became a folder is applied", async () => {
		const w = await world();
		recordRemoteStarting(w.clone.path);
		await rm(join(w.remote, "util.txt"));
		await mkdir(join(w.remote, "util.txt"));
		await writeFile(join(w.remote, "util.txt", "index.txt"), "AGENT WORK\n");
		await w.apply((await w.collect()).collectionPath);
		expect(
			await readFile(join(w.clone.path, "util.txt", "index.txt"), "utf8"),
		).toBe("AGENT WORK\n");
	});

	test("a folder that became a file is applied", async () => {
		const w = await world();
		recordRemoteStarting(w.clone.path);
		await rm(join(w.remote, "lib"), { recursive: true });
		await writeFile(join(w.remote, "lib"), "AGENT WORK\n");
		await w.apply((await w.collect()).collectionPath);
		expect(await readFile(join(w.clone.path, "lib"), "utf8")).toBe(
			"AGENT WORK\n",
		);
	});

	// The folder holds something the remote never saw: replacing it would
	// destroy it, so the result is refused before anything is written.
	test("a local file in the folder's way is a conflict, and nothing changes", async () => {
		const w = await world();
		recordRemoteStarting(w.clone.path);
		await rm(join(w.remote, "lib"), { recursive: true });
		await writeFile(join(w.remote, "lib"), "AGENT WORK\n");
		await writeFile(join(w.clone.path, "lib", "local.txt"), "LOCAL\n");
		const { collectionPath } = await w.collect();
		await expect(w.apply(collectionPath)).rejects.toBeInstanceOf(
			RemoteCollectionConflictError,
		);
		expect(await readFile(join(w.clone.path, "lib", "a.txt"), "utf8")).toBe(
			"base a\n",
		);
		expect(await readFile(join(w.clone.path, "lib", "local.txt"), "utf8")).toBe(
			"LOCAL\n",
		);
		// Downloaded and not applied: the run folder may be its only copy here.
		expect(await w.held()).not.toBeNull();
		expect(await w.unrecorded()).toBe(false);
		expect(await holdsUnappliedResult(w.runDir)).toBe(true);
	});
});

describe("a clone record that cannot be read", () => {
	// "Nothing is awaited" would let the only copy on the other machine go.
	test.each(["not json", ""])("(%j) says a result is awaited", async (text) => {
		const space = await mkdtemp(join(tmpdir(), "mfw-remote-clone-"));
		cleanup.push(() => rm(space, { recursive: true, force: true }));
		const tree = join(space, "tree");
		await mkdir(tree);
		await writeFile(join(space, "mfw-workspace.json"), text);
		expect(remoteResultAwaited(tree)).toBe(true);
		expect(
			await remoteResultUnrecorded(
				{ executionTarget: "runpod", workspacePath: tree },
				join(space, "run"),
			),
		).toBe(true);
	});
});

describe("a run folder with a download", () => {
	const folder = async () => {
		const dir = await mkdtemp(join(tmpdir(), "mfw-remote-run-"));
		cleanup.push(() => rm(dir, { recursive: true, force: true }));
		return dir;
	};
	const download = async (dir: string, name: string, at: number) => {
		const path = join(dir, "remote-workspace", "collections", `${name}.json`);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, "{}");
		await utimes(path, at, at);
	};
	const receipt = async (dir: string, digest: string, at: number) => {
		const path = join(dir, "remote-workspace", "collection-receipt.json");
		await writeFile(path, JSON.stringify({ collectionDigest: digest }));
		await utimes(path, at, at);
	};

	test("with none downloaded holds nothing", async () => {
		expect(await holdsUnappliedResult(await folder())).toBe(false);
	});

	test.each([
		["no receipt", async () => {}],
		["a receipt for another", (d: string) => receipt(d, "other", 2000)],
		[
			"a receipt that cannot be read",
			async (d: string) =>
				writeFile(
					join(d, "remote-workspace", "collection-receipt.json"),
					"not json",
				),
		],
	])("with %s is held", async (_name, then) => {
		const dir = await folder();
		await download(dir, "aaaa", 1000);
		await then(dir);
		expect(await holdsUnappliedResult(dir)).toBe(true);
	});

	test("applied is not held, until another download arrives after it", async () => {
		const dir = await folder();
		await download(dir, "aaaa", 1000);
		await receipt(dir, "aaaa", 2000);
		expect(await holdsUnappliedResult(dir)).toBe(false);
		await download(dir, "bbbb", 3000);
		expect(await holdsUnappliedResult(dir)).toBe(true);
		expect(existsSync(dir)).toBe(true);
	});
});

// Detach marks the project gone before anything is wound down, and RunPod then
// deletes every Pod of a detached project.
// The digest is the remote side's word and becomes a file name.
describe("a download named by anything but a digest", () => {
	test.each([
		"../../../escape",
		"a".repeat(63),
		`${"a".repeat(64)}/x`,
		"A".repeat(64),
	])("is refused, and nothing is written: %j", async (digest) => {
		const dir = await mkdtemp(join(tmpdir(), "mfw-download-name-"));
		try {
			await expect(
				keepDownload({ runDir: dir, digest, bytes: new Uint8Array([1]) }),
			).rejects.toThrow(/not a digest/);
			expect(await readdir(dir)).toEqual([]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

// Whole and of this run's stage, but not the one the remote side named: an
// earlier collection of the same stage, say. It must not count as the result.
describe("a download that reads whole under another digest's name", () => {
	test("is refused, and the result stays awaited", async () => {
		const w = await world();
		recordRemoteStarting(w.clone.path);
		await writeFile(join(w.remote, "util.txt"), "changed on the box\n");
		// Collected into the box's own run folder, as the runtime there does.
		const box = join(w.root, "..", "box-run");
		await mkdir(join(box, "remote-workspace"), { recursive: true });
		const collection = await createRemoteCollection({
			executionPath: w.remote,
			runDir: box,
			stagePath: join(w.runDir, "remote-workspace", "stage.json"),
			requiredPaths: [],
		});
		const bytes = await readFile(collection.collectionPath);
		const named = "a".repeat(64);
		expect(collection.digest).not.toBe(named);
		await expect(
			keepDownload({ runDir: w.runDir, digest: named, bytes }),
		).rejects.toThrow("not the collection the remote host named");
		expect(await w.unrecorded()).toBe(true);
		expect(await holdsUnappliedResult(w.runDir)).toBe(true);
		// Under its own name it is taken.
		await keepDownload({
			runDir: w.runDir,
			digest: collection.digest,
			bytes,
		});
		expect(await w.unrecorded()).toBe(false);
	});
});

describe("detaching a project", () => {
	let fx: GroupFixture | undefined;
	afterEach(async () => {
		await fx?.cleanup();
		fx = undefined;
	}, 60_000);

	test("is refused while a result is still only on a RunPod Pod", async () => {
		const f = await groupFixture();
		fx = f;
		const clone = await seedRun(f.root, RUN);
		await f.svc.registry.create({
			id: RUN,
			kind: "task",
			label: "remote",
			model: "sonnet",
			cwd: clone.path,
			workspacePath: clone.path,
			branch: clone.branch,
			baseSha: clone.baseSha,
			executionTarget: "runpod",
		});
		await f.svc.registry.finish(RUN, "finalize_error");
		recordRemoteStarting(clone.path);
		await expect(f.orchestrator.detach("grp")).rejects.toThrow(
			"still only on its RunPod Pod",
		);
		// Nothing was detached.
		expect(f.orchestrator.get("grp")).toBeDefined();
	}, 60_000);
});
