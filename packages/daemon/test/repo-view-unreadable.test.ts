import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { git, gitOk, gitRaw } from "../src/git.ts";
import { isPlainSentence } from "../src/lead/plain-errors.ts";
import { RepoUnreadableError, RepoViewService } from "../src/repo-view.ts";
import { RunRegistry } from "../src/run-registry.ts";
import { WorkspaceService } from "../src/workspace.ts";

/**
 * The pages that show the repository. A read git does not answer is said as
 * one: never an empty list, an empty diff, a deleted file or a clean tree.
 */

const open: { root: string; handle: ProjectDbHandle }[] = [];
afterEach(async () => {
	for (const o of open.splice(0)) {
		o.handle.close();
		await rm(o.root, { recursive: true, force: true });
	}
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "mfw-repo-unreadable-"));
	await git(["init", "-q", "-b", "main"], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, ".gitignore"), ".mfw/\n");
	await writeFile(join(root, "base.txt"), "base\n");
	await git(["add", "-A"], root);
	await git(["commit", "-q", "-m", "init"], root);
	const base = await gitOk(["rev-parse", "HEAD"], root);
	const handle = await openProjectDb(join(root, ".mfw"));
	open.push({ root, handle });
	const registry = new RunRegistry({
		handle,
		bus: new EventBus(),
		runsDir: join(root, ".mfw", "runs"),
	});
	const view = new RepoViewService({
		root,
		integrationBranch: "main",
		registry,
		handle,
	});
	const workspace = new WorkspaceService({ root, registry });
	/** Every host git call in the repository is refused from here on. */
	const breakGit = () => git(["config", "core.pager", "cat"], root);
	return { root, base, view, workspace, breakGit };
}

/** A commit over `base` that resolves, though its tree is not in the store. */
async function hollow(root: string, base: string): Promise<string> {
	const who = "t <t@t> 1700000000 +0000";
	const out = await gitRaw(
		["hash-object", "-t", "commit", "-w", "--literally", "--stdin"],
		root,
		{
			input: `tree ${"1".repeat(40)}\nparent ${base}\nauthor ${who}\ncommitter ${who}\n\nhollow\n`,
		},
	);
	return out.stdout.trim();
}

