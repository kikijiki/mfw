/**
 * The server's git goes into a repository inside the project (`status`, a
 * `diff` of the work tree, `add`), where that repository's own config decides
 * what runs. So each one git may go into is audited as the project is.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
	appendFile,
	mkdir,
	readFile,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { errorText } from "@mfw/board-core";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import {
	plainGit,
	plantedProgram,
} from "../../board-core/test/support/partial-clone.ts";
import { boot } from "../src/boot.ts";
import { git, gitComplete, gitRaw, HOST_GIT_OVERRIDES } from "../src/git.ts";
import { repoConfigRefusal } from "../src/host-git/repo-config.ts";
import { silentLogger } from "../src/log.ts";
import type { Orchestrator } from "../src/services.ts";
import {
	type NestedLayout,
	nameProgramIn,
	nestedProject,
	touchNested,
} from "./support/nested-repository.ts";

setDefaultTimeout(60_000);

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await removeTemps();
});

async function server(): Promise<Orchestrator> {
	const o = await boot({
		projects: [],
		mfwHome: await temp("mfw-home-"),
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" as const },
	});
	running.push(o);
	return o;
}

/** What attaching says: "attached", or the refusal in the owner's words. */
const attaching = (o: Orchestrator, root: string) =>
	o.attach({ name: "app", root }).then(
		() => "attached",
		(e) => errorText(e),
	);

/**
 * A project with a repository at `vendor/` that only the branch `with-vendor`
 * records, at the commit it is on, and a branch `work` with a commit of its
 * own. The config of the one at `vendor/` names `program`.
 */
async function vendorOnABranch(program: string) {
	const n = await nestedProject();
	const vendor = join(n.root, "vendor");
	const must = (...args: string[]) =>
		expect([args, plainGit(n.root, ...args).code]).toEqual([args, 0]);
	must("init", "-q", "-b", "main", vendor);
	await writeFile(join(vendor, "v.txt"), "v\n");
	must("-C", vendor, "add", "-A");
	must("-C", vendor, "commit", "-qm", "v");
	must("checkout", "-q", "-b", "work");
	await writeFile(join(n.root, "other.txt"), "other\n");
	must("add", "other.txt");
	must("commit", "-qm", "other");
	must("checkout", "-q", "-b", "with-vendor", "main");
	await appendFile(
		join(n.root, ".gitmodules"),
		'[submodule "vendor"]\n\tpath = vendor\n\turl = ./vendor\n',
	);
	must("add", ".gitmodules", "vendor");
	must("commit", "-qm", "record vendor");
	must("checkout", "-q", "main");
	await nameProgramIn(join(vendor, ".git"), program);
	// Git looks at a file again, and so runs its filter, where its time differs.
	const old = new Date(Date.now() - 3_600_000);
	await utimes(join(vendor, "v.txt"), old, old);
	return { n, vendor, must };
}

/** A home with the owner's own global git settings. */
async function ownerWith(settings: string): Promise<Record<string, string>> {
	const home = await temp("mfw-owner-home-");
	await writeFile(
		join(home, ".gitconfig"),
		`[user]\n\tname = t\n\temail = t@example.invalid\n${settings}`,
	);
	return { HOME: home, XDG_CONFIG_HOME: join(home, "x") };
}

/** Settings of the owner's that have a move to another tree go in after it. */
const TAKE_A_MOVE_IN =
	"[merge]\n\tautoStash = true\n[rebase]\n\tautoStash = true\n[submodule]\n\trecurse = true\n\tactive = .\n";

/** The runner's commands that move to another tree, and where each starts. */
const MOVES: { from: string; args: string[] }[] = [
	{ from: "main", args: ["merge", "--ff-only", "-q", "with-vendor"] },
	{ from: "work", args: ["rebase", "with-vendor"] },
];

/** The host commands that go into a nested repository. */
const LOOKS_IN: string[][] = [
	["status", "--porcelain"],
	["status", "--porcelain=v1", "-z", "--untracked-files=all"],
	["diff", "HEAD"],
	["add", "-A"],
	["commit", "--quiet", "-m", "nothing to commit"],
];

const LAYOUTS: NestedLayout[] = ["its own .git", "the project's .git/modules"];

