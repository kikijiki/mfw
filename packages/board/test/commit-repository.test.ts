/**
 * `--commit` and `--push` use the repository the board is in, and never one
 * that files brought with the board make. Planted programs only write a marker.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	chmod,
	cp,
	mkdir,
	readdir,
	readFile,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { lookalikeFiles } from "../../board-core/test/support/lookalike.ts";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import {
	plainGit,
	plantedProgram,
	repository,
	setConfig,
} from "../../board-core/test/support/partial-clone.ts";
import { runBoard } from "./support/board-run.ts";

setDefaultTimeout(30_000);

afterEach(removeTemps);

const BOARD = `mfw: 1
types:
  task:
    layout: flat
    dir: tasks
    id: { strategy: own-sequence, key: TK }
    statusClasses:
      terminal: [done]
      live: [planned]
    transitions:
      done: { from: [planned], to: done }
    fields:
      title: {}
      status: { values: [planned, done], default: planned }
`;

/** A board with one task, in a folder that is not a repository yet. */
async function boardWithTask(): Promise<string> {
	const dir = join(await temp("mfw-board-up-"), "upstream");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "board.yaml"), BOARD);
	const made = await runBoard(dir, ["create", "--id", "TK-001", "title=one"]);
	expect(made.code, made.stderr).toBe(0);
	return dir;
}

function identify(repo: string): void {
	setConfig(repo, "user.name", "t");
	setConfig(repo, "user.email", "t@example.invalid");
	setConfig(repo, "commit.gpgsign", "false");
}

/** A plain clone, with only what a person sets up to commit in it. */
async function cloneOf(source: string): Promise<string> {
	const base = await temp("mfw-board-clone-");
	const clone = join(base, "clone");
	expect(plainGit(base, "clone", "-q", source, clone).code).toBe(0);
	identify(clone);
	return clone;
}

const done = (cwd: string) => runBoard(cwd, ["done", "TK-001", "--commit"]);

const subject = (repo: string) =>
	plainGit(repo, "log", "-1", "--format=%s").out;

describe("--commit in a clone that carries a folder made to look like a repository", () => {
	test("runs nothing, says why, and commits nowhere", async () => {
		const program = await plantedProgram();
		const clone = await cloneOf(
			await repository(
				await boardWithTask(),
				lookalikeFiles("tasks", program.path),
			),
		);
		// The control: git left to itself takes the folder, and runs it.
		await writeFile(join(clone, "tasks", "control.txt"), "x\n");
		plainGit(join(clone, "tasks"), "add", "--", "control.txt");
		expect(program.ran()).toBe(true);
		await program.forget();

		const said = await done(clone);
		expect(program.ran()).toBe(false);
		expect(said.code).not.toBe(0);
		expect(said.stderr).toContain("made to look like a git repository");
		expect(said.stderr).toContain(join(clone, "tasks"));
		// The transition itself stands: only the commit is refused.
		expect(await readFile(join(clone, "tasks", "TK-001.md"), "utf8")).toContain(
			"status: done",
		);
		expect(subject(clone)).toBe("init");
	});
});

describe("--commit where a .git in a document folder is not the board's", () => {
	async function committed(): Promise<string> {
		const dir = await repository(await boardWithTask(), {});
		identify(dir);
		return dir;
	}

	test("a repository of its own, as an archive can bring, is not used", async () => {
		const program = await plantedProgram();
		const dir = await committed();
		expect(plainGit(join(dir, "tasks"), "init", "-q", ".").code).toBe(0);
		await writeFile(join(dir, "tasks", ".gitattributes"), "*.md filter=x\n");
		setConfig(join(dir, "tasks"), "filter.x.clean", program.path);
		const said = await done(dir);
		expect([said.code === 0, program.ran()]).toEqual([false, false]);
		expect(said.stderr).toContain("another repository than the board");
	});

	test("a .git file naming a folder of ordinary files is not used", async () => {
		const program = await plantedProgram();
		const dir = await committed();
		await mkdir(join(dir, "tasks", "data", "objects"), { recursive: true });
		await mkdir(join(dir, "tasks", "data", "refs"), { recursive: true });
		await writeFile(
			join(dir, "tasks", "data", "HEAD"),
			"ref: refs/heads/main\n",
		);
		await writeFile(
			join(dir, "tasks", "data", "config"),
			`[core]\n\trepositoryformatversion = 0\n\tbare = false\n[filter "x"]\n\tclean = ${program.path}\n`,
		);
		await writeFile(join(dir, "tasks", ".gitattributes"), "*.md filter=x\n");
		await writeFile(join(dir, "tasks", ".git"), "gitdir: data\n");
		const said = await done(dir);
		expect([said.code === 0, program.ran()]).toEqual([false, false]);
		expect(said.stderr).toContain("inside the work tree");
	});
});

