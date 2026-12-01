/**
 * The server's git takes only a repository mfw audited: never one that ordinary
 * files make out of a folder, whether they came in a clone, a copy or a run.
 * Planted programs only write a marker.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errorText } from "@mfw/board-core";
import { lookalikeFiles } from "../../board-core/test/support/lookalike.ts";
import {
	put,
	removeTemps,
	temp,
} from "../../board-core/test/support/outside.ts";
import {
	claimPartialClone,
	FETCH_ROUTES,
	type FetchRoute,
	nameMorePrograms,
	plainGit,
	plantedProgram,
	repository,
	setConfig,
} from "../../board-core/test/support/partial-clone.ts";
import { boot } from "../src/boot.ts";
import { defaultBoardYaml } from "../src/default-board-config.ts";
import { git, hostGitCommand } from "../src/git.ts";
import { repoConfigRefusal } from "../src/host-git/repo-config.ts";
import { silentLogger } from "../src/log.ts";
import type { Orchestrator } from "../src/services.ts";

setDefaultTimeout(30_000);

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
async function attaching(
	o: Orchestrator,
	input: { root: string; boardRoot?: string },
): Promise<string> {
	return o.attach({ name: "app", ...input }).then(
		() => "attached",
		(e) => errorText(e),
	);
}

const repo = async (files: Record<string, string> = {}) =>
	repository(join(await temp("mfw-code-"), "repo"), {
		"app.ts": "export const x = 1;\n",
		...files,
	});

/** A clone, so that everything in it arrived as committed content. */
async function cloneOf(source: string): Promise<string> {
	const base = await temp("mfw-clone-");
	const made = plainGit(base, "clone", "-q", source, join(base, "clone"));
	expect(made.code, made.err).toBe(0);
	return join(base, "clone");
}

/** Staging a changed file is what runs a clean filter. */
async function stage(dir: string) {
	await writeFile(join(dir, "changed.txt"), "x\n");
	return git(["add", "--", "changed.txt"], dir);
}

describe("a folder of a clone that ordinary files make a repository", () => {
	const SHAPES: Record<string, (program: string) => Record<string, string>> = {
		"HEAD and a commondir": (program) =>
			lookalikeFiles("projects/demo", program),
		"HEAD, objects and refs": (program) => ({
			"projects/demo/HEAD": "ref: refs/heads/main\n",
			"projects/demo/config": `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n[filter "x"]\n\tclean = ${program}\n`,
			"projects/demo/info/attributes": "* filter=x\n",
			"projects/demo/objects/keep": "",
			"projects/demo/refs/heads/keep": "",
		}),
	};
	for (const [shape, files] of Object.entries(SHAPES)) {
		test(`is never what git takes there (${shape})`, async () => {
			const program = await plantedProgram();
			const clone = await cloneOf(await repo(files(program.path)));
			const folder = join(clone, "projects/demo");

			// The control: git left to itself takes the folder, and runs it.
			await writeFile(join(folder, "control.txt"), "x\n");
			plainGit(folder, "add", "--", "control.txt");
			expect(program.ran()).toBe(true);
			await program.forget();

			const said = await stage(folder);
			expect([said.exitCode, program.ran()]).toEqual([128, false]);
			expect(said.stderr).toContain("made to look like a git repository");
			expect(said.stderr).toContain(folder);
		});

		test(`keeps a board there from attaching, and nothing runs (${shape})`, async () => {
			const program = await plantedProgram();
			const clone = await cloneOf(
				await repo({
					"projects/demo/board.yaml": defaultBoardYaml("DM"),
					...files(program.path),
				}),
			);
			const said = await attaching(await server(), {
				root: await repo(),
				boardRoot: join(clone, "projects/demo"),
			});
			expect(said).toContain("made to look like a git repository");
			expect(program.ran()).toBe(false);
		});
	}
});

describe("a project whose .git is a link", () => {
	async function linked(target: "inside" | "outside") {
		const program = await plantedProgram();
		const root = await repo();
		setConfig(root, "filter.x.clean", program.path);
		await put(root, { ".git/info/attributes": "* filter=x\n" });
		const to =
			target === "inside"
				? join(root, "gitdata")
				: join(await temp("mfw-elsewhere-"), "gitdata");
		await rename(join(root, ".git"), to);
		await symlink(target === "inside" ? "gitdata" : to, join(root, ".git"));
		return { root, to, program };
	}

	for (const target of ["inside", "outside"] as const) {
		test(`is refused with a way out that works (leading ${target} the project)`, async () => {
			const { root, to, program } = await linked(target);
			expect((await repoConfigRefusal(root))?.message).toContain(
				"is a symbolic link",
			);
			const o = await server();
			const said = await attaching(o, { root });
			expect(said).toContain("is a symbolic link");
			expect(said).toContain("move the folder it leads to");
			expect(program.ran()).toBe(false);

			// The way out, then the config that was never allowed.
			await rm(join(root, ".git"));
			await rename(to, join(root, ".git"));
			expect(await attaching(o, { root })).toContain("filter.x.clean");
			expect(plainGit(root, "config", "--unset", "filter.x.clean").code).toBe(
				0,
			);
			expect(await attaching(o, { root })).toBe("attached");
			expect(program.ran()).toBe(false);
		});
	}
});

