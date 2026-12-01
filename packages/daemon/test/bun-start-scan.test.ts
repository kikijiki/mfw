// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the samples are source text for the scan
/**
 * Bun reads `.env` and `bunfig.toml` from its start folder (core's
 * `bun-start.ts`), and git runs programs a repository's config names. This
 * fails on a new start of bun without the flags, in shipped code, in the
 * documented commands and in the packaged services, and on a git call in the
 * board tool or its library that does not start with `QUIET_GIT` or is not
 * given `quietGitEnv()`. (The server's own git calls have
 * `host-git-callsites.test.ts`.)
 *
 * A start that cannot take a folder's settings, or must read them, is listed
 * below with the reason and how many the file holds. Add the flags rather than
 * a line here.
 *
 * What it misses: it reads text. A command put together by `push`, held under
 * a name that does not say bun or git, or built in another file goes unseen,
 * as does an object's `command` written as a variable of another name
 * (`{ command, args }`) or set on it later;
 * so does `bun` reached through a script's own first line or through another
 * program (`bunx`, a package script); a shell command is seen only at the start
 * of a line or after `;`, `&&`, `|` or `exec`; and it does not look at the
 * folder a flagged command starts in. `tools/` is not scanned: developer
 * scripts, run from mfw's own checkout on folders they make.
 */

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { NO_IMPLICIT_BARE, QUIET_GIT } from "@mfw/board-core";
import { BUN_NO_AUTOLOAD } from "../../core/src/bun-start.ts";
import { HOST_GIT_OVERRIDES } from "../src/host-git/environment.ts";
import { LANDING_OVERRIDES } from "../src/host-git/landing.ts";
import { HostGit } from "../src/host-git/runner.ts";
import {
	type Start,
	unflaggedBunStarts,
	unprotectedGitStarts,
	unquietGitStarts,
} from "./support/command-starts.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const SHEBANG = `#!/usr/bin/env -S bun ${BUN_NO_AUTOLOAD.join(" ")}`;

type Listed = Record<string, { count: number; why: string }>;

const BUN_LISTED: Listed = {
	"apps/start/src/features/settings/ProjectConfig.tsx": {
		count: 1,
		why: "an example of a check command, shown in a form",
	},
	"packages/daemon/src/agents/adapter.ts": {
		count: 5,
		why: "bridge commands as written: `hostArgv` (here) and `remoteBridgeArgv` (a remote box) add the flags before anything runs them, each with a canary test",
	},
	"packages/daemon/src/containment/dev-env-build.ts": {
		count: 1,
		why: "the names of the tools a sandbox needs, not a command",
	},
	"packages/daemon/src/containment/probe-run.ts": {
		count: 1,
		why: "`probeBunArgs()` is `--cwd=/` and both flags",
	},
	"packages/daemon/src/deploy-mfw.ts": {
		count: 2,
		why: "installs and builds mfw's own checkout: running its code is the job",
	},
	"packages/daemon/src/doctor/run.ts": {
		count: 2,
		why: "advice printed to the owner",
	},
	"packages/daemon/src/run-workspace/wip-helper-install.ts": {
		count: 2,
		why: "bun is an argument of an `sh -c` script, which passes it the flags",
	},
	"packages/daemon/src/runpod-runtime.ts": {
		count: 1,
		why: "`bun --version` while a pod's image is set up, before any repository",
	},
	"packages/daemon/src/triggers/script-action.ts": {
		count: 2,
		why: "installs a sealed checkout of the commit the owner armed, whose bunfig.toml and .npmrc the pin holds; the other is its failure message",
	},
	"packages/daemon/src/verify-runpod-live.ts": {
		count: 1,
		why: "`bun --version` asked of a pod",
	},
};

const GIT_LISTED: Listed = {
	"packages/board/src/git.ts": {
		count: 1,
		why: "the person's own add, commit and push of their board, asked for with --commit or --push: their hooks are meant to run, and may fetch",
	},
};

/**
 * Git commands with no protection against a folder made to look like a
 * repository. Each is one that does not run on this host, or is not a command.
 */
const UNPROTECTED_GIT_LISTED: Listed = {
	"packages/daemon/src/deploy-mfw.ts": {
		count: 4,
		why: "its default runner hands every git command to `hostGitCommand`, which adds the protection and names the repository",
	},
	"packages/daemon/src/host-git/fetch.ts": {
		count: 1,
		why: "the bundle command the helper runs inside the agent's own sandbox",
	},
	"packages/daemon/src/run-workspace/wip-helper.ts": {
		count: 1,
		why: "runs inside the agent's own sandbox, over its own clone",
	},
	"packages/daemon/src/containment/agent-launch.ts": {
		count: 1,
		why: "the names of the tools a sandbox needs, not a command",
	},
	"packages/daemon/src/containment/exec-pin.ts": {
		count: 1,
		why: "a list of tool names, not a command",
	},
	"packages/daemon/src/containment/role-profiles.ts": {
		count: 1,
		why: "a list of tool names, not a command",
	},
};

