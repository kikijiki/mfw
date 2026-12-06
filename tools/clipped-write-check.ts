#!/usr/bin/env bun
/**
 * An acting turn of the lead against the PRODUCTION BUILD: it reads long cards
 * shortened and writes them back, one tool call per row, and the card files on
 * disk must not change.
 *
 *   bun run build && bun run tools/clipped-write-check.ts
 *
 * The built server starts a real brain turn: bridge, sandbox, brain socket and
 * the real `mfw mcp --brain` server. The one stand-in is `claude`, a script
 * that speaks MCP to that server and makes the calls below. No real agent CLI
 * can run. The same caged-launcher stand-in as `smoke:agent`.
 */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { saveConfig } from "../packages/daemon/src/config.ts";
import { seedFleetLogin } from "../packages/daemon/test/support/fleet-login.ts";
import {
	BRIDGE,
	buildWithBridge,
	ENTRY,
	FIXTURES,
	fail,
	freePort,
	git,
	liveSandboxOrFail,
	PASSWORD,
	ROOT,
	SUPPORT,
	toolPath,
} from "./agent-launch-smoke.ts";
import { untilStarted } from "./until-started.ts";

/** The owner's message that makes the fake do the table; any other turn does nothing. */
const SENTINEL = "RUN-THE-SHORTENED-WRITE-TABLE";

const long = (n: number, word: string) => {
	let out = "";
	for (let i = 0; out.length < n; i++) out += `${word} ${i} of the card. `;
	return `${out.slice(0, n - 1)}.`;
};
const numbered = (n: number, word: string) =>
	Array.from({ length: n }, (_, i) => `${word} ${String(i).padStart(3, "0")}`);
const checks = (runs: string[]) => ({
	verifier: "deterministic",
	checks: runs.map((run) => ({ run, expect_exit: 0 })),
});

interface Row {
	name: string;
	card: Record<string, unknown>;
	/** The patch, as an expression over `read`, the task tool's result. */
	patch: string;
	/** Every row but the safe ones is refused and leaves the file as it was. */
	applies?: boolean;
}

const ROWS: Row[] = [
	{
		name: "30,000-char body, written back as shown",
		card: { body: long(30_000, "alpha") },
		patch: "({ body: read.body })",
	},
	{
		name: "30,000-char body, without the mark",
		card: { body: long(30_000, "bravo") },
		patch: "({ body: read.body.replace('… [clipped]', '') })",
	},
	{
		name: "new heading and 19,000 chars it read",
		card: { body: long(30_000, "charlie") },
		patch: "({ body: '# Plan\\n\\n' + read.body.slice(0, 19000) })",
	},
	{
		name: "900-char title, the 200 it saw",
		card: { title: long(900, "delta") },
		patch: "({ title: read.title.replace('… [title clipped]', '') })",
	},
	{
		name: "150 criteria, the list it saw",
		card: {
			criteria: numbered(150, "criterion").map((text) => ({ text })),
		},
		patch: "({ acceptance: read.acceptance.slice(0, 100) })",
	},
	{
		name: "150 checks, the list it saw",
		card: { verification: checks(numbered(150, "echo")) },
		patch:
			"({ verification: { verifier: 'deterministic', checks: read.verification.checks.slice(0, 100) } })",
	},
	{
		name: "150 labels, the list it saw with its '… 50 more'",
		card: { labels: numbered(150, "label") },
		patch: "({ labels: read.labels })",
	},
	{
		name: "30,000-char criterion, cut text and mark",
		card: { criteria: [{ text: long(30_000, "echoes") }] },
		patch: "({ acceptance: read.acceptance })",
	},
	{
		name: "30,000-char check command, cut text without the mark",
		card: { verification: checks([`echo ${"z".repeat(30_000)}`]) },
		patch:
			"({ verification: { verifier: 'deterministic', checks: [{ run: read.verification.checks[0].run.replace('… [clipped]', ''), expect_exit: 0 }] } })",
	},
	{
		name: "append to a 30,000-char body",
		card: { body: long(30_000, "foxtrot") },
		patch: "({ body_append: 'One more step.' })",
		applies: true,
	},
];

