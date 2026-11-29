// First: `agent-host.ts` reads the socket's name when it is loaded.
import "./support/tmux-test-socket.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentHost } from "../src/agent-host.ts";
import { createLocalExecutionTarget } from "../src/local-execution-target.ts";
import { silentLogger } from "../src/log.ts";
import { runOwnerToken } from "../src/ownership.ts";
import { seedFleetLogin } from "./support/fleet-login.ts";
import { PermittedAgentHost } from "./support/launch-permit.ts";
import { TEST_TMUX_SOCKET } from "./support/tmux-test-socket.ts";

/**
 * The tmux socket is the machine's, and a run id comes from a project's
 * database: a session another repository's run started is never touched.
 */

const base = await mkdtemp(join(tmpdir(), "mfw-session-own-"));
const tmux = (...args: string[]) =>
	Bun.spawnSync(["tmux", "-L", TEST_TMUX_SOCKET, ...args]);

afterAll(async () => {
	tmux("kill-server");
	await rm(base, { recursive: true, force: true });
});

describe("the host's exit record, kept under the run id alone", () => {
	test("is neither written nor read nor cleared for another repository's run folder", async () => {
		const runId = `rec${process.pid}`;
		const control = join(base, "control");
		const mine = join(base, "original", "runs", runId);
		const copy = join(base, "copy", "runs", runId);
		for (const dir of [mine, copy, control])
			await mkdir(dir, { recursive: true, mode: 0o700 });
		await mkdir(join(mine, "control"), { recursive: true });
		await mkdir(join(copy, "control"), { recursive: true });
		const host = new AgentHost(silentLogger(), { controlRoot: control });
		const script = join(control, `run-${runId}.sh`);
		const record = join(control, `exit-${runId}`);

		// With no launch script of its own, nothing is filed under the shared id.
		await host.kill(copy, runId, "manual");
		expect(await Bun.file(record).exists()).toBe(false);

		// The original is running: its script names its own folder.
		await writeFile(script, `exec cmd > '${join(mine, "raw.log")}'\n`);
		await host.kill(copy, runId, "manual");
		expect(await Bun.file(record).exists()).toBe(false);
		expect(await host.readExit(mine)).toEqual({ kind: "running" });

		// The copy keeps the host's word on its own kill, under its own folder;
		// reading it leaves the original's launch script where it is.
		await rm(join(copy, "exit"), { force: true });
		expect(await host.readExitEvidence(copy)).toEqual({
			exit: { kind: "killed", reason: "manual" },
			source: "host-exit-record",
		});
		expect(await Bun.file(script).exists()).toBe(true);
		expect(await host.readExit(mine)).toEqual({ kind: "running" });

		await writeFile(record, "exit:0");
		await host.readExit(copy);
		expect(await Bun.file(script).exists()).toBe(true);
		expect(await host.readExit(mine)).toEqual({ kind: "exit", code: 0 });
	});
});

describe("an exit record another folder's launch left under the run id", () => {
	for (const left of ["its launch script", "its launch record"] as const)
		test(`is not read or cleared while ${left} is there`, async () => {
			const runId = `left${process.pid}${left.length}`;
			const control = join(base, `control-${left.length}`);
			const mine = join(base, "original", "runs", runId);
			const copy = join(base, "copy", "runs", runId);
			for (const dir of [mine, copy, control])
				await mkdir(dir, { recursive: true, mode: 0o700 });
			const host = new AgentHost(silentLogger(), { controlRoot: control });
			const record = join(control, `exit-${runId}`);
			const evidence =
				left === "its launch script"
					? join(control, `run-${runId}.sh`)
					: join(control, `ran-${runId}.${runOwnerToken(mine)}`);
			await writeFile(evidence, `exec cmd > '${join(mine, "raw.log")}'\n`);
			// The original's run finished: the record under the id alone is its.
			await writeFile(record, "exit:0");

			expect(await host.readExit(copy)).toEqual({ kind: "running" });
			expect(await Bun.file(record).exists()).toBe(true);
			expect(await Bun.file(evidence).exists()).toBe(true);
			expect(await host.readExit(mine)).toEqual({ kind: "exit", code: 0 });
		});
});

