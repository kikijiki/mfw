/**
 * The board folder named with `--config` or `MFW_BOARD`: the path is the
 * person's, but a link on the way may be a repository's. The board CLI judges
 * it as the server does.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import {
	put,
	removeTemps,
	snapshot,
	temp,
	victim,
} from "../../board-core/test/support/outside.ts";
import { ambientEnv, runBoard } from "./support/board-run.ts";
import { BOARD_YAML, doc, git, gitRepo } from "./support/boards.ts";

afterEach(removeTemps);

/** Somebody else's board, canary included. */
const theirs = () =>
	victim({
		"board.yaml": BOARD_YAML,
		"tasks/TK-1-theirs/task.md": doc("TK-1", "THEIRS"),
	});

const USES = [
	["list"],
	["show", "TK-1"],
	["update", "TK-1", "title=OVERWRITTEN"],
	["create", "title=planted"],
	["delete", "TK-1"],
	["claim", "TK-1", "--run", "r1"],
];

/** Every command, named by flag and by variable: each refuses and prints nothing of theirs. */
async function refusedEveryWay(cwd: string, config: string): Promise<void> {
	for (const args of USES) {
		for (const run of [
			() => runBoard(cwd, ["--config", config, ...args]),
			() =>
				runBoard(cwd, args, { env: { ...ambientEnv(), MFW_BOARD: config } }),
		]) {
			const r = await run();
			expect([args[0], r.code]).toEqual([args[0], 3]);
			expect(`${r.stdout}${r.stderr}`).not.toContain("THEIRS");
			expect(r.stderr).toContain("committed in a repository");
		}
	}
}

describe("a committed link used as the board folder", () => {
	test("--config and MFW_BOARD refuse it: nothing is read or changed outside", async () => {
		const other = await theirs();
		const repo = await gitRepo();
		await symlink(other.dir, join(repo, "docs"));
		git(repo, "add", "docs");
		git(repo, "commit", "-qm", "link");
		await refusedEveryWay(repo, "docs/board.yaml");
		await refusedEveryWay(repo, join(repo, "docs", "board.yaml"));
		expect(await snapshot(other.dir)).toBe(other.before);
		expect(existsSync(join(other.dir, ".board"))).toBe(false);
	});

	test("so is one deeper down, or only reached through your own link", async () => {
		const other = await theirs();
		const boards = await gitRepo();
		await mkdir(join(boards, "projects"));
		await symlink(other.dir, join(boards, "projects", "app"));
		git(boards, "add", "projects/app");
		git(boards, "commit", "-qm", "link");
		// Your own link into that repository does not make its link yours.
		const home = await temp("mfw-home-links-");
		await symlink(join(boards, "projects"), join(home, "mine"));
		await refusedEveryWay(home, "mine/app/board.yaml");
		await refusedEveryWay(boards, "projects/app/board.yaml");
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a link git cannot vouch for, in a broken repository, is refused", async () => {
		const other = await theirs();
		const broken = await temp("mfw-broken-");
		await mkdir(join(broken, ".git"));
		await symlink(other.dir, join(broken, "docs"));
		const r = await runBoard(broken, ["--config", "docs/board.yaml", "list"]);
		expect(r.code).toBe(3);
		expect(r.stderr).toContain("git could not say");
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a variable that points git at another repository changes nothing", async () => {
		const other = await theirs();
		const repo = await gitRepo();
		await symlink(other.dir, join(repo, "docs"));
		git(repo, "add", "docs");
		git(repo, "commit", "-qm", "link");
		// Its index carries no such link: asked there, git would call the link yours.
		const elsewhere = await gitRepo();
		const before = process.env.GIT_DIR;
		process.env.GIT_DIR = join(elsewhere, ".git");
		try {
			await refusedEveryWay(repo, "docs/board.yaml");
		} finally {
			if (before === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = before;
		}
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("judging it runs nothing the repository's git config names", async () => {
		const other = await theirs();
		const repo = await gitRepo();
		const marker = join(await temp("mfw-marker-"), "ran");
		await symlink(other.dir, join(repo, "docs"));
		git(repo, "add", "docs");
		git(repo, "commit", "-qm", "link");
		git(repo, "config", "core.fsmonitor", `touch ${marker}`);
		const r = await runBoard(repo, ["--config", "docs/board.yaml", "list"]);
		expect(r.code).toBe(3);
		expect(existsSync(marker)).toBe(false);
	});
});

describe("links that are yours keep working", () => {
	async function myBoard(): Promise<string> {
		const boards = await gitRepo();
		await put(boards, {
			"projects/app/board.yaml": BOARD_YAML,
			"projects/app/tasks/TK-1-mine/task.md": doc("TK-1", "MINE"),
		});
		git(boards, "add", "-A");
		git(boards, "commit", "-qm", "boards");
		return join(boards, "projects", "app");
	}

	test("an untracked link to a board, in no repository or in your code repository", async () => {
		const board = await myBoard();
		const loose = await temp("mfw-loose-");
		const code = await gitRepo();
		for (const holder of [loose, code]) {
			await symlink(board, join(holder, "_board"));
			const r = await runBoard(holder, [
				"--config",
				"_board/board.yaml",
				"list",
			]);
			expect([r.code, r.stderr]).toEqual([0, ""]);
			expect(r.stdout).toContain("TK-1");
		}
	});

	test("your own link in place of a folder the repository has files in", async () => {
		const board = await myBoard();
		const code = await gitRepo();
		await put(code, { "docs/notes.md": "# notes\n" });
		git(code, "add", "-A");
		git(code, "commit", "-qm", "docs");
		await rm(join(code, "docs"), { recursive: true });
		await symlink(board, join(code, "docs"));
		const r = await runBoard(code, ["--config", "docs/board.yaml", "list"]);
		expect([r.code, r.stderr]).toEqual([0, ""]);
	});

	test("a committed link that stays inside its repository", async () => {
		const repo = await gitRepo();
		await put(repo, {
			"planning/board.yaml": BOARD_YAML,
			"planning/tasks/TK-1-mine/task.md": doc("TK-1", "MINE"),
		});
		await symlink("planning", join(repo, "board"));
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "board");
		const r = await runBoard(repo, ["--config", "board/board.yaml", "list"]);
		expect([r.code, r.stderr]).toEqual([0, ""]);
		expect(r.stdout).toContain("TK-1");
	});

	test("a tracked _repo link beside the board is not on the board's path", async () => {
		const board = await myBoard();
		const code = await gitRepo();
		await symlink(code, join(board, "_repo"));
		git(board, "add", "_repo");
		git(board, "commit", "-qm", "link");
		const r = await runBoard(code, [
			"--config",
			join(board, "board.yaml"),
			"list",
		]);
		expect([r.code, r.stderr]).toEqual([0, ""]);
	});
});
