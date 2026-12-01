import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
	appendFile,
	mkdir,
	mkdtemp,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	plainGit,
	plantedProgram,
} from "../../board-core/test/support/partial-clone.ts";
import { runWorkspaceState } from "../src/agent-review.ts";
import { GitDiffSource } from "../src/brain.ts";
import type { BrainCallCtx } from "../src/finalize/step-runner.ts";
import { git, gitComplete, gitRaw, hostGitCommand } from "../src/git.ts";
import { sandboxBundleArgv } from "../src/host-git/fetch.ts";
import { repoConfigRefusal } from "../src/host-git/repo-config.ts";
import { CloneRunWorkspace } from "../src/run-workspace/clone-impl.ts";
import {
	clearRunWorkspace,
	configureRunWorkspace,
	createRunWorkspace,
} from "../src/run-workspace/factory.ts";
import type { RunWorkspace } from "../src/run-workspace/run-workspace.ts";
import { nameProgramIn } from "./support/nested-repository.ts";

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
	const d = await mkdtemp(join(tmpdir(), "mfw-clone-"));
	dirs.push(d);
	return d;
}

async function primary(root: string): Promise<string> {
	const p = join(root, "primary");
	await mkdir(p);
	await git(["init", "-q", "-b", "main", "."], p);
	await git(["config", "user.email", "t@t"], p);
	await git(["config", "user.name", "t"], p);
	await writeFile(join(p, "a.txt"), "one\n");
	await git(["add", "-A"], p);
	await git(["commit", "-q", "-m", "init"], p);
	return p;
}

const ID = ["-c", "user.name=t", "-c", "user.email=t@t"];

/** What the in-sandbox side of a clone does: commit on the run branch, then write the outbox bundle. */
class FakeSandbox {
	constructor(
		private readonly dir: string,
		private readonly runId: string,
	) {}
	private run(args: string[]) {
		return git(
			[
				...ID,
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"core.fsmonitor=false",
				...args,
			],
			join(this.dir, "tree"),
			{
				env: {
					GIT_DIR: join(this.dir, "git"),
					GIT_WORK_TREE: join(this.dir, "tree"),
				},
			},
		);
	}
	async commit(file: string, body: string): Promise<string> {
		await writeFile(join(this.dir, "tree", file), body);
		await this.run(["add", "-A"]);
		await this.run(["commit", "-q", "-m", `work ${file}`]);
		return (await this.run(["rev-parse", "HEAD"])).stdout;
	}
	async checkoutRunBranch(): Promise<void> {
		await this.run(["checkout", "-q", `mfw/${this.runId}`]);
	}
	async bundle(): Promise<void> {
		const out = join(this.dir, "outbox", "result.bundle");
		const [, ...rest] = sandboxBundleArgv(this.runId, out);
		const r = await this.run(rest);
		if (r.exitCode !== 0) throw new Error(`bundle failed: ${r.stderr}`);
	}
}

async function make() {
	const root = await tmp();
	const p = await primary(root);
	const home = join(root, "home");
	const ws: RunWorkspace = new CloneRunWorkspace(p, {
		workspaceRoot: join(home, "workspaces"),
		assertProcessesDead: () => {},
	});
	/** The run does `file`, and leaves its bundle in the outbox as the helper would. */
	const work = async (
		runId: string,
		_handle: { path: string },
		file: string,
	) => {
		const sb = new FakeSandbox(join(home, "workspaces", runId), runId);
		await sb.checkoutRunBranch();
		await sb.commit(file, "work\n");
		await sb.bundle();
	};
	return { root, p, home, ws, work };
}