/** The stand-in for `claude`: it reads each card and makes the row's one write. */
const fakeClaude = (rows: { id: string; patch: string }[]) => `
import { readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const ROWS = ${JSON.stringify(rows)};
const reader = Bun.stdin.stream().getReader();
let buf = "";
let first = "";
while (!first) {
  const { value, done } = await reader.read();
  if (done) break;
  buf += new TextDecoder().decode(value);
  const at = buf.indexOf("\\n");
  if (at >= 0) first = buf.slice(0, at);
}
const text = JSON.parse(first || "{}")?.message?.content?.[0]?.text ?? "";
const say = (m) => console.log(JSON.stringify(m));
let report = "nothing to do";
if (text.includes("${SENTINEL}")) {
  const config = JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
  const server = Object.values(config.mcpServers)[0];
  const mcp = Bun.spawn([server.command, ...server.args], {
    env: { ...process.env, ...server.env }, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  const out = mcp.stdout.getReader();
  let got = "";
  let id = 0;
  const send = (m) => { mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n"); mcp.stdin.flush(); };
  const rpc = async (method, params) => {
    const mine = ++id;
    send({ id: mine, method, params });
    for (;;) {
      const at = got.indexOf("\\n");
      if (at >= 0) {
        const m = JSON.parse(got.slice(0, at));
        got = got.slice(at + 1);
        if (m.id === mine) return m.result;
        continue;
      }
      const { value, done } = await out.read();
      if (done) throw new Error("mcp server ended");
      got += new TextDecoder().decode(value);
    }
  };
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "check", version: "0" } });
  send({ method: "notifications/initialized" });
  const tool = async (name, args) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return JSON.parse(r.content[0].text);
  };
  const lines = [];
  for (const row of ROWS) {
    const read = await tool("task", { id: row.id });
    const patch = new Function("read", "return " + row.patch)(read);
    const result = await tool("update_task", { rationale: "writing back", id: row.id, baseRev: read.rev, patch });
    lines.push({ id: row.id, status: result.status, code: result.rejection?.code ?? null,
      message: result.rejection?.message ?? null, shortened: (read.shortened ?? []).map((s) => s.field) });
  }
  await tool("note", { text: "TABLE " + JSON.stringify(lines).slice(0, 3900) });
  mcp.kill();
  report = "table done";
}
say({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: report }] } });
say({ type: "result", result: report, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0, num_turns: 1 });
`;

/** The card's own file under the project, found by its id. */
function cardFile(root: string, id: string): string {
	const stack = [root];
	while (stack.length) {
		const dir = stack.pop() as string;
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			if (e.name === ".git") continue;
			const p = join(dir, e.name);
			if (e.isDirectory()) stack.push(p);
			else if (e.name.endsWith(".md") && p.includes(id)) {
				if (new RegExp(`^id: ["']?${id}\\b`, "m").test(readFileSync(p, "utf8")))
					return p;
			}
		}
	}
	return fail(`no card file for ${id}`);
}

