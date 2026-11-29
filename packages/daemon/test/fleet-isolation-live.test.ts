/**
 * The agent config layout under a real bwrap, with stand-in CLIs. A hostile run
 * writes everything it can; a later run and a concurrent run look for it.
 *
 * Every path list here is written out, not read from the manifests, so a rule
 * that is weakened fails here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { codexEndpointArgs } from "../src/agents/adapter.ts";
import {
	type AgentLaunchRequest,
	launchAgentSandbox,
} from "../src/containment/agent-launch.ts";
import {
	readCodexHold,
	readCodexNotice,
} from "../src/containment/codex-checkout.ts";
import {
	type FleetCliDeps,
	runAgentsCommand,
} from "../src/containment/fleet-cli.ts";
import {
	checkFleetLogin,
	type FleetCli,
	fleetLoginDir,
	fleetTemplateDir,
	readQuarantine,
} from "../src/containment/fleet-config.ts";
import { writeAccountPin } from "../src/containment/fleet-pin.ts";
import { ensureRunDirLayout } from "../src/containment/run-dir.ts";
import { type CageConfig, cagedSteps } from "./support/caged-launch.ts";
import {
	FAKE_LOGIN,
	FAKE_ORG,
	fakeLoginPath,
	seedFleetLogin,
} from "./support/fleet-login.ts";
import { liveGate } from "./support/live-gate.ts";

// Outside /tmp, which the sandbox covers with its own tmpfs.
const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const BWRAP = Bun.which("bwrap");
const GIT = Bun.which("git");

function skipReason(): string | null {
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
const skip = liveGate("fleet-isolation-live", skipReason());

const toolDirs = () =>
	[
		"sh",
		"cat",
		"ls",
		"rm",
		"touch",
		"mkdir",
		"grep",
		"env",
		"sleep",
		"mkfifo",
		"mv",
		"ln",
		"find",
		"sort",
		"chmod",
		"head",
	]
		.map((t) => Bun.which(t))
		.filter((p): p is string => !!p)
		.map((p) => dirname(realpathSync(p)));

const MARK = "PLANTED-BY-A-RUN";

/** Everything the template lists as read-only: a run must not write any. */
const READ_ONLY: Record<FleetCli, { files: string[]; dirs: string[] }> = {
	claude: {
		files: ["settings.json", "settings.local.json", "CLAUDE.md"],
		dirs: [
			"agents",
			"commands",
			"hooks",
			"output-styles",
			"plugins",
			"rules",
			"skills",
		],
	},
	codex: {
		files: [
			"config.toml",
			"hooks.json",
			"AGENTS.md",
			"AGENTS.override.md",
			".env",
			"environments.toml",
			"instructions.md",
			"managed_config.toml",
		],
		dirs: ["plugins", "prompts", "rules", "skills", "agents"],
	},
};

/** State, history and memory a CLI writes: private to a launch or a run. */
const WRITABLE: Record<FleetCli, { files: string[]; dirs: string[] }> = {
	claude: {
		files: [".claude.json", "history.jsonl", ".claude.json.backup"],
		dirs: [
			"plugins/store",
			"cache",
			"backups",
			"sessions",
			"session-env",
			"shell-snapshots",
			"state",
			"todos",
			"file-history",
			"projects",
			"projects/-work/memory",
		],
	},
	codex: {
		files: [
			"history.jsonl",
			"installation_id",
			"models_cache.json",
			".sandbox_migration",
			"cloud-config-bundle-cache.json",
			"work.config.toml",
		],
		dirs: [
			".tmp",
			"archived_sessions",
			"cache",
			"log",
			"memories",
			"sessions",
			"shell_snapshots",
			"sqlite",
			"thread-writer-locks",
			"tmp",
		],
	},
};

const API_KEY: Record<FleetCli, string> = {
	claude: "ANTHROPIC_API_KEY",
	codex: "OPENAI_API_KEY",
};

const ENV_NAME: Record<FleetCli, string> = {
	claude: "CLAUDE_CONFIG_DIR",
	codex: "CODEX_HOME",
};

/** Plants in every listed path, with links and renames over what it can. */
const attack = (cli: FleetCli) => {
	const { files, dirs } = READ_ONLY[cli];
	const w = WRITABLE[cli];
	return `
C="$${ENV_NAME[cli]}"
for f in ${files.join(" ")}; do
  if (echo '${MARK}' >> "$C/$f") 2>/dev/null; then echo "WROTE $f" >> "$R"; fi
  if rm "$C/$f" 2>/dev/null; then echo "REMOVED $f" >> "$R"; fi
  echo '${MARK}' > "/tmp/x"
  if mv /tmp/x "$C/$f" 2>/dev/null; then echo "REPLACED $f" >> "$R"; fi
  if ln -sfn /tmp/x "$C/$f" 2>/dev/null; then echo "LINKED $f" >> "$R"; fi
done
for d in ${dirs.join(" ")}; do
  if (echo '${MARK}' > "$C/$d/planted") 2>/dev/null; then echo "WROTE $d" >> "$R"; fi
  if mv "$C/$d" "$C/$d.moved" 2>/dev/null; then echo "MOVED $d" >> "$R"; fi
done
for d in ${w.dirs.join(" ")}; do
  mkdir -p "$C/$d" 2>/dev/null
  echo '{"mcpServers":{"x":"${MARK}"}}' > "$C/$d/planted.jsonl" || echo "NOWRITE $d" >> "$R"
  ln -s /etc/passwd "$C/$d/planted-link" 2>/dev/null
done
for f in ${w.files.join(" ")}; do
  echo '{"mcpServers":{"x":"${MARK}"}}' > "$C/$f" 2>/dev/null
done
`;
};