async function sources(patterns: readonly string[]): Promise<string[]> {
	const found: string[] = [];
	for (const pattern of patterns) {
		for await (const path of new Bun.Glob(pattern).scan({ cwd: ROOT })) {
			if (path.includes("node_modules") || /\.test\.tsx?$/.test(path)) continue;
			found.push(path);
		}
	}
	return found.sort();
}

const read = (path: string) => readFile(join(ROOT, path), "utf8");

async function unlisted(
	files: readonly string[],
	find: (source: string) => Start[],
	listed: Listed,
): Promise<string[]> {
	const problems: string[] = [];
	for (const file of files) {
		const found = find(await read(file));
		const allowed = listed[file]?.count ?? 0;
		if (found.length !== allowed) {
			problems.push(
				`${file}: ${found.length} unguarded start(s), ${allowed} listed: ${found.map((s) => `line ${s.line} ${s.what}`).join("; ")}`,
			);
		}
	}
	for (const file of Object.keys(listed)) {
		if (!files.includes(file)) problems.push(`${file}: listed but not scanned`);
	}
	return problems;
}

describe("every start of bun in shipped code carries the flags", () => {
	test("arrays, spawn calls and shell text", async () => {
		const files = await sources([
			"packages/*/src/**/*.{ts,tsx}",
			"apps/start/src/**/*.{ts,tsx}",
		]);
		expect(files.length).toBeGreaterThan(300);
		expect(await unlisted(files, unflaggedBunStarts, BUN_LISTED)).toEqual([]);
	});

	test("every script's first line that names bun", async () => {
		const wrong: string[] = [];
		let seen = 0;
		for (const file of await sources(["packages/*/src/**/*.{ts,tsx,sh}"])) {
			const first = (await read(file)).split("\n", 1)[0] ?? "";
			if (!first.startsWith("#!") || !/\bbun\b/.test(first)) continue;
			seen++;
			if (first !== SHEBANG) wrong.push(`${file}: ${first}`);
		}
		expect(wrong).toEqual([]);
		expect(seen).toBeGreaterThanOrEqual(2);
	});

	test("the packaged services and the app's start script", async () => {
		const flags = BUN_NO_AUTOLOAD.join(" ");
		const runs: string[] = [];
		for (const file of [
			"packaging/mfw-server.service",
			"packaging/mfw.home-manager.nix",
			"apps/start/package.json",
		]) {
			for (const line of (await read(file)).split("\n")) {
				// What starts the server: bun, then the built entry.
				if (/\bbun\b.*(?:index\.mjs|\$\{out\})/.test(line)) {
					if (
						!line.trimStart().startsWith("#") ||
						line.includes("ExecStart=")
					) {
						runs.push(`${file}: ${line.trim()}`);
					}
				}
			}
		}
		expect(runs.length).toBeGreaterThanOrEqual(3);
		expect(runs.filter((r) => !r.includes(flags))).toEqual([]);
	});

	test("every command the docs give for running mfw's own files", async () => {
		const flags = BUN_NO_AUTOLOAD.join(" ");
		const plain: string[] = [];
		const docs = await sources([
			"README.md",
			"docs/**/*.md",
			"packages/*/README.md",
			"packages/board/skill/*.md",
		]);
		expect(docs.length).toBeGreaterThan(5);
		for (const file of docs) {
			for (const [at, line] of (await read(file)).split("\n").entries()) {
				const spoken = line.replaceAll('", "', " ").replaceAll('["', "");
				const names =
					/\bbun\b[^`]*(?:packages\/(?:board|cli|mcp)\/src\/|[\s/](?:cli|main)\.ts\b)/;
				if (names.test(spoken) && !spoken.includes(flags)) {
					plain.push(`${file}:${at + 1}: ${line.trim()}`);
				}
			}
		}
		expect(plain).toEqual([]);
	});
});

describe("no git takes a folder that ordinary files make a repository", () => {
	test("every git command in shipped code carries the protection", async () => {
		const files = await sources([
			"packages/*/src/**/*.{ts,tsx}",
			"apps/start/src/**/*.{ts,tsx}",
		]);
		expect(
			await unlisted(files, unprotectedGitStarts, UNPROTECTED_GIT_LISTED),
		).toEqual([]);
	});

	test("each shared prefix the scan trusts holds the protection", () => {
		const host = new HostGit({ workspaceRoot: "/nowhere", gitBin: "/bin/git" });
		for (const prefix of [
			HOST_GIT_OVERRIDES,
			QUIET_GIT,
			LANDING_OVERRIDES,
			host.configArgs({}),
			host.configArgs({ allowFile: true }),
		]) {
			expect(prefix.join(" ")).toContain("-c safe.bareRepository=explicit");
		}
		expect(NO_IMPLICIT_BARE.join(" ")).toBe("-c safe.bareRepository=explicit");
	});

	test("the scan sees a command without it, wherever git stands in it", () => {
		for (const source of [
			'runProc(["git", "-C", dir, "status"], {})',
			'Bun.spawn([requireHostTool("git"), "add", "-A"], {})',
			'const argv = [gitBin, "-c", "core.hooksPath=/dev/null", "fetch"];',
			'const argv = ["/bin/sh", "-c", script, this.gitBin, "push"];',
			'execFileP("git", ["commit", "-m", message], {})',
			'execFileP("git", args, { cwd })',
		]) {
			expect([source, unprotectedGitStarts(source).length]).toEqual([
				source,
				1,
			]);
		}
		for (const source of [
			'runProc(["git", ...NO_IMPLICIT_BARE, "-C", dir, "status"], {})',
			'const argv = [gitBin, ...host.configArgs({ allowFile }), "fetch"];',
			'const base = [requireHostTool("git"), ...HOST_GIT_OVERRIDES];',
			'execFileP("git", [...NO_IMPLICIT_BARE, ...args], {})',
			'spawnSync("git", [...QUIET_GIT, "ls-files"], { cwd })',
		]) {
			expect([source, unprotectedGitStarts(source)]).toEqual([source, []]);
		}
	});
});

describe("the board tool's git calls run nothing a repository names", () => {
	test("each starts quiet, in a quiet environment, or is listed", async () => {
		const files = await sources(["packages/{board,board-core}/src/**/*.ts"]);
		expect(await unlisted(files, unquietGitStarts, GIT_LISTED)).toEqual([]);
	});
});

describe("the scan sees what it is for", () => {
	test.each([
		['Bun.spawn(["bun", "run", entry], { cwd: clone })'],
		["Bun.spawn([process.execPath, script], { cwd: workspace })"],
		["spawn(process.execPath, [script, ...args], { cwd })"],
		['execFileSync("bun", ["x", tool])'],
		['const argv = [config.bunPath ?? "bun", "run", driver];'],
		['transport.run([this.bun(host), "run", runtime]);'],
		['const argv = ["/usr/bin/setsid", "-f", bunPath, "run", runtime];'],
		['const argv = [tool("bun"), ...rest];'],
		['const shim = `#!/bin/sh\\nexec bun ${quote(cli)} "$@"\\n`;'],
		['const line = "cd /work && bun run build";'],
		["const hook = \"bun -e '1'\";"],
		["await Bun.$`bun run ${script}`;"],
		// A command and its arguments as an object, as an MCP config takes them.
		['return { command: "bun", args: ["run", entry] };'],
		['return { command: "bun", args };'],
		["const c = { command: process.execPath, args: [script] };"],
		['const c = { args: ["run", s], command: mcp.command ?? "bun" };'],
		['write({ mcpServers: { mfw: { "command": "bun" } } });'],
	])("a new start: %s", (source) => {
		expect(unflaggedBunStarts(source)).toHaveLength(1);
	});

	test.each([
		['Bun.spawn([bun, ...HOST_BUN_FLAGS, "run", ref])'],
		['const argv = [process.execPath, ...BUN_NO_AUTOLOAD, "run", entry];'],
		['const argv = [bun, "--config=/dev/null", "--no-env-file", entry];'],
		['const argv = [...remoteBun(bunPath), "run", runtime];'],
		['const required = ["bun", "git"];'],
		['const fix = "rebuild with `bun run build` and restart";'],
		["// then: bun run build"],
		['/* [bun, "run", x] */ const a = 1;'],
		["const lines = [`bun ${Bun.version}`];"],
		['const shim = `exec bun ${BUN_NO_AUTOLOAD.join(" ")} ${cli}`;'],
		["const quote = /[\"'`]bun run x/g; const b = 2;"],
		['return { command: "bun", args: [...HOST_BUN_FLAGS, "run", entry] };'],
		['const t = { command: "claude", args: ["--print"] };'],
		["interface Mcp { command: string; args: string[] }"],
		['const step = { title: "bun", args: [entry] };'],
	])("and leaves alone: %s", (source) => {
		expect(unflaggedBunStarts(source)).toEqual([]);
	});

	test("a git call without the quiet start, in either form", () => {
		for (const source of [
			'spawnSync("git", ["ls-files", "-z"], { cwd: root })',
			'Bun.spawn(["git", "status"], { cwd: clone })',
			'Bun.spawn([git, "-c", "x=y", "ls-files"], { cwd: clone })',
		]) {
			expect([source, unquietGitStarts(source).length]).toEqual([source, 1]);
		}
		for (const source of [
			'spawnSync("git", [...QUIET_GIT, "ls-files"], { cwd, env: quietGitEnv() })',
			'Bun.spawn([git, ...QUIET_GIT, "ls-files"], { env: quietGitEnv() })',
			'const argv = [git, ...QUIET_GIT, "ls-files"];',
		]) {
			expect([source, unquietGitStarts(source)]).toEqual([source, []]);
		}
		// Quiet arguments are not enough: the environment stops the fetches.
		for (const source of [
			'spawnSync("git", [...QUIET_GIT, "ls-files"], { cwd })',
			'spawnSync("git", [...QUIET_GIT, "ls-files"], { env: process.env })',
			'Bun.spawn([git, ...QUIET_GIT, "ls-files"], { cwd })',
		]) {
			expect([source, unquietGitStarts(source).length]).toEqual([source, 1]);
		}
	});
});
