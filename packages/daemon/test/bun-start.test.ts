/**
 * What the host starts must not take settings or code from a folder a
 * repository or an agent wrote. Bun reads `.env` and `bunfig.toml` from its
 * start folder, so it is started with flags that stop that; and a program that
 * names no start folder starts in "/", never in the server's own.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	launcherEnv,
	plantFolder,
	startIn,
} from "../../board/test/support/planted-folder.ts";
import { brainMcpCommand } from "../src/agents/adapter.ts";
import { hostArgv, hostCommand } from "../src/containment/host-script.ts";
import { createProductionHostProbeRuntime } from "../src/host-probe-runtime.ts";
import { runProc, runProcRecords } from "../src/proc.ts";
import { spawnCodexTransport } from "../src/usage/codex-usage.ts";

const dirs: string[] = [];
async function scratch(): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "mfw-host-start-")));
	dirs.push(dir);
	return dir;
}
afterEach(async () => {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function script(path: string, text: string): Promise<string> {
	await writeFile(path, text);
	await chmod(path, 0o755);
	return path;
}

/** A script that says what a planted `.env` would have set. */
async function reporter(base: string): Promise<string> {
	return script(
		join(base, "report.ts"),
		'process.stdout.write(process.env.MFW_BOARD ?? "unset");\n',
	);
}

describe("bun the host starts, in a folder that carries .env and bunfig.toml", () => {
	const starts: Record<string, (ref: string) => Promise<string[]>> = {
		"a host script, as the host builds its command": async (ref) =>
			hostCommand(ref, process.execPath),
		"a `bun run` bridge command": async (ref) =>
			hostArgv(["bun", "run", ref], process.execPath),
		"the brain turn's MCP server, as first written": async (ref) => {
			const before = process.env.MFW_MCP_SCRIPT;
			process.env.MFW_MCP_SCRIPT = ref;
			try {
				const { command, args } = brainMcpCommand("S1");
				return [command, ...args];
			} finally {
				if (before === undefined) delete process.env.MFW_MCP_SCRIPT;
				else process.env.MFW_MCP_SCRIPT = before;
			}
		},
	};
	for (const [what, argv] of Object.entries(starts)) {
		test(what, async () => {
			const base = await scratch();
			const planted = await plantFolder(base, { bunfig: true, dotenv: true });
			const r = await startIn(
				planted.folder,
				await argv(await reporter(base)),
				launcherEnv(base),
			);
			expect([r.code, r.out]).toEqual([0, "unset"]);
			expect(planted.preloadRan()).toBe(false);
		}, 30_000);
	}
});

describe("a host program that names no start folder", () => {
	test("starts in /, through the process runner", async () => {
		const r = await runProc(["sh", "-c", "pwd -P"]);
		expect(r.stdout).toBe("/\n");
		const records: string[] = [];
		await runProcRecords(
			["sh", "-c", 'printf "%s\\0" "$(pwd -P)"'],
			{ maxRecords: 1, maxRecordBytes: 4096 },
			(record) => records.push(record),
		);
		expect(records).toEqual(["/"]);
	});

	test("starts in /, as a host probe", async () => {
		const capture = await createProductionHostProbeRuntime().commands.run(
			{
				command: "sh",
				args: ["-c", "pwd -P"],
				timeoutMs: 5_000,
				maxOutputBytes: 4096,
			},
			new AbortController().signal,
		);
		expect(capture).toMatchObject({ outcome: "ok", stdout: "/\n" });
	});

	test("starts in /, as the codex usage reader", async () => {
		const base = await scratch();
		const fake = await script(join(base, "fake-codex"), "#!/bin/sh\npwd -P\n");
		const transport = spawnCodexTransport(fake);
		const first = await new Promise<string>((resolve) => {
			transport.onLine(resolve);
		});
		transport.kill();
		expect(first).toBe("/");
	});
});
