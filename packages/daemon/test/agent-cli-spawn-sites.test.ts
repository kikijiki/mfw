import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * Nothing in the engine starts an agent CLI on the host outside the sandbox
 * launch. Every source file that spawns a process and also handles an agent
 * command line, or names an agent CLI, is listed here with why it may; a new
 * one fails until someone decides. So does one more spawn in a file already
 * listed: each says how many calls that start a process it holds. Agent
 * sessions go through `agentSpawnArgv`, which runs the launcher
 * (`launchSandbox`), never the CLI.
 *
 * Every package's and app's sources are read, the web app's too, and `tools/`,
 * in TypeScript and JavaScript. A spawn is seen by its own name, through a
 * renamed or namespace import of `child_process`, through `Bun.spawn` held in a
 * name, and through bun's shell `$` or a renamed `spawn` imported from "bun".
 * This is a tripwire on how such code is written here, not a proof. It does
 * not see, among other things: a spawn handed on as a value from another file;
 * bun's shell or spawn reached by a namespace import of "bun", a re-export, or
 * a global held in a name; a path or a command assembled from pieces none of
 * these patterns name (spelled letter by letter, read from a file or the
 * environment); shell scripts and other languages; or anything outside the
 * trees named above. Tests are not read.
 */

const REPO = resolve(import.meta.dir, "../../..");
const ROOTS = [
	"tools",
	...["packages", "apps"].flatMap((top) =>
		readdirSync(join(REPO, top))
			.map((name) => `${top}/${name}/src`)
			.filter((src) => existsSync(join(REPO, src))),
	),
];