describe("a nested repository whose config names a program", () => {
	for (const layout of LAYOUTS) {
		for (const where of ["lib", "deep"] as const) {
			test(`${where === "lib" ? "one" : "one inside one"}, with ${layout}: no host command runs it, and each says why`, async () => {
				const program = await plantedProgram();
				const n = await nestedProject(layout);
				await nameProgramIn(n.store[where], program.path);
				await touchNested(n);
				// The control: git left to itself goes in, and runs it.
				plainGit(n.root, "status", "--porcelain");
				expect(program.ran()).toBe(true);
				await program.forget();
				await touchNested(n);

				const said = await repoConfigRefusal(n.root);
				expect(said?.message).toContain(n[where]);
				expect(said?.message).toContain("filter.x.clean");
				for (const args of LOOKS_IN) {
					const r = await git(args, n.root);
					expect([args, r.exitCode]).toEqual([args, 128]);
					expect(r.stderr).toContain(n[where]);
					expect((await gitRaw(args, n.root)).ok).toBe(false);
					await expect(gitComplete(args, n.root)).rejects.toThrow(
						"filter.x.clean",
					);
					expect([args, program.ran()]).toEqual([args, false]);
				}
			});
		}
	}

	test("keeps the project from attaching, and the way out it names works", async () => {
		const program = await plantedProgram();
		const n = await nestedProject();
		await nameProgramIn(n.store.lib, program.path);
		await touchNested(n);
		const o = await server();
		const said = await attaching(o, n.root);
		expect(said).toContain(n.lib);
		expect(said).toContain("git config --file");
		expect(program.ran()).toBe(false);
		for (const key of [
			"filter.x.clean",
			"filter.x.smudge",
			"diff.d.textconv",
			"diff.d.command",
		]) {
			expect(
				plainGit(
					n.root,
					"config",
					"--file",
					join(n.store.lib, "config"),
					"--unset",
					key,
				).code,
			).toBe(0);
		}
		expect(await attaching(o, n.root)).toBe("attached");
		expect(program.ran()).toBe(false);
	});

	test("brought after attaching: the Files page, the Repo page and a board save run nothing", async () => {
		const program = await plantedProgram();
		const n = await nestedProject();
		const o = await server();
		const svc = await o.attach({ name: "app", root: n.root });
		expect((await svc.workspace.gitStatus({})).files).toEqual(
			expect.any(Array),
		);
		await nameProgramIn(n.store.lib, program.path);
		await touchNested(n);

		const said = (e: unknown) => errorText(e);
		const status = await svc.workspace
			.gitStatus({})
			.then((s) => `answered: ${s.files.length} files, clean ${s.clean}`, said);
		const { worktrees } = await svc.repoView.worktrees();
		const changes = await svc.repoView
			.worktreeChanges({ id: worktrees[0]?.id ?? "" })
			.then((c) => `answered: ${c.files.length} files`, said);
		await svc.tasks.create({ title: "one" });
		await svc.board.flush();
		expect(program.ran()).toBe(false);
		// A status git refused is not one that found nothing changed.
		for (const told of [status, changes]) {
			expect(told).toContain("git would go into a repository inside it");
			expect(told).toContain("filter.x.clean");
			expect(told).toContain(n.lib);
		}
		expect(worktrees.map((w) => w.dirty)).toEqual([null]);
	});

	test("found though the project was clean a moment before", async () => {
		const program = await plantedProgram();
		const n = await nestedProject();
		expect((await git(["status", "--porcelain"], n.root)).exitCode).toBe(0);
		await nameProgramIn(n.store.lib, program.path);
		await touchNested(n);
		expect((await git(["status", "--porcelain"], n.root)).exitCode).toBe(128);
		expect(program.ran()).toBe(false);
	});

	test("one that a later `add` records is audited before the next command goes in", async () => {
		const program = await plantedProgram();
		const n = await nestedProject();
		const vendor = join(n.root, "vendor");
		expect(plainGit(n.root, "init", "-q", "-b", "main", vendor).code).toBe(0);
		await writeFile(join(vendor, "v.txt"), "v\n");
		expect(plainGit(vendor, "add", "-A").code).toBe(0);
		expect(plainGit(vendor, "commit", "-qm", "v").code).toBe(0);
		await nameProgramIn(join(vendor, ".git"), program.path);
		const old = new Date(Date.now() - 3_600_000);
		await utimes(join(vendor, "v.txt"), old, old);
		// Not recorded yet: git does not go into it, and records it going past.
		expect((await git(["status", "--porcelain"], n.root)).exitCode).toBe(0);
		expect((await git(["add", "-A"], n.root)).exitCode).toBe(0);
		const next = await git(["status", "--porcelain"], n.root);
		expect([next.exitCode, program.ran()]).toEqual([128, false]);
		expect(next.stderr).toContain(vendor);
		// The control: now that it is recorded, git left to itself goes in.
		plainGit(n.root, "status", "--porcelain");
		expect(program.ran()).toBe(true);
	});

	// The audit reads the gitlinks recorded as a command starts. This holds what
	// that rests on: moving to a tree that records one does not take git in.
	// The owner has changes of their own, which an autostash puts back after the
	// move, and that reports with a `status`.
	test("one that only the tree a command moves to records is not gone into by it, whatever the owner's settings", async () => {
		const program = await plantedProgram();
		for (const settings of ["", TAKE_A_MOVE_IN]) {
			for (const move of MOVES) {
				const { n, must } = await vendorOnABranch(program.path);
				must("checkout", "-q", move.from);
				await appendFile(join(n.root, "app.txt"), "not committed\n");
				const env = await ownerWith(settings);
				const said = (what: string, code: number, ran: boolean) =>
					`${move.args.join(" ")}${settings && " (set)"}: ${what} ${code}, ran ${ran}`;

				const r = await git(move.args, n.root, { env });
				// Without the autostash a rebase over such a change is git's to refuse.
				const code = move.args[0] === "rebase" ? 1 : 0;
				expect(said("move", r.exitCode, program.ran())).toBe(
					said("move", code, false),
				);
				if (code !== 0) {
					must("stash", "push", "-q", "--", "app.txt");
					const again = await git(move.args, n.root, { env });
					expect(said("move", again.exitCode, program.ran())).toBe(
						said("move", 0, false),
					);
				}
				const next = await git(["status", "--porcelain"], n.root, { env });
				expect(said("next", next.exitCode, program.ran())).toBe(
					said("next", 128, false),
				);
				// The control: it is recorded now, and git left to itself goes in.
				const left = plainGit(n.root, "status", "--porcelain");
				expect(said("control", left.code, program.ran())).toBe(
					said("control", 0, true),
				);
				await program.forget();
			}
		}
	});

	// What the runner starts every git with, also over moves it looks through
	// the whole tree for. Left to itself, each goes into what it just recorded.
	test("the settings the runner pins keep the owner's from taking a move in", async () => {
		const program = await plantedProgram();
		for (const move of [
			...MOVES,
			{ from: "main", args: ["reset", "--hard", "-q", "with-vendor"] },
			{ from: "main", args: ["checkout", "-q", "with-vendor"] },
			{ from: "main", args: ["read-tree", "-m", "-u", "with-vendor"] },
		]) {
			for (const pinned of [false, true]) {
				const { n, must } = await vendorOnABranch(program.path);
				must("checkout", "-q", move.from);
				await appendFile(join(n.root, "app.txt"), "not committed\n");
				const env = await ownerWith(TAKE_A_MOVE_IN);
				Bun.spawnSync(
					["git", ...(pinned ? HOST_GIT_OVERRIDES : []), ...move.args],
					{ cwd: n.root, env: { PATH: process.env.PATH ?? "", ...env } },
				);
				expect([move.args, pinned, program.ran()]).toEqual([
					move.args,
					pinned,
					!pinned,
				]);
				await program.forget();
			}
		}
	});

	// `diff` goes in for what the index records, not for what a commit named to
	// it does, also with the runner telling it to show every moved submodule.
	test("one that only a commit named to a comparison records is not gone into", async () => {
		const program = await plantedProgram();
		const { n } = await vendorOnABranch(program.path);
		for (const args of [
			["diff", "with-vendor"],
			["diff", "--stat", "with-vendor"],
			["diff", "main", "with-vendor"],
			["diff", "--cached", "with-vendor"],
			["show", "with-vendor"],
			["log", "-p", "-1", "with-vendor"],
			["diff-tree", "-p", "main", "with-vendor"],
		]) {
			const r = await git(args, n.root);
			expect([args, r.exitCode, program.ran()]).toEqual([args, 0, false]);
			expect(r.stdout).toContain("vendor");
		}
		// The control: asked to describe it, git left to itself goes in.
		plainGit(n.root, "diff", "--submodule=diff", "main", "with-vendor");
		expect(program.ran()).toBe(true);
	});

	// None of these is a call of mfw's own. Some go into what only the commit
	// they name records, or what they have just recorded, so what the index and
	// `HEAD` hold is not enough.
	test("any other command or option has every repository in the work tree audited first", async () => {
		const program = await plantedProgram();
		const { n, vendor } = await vendorOnABranch(program.path);
		const head = plainGit(n.root, "rev-parse", "HEAD").out;
		for (const args of [
			["checkout", "with-vendor"],
			["switch", "with-vendor"],
			["stash", "apply"],
			["merge", "--autostash", "with-vendor"],
			["rebase", "--autostash", "with-vendor"],
			["show", "--submodule=diff", "with-vendor"],
			["log", "-p", "-1", "--submodule", "with-vendor"],
			["diff", "--submodule=diff", "main", "with-vendor"],
		]) {
			const r = await git(args, n.root);
			expect([args, r.exitCode, program.ran()]).toEqual([args, 128, false]);
			expect(r.stderr).toContain(vendor);
			expect(r.stderr).toContain("filter.x.clean");
		}
		expect(plainGit(n.root, "rev-parse", "HEAD").out).toBe(head);
		// A command that stays out is not held up by it, and what follows `--`
		// is a path, whatever it looks like.
		const path = await git(["log", "-1", "--", "--submodule"], n.root);
		expect([path.exitCode, path.stderr]).toEqual([0, ""]);
		// The control: git does go in by one of these.
		plainGit(n.root, "show", "--submodule=diff", "with-vendor");
		expect(program.ran()).toBe(true);
	});

	test("one that nothing records, however deep, is found for such a command", async () => {
		const program = await plantedProgram();
		const n = await nestedProject();
		const copy = join(n.root, "docs", "a", "copy");
		await mkdir(copy, { recursive: true });
		expect(plainGit(copy, "init", "-q").code).toBe(0);
		// With an ordinary config of its own it holds nothing up.
		expect((await git(["checkout", "main"], n.root)).exitCode).toBe(0);
		await nameProgramIn(join(copy, ".git"), program.path);
		const r = await git(["checkout", "main"], n.root);
		expect(r.exitCode).toBe(128);
		expect(r.stderr).toContain(copy);
		// The commands mfw runs go by what is recorded.
		expect((await git(["status", "--porcelain"], n.root)).exitCode).toBe(0);
		expect(program.ran()).toBe(false);
	});

	// A repository kept under `.git/modules` has no `.git` in any folder until
	// git gives it a work tree, so looking through the tree would not find it.
	test("a command that could give a stored repository a work tree is not run", async () => {
		const program = await plantedProgram();
		const n = await nestedProject("the project's .git/modules");
		const must = (...args: string[]) =>
			expect([args, plainGit(n.root, ...args).code]).toEqual([args, 0]);
		// `with-lib` records lib, `main` does not, and its folder is gone.
		must("branch", "with-lib");
		must("rm", "-q", "--cached", "lib");
		must("commit", "-qm", "without lib");
		await rm(n.lib, { recursive: true });
		await nameProgramIn(n.store.lib, program.path);
		const env = await ownerWith("[submodule]\n\tactive = .\n");
		for (const args of [
			["checkout", "--recurse-submodules", "with-lib"],
			["reset", "--hard", "--recurse-submodules", "with-lib"],
			["submodule", "update", "--init"],
			["ls-files", "--recurse-submodules"],
		]) {
			const r = await git(args, n.root, { env });
			expect([args, r.exitCode, program.ran()]).toEqual([args, 128, false]);
			expect(r.stderr).toContain("mfw runs no such git command");
			await expect(gitComplete(args, n.root, { env })).rejects.toThrow(
				"mfw runs no such git command",
			);
		}
		// The control: git left to itself fills the folder, running its filter.
		Bun.spawnSync(
			["git", "checkout", "-q", "--recurse-submodules", "with-lib"],
			{
				cwd: n.root,
				env: { PATH: process.env.PATH ?? "", ...env },
			},
		);
		expect(program.ran()).toBe(true);
	});

	// Git reads a relative one from wherever it runs, where the audit does not
	// look: it must not find no gitlinks there and let the command go in.
	test("an index named by a relative path is not taken", async () => {
		const n = await nestedProject();
		const r = await git(["status", "--porcelain"], n.lib, {
			env: { GIT_INDEX_FILE: ".git/index" },
		});
		expect(r.exitCode).toBe(128);
		expect(r.stderr).toContain("GIT_INDEX_FILE is not an absolute path");
	});

	// A commit of named paths builds its index from HEAD.
	test("one recorded in HEAD alone is audited too", async () => {
		const program = await plantedProgram();
		const n = await nestedProject();
		await nameProgramIn(n.store.lib, program.path);
		await touchNested(n);
		expect(plainGit(n.root, "update-index", "--force-remove", "lib").code).toBe(
			0,
		);
		const r = await git(["commit", "-m", "nothing", "--", "app.txt"], n.root);
		expect([r.exitCode, program.ran()]).toEqual([128, false]);
		expect(r.stderr).toContain(n.lib);
	});
});