async function refused(read: Promise<unknown>) {
	const error = await read.then(
		(value) => {
			throw new Error(`answered with ${JSON.stringify(value)}`);
		},
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(RepoUnreadableError);
	// A sentence the host wrote, so the page may show it as it is.
	expect(isPlainSentence((error as Error).message)).toBe(true);
}

describe("a repository that does not answer", () => {
	test("is not a repository with no worktrees, branches or refs", async () => {
		const f = await fixture();
		expect((await f.view.worktrees()).worktrees).toHaveLength(1);
		await f.breakGit();
		await refused(f.view.worktrees());
		await refused(f.view.refs());
		await refused(f.view.branches());
		await refused(f.view.summary());
	});

	test("is not a clean checkout", async () => {
		const f = await fixture();
		await writeFile(join(f.root, "base.txt"), "dirty\n");
		expect((await f.workspace.gitStatus()).clean).toBe(false);
		await f.breakGit();
		await refused(f.workspace.gitStatus());
	});

	test("does not turn a tracked file into an added one", async () => {
		const f = await fixture();
		await writeFile(join(f.root, "base.txt"), "dirty\n");
		await f.breakGit();
		await refused(f.workspace.diffFile({ path: "base.txt" }));
	});
});

describe("a commit whose files cannot be listed", () => {
	test("is not a commit that changed nothing", async () => {
		const f = await fixture();
		const sha = await hollow(f.root, f.base);
		await refused(f.view.commit({ sha }));
		await refused(f.view.compare({ a: "main", b: sha }));
	});

	test("does not show its files as deleted or missing", async () => {
		const f = await fixture();
		const sha = await hollow(f.root, f.base);
		await refused(f.view.fileDiff({ from: f.base, to: sha, path: "base.txt" }));
		await refused(f.view.fileDiff({ to: sha, path: "base.txt" }));
	});

	test("is not remembered as an answer once it can be read", async () => {
		const f = await fixture();
		const sha = await hollow(f.root, f.base);
		await refused(f.view.commit({ sha }));
		await refused(f.view.commit({ sha }));
	});
});

describe("a history that cannot be walked", () => {
	test("is not a branch with nothing ahead", async () => {
		const f = await fixture();
		const who = "t <t@t> 1700000000 +0000";
		const tree = await gitOk(["rev-parse", "main^{tree}"], f.root);
		const out = await gitRaw(
			["hash-object", "-t", "commit", "-w", "--literally", "--stdin"],
			f.root,
			{
				input: `tree ${tree}\nparent ${"2".repeat(40)}\nauthor ${who}\ncommitter ${who}\n\norphan\n`,
			},
		);
		await git(["update-ref", "refs/heads/cut-off", out.stdout.trim()], f.root);
		await refused(f.view.branches());
	});
});

describe("what is simply not there", () => {
	test("a file added or deleted still reads as one", async () => {
		const f = await fixture();
		await writeFile(join(f.root, "new.txt"), "new\n");
		await git(["add", "-A"], f.root);
		await git(["commit", "-q", "-m", "add"], f.root);
		const added = await f.view.fileDiff({
			from: f.base,
			to: "main",
			path: "new.txt",
		});
		expect(added.status).toBe("added");
		const deleted = await f.view.fileDiff({
			from: "main",
			to: f.base,
			path: "new.txt",
		});
		expect(deleted.status).toBe("deleted");
		await writeFile(join(f.root, "loose.txt"), "loose\n");
		expect((await f.workspace.diffFile({ path: "loose.txt" })).status).toBe(
			"added",
		);
	});

	test("a repository with no commit yet still shows its files", async () => {
		const f = await fixture();
		await git(["checkout", "-q", "--orphan", "fresh"], f.root);
		const changes = await f.view.worktreeChanges({ id: "root" });
		expect(changes.head).toBeNull();
		expect(changes.files.map((c) => c.path)).toContain("base.txt");
		const diff = await f.view.worktreeFileDiff({
			id: "root",
			path: "base.txt",
		});
		expect(diff.status).toBe("added");
		expect((await f.workspace.diffFile({ path: "base.txt" })).status).toBe(
			"added",
		);
	});
});

describe("listings and files past a cap", () => {
	test("a directory too long to list in full shows what it can and says so", async () => {
		const f = await fixture();
		const blob = await gitOk(["rev-parse", "main:base.txt"], f.root);
		const long = "n".repeat(180);
		const tree = await gitRaw(["mktree"], f.root, {
			input: Array.from(
				{ length: 30_000 },
				(_, i) => `100644 blob ${blob}\t${long}-${i}\n`,
			).join(""),
			timeoutMs: 60_000,
		});
		const sha = await gitOk(
			["commit-tree", tree.stdout.trim(), "-p", f.base, "-m", "many"],
			f.root,
		);
		const listed = await f.view.tree({ ref: sha });
		expect(listed.truncated).toBe(true);
		expect(listed.entries.length).toBeGreaterThan(0);
		const commit = await f.view.commit({ sha });
		expect(commit.diff.truncated).toBe(true);
		expect(commit.diff.files.length).toBeGreaterThan(0);
	}, 90_000);

	test("a file too large to compare is said to be, never cut and compared", async () => {
		const f = await fixture();
		const big = "line\n".repeat(150_000);
		await writeFile(join(f.root, "big.txt"), big);
		await git(["add", "-A"], f.root);
		await git(["commit", "-q", "-m", "big"], f.root);
		await writeFile(join(f.root, "big.txt"), `${big}more\n`);
		const diff = await f.workspace.diffFile({ path: "big.txt" });
		expect(diff.binary).toBe(true);
		expect(diff.oldText).toBe("");
		expect(diff.newText).toBe("");
	});
});