describe("--commit and --push in a copy whose .git leads to another repository", () => {
	/** A board repository with a remote of its own, and a copy of its files. */
	async function original() {
		const dir = await repository(await boardWithTask(), {});
		identify(dir);
		const base = await temp("mfw-board-copy-");
		const remote = join(base, "remote.git");
		for (const args of [
			["init", "-q", "--bare", "-b", "main", remote],
			["remote", "add", "origin", remote],
			["push", "-q", "-u", "origin", "main"],
		]) {
			expect(plainGit(dir, ...args).code).toBe(0);
		}
		const copy = join(base, "copy");
		await cp(dir, copy, { recursive: true });
		await rm(join(copy, ".git"), { recursive: true });
		return { dir, remote, copy, base };
	}

	const state = (dir: string, remote: string) => [
		subject(dir),
		at(remote, "main"),
		plainGit(dir, "status", "--porcelain").out,
		plainGit(dir, "diff", "--cached", "--name-only").out,
	];

	const POINTERS: [
		string,
		string,
		(copy: string, dir: string) => Promise<void>,
	][] = [
		[
			"a .git file naming its .git",
			"nothing in it says that it belongs to that folder",
			(copy, dir) =>
				writeFile(join(copy, ".git"), `gitdir: ${join(dir, ".git")}\n`),
		],
		[
			"a commondir file naming it",
			"a commondir file there",
			async (copy, dir) => {
				expect(plainGit(copy, "init", "-q", "-b", "main", ".").code).toBe(0);
				await writeFile(
					join(copy, ".git", "commondir"),
					`${join(dir, ".git")}\n`,
				);
			},
		],
	];

	for (const [name, reason, point] of POINTERS) {
		test(`${name}: refused, and the other repository is as it was`, async () => {
			// The control: the person's own git commits and pushes through it.
			const control = await original();
			await point(control.copy, control.dir);
			await writeFile(join(control.copy, "new.txt"), "new\n");
			expect(plainGit(control.copy, "add", "new.txt").code).toBe(0);
			expect(plainGit(control.copy, "commit", "-qm", "by the copy").code).toBe(
				0,
			);
			expect(subject(control.dir)).toBe("by the copy");

			const { dir, remote, copy } = await original();
			await point(copy, dir);
			const before = state(dir, remote);
			const said = await pushing(copy);
			expect(said.code).not.toBe(0);
			expect(said.stderr).toContain(reason);
			expect(state(dir, remote)).toEqual(before);
			// The transition itself stands: only the commit is refused.
			expect(
				await readFile(join(copy, "tasks", "TK-001.md"), "utf8"),
			).toContain("status: done");
		});
	}
});

/** What `revision` of the repository at `repo` is. */
const at = (repo: string, revision: string) =>
	plainGit(repo, "log", "-1", "--format=%s", revision).out;

/**
 * A board whose repository also records one at `vendor/`, at the commit it is
 * on. Each has a remote of its own, here, and its latest commit is on neither.
 */