describe("a nested repository with an ordinary config keeps working", () => {
	for (const layout of LAYOUTS) {
		test(`with ${layout}: it attaches, and what changed inside it is seen`, async () => {
			const n = await nestedProject(layout);
			expect(await repoConfigRefusal(n.root)).toBeNull();
			await writeFile(join(n.lib, "lib.txt"), "changed\n");
			const status = await gitRaw(["status", "--porcelain"], n.root);
			expect([status.ok, status.stdout]).toEqual([true, " M lib\n"]);
			const o = await server();
			const svc = await o.attach({ name: "app", root: n.root });
			const files = (await svc.workspace.gitStatus({})).files.map(
				(f) => f.path,
			);
			expect(files).toContain("lib");
		});
	}

	test("one whose git directory is a link, or kept among ordinary files, is refused as the project's would be", async () => {
		const linked = await nestedProject();
		const kept = join(await temp("mfw-store-"), "lib.git");
		expect(
			plainGit(linked.lib, "init", "-q", `--separate-git-dir=${kept}`).code,
		).toBe(0);
		await rm(join(linked.lib, ".git"));
		await symlink(kept, join(linked.lib, ".git"));
		expect((await repoConfigRefusal(linked.root))?.message).toContain(
			"is a symbolic link",
		);

		const inTree = await nestedProject();
		expect(
			plainGit(inTree.lib, "init", "-q", "--separate-git-dir=../store").code,
		).toBe(0);
		expect((await repoConfigRefusal(inTree.root))?.message).toContain(
			"inside the work tree",
		);
	});

	// Git writes `core.worktree` for a submodule kept apart, naming its folder.
	// One that names another has git work on files of another folder.
	test("one whose core.worktree names another folder is refused", async () => {
		for (const layout of LAYOUTS) {
			const n = await nestedProject(layout);
			const elsewhere = await temp("mfw-elsewhere-");
			expect(
				plainGit(
					n.root,
					"config",
					"--file",
					join(n.store.lib, "config"),
					"core.worktree",
					elsewhere,
				).code,
			).toBe(0);
			const refused = await repoConfigRefusal(n.root);
			expect(refused?.error?.reason).toBe("git-other-folder");
			expect(refused?.message).toContain(n.lib);
			expect(refused?.message).toContain(elsewhere);
			expect((await git(["status", "--porcelain"], n.root)).exitCode).toBe(128);
		}
	});

	test("a folder at a gitlink with no repository in it is not looked into", async () => {
		const n = await nestedProject();
		await rm(join(n.lib, ".git"), { recursive: true });
		expect(await repoConfigRefusal(n.root)).toBeNull();
		expect(await readFile(join(n.lib, "lib.txt"), "utf8")).toBe("lib.txt\n");
	});
});