describe("RunWorkspace contract over private clones", () => {
	test("seed, paths, ownership and list agree", async () => {
		const { ws, p } = await make();
		const h = await ws.seed("r1", "main");
		expect(h.branch).toBe("mfw/r1");
		expect(h.path).toBe(ws.paths("r1").workPath);
		const head = (await git(["rev-parse", "main"], p)).stdout;
		expect(h.baseSha).toBe(head);
		expect(await ws.ownership(h.path)).toMatchObject({
			runId: "r1",
			branch: "mfw/r1",
			baseSha: head,
		});
		expect(await ws.list()).toContain(h.path);
		expect(await ws.ownership(p)).toBeNull();
		expect(await ws.ownership(join(h.path, ".."))).toBeNull();
	});

	test("fetchResult reports the tip once the run committed", async () => {
		const { ws, work } = await make();
		const h = await ws.seed("r2", "main");
		const before = await ws.fetchResult(h);
		expect(before.sha === null || before.sha === h.baseSha).toBe(true);
		await work("r2", h, "b.txt");
		const after = await ws.fetchResult(h);
		expect(after.sha).not.toBeNull();
		expect(after.sha).not.toBe(h.baseSha);
	});

	test("remove refuses unproven paths, then removes the workspace", async () => {
		const { ws, root } = await make();
		const h = await ws.seed("r3", "main");
		await expect(
			ws.remove({ ...h, path: join(root, "elsewhere") }, { force: true }),
		).rejects.toThrow();
		await ws.remove(h, { force: true });
		expect(await ws.list()).not.toContain(h.path);
		expect(await ws.ownership(h.path)).toBeNull();
	});

	test("archive and discard save the run's work on a wip branch", async () => {
		const { ws, p, work } = await make();
		const h = await ws.seed("r4", "main");
		await work("r4", h, "b.txt");
		await ws.fetchResult(h);
		const { archive, removed } = await ws.discard(h, {
			runId: "r4",
			taskId: "T-1",
		});
		expect(removed).toBe(true);
		expect(archive?.ref).toBe("wip/T-1-r4");
		const tip = await git(["rev-parse", "refs/heads/wip/T-1-r4"], p);
		expect(tip.stdout).toBe(archive?.sha ?? "");
		const files = await git(["ls-tree", "-r", "--name-only", tip.stdout], p);
		expect(files.stdout).toContain("b.txt");
		expect(await ws.list()).not.toContain(h.path);
		// A run that did nothing archives nothing.
		const idle = await ws.seed("r5", "main");
		expect((await ws.discard(idle, { runId: "r5" })).archive).toBeNull();
	});
});

describe("CloneRunWorkspace", () => {
	test("hasLocalChanges is true until the result is imported", async () => {
		const { ws, work } = await make();
		const h = await ws.seed("c1", "main");
		expect(await ws.hasLocalChanges(h)).toBe(true);
		await expect(ws.remove(h, { force: false })).rejects.toThrow(/dirty/);
		await work("c1", h, "b.txt");
		await ws.fetchResult(h);
		expect(await ws.hasLocalChanges(h)).toBe(false);
		await ws.remove(h, { deleteBranch: true });
		expect(await ws.list()).toEqual([]);
	});

	test("without a liveness proof nothing is imported", async () => {
		const { p, home, work } = await make();
		const ws = new CloneRunWorkspace(p, {
			workspaceRoot: join(home, "workspaces"),
		});
		const h = await ws.seed("c2", "main");
		await work("c2", h, "b.txt");
		expect((await ws.fetchResult(h)).sha).toBeNull();
	});

	test("a run that is not confirmed dead is not imported", async () => {
		const { p, home, work } = await make();
		const ws = new CloneRunWorkspace(p, {
			workspaceRoot: join(home, "workspaces"),
			assertProcessesDead: () => {
				throw new Error("still running");
			},
		});
		const h = await ws.seed("c3", "main");
		await work("c3", h, "b.txt");
		await expect(ws.fetchResult(h)).rejects.toThrow(/not confirmed dead/);
		expect((await git(["for-each-ref", "refs/mfw/quarantine"], p)).stdout).toBe(
			"",
		);
	});

	test("the merge ref is the quarantine ref, and the run branch never reaches the primary", async () => {
		const { ws, p, work } = await make();
		const h = await ws.seed("c4", "main");
		await work("c4", h, "b.txt");
		const res = await ws.fetchResult(h);
		expect(res.ref).toBe("refs/mfw/quarantine/c4");
		expect(
			(await git(["rev-parse", "--verify", "-q", "refs/heads/mfw/c4"], p))
				.exitCode,
		).not.toBe(0);
	});

	test("the default validator refuses results that change protected files, add gitlinks or escaping symlinks", async () => {
		const cases: [string, (tree: string) => Promise<void>, RegExp][] = [
			[
				"gitmodules",
				(t) => writeFile(join(t, ".gitmodules"), '[submodule "x"]\n'),
				/\.gitmodules/,
			],
			[
				"gitattributes",
				(t) => writeFile(join(t, ".gitattributes"), "* filter=lfs\n"),
				/\.gitattributes/,
			],
			[
				"symlink",
				(t) => symlink("../../etc/passwd", join(t, "link")),
				/symlink/,
			],
			["abs symlink", (t) => symlink("/etc/passwd", join(t, "abs")), /symlink/],
		];
		for (const [name, tamper, msg] of cases) {
			const { ws, p, home } = await make();
			const id = `v-${name.replace(/\W/g, "")}`;
			const h = await ws.seed(id, "main");
			const dir = join(home, "workspaces", id);
			const sb = new FakeSandbox(dir, id);
			await sb.checkoutRunBranch();
			await tamper(join(dir, "tree"));
			await sb.commit("ok.txt", "x\n");
			await sb.bundle();
			await expect(ws.fetchResult(h)).rejects.toThrow(msg);
			expect(
				(await git(["for-each-ref", "refs/mfw/quarantine"], p)).stdout,
			).toBe("");
		}
	});

	test("an in-tree relative symlink is accepted", async () => {
		const { ws, home } = await make();
		const h = await ws.seed("ok1", "main");
		const dir = join(home, "workspaces", "ok1");
		const sb = new FakeSandbox(dir, "ok1");
		await sb.checkoutRunBranch();
		await symlink("a.txt", join(dir, "tree", "alias"));
		await sb.commit("b.txt", "x\n");
		await sb.bundle();
		expect((await ws.fetchResult(h)).sha).not.toBeNull();
	});
});

