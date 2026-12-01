/**
 * No git the daemon starts talks to anything unless that call has to. A config
 * that claims a partial clone makes git fetch a missing object while it reads,
 * and the fetch runs what the config names. The daemon's runner refuses such a
 * config; these reach git where that audit does not stand: the environments
 * themselves, and a seed.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import {
	claimPartialClone,
	plainGit,
	plantedProgram,
	repository,
} from "../../board-core/test/support/partial-clone.ts";
import { git, hostGitEnv } from "../src/git.ts";
import { ensureLandingRepo, landingGit } from "../src/host-git/landing.ts";
import { HostGit } from "../src/host-git/runner.ts";
import { rebaseQuarantineInScratch } from "../src/run-workspace/rebase-clone.ts";
import { seedWorkspace } from "../src/run-workspace/seed.ts";
import { recordingGit } from "./support/recording-git.ts";

afterEach(removeTemps);

/** A repository claiming a partial clone, with the blob of `a.txt` gone. */
async function missingBlob() {
	const program = await plantedProgram();
	const repo = await repository(join(await temp(), "primary"), {
		"a.txt": "tracked\n",
		"b.txt": "also\n",
	});
	const blob = plainGit(repo, "rev-parse", "HEAD:a.txt").out;
	const head = plainGit(repo, "rev-parse", "HEAD").out;
	await rm(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
	claimPartialClone(repo, program.path, "the remote's upload-pack program");
	// The control: git left to itself fetches the blob, and runs the program.
	plainGit(repo, "cat-file", "-p", blob);
	if (!program.ran()) throw new Error("the control: nothing was fetched");
	await program.forget();
	return { program, repo, blob, head };
}

const host = async () => {
	const root = join(await temp(), "workspaces");
	await mkdir(root);
	return new HostGit({ workspaceRoot: root });
};

describe("a host git environment fetches nothing", () => {
	test("the runner's and HostGit's each stop the fetch", async () => {
		const found = await missingBlob();
		for (const [what, env] of [
			["the runner's", hostGitEnv()],
			["HostGit's", (await host()).env()],
		] as const) {
			const r = Bun.spawnSync(["git", "cat-file", "-p", found.blob], {
				cwd: found.repo,
				env,
			});
			expect([what, r.exitCode === 0, found.program.ran()]).toEqual([
				what,
				false,
				false,
			]);
		}
	});

	test("what the daemon was given does not widen them", async () => {
		const before = process.env.GIT_ALLOW_PROTOCOL;
		process.env.GIT_ALLOW_PROTOCOL = "file:ssh:ext";
		try {
			expect(hostGitEnv().GIT_ALLOW_PROTOCOL).toBe("none");
			expect(hostGitEnv().GIT_NO_LAZY_FETCH).toBe("1");
		} finally {
			if (before === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
			else process.env.GIT_ALLOW_PROTOCOL = before;
		}
	});

	test("HostGit allows the one transport a call is made for", async () => {
		const g = await host();
		for (const [opts, allowed] of [
			[{}, "none"],
			[{ allowFile: true }, "file"],
			[{ allowProtocol: "https" }, "https"],
			[{ allowProtocol: "ssh" }, "ssh"],
		] as const) {
			const env = g.env(opts);
			expect([env.GIT_ALLOW_PROTOCOL, env.GIT_NO_LAZY_FETCH]).toEqual([
				allowed,
				"1",
			]);
		}
	});

	test("the audited runner refuses the repository before git runs", async () => {
		const found = await missingBlob();
		const r = await git(["cat-file", "-p", found.blob], found.repo);
		expect(r.exitCode).toBe(128);
		expect(r.stderr).toContain("extensions.partialclone");
		expect(found.program.ran()).toBe(false);
	});

	// No config stands between these and a transport: the restriction does.
	test("the landing repository's git reaches no other repository", async () => {
		const other = await repository(join(await temp(), "other"), {
			"a.txt": "a\n",
		});
		// The control: the same question with nothing in the way is answered.
		expect(plainGit(other, "ls-remote", other).code).toBe(0);
		const landing = await ensureLandingRepo(
			await repository(join(await temp(), "project"), { "b.txt": "b\n" }),
			join(await temp(), "landing"),
		);
		const r = await landingGit(landing, ["ls-remote", other]);
		expect(r.exitCode).not.toBe(0);
		expect(r.stderr).toContain("transport 'file' not allowed");
	});

	test("each HostGit call may use a local source only where it is made for one", async () => {
		const stub = await recordingGit(await temp());
		const scratch = await temp("mfw-scratch-");
		const g = new HostGit({
			workspaceRoot: join(await temp(), "workspaces"),
			ownedRoots: [scratch],
			gitBin: stub.path,
		});
		const work = await repository(join(await temp(), "work"), {
			"a.txt": "a\n",
		});
		const source = join(scratch, "source.git");
		expect(plainGit(work, "clone", "-q", "--bare", work, source).code).toBe(0);
		expect(
			plainGit(work, "push", "-q", source, "main:refs/heads/mfw/r1").code,
		).toBe(0);
		const target = join(scratch, "target.git");
		await g.runOk(["init", "--bare", "--quiet", "--", target], {
			cwd: scratch,
		});
		const at = { cwd: target, repo: target };
		await g.run(["rev-parse", "--git-dir"], at);
		await g.records(
			["for-each-ref", "--format=%(refname)%00"],
			at,
			{ maxRecords: 10 },
			() => {},
		);
		const fetch = [
			"fetch",
			"--",
			source,
			"+refs/heads/mfw/r1:refs/mfw/run/head",
		];
		const refused = await g.run(fetch, at);
		expect(refused.exitCode).not.toBe(0);
		expect(refused.stderr).toContain("transport 'file' not allowed");
		const local = await stub.calls();
		expect(local.length).toBe(4);
		for (const call of local) {
			expect([
				call.args,
				call.protocols,
				call.args.includes("protocol.file.allow=always"),
			]).toEqual([call.args, "none", false]);
		}
		expect((await g.run(fetch, { ...at, allowFile: true })).exitCode).toBe(0);
		const made = (await stub.calls()).at(-1);
		expect([
			made?.protocols,
			made?.args.includes("protocol.file.allow=always"),
		]).toEqual(["file", true]);
	});

	test("of a rebase's steps only the fetches may use a local source", async () => {
		const stub = await recordingGit(await temp());
		const primary = await repository(join(await temp(), "primary"), {
			"a.txt": "one\n",
			"board.md": "base\n",
		});
		const base = plainGit(primary, "rev-parse", "HEAD").out;
		const commit = async (files: Record<string, string>, message: string) => {
			for (const [name, body] of Object.entries(files)) {
				await writeFile(join(primary, name), body);
			}
			expect(plainGit(primary, "add", "-A").code).toBe(0);
			expect(plainGit(primary, "commit", "-q", "-m", message).code).toBe(0);
			return plainGit(primary, "rev-parse", "HEAD").out;
		};
		// A conflict in a protected path, so that the rebase takes every step.
		expect(plainGit(primary, "checkout", "-q", "--detach", base).code).toBe(0);
		const tip = await commit(
			{ "board.md": "from the run\n", "work.txt": "work\n" },
			"run",
		);
		expect(
			plainGit(primary, "update-ref", "refs/mfw/quarantine/r1", tip).code,
		).toBe(0);
		expect(plainGit(primary, "checkout", "-q", "main").code).toBe(0);
		const onto = await commit({ "board.md": "from main\n" }, "main");
		const home = await temp("mfw-home-");
		const result = await rebaseQuarantineInScratch(
			{
				workspaceRoot: join(home, "workspaces"),
				scratchRoot: join(home, "scratch"),
				primaryRoot: primary,
				gitBin: stub.path,
			},
			{
				runId: "r1",
				targetBranch: "main",
				onto,
				isFirewalled: (path) => path === "board.md",
			},
		);
		expect(result).toMatchObject({ ok: true });
		const subcommand = (args: string[]) =>
			args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c") as string;
		const calls = (await stub.calls()).map((call) => ({
			...call,
			step: subcommand(call.args),
		}));
		// The steps this must have looked at; the fetches are the ones allowed.
		for (const step of ["init", "fetch", "checkout", "rebase", "rev-parse"]) {
			expect(calls.map((c) => c.step)).toContain(step);
		}
		for (const { step, protocols, args } of calls) {
			const fetches = step === "fetch";
			expect([
				step,
				protocols,
				args.includes("protocol.file.allow=always"),
			]).toEqual([step, fetches ? "file" : "none", fetches]);
		}
	});

	// The deployment smoke makes disposable projects with git of its own, in
	// environments that are not the server's, and no test can start it.
	test("each git the deployment smoke starts is told it has no transport", async () => {
		const source = await readFile(
			join(import.meta.dir, "../src/deployment-smoke.ts"),
			"utf8",
		);
		const starts = source.match(/\["git",/g) ?? [];
		const environments =
			source.match(/\{[^{}]*GIT_TERMINAL_PROMPT[^{}]*\}/g) ?? [];
		expect(starts.length).toBeGreaterThan(0);
		expect(environments).toHaveLength(starts.length);
		for (const env of environments) {
			expect(env).toContain("...NO_TRANSPORT_ENV,");
		}
	});

	// A seed reads the primary without the audit: it packs the commit's objects.
	test("a seed from such a primary fails and runs nothing", async () => {
		const found = await missingBlob();
		const workspaces = join(await temp(), "workspaces");
		await expect(
			seedWorkspace({
				primaryRoot: found.repo,
				workspaceRoot: workspaces,
				runId: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
				baseSha: found.head,
			}),
		).rejects.toMatchObject({ code: "seed_failed" });
		expect(found.program.ran()).toBe(false);
	});
});
