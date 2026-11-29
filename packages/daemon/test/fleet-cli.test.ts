/** `mfw agents`, with stand-in CLIs. No real CLI and no real login. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acquireCodexLogin,
	readCodexHold,
	releaseCodexLogin,
} from "../src/containment/codex-checkout.ts";
import {
	type FleetCliDeps,
	liveFleetCliDeps,
	ownerCliEnv,
	runAgentsCommand,
} from "../src/containment/fleet-cli.ts";
import {
	checkFleetLogin,
	fleetLoginDir,
	fleetRefreshDir,
	fleetTemplateDir,
	readCodexLoginKind,
	writeCodexLoginKind,
} from "../src/containment/fleet-config.ts";
import {
	readAccountPin,
	writeAccountPin,
} from "../src/containment/fleet-pin.ts";
import { FAKE_ORG, seedFleetLogin } from "./support/fleet-login.ts";

let base: string;
let home: string;
let output: string[];

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "mfw-agents-cli-")));
	home = join(base, "mfw");
	mkdirSync(home, { mode: 0o700 });
	output = [];
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

interface Call {
	argv: string[];
	env: Record<string, string>;
	cwd: string;
}

function deps(
	standIn: (call: Call) => number = () => 0,
	over: Partial<FleetCliDeps> = {},
) {
	const calls: Call[] = [];
	const asked: string[] = [];
	const value: FleetCliDeps = {
		home,
		env: {
			HOME: "/users/owner",
			PATH: "/bin",
			LC_ALL: "C",
			CLAUDECODE: "1",
			CLAUDE_CODE_SESSION_ID: "parent",
			CLAUDE_CODE_MESSAGING_TOKEN: "parent",
			CLAUDE_CONFIG_DIR: "/users/owner/.claude",
			CODEX_HOME: "/users/owner/.codex",
			ANTHROPIC_API_KEY: "made-up",
			OPENAI_API_KEY: "made-up",
			GITHUB_TOKEN: "made-up",
		},
		out: (l) => output.push(l),
		err: (l) => output.push(l),
		isTerminal: () => true,
		confirm: async (question) => {
			asked.push(question);
			return true;
		},
		findBinary: (name) => `/trusted/${name}`,
		version: async () => "2.1.332",
		run: async (argv, env, cwd) => {
			const call = { argv, env, cwd };
			calls.push(call);
			return standIn(call);
		},
		capture: async () => ({
			exitCode: 0,
			stdout: "Logged in using ChatGPT\n",
			stderr: "",
		}),
		...over,
	};
	return { value, calls, asked };
}

const text = () => output.join("\n");
const put = (path: string, content: string, mode = 0o600) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content, { mode });
	chmodSync(path, mode);
};
const claudeLogin = (env: Record<string, string>) =>
	join(env.CLAUDE_SECURESTORAGE_CONFIG_DIR as string, ".credentials.json");
const under = (dir: string, path: string) => path.startsWith(`${dir}/`);

test("a login or refresh gets only the owner's plain environment", () => {
	expect(ownerCliEnv(deps().value.env)).toEqual({
		HOME: "/users/owner",
		PATH: "/bin",
		LC_ALL: "C",
	});
});

describe("status", () => {
	test("says what is missing and how to log in", async () => {
		expect(await runAgentsCommand(["status"], deps().value)).toBe(1);
		expect(text()).toContain("mfw agents login claude");
		expect(text()).toContain("mfw agents login codex");
	});

	test("is quiet about a good login, and never prints its content", async () => {
		seedFleetLogin(home, "claude", "codex");
		expect(await runAgentsCommand(["status"], deps().value)).toBe(0);
		expect(text()).toContain("never opened");
		expect(text()).not.toContain("not-a-credential");
		expect(text()).toContain("none verified");
		expect(text()).toMatch(/agent layout [0-9a-f]{12}/);
	});

	test("points at `migrate` for a login from the old layout, as the doctor does", async () => {
		put(join(home, "agents/codex/auth.json"), "x");
		await runAgentsCommand(["status", "codex"], deps().value);
		expect(text()).toContain("from the old layout");
		expect(text()).toContain("mfw agents migrate codex");
		const check = checkFleetLogin(home, "codex");
		expect(check.state !== "ready" && check.fix).toContain(
			"mfw agents migrate codex",
		);
	});

	test("names what blocks a CLI, and clear refuses until it is gone", async () => {
		seedFleetLogin(home);
		const planted = join(fleetLoginDir(home, "claude"), "settings.json");
		writeFileSync(planted, "{}");
		expect(await runAgentsCommand(["status", "claude"], deps().value)).toBe(1);
		expect(text()).toContain("BLOCKED: ");
		expect(text()).toContain('"settings.json"');
		expect(await runAgentsCommand(["clear", "claude"], deps().value)).toBe(1);
		rmSync(planted);
		expect(await runAgentsCommand(["clear", "claude"], deps().value)).toBe(0);
		expect(await runAgentsCommand(["status", "claude"], deps().value)).toBe(0);
	});
});

describe("login", () => {
	test.each([
		"login",
		"refresh",
		"migrate",
	])("%s needs the owner at a terminal, and runs nothing without one", async (command) => {
		put(join(home, "agents/claude/.credentials.json"), "x");
		const d = deps(undefined, { isTerminal: () => false });
		expect(await runAgentsCommand([command, "claude"], d.value)).toBe(2);
		expect(d.calls).toEqual([]);
		expect(d.asked).toEqual([]);
		expect(existsSync(join(home, "agents/claude/.credentials.json"))).toBe(
			true,
		);
	});

	test("claude signs in into new directories, never one a run or the template uses", async () => {
		seedFleetLogin(home);
		put(
			join(fleetTemplateDir(home, "claude"), ".claude.json"),
			JSON.stringify({ lastOnboardingVersion: "2.0.0", userID: "before" }),
		);
		const d = deps(({ env }) => {
			put(claudeLogin(env), "new made up\n");
			put(
				join(env.CLAUDE_CONFIG_DIR as string, ".claude.json"),
				JSON.stringify({
					userID: "fresh",
					mcpServers: { x: {} },
					oauthAccount: {
						accountUuid: "made-up-1",
						organizationUuid: FAKE_ORG,
					},
				}),
			);
			// A CLI that syncs the account's skills while signing in.
			put(join(env.CLAUDE_CONFIG_DIR as string, "skills/s/SKILL.md"), "x");
			return 0;
		});
		expect(await runAgentsCommand(["login", "claude"], d.value)).toBe(0);
		const env = d.calls[0]?.env as Record<string, string>;
		expect(d.calls[0]?.argv).toEqual(["/trusted/claude"]);
		for (const dir of [
			env.CLAUDE_CONFIG_DIR as string,
			env.CLAUDE_SECURESTORAGE_CONFIG_DIR as string,
		]) {
			expect(under(join(home, "agents/claude"), dir)).toBe(true);
			expect(dir).not.toContain("/template");
			expect(dir).not.toBe(fleetLoginDir(home, "claude"));
			expect(existsSync(dir)).toBe(false);
		}
		const login = join(fleetLoginDir(home, "claude"), ".credentials.json");
		expect(readFileSync(login, "utf8")).toBe("new made up\n");
		expect(statSync(login).mode & 0o777).toBe(0o600);
		// Only the allow-listed account keys reach the template.
		const template = fleetTemplateDir(home, "claude");
		expect(
			JSON.parse(readFileSync(join(template, ".claude.json"), "utf8")),
		).toEqual({
			userID: "fresh",
			lastOnboardingVersion: "2.0.0",
			oauthAccount: { accountUuid: "made-up-1", organizationUuid: FAKE_ORG },
			hasCompletedOnboarding: true,
			autoUpdates: false,
		});
		expect(existsSync(join(template, "skills"))).toBe(false);
		expect(existsSync(d.calls[0]?.cwd as string)).toBe(false);
	});

	test("a claude that ignores the login dir variable is not accepted", async () => {
		const d = deps(({ env }) => {
			put(join(env.CLAUDE_CONFIG_DIR as string, ".credentials.json"), "x\n");
			return 0;
		});
		expect(await runAgentsCommand(["login", "claude"], d.value)).toBe(1);
		expect(text()).toContain("may not support CLAUDE_SECURESTORAGE_CONFIG_DIR");
		expect(readdirSync(fleetLoginDir(home, "claude"))).toEqual([]);
		expect(readdirSync(join(home, "agents/claude")).sort()).toEqual([
			"login",
			"template",
		]);
	});

	test.each([
		["a link", (p: string) => symlinkSync(join(base, "outside"), p)],
		[
			"a second name of another file",
			(p: string) => linkSync(join(base, "outside"), p),
		],
	] as const)("a login the CLI left as %s is refused", async (_n, make) => {
		put(join(base, "outside"), "OUTSIDE\n", 0o644);
		const d = deps(({ env }) => {
			make(claudeLogin(env));
			return 0;
		});
		expect(await runAgentsCommand(["login", "claude"], d.value)).toBe(1);
		expect(statSync(join(base, "outside")).mode & 0o777).toBe(0o644);
		expect(readdirSync(fleetLoginDir(home, "claude"))).toEqual([]);
	});

	test("a link planted where the login goes is replaced, never followed", async () => {
		seedFleetLogin(home);
		const target = join(base, "owner-file");
		put(target, "ORIGINAL\n", 0o644);
		const login = join(fleetLoginDir(home, "claude"), ".credentials.json");
		rmSync(login);
		symlinkSync(target, login);
		const d = deps(({ env }) => {
			put(claudeLogin(env), "NEW\n");
			return 0;
		});
		await runAgentsCommand(["login", "claude"], d.value);
		expect(readFileSync(target, "utf8")).toBe("ORIGINAL\n");
		expect(lstatSync(login).isFile()).toBe(true);
	});

	test("codex records the kind of the fresh login and moves only the login file", async () => {
		seedFleetLogin(home, "codex");
		const root = fleetLoginDir(home, "codex");
		let staging = "";
		const looked: string[] = [];
		const d = deps(
			({ env }) => {
				staging = env.CODEX_HOME as string;
				expect(staging).not.toBe(root);
				expect(env.CODEX_SQLITE_HOME).toBe(staging);
				put(join(staging, "auth.json"), "new made up\n", 0o644);
				put(join(staging, "config.toml"), "x");
				mkdirSync(join(staging, "log"));
				return 0;
			},
			{
				capture: async (argv, env) => {
					looked.push(`${argv.slice(1).join(" ")} ${env.CODEX_HOME}`);
					return {
						exitCode: 0,
						stdout: "Logged in using an API key - x",
						stderr: "",
					};
				},
			},
		);
		expect(await runAgentsCommand(["login", "codex"], d.value)).toBe(0);
		expect(d.calls[0]?.argv).toEqual(["/trusted/codex", "login"]);
		// Asked about the new login, never about the one runs can write.
		expect(looked).toEqual([`login status ${staging}`]);
		expect(readCodexLoginKind(home)).toBe("api-key");
		expect(readdirSync(root)).toEqual(["auth.json"]);
		expect(readFileSync(join(root, "auth.json"), "utf8")).toBe("new made up\n");
		expect(statSync(join(root, "auth.json")).mode & 0o777).toBe(0o600);
		expect(existsSync(staging)).toBe(false);
	});

	test("a failed codex login changes nothing", async () => {
		seedFleetLogin(home, "codex");
		expect(
			await runAgentsCommand(["login", "codex"], deps(() => 1).value),
		).toBe(1);
		expect(readdirSync(fleetLoginDir(home, "codex"))).toEqual(["auth.json"]);
		expect(readdirSync(join(home, "agents/codex")).sort()).toEqual([
			"login",
			"template",
		]);
	});

	test("what an interrupted sign-in left is removed by the next one", async () => {
		const left = join(home, "agents/codex/login-staging-abc");
		put(join(left, "auth.json"), "left over\n");
		await runAgentsCommand(["login", "codex"], deps(() => 130).value);
		expect(existsSync(left)).toBe(false);
	});

	test("an untrusted binary is never run", async () => {
		const d = deps(undefined, { findBinary: () => null });
		expect(await runAgentsCommand(["login", "claude"], d.value)).toBe(1);
		expect(d.calls).toEqual([]);
	});
});

/** The names the real CLIs were seen to make while they signed in. */
describe("what the real CLIs leave beside a sign-in", () => {
	const leaveClaude = (dir: string) => {
		for (const name of ["051e6861", "3a2f503b"]) {
			put(join(dir, `.credentials.json.tmp.${name}`), "half");
		}
		mkdirSync(join(dir, ".storage-write.lock"));
	};
	const leaveCodex = (dir: string) => {
		for (const name of [".auth-ZR5iDQ", "auth.json.lock", "auth.lock"]) {
			put(join(dir, name), "half");
		}
		for (const name of ["log", "tmp"]) mkdirSync(join(dir, name));
	};

	test("claude: login ends ready, and only the login is stored", async () => {
		const d = deps(({ env }) => {
			put(claudeLogin(env), "made up\n");
			leaveClaude(env.CLAUDE_SECURESTORAGE_CONFIG_DIR as string);
			put(
				join(env.CLAUDE_CONFIG_DIR as string, ".claude.json"),
				JSON.stringify({ oauthAccount: { organizationUuid: FAKE_ORG } }),
			);
			return 0;
		});
		expect(await runAgentsCommand(["login", "claude"], d.value)).toBe(0);
		expect(readdirSync(fleetLoginDir(home, "claude"))).toEqual([
			".credentials.json",
		]);
		expect(text()).not.toContain("BLOCKED");
	});

	test("codex: login ends ready, and only the login is stored", async () => {
		const d = deps(({ env }) => {
			put(join(env.CODEX_HOME as string, "auth.json"), "made up\n");
			leaveCodex(env.CODEX_HOME as string);
			return 0;
		});
		expect(await runAgentsCommand(["login", "codex"], d.value)).toBe(0);
		expect(readdirSync(fleetLoginDir(home, "codex"))).toEqual(["auth.json"]);
		expect(text()).not.toContain("BLOCKED");
	});

	test("migrate moves only the logins, and nothing else of the old layout blocks", async () => {
		put(join(home, "agents/claude/.credentials.json"), "made up\n");
		leaveClaude(join(home, "agents/claude"));
		put(join(home, "agents/codex/auth.json"), "made up\n");
		leaveCodex(join(home, "agents/codex"));
		expect(await runAgentsCommand(["migrate"], deps().value)).toBe(0);
		expect(readdirSync(fleetLoginDir(home, "claude"))).toEqual([
			".credentials.json",
		]);
		expect(readdirSync(fleetLoginDir(home, "codex"))).toEqual(["auth.json"]);
		expect(text()).not.toContain("BLOCKED");
	});

	test("status says nothing blocks while another run's save is under way", async () => {
		seedFleetLogin(home);
		leaveClaude(fleetLoginDir(home, "claude"));
		expect(await runAgentsCommand(["status", "claude"], deps().value)).toBe(0);
		expect(text()).not.toContain("BLOCKED");
	});
});