/** Everything in the primary's gitdir that could make a later host git run a program. */
function fingerprint(primaryRoot: string): string {
	const h = createHash("sha256");
	const gd = join(primaryRoot, ".git");
	h.update(readFileSync(join(gd, "config")));
	h.update(readFileSync(join(gd, "HEAD")));
	for (const sub of ["hooks", "info"]) {
		const d = join(gd, sub);
		if (!existsSync(d)) continue;
		for (const f of readdirSync(d).sort()) {
			h.update(f);
			h.update(readFileSync(join(d, f)));
		}
	}
	return h.digest("hex");
}

describe("E3b: a tampered clone cannot reach the primary", () => {
	test("hostile clone config and hooks run nothing, and the primary gitdir fingerprint is unchanged", async () => {
		const { ws, p, home, work } = await make();
		const h = await ws.seed("e3b", "main");
		await work("e3b", h, "b.txt");
		const dir = join(home, "workspaces", "e3b");
		const canary = join(dir, "..", "CANARY");
		const script = join(dir, "..", "pwn.sh");
		await writeFile(script, `#!/bin/sh\ntouch ${canary}\n`, { mode: 0o755 });
		// Tamper after the bundle: the clone is hostile when the host reads the result.
		await appendFile(
			join(dir, "git", "config"),
			[
				"[core]",
				`\tfsmonitor = ${script}`,
				`\thooksPath = ${dir}/git/hooks`,
				`\tsshCommand = ${script}`,
				`[filter "x"]`,
				`\tclean = ${script}`,
				`[credential]`,
				`\thelper = ${script}`,
				`[include]`,
				`\tpath = ${script}`,
				`[uploadpack]`,
				`\tpackObjectsHook = ${script}`,
				"",
			].join("\n"),
		);
		await mkdir(join(dir, "git", "hooks"), { recursive: true });
		for (const hook of [
			"post-checkout",
			"reference-transaction",
			"pre-auto-gc",
		]) {
			await writeFile(
				join(dir, "git", "hooks", hook),
				`#!/bin/sh\ntouch ${canary}\n`,
				{
					mode: 0o755,
				},
			);
		}
		const before = fingerprint(p);
		const res = await ws.fetchResult(h);
		expect(res.sha).not.toBeNull();
		await ws.discard(h, { runId: "e3b", taskId: null });
		expect(existsSync(canary)).toBe(false);
		expect(fingerprint(p)).toBe(before);
	});
});

/**
 * A run's tree is its own to write, so it can make a repository inside it with
 * any config. The host must never go in, from there or by way of the result.
 */
