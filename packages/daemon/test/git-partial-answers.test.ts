/**
 * Git can end well and still report an error, and what it printed may then be
 * part of the answer. A read that backs a decision does not take it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import {
	plainGit,
	repository,
} from "../../board-core/test/support/partial-clone.ts";
import { git, gitComplete, gitRaw } from "../src/git.ts";
import { HostGit } from "../src/host-git/runner.ts";

afterEach(removeTemps);

const SAID = "error: could not read part of it";

/** A program that prints some of an answer, reports an error, and ends well. */
async function noisy(print = "echo part"): Promise<string> {
	const path = join(await temp(), "noisy.sh");
	await writeFile(path, `#!/bin/sh\n${print}\necho '${SAID}' >&2\n`);
	await chmod(path, 0o755);
	return path;
}

describe("an answer git reported an error beside", () => {
	test("is not one the runner's reads take", async () => {
		const root = await repository(join(await temp(), "repo"), {
			"a.txt": "a\n",
		});
		await writeFile(join(root, "a.txt"), "changed\n");
		// Git hands its output over to this, and ends as this does.
		const env = { GIT_EXTERNAL_DIFF: await noisy() };
		const plain = await git(["diff"], root, { env });
		expect([plain.exitCode, plain.stdout, plain.stderr]).toEqual([
			0,
			"part",
			SAID,
		]);
		expect((await gitRaw(["diff"], root, { env })).ok).toBe(false);
		await expect(gitComplete(["diff"], root, { env })).rejects.toThrow(SAID);
	});

	test("is not one HostGit's listings take", async () => {
		const scratch = await temp("mfw-scratch-");
		const repo = join(scratch, "repo.git");
		expect(plainGit(scratch, "init", "-q", "--bare", repo).code).toBe(0);
		const standIn = async (print?: string) =>
			new HostGit({
				workspaceRoot: join(await temp(), "workspaces"),
				ownedRoots: [scratch],
				gitBin: await noisy(print),
			});
		const host = await standIn();
		const at = { cwd: repo, repo };
		const plain = await host.run(["for-each-ref"], at);
		expect([plain.exitCode, plain.stdout, plain.stderr]).toEqual([
			0,
			"part",
			SAID,
		]);
		await expect(host.runOk(["for-each-ref"], at)).rejects.toThrow(SAID);
		await expect(
			(await standIn("printf 'part\\000'")).records(
				["for-each-ref"],
				at,
				{ maxRecords: 10 },
				() => {},
			),
		).rejects.toThrow(SAID);
	});
});