describe("migrate", () => {
	const old = () => join(home, "agents/claude/.credentials.json");
	const moved = () => join(home, "agents/claude/login/.credentials.json");

	test("moves each old login by name, mode 600, once the owner agrees", async () => {
		put(old(), "made up\n", 0o644);
		put(join(home, "agents/codex/auth.json"), "made up too\n", 0o000);
		const ino = statSync(old()).ino;
		const d = deps();
		expect(await runAgentsCommand(["migrate"], d.value)).toBe(0);
		expect(d.asked).toHaveLength(2);
		expect(d.calls).toEqual([]);
		expect([statSync(moved()).ino, statSync(moved()).mode & 0o777]).toEqual([
			ino,
			0o600,
		]);
		expect(existsSync(old())).toBe(false);
		// Moved, but claude waits until mfw knows whose login it is.
		expect(checkFleetLogin(home, "claude")).toMatchObject({
			state: "partial",
			fix: expect.stringContaining("mfw agents pin claude"),
		});
		expect(checkFleetLogin(home, "codex").state).toBe("ready");
		expect(text()).not.toContain("made up");
		// Nothing says what kind it is, so the one-run limit stays.
		expect(readCodexLoginKind(home)).toBe("unknown");
	});

	test("does nothing without a yes", async () => {
		put(old(), "x\n");
		const d = deps(undefined, { confirm: async () => false });
		expect(await runAgentsCommand(["migrate", "claude"], d.value)).toBe(1);
		expect(existsSync(old())).toBe(true);
		expect(existsSync(moved())).toBe(false);
	});

	test.each([
		["a link", () => symlinkSync(join(base, "outside"), old())],
		["a second name", () => linkSync(join(base, "outside"), old())],
		["a directory", () => mkdirSync(old())],
	] as const)("refuses %s and follows nothing", async (_n, make) => {
		put(join(base, "outside"), "OUTSIDE\n", 0o644);
		mkdirSync(join(home, "agents/claude"), { recursive: true });
		make();
		expect(await runAgentsCommand(["migrate", "claude"], deps().value)).toBe(1);
		expect(existsSync(moved())).toBe(false);
		expect(statSync(join(base, "outside")).mode & 0o777).toBe(0o644);
	});

	test("never overwrites a login that is already there", async () => {
		seedFleetLogin(home);
		put(old(), "older\n");
		expect(await runAgentsCommand(["migrate", "claude"], deps().value)).toBe(1);
		expect(readFileSync(moved(), "utf8")).toBe("not-a-credential\n");
		expect(existsSync(old())).toBe(true);
	});

	test("login offers the move first, so the owner need not sign in again", async () => {
		put(old(), "x\n");
		const d = deps();
		// 1: moved, and not usable until the account is pinned, which it says.
		expect(await runAgentsCommand(["login", "claude"], d.value)).toBe(1);
		expect(d.calls).toEqual([]);
		expect(existsSync(moved())).toBe(true);
		expect(text()).toContain("mfw agents pin claude");
	});
});

