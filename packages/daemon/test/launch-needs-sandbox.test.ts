import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaunchSpec } from "../src/agent-host.ts";
import { SandboxUnavailableError } from "../src/sandbox.ts";
import { PermittedAgentHost } from "./support/launch-permit.ts";
import { runShTmux } from "./support/run-sh-tmux.ts";

/** Every run is sandboxed: there is no setting to turn that off, and no path around it. */

describe("AgentHost.launch refuses any run without its sandbox", () => {
	for (const approvalMode of [
		"autonomous",
		"interactive",
		undefined,
	] as const) {
		test(`approvalMode ${approvalMode ?? "unset"} with no isolation never reaches tmux`, async () => {
			const base = await mkdtemp(join(tmpdir(), "mfw-g5-"));
			try {
				const runDir = join(base, "run");
				await mkdir(runDir);
				const calls: string[][] = [];
				const { runner } = runShTmux();
				const host = new PermittedAgentHost(undefined, {
					tmuxRunner: async (args) => {
						calls.push(args);
						return runner(args);
					},
				});
				const spec = {
					runId: "g5",
					runDir,
					cwd: base,
					projectRoot: base,
					driverScript: join(base, "d.ts"),
					agentArgv: ["true"],
					steer: false,
					approvalMode,
				} as unknown as LaunchSpec;
				await expect(host.launch(spec)).rejects.toBeInstanceOf(
					SandboxUnavailableError,
				);
				expect(calls).toEqual([]);
			} finally {
				await rm(base, { recursive: true, force: true });
			}
		});
	}
});
