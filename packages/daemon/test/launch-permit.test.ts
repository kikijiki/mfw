import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentHost, type LaunchSpec } from "../src/agent-host.ts";
import type {
	ExecutionTarget,
	LaunchExecutionRequest,
} from "../src/execution-target.ts";
import type { LocalExecutionHost } from "../src/local-execution-target.ts";
import { RunPodExecutionTarget } from "../src/runpod-execution-target.ts";
import {
	type LaunchPermit,
	LaunchRefusedError,
	permitLaunch,
	redeemLaunchPermit,
	TaskPausedError,
} from "../src/spend-gate.ts";
import { SshExecutionTarget } from "../src/ssh-execution-target.ts";
import { launchPermit } from "./support/launch-permit.ts";
import { runShTmux } from "./support/run-sh-tmux.ts";

/**
 * The runtime half of the start guard: every sink that starts a run's process
 * redeems a permit before it touches anything, and only the chokepoint makes
 * one. (The type half: a request without `permit` does not compile.)
 */

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const touched: string[] = [];
const touch = (what: string) => async (): Promise<never> => {
	touched.push(what);
	throw new Error(`touched ${what}`);
};

/** The three sinks, each wired so that anything it does first is recorded. */
async function sinks(): Promise<
	Record<string, (runId: string, permit: unknown) => Promise<void>>
> {
	const base = await mkdtemp(join(tmpdir(), "mfw-permit-"));
	dirs.push(base);
	const host = new AgentHost(undefined, {
		tmuxRunner: async (args) => {
			touched.push(`tmux ${args[0]}`);
			return runShTmux().runner(args);
		},
	});
	const ssh = new SshExecutionTarget({
		hosts: { require: touch("the ssh host"), list: async () => [] },
		projectRoot: base,
		integrationBranch: "main",
		enabled: true,
		transport: () => {
			throw new Error("touched the transport");
		},
	});
	const runpod = new RunPodExecutionTarget({
		account: { command: touch("the RunPod account") } as never,
		projectRoot: base,
		integrationBranch: "main",
		enabled: true,
	});
	const request = (runId: string, permit: unknown) =>
		({
			permit,
			owner: { runId, ownerKey: runId },
			globalLeaseRef: "x",
			driver: { env: {}, approvalMode: "interactive" },
		}) as unknown as LaunchExecutionRequest;
	return {
		local: (runId, permit) =>
			host.launch({
				permit,
				runId,
				runDir: join(base, "run"),
				cwd: base,
				projectRoot: base,
				driverScript: join(base, "driver.ts"),
				agentArgv: ["true"],
				steer: false,
				approvalMode: "interactive",
			} as unknown as LaunchSpec),
		ssh: (runId, permit) => ssh.launch(request(runId, permit)),
		runpod: (runId, permit) => runpod.launch(request(runId, permit)),
	};
}

/*
 * Never run: `tsc` (the lint stage) checks it. Each `@ts-expect-error` fails
 * the check the day the line under it starts to compile.
 */
export async function aBypassDoesNotCompile(
	target: ExecutionTarget,
	host: LocalExecutionHost,
	agentHost: AgentHost,
	request: Omit<LaunchExecutionRequest, "permit">,
	spec: Omit<LaunchSpec, "permit">,
): Promise<void> {
	// @ts-expect-error a launch request without a permit
	await target.launch(request);
	// @ts-expect-error the local host through its port, without a permit
	await host.launch(spec);
	// @ts-expect-error the agent host itself, without a permit
	await agentHost.launch(spec);
	// @ts-expect-error a permit cannot be written out by hand
	await target.launch({ ...request, permit: { runId: "r1" } });
}

describe("no process starts without the chokepoint's permit", () => {
	for (const sink of ["local", "ssh", "runpod"])
		test(`${sink}: none, a look-alike, another run's and a used one are refused, before anything`, async () => {
			const launch = (await sinks())[sink] as (
				runId: string,
				permit: unknown,
			) => Promise<void>;
			const used = await launchPermit("r1");
			redeemLaunchPermit(used, "r1");
			const real = await launchPermit("r1");
			touched.length = 0;
			for (const [what, permit] of [
				["no permit", undefined],
				["a look-alike", { runId: "r1" }],
				["a copy of a real one", { ...real }],
				["another run's", await launchPermit("r2")],
				["a used one", used],
			] as const) {
				const outcome = await launch("r1", permit).then(
					() => "STARTED",
					(e: Error) => e.name,
				);
				expect(`${what}: ${outcome}`).toBe(`${what}: LaunchRefusedError`);
			}
			expect(touched).toEqual([]);
			// With the real one the sink goes on (and then fails on this stub).
			const after = await launch("r1", real).then(
				() => "STARTED",
				(e: Error) => e.name,
			);
			expect(after).not.toBe("LaunchRefusedError");
			// And that used it up.
			await expect(launch("r1", real)).rejects.toBeInstanceOf(
				LaunchRefusedError,
			);
		});

	test("a refused start makes no permit", async () => {
		let made: LaunchPermit | undefined;
		const refused = permitLaunch(
			{
				spending: { admit: async () => [] },
				ownerPaused: async () => true,
			},
			"a run",
			{ runId: "r1", kind: "task", accountKey: "claude-cli", taskId: "T1" },
			{},
		).then((p) => {
			made = p;
		});
		await expect(refused).rejects.toBeInstanceOf(TaskPausedError);
		await expect(
			permitLaunch(
				{
					spending: {
						admit: async () => [
							{ why: "resource", key: "runpod", until: 0, reason: "spent" },
						],
					},
					ownerPaused: async () => false,
				},
				"a run",
				{ runId: "r1", kind: "task", accountKey: "claude-cli", taskId: null },
				{},
			),
		).rejects.toMatchObject({ code: "budget_exhausted" });
		expect(made).toBeUndefined();
	});
});