describe("a .git file that is not a linked worktree's or a submodule's", () => {
	test("naming a folder of ordinary files is refused", async () => {
		const program = await plantedProgram();
		const root = await repo({
			"board/data/HEAD": "ref: refs/heads/main\n",
			"board/data/config": `[core]\n\tbare = false\n[filter "x"]\n\tclean = ${program.path}\n`,
			"board/data/info/attributes": "* filter=x\n",
			"board/data/objects/info/keep": "",
			"board/data/refs/heads/keep": "",
		});
		// Only a copy or an unpacked archive can bring a name `.git`.
		await writeFile(join(root, "board/.git"), "gitdir: data\n");
		const said = await stage(join(root, "board"));
		expect([said.exitCode, program.ran()]).toEqual([128, false]);
		expect(said.stderr).toContain("inside the work tree");
	});

	test("a clean one there is refused too: ordinary files could change it later", async () => {
		const root = await repo({ "board/x": "" });
		expect(
			plainGit(root, "init", "-q", "--separate-git-dir=store", "board").code,
		).toBe(0);
		const said = await git(["status", "--porcelain"], join(root, "board"));
		expect(said.exitCode).toBe(128);
		expect(said.stderr).toContain("inside the work tree");
	});
});

describe("what git may still take", () => {
	test("a linked worktree, from its root and a folder in it", async () => {
		const main = await repo({ "sub/a.txt": "a\n" });
		const side = join(await temp("mfw-side-"), "side");
		expect(
			plainGit(main, "worktree", "add", "-q", "-b", "side", side).code,
		).toBe(0);
		for (const cwd of [side, join(side, "sub")]) {
			const said = await git(["rev-parse", "--show-toplevel"], cwd);
			expect([said.exitCode, said.stdout]).toEqual([0, side]);
		}
		expect((await stage(side)).exitCode).toBe(0);
	});

	test("a repository whose git directory is kept elsewhere", async () => {
		const root = await repo({ "sub/a.txt": "a\n" });
		const elsewhere = join(await temp("mfw-store-"), "store.git");
		expect(
			plainGit(root, "init", "-q", `--separate-git-dir=${elsewhere}`).code,
		).toBe(0);
		// A copied `.git` file can name any such directory: it has to say whose
		// it is, which git does not write by itself.
		const said = await stage(join(root, "sub"));
		expect(said.exitCode).toBe(128);
		expect(said.stderr).toContain("config core.worktree");
		const recorded = ["config", "core.worktree", root];
		expect(plainGit(root, ...recorded).code).toBe(0);
		expect((await stage(join(root, "sub"))).exitCode).toBe(0);
	});

	test("pathspecs are read from the folder git is run in", async () => {
		const root = await repo({ "sub/a.txt": "a\n" });
		await writeFile(join(root, "sub/a.txt"), "b\n");
		expect(
			(await git(["add", "--", "a.txt"], join(root, "sub"))).exitCode,
		).toBe(0);
		const staged = await git(["diff", "--cached", "--name-only"], root);
		expect(staged.stdout).toBe("sub/a.txt");
	});

	test("GIT_DIR in the server's own environment moves nothing", async () => {
		const root = await repo();
		const other = await repo();
		const before = process.env.GIT_DIR;
		process.env.GIT_DIR = join(other, ".git");
		try {
			const said = await git(["rev-parse", "--absolute-git-dir"], root);
			expect(said.stdout).toBe(join(root, ".git"));
		} finally {
			if (before === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = before;
		}
	});
});

describe("which repository a command of the runner's runs on", () => {
	test("the one that was audited, named to git", async () => {
		const root = await repo({ "sub/a.txt": "a\n" });
		const command = await hostGitCommand(["status"], join(root, "sub"));
		expect(command.argv.slice(-3)).toEqual([
			`--git-dir=${join(root, ".git")}`,
			`--work-tree=${root}`,
			"status",
		]);
	});

	test("never one the caller chooses", async () => {
		const root = await repo();
		const other = await repo();
		for (const chosen of [
			["-C", other],
			[`--git-dir=${join(other, ".git")}`],
			["--git-dir", join(other, ".git")],
			["--work-tree", other],
		]) {
			const said = await git([...chosen, "status"], root);
			expect([chosen, said.exitCode, said.stderr]).toEqual([
				chosen,
				128,
				"refusing to run git: the caller may not choose the repository itself",
			]);
		}
	});
});

describe("asking git which repository it would take", () => {
	for (const route of Object.keys(FETCH_ROUTES) as FetchRoute[]) {
		test(`runs nothing the config names (${route})`, async () => {
			const program = await plantedProgram();
			const root = await repo();
			claimPartialClone(root, program.path, route);
			nameMorePrograms(root, program.path);
			expect((await repoConfigRefusal(root))?.keys.length).toBeGreaterThan(0);
			const said = await git(["status", "--porcelain"], root);
			expect([said.exitCode, program.ran()]).toEqual([128, false]);
		});
	}

	test("a folder that is in no repository has nothing to audit", async () => {
		const dir = await temp("mfw-nowhere-");
		expect(await repoConfigRefusal(dir)).toBeNull();
		expect(existsSync(join(dir, ".git"))).toBe(false);
	});
});
