#!/usr/bin/env bun
/**
 * A REAL run, end to end, watched in a real browser (LEAD-PLAN 3.8, P1.11).
 *
 *   bun run build && MFW_REQUIRE_LIVE_SANDBOX=1 CHROME=... bun run tools/desk-beats-live.ts <outDir>
 *
 * The built server takes a human "Run" for a card on the plan and starts its
 * real egress proxy, driver, bridge, launcher and bwrap sandbox around a fake
 * `claude` (as `agent-launch-smoke.ts` does), with the real supervisor
 * watching it. The fake agent works for about a minute: tool calls and
 * turn results with a growing token total, written through the real bridge
 * into the run's own `events.jsonl`. The supervisor's sampler turns that into
 * `run.usage_sampled`, the live channel carries it, and headless Chrome (open on
 * the plan) is watched through the DevTools protocol:
 *
 *   A. the card's node ripples and its row's waveform rises on the host's events;
 *   B. when the run ends, what the plan shows (frames kept);
 *   C. a second run, the daemon killed mid-run: the strips freeze and dim.
 *
 * Frames go to <outDir>. The one stand-in is the systemd scope, as in the
 * smoke. Exits non-zero when a check fails.
 */
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { saveConfig } from "../packages/daemon/src/config.ts";
import { seedFleetLogin } from "../packages/daemon/test/support/fleet-login.ts";
import {
	BRIDGE,
	buildWithBridge,
	FIXTURES,
	fail,
	freePort,
	git,
	liveSandboxOrFail,
	PASSWORD,
	SUPPORT,
	toolPath,
} from "./agent-launch-smoke.ts";
import { spawnBrowser } from "./browser-process.ts";
import { untilStarted } from "./until-started.ts";

const out = resolve(
	process.argv[2] ?? join(import.meta.dir, "..", ".work/beats-live"),
);
mkdirSync(out, { recursive: true });
const chromePath = process.env.CHROME ?? Bun.which("google-chrome-stable");
if (!chromePath) fail("no Chrome: set CHROME");

/** Steps of about 6 s, `STEPS` of them: a tool call, its result, then a turn result with a larger running total. */
const STEPS = Number(process.env.BEATS_STEPS ?? 10);
const FAKE_CLAUDE = `
const STEPS = ${STEPS};
let buf = "";
const out = (o) => console.log(JSON.stringify(o));
for await (const bytes of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(bytes);
  if (!buf.includes("\\n")) continue;
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "starting" }] } });
  for (let i = 1; i <= STEPS; i++) {
    await Bun.sleep(6000);
    out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_" + i, name: "Bash", input: { command: "bun test" } }] } });
    await Bun.sleep(300);
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_" + i, content: "ok" }] } });
    out({ type: "result", result: "step " + i, usage: { input_tokens: i * 60000, output_tokens: i * 2500 }, total_cost_usd: i * 0.07, num_turns: i });
  }
  break;
}
`;

// ---------------------------------------------------------------- the real daemon
mkdirSync(FIXTURES, { recursive: true });
const base = realpathSync(mkdtempSync(join(FIXTURES, "beats-live-")));
const home = join(base, "home");
const bin = join(home, ".local/bin");
const mfwHome = join(base, "mfw");
const project = join(base, "project");
const tmuxSocket = `mfw-beats-live-${process.pid}`;
const tmuxDir = mkdtempSync(join(tmpdir(), "mfw-test-tmux-"));
mkdirSync(bin, { recursive: true });
seedFleetLogin(mfwHome);
writeFileSync(join(mfwHome, "agents/claude/template/settings.json"), "{}\n");
mkdirSync(join(project, ".mfw"), { recursive: true });
git(project, "init", "-q", "-b", "main");
writeFileSync(join(project, "README.md"), "# beats\n");
writeFileSync(join(project, ".mfw/AGENTS.md"), "Disposable project.\n");
git(project, "add", "README.md", ".mfw/AGENTS.md");
git(project, "commit", "-q", "-m", "init");
writeFileSync(join(bin, "fake-claude.ts"), FAKE_CLAUDE);
const fake = join(bin, "claude");
writeFileSync(
	fake,
	`#!/bin/sh\nexec bun --config=/dev/null --no-env-file run '${join(bin, "fake-claude.ts")}' "$@"\n`,
);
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