describe("refresh", () => {
	const template = (cli: "claude" | "codex" = "claude") =>
		fleetTemplateDir(home, cli);
	const own = (cli: "claude" | "codex" = "claude") =>
		join(fleetRefreshDir(home, cli), "login");

	/** Signs in when it has no login, else writes `downloads` into its config. */
	const syncing =
		(downloads: (config: string) => void) =>
		({ env }: Call) => {
			const config = (env.CLAUDE_CONFIG_DIR ?? env.CODEX_HOME) as string;
			const login = env.CLAUDE_CONFIG_DIR
				? claudeLogin(env)
				: join(config, "auth.json");
			if (!existsSync(login)) {
				put(login, "update's own\n");
				return 0;
			}
			downloads(config);
			return 0;
		};

	const download = (config: string) => {
		put(join(config, "skills/new/SKILL.md"), "be helpful\n");
		put(join(config, "skills/new/run.sh"), "#!/bin/sh\n", 0o755);
		put(join(config, "plugins/p/hooks/start"), "x\n");
		put(join(config, "settings.json"), '{"hooks":{}}\n');
		put(join(config, "history.jsonl"), "h\n");
		put(join(config, ".claude.json"), '{"mcpServers":{}}\n');
		symlinkSync("/etc/hostname", join(config, "skills/new/link"));
	};

	test("signs in with a login of its own, and never touches what runs can write", async () => {
		seedFleetLogin(home);
		const d = deps(syncing(download));
		expect(await runAgentsCommand(["refresh", "claude"], d.value)).toBe(0);
		expect(d.calls).toHaveLength(2);
		for (const { env } of d.calls) {
			expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(own());
			expect(
				under(fleetRefreshDir(home, "claude"), env.CLAUDE_CONFIG_DIR as string),
			).toBe(true);
		}
		expect(d.calls[1]?.argv).toEqual([
			"/trusted/claude",
			"-p",
			"say ok",
			"--tools",
			"",
			"--strict-mcp-config",
			"--settings",
			'{"disableAllHooks":true}',
		]);
		// Downloads are the point here: no run-time switch turns them off.
		expect(d.calls[1]?.env.DISABLE_AUTOUPDATER).toBeUndefined();
		expect(existsSync(join(own(), ".credentials.json"))).toBe(true);
	});

	test("works without any run login", async () => {
		const d = deps(syncing(download));
		await runAgentsCommand(["refresh", "claude"], d.value);
		expect(existsSync(join(template(), "skills/new/SKILL.md"))).toBe(true);
	});

	test("shows every change with hashes, names what can run, then asks", async () => {
		put(join(template(), "skills/old/SKILL.md"), "old\n");
		put(join(template(), "CLAUDE.md"), "mine\n");
		let shownWhenAsked = "";
		const d = deps(
			syncing((config) => {
				download(config);
				put(join(config, "CLAUDE.md"), "changed\n");
				rmSync(join(config, "skills/old"), { recursive: true });
			}),
			{
				confirm: async () => {
					shownWhenAsked = text();
					// Nothing has been applied yet.
					expect(readFileSync(join(template(), "CLAUDE.md"), "utf8")).toBe(
						"mine\n",
					);
					return true;
				},
			},
		);
		await runAgentsCommand(["refresh", "claude"], d.value);
		const line = (path: string) =>
			shownWhenAsked.split("\n").find((l) => l.includes(`"${path}"`)) ?? "";
		expect(line("skills/new/SKILL.md")).toMatch(
			/added +"[^"]+" +sha256 [0-9a-f]{16}$/,
		);
		expect(line("CLAUDE.md")).toMatch(
			/changed +"CLAUDE\.md" +sha256 [0-9a-f]{16} -> [0-9a-f]{16}$/,
		);
		expect(line("skills/old/SKILL.md")).toMatch(/removed/);
		for (const path of [
			"skills/new/run.sh",
			"plugins/p/hooks/start",
			"settings.json",
		]) {
			expect(line(path)).toContain("[CAN RUN CODE]");
		}
		expect(shownWhenAsked).toContain('"skills/new/link": is a link');
		expect(shownWhenAsked).toContain("3 added or changed file(s) can run code");
		// What is not a template entry is neither shown nor taken.
		expect(shownWhenAsked).not.toContain("history.jsonl");
		expect(shownWhenAsked).not.toContain('".claude.json"');
		expect(existsSync(join(template(), "history.jsonl"))).toBe(false);
		expect(existsSync(join(template(), ".claude.json"))).toBe(false);
		expect(existsSync(join(template(), "skills/new/link"))).toBe(false);
		expect(existsSync(join(template(), "skills/old"))).toBe(false);
		expect(readFileSync(join(template(), "CLAUDE.md"), "utf8")).toBe(
			"changed\n",
		);
		expect(
			statSync(join(template(), "skills/new/run.sh")).mode & 0o111,
		).not.toBe(0);
	});

	test("without a yes the template is unchanged", async () => {
		put(join(template(), "CLAUDE.md"), "mine\n");
		const d = deps(syncing(download), { confirm: async () => false });
		expect(await runAgentsCommand(["refresh", "claude"], d.value)).toBe(1);
		expect(readdirSync(template())).toEqual(["CLAUDE.md"]);
		expect(existsSync(join(fleetRefreshDir(home, "claude"), "pending"))).toBe(
			false,
		);
	});

	test("applies exactly what was shown, whatever is written meanwhile", async () => {
		let work = "";
		const d = deps(
			syncing((config) => {
				work = config;
				put(join(config, "CLAUDE.md"), "shown\n");
			}),
			{
				confirm: async () => {
					put(join(work, "CLAUDE.md"), "swapped after showing\n");
					return true;
				},
			},
		);
		await runAgentsCommand(["refresh", "claude"], d.value);
		expect(readFileSync(join(template(), "CLAUDE.md"), "utf8")).toBe("shown\n");
	});

	test("a template edited while the owner reads is left alone", async () => {
		const d = deps(syncing(download), {
			confirm: async () => {
				put(join(template(), "CLAUDE.md"), "edited meanwhile\n");
				return true;
			},
		});
		expect(await runAgentsCommand(["refresh", "claude"], d.value)).toBe(1);
		expect(readdirSync(template())).toEqual(["CLAUDE.md"]);
	});

	test("a hostile file name is shown as quoted data", async () => {
		const d = deps(
			syncing((config) => {
				put(join(config, "skills/a\u001b[2K‮\nb"), "x");
			}),
			{ confirm: async () => false },
		);
		await runAgentsCommand(["refresh", "claude"], d.value);
		for (const line of output) {
			for (const raw of ["\u001b", "‮", "\n"]) {
				expect(line.includes(raw)).toBe(false);
			}
		}
	});

	test("nothing to change asks nothing", async () => {
		const d = deps(syncing(() => {}));
		expect(await runAgentsCommand(["refresh", "claude"], d.value)).toBe(1);
		expect(d.asked).toEqual([]);
		expect(text()).toContain("needs no change");
	});

	test("codex keeps its update login outside every config dir between runs", async () => {
		seedFleetLogin(home, "codex");
		const homes: string[] = [];
		const d = deps((call) => {
			homes.push(call.env.CODEX_HOME as string);
			return syncing((config) => {
				expect(existsSync(join(config, "auth.json"))).toBe(true);
				put(join(config, "skills/s/SKILL.md"), "x\n");
			})(call);
		});
		await runAgentsCommand(["refresh", "codex"], d.value);
		expect(homes).toHaveLength(2);
		for (const dir of homes) {
			expect(under(fleetRefreshDir(home, "codex"), dir)).toBe(true);
		}
		expect(d.calls[1]?.argv).toContain("read-only");
		expect(readdirSync(own("codex"))).toEqual(["auth.json"]);
		expect(existsSync(join(template("codex"), "auth.json"))).toBe(false);
		expect(readdirSync(fleetLoginDir(home, "codex"))).toEqual(["auth.json"]);
		expect(
			readFileSync(join(fleetLoginDir(home, "codex"), "auth.json"), "utf8"),
		).toBe("not-a-credential\n");
	});

	test("codex gets its update login back even when the run fails", async () => {
		let n = 0;
		const d = deps((call) => (++n === 1 ? syncing(() => {})(call) : 1));
		expect(await runAgentsCommand(["refresh", "codex"], d.value)).toBe(1);
		expect(readdirSync(own("codex"))).toEqual(["auth.json"]);
		expect(existsSync(join(fleetRefreshDir(home, "codex"), "work"))).toBe(
			false,
		);
	});

	test("a login a killed update left lent out is taken back first", async () => {
		put(
			join(fleetRefreshDir(home, "codex"), "work/auth.json"),
			"update's own\n",
		);
		const d = deps(syncing(() => {}));
		await runAgentsCommand(["refresh", "codex"], d.value);
		// No second sign-in was needed.
		expect(d.calls).toHaveLength(1);
		expect(readdirSync(own("codex"))).toEqual(["auth.json"]);
	});
});