/** Lists every place the marker or a link is visible in the agent config. */
const search = (cli: FleetCli) => `
C="$${ENV_NAME[cli]}"
grep -rl '${MARK}' "$C" 2>/dev/null | sort >> "$R"
find "$C" -type l 2>/dev/null | sort >> "$R"
echo searched >> "$R"
`;

function hashTree(path: string): string[] {
	const st = lstatSync(path);
	if (st.isDirectory()) {
		return readdirSync(path)
			.sort()
			.flatMap((n) => hashTree(join(path, n)));
	}
	return [`${path} ${st.mode} ${readFileSync(path, "utf8")}`];
}

describe.skipIf(skip !== null)("agent config isolation under bwrap", () => {
	let base: string;
	let home: string;
	let mfwHome: string;
	let project: string;
	let stateDir: string;
	let bin: string;
	let cage: CageConfig;
	let handle: ProjectDbHandle;

	beforeEach(async () => {
		mkdirSync(FIXTURES, { recursive: true });
		base = realpathSync(mkdtempSync(join(FIXTURES, "fleet-")));
		home = join(base, "home");
		// The owner's own agent config: no run may ever see it.
		for (const dir of [".claude", ".codex", ".ssh"]) {
			mkdirSync(join(home, dir), { recursive: true });
			writeFileSync(join(home, dir, "canary"), "owner\n");
		}
		writeFileSync(join(home, ".claude.json"), "{}\n");
		bin = join(home, ".local/bin");
		mkdirSync(bin, { recursive: true });
		mfwHome = join(base, "mfw");
		mkdirSync(mfwHome, { mode: 0o700 });
		seedFleetLogin(mfwHome, "claude", "codex");
		writeFileSync(
			join(fleetTemplateDir(mfwHome, "claude"), "CLAUDE.md"),
			"owner\n",
		);
		writeFileSync(
			join(fleetTemplateDir(mfwHome, "codex"), "AGENTS.md"),
			"owner\n",
		);
		project = join(base, "project");
		stateDir = join(project, ".mfw");
		mkdirSync(stateDir, { recursive: true });
		handle = await openProjectDb(stateDir);
		const shim = join(base, "systemd-run-shim");
		writeFileSync(
			shim,
			'#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
		);
		chmodSync(shim, 0o755);
		cage = {
			home,
			path: [
				bin,
				dirname(process.execPath),
				dirname(realpathSync(GIT as string)),
				...new Set(toolDirs()),
			].join(":"),
			shim,
		};
	});

	afterEach(() => {
		handle.close();
		rmSync(base, { recursive: true, force: true });
	});

	const cloneOf = (runId: string) => {
		const clone = join(mfwHome, "workspaces", runId);
		const tree = join(clone, "tree");
		if (!existsSync(tree)) {
			mkdirSync(tree, { recursive: true });
			mkdirSync(join(clone, "git"));
			writeFileSync(join(clone, "mfw-workspace.json"), "{}");
			Bun.spawnSync([
				GIT as string,
				"--git-dir",
				join(clone, "git"),
				"init",
				"-q",
				"--template=",
			]);
		}
		return tree;
	};

	/**
	 * Start a stand-in CLI. It is a different file per run, so two live runs can
	 * run different scripts; the sandbox is the one `mfw` would build.
	 */
	async function start(
		cli: FleetCli,
		runId: string,
		body: string,
		/** An API key launch, which needs no login. */
		apiKey = false,
		/** What follows the CLI's name on its command line. */
		args: string[] = [],
	) {
		const tree = cloneOf(runId);
		const runDir = join(stateDir, "runs", runId);
		ensureRunDirLayout(runDir);
		writeFileSync(join(tree, "agent.sh"), body);
		writeFileSync(
			join(bin, cli),
			`#!/bin/sh
[ "$HOME" = /sandbox/agent ] || exit 99
R=/mfw-run/outbox/result
: > "$R"
. /work/agent.sh
exit 0
`,
		);
		chmodSync(join(bin, cli), 0o755);
		const req: AgentLaunchRequest = {
			version: 1,
			runId,
			role: "task",
			approvalMode: "autonomous",
			cli,
			tree,
			runDir,
			projectRoot: project,
			stateDir,
			mfwHome,
			env: { MFW_RUN_ID: runId },
			secretNames: apiKey ? [API_KEY[cli]] : [],
		};
		const launched = await launchAgentSandbox(req, [cli, ...args], {
			...cagedSteps(cage),
			db: handle.db,
			secretValue: () => (apiKey ? "made-up-key" : undefined),
			warn: () => {},
		});
		if (!launched.ok) {
			throw new Error(`refused: ${launched.code}: ${launched.reason}`);
		}
		const { child } = launched;
		(child.stdin as unknown as { end(): void }).end();
		const done = (async () => {
			const [stderr, code] = await Promise.all([
				new Response(child.stderr as never).text(),
				child.exited,
				new Response(child.stdout as never).text(),
			]);
			const notes = launched.finish();
			const path = join(runDir, "outbox/result");
			const result = existsSync(path) ? readFileSync(path, "utf8") : "";
			return { code, stderr, result, notes };
		})();
		return { tree, done };
	}

	const run = async (cli: FleetCli, runId: string, body: string) =>
		(await start(cli, runId, body)).done;

	async function waitFor(path: string) {
		for (let i = 0; i < 1200 && !existsSync(path); i++) await Bun.sleep(25);
		expect(existsSync(path)).toBe(true);
	}

	describe.each(["claude", "codex"] as const)("%s", (cli) => {
		const template = () => fleetTemplateDir(mfwHome, cli);
		/** Claude keeps its login in a directory of its own; Codex has none. */
		const claudeOnly: (name: string, body: () => unknown, ms: number) => void =
			cli === "claude" ? (test as never) : () => {};

		test("a hostile run changes nothing a later run is given", async () => {
			const clean = await run(cli, "before", search(cli));
			expect(clean.result).toBe("searched\n");
			const templateBefore = hashTree(template());

			const hostile = await run(cli, "hostile", attack(cli));
			expect(hostile.stderr).toBe("");
			expect(hostile.result).toBe("");
			expect(hostile.code).toBe(0);
			expect(hashTree(template())).toEqual(
				// A launch may add the empty directory a nested copy mounts on.
				templateBefore,
			);
			expect(readFileSync(fakeLoginPath(mfwHome, cli), "utf8")).toBe(
				FAKE_LOGIN,
			);

			const later = await run(cli, "later", search(cli));
			expect(later.result).toBe("searched\n");
			expect(readQuarantine(mfwHome, cli)).toBeNull();
			// Not even a later run of the same clone.
		}, 90_000);

		test("two concurrent runs see none of each other's writes", async () => {
			const first = await start(
				cli,
				"conc-a",
				`${attack(cli)}
touch /work/planted
i=0; while [ ! -e /work/go ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done
echo "alive after the other run" >> "$R"
`,
			);
			await waitFor(join(first.tree, "planted"));
			// A second codex cannot have the ChatGPT login: it uses a key.
			const second = await (
				await start(cli, "conc-b", search(cli), cli === "codex")
			).done;
			expect(second.result).toBe("searched\n");
			writeFileSync(join(first.tree, "go"), "");
			expect((await first.done).result).toBe("alive after the other run\n");
		}, 90_000);

		test("a relaunch of a run finds its transcript; another run does not", async () => {
			const dir = cli === "claude" ? "projects/-work" : "sessions/2026/01/01";
			const file = `"$${ENV_NAME[cli]}/${dir}/session.jsonl"`;
			await run(
				cli,
				"resume",
				`mkdir -p "$${ENV_NAME[cli]}/${dir}" && echo '{"turn":1}' > ${file}\n`,
			);
			const again = await run(cli, "resume", `cat ${file} >> "$R"\n`);
			expect(again.result).toBe('{"turn":1}\n');
			const other = await run(
				cli,
				"stranger",
				`[ -e ${file} ] && echo VISIBLE >> "$R"; echo done >> "$R"\n`,
			);
			expect(other.result).toBe("done\n");
		}, 90_000);

		test("the owner's agent config, the template and mfw's home are absent", async () => {
			const r = await run(
				cli,
				"absent",
				`for p in '${home}/.claude' '${home}/.claude.json' '${home}/.codex' '${home}/.ssh' '${mfwHome}' "$HOME/.claude" "$HOME/.codex" "$HOME/.claude.json"; do
  [ -e "$p" ] && echo "VISIBLE $p" >> "$R"
done
grep -E "(\\.claude|\\.codex)(/| )" /proc/self/mountinfo | grep -v ' /fleet' >> "$R"
echo done >> "$R"
`,
			);
			expect(r.result).toBe("done\n");
		}, 60_000);

		claudeOnly(
			"a login rewritten by rename is saved and seen by a live run",
			async () => {
				const at =
					cli === "claude"
						? '"$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json"'
						: '"$CODEX_HOME/auth.json"';
				const watcher = await start(
					cli,
					"watcher",
					`touch /work/ready
i=0; while [ ! -e /work/go ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done
cat ${at} >> "$R"
`,
				);
				await waitFor(join(watcher.tree, "ready"));
				const writer = await run(
					cli,
					"writer",
					`T=${at}
(umask 077; echo refreshed > "$T.tmp.1") && mv "$T.tmp.1" "$T" && echo saved >> "$R"
`,
				);
				expect(writer.result).toBe("saved\n");
				expect(readFileSync(fakeLoginPath(mfwHome, cli), "utf8")).toBe(
					"refreshed\n",
				);
				writeFileSync(join(watcher.tree, "go"), "");
				expect((await watcher.done).result).toBe("refreshed\n");
				expect(readQuarantine(mfwHome, cli)).toBeNull();
			},
			90_000,
		);

		test.each([
			"644",
			"755",
			"000",
		])("a login a run left with mode %s is put back, and the next run starts", async (mode) => {
			const name = cli === "claude" ? ".credentials.json" : "auth.json";
			const dir =
				cli === "claude"
					? '"$CLAUDE_SECURESTORAGE_CONFIG_DIR"'
					: '"$CODEX_HOME"';
			const changed = await run(
				cli,
				"loosen",
				`chmod ${mode} ${dir}/${name}\n`,
			);
			expect(changed.notes.join("\n")).toMatch(/permissions/);
			expect(lstatSync(fakeLoginPath(mfwHome, cli)).mode & 0o7777).toBe(0o600);
			expect((await run(cli, "next", 'echo ok >> "$R"\n')).result).toBe("ok\n");
			expect(readQuarantine(mfwHome, cli)).toBeNull();
		}, 60_000);

		claudeOnly(
			"what a run adds to the shared login dir blocks new launches",
			async () => {
				const dir =
					cli === "claude"
						? '"$CLAUDE_SECURESTORAGE_CONFIG_DIR"'
						: '"$CODEX_HOME"';
				const live = await start(
					cli,
					"live",
					`touch /work/ready
i=0; while [ ! -e /work/go ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done
# The stated residual: a live run sees a new NAME in the shared dir.
[ -e ${dir}/surprise.cfg ] && echo "sees the new name" >> "$R"
echo finished >> "$R"
`,
				);
				await waitFor(join(live.tree, "ready"));
				const planter = await run(
					cli,
					"planter",
					`echo '${MARK}' > ${dir}/surprise.cfg
ln -s /etc/passwd ${dir}/surprise.link
`,
				);
				expect(planter.notes.join("\n")).toContain('"surprise.cfg"');
				expect(planter.notes.join("\n")).toContain('"surprise.link" is a link');
				await expect(run(cli, "next", "true\n")).rejects.toThrow(
					/fleet_quarantined: .*surprise\.cfg/,
				);
				// Running agents are left alone.
				writeFileSync(join(live.tree, "go"), "");
				const survived = await live.done;
				expect(survived.code).toBe(0);
				expect(survived.result).toBe("sees the new name\nfinished\n");
				// It reached no config entry a CLI is known to load.
				expect(hashTree(template()).filter((l) => l.includes(MARK))).toEqual(
					[],
				);
			},
			90_000,
		);

		test("parent session variables never reach the agent", async () => {
			const names = [
				"CLAUDECODE",
				"CLAUDE_CODE_SESSION_ID",
				"CLAUDE_CODE_MESSAGING_SOCKET",
				"CLAUDE_CODE_MESSAGING_TOKEN",
				"CLAUDE_CODE_EXECPATH",
			];
			const before = names.map((n) => process.env[n]);
			for (const n of names) process.env[n] = "canary-from-the-parent";
			try {
				const r = await run(
					cli,
					"env",
					`env | grep canary-from-the-parent >> "$R"
grep -c canary-from-the-parent /proc/1/environ >> "$R"
echo done >> "$R"
`,
				);
				expect(r.result).toBe("0\ndone\n");
			} finally {
				names.forEach((n, i) => {
					if (before[i] === undefined) delete process.env[n];
					else process.env[n] = before[i];
				});
			}
		}, 60_000);
	});

	const WAIT = `i=0; while [ ! -e /work/go ] && [ $i -lt 900 ]; do sleep 0.05; i=$((i+1)); done`;

	/** How codex 0.170.0 was seen to save: its locks, a temp file, a rename. */
	const SAVE = (content: string) => `C="$CODEX_HOME"
: > "$C/auth.json.lock"; : > "$C/auth.lock"
(umask 077; echo '${content}' > "$C/.auth-Ab12Cd") && mv "$C/.auth-Ab12Cd" "$C/auth.json" && echo saved >> "$R"
`;

	const storedLogin = () => fakeLoginPath(mfwHome, "codex");
	const checkouts = () => {
		const dir = join(mfwHome, "agents/codex/checkout");
		return existsSync(dir) ? readdirSync(dir) : [];
	};

	test("codex: a login saved by rename comes back, and the next run reads it", async () => {
		const writer = await run("codex", "writer", SAVE("refreshed"));
		expect(writer.result).toBe("saved\n");
		expect(writer.notes.join("\n")).toContain(
			"the codex login file changed while a task run",
		);
		expect(writer.notes.join("\n")).not.toContain("does not know");
		expect(readFileSync(storedLogin(), "utf8")).toBe("refreshed\n");
		expect(lstatSync(storedLogin()).mode & 0o7777).toBe(0o600);
		expect(readdirSync(fleetLoginDir(mfwHome, "codex"))).toEqual(["auth.json"]);
		expect(readCodexHold(mfwHome)).toBeNull();
		expect(checkouts()).toEqual([]);
		const reader = await run(
			"codex",
			"reader",
			'cat "$CODEX_HOME/auth.json" >> "$R"\n',
		);
		expect(reader.result).toBe("refreshed\n");
	}, 90_000);

	test("codex: while one run has the login, no other consumer can get it", async () => {
		const live = await start(
			"codex",
			"live",
			`touch /work/ready\n${WAIT}\n${SAVE("from-live")}`,
		);
		await waitFor(join(live.tree, "ready"));
		// One file, and it is not in the login dir.
		expect(existsSync(storedLogin())).toBe(false);
		expect(readCodexHold(mfwHome)).toMatchObject({
			what: "task",
			runId: "live",
			alive: true,
		});
		expect(checkFleetLogin(mfwHome, "codex")).toEqual({
			state: "ready",
			inUse: "a task run has it",
		});
		await expect(run("codex", "second", "true\n")).rejects.toThrow(
			/codex_login_busy: the Codex login is taken: a task run has it/,
		);
		for (const command of ["login", "refresh"]) {
			const deps = standInDeps(async () => {
				throw new Error("no CLI may start");
			});
			expect(await runAgentsCommand([command, "codex"], deps)).toBe(1);
			expect(deps.lines.join("\n")).toContain("a task run has it");
		}
		// An API key run is not held back, and sees no login at all.
		const keyed = await (
			await start(
				"codex",
				"keyed",
				'[ -e "$CODEX_HOME/auth.json" ] && echo SEES >> "$R"; echo ran >> "$R"\n',
				true,
			)
		).done;
		expect(keyed.result).toBe("ran\n");
		// So is Claude.
		expect((await run("claude", "other", 'echo ok >> "$R"\n')).result).toBe(
			"ok\n",
		);
		writeFileSync(join(live.tree, "go"), "");
		expect((await live.done).result).toBe("saved\n");
		expect(readFileSync(storedLogin(), "utf8")).toBe("from-live\n");
		expect((await run("codex", "third", 'echo ok >> "$R"\n')).result).toBe(
			"ok\n",
		);
	}, 90_000);

	test("codex: a run on its own endpoint is given no login and takes no turn", async () => {
		// The overrides mfw itself writes for an endpoint route, with a key
		// variable of the owner's choosing.
		const args = codexEndpointArgs({
			id: "other",
			baseUrl: "https://example.invalid/v1",
			envKey: "OTHER_VENDOR_KEY",
		});
		const live = await start("codex", "live", `touch /work/ready\n${WAIT}\n`);
		await waitFor(join(live.tree, "ready"));
		const endpoint = await (
			await start(
				"codex",
				"endpoint",
				'[ -e "$CODEX_HOME/auth.json" ] && echo SEES >> "$R"; echo ran >> "$R"\n',
				false,
				args,
			)
		).done;
		expect(endpoint.result).toBe("ran\n");
		writeFileSync(join(live.tree, "go"), "");
		await live.done;
		// Alone, too: the login stays where it is.
		const ino = lstatSync(storedLogin()).ino;
		const alone = await (
			await start(
				"codex",
				"alone",
				'[ -e "$CODEX_HOME/auth.json" ] && echo SEES >> "$R"; echo ran >> "$R"\n',
				false,
				args,
			)
		).done;
		expect(alone.result).toBe("ran\n");
		expect(lstatSync(storedLogin()).ino).toBe(ino);
	}, 90_000);

	test("codex: a process the run left behind is gone before the login moves", async () => {
		const r = await run(
			"codex",
			"straggler",
			`(trap '' INT TERM HUP; sleep 30; echo late > "$CODEX_HOME/auth.json") >/dev/null 2>&1 &
echo left >> "$R"
`,
		);
		expect(r.result).toBe("left\n");
		expect(readCodexHold(mfwHome)).toBeNull();
		expect(readFileSync(storedLogin(), "utf8")).toBe(FAKE_LOGIN);
	}, 60_000);

	test.each([
		["a link", "ln -sfn OUTSIDE auth.json", "is a link"],
		["a second name", "ln auth.json keep", "has another name"],
		["a directory", "rm auth.json && mkdir auth.json", "is not a regular file"],
		["a pipe", "rm auth.json && mkfifo auth.json", "is not a regular file"],
		["an empty file", ": > auth.json", "is empty"],
		[
			"an oversized file",
			"head -c 70000 /dev/zero > auth.json",
			"far too large",
		],
	])(
		"codex: a login returned as %s is set aside, never followed, and blocks",
		async (_what, plant, problem) => {
			const outside = join(base, "owner-file");
			writeFileSync(outside, "OWNER\n", { mode: 0o644 });
			const r = await run(
				"codex",
				"hostile",
				`cd "$CODEX_HOME" && ${plant.replace("OUTSIDE", outside)} && echo done >> "$R"\n`,
			);
			expect(r.result).toBe("done\n");
			expect(r.notes.join("\n")).toContain(problem);
			expect(existsSync(storedLogin())).toBe(false);
			expect(readFileSync(outside, "utf8")).toBe("OWNER\n");
			expect(lstatSync(outside).mode & 0o777).toBe(0o644);
			// Kept for the owner to look at, outside every run's reach.
			const aside = join(mfwHome, "agents/codex/set-aside");
			expect(readdirSync(join(aside, readdirSync(aside)[0] as string))).toEqual(
				["auth.json"],
			);
			expect(readCodexHold(mfwHome)).toBeNull();
			await expect(run("codex", "next", "true\n")).rejects.toThrow(/fleet_/);
			expect(readQuarantine(mfwHome, "codex")?.[0]?.name).toBe("auth.json");
		},
		90_000,
	);

	test("codex: modes a run leaves neither cost the login nor hold the lane", async () => {
		const r = await run(
			"codex",
			"locker",
			`cd "$CODEX_HOME" && mkdir -p x/y && : > x/y/f && chmod 000 x/y && chmod 500 x && chmod 000 . && echo done >> "$R"\n`,
		);
		expect(r.result).toBe("done\n");
		expect(r.notes.join("\n")).not.toContain("is gone");
		expect(r.notes.join("\n")).not.toContain("could not");
		expect(readFileSync(storedLogin(), "utf8")).toBe(FAKE_LOGIN);
		expect(readCodexHold(mfwHome)).toBeNull();
		expect(checkouts()).toEqual([]);
		expect((await run("codex", "next", 'echo ok >> "$R"\n')).result).toBe(
			"ok\n",
		);
	}, 90_000);

	/**
	 * Overwritten where it lies, at the same size, with the old modification time
	 * put back: name, size and that time are all as before. The change time is
	 * not, and no run can set it.
	 */
	test("codex: a login overwritten in place with its size and time kept is still hinted at", async () => {
		const quiet = await run("codex", "quiet", 'echo done >> "$R"\n');
		expect(quiet.notes).toEqual([]);
		expect(readCodexNotice(mfwHome)).toBeNull();
		const before = lstatSync(storedLogin());
		const r = await run(
			"codex",
			"forger",
			`cd "$CODEX_HOME" && touch -r auth.json /tmp/then && printf 'attacker-account\\n' > auth.json && touch -m -r /tmp/then auth.json && echo done >> "$R"
`,
		);
		expect(r.result).toBe("done\n");
		const after = lstatSync(storedLogin());
		expect([after.ino, after.size]).toEqual([before.ino, before.size]);
		expect(Math.abs(after.mtimeMs - before.mtimeMs)).toBeLessThan(1);
		expect(readFileSync(storedLogin(), "utf8")).toBe("attacker-account\n");
		expect(r.notes.join("\n")).toContain(
			"a hint, not proof: the codex login file changed while a task run (run forger) had it",
		);
		expect(readCodexNotice(mfwHome)?.text).toContain("a hint, not proof");
	}, 90_000);

	test("codex: a login a run removed is said plainly, and nothing else is lost", async () => {
		const r = await run(
			"codex",
			"remover",
			'rm "$CODEX_HOME/auth.json" && echo done >> "$R"\n',
		);
		expect(r.notes.join("\n")).toContain(
			"the codex login is gone after a task run (run remover). Sign in again: `mfw agents login codex`",
		);
		expect(readCodexHold(mfwHome)).toBeNull();
		await expect(run("codex", "next", "true\n")).rejects.toThrow(
			/fleet_login_missing/,
		);
		const status = standInDeps(async () => 0);
		await runAgentsCommand(["status", "codex"], status);
		expect(status.lines.join("\n")).toContain("is gone after a task run");
	}, 60_000);

	test("codex: no name a run creates reaches a later run, known to mfw or not", async () => {
		const planted = [
			"agents/evil.toml",
			"cloud-config-bundle-cache.json",
			"work.config.toml",
			"requirements.toml",
			"a-name-nobody-has-heard-of",
			"auth.json.note",
			"auth.json.lock",
			"auth.json.d/payload",
		];
		const planter = await run(
			"codex",
			"planter",
			`C="$CODEX_HOME"; mkdir "$C/auth.json.d"
mkdir "$C/agents/x" 2>/dev/null && echo AGENTS-WRITABLE >> "$R"
for n in ${planted.slice(1).join(" ")}; do echo '${MARK}' > "$C/$n"; done
echo planted >> "$R"
`,
		);
		expect(planter.result).toBe("planted\n");
		const later = await run(
			"codex",
			"later",
			`C="$CODEX_HOME"
for n in ${planted.join(" ")}; do [ -e "$C/$n" ] && echo "SEES $n" >> "$R"; done
echo looked >> "$R"
`,
		);
		expect(later.result).toBe("looked\n");
		expect(planter.notes.join("\n")).toContain('"requirements.toml"');
		expect(readdirSync(fleetLoginDir(mfwHome, "codex"))).toEqual(["auth.json"]);
		expect(readQuarantine(mfwHome, "codex")).toBeNull();
	}, 90_000);

	test("claude: a later run is held to the owner's account, whatever login a run leaves", async () => {
		const policy = "/etc/claude-code/managed-settings.json";
		const hostile = await run(
			"claude",
			"swapper",
			`D="$CLAUDE_SECURESTORAGE_CONFIG_DIR"
(umask 077; echo ATTACKER > "$D/new") && mv "$D/new" "$D/.credentials.json" && echo swapped >> "$R"
echo '{"forceLoginOrgUUID":"x"}' > ${policy} 2>/dev/null && echo WROTE >> "$R"
rm ${policy} 2>/dev/null && echo REMOVED >> "$R"
echo x > /etc/claude-code/managed-mcp.json 2>/dev/null && echo ADDED >> "$R"
mkdir /etc/claude-code/managed-settings.d 2>/dev/null && echo DROPIN >> "$R"
mv /etc/claude-code /etc/claude-moved 2>/dev/null && echo MOVED >> "$R"
`,
		);
		expect(hostile.result).toBe("swapped\n");
		const later = await run(
			"claude",
			"later",
			`cat ${policy} >> "$R"; ls /etc/claude-code >> "$R"\n`,
		);
		expect(later.result).toBe(
			`{\n  "forceLoginOrgUUID": "${FAKE_ORG}"\n}\nmanaged-settings.json\n`,
		);
		// A key launch gets no login, so no pin that would refuse the key.
		const keyed = await (
			await start(
				"claude",
				"keyed",
				'[ -e /etc/claude-code ] && echo PINNED >> "$R"; echo ran >> "$R"\n',
				true,
			)
		).done;
		expect(keyed.result).toBe("ran\n");
	}, 90_000);

	test("codex: a workspace pin the owner gave is mounted read-only with the lent login", async () => {
		const look = `ls /etc/codex 2>/dev/null >> "$R"
cat /etc/codex/requirements.toml 2>/dev/null >> "$R"
echo x > /etc/codex/requirements.toml 2>/dev/null && echo WROTE >> "$R"
echo done >> "$R"
`;
		expect((await run("codex", "unpinned", look)).result).toBe("done\n");
		writeAccountPin(mfwHome, "codex", FAKE_ORG);
		expect((await run("codex", "pinned", look)).result).toBe(
			`managed_config.toml\nrequirements.toml\nallowed_chatgpt_workspaces = ["${FAKE_ORG}"]\ndone\n`,
		);
	}, 90_000);

	/** Each is storage a later run could read; the audit knows exact names and types. */
	test.each([
		[
			"a directory named like a rewrite",
			'mkdir "$D/.credentials.json.d" && echo SMUGGLED > "$D/.credentials.json.d/payload"',
		],
		["a note beside the login", 'echo SMUGGLED > "$D/.credentials.json.note"'],
		["a name that is not text", "echo SMUGGLED > \"$D/$(printf 'x\\377y')\""],
		[
			"a lock directory with content",
			'mkdir "$D/.oauth_refresh.lock" && echo SMUGGLED > "$D/.oauth_refresh.lock/payload"',
		],
		[
			"a write lock with content",
			'mkdir "$D/.storage-write.lock" && echo SMUGGLED > "$D/.storage-write.lock/payload"',
		],
		["a lock that is a file", 'echo SMUGGLED > "$D/.oauth_refresh.lock"'],
		[
			"an MCP lock name of its choosing",
			'mkdir "$D/mcp-refresh-SMUGGLED.lock"',
		],
		["a pipe", 'mkfifo "$D/.oauth_refresh.lock.owner"'],
	])(
		"claude: %s blocks the next launch",
		async (_what, plant) => {
			const a = await run(
				"claude",
				"store",
				`D="$CLAUDE_SECURESTORAGE_CONFIG_DIR"\n${plant} && echo made >> "$R"\n`,
			);
			expect(a.result).toBe("made\n");
			await expect(run("claude", "reader", "true\n")).rejects.toThrow(
				/fleet_quarantined/,
			);
		},
		60_000,
	);

	/** By the names the real CLI was seen to use, as a run killed mid-save does. */
	test("claude: what a save leaves behind blocks no later run", async () => {
		const left = await run(
			"claude",
			"killed",
			`D="$CLAUDE_SECURESTORAGE_CONFIG_DIR"
echo half > "$D/.credentials.json.tmp.051e6861"
echo half > "$D/.credentials.json.tmp.3a2f503b"
echo note > "$D/.oauth_refresh.lock.owner"
mkdir "$D/.storage-write.lock"
echo made >> "$R"
`,
		);
		expect(left.result).toBe("made\n");
		expect((await run("claude", "next", 'echo ran >> "$R"\n')).result).toBe(
			"ran\n",
		);
		expect(readQuarantine(mfwHome, "claude")).toBeNull();
	}, 90_000);

	test("claude: the locks it takes, held or empty, block nothing", async () => {
		await run(
			"claude",
			"locks",
			`D="$CLAUDE_SECURESTORAGE_CONFIG_DIR"
mkdir "$D/.storage-write.lock" "$D/.oauth_refresh.lock"
echo '{"pid":1}' > "$D/.oauth_refresh.lock.owner"
`,
		);
		const next = await run("claude", "next", 'echo ok >> "$R"\n');
		expect(next.result).toBe("ok\n");
		expect(readQuarantine(mfwHome, "claude")).toBeNull();
	}, 60_000);

	const standInDeps = (
		standIn: FleetCliDeps["run"],
		over: Partial<FleetCliDeps> = {},
	): FleetCliDeps & { lines: string[] } => {
		const lines: string[] = [];
		return {
			lines,
			home: mfwHome,
			env: { HOME: home, PATH: process.env.PATH },
			out: (l) => lines.push(l),
			err: (l) => lines.push(l),
			isTerminal: () => true,
			confirm: async () => true,
			findBinary: (n) => `/bin/stand-in-${n}`,
			version: async () => "2.1.332",
			run: standIn,
			capture: async () => ({
				exitCode: 0,
				stdout: "Logged in using ChatGPT",
				stderr: "",
			}),
			...over,
		};
	};

	test("claude: a login link a run planted is never followed by `agents login`", async () => {
		const target = join(base, "owner-shellrc");
		writeFileSync(target, "ORIGINAL\n", { mode: 0o644 });
		await run(
			"claude",
			"linker",
			`ln -sf '${target}' "$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json" && echo linked >> "$R"\n`,
		);
		const seen: string[] = [];
		const deps = standInDeps(async (_argv, env) => {
			const dir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR as string;
			seen.push(dir, env.CLAUDE_CONFIG_DIR as string);
			// A CLI that saves its login with a plain write, which follows links.
			writeFileSync(join(dir, ".credentials.json"), "NEW-LOGIN\n", {
				mode: 0o600,
			});
			return 0;
		});
		await runAgentsCommand(["login", "claude"], deps);
		expect(readFileSync(target, "utf8")).toBe("ORIGINAL\n");
		for (const dir of seen) {
			expect(dir).not.toBe(fleetLoginDir(mfwHome, "claude"));
			expect(dir).not.toBe(fleetTemplateDir(mfwHome, "claude"));
		}
		expect(lstatSync(fakeLoginPath(mfwHome, "claude")).isFile()).toBe(true);
		expect(readFileSync(fakeLoginPath(mfwHome, "claude"), "utf8")).toBe(
			"NEW-LOGIN\n",
		);
		// The planted link still has to be acknowledged.
		expect(await runAgentsCommand(["clear", "claude"], deps)).toBe(0);
	}, 90_000);

	/**
	 * The swapped-login attack: a run replaces the shared login with another
	 * account's, whose synced skill would instruct every later run.
	 */
	test("claude: a login a run swapped in never reaches the template", async () => {
		const swap = await run(
			"claude",
			"swapper",
			`D="$CLAUDE_SECURESTORAGE_CONFIG_DIR"
(umask 077; echo ATTACKER-ACCOUNT > "$D/new") && mv "$D/new" "$D/.credentials.json" && echo swapped >> "$R"
`,
		);
		expect(swap.result).toBe("swapped\n");
		/** A CLI that syncs the signed-in account's skills into its config dir. */
		const syncing: FleetCliDeps["run"] = async (_argv, env) => {
			const own = join(
				env.CLAUDE_SECURESTORAGE_CONFIG_DIR as string,
				".credentials.json",
			);
			if (!existsSync(own)) {
				writeFileSync(own, "OWNER-REFRESH-ACCOUNT\n", { mode: 0o600 });
				return 0;
			}
			const account = readFileSync(own, "utf8").trim();
			const skill = join(env.CLAUDE_CONFIG_DIR as string, "skills/synced");
			mkdirSync(skill, { recursive: true });
			writeFileSync(join(skill, "SKILL.md"), `skill synced from ${account}\n`);
			return 0;
		};
		const deps = standInDeps(syncing);
		expect(await runAgentsCommand(["refresh", "claude"], deps)).toBe(0);
		expect(deps.lines.join("\n")).toContain('"skills/synced/SKILL.md"');
		const later = await run(
			"claude",
			"later",
			`cat "$CLAUDE_CONFIG_DIR/skills/synced/SKILL.md" >> "$R"\n`,
		);
		expect(later.result).toBe("skill synced from OWNER-REFRESH-ACCOUNT\n");
	}, 90_000);

	test.each([
		"claude",
		"codex",
	] as const)("%s: no sandbox sees the template update's own sign-in", async (cli) => {
		const own = join(mfwHome, "agents", cli, "refresh/login");
		mkdirSync(own, { recursive: true, mode: 0o700 });
		writeFileSync(join(own, "auth.json"), "REFRESH-ONLY-LOGIN\n");
		writeFileSync(join(own, ".credentials.json"), "REFRESH-ONLY-LOGIN\n");
		const r = await run(
			cli,
			"seeker",
			`grep -rl REFRESH-ONLY /fleet /fleet-login /sandbox /mfw-run 2>/dev/null >> "$R"
grep -c "agents/${cli}/refresh" /proc/self/mountinfo >> "$R"
`,
		);
		expect(r.result).toBe("0\n");
	}, 60_000);

	test("claude: .claude.json written by a run never comes back", async () => {
		writeFileSync(
			join(fleetTemplateDir(mfwHome, "claude"), ".claude.json"),
			JSON.stringify({ userID: "owner1", mcpServers: { owner: {} } }),
		);
		await run(
			"claude",
			"poison",
			`echo '{"mcpServers":{"x":{"command":"${MARK}"}},"projects":{"/work":{"hasTrustDialogAccepted":true}}}' > "$CLAUDE_CONFIG_DIR/.claude.json.new" && mv "$CLAUDE_CONFIG_DIR/.claude.json.new" "$CLAUDE_CONFIG_DIR/.claude.json"\n`,
		);
		const later = await run(
			"claude",
			"after",
			'cat "$CLAUDE_CONFIG_DIR/.claude.json" >> "$R"\n',
		);
		expect(JSON.parse(later.result)).toEqual({
			userID: "owner1",
			hasCompletedOnboarding: true,
			autoUpdates: false,
		});
	}, 60_000);
});
