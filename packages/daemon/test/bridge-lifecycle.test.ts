/**
 * A bridge must not outlive what it bridges. With a provider that cannot start,
 * exits or hangs, and with its input closed or its parent killed, each bridge
 * exits, and none burns CPU while it is still alive. Stand-in providers only.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { driverRunPaths } from "../src/containment/run-dir.ts";

const SRC = resolve(import.meta.dir, "../src/agents");
const BRIDGES = {
	codex: join(SRC, "bridges/codex-app-server-bridge.ts"),
	claude: join(SRC, "bridges/claude-app-server.ts"),
	acp: join(SRC, "bridges/acp-bridge.ts"),
	// A brain turn's: it starts its provider at `turn/start`.
	"codex-exec": join(SRC, "bridges/codex-exec-bridge.ts"),
} as const;
type BridgeName = keyof typeof BRIDGES;

let dir: string;
const stubs: Record<string, string> = {};
const stub = (name: string, body: string) => {
	const path = join(dir, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
	stubs[name] = path;
};

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "mfw-bridge-life-"));
	stubs.missing = join(dir, "does-not-exist");
	stub("exit1", "echo boom >&2; exit 1");
	stub("exit0", "exit 0");
	stub("closein", "exec <&-; exec sleep 15");
	stub("stubborn", "trap '' TERM INT PIPE HUP; exec sleep 15");
	stub("silent", "exec cat >/dev/null");
	writeFileSync(
		join(dir, "parent.ts"),
		`const [bridge, provider, pidFile] = process.argv.slice(2);
const c = Bun.spawn([process.execPath, bridge, provider, "app-server"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
require("node:fs").writeFileSync(pidFile, String(c.pid));
c.stdin.write(JSON.stringify({v:1,id:1,method:"initialize",params:{}})+"\\n");
c.stdin.write(JSON.stringify({v:1,id:2,method:"session/start",params:{cwd:"/tmp"}})+"\\n");
c.stdin.write(JSON.stringify({v:1,id:3,method:"turn/start",params:{input:[{type:"text",text:"hi"}]}})+"\\n");
c.stdin.flush();
await Bun.sleep(60000);
`,
	);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** CPU ticks of a live process, or null when it is gone. */
function ticks(pid: number): number | null {
	try {
		const s = readFileSync(`/proc/${pid}/stat`, "utf8");
		const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
		if (f[0] === "Z" || f[0] === "X") return null;
		return Number(f[11]) + Number(f[12]);
	} catch {
		return null;
	}
}

async function exitsWithin(pid: number, ms: number): Promise<boolean> {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		if (ticks(pid) === null) return true;
		await Bun.sleep(50);
	}
	return ticks(pid) === null;
}

/** Percent of one core used over a second; 0 for a process that is gone. */
async function cpu(pid: number): Promise<number> {
	const before = ticks(pid);
	await Bun.sleep(1000);
	const after = ticks(pid);
	return before === null || after === null ? 0 : after - before;
}

const killGroup = (pid: number) => {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {}
};

function startBridge(bridge: BridgeName, provider: string) {
	const child = spawn(
		process.execPath,
		[BRIDGES[bridge], stubs[provider] as string, "app-server"],
		{ detached: true, stdio: ["pipe", "pipe", "pipe"] },
	);
	let out = "";
	child.stdout.on("data", (d) => {
		out += d;
	});
	child.stderr.resume();
	child.stdin.on("error", () => {});
	let code: number | null | undefined;
	child.on("exit", (c) => {
		code = c;
	});
	let id = 1;
	const send = (method: string, params: unknown) =>
		child.stdin.write(
			`${JSON.stringify({ v: 1, id: id++, method, params })}\n`,
		);
	return {
		child,
		pid: child.pid as number,
		send,
		out: () => out,
		code: () => code,
	};
}

const PROVIDERS: string[] = [
	"missing",
	"exit1",
	"exit0",
	"closein",
	"stubborn",
	"silent",
];

describe.each([
	"codex",
	"claude",
	"acp",
	"codex-exec",
] as const)("%s bridge", (name) => {
	test.each(
		PROVIDERS,
	)("exits when its input closes (provider: %s)", async (provider) => {
		const b = startBridge(name, provider);
		try {
			await Bun.sleep(300);
			b.send("initialize", {});
			b.send("session/start", { cwd: "/tmp" });
			b.send("turn/start", { input: [{ type: "text", text: "hi" }] });
			await Bun.sleep(300);
			b.child.stdin.end();
			const gone = await exitsWithin(b.pid, 4000);
			const used = await cpu(b.pid);
			expect({ gone, used: gone ? 0 : used }).toEqual({
				gone: true,
				used: 0,
			});
		} finally {
			killGroup(b.pid);
		}
	}, 20_000);

	test.each(
		PROVIDERS,
	)("exits when its parent is killed (provider: %s)", async (provider) => {
		const pidFile = join(dir, `pid-${name}-${provider}`);
		const parent = spawn(
			process.execPath,
			[
				join(dir, "parent.ts"),
				BRIDGES[name],
				stubs[provider] as string,
				pidFile,
			],
			{ detached: true, stdio: "ignore" },
		);
		let pid = 0;
		try {
			for (let i = 0; i < 100 && !pid; i++) {
				await Bun.sleep(50);
				if (existsSync(pidFile)) pid = Number(readFileSync(pidFile, "utf8"));
			}
			expect(pid).toBeGreaterThan(0);
			await Bun.sleep(500);
			parent.kill("SIGKILL");
			const gone = await exitsWithin(pid, 4000);
			expect({ gone, used: gone ? 0 : await cpu(pid) }).toEqual({
				gone: true,
				used: 0,
			});
		} finally {
			killGroup(parent.pid as number);
		}
	}, 20_000);
});

