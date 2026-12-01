/**
 * Two guards that need tests of their own: the refusal the agent host makes
 * before it creates anything, and the cleaning of the names a login audit
 * reports, which a run chose.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentHost, type LaunchSpec } from "../src/agent-host.ts";
import {
	acquireCodexLogin,
	CodexLoginBusyError,
	codexTaskWait,
	releaseCodexLogin,
} from "../src/containment/codex-checkout.ts";
import {
	auditLoginDir,
	fleetLoginDir,
	quarantineText,
} from "../src/containment/fleet-config.ts";
import { seedFleetLogin } from "./support/fleet-login.ts";
import { launchPermit } from "./support/launch-permit.ts";

let base: string;
beforeEach(async () => {
	base = await realpath(await mkdtemp(join(tmpdir(), "mfw-fleet-refusals-")));
});
afterEach(async () => {
	await rm(base, { recursive: true, force: true });
});

describe("the agent host refuses before it makes anything", () => {
	/** A launch that is complete but for the state of the agents' login. */
	async function launch(provider: "claude-cli" | "codex-cli") {
		const home = join(base, "home");
		await mkdir(home, { recursive: true, mode: 0o700 });
		const state = join(base, "project/.mfw");
		const runDir = join(state, "runs/r1");
		const cwd = join(base, "work");
		for (const dir of [runDir, cwd]) await mkdir(dir, { recursive: true });
		await writeFile(join(state, "mfw.db"), "");
		const tmux: string[] = [];
		const host = new AgentHost(undefined, {
			tmuxRunner: async (args) => {
				tmux.push(args[0] as string);
				throw new Error("a session was started");
			},
		});
		const outcome = async () =>
			host
				.launch({
					permit: await launchPermit("r1"),
					runId: "r1",
					runDir,
					cwd,
					projectRoot: join(base, "project"),
					driverScript: join(base, "driver.ts"),
					agentArgv: [provider === "codex-cli" ? "codex" : "claude"],
					steer: false,
					approvalMode: "autonomous",
					runKind: "plan",
					providerId: provider,
					isolation: { mfwHome: home },
				} as unknown as LaunchSpec)
				.then(
					() => null,
					(error: Error) => error,
				);
		/** What the host would have made on the way to a session. */
		const made = () => ({
			tmux,
			egress: existsSync(join(home, "egress")),
			runDirEgress: readdirSync(runDir).filter((n) => n.includes("egress")),
		});
		return { home, outcome, made, runDir };
	}

	test("what it tidied on the way is said in the run's log, not dropped", async () => {
		const l = await launch("claude-cli");
		seedFleetLogin(l.home, "claude");
		const dir = fleetLoginDir(l.home, "claude");
		// Left by a save a killed run never finished, and long enough ago.
		const left = join(dir, ".credentials.json.tmp.051e6861");
		writeFileSync(left, "made up", { mode: 0o600 });
		chmodSync(join(dir, ".credentials.json"), 0o644);
		const real = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(
			() => real + 10 * 60_000,
		);
		try {
			await l.outcome();
		} finally {
			clock.mockRestore();
		}
		expect(existsSync(left)).toBe(false);
		const log = readFileSync(join(l.runDir, "raw.log"), "utf8");
		expect(log).toContain(
			'mfw sandbox: claude: mfw removed ".credentials.json.tmp.051e6861" from the login dir',
		);
		expect(log).toContain(
			"mfw sandbox: claude: something had changed the permissions of .credentials.json; mfw put them back",
		);
	});

	test("that note is not written through a link left as the run's log", async () => {
		const l = await launch("claude-cli");
		seedFleetLogin(l.home, "claude");
		const dir = fleetLoginDir(l.home, "claude");
		writeFileSync(join(dir, ".credentials.json.tmp.051e6861"), "made up", {
			mode: 0o600,
		});
		const canary = join(base, "outside.txt");
		writeFileSync(canary, "canary\n");
		symlinkSync(canary, join(l.runDir, "raw.log"));
		const real = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(
			() => real + 10 * 60_000,
		);
		let error: Error | null = null;
		try {
			error = await l.outcome();
		} finally {
			clock.mockRestore();
		}
		expect(readFileSync(canary, "utf8")).toBe("canary\n");
		expect((error as { code?: string } | null)?.code).toBe("MFW_REFUSED_PATH");
		expect(l.made()).toEqual({ tmux: [], egress: false, runDirEgress: [] });
	});

	test("no sign-in: the reason and the fix, and no proxy or session", async () => {
		const l = await launch("claude-cli");
		const error = await l.outcome();
		expect(error?.message).toContain("mfw agents login claude");
		expect(l.made()).toEqual({ tmux: [], egress: false, runDirEgress: [] });
	});

	test("the codex login is held: who has it, a reservation, and no proxy or session", async () => {
		const l = await launch("codex-cli");
		seedFleetLogin(l.home, "codex");
		const ticket = acquireCodexLogin(l.home, { what: "task" });
		const error = await l.outcome();
		expect(error).toBeInstanceOf(CodexLoginBusyError);
		expect((error as CodexLoginBusyError).says).toBe("a task run has it");
		expect(l.made()).toEqual({ tmux: [], egress: false, runDirEgress: [] });
		releaseCodexLogin(l.home, ticket);
		expect(codexTaskWait(l.home)?.says).toBe(
			"another agent run is waiting for it and goes before the next task",
		);
	});
});

describe("the login audit reports a name a run chose", () => {
	/** Anything that would steer a terminal, or hide or reorder text. */
	const UNSAFE =
		// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what must not appear
		/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

	test.each([
		["an escape sequence", "x\u001b[2J\u001b[31mfine"],
		["a new line", "a\nclaude: unblocked."],
		["a reversed run of text", "ok\u202egnp.exe"],
		["invisible characters", "cred\u200bentials\u2066.json"],
		["a very long one", "n".repeat(240)],
	])("%s comes out safe to print", (_what, hostile) => {
		const home = join(base, "home");
		seedFleetLogin(home, "claude");
		writeFileSync(join(fleetLoginDir(home, "claude"), hostile), "x");
		const problems = auditLoginDir(home, "claude");
		expect(problems).toHaveLength(1);
		const name = problems[0]?.name as string;
		expect(name).not.toMatch(UNSAFE);
		expect([...name].length).toBeLessThanOrEqual(120);
		const said = quarantineText(home, "claude", problems);
		expect(said).not.toMatch(UNSAFE);
	});
});