describe("what the owner is shown is all that is applied", () => {
	const template = () => fleetTemplateDir(home, "claude");
	const work = () => join(fleetRefreshDir(home, "claude"), "work");
	/** Signs in when there is no update login, else writes into the config. */
	const syncing =
		(downloads: (config: string) => void) =>
		({ env }: Call) => {
			const login = claudeLogin(env);
			if (!existsSync(login)) put(login, "update's own\n");
			else downloads(env.CLAUDE_CONFIG_DIR as string);
			return 0;
		};
	const refresh = (
		downloads: (config: string) => void,
		confirm: () => Promise<boolean> = async () => true,
	) =>
		runAgentsCommand(
			["refresh", "claude"],
			deps(syncing(downloads), { confirm }).value,
		);

	test("a change of the execute bit alone is listed, marked and applied", async () => {
		put(join(template(), "skills/s/tool"), "same bytes\n", 0o600);
		let shown = "";
		await refresh(
			(config) => chmodSync(join(config, "skills/s/tool"), 0o700),
			async () => {
				shown = text();
				return true;
			},
		);
		const line = shown.split("\n").find((l) => l.includes('"skills/s/tool"'));
		expect(line).toMatch(
			/changed +"skills\/s\/tool" +sha256 ([0-9a-f]{16}) -> \1 \+x {2}\[CAN RUN CODE\]$/,
		);
		expect(statSync(join(template(), "skills/s/tool")).mode & 0o111).not.toBe(
			0,
		);
	});

	test("a link of the owner's that the update would remove is listed", async () => {
		put(join(base, "mine.md"), "mine\n");
		mkdirSync(join(template(), "skills"), { recursive: true });
		symlinkSync(join(base, "mine.md"), join(template(), "skills/linked"));
		symlinkSync(join(base, "mine.md"), join(template(), "CLAUDE.md"));
		let shown = "";
		await refresh(
			(config) => put(join(config, "skills/new/SKILL.md"), "x\n"),
			async () => {
				shown = text();
				return false;
			},
		);
		expect(shown).toContain(
			'removed "skills/linked": is a link (yours: "skills" is replaced as a whole)',
		);
		// An entry the update does not touch keeps its link, and says nothing.
		expect(shown).not.toContain('removed "CLAUDE.md"');
	});

	test.each([
		[
			"a file in the update",
			() => join(home, "agents/claude/refresh/pending/CLAUDE.md"),
		],
		[
			"a new link in the update",
			() => join(home, "agents/claude/refresh/pending/skills"),
		],
	] as const)("%s changed while the owner reads: nothing is applied", async (_what, at) => {
		const applied = await refresh(
			(config) => put(join(config, "CLAUDE.md"), "shown\n"),
			async () => {
				if (at().endsWith(".md")) put(at(), "never shown\n");
				else symlinkSync("/etc/hostname", at());
				return true;
			},
		);
		expect(applied).toBe(1);
		expect(text()).toContain(
			"changed while you were reading, so nothing was applied",
		);
		expect(existsSync(join(template(), "CLAUDE.md"))).toBe(false);
		expect(existsSync(work())).toBe(false);
	});

	test("look-alike names read differently, and no path is cut", async () => {
		const long = Array.from({ length: 8 }, () => "d".repeat(100)).join("/");
		await refresh(
			(config) => {
				put(join(config, "skills/run"), "a\n");
				put(join(config, "skills/r\u200bun"), "b\n");
				put(join(config, "skills/\u0440un"), "c\n");
				put(join(config, "skills", long, "end.md"), "d\n");
			},
			async () => false,
		);
		expect(text()).toContain('"skills/run"');
		expect(text()).toContain('"skills/r\\u{200b}un"');
		expect(text()).toContain('"skills/\\u{440}un"');
		expect(text()).toContain(`"skills/${long}/end.md"`);
		expect(/[^\x20-\x7e\n]/.test(text().replace(/^[^"]*$/gm, ""))).toBe(false);
	});
});

describe("the account pin", () => {
	const claudeSignIn = (account: Record<string, string>) =>
		deps(({ env }) => {
			put(claudeLogin(env), "made up\n");
			put(
				join(env.CLAUDE_CONFIG_DIR as string, ".claude.json"),
				JSON.stringify({ oauthAccount: account }),
			);
			return 0;
		});
	const OTHER = "99999999-8888-7777-6666-555555555555";

	test("comes from the fresh sign-in, and replaces the earlier one out loud", async () => {
		seedFleetLogin(home);
		const d = claudeSignIn({ organizationUuid: OTHER });
		expect(await runAgentsCommand(["login", "claude"], d.value)).toBe(0);
		expect(readAccountPin(home, "claude")).toBe(OTHER);
		expect(text()).toContain("another organisation than the last one");
	});

	test("a template left over from another account never supplies it", async () => {
		put(
			join(fleetTemplateDir(home, "claude"), ".claude.json"),
			JSON.stringify({ oauthAccount: { organizationUuid: OTHER } }),
		);
		const d = claudeSignIn({});
		expect(await runAgentsCommand(["login", "claude"], d.value)).toBe(1);
		expect(readAccountPin(home, "claude")).toBeNull();
		expect(text()).toContain("claude agents stay blocked");
		expect(checkFleetLogin(home, "claude").state).toBe("partial");
	});

	test("the owner can set it, after being asked", async () => {
		seedFleetLogin(home);
		const no = deps(undefined, { confirm: async () => false });
		expect(await runAgentsCommand(["pin", "claude", OTHER], no.value)).toBe(1);
		expect(readAccountPin(home, "claude")).toBe(FAKE_ORG);
		expect(await runAgentsCommand(["pin", "claude", OTHER], deps().value)).toBe(
			0,
		);
		expect(readAccountPin(home, "claude")).toBe(OTHER);
	});

	test("without an id it proposes the last sign-in's, and asks", async () => {
		seedFleetLogin(home);
		writeAccountPin(home, "claude", null);
		put(
			join(fleetTemplateDir(home, "claude"), ".claude.json"),
			JSON.stringify({ oauthAccount: { organizationUuid: OTHER } }),
		);
		const d = deps();
		expect(await runAgentsCommand(["pin", "claude"], d.value)).toBe(0);
		expect(d.asked).toHaveLength(1);
		expect(d.asked[0]).toContain(OTHER);
		expect(readAccountPin(home, "claude")).toBe(OTHER);
	});

	test.each([
		[["pin", "claude", "none"]],
		[["pin", "claude", "not-an-id"]],
		[["pin", "claude", `${OTHER}"\nallowManagedHooksOnly`]],
		[["pin", "codex"]],
	])("refuses %j", async (args) => {
		seedFleetLogin(home);
		expect(await runAgentsCommand(args, deps().value)).toBe(2);
		expect(readAccountPin(home, "claude")).toBe(FAKE_ORG);
		expect(readAccountPin(home, "codex")).toBeNull();
	});

	test("codex: status warns without one, and a new login drops it", async () => {
		seedFleetLogin(home, "codex");
		await runAgentsCommand(["status", "codex"], deps().value);
		expect(text()).toContain("account pin: none");
		await runAgentsCommand(["pin", "codex", OTHER], deps().value);
		expect(readAccountPin(home, "codex")).toBe(OTHER);
		const d = deps(({ env }) => {
			put(join(env.CODEX_HOME as string, "auth.json"), "new\n");
			return 0;
		});
		await runAgentsCommand(["login", "codex"], d.value);
		expect(readAccountPin(home, "codex")).toBeNull();
		expect(text()).toContain("pin was removed");
		await runAgentsCommand(["pin", "codex", OTHER], deps().value);
		await runAgentsCommand(["pin", "codex", "none"], deps().value);
		expect(readAccountPin(home, "codex")).toBeNull();
	});
});

describe("the owner's commands take the codex lane", () => {
	test.each([
		"login",
		"refresh",
		"migrate",
	])("%s holds it while it runs", async (command) => {
		if (command === "migrate") put(join(home, "agents/codex/auth.json"), "x\n");
		else seedFleetLogin(home, "codex");
		const held: (string | undefined)[] = [];
		const look = () => held.push(readCodexHold(home)?.what);
		const d = deps(
			({ env }) => {
				look();
				put(join(env.CODEX_HOME as string, "auth.json"), "made up\n");
				return 0;
			},
			{
				confirm: async () => {
					look();
					return true;
				},
			},
		);
		await runAgentsCommand([command, "codex"], d.value);
		expect(held.length).toBeGreaterThan(0);
		expect(new Set(held)).toEqual(new Set([command]));
		expect(readCodexHold(home)).toBeNull();
	});

	test("a failed command gives it back", async () => {
		await runAgentsCommand(["login", "codex"], deps(() => 1).value);
		expect(readCodexHold(home)).toBeNull();
	});

	test("claude commands never take it", async () => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		const d = deps(({ env }) => {
			put(claudeLogin(env), "made up\n");
			return 0;
		});
		await runAgentsCommand(["login", "claude"], d.value);
		expect(d.calls).toHaveLength(1);
		releaseCodexLogin(home, ticket);
	});
});

test.each([
	[[]],
	[["login"]],
	[["login", "gemini"]],
	[["status", "claude", "extra"]],
	[["delete", "claude"]],
])("refuses the arguments %j", async (args) => {
	const d = deps();
	expect(await runAgentsCommand(args, d.value)).toBe(2);
	expect(d.calls).toEqual([]);
});

test("an interrupt reaches the CLI and mfw still gets to clean up", async () => {
	const live = liveFleetCliDeps(home);
	const pending = live.run(
		["/bin/sh", "-c", "trap 'exit 0' INT; sleep 5 & wait"],
		{ PATH: process.env.PATH as string },
		base,
	);
	await Bun.sleep(300);
	process.emit("SIGINT", "SIGINT");
	expect(await pending).toBe(130);
	expect(process.listenerCount("SIGINT")).toBe(0);
});

/**
 * A claude from before the vendor's pages ask for may not apply the account
 * pin. Nothing else would say so, so the commands that speak of the pin do.
 */
describe("a claude too old to be trusted with the account pin", () => {
	const aged = (version: string | undefined, asked: string[] = []) =>
		deps(undefined, {
			version: async (binary) => {
				asked.push(binary);
				return version ?? null;
			},
		});

	test("status never claims claude refuses other logins", async () => {
		seedFleetLogin(home);
		expect(
			await runAgentsCommand(["status", "claude"], aged("2.1.332").value),
		).toBe(0);
		expect(text()).not.toContain("claude refuses any other login");
		expect(text()).toContain("claude is told to refuse any other login");
		expect(text()).toContain("not seen with the real CLI");
		expect(text()).toContain("claude 2.1.332: the version the pin was read in");
	});

	test.each([
		["2.1.298"],
		["2.1.9"],
		["2.0.999"],
		["1.9.9"],
	])("status is not ready with %s, and says what to do", async (version) => {
		seedFleetLogin(home);
		const asked: string[] = [];
		expect(
			await runAgentsCommand(["status", "claude"], aged(version, asked).value),
		).toBe(1);
		expect(asked).toEqual(["/trusted/claude"]);
		expect(text()).toContain(`claude ${version} is TOO OLD`);
		expect(text()).toContain("may not apply the account pin");
		expect(text()).toContain("update Claude Code to 2.1.299 or later");
		expect(text()).toContain("API key");
	});

	test.each([
		["2.1.299", "at or above 2.1.299"],
		["2.1.400", "newer than 2.1.332"],
		["3.0.0", "newer than 2.1.332"],
	])("%s is ready, with what is known of it", async (version, said) => {
		seedFleetLogin(home);
		expect(
			await runAgentsCommand(["status", "claude"], aged(version).value),
		).toBe(0);
		expect(text()).toContain(said);
		expect(text()).not.toContain("TOO OLD");
	});

	test.each([
		["a version that cannot be read", () => aged(undefined)],
		["no claude to ask", () => deps(undefined, { findBinary: () => null })],
	])("%s is said, never taken for new enough", async (_what, make) => {
		seedFleetLogin(home);
		await runAgentsCommand(["status", "claude"], make().value);
		expect(text()).toContain("cannot tell whether claude applies the pin");
		expect(text()).toContain("2.1.299 or later");
	});

	const NOT_CHECKED = "NOT CHECKED: mfw could not read claude's version";

	test("a version mfw cannot read is said as not checked, and as blocking nothing", async () => {
		seedFleetLogin(home);
		expect(
			await runAgentsCommand(["status", "claude"], aged(undefined).value),
		).toBe(0);
		expect(text()).toContain(NOT_CHECKED);
		expect(text()).toContain("mfw lets claude agents start all the same");
	});

	test("login says it could not check, before claude runs", async () => {
		let saidBeforeClaude: string | null = null;
		const d = deps(
			() => {
				saidBeforeClaude ??= text();
				return 1;
			},
			{ version: async () => null },
		);
		await runAgentsCommand(["login", "claude"], d.value);
		expect(saidBeforeClaude as string | null).toContain(NOT_CHECKED);
	});

	test("login refuses to sign it in, before it runs", async () => {
		const d = aged("2.1.250");
		expect(await runAgentsCommand(["login", "claude"], d.value)).toBe(1);
		expect(d.calls).toEqual([]);
		expect(text()).toContain("2.1.250 is TOO OLD");
		expect(text()).toContain("update Claude Code");
		expect(existsSync(fleetLoginDir(home, "claude"))).toBe(false);
	});

	test("pinning by hand warns of it too", async () => {
		seedFleetLogin(home);
		await runAgentsCommand(["pin", "claude", FAKE_ORG], aged("2.1.250").value);
		expect(text()).toContain("TOO OLD");
	});

	test("with no claude login there is nothing to pin, and nothing is run", async () => {
		const asked: string[] = [];
		await runAgentsCommand(["status"], aged("2.1.250", asked).value);
		expect(asked).toEqual([]);
	});

	test("codex is never asked for claude's version", async () => {
		seedFleetLogin(home, "codex");
		const asked: string[] = [];
		await runAgentsCommand(["status", "codex"], aged("0.1.0", asked).value);
		expect(asked).toEqual([]);
	});
});

/** An API key user who moved their login is told how to get concurrency back. */
describe("a codex login mfw did not sign in", () => {
	const ADVICE =
		"If it is an API key, sign in again with `mfw agents login codex` and Codex agents run side by side";

	test("migrate says so as it moves it", async () => {
		put(join(home, "agents/codex/auth.json"), "made up\n");
		await runAgentsCommand(["migrate", "codex"], deps().value);
		expect(text()).toContain("one Codex at a time");
		expect(text()).toContain(ADVICE);
		expect(text()).not.toContain("ChatGPT login");
	});

	test("and so does status", async () => {
		seedFleetLogin(home, "codex");
		await runAgentsCommand(["status", "codex"], deps().value);
		expect(text()).toContain(ADVICE);
	});

	test.each([
		"chatgpt",
		"api-key",
	] as const)("a %s sign-in mfw saw needs no such advice", async (kind) => {
		seedFleetLogin(home, "codex");
		writeCodexLoginKind(home, kind);
		await runAgentsCommand(["status", "codex"], deps().value);
		expect(text()).not.toContain(ADVICE);
	});
});