const results: { check: string; ok: boolean; detail: string }[] = [];
const record = (check: string, ok: boolean, detail: string) => {
	results.push({ check, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"} ${check}: ${detail}`);
};

let server: ReturnType<typeof Bun.spawn> | null = null;
let port = 0;
async function startServer(): Promise<void> {
	port = port || (await freePort());
	const logFile = join(base, "server.log");
	server = Bun.spawn(
		[
			process.execPath,
			`--preload=${join(SUPPORT, "caged-server-preload.ts")}`,
			"run",
			existsSync(join(base, "apps/start/.output/server/index.mjs"))
				? join(base, "apps/start/.output/server/index.mjs")
				: buildWithBridge(base, bridge),
		],
		{
			cwd: resolve(import.meta.dir, ".."),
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
	for (let i = 0; i < 240; i++) {
		const up = await fetch(`http://127.0.0.1:${port}/mfw/api/health`)
			.then((r) => r.ok)
			.catch(() => false);
		if (up) return;
		await Bun.sleep(100);
	}
	fail(`server did not start:\n${readFileSync(logFile, "utf8").slice(-1500)}`);
}

// ---------------------------------------------------------------- Chrome (DevTools protocol)
const profile = join(out, "profile");
rmSync(profile, { recursive: true, force: true });
mkdirSync(profile, { recursive: true });
const cdpPort = 9300 + (process.pid % 500);
const chrome = spawnBrowser(
	[
		chromePath as string,
		"--headless=new",
		"--no-sandbox",
		"--disable-gpu",
		"--hide-scrollbars",
		"--disable-dev-shm-usage",
		"--no-first-run",
		"--disable-extensions",
		"--disable-background-networking",
		`--user-data-dir=${profile}`,
		"--remote-debugging-address=127.0.0.1",
		`--remote-debugging-port=${cdpPort}`,
		"--window-size=1440,900",
		"about:blank",
	],
	{ ...process.env, DBUS_SESSION_BUS_ADDRESS: "disabled:" },
);
const stopChrome = () => void chrome.stop();
let ws!: WebSocket;
let seq = 0;
const waiting = new Map<number, (r: unknown) => void>();
function send<T = Record<string, unknown>>(
	method: string,
	params: Record<string, unknown> = {},
): Promise<T> {
	return new Promise((ok, no) => {
		const id = ++seq;
		waiting.set(id, (r) => {
			const x = r as { error?: { message: string } };
			if (x?.error) no(new Error(x.error.message));
			else ok(r as T);
		});
		ws.send(JSON.stringify({ id, method, params }));
	});
}
async function evalJs<T>(expression: string): Promise<T> {
	const r = await send<{
		result?: { result: { value: T }; exceptionDetails?: { text: string } };
	}>("Runtime.evaluate", {
		expression,
		returnByValue: true,
		awaitPromise: true,
	});
	return (r as unknown as { result: { result: { value: T } } }).result.result
		.value;
}
async function shot(name: string): Promise<void> {
	const r = (await send("Page.captureScreenshot", {
		format: "png",
	})) as unknown as { result: { data: string } };
	writeFileSync(join(out, name), Buffer.from(r.result.data, "base64"));
}

const PROBE = `JSON.stringify({
  live: [...document.querySelectorAll('.dk-pn[data-state="live"]')].map((n) => n.getAttribute("data-id")),
  ripples: [...document.querySelectorAll(".dk-ripple")].filter((c) => getComputedStyle(c).display !== "none").length,
  ripplesDom: document.querySelectorAll(".dk-ripple").length,
  strips: [...document.querySelectorAll(".dk-now__wave")].map((w) => w.getAttribute("aria-label")),
  frozen: [...document.querySelectorAll(".dk-now__wave")].filter((w) => w.hasAttribute("data-frozen")).length,
  stale: document.querySelector("[data-stale]") !== null,
  rows: document.querySelectorAll(".dk-now__row").length,
})`;
type Probe = {
	live: string[];
	ripples: number;
	ripplesDom: number;
	strips: string[];
	frozen: number;
	stale: boolean;
	rows: number;
};
const probe = async () => {
	// Four agents or more fold into one line ("Show who"): open it, so every agent's strip is on screen.
	await evalJs(
		`(() => { const h = document.querySelector('.dk-now__head[aria-expanded="false"]'); if (h) h.click(); return true })()`,
	);
	return JSON.parse(await evalJs<string>(PROBE)) as Probe;
};

// ---------------------------------------------------------------- the story
let ok = false;
try {
	liveSandboxOrFail();
	await saveConfig(
		{
			projects: [
				{
					name: "smoke",
					root: project,
					integrationBranch: "main",
					schedulerAutostart: false,
					pushOnMerge: false,
					provider: { id: "claude-cli", type: "claude-cli" },
				},
			],
			dispatchPaused: false,
		} as never,
		mfwHome,
	);
	await startServer();
	const origin = `http://127.0.0.1:${port}/mfw`;
	// The browser reaches the daemon through a line this tool can cut and restore (the daemon and its run keep going behind it).
	let lineCut = false;
	type Pair = {
		up?: { write(d: Uint8Array): void; terminate(): void };
		q: Uint8Array[];
	};
	const sockets = new Set<{ terminate(): void }>();
	const proxyPort = await freePort();
	Bun.listen<Pair>({
		hostname: "127.0.0.1",
		port: proxyPort,
		socket: {
			async open(s) {
				s.data = { q: [] };
				if (lineCut) return void s.terminate();
				sockets.add(s);
				const up = await Bun.connect({
					hostname: "127.0.0.1",
					port,
					socket: {
						data: (_u, d) => void s.write(d),
						close: () => void s.terminate(),
						error: () => void s.terminate(),
					},
				}).catch(() => null); // the daemon is gone: the line is dead too
				if (!up) return void s.terminate();
				sockets.add(up);
				s.data.up = up;
				for (const b of s.data.q) up.write(b);
			},
			data(s, d) {
				if (s.data.up) s.data.up.write(d);
				else s.data.q.push(d);
			},
			close(s) {
				s.data.up?.terminate();
				sockets.delete(s);
			},
			error(s) {
				s.data.up?.terminate();
			},
		},
	});
	const cutLine = () => {
		lineCut = true;
		for (const s of [...sockets]) s.terminate();
		sockets.clear();
	};
	const restoreLine = () => {
		lineCut = false;
	};
	const browserOrigin = `http://127.0.0.1:${proxyPort}/mfw`;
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
	const mutate = async <T>(procedure: string, json: unknown): Promise<T> => {
		const r = await fetch(`${origin}/api/trpc/${procedure}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				cookie,
				"x-mfw-key": requestKey,
			},
			body: JSON.stringify({ json }),
		});
		const body = (await r.json()) as {
			result?: { data?: { json?: T } };
			error?: unknown;
		};
		if (!r.ok || body.result?.data?.json === undefined)
			fail(`${procedure} failed: ${JSON.stringify(body.error).slice(0, 700)}`);
		return body.result.data.json as T;
	};

	// the browser, signed in as the owner
	let target: { webSocketDebuggerUrl: string } | undefined;
	for (let i = 0; i < 80 && !target; i++) {
		await Bun.sleep(250);
		try {
			const list = (await (
				await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
			).json()) as { type: string; webSocketDebuggerUrl: string }[];
			target = list.find((t) => t.type === "page");
		} catch {
			// not up yet
		}
	}
	if (!target) fail("no DevTools target");
	ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((o, n) => {
		ws.onopen = o;
		ws.onerror = n;
	});
	ws.onmessage = (m) => {
		const d = JSON.parse(String(m.data)) as { id?: number };
		if (d.id !== undefined) waiting.get(d.id)?.(d);
	};
	await send("Page.enable");
	await send("Emulation.setDeviceMetricsOverride", {
		width: 1440,
		height: 900,
		deviceScaleFactor: 1,
		mobile: false,
	});
	await send("Page.navigate", { url: `${browserOrigin}/login` });
	await Bun.sleep(1500);
	await evalJs(
		`fetch(${JSON.stringify(`${browserOrigin}/api/auth/login`)}, { method: "POST", headers: { "content-type": "application/json", "x-mfw-auth": "1" }, body: JSON.stringify({ password: ${JSON.stringify(PASSWORD)} }) }).then(async (r) => { localStorage.setItem("mfw:auth:request-key", (await r.json()).requestKey); return r.status })`,
	);

	const startRun = async (title: string) => {
		const task = await mutate<{ id: string }>("tasks.create", {
			project: "smoke",
			title,
			body: "write nothing",
			status: "ready",
		});
		const run = await mutate<{ runId: string }>("runs.startTask", {
			project: "smoke",
			taskId: task.id,
		});
		return { task: task.id, run: run.runId };
	};

	// A finished phase's run is stopped (a real owner action), so the plan never has four live runs (it folds them into one line without strips).
	const stopRun = async (runId: string) => {
		const r = await mutate("runs.stop", { project: "smoke", runId }).catch(
			(e) => String(e).slice(0, 120),
		);
		console.log(`  stop ${runId}: ${JSON.stringify(r)?.slice(0, 120)}`);
		await Bun.sleep(1500);
	};

	// ---- A. a real run: the node ripples, the row's strip rises
	await send("Page.navigate", { url: `${browserOrigin}/p/smoke` });
	await Bun.sleep(2500);
	// Just before the first call that needs the engine, and not earlier: waiting
	// at sign-in moved the run against the supervisor's passes, and with it
	// which of the run's events are sampled.
	await untilStarted(origin, { cookie, "x-mfw-key": requestKey });
	const a = await startRun("Beats: a real run");
	const t0 = Date.now();
	let sawNode = false;
	let rowSeen = false;
	let n0 = 0;
	let quietSince = Date.now();
	let firstN = 0;
	let maxN = 0;
	const counts: number[] = [];
	let ripples = 0;
	let firstRippleAt = 0;
	let risen: string | null = null;
	let flatAtStart: string | null = null;
	let shots = 0;
	let endedAt = 0;
	while (Date.now() - t0 < 160_000) {
		const p = await probe();
		if (p.live.length > 0 && !sawNode) {
			sawNode = true;
			await shot("A0-live.png");
		}
		if (p.rows > 0) {
			const n = Number(/^(\d+) event/.exec(p.strips[0] ?? "")?.[1] ?? 0);
			if (!rowSeen) {
				rowSeen = true;
				flatAtStart = p.strips[0] ?? null;
				firstN = n;
			}
			if (n !== counts[counts.length - 1]) counts.push(n);
			maxN = Math.max(maxN, n);
		}
		if (p.ripples > 0) {
			ripples++;
			if (!firstRippleAt) firstRippleAt = Date.now() - t0;
			if (shots < 3) {
				await shot(`A${1 + shots}-ripple.png`);
				shots++;
			}
		}
		if (rowSeen && maxN > firstN && !risen) {
			risen = p.strips[0] ?? "";
			await shot("A4-strip-risen.png");
		}
		// The agent's work is over when its strip has not changed for 30 s after rising (the fake agent exits after its steps; the turn is complete, the run waits "between turns").
		if (counts.length > 1 && n0 !== maxN) {
			n0 = maxN;
			quietSince = Date.now();
		}
		if (risen && Date.now() - quietSince >= 30_000 && !endedAt) {
			endedAt = Date.now() - t0;
			await shot("B0-quiet-30s.png");
			break;
		}
		await Bun.sleep(120);
	}
	await Bun.sleep(1500);
	const after = await probe();
	await shot("B1-after-run.png");
	record(
		"a real run: the card is live on the plan with a row whose strip holds only the run's start events",
		sawNode && rowSeen && firstN <= 4,
		`card live=${sawNode}, strip at first sight "${flatAtStart}" (run.started, state, claim are real events too)`,
	);
	record(
		"a real run: the node ripples on the host's own events",
		ripples > 0,
		`ripple seen in ${ripples} probes, first after ${firstRippleAt} ms, run ${a.run}`,
	);
	record(
		"a real run: the row's waveform rises",
		risen !== null && maxN >= firstN + 2,
		`events in the strip over the run: ${counts.join(" -> ")} (each rise is a host event the page received)`,
	);
	record(
		"a real run: once the agent stops working its strip is still, with no ripple (the run waits between turns)",
		endedAt > 0 &&
			after.ripples === 0 &&
			(after.strips[0] ?? "").startsWith(`${maxN} event`),
		`quiet for 30 s after ${endedAt} ms; strip "${after.strips[0]}", ripples ${after.ripples}, rows ${after.rows}; the run stays on the plan because it is live between turns (frame B1-after-run.png)`,
	);

	// ---- D. the browser loses the network while a real run goes on; when it is back the backlog is counted, never played
	await stopRun(a.run);
	const stripSum = (p: Probe) =>
		p.strips.reduce(
			(a, s) => a + Number(/^(\d+) event/.exec(s ?? "")?.[1] ?? 0),
			0,
		);
	const pre = await probe();
	const staleBeforeCut = pre.stale;
	// The line is dead BEFORE the run starts: everything the run does happens behind it, and the browser hears none of it.
	cutLine();
	const d = await startRun("Beats: a backlog after a reconnect");
	const tOff = Date.now();
	let wentStale = 0;
	while (Date.now() - tOff < 70_000 && !wentStale) {
		if ((await probe()).stale) wentStale = Math.max(1, Date.now() - tOff);
		else await Bun.sleep(500);
	}
	// hold it until the fake agent has finished all its steps (about 60 s) so no live event can fall in the window after the reconnect
	while (Date.now() - tOff < (STEPS * 6 + 15) * 1000) await Bun.sleep(500);
	const frozenSum = stripSum(await probe());
	await shot("D0-offline.png");
	restoreLine();
	let maxRipples = 0;
	const tBack = Date.now();
	let backSum = frozenSum;
	let shotBack = false;
	while (Date.now() - tBack < 25_000) {
		const p = await probe();
		maxRipples = Math.max(maxRipples, p.ripples);
		backSum = Math.max(backSum, stripSum(p));
		if (!shotBack && !p.stale) {
			shotBack = true;
			await shot("D1-back-online.png");
		}
		await Bun.sleep(80);
	}
	record(
		"network cut during a real run, then restored: the backlog is counted in the strips and plays no ripple",
		!staleBeforeCut && wentStale > 0 && maxRipples === 0 && backSum > frozenSum,
		`stale before the cut: ${staleBeforeCut}; the page called the channel offline after ${wentStale} ms; the whole run (${d.run}) happened behind the dead line; strips ${frozenSum} while cut, ${backSum} after the reconnect (the backlog, counted); max ripples in the 25 s after reconnect: ${maxRipples}`,
	);
	await stopRun(d.run);

	// ---- E. a hidden tab holds the beats; reduced motion draws none (the real app, a real run)
	const setHidden = (hidden: boolean) =>
		evalJs(
			`(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => ${hidden} }); document.dispatchEvent(new Event("visibilitychange")); return true })()`,
		);
	await setHidden(true);
	const e = await startRun("Beats: a hidden tab");
	let hiddenRipples = 0;
	let hiddenAttr = false;
	const tE = Date.now();
	const sumE0 = stripSum(await probe());
	while (Date.now() - tE < 22_000) {
		const p = await probe();
		hiddenRipples = Math.max(hiddenRipples, p.ripples);
		hiddenAttr ||= await evalJs<boolean>(
			`document.documentElement.hasAttribute("data-hidden")`,
		);
		await Bun.sleep(150);
	}
	const sumHidden = stripSum(await probe());
	await setHidden(false);
	let backRipple = false;
	const tV = Date.now();
	while (Date.now() - tV < 1_500 && !backRipple) {
		backRipple = (await probe()).ripples > 0;
		await Bun.sleep(40);
	}
	await shot("E0-visible-again.png");
	record(
		"hidden tab, real run: no ripple while hidden (strips still count), one catch-up ripple on return",
		hiddenAttr && hiddenRipples === 0 && backRipple && sumHidden > sumE0,
		`data-hidden set ${hiddenAttr}; ripples while hidden ${hiddenRipples} over 22 s (run ${e.run}); strips ${sumE0} -> ${sumHidden} while hidden; ripple within 1.5 s of return: ${backRipple}`,
	);
	await stopRun(e.run);
	await send("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "reduce" }],
	});
	const f = await startRun("Beats: reduced motion");
	let calmRipples = 0;
	let calmDom = 0;
	const tF = Date.now();
	const sumF0 = stripSum(await probe());
	let sumF1 = sumF0;
	while (Date.now() - tF < 25_000) {
		const p = await probe();
		calmRipples = Math.max(calmRipples, p.ripples);
		calmDom = Math.max(calmDom, p.ripplesDom);
		sumF1 = Math.max(sumF1, stripSum(p));
		await Bun.sleep(150);
	}
	const trans = await evalJs<string>(
		`getComputedStyle(document.querySelector(".dk-wave__bar")).transitionDuration`,
	);
	await shot("E1-reduced-motion.png");
	await send("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
	});
	record(
		"reduced motion, real run: no ripple is ever drawn, the strips still count, the bars do not animate",
		calmRipples === 0 && sumF1 > sumF0 && trans === "0s",
		`visible ripples ${calmRipples} (in the DOM, hidden by the reduced-motion rule: ${calmDom}) over 25 s (run ${f.run}); strips ${sumF0} -> ${sumF1}; bar transition ${trans}`,
	);
	await stopRun(f.run);

	// ---- C. the daemon dies mid-run: strips freeze and dim
	const c = await startRun("Beats: the daemon stops");
	const t1 = Date.now();
	let cRow = false;
	let stripLabel = "";
	while (Date.now() - t1 < 45_000) {
		const p = await probe();
		if (p.rows > 0) cRow = true;
		if (cRow && Number(/^(\d+) event/.exec(p.strips[0] ?? "")?.[1] ?? 0) >= 5) {
			stripLabel = p.strips[0];
			break;
		}
		await Bun.sleep(150);
	}
	await shot("C0-before-kill.png");
	(server as { kill(s: string): void }).kill("SIGKILL");
	await (server as { exited: Promise<number> }).exited;
	const killedAt = Date.now();
	let frozen: Probe | null = null;
	let wentStaleAfter = 0;
	while (Date.now() - killedAt < 90_000) {
		const p = await probe();
		if (p.stale && p.frozen > 0) {
			frozen = p;
			wentStaleAfter = Date.now() - killedAt;
			break;
		}
		await Bun.sleep(500);
	}
	await Bun.sleep(1200);
	const heldBefore = (await probe()).strips.join("|");
	await Bun.sleep(3000);
	const heldAfter = (await probe()).strips.join("|");
	await shot("C1-daemon-stopped-frozen.png");
	const dim = await evalJs<string>(
		`getComputedStyle(document.querySelector(".dk-now__wave")).opacity`,
	);
	record(
		"daemon killed: the strips freeze and dim, and do not move",
		frozen !== null && heldBefore === heldAfter && Number(dim) < 0.6,
		`row seen=${cRow} (run ${c.run}), strip before kill "${stripLabel}", frozen ${frozen?.frozen ?? 0} strip(s) ${wentStaleAfter} ms after the kill, opacity ${dim}, unchanged over 3 s: ${heldBefore === heldAfter}`,
	);
	ok = results.every((r) => r.ok);
} catch (e) {
	record("script", false, String(e));
} finally {
	stopChrome();
	try {
		(server as { kill(s: string): void } | null)?.kill("SIGKILL");
	} catch {
		// gone
	}
	Bun.spawnSync(["tmux", "-L", tmuxSocket, "kill-server"], {
		env: { PATH: path, TMUX_TMPDIR: tmuxDir },
		stdout: "ignore",
		stderr: "ignore",
	});
	rmSync(tmuxDir, { recursive: true, force: true });
	writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
	if (!ok) console.log(`desk-beats-live: fixture kept at ${base}`);
	else rmSync(base, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(
	`${results.length - failed.length}/${results.length} checks passed`,
);
process.exit(failed.length === 0 ? 0 : 1);
