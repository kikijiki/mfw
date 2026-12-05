import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { SandboxedCriticInference } from "../src/critic-inference.ts";
import {
	clearRunWorkspace,
	configureRunWorkspace,
} from "../src/run-workspace/factory.ts";
import { type CageConfig, cagedSteps } from "./support/caged-launch.ts";
import { seedFleetLogin } from "./support/fleet-login.ts";
import { liveGate } from "./support/live-gate.ts";

/**
 * Wave 2 exit review, B2: the critic's CLI ran on the host, with the daemon's
 * environment, on agent-written diffs. A stub CLI under real bwrap reports what
 * it can actually see. The systemd layer is the cage's stand-in.
 */

const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const BWRAP = Bun.which("bwrap");
const BUN = realpathSync(Bun.which("bun") ?? process.execPath);
const GIT = Bun.which("git");

function skipReason(): string | null {
	if (process.arch !== "x64") return "seccomp is x86_64 only";
	if (!BWRAP || !GIT) return "no bwrap or git";
	const r = Bun.spawnSync([
		BWRAP,
		"--unshare-all",
		"--unshare-user",
		"--disable-userns",
		"--ro-bind",
		"/",
		"/",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--",
		"true",
	]);
	return r.exitCode === 0 ? null : "bwrap cannot run here";
}
const skip = liveGate("critic-sandbox-live", skipReason());

/** What a CLI legitimately shares with the host by name. */
const NEUTRAL = new Set([
	"PATH",
	"LANG",
	"LC_ALL",
	"TERM",
	"TZ",
	"PWD",
	"SHLVL",
	"_",
]);

/** Left as they are while every other name is given the daemon's own value:
 *  the host's launcher looks programs up, and the stub's shell sets the rest. */
const NOT_PLANTED = new Set(["PATH", "PWD", "SHLVL", "_"]);

/** Each launch's own run id, which its env names. */
const RUN_ID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

/** Run `work` with `vars` in the daemon's environment, then put it back. */
async function withEnv<T>(
	vars: Record<string, string>,
	work: () => Promise<T>,
): Promise<T> {
	const before = Object.keys(vars).map((k) => [k, process.env[k]] as const);
	Object.assign(process.env, vars);
	try {
		return await work();
	} finally {
		for (const [k, v] of before) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

describe.skipIf(skip !== null)("the critic under a real sandbox", () => {
	let base: string;
	let mfwHome: string;
	let project: string;
	let stateDir: string;
	let cage: CageConfig;
	let handle: ProjectDbHandle;

	beforeAll(async () => {
		mkdirSync(FIXTURES, { recursive: true });
		base = realpathSync(mkdtempSync(join(FIXTURES, "c-")));
		const home = join(base, "h");
		const bin = join(home, ".local/bin");
		mkdirSync(bin, { recursive: true });
		mfwHome = join(base, "m");
		seedFleetLogin(mfwHome);
		mkdirSync(join(mfwHome, "workspaces"), { recursive: true });
		project = join(base, "p");
		stateDir = join(project, ".mfw");
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(join(project, "secret.txt"), "project file\n");
		handle = await openProjectDb(stateDir);
		configureRunWorkspace(project, {
			workspaceRoot: join(mfwHome, "workspaces"),
		});
		writeFileSync(
			join(bin, "claude"),
			`#!/bin/sh
echo "prompt=$(cat)"
echo "args=$*"
echo "entries=$(ls -A . | wc -l)"
if [ -e "${project}/secret.txt" ]; then echo project=visible; else echo project=hidden; fi
env | sed 's/^/env:/'
`,
		);
		chmodSync(join(bin, "claude"), 0o755);
		const shim = join(base, "shim");
		writeFileSync(
			shim,
			'#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
		);
		chmodSync(shim, 0o755);
		const tools = ["sh", "cat", "env", "ls", "wc", "sed"]
			.map((t) => Bun.which(t))
			.filter((p): p is string => !!p)
			.map((p) => dirname(realpathSync(p)));
		cage = {
			home,
			path: [
				bin,
				dirname(BUN),
				dirname(realpathSync(GIT as string)),
				...new Set(tools),
			].join(":"),
			shim,
		};
	});

	afterAll(() => {
		clearRunWorkspace(project);
		handle.close();
		rmSync(base, { recursive: true, force: true });
	});

	/** One call of the critic: what its stub CLI said, and the env it had. */
	async function call() {
		const reply = await new SandboxedCriticInference({
			projectRoot: project,
			mfwHome,
			stateDir,
			db: handle.db,
			steps: cagedSteps(cage),
		}).complete("DIFF-TEXT", { model: "m", timeoutMs: 30_000 });
		const text = typeof reply === "string" ? reply : reply.text;
		const child = new Map(
			text
				.split("\n")
				.filter((l) => l.startsWith("env:"))
				.map((l) => {
					const kv = l.slice(4);
					const at = kv.indexOf("=");
					return [
						kv.slice(0, at),
						kv.slice(at + 1).replace(RUN_ID, "<run>"),
					] as const;
				}),
		);
		return { text, child };
	}

	test("the child has no daemon env and no project root", async () => {
		const first = await call();
		expect(first.text).toContain("prompt=DIFF-TEXT");
		expect(first.text).not.toContain(
			"args=-p --model m --output-format json --tools  DIFF",
		);
		expect(first.text).toMatch(/entries=\s*0/);
		expect(first.text).toContain("project=hidden");
		expect(first.child.size).toBeGreaterThan(0);

		// A launch sets many names itself, some to the value a daemon may well
		// have too (TMPDIR=/tmp, a switch the CLI is given). So the daemon is
		// given another value of its own for every name the child got, and one
		// name the child must never see.
		const planted: Record<string, string> = {};
		for (const name of [...first.child.keys(), "MFW_TEST_DAEMON_ONLY"])
			if (!NOT_PLANTED.has(name)) planted[name] = join(base, "d", name);
		// A folder that is there: the host itself writes under TMPDIR.
		planted.TMPDIR = join(base, "d");
		mkdirSync(planted.TMPDIR, { recursive: true });
		await withEnv(planted, async () => {
			const { child } = await call();
			// What the child gets does not move with the daemon's environment,
			expect(child).toEqual(first.child);
			// none of the daemon's own values is anywhere in it,
			const values = [...child.values()];
			expect(
				Object.entries(planted)
					.filter(([, mine]) => values.some((v) => v.includes(mine)))
					.map(([name]) => name),
			).toEqual([]);
			// and nothing else of this process's environment came through.
			const inherited = Object.entries(process.env)
				.filter(([k, v]) => !NEUTRAL.has(k) && v && child.get(k) === v)
				.map(([k]) => k);
			expect(inherited).toEqual([]);
		});
		// Nothing of the calls is left behind.
		expect(readdirSync(join(mfwHome, "workspaces"))).toEqual([]);
	}, 60_000);
});