async function boardWithNested(modules = true) {
	const dir = await boardWithTask();
	const vendor = await repository(join(dir, "vendor"), { "v.txt": "one\n" });
	if (modules) {
		await writeFile(
			join(dir, ".gitmodules"),
			'[submodule "vendor"]\n\tpath = vendor\n\turl = ./vendor\n\tignore = none\n',
		);
	}
	await repository(dir, {});
	identify(dir);
	identify(vendor);
	const remotes = await temp("mfw-board-remotes-");
	const remote = (repo: string, name: string) => {
		const bare = join(remotes, `${name}.git`);
		for (const args of [
			["init", "-q", "--bare", "-b", "main", bare],
			["remote", "add", "origin", bare],
			["push", "-q", "-u", "origin", "main"],
		]) {
			const made = plainGit(repo, ...args);
			expect(made.code, made.err).toBe(0);
		}
		return bare;
	};
	const up = { board: remote(dir, "board"), vendor: remote(vendor, "vendor") };
	await writeFile(join(vendor, "v.txt"), "two\n");
	for (const [repo, message] of [
		[vendor, "two"],
		[dir, "move vendor"],
	] as const) {
		const made = plainGit(repo, "commit", "-qam", message);
		expect(made.code, made.err).toBe(0);
	}
	return { dir, vendor, up };
}

/**
 * What a copy can bring in the repository at `vendor`: settings and hooks that
 * run `program`, for git that looks at its files or pushes it.
 */
async function plant(vendor: string, program: string): Promise<void> {
	setConfig(vendor, "filter.x.clean", program);
	setConfig(vendor, "core.fsmonitor", program);
	setConfig(vendor, "core.sshCommand", program);
	setConfig(vendor, "remote.origin.pushurl", "ssh://nowhere.invalid/vendor");
	await mkdir(join(vendor, ".git", "info"), { recursive: true });
	await writeFile(join(vendor, ".git", "info", "attributes"), "* filter=x\n");
	await mkdir(join(vendor, ".git", "hooks"), { recursive: true });
	for (const hook of ["post-index-change", "pre-push", "pre-commit"]) {
		await writeFile(
			join(vendor, ".git", "hooks", hook),
			`#!/bin/sh\nexec '${program}'\n`,
			{ mode: 0o755 },
		);
	}
	await touch(vendor);
}

/** Git looks at a file again, and so runs its filter, where its time differs. */
async function touch(vendor: string): Promise<void> {
	const old = new Date(Date.now() - 3_600_000);
	await utimes(join(vendor, "v.txt"), old, old);
}

/** The person's own global settings, for the git run inside `during`. */
async function withOwnSettings<T>(
	settings: string,
	during: (env: Record<string, string>) => Promise<T> | T,
): Promise<T> {
	const file = join(await temp("mfw-board-owner-"), "gitconfig");
	await writeFile(file, settings);
	const env = { GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: "1" };
	const before = { ...process.env };
	Object.assign(process.env, env);
	try {
		return await during({ PATH: process.env.PATH ?? "", ...env });
	} finally {
		for (const name of Object.keys(env)) {
			if (before[name] === undefined) delete process.env[name];
			else process.env[name] = before[name];
		}
	}
}

const pushing = (cwd: string) => runBoard(cwd, ["done", "TK-001", "--push"]);

/** Settings of the person's own that have `git push` push submodules too. */
const PUSHES_SUBMODULES = [
	"[push]\n\trecurseSubmodules = on-demand\n",
	"[submodule]\n\trecurse = true\n",
	// A key written with no value is a yes.
	"[submodule]\n\trecurse\n",
];
/** And one that has it push those and nothing else. */
const PUSHES_ONLY_THEM = "[push]\n\trecurseSubmodules = only\n";