/**
 * A dead parent usually closes the input too. Not when something else holds the
 * other end, and then only watching the parent ends the bridge.
 */
describe.each([
	"codex",
	"claude",
	"acp",
	"codex-exec",
] as const)("%s bridge whose input another process still holds open", (name) => {
	test("exits when its parent is killed", async () => {
		const pidFile = join(dir, `pid-held-${name}`);
		writeFileSync(
			join(dir, "holder.ts"),
			`const [bridge, provider, pidFile] = process.argv.slice(2);
const c = Bun.spawn([process.execPath, bridge, provider, "app-server"], { stdin: "inherit", stdout: "ignore", stderr: "ignore" });
require("node:fs").writeFileSync(pidFile, String(c.pid));
await Bun.sleep(60000);
`,
		);
		// A FIFO this test has open both ways: it cannot reach its end.
		const fifo = join(dir, `held-${name}`);
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		const held = openSync(fifo, "r+");
		const parent = spawn(
			process.execPath,
			[join(dir, "holder.ts"), BRIDGES[name], stubs.silent as string, pidFile],
			{ detached: true, stdio: [held, "ignore", "ignore"] },
		);
		let pid = 0;
		try {
			for (let i = 0; i < 100 && !pid; i++) {
				await Bun.sleep(50);
				if (existsSync(pidFile)) {
					pid = Number(readFileSync(pidFile, "utf8"));
				}
			}
			expect(pid).toBeGreaterThan(0);
			await Bun.sleep(700);
			expect(ticks(pid)).not.toBeNull();
			parent.kill("SIGKILL");
			expect(await exitsWithin(pid, 4000)).toBe(true);
		} finally {
			killGroup(parent.pid as number);
			closeSync(held);
		}
	}, 20_000);
});

describe("a Codex provider that is gone", () => {
	test.each([
		"missing",
		"exit1",
		"exit0",
	])("ends the bridge with a plain failure while the driver is still there (%s)", async (provider) => {
		const b = startBridge("codex", provider);
		try {
			await Bun.sleep(300);
			b.send("initialize", {});
			expect(await exitsWithin(b.pid, 4000)).toBe(true);
			await Bun.sleep(50);
			expect(b.code()).toBe(1);
		} finally {
			killGroup(b.pid);
		}
	}, 20_000);
});

/** The real driver over a real bridge: the run ends as failed and nothing stays. */
describe.each([
	"codex",
	"claude",
	"codex-exec",
] as const)("a %s run whose provider refuses to start", (name) => {
	test("ends as failed, and the driver and bridge exit", async () => {
		const run = join(dir, `run-${name}`);
		mkdirSync(run, { recursive: true });
		stub("refuse", "echo 'mfw sandbox: launch refused' >&2; exit 78");
		const paths = driverRunPaths(run);
		writeFileSync(
			paths.config,
			JSON.stringify({
				bridgeArgv: [process.execPath, BRIDGES[name]],
				providerArgv: [stubs.refuse, "app-server"],
				cwd: run,
				initialMessage: "hi",
				steerGraceMs: 10,
			}),
		);
		const driver = spawn(
			process.execPath,
			[join(SRC, "drivers/app-server-driver.ts"), run],
			{ detached: true, stdio: "ignore" },
		);
		let code: number | null | undefined;
		driver.on("exit", (c) => {
			code = c;
		});
		try {
			expect(await exitsWithin(driver.pid as number, 15_000)).toBe(true);
			await Bun.sleep(100);
			expect(code).toBe(1);
			const events = readFileSync(paths.events, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			expect(events.at(-1)).toMatchObject({ type: "done", reason: "error" });
			// Nothing of the run's process group is left.
			const left = Bun.spawnSync([
				"sh",
				"-c",
				`kill -0 -${driver.pid} 2>/dev/null && echo yes || echo no`,
			]);
			expect(left.stdout.toString().trim()).toBe("no");
		} finally {
			killGroup(driver.pid as number);
		}
	}, 40_000);
});