describe("the processes a folder may signal", () => {
	test("unmarked ones only where this host recorded that folder, and no other, launched the id", async () => {
		const runId = `proc${process.pid}`;
		const control = join(base, "control-proc");
		await mkdir(control, { recursive: true, mode: 0o700 });
		const [mine, copy] = ["original", "copy"].map((n) =>
			join(base, n, "runs", runId),
		) as [string, string];
		const host = new AgentHost(silentLogger(), { controlRoot: control });
		const may = async (dir: string) =>
			(await host.processOwner(dir, runId)).unmarked;
		expect([await may(mine), await may(copy)]).toEqual([false, false]);

		await writeFile(
			join(control, `run-${runId}.sh`),
			`exec cmd > '${join(mine, "raw.log")}'\n`,
		);
		expect([await may(mine), await may(copy)]).toEqual([true, false]);

		// Reading the finished run removes the script and keeps what it said.
		await writeFile(join(control, `exit-${runId}`), "exit:0");
		await host.readExit(mine);
		expect(await Bun.file(join(control, `run-${runId}.sh`)).exists()).toBe(
			false,
		);
		expect([await may(mine), await may(copy)]).toEqual([true, false]);

		await writeFile(join(control, `ran-${runId}.${runOwnerToken(copy)}`), "");
		expect([await may(mine), await may(copy)]).toEqual([false, false]);
	});
});

describe("a launch under an id whose session another folder started", () => {
	test("is refused before any host record of that run is removed or replaced", async () => {
		const runId = `busy${process.pid}`;
		const control = join(base, "control-busy");
		await mkdir(control, { recursive: true, mode: 0o700 });
		const [mine, copy] = ["original", "copy"].map((n) =>
			join(base, n, "runs", runId),
		) as [string, string];
		for (const dir of [mine, copy]) await mkdir(dir, { recursive: true });
		// What every launch needs before it gets as far as the host's records.
		await writeFile(join(base, "copy", "mfw.db"), "");
		seedFleetLogin(base, "claude");
		tmux("new-session", "-d", "-s", `mfw_${runId}`, "-c", mine, "sleep 60");
		const script = join(control, `run-${runId}.sh`);
		const record = join(control, `exit-${runId}`);
		await writeFile(script, "the original's script\n");
		await writeFile(record, "exit:0");
		const host = new PermittedAgentHost(silentLogger(), {
			controlRoot: control,
			sandbox: { bwrapAvailable: async () => true },
		});

		await expect(
			host.launch({
				runId,
				runDir: copy,
				cwd: copy,
				projectRoot: base,
				driverScript: "unused",
				agentArgv: ["true"],
				steer: false,
				isolation: { mode: "bwrap", mfwHome: base, hidePaths: [] },
				runKind: "task",
				providerId: "claude-cli",
			}),
		).rejects.toThrow("started in another folder");

		expect(await Bun.file(script).text()).toBe("the original's script\n");
		expect(await Bun.file(record).text()).toBe("exit:0");
		tmux("kill-session", "-t", `=mfw_${runId}`);
	});
});

describe("a local session named after a run", () => {
	test("is only the project's whose run folder it was started in", async () => {
		const runId = `own${process.pid}`;
		const mine = join(base, "original", "runs", runId);
		const copy = join(base, "copy", "runs", runId);
		await mkdir(mine, { recursive: true });
		await mkdir(copy, { recursive: true });
		const host = new AgentHost(silentLogger());
		// A server with another session: this run has none, so none is anyone's.
		tmux("new-session", "-d", "-s", "mfw_other", "-c", base, "sleep 60");
		expect(await host.ownsSession(copy, runId)).toBe(true);
		tmux("new-session", "-d", "-s", `mfw_${runId}`, "-c", mine, "sleep 60");
		expect(await host.isAlive(runId)).toBe(true);
		expect(await host.ownsSession(mine, runId)).toBe(true);
		expect(await host.ownsSession(copy, runId)).toBe(false);

		const target = createLocalExecutionTarget({
			projectRoot: join(base, "copy"),
			integrationBranch: "main",
			host,
			workspaces: {} as never,
		});
		const ref = {
			owner: {
				projectId: "copy",
				projectName: "copy",
				runId,
				taskId: null,
				attempt: 1,
				ownerKey: `copy/${runId}/1`,
			},
			runDir: copy,
			globalLeaseRef: null,
			workspace: null,
		};
		expect((await target.observe(ref)).state).toBe("absent");
		await target.control(ref, { type: "kill", reason: "manual" });
		await target.dispose(ref);
		expect(await host.isAlive(runId)).toBe(true);

		await host.kill(mine, runId, "manual");
		expect(await host.isAlive(runId)).toBe(false);
	});
});