/** A run of each command the runner starts without looking inside first. */
const STAY_OUT = (side: string): string[][] => [
	["rev-parse", "HEAD"],
	["show", "HEAD"],
	["show", "--stat", "HEAD"],
	["log", "-p", "-2"],
	["diff-tree", "-p", "HEAD~1", "HEAD"],
	["ls-tree", "-r", "HEAD"],
	["ls-files", "-co", "--exclude-standard"],
	["ls-files", "-s"],
	["cat-file", "-p", "HEAD"],
	["rev-list", "--objects", "HEAD"],
	["for-each-ref"],
	["show-ref"],
	["merge-base", "HEAD", "HEAD~1"],
	["merge-tree", "--write-tree", "HEAD", "HEAD~1"],
	["write-tree"],
	["commit-tree", "HEAD^{tree}", "-m", "made"],
	["count-objects", "-v"],
	["check-ignore", "-q", "ignored.log"],
	["remote"],
	["symbolic-ref", "HEAD"],
	["update-ref", "refs/heads/other", "HEAD"],
	["hash-object", "app.txt"],
	["worktree", "add", "-q", "--detach", side],
	["worktree", "list"],
	["worktree", "remove", "--force", side],
];

/** The names in one of the runner's two lists, as its source has them. */
async function listed(list: "STAYS_OUT" | "GOES_IN"): Promise<string[]> {
	const source = await readFile(join(import.meta.dir, "../src/git.ts"), "utf8");
	const body =
		new RegExp(`const ${list}[^[]*\\[([^\\]]*)\\]`).exec(source)?.[1] ?? "";
	return [...body.matchAll(/"([a-z-]+)"/g)].map((m) => m[1] ?? "").sort();
}