async function main(): Promise<number> {
	if (!existsSync(ENTRY)) fail("no production build. Fix: bun run build");
	liveSandboxOrFail();
	mkdirSync(FIXTURES, { recursive: true });
	const base = realpathSync(mkdtempSync(join(FIXTURES, "agent-smoke-")));
	const home = join(base, "home");
	const bin = join(home, ".local/bin");
	const mfwHome = join(base, "mfw");
	const project = join(base, "project");
	const tmuxSocket = `mfw-clipped-${process.pid}`;
	const tmuxDir = mkdtempSync(join(tmpdir(), "mfw-test-tmux-"));
	mkdirSync(bin, { recursive: true });
	seedFleetLogin(mfwHome);
	writeFileSync(join(mfwHome, "agents/claude/template/settings.json"), "{}\n");
	mkdirSync(join(project, ".mfw"), { recursive: true });
	git(project, "init", "-q", "-b", "main");
	writeFileSync(join(project, "README.md"), "# check\n");
	writeFileSync(join(project, ".mfw/AGENTS.md"), "Disposable project.\n");
	git(project, "add", "README.md", ".mfw/AGENTS.md");
	git(project, "commit", "-q", "-m", "init");

	const fake = join(bin, "claude");
	writeFileSync(
		fake,
		`#!/bin/sh\nexec bun --config=/dev/null --no-env-file run '${join(bin, "fake-claude.ts")}' "$@"\n`,
	);
	writeFileSync(join(bin, "fake-claude.ts"), fakeClaude([]));
	chmodSync(fake, 0o755);
	const shim = join(base, "systemd-run-shim");
	writeFileSync(
		shim,
		'#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
	);
	chmodSync(shim, 0o755);
	const path = toolPath(bin);
	const cageConfig = JSON.stringify({ home, path, shim });
	const bridge = join(base, "caged-bridge.ts");
	writeFileSync(
		bridge,
		`process.env.MFW_CAGE_CONFIG = ${JSON.stringify(cageConfig)};
await import(${JSON.stringify(join(SUPPORT, "caged-launcher-preload.ts"))});
await import(${JSON.stringify(BRIDGE)});
`,
	);
	await saveConfig(
		{
			projects: [
				{
					name: "check",
					root: project,
					integrationBranch: "main",
					schedulerAutostart: false,
					pushOnMerge: false,
					provider: { id: "claude-cli", type: "claude-cli" },
					brain: {
						routes: [{ provider: "claude-cli", model: "sonnet" }],
						heartbeatMin: 100_000,
					},
				},
			],
			dispatchPaused: false,
		} as never,
		mfwHome,
	);

	const port = await freePort();
	const origin = `http://127.0.0.1:${port}/mfw`;
	const logFile = join(base, "server.log");
	const server = Bun.spawn(
		[
			process.execPath,
			`--preload=${join(SUPPORT, "caged-server-preload.ts")}`,
			"run",
			buildWithBridge(base, bridge),
		],
		{
			cwd: ROOT,
			env: {
				PATH: path,
				HOME: home,
				MFW_HOME: mfwHome,
				HOST: "127.0.0.1",
				PORT: String(port),
				MFW_USAGE_MONITOR: "0",
				MFW_TMUX_SOCKET: tmuxSocket,
				TMUX_TMPDIR: tmuxDir,
				MFW_CAGE_CONFIG: cageConfig,
			},
			stdout: Bun.file(logFile),
			stderr: Bun.file(logFile),
		},
	);
	const tail = () => {
		try {
			return readFileSync(logFile, "utf8").slice(-3000);
		} catch {
			return "(no log)";
		}
	};
	let ok = false;
	try {
		let up = false;
		for (let i = 0; i < 240 && !up; i++) {
			up = await fetch(`${origin}/api/health`)
				.then((r) => r.ok)
				.catch(() => false);
			if (!up) await Bun.sleep(100);
		}
		if (!up) fail(`server did not start:\n${tail()}`);
		const tokenFile = join(mfwHome, "setup-token");
		for (let i = 0; i < 50 && !existsSync(tokenFile); i++) await Bun.sleep(100);
		const setup = await fetch(`${origin}/api/auth/setup`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-mfw-auth": "1" },
			body: JSON.stringify({
				token: readFileSync(tokenFile, "utf8").trim(),
				password: PASSWORD,
			}),
		});
		if (!setup.ok) fail(`setup returned ${setup.status}`);
		const { requestKey } = (await setup.json()) as { requestKey: string };
		const cookie = (
			setup.headers.getSetCookie().find((c) => !c.includes("Max-Age=0")) ?? ""
		).split(";")[0] as string;
		await untilStarted(origin, { cookie, "x-mfw-key": requestKey });
		const call = async <T>(
			procedure: string,
			json: unknown,
			type: "query" | "mutation" = "mutation",
		): Promise<T> => {
			const body = JSON.stringify({ json });
			const url = `${origin}/api/trpc/${procedure}`;
			const r = await fetch(
				type === "query" ? `${url}?input=${encodeURIComponent(body)}` : url,
				{
					method: type === "query" ? "GET" : "POST",
					headers: {
						"content-type": "application/json",
						cookie,
						"x-mfw-key": requestKey,
					},
					...(type === "mutation" ? { body } : {}),
				},
			);
			const parsed = (await r.json()) as {
				result?: { data?: { json?: T } };
				error?: unknown;
			};
			if (!r.ok || parsed.result?.data?.json === undefined)
				fail(
					`${procedure} failed: ${JSON.stringify(parsed.error).slice(0, 900)}`,
				);
			return parsed.result.data.json as T;
		};

		const ids: string[] = [];
		for (const [i, row] of ROWS.entries()) {
			const made = await call<{ id: string }>("tasks.create", {
				project: "check",
				title: `row ${i}`,
				status: "backlog",
				...row.card,
			});
			ids.push(made.id);
		}
		writeFileSync(
			join(bin, "fake-claude.ts"),
			fakeClaude(
				ROWS.map((r, i) => ({ id: ids[i] as string, patch: r.patch })),
			),
		);
		// Creating cards wakes the lead by itself; those turns do nothing and are let finish.
		await Bun.sleep(3000);
		const files = ids.map((id) => cardFile(project, id));
		const before = files.map((f) => readFileSync(f, "utf8"));
		await call("brain.message", { project: "check", text: SENTINEL });

		type Line = {
			id: string;
			status: string;
			code: string | null;
			message: string | null;
			shortened: string[];
		};
		let table: Line[] | null = null;
		for (let i = 0; i < 600 && !table; i++) {
			const seen = await call<unknown>(
				"brain.decisions",
				{ project: "check" },
				"query",
			);
			const found = JSON.stringify(seen).match(/"TABLE (\[(?:[^"\\]|\\.)*)"/);
			if (found)
				table = JSON.parse(
					(JSON.parse(`"${found[1]}"`) as string).replace(/^TABLE /, ""),
				) as Line[];
			else await Bun.sleep(300);
		}
		if (!table) fail(`the acting turn never reported:\n${tail()}`);

		let passed = true;
		for (const [i, row] of ROWS.entries()) {
			const line = table.find((l) => l.id === ids[i]);
			const after = readFileSync(files[i] as string, "utf8");
			let good: boolean;
			let proof: string;
			if (row.applies) {
				const body = String(row.card.body);
				good =
					line?.status === "applied" &&
					after.includes(`${body}\n\nOne more step.`);
				proof = good
					? "applied: stored body kept byte for byte, addition after it"
					: "the append did not keep the stored body";
			} else {
				good = line?.status === "rejected" && after === before[i];
				proof = after === before[i] ? "file byte-identical" : "FILE CHANGED";
			}
			passed &&= good;
			console.log(
				`${good ? "ok  " : "FAIL"} ${row.name}: ${line?.status ?? "no result"}${line?.code ? ` (${line.code})` : ""}; read said shortened: ${line?.shortened.join(",") || "nothing"}; ${proof}`,
			);
		}
		ok = passed;
		console.log(
			`clipped-write-check: ${ok ? "passed" : "failed"} (${ROWS.length} rows)`,
		);
	} finally {
		Bun.spawnSync(["tmux", "-L", tmuxSocket, "kill-server"], {
			env: { PATH: path, TMUX_TMPDIR: tmuxDir },
			stdout: "ignore",
			stderr: "ignore",
		});
		server.kill("SIGTERM");
		await Promise.race([server.exited, Bun.sleep(5000)]);
		server.kill("SIGKILL");
		await server.exited;
		rmSync(tmuxDir, { recursive: true, force: true });
		if (ok && base.startsWith(`${resolve(FIXTURES)}${sep}agent-smoke-`))
			rmSync(base, { recursive: true, force: true });
		else console.log(`clipped-write-check: fixture kept at ${base}`);
	}
	return ok ? 0 : 1;
}

try {
	process.exit(await main());
} catch (e) {
	console.error(`clipped-write-check: ${(e as Error).message}`);
	process.exit(1);
}
