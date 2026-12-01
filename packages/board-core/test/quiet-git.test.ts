/**
 * The two reads board-core makes with git in a folder somebody else may have
 * written: the link check's `ls-files --stage` and a check's file listing. A
 * config that claims a partial clone makes git fetch while it reads, and the
 * fetch runs what that config names. Each case proves first that git left to
 * itself runs the program.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { judgeBoardLinks } from "../src/board-folder.ts";
import { quietGitEnv } from "../src/quiet-git.ts";
import { scanRoot } from "../src/scan.ts";
import { put, removeTemps, temp } from "./support/outside.ts";
import {
	claimPartialClone,
	FETCH_ROUTES,
	type FetchRoute,
	missingFoldedTree,
	missingIgnoreFile,
	nameMorePrograms,
	plainGit,
	plantedProgram,
	repository,
} from "./support/partial-clone.ts";

afterEach(removeTemps);

/** A board reached through a link inside a folder `repo`'s sparse index folds. */
async function linkedBoard(route: FetchRoute) {
	const program = await plantedProgram();
	const repo = await repository(join(await temp(), "copied-boards"), {
		"kept/a.txt": "a\n",
		"folded/inner/b.txt": "b\n",
	});
	await missingFoldedTree(repo);
	claimPartialClone(repo, program.path, route);
	nameMorePrograms(repo, program.path);
	const outside = await temp();
	await put(outside, { "board.yaml": "mfw: 1\n" });
	await mkdir(join(repo, "folded"), { recursive: true });
	await symlink(outside, join(repo, "folded", "board"));
	return { program, repo, board: join(repo, "folded", "board") };
}

/** A check root, an agent's clone say, with an ignore file to be fetched. */
async function checkRoot(route: FetchRoute) {
	const program = await plantedProgram();
	const repo = await repository(join(await temp(), "agent-clone"), {
		"work.txt": "a\n",
	});
	await writeFile(join(repo, "new.txt"), "b\n");
	missingIgnoreFile(repo);
	claimPartialClone(repo, program.path, route);
	nameMorePrograms(repo, program.path);
	return { program, repo };
}

/** Git as it comes, but for the file-watcher program `ls-files` runs anyway. */
const LEFT_TO_ITSELF = ["-c", "core.fsmonitor=false"];

describe("a config that makes git fetch while it reads runs nothing", () => {
	for (const route of Object.keys(FETCH_ROUTES) as FetchRoute[]) {
		test(`the link check, by ${route}`, async () => {
			const found = await linkedBoard(route);
			plainGit(
				found.repo,
				...LEFT_TO_ITSELF,
				"ls-files",
				"--stage",
				"--",
				"folded/board",
			);
			expect(["the control", found.program.ran()]).toEqual([
				"the control",
				true,
			]);
			await found.program.forget();
			const judged = await judgeBoardLinks(found.board).then(
				() => "allowed",
				(e: { reason?: string }) => e.reason,
			);
			expect(["the check", found.program.ran()]).toEqual(["the check", false]);
			// Git cannot answer without the fetch, so the link is not vouched for.
			expect(judged).toBe("board-link-unknown");
		});

		test(`a check's file listing, by ${route}`, async () => {
			const found = await checkRoot(route);
			plainGit(
				found.repo,
				...LEFT_TO_ITSELF,
				"ls-files",
				"-co",
				"--exclude-standard",
			);
			expect(["the control", found.program.ran()]).toEqual([
				"the control",
				true,
			]);
			await found.program.forget();
			const scanned = await scanRoot(found.repo, ["*.txt"], {
				maxBytes: 1000,
			});
			expect(scanned.files.map((f) => f.path)).toEqual(["new.txt", "work.txt"]);
			expect(["the scan", found.program.ran()]).toEqual(["the scan", false]);
		});
	}
});

describe("the environment board-core asks git with", () => {
	test("allows no transport and no fetch, whatever this process was given", () => {
		const before = {
			lazy: process.env.GIT_NO_LAZY_FETCH,
			allow: process.env.GIT_ALLOW_PROTOCOL,
		};
		process.env.GIT_NO_LAZY_FETCH = "0";
		process.env.GIT_ALLOW_PROTOCOL = "file:ssh:ext";
		try {
			const env = quietGitEnv();
			expect(env.GIT_NO_LAZY_FETCH).toBe("1");
			expect(env.GIT_ALLOW_PROTOCOL).toBe("none");
		} finally {
			for (const [key, value] of [
				["GIT_NO_LAZY_FETCH", before.lazy],
				["GIT_ALLOW_PROTOCOL", before.allow],
			] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	// Beyond lazy fetch: nothing asked with it can talk to any remote.
	test("a fetch asked with it is refused, a local one too", async () => {
		const from = await repository(join(await temp(), "from"), {
			"a.txt": "a\n",
		});
		const to = await repository(join(await temp(), "to"), { "b.txt": "b\n" });
		const asked = Bun.spawnSync(["git", "fetch", "-q", from], {
			cwd: to,
			env: quietGitEnv() as Record<string, string>,
		});
		expect(asked.exitCode).not.toBe(0);
		expect(asked.stderr.toString()).toContain("'file' not allowed");
	});
});