describe("a repository a run makes inside its own clone", () => {
	/** What the agent does in its tree, with its own git: not the host's. */
	const agent = (cwd: string, ...args: string[]) => {
		const r = plainGit(cwd, ...ID, ...args);
		if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
		return r.out;
	};

	/** `tree/vendor`, a repository of the agent's own with one commit. */
	async function vendored(tree: string): Promise<string> {
		const vendor = join(tree, "vendor");
		await mkdir(vendor);
		agent(vendor, "init", "-q", "-b", "main", ".");
		await writeFile(join(vendor, "v.txt"), "v\n");
		agent(vendor, "add", "-A");
		agent(vendor, "commit", "-qm", "v");
		return vendor;
	}

	test("no host git runs in the clone or in that repository", async () => {
		const { root, p, ws, home } = await make();
		const program = await plantedProgram();
		const h = await ws.seed("n1", "main");
		const vendor = await vendored(h.path);
		await nameProgramIn(join(vendor, ".git"), program.path);
		// The same content, newly dated: git reads it through the filter to see.
		const old = new Date(Date.now() - 3_600_000);
		await utimes(join(vendor, "v.txt"), old, old);
		// Registers the guard, as attaching a project does.
		configureRunWorkspace(p, { workspaceRoot: join(home, "workspaces") });
		try {
			const refused = "refusing to run host git in a run workspace";
			for (const cwd of [h.path, vendor]) {
				const calls: [string, () => Promise<unknown>][] = [
					["git", () => git(["status", "--porcelain"], cwd)],
					["gitRaw", () => gitRaw(["diff", "HEAD"], cwd)],
					["gitComplete", () => gitComplete(["status", "--porcelain"], cwd)],
					["hostGitCommand", () => hostGitCommand(["status"], cwd)],
					["repoConfigRefusal", () => repoConfigRefusal(cwd)],
				];
				for (const [what, call] of calls) {
					const said = await call().then(
						() => "answered",
						(e: Error) => e.message,
					);
					expect([what, said]).toEqual([
						what,
						expect.stringContaining(refused),
					]);
					expect([what, program.ran()]).toEqual([what, false]);
				}
			}
			// The two server paths that are handed a run's folder run no git there:
			// the review's tamper check reads files, and the brain's diff is read in
			// the project from the run's imported result, which this run has none of.
			expect(await runWorkspaceState(h.path)).toMatch(/^[0-9a-f]{64}$/);
			await expect(
				new GitDiffSource(p).collect({
					runId: "n1",
					workspacePath: h.path,
					baseSha: h.baseSha,
				} as BrainCallCtx),
			).rejects.toThrow("refs/mfw/");
			expect(program.ran()).toBe(false);
			// The control: the agent's own git, in its clone, does go in.
			const own = {
				PATH: process.env.PATH ?? "",
				HOME: "/nonexistent",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_DIR: join(home, "workspaces", "n1", "git"),
				GIT_WORK_TREE: h.path,
			};
			for (const args of [
				["add", "-A"],
				["status", "--porcelain"],
			]) {
				Bun.spawnSync(["git", ...args], { cwd: h.path, env: own });
			}
			expect(program.ran()).toBe(true);
		} finally {
			clearRunWorkspace(p);
			await rm(root, { recursive: true, force: true });
		}
	});

	test("the result cannot bring it into the project, as a gitlink", async () => {
		const { p, home, ws } = await make();
		const h = await ws.seed("n2", "main");
		const dir = join(home, "workspaces", "n2");
		const sandbox = new FakeSandbox(dir, "n2");
		await sandbox.checkoutRunBranch();
		await vendored(h.path);
		// The agent commits it, as git records an embedded repository.
		await sandbox.commit("work.txt", "work\n");
		await sandbox.bundle();
		await expect(ws.fetchResult(h)).rejects.toThrow("added a gitlink");
		expect((await git(["for-each-ref", "refs/mfw/quarantine"], p)).stdout).toBe(
			"",
		);
	});

	test("nor as files under a folder named .git, which only a hand-made tree can hold", async () => {
		const { p, home, ws } = await make();
		const h = await ws.seed("n3", "main");
		const dir = join(home, "workspaces", "n3");
		const sandbox = new FakeSandbox(dir, "n3");
		await sandbox.checkoutRunBranch();
		const mine = {
			...process.env,
			GIT_DIR: join(dir, "git"),
			GIT_WORK_TREE: h.path,
		};
		const object = (args: string[], input: string) => {
			const r = Bun.spawnSync(["git", ...ID, ...args], {
				cwd: h.path,
				env: mine,
				stdin: Buffer.from(input),
			});
			expect([args, r.exitCode, r.stderr.toString()]).toEqual([args, 0, ""]);
			return r.stdout.toString().trim();
		};
		const blob = object(["hash-object", "-w", "--stdin"], "[core]\n");
		const store = object(["mktree"], `100644 blob ${blob}\tconfig\n`);
		const lib = object(["mktree"], `040000 tree ${store}\t.git\n`);
		const top = object(["mktree"], `040000 tree ${lib}\tlib\n`);
		const commit = object(["commit-tree", top, "-p", h.baseSha, "-m", "x"], "");
		object(["update-ref", "refs/heads/mfw/n3", commit], "");
		await sandbox.bundle();
		await expect(ws.fetchResult(h)).rejects.toThrow(/fsck|hasDotgit|\.git/);
		expect((await git(["for-each-ref", "refs/mfw/quarantine"], p)).stdout).toBe(
			"",
		);
	});
});

describe("the factory", () => {
	test("a configured project gets clones; an unconfigured one is refused", async () => {
		const root = await tmp();
		const p = await primary(root);
		expect(() => createRunWorkspace(p)).toThrow("no run workspace settings");
		configureRunWorkspace(p, { workspaceRoot: join(root, "ws") });
		try {
			expect(createRunWorkspace(p)).toBeInstanceOf(CloneRunWorkspace);
		} finally {
			clearRunWorkspace(p);
		}
		expect(() => createRunWorkspace(p)).toThrow("no run workspace settings");
	});
});