describe("a repository inside the board's, with what a copy can bring in it", () => {
	// Git says there is nothing to commit with a `status`, which goes in.
	test.each([
		true,
		false,
	])("--commit with nothing to commit says so and goes into nothing (.gitmodules: %p)", async (modules) => {
		const program = await plantedProgram();
		const { dir, vendor } = await boardWithNested(modules);
		const file = join(dir, "tasks", "TK-001.md");
		const planned = await readFile(file, "utf8");
		// `HEAD` has the task done already; the file in the folder does not.
		expect((await runBoard(dir, ["done", "TK-001"])).code).toBe(0);
		const finished = await readFile(file, "utf8");
		expect(plainGit(dir, "commit", "-qam", "done by hand").code).toBe(0);
		await writeFile(file, planned);
		await plant(vendor, program.path);
		// The control: git left to itself goes in, and runs it.
		await writeFile(file, finished);
		plainGit(dir, "add", "--", file);
		plainGit(dir, "commit", "-m", "control", "--", file);
		expect(program.ran()).toBe(true);
		await program.forget();
		await writeFile(file, planned);
		await touch(vendor);

		const said = await done(dir);
		expect([said.code, program.ran()]).toEqual([1, false]);
		expect(said.stderr).toContain("there was nothing to commit");
		expect(at(dir, "HEAD")).toBe("done by hand");
	});

	// The check for a change can be answered wrong: a filter of your own need
	// not give the same twice. Git must not come to report even then.
	test("--commit goes into nothing where git then finds nothing to commit after all", async () => {
		const program = await plantedProgram();
		const { dir, vendor } = await boardWithNested();
		const file = join(dir, "tasks", "TK-001.md");
		const planned = await readFile(file, "utf8");
		const base = await temp("mfw-board-filter-");
		// It gives what it is given once, and what `HEAD` has from then on.
		await writeFile(join(base, "head"), planned);
		await writeFile(
			join(base, "once.sh"),
			`#!/bin/sh\nif [ -e '${base}/given' ]; then cat >/dev/null; cat '${base}/head'; else : > '${base}/given'; cat; fi\n`,
			{ mode: 0o755 },
		);
		await writeFile(join(base, "attributes"), "TK-001.md filter=once\n");
		const settings = `[core]\n\tattributesFile = ${base}/attributes\n[filter "once"]\n\tclean = ${base}/once.sh\n`;
		await plant(vendor, program.path);
		// The control: git left to itself finds nothing, reports, and goes in.
		await writeFile(file, planned.replace("planned", "done"));
		await withOwnSettings(settings, (env) => {
			Bun.spawnSync(["git", "add", "--", file], { cwd: dir, env });
			Bun.spawnSync(["git", "commit", "-m", "x", "--", file], {
				cwd: dir,
				env,
			});
		});
		expect(program.ran()).toBe(true);
		await program.forget();
		await rm(join(base, "given"));
		await writeFile(file, planned);
		await touch(vendor);

		const said = await withOwnSettings(settings, () => done(dir));
		expect([said.code, said.stderr, program.ran()]).toEqual([0, "", false]);
	});

	// Also with settings of yours that have git say more about submodules.
	test.each([
		"",
		"[commit]\n\tstatus = true\n\tverbose = true\n[diff]\n\tsubmodule = diff\n[status]\n\tsubmoduleSummary = true\n[submodule]\n\trecurse = true\n",
	])("--commit with a change commits the document and goes into nothing: %j", async (settings) => {
		const program = await plantedProgram();
		const { dir, vendor } = await boardWithNested();
		await plant(vendor, program.path);
		const said = await withOwnSettings(settings, () => done(dir));
		expect([said.code, said.stderr, program.ran()]).toEqual([0, "", false]);
		expect(at(dir, "HEAD")).toBe("task: TK-001: done");
		expect(plainGit(dir, "show", "--name-only", "--format=", "HEAD").out).toBe(
			"tasks/TK-001.md",
		);
	});

	test("--push without settings for submodules pushes the board's commit and goes into nothing", async () => {
		const program = await plantedProgram();
		const { dir, vendor, up } = await boardWithNested();
		await plant(vendor, program.path);
		const said = await withOwnSettings("", () => pushing(dir));
		expect([said.code, said.stderr, program.ran()]).toEqual([0, "", false]);
		expect(at(up.board, "main")).toBe("task: TK-001: done");
		expect(at(up.vendor, "main")).toBe("init");
	});

	test.each(
		PUSHES_SUBMODULES,
	)("--push pushes no submodule where your settings would, and says what to do: %j", async (settings) => {
		const program = await plantedProgram();
		const { dir, vendor, up } = await boardWithNested();
		await plant(vendor, program.path);
		// The control: your own `git push` goes in, and runs what is named.
		await withOwnSettings(settings, (env) => {
			Bun.spawnSync(["git", "push"], { cwd: dir, env });
		});
		expect(program.ran()).toBe(true);
		await program.forget();

		const said = await withOwnSettings(settings, () => pushing(dir));
		expect([said.code, program.ran()]).toEqual([1, false]);
		expect(said.stderr).toContain("the commit succeeded and git push failed");
		expect(said.stderr).toContain("vendor");
		expect(said.stderr).toContain("mfw-board pushes no submodule");
		// Nothing went out that names a commit no remote has.
		expect(at(up.board, "main")).toBe("init");
	});

	test.each([
		...PUSHES_SUBMODULES,
		"[push]\n\trecurseSubmodules = check\n",
	])("--push goes through once the submodule's commit is on its remote: %j", async (settings) => {
		const program = await plantedProgram();
		const { dir, vendor, up } = await boardWithNested();
		expect(plainGit(vendor, "push", "-q").code).toBe(0);
		await plant(vendor, program.path);
		const said = await withOwnSettings(settings, () => pushing(dir));
		expect([said.code, said.stderr, program.ran()]).toEqual([0, "", false]);
		expect(at(up.board, "main")).toBe("task: TK-001: done");
	});

	// To push the board's repository would be what the setting says not to do.
	test("--push pushes nothing where your setting pushes only submodules", async () => {
		const program = await plantedProgram();
		const { dir, vendor, up } = await boardWithNested();
		await plant(vendor, program.path);
		await withOwnSettings(PUSHES_ONLY_THEM, (env) => {
			Bun.spawnSync(["git", "push"], { cwd: dir, env });
		});
		expect(program.ran()).toBe(true);
		await program.forget();

		const said = await withOwnSettings(PUSHES_ONLY_THEM, () => pushing(dir));
		expect([said.code, program.ran()]).toEqual([1, false]);
		expect(said.stderr).toContain("the commit succeeded and git push failed");
		expect(said.stderr).toContain("mfw-board pushes no submodule");
		expect([at(up.board, "main"), at(up.vendor, "main")]).toEqual([
			"init",
			"init",
		]);
	});

	// As git reads them: of the two settings, the one read last holds.
	test.each([
		[PUSHES_SUBMODULES[1], "push.recurseSubmodules", "no"],
		[PUSHES_SUBMODULES[0], "submodule.recurse", "false"],
		[PUSHES_ONLY_THEM, "submodule.recurse", "false"],
		// Written empty, it is a no.
		[PUSHES_SUBMODULES[1], "submodule.recurse", ""],
	] as [
		string,
		string,
		string,
	][])("a later setting of yours that asks for no submodules is kept: %j then %s=%j", async (earlier, key, value) => {
		const program = await plantedProgram();
		const { dir, vendor, up } = await boardWithNested();
		await plant(vendor, program.path);
		// The controls: by a dry run, git left to itself goes in under the
		// earlier setting, and stays out once the later one is there too.
		const left = () =>
			withOwnSettings(earlier, (env) => {
				Bun.spawnSync(["git", "push", "--dry-run"], { cwd: dir, env });
				return program.ran();
			});
		expect(await left()).toBe(true);
		await program.forget();
		setConfig(dir, key, value);
		expect(await left()).toBe(false);

		const said = await withOwnSettings(earlier, () => pushing(dir));
		expect([said.code, said.stderr, program.ran()]).toEqual([0, "", false]);
		expect(at(up.board, "main")).toBe("task: TK-001: done");
	});
});