const subcommands = (runs: string[][]) =>
	[...new Set(runs.map((args) => args[0] ?? ""))].sort();

describe("the commands that stay out of nested repositories", () => {
	// A name added to either list needs a run of it here.
	test("and those that go in are each run in this file", async () => {
		expect(await listed("STAYS_OUT")).toEqual(subcommands(STAY_OUT("side")));
		expect(await listed("GOES_IN")).toEqual(
			subcommands([...LOOKS_IN, ...MOVES.map((m) => m.args)]),
		);
	});

	/** A project with a commit that moves `lib`, which `show` would describe. */
	async function moved() {
		const program = await plantedProgram();
		const n = await nestedProject();
		await writeFile(join(n.lib, "lib.txt"), "second\n");
		expect(plainGit(n.lib, "commit", "-qam", "second").code).toBe(0);
		await writeFile(join(n.root, ".gitignore"), "ignored.log\n");
		expect(plainGit(n.root, "add", "-A").code).toBe(0);
		expect(plainGit(n.root, "commit", "-qm", "move lib").code).toBe(0);
		await nameProgramIn(n.store.lib, program.path);
		return { program, n };
	}

	// With nothing in the way they are run without looking inside, so none may
	// go in, whatever the owner's own settings ask of git.
	test("run nothing there, with settings of the owner's that would take git in", async () => {
		const { program, n } = await moved();
		const env = await ownerWith(
			"[diff]\n\tsubmodule = diff\n[status]\n\tsubmoduleSummary = true\n[submodule]\n\trecurse = true\n",
		);
		// Each is tried with the nested files due another look, which is when a
		// command that went in would run the filter.
		await touchNested(n);
		// The controls: git left to itself goes in, by a `show` of a moved gitlink
		// with these settings, and by a `status`.
		Bun.spawnSync(["git", "show", "HEAD"], {
			cwd: n.root,
			env: { PATH: process.env.PATH ?? "", ...env },
		});
		expect(program.ran()).toBe(true);
		await program.forget();
		await touchNested(n);
		plainGit(n.root, "status", "--porcelain");
		expect(program.ran()).toBe(true);
		await program.forget();

		const side = join(await temp("mfw-side-"), "side");
		for (const args of STAY_OUT(side)) {
			await touchNested(n);
			const r = await git(args, n.root, { env });
			expect([args, r.exitCode, program.ran()]).toEqual([args, 0, false]);
		}
	});
});