const SPAWNS =
	/\bBun\.spawn(?:Sync)?\(|(?<![.\w])spawn(?:Sync)?\(|\brunProc(?:Records)?\(|\bexecFile(?:Sync)?\(|\bexecSync\(|\bBun\.\$|(?<![.\w])fork\(/g;
const AGENT =
	/\b(?:agentArgv|providerArgv|bridgeArgv|agentSpawnArgv|renderHarnessArgv|builtinHarnessRegistry|byFleetCli)\b|["'`](?:claude|codex|gemini|opencode|cursor-agent|qwen|goose|aider)["'` ]/;

const CHILD_CALLS = [
	"spawn",
	"spawnSync",
	"exec",
	"execSync",
	"execFile",
	"execFileSync",
	"fork",
];
const MODULE = `["'](?:node:)?child_process["']`;
/** The calls `SPAWNS` does not see after a dot, as on a namespace. */
const AFTER_A_DOT = ["spawn", "spawnSync", "exec", "fork"];

/** The names this file gave `child_process` calls, and the module itself. */
function childBindings(text: string): { calls: string[]; modules: string[] } {
	const calls: string[] = [];
	const modules: string[] = [];
	const members = (list: string, renamed: RegExp) => {
		for (const part of list.split(",")) {
			const [, from, to] = renamed.exec(part.trim()) ?? [];
			// A call under its own name is counted by `SPAWNS`; `exec` is not there.
			if (from && CHILD_CALLS.includes(from) && to && to !== from)
				calls.push(to);
			else if (part.trim() === "exec") calls.push("exec");
		}
	};
	for (const m of text.matchAll(
		new RegExp(String.raw`import\s*\{([^}]*)\}\s*from\s*${MODULE}`, "g"),
	))
		members(m[1] ?? "", /^(\w+)\s+as\s+(\w+)$/);
	for (const m of text.matchAll(
		new RegExp(
			String.raw`\{([^{}]*)\}\s*=\s*(?:require\(|await\s+import\()\s*${MODULE}`,
			"g",
		),
	))
		members(m[1] ?? "", /^(\w+)\s*:\s*(\w+)$/);
	for (const re of [
		String.raw`import\s+(?:\*\s+as\s+)?(\w+)\s+from\s*${MODULE}`,
		String.raw`\b(\w+)\s*=\s*(?:require\(|await\s+import\()\s*${MODULE}`,
	])
		for (const m of text.matchAll(new RegExp(re, "g")))
			if (m[1] !== "type") modules.push(m[1] as string);
	return { calls, modules };
}

/** `Bun.spawn` kept in a name, or reached by a string. */
const HELD_SPAWN =
	/=\s*Bun\.spawn(?:Sync)?\b(?!\s*\()|\bBun\[\s*["'`]spawn(?:Sync)?["'`]\s*\]/g;

/**
 * Calls of what this file imported from "bun" that start a process: its shell,
 * `$`, a template tag under any name, and `spawn` under another name.
 */
function bunImportCalls(text: string): number {
	let n = 0;
	for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']bun["']/g)) {
		for (const part of (m[1] ?? "").split(",")) {
			const [, from, to] =
				/^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(part.trim()) ?? [];
			if (!from) continue;
			const name = (to ?? from).replaceAll("$", "\\$");
			const used =
				from === "$"
					? `(?<![.\\w$])${name}\``
					: to && to !== from && (from === "spawn" || from === "spawnSync")
						? `(?<![.\\w$])${name}\\(`
						: null;
			if (used) n += text.match(new RegExp(used, "g"))?.length ?? 0;
		}
	}
	return n;
}

function spawnCount(text: string): number {
	const { calls, modules } = childBindings(text);
	let n =
		(text.match(SPAWNS)?.length ?? 0) +
		(text.match(HELD_SPAWN)?.length ?? 0) +
		bunImportCalls(text);
	for (const name of calls)
		n += text.match(new RegExp(`(?<![.\\w])${name}\\(`, "g"))?.length ?? 0;
	for (const name of modules)
		n +=
			text.match(
				new RegExp(`\\b${name}\\.(?:${AFTER_A_DOT.join("|")})\\(`, "g"),
			)?.length ?? 0;
	return n;
}

/** Agent sessions: they reach the CLI only through the launcher. */
const VIA_LAUNCHER: Record<string, [number, string]> = {
	"packages/daemon/src/agents/drivers/claude-driver.ts": [
		1,
		"the Claude driver; every agent spawn is agentSpawnArgv",
	],
	"packages/daemon/src/agents/bridges/claude-app-server.ts": [
		1,
		"the Claude bridge on the host; the CLI is spawned through the launcher",
	],
	"packages/daemon/src/agents/bridges/codex-app-server-bridge.ts": [
		1,
		"the Codex bridge on the host; the CLI is spawned through the launcher",
	],
	"packages/daemon/src/agents/bridges/codex-exec-bridge.ts": [
		1,
		"the Codex exec bridge on the host; the CLI is spawned through the launcher",
	],
	"packages/daemon/src/run-workspace/wip-snapshot.ts": [
		1,
		"the end-of-run snapshot: the launcher, never an agent",
	],
};

/** Not an agent session; each says why. */
const OTHER: Record<string, [number, string]> = {
	"packages/daemon/src/agent-host.ts": [
		2,
		"starts tmux and the host driver; the driver reaches the agent only through the launcher",
	],
	"packages/daemon/src/agents/drivers/app-server-driver.ts": [
		1,
		"spawns the host bridge (mfw or bun), never the agent CLI",
	],
	"packages/daemon/src/agents/bridges/acp-bridge.ts": [
		2,
		"remote targets only: a local launch refuses ACP providers before any bridge starts (no sandbox profile)",
	],
	"packages/daemon/src/containment/fleet-cli.ts": [
		2,
		"`mfw agents login|refresh`, outside the engine: runs only for the owner at a terminal, on config no run can write; refresh sends one prompt with no tools",
	],
	"packages/daemon/src/usage/codex-usage.ts": [
		1,
		"`codex app-server` asked for rate-limit usage only, never a turn",
	],
	"packages/daemon/src/containment/dev-env-build.ts": [
		1,
		"runs project environment code through the sandbox launch; its one host spawn is a `nix store` trust query",
	],
	"packages/daemon/src/agents/detect.ts": [
		3,
		"`--version` probes of installed CLIs, never a session",
	],
	"packages/daemon/src/containment/oneshot-agent.ts": [
		1,
		"its one host spawn is the egress proxy; the reviewer's CLI starts only through the launcher, which lends it the Codex login",
	],
	"packages/daemon/src/doctor/live-probes.ts": [
		1,
		"system and version probes; for the agents' Codex login it reads metadata and the checkout record only, so it never needs the lane",
	],
	"tools/agent-launch-smoke.ts": [
		4,
		"a smoke run by hand or by the gate, with stand-in programs for every CLI",
	],
	"tools/clipped-write-check.ts": [
		3,
		"a developer's probe, run by hand; it starts stand-ins, never an agent CLI",
	],
	"tools/desk-beats-live.ts": [
		3,
		"a browser check run by hand, with a stand-in agent",
	],
	"tools/screenshots.ts": [
		3,
		"makes screenshots with a stand-in agent; starts no CLI",
	],
};

/**
 * The agents' stored login has one way into a CLI: the lane
 * (`containment/codex-checkout.ts`). A consumer need not spawn anything itself
 * to get around it, so every file that can find the login is listed too.
 */
const REACHES_LOGIN = new RegExp(
	[
		// The helpers that lead there, the agent area's among them.
		/\bfleet(?:Area|Login|Refresh)Dir\b|\bcodexHomeOf\b|\bcodexCheckoutDir\b/,
		// The login files by name.
		/["'`/]auth\.json\b|\.credentials\.json\b/,
		// The path written or joined by hand.
		/\bagents\/(?:claude|codex)\b|\/agents\/\$\{/,
		/["'`]agents["'`]\s*,\s*(?:cli\b|["'`](?:claude|codex)["'`])/,
		/["'`](?:claude|codex)["'`]\s*,\s*["'`](?:login|checkout|refresh)["'`]/,
		/\/(?:claude|codex)\/(?:login|checkout|refresh)\b/,
	]
		.map((r) => r.source)
		.join("|"),
);

/** Out of one of the agent area's own folders, to whatever is beside it. */
const CLIMBS_OUT = /\bdirname\(\s*fleet\w*Dir\(/;
/** The two words of the path held apart, to be joined later. */
const PATH_WORDS = [/["'`]agents["'`]/, /["'`]login["'`]/];

const reachesLogin = (text: string): boolean =>
	REACHES_LOGIN.test(text) ||
	CLIMBS_OUT.test(text) ||
	PATH_WORDS.every((word) => word.test(text));

const LOGIN_SITES: Record<string, string> = {
	"packages/daemon/src/containment/compile-bwrap.ts":
		"names the agent area's parts to refuse a bind that reaches them",
	"tools/agent-launch-smoke.ts":
		"a made-up login in a throwaway home, with stand-in programs",
	"tools/clipped-write-check.ts":
		"a developer's probe on throwaway directories it makes itself",
	"tools/desk-beats-live.ts":
		"a made-up login in a throwaway home, with a stand-in agent",
	"packages/daemon/src/containment/fleet-paths.ts": "defines the paths",
	"packages/daemon/src/containment/codex-checkout.ts":
		"the lane: the only code that moves the stored login to a run and back",
	"packages/daemon/src/containment/fleet-config.ts":
		"checks it by metadata, takes the lane for a launch, and mounts only a stored API key, read-only",
	"packages/daemon/src/containment/fleet-cli.ts":
		"`mfw agents`: login, migrate and refresh run inside the lane",
	"packages/daemon/src/codex-lane.ts":
		"hashes the dir's path into the host slot's id; opens nothing",
	"packages/daemon/src/containment/agent-preflight.ts":
		"a made-up Claude login in a throwaway home; never Codex's, never the real one",
	"packages/daemon/src/containment/agent-launch.ts":
		"names the agent area as a root the compiler may bind from; mounts nothing itself",
	"packages/plugin-api/src/harness-builtins.ts":
		"the manifests, which name each CLI's login file; they open nothing",
	"packages/plugin-api/src/harness-registry.ts":
		"the layout rules, which name each CLI's login file; they open nothing",
};

const SOURCE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

function sources(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...sources(path));
		// A test may stage what no product code may do.
		else if (SOURCE.test(entry.name) && !TEST_FILE.test(entry.name))
			out.push(path);
	}
	return out;
}

const files = ROOTS.flatMap((root) => sources(join(REPO, root)));
const sites = files
	.filter((path) => {
		const text = readFileSync(path, "utf8");
		return spawnCount(text) > 0 && AGENT.test(text);
	})
	.map((path) => relative(REPO, path))
	.sort();

describe("what the guard is written to see", () => {
	const FROM = 'from "node:child_process";';
	test.each([
		[
			"a renamed import",
			`import { spawn as launch } ${FROM}\nlaunch("codex");`,
		],
		[
			"a renamed exec",
			`import { execFile as run } from "child_process";\nrun("codex", [], cb);`,
		],
		["a plain exec", `import { exec } ${FROM}\nexec("codex login");`],
		["a namespace", `import * as cp ${FROM}\ncp.spawn("codex");`],
		["a default import", `import proc ${FROM}\nproc.execSync("codex");`],
		[
			"a require",
			`const { spawn: go } = require("child_process");\ngo("codex");`,
		],
		[
			"a dynamic import",
			`const m = await import("node:child_process");\nm.fork("x");`,
		],
		["Bun.spawn held in a name", `const run = Bun.spawn;\nrun(["codex"]);`],
		["Bun.spawn by a string", `Bun["spawn"](["codex"]);`],
		[
			"bun's shell imported by its name",
			'import { $ } from "bun";\nawait $`codex login`;',
		],
		[
			"bun's shell under another name",
			'import { $ as sh } from "bun";\nawait sh`codex login`;',
		],
		[
			"a spawn renamed from bun",
			`import { type Subprocess, spawn as go } from "bun";\ngo(["codex"]);`,
		],
	])("a spawn through %s", (_what, code) => {
		expect(spawnCount(code)).toBe(1);
	});

	test("a plain spawn is counted once", () => {
		expect(spawnCount(`import { spawn } ${FROM}\nspawn("codex");`)).toBe(1);
		expect(spawnCount("const p = Bun.spawn([bin]);")).toBe(1);
		expect(spawnCount(`import type { ChildProcess } ${FROM}`)).toBe(0);
	});

	test.each([
		[
			"a sibling reached from the template folder",
			'join(dirname(fleetTemplateDir(h, "codex")), "login")',
		],
		[
			"words held in names",
			'const A = "agents"; const B = "codex"; const C = "login"; join(h, A, B, C)',
		],
	])("the login found by %s", (_what, code) => {
		expect(reachesLogin(code)).toBe(true);
	});

	test("JavaScript and tools/ are read", () => {
		expect(ROOTS).toContain("tools");
		for (const name of ["a.js", "a.mjs", "a.cjs", "a.jsx", "a.ts", "a.mts"])
			expect(SOURCE.test(name)).toBe(true);
		expect(TEST_FILE.test("a.test.js")).toBe(true);
		expect(files.some((f) => f.endsWith("tools/screenshots.ts"))).toBe(true);
	});
});

describe("agent CLI spawn sites", () => {
	test("every file that could start an agent CLI is accounted for", () => {
		const unlisted = sites.filter((p) => !(p in VIA_LAUNCHER || p in OTHER));
		expect(unlisted).toEqual([]);
	});

	test("the web app and every package are read", () => {
		expect(ROOTS).toContain("apps/start/src");
		for (const name of ["api", "cli", "daemon", "mcp", "plugin-api"]) {
			expect(ROOTS).toContain(`packages/${name}/src`);
		}
	});

	test("a listed file starts as many processes as it says, no more", () => {
		const said = { ...VIA_LAUNCHER, ...OTHER };
		expect(
			Object.keys(said).map((path) => [
				path,
				spawnCount(readFileSync(join(REPO, path), "utf8")),
			]),
		).toEqual(Object.entries(said).map(([path, [n]]) => [path, n]));
	});

	test("every agent session goes through the launcher", () => {
		for (const path of Object.keys(VIA_LAUNCHER)) {
			expect(readFileSync(join(REPO, path), "utf8")).toContain(
				"agentSpawnArgv(",
			);
		}
	});

	test("the allowlists name only files that still spawn", () => {
		for (const path of [...Object.keys(VIA_LAUNCHER), ...Object.keys(OTHER)]) {
			expect(sites).toContain(path);
		}
	});

	test("every file that can find the agents' login is accounted for", () => {
		const reaching = files
			.filter((path) => reachesLogin(readFileSync(path, "utf8")))
			.map((path) => relative(REPO, path))
			.sort();
		expect(reaching).toEqual(Object.keys(LOGIN_SITES).sort());
	});

	test("the owner's own usage meter is pointed at no agent login", () => {
		const probe = readFileSync(
			join(REPO, "packages/daemon/src/usage/codex-usage.ts"),
			"utf8",
		);
		expect(probe).not.toMatch(/CODEX_HOME|fleet|mfwHome/);
	});

	test("the host CLI inference clients are gone", () => {
		const brain = readFileSync(
			join(REPO, "packages/daemon/src/brain.ts"),
			"utf8",
		);
		for (const name of [
			"ClaudeCliInference",
			"CodexCliInference",
			"AcpInference",
		]) {
			expect(brain).not.toContain(name);
		}
		expect(spawnCount(brain)).toBe(0);
	});
});