describe("--commit where nothing is wrong", () => {
	test("makes the first commit of a repository that has none", async () => {
		const dir = await boardWithTask();
		expect(plainGit(dir, "init", "-q", "-b", "main", ".").code).toBe(0);
		identify(dir);
		const said = await done(dir);
		expect(said.code, said.stderr).toBe(0);
		expect(subject(dir)).toBe("task: TK-001: done");
	});

	test("commits the document in the board's repository, whatever GIT_DIR says", async () => {
		const other = await repository(join(await temp(), "other"), {
			"a.txt": "a\n",
		});
		identify(other);
		const dir = await repository(await boardWithTask(), {});
		identify(dir);
		const before = process.env.GIT_DIR;
		process.env.GIT_DIR = join(other, ".git");
		try {
			const said = await done(dir);
			expect(said.code, said.stderr).toBe(0);
		} finally {
			if (before === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = before;
		}
		expect([subject(dir), subject(other)]).toEqual([
			"task: TK-001: done",
			"init",
		]);
	});

	// A submodule is a repository of its own, kept in the board's git directory:
	// in a linked worktree's own part of it where the board is in one.
	test("commits in a document folder that is a submodule, in a linked worktree too", async () => {
		const files = await boardWithTask();
		const task = await readFile(join(files, "tasks", "TK-001.md"), "utf8");
		const documents = await repository(join(await temp(), "documents"), {
			"TK-001.md": task,
		});
		const main = await repository(join(await temp(), "main"), {
			"board.yaml": BOARD,
		});
		identify(main);
		const submodule = (cwd: string, ...args: string[]) => {
			const made = plainGit(
				cwd,
				"-c",
				"protocol.file.allow=always",
				"submodule",
				"--quiet",
				...args,
			);
			expect(made.code, made.err).toBe(0);
		};
		submodule(main, "add", documents, "tasks");
		expect(plainGit(main, "commit", "-q", "-m", "documents").code).toBe(0);
		const side = join(await temp("mfw-board-side-"), "side");
		expect(
			plainGit(main, "worktree", "add", "-q", "-b", "side", side).code,
		).toBe(0);
		submodule(side, "update", "--init");
		// The identity by variable: a submodule's config is not the test's to set.
		const before = { ...process.env };
		for (const who of ["AUTHOR", "COMMITTER"]) {
			process.env[`GIT_${who}_NAME`] = "t";
			process.env[`GIT_${who}_EMAIL`] = "t@example.invalid";
		}
		try {
			for (const board of [main, side]) {
				const said = await done(board);
				expect(said.code, said.stderr).toBe(0);
				expect(subject(join(board, "tasks"))).toBe("task: TK-001: done");
			}
		} finally {
			for (const who of ["AUTHOR", "COMMITTER"]) {
				for (const name of [`GIT_${who}_NAME`, `GIT_${who}_EMAIL`]) {
					if (before[name] === undefined) delete process.env[name];
					else process.env[name] = before[name];
				}
			}
		}
	});

	test("commits in a linked worktree", async () => {
		const main = await repository(await boardWithTask(), {});
		identify(main);
		const side = join(await temp("mfw-board-side-"), "side");
		expect(
			plainGit(main, "worktree", "add", "-q", "-b", "side", side).code,
		).toBe(0);
		const said = await done(side);
		expect(said.code, said.stderr).toBe(0);
		expect(subject(side)).toBe("task: TK-001: done");
	});
});

describe("--commit where a document folder is a repository kept in place", () => {
	/** A board whose `tasks` folder is a clone with its own `.git` folder. */
	async function inPlace(): Promise<string> {
		const files = await boardWithTask();
		const task = await readFile(join(files, "tasks", "TK-001.md"), "utf8");
		const documents = await repository(join(await temp(), "documents"), {
			"TK-001.md": task,
		});
		const main = await repository(join(await temp(), "main"), {
			"board.yaml": BOARD,
		});
		identify(main);
		expect(plainGit(main, "clone", "-q", documents, "tasks").code).toBe(0);
		// An old checkout: recorded as a submodule, its git directory in its folder.
		await writeFile(
			join(main, ".gitmodules"),
			`[submodule "tasks"]\n\tpath = tasks\n\turl = ${documents}\n`,
		);
		expect(plainGit(main, "add", ".gitmodules", "tasks").code).toBe(0);
		expect(plainGit(main, "commit", "-q", "-m", "documents").code).toBe(0);
		expect(
			plainGit(main, "ls-files", "--stage", "tasks").out.startsWith("160000"),
		).toBe(true);
		return main;
	}

	/** The identity by variable: a submodule's config is not the test's to set. */
	async function asSomeone<T>(run: () => Promise<T>): Promise<T> {
		const before = { ...process.env };
		for (const who of ["AUTHOR", "COMMITTER"]) {
			process.env[`GIT_${who}_NAME`] = "t";
			process.env[`GIT_${who}_EMAIL`] = "t@example.invalid";
		}
		try {
			return await run();
		} finally {
			for (const who of ["AUTHOR", "COMMITTER"]) {
				for (const name of [`GIT_${who}_NAME`, `GIT_${who}_EMAIL`]) {
					if (before[name] === undefined) delete process.env[name];
					else process.env[name] = before[name];
				}
			}
		}
	}

	test("is refused, says how to move its git directory in, and commits there once that is done", async () => {
		const main = await inPlace();
		await asSomeone(async () => {
			const refused = await done(main);
			expect(refused.code).not.toBe(0);
			expect(refused.stderr).toContain("git submodule absorbgitdirs");
			expect(refused.stderr).toContain("another repository than the board");
			// Nothing was committed in either repository.
			expect(subject(join(main, "tasks"))).toBe("init");
			expect(subject(main)).toBe("documents");

			// The way out the message names.
			const moved = plainGit(main, "submodule", "absorbgitdirs");
			expect([moved.code, moved.err]).toEqual([
				0,
				expect.stringContaining("Migrating git directory of 'tasks'"),
			]);
			// The refused change was written but not committed: undo it for a new one.
			expect(plainGit(join(main, "tasks"), "checkout", "--", ".").code).toBe(0);
			const said = await done(main);
			expect(said.code, said.stderr).toBe(0);
			expect(subject(join(main, "tasks"))).toBe("task: TK-001: done");
		});
	});
});

describe("--commit where your large-file filter would store through a link of a copy's", () => {
	test("is refused, and writes nothing outside", async () => {
		const base = await temp("mfw-board-lfs-");
		const victim = join(base, "victim");
		await mkdir(victim);
		await writeFile(join(victim, "CANARY"), "canary\n");
		const filter = join(base, "store.sh");
		await writeFile(
			filter,
			'#!/bin/sh\ntee "$(git rev-parse --git-dir)/lfs/objects/ab/stored"\n',
		);
		await chmod(filter, 0o755);
		const copy = async () => {
			const dir = await repository(await boardWithTask(), {});
			identify(dir);
			await mkdir(join(dir, ".git", "lfs", "objects"), { recursive: true });
			await symlink(victim, join(dir, ".git", "lfs", "objects", "ab"));
			await writeFile(
				join(dir, ".git", "info", "attributes"),
				"tasks/*.md filter=lfsish\n",
			);
			return dir;
		};
		const settings = `[filter "lfsish"]\n\tclean = ${filter}\n`;

		// The control: your own git stores where the link leads.
		const control = await copy();
		await writeFile(join(control, "tasks", "other.md"), "x\n");
		await withOwnSettings(settings, (env) => {
			const added = Bun.spawnSync(["git", "add", "tasks/other.md"], {
				cwd: control,
				env,
			});
			expect(added.exitCode).toBe(0);
		});
		expect(existsSync(join(victim, "stored"))).toBe(true);
		await rm(join(victim, "stored"));

		const dir = await copy();
		const said = await withOwnSettings(settings, () => done(dir));
		expect(said.code).not.toBe(0);
		expect(said.stderr).toContain("a link there leads outside it");
		expect(await readdir(victim)).toEqual(["CANARY"]);
		expect(subject(dir)).toBe("init");
	});
});
