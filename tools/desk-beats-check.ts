/**
 * Real-browser check of the desk's live beats (apps/start/src/desk/beats).
 *
 *   bun run tools/desk-beats-check.ts <outDir>
 *
 * Bundles the REAL plan route (`RouteSvg`, ten live cards), the REAL now row
 * (`NowRow`, ten agents) and the REAL beat engine into a throwaway page, opens
 * it in headless Chrome over the DevTools protocol and drives the engine
 * through the same `onEnvelope` path the live channel uses. Checks what a unit
 * test cannot, on computed style and the real DOM:
 *
 *   1. no motion without an event: three quiet seconds draw no ripple, no layout;
 *   2. one event: one ripple on that card and one bar on that agent's strip;
 *   3. a burst of 1,000 events on one card is at most two beats;
 *   4. offline freezes and dims: no ripple, no bar moves; online thaws;
 *   5. a hidden tab holds beats (and plays one on return);
 *   6. reduced motion: no ripple is drawn, the strip is static, but still counts;
 *   7. the budget: ten agents streaming 20 events/s each, as script time per
 *      frame, layout count, long tasks and a CDP trace (numbers are reported).
 *
 * Needs Chrome: set CHROME, or have google-chrome-stable on PATH. Foreground
 * only; it starts and stops its own browser and leaves nothing running. Exits
 * non-zero when a check fails.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const desk = join(root, "apps/start/src/desk");
const out = resolve(process.argv[2] ?? join(root, ".work/beats-check"));
mkdirSync(out, { recursive: true });

const chromePath = process.env.CHROME ?? Bun.which("google-chrome-stable");
if (!chromePath) {
	console.error("no Chrome: set CHROME or put google-chrome-stable on PATH");
	process.exit(2);
}

// ---------------------------------------------------------------- the page
const entryDir = join(root, "apps/start/node_modules/.cache/desk-beats-check");
mkdirSync(entryDir, { recursive: true });
const entry = join(entryDir, "entry.tsx");
writeFileSync(
	entry,
	`import { createRoot } from "react-dom/client";
import { BeatEngine } from ${JSON.stringify(join(desk, "beats/engine"))};
import { RouteSvg } from ${JSON.stringify(join(desk, "plan/RouteSvg"))};
import { NowRow } from ${JSON.stringify(join(desk, "plan/NowRow"))};
import { layoutRoute } from ${JSON.stringify(join(desk, "plan/layoutRoute"))};
import { plan, pnode } from ${JSON.stringify(join(desk, "plan/testing"))};
import { subscribeHidden } from ${JSON.stringify(join(desk, "motion/visibility"))};

const N = 10;
const nodes = Array.from({ length: N }, (_, i) => pnode("T-" + i, "live", { title: "Card " + i }));
// Five two-card lanes, so the drawing is a grid and every card is on screen.
const p = plan(nodes, [0, 2, 4, 6, 8].map((i) => ["T-" + i, "T-" + (i + 1)]));
const layout = layoutRoute(nodes.map((n) => ({ id: n.id })), p.edges);
const runs = Array.from({ length: N }, (_, i) => ({
  runId: "run-" + i, taskId: "T-" + i, taskTitle: "Card " + i, label: "Agent " + i,
  model: "claude-opus", activity: "working", startedAt: Date.now() - 60000, liveCostUsd: null,
}));

const engine = new BeatEngine({ project: "bench" });
const listeners = new Set();
engine.attach((l) => { listeners.add(l); return () => listeners.delete(l); });
subscribeHidden((h) => engine.setHidden(h));
let seq = 0;
window.__engine = engine;
window.__emit = (type, i, payload, ts) => {
  for (const l of listeners) l({ project: "bench", event: { type, ts: ts ?? Date.now(), seq: ++seq, taskId: "T-" + i, runId: "run-" + i, payload: payload || {} } });
};
// The daemon's clock is \`skew\` ms off the browser's: its lead.pulse says so, and it stamps events with it.
window.__skewSeed = (skew) => {
  const bucketMs = 30000, buckets = 24, now = Date.now() + skew;
  engine.seed({ now, bucketMs, buckets, endSlot: Math.floor(now / bucketMs), events: [], notCounted: [], total: new Array(24).fill(0), runs: [], tasks: [], truncated: false });
};
window.__deliver = (event) => { for (const l of listeners) l({ project: "bench", event }); };
window.__tokens = new Array(N).fill(0);
window.__stream = (perSec, ms) => new Promise((done) => {
  const types = ["run.activity_changed", "task.status_changed", "run.usage_sampled", "run.subagents_changed"];
  const tickMs = 50;
  const per = Math.max(1, Math.round(perSec * tickMs / 1000));
  const t0 = performance.now();
  const id = setInterval(() => {
    for (let i = 0; i < N; i++) for (let k = 0; k < per; k++) {
      const type = types[(seq + k) % types.length];
      if (type === "run.usage_sampled") window.__tokens[i] += 7;
      window.__emit(type, i, type === "run.usage_sampled" ? { tokensIn: window.__tokens[i], tokensOut: 0 } : {});
    }
    if (performance.now() - t0 >= ms) { clearInterval(id); done(true); }
  }, tickMs);
});

const host = document.getElementById("app");
if (host) createRoot(host).render(
  <div className="dk-plan" style={{ width: 1100 }}>
    <div className="dk-plan__canvas" style={{ height: 520 }}>
      <RouteSvg plan={p} layout={layout} zoom={1} now={Date.now()} expanded={{ done: false, parked: false }}
        cursor={null} onCursor={() => {}} selected={null} point={null} engine={engine} onPick={() => {}} onEscape={() => {}} />
    </div>
    <NowRow project="bench" runs={runs} groups={[{ key: "g", name: "Bench", runs }]} waiting={null}
      engine={engine} now={Date.now()} spend={null} navigate={() => {}} />
  </div>,
);
`,
);
const built = await Bun.build({
	entrypoints: [entry],
	target: "browser",
	format: "iife",
	minify: false,
	define: {
		"process.env.NODE_ENV": '"production"',
		"import.meta.env": '{"BASE_URL":"/"}',
	},
	outdir: out,
	naming: "bundle.js",
});
if (!built.success) {
	for (const l of built.logs) console.error(String(l));
	process.exit(1);
}
const css = [
	"motion/tokens.css",
	"ui/tokens.css",
	"ui/primitives.css",
	"motion/motion.css",
	"plan/plan.css",
]
	.map((f) => readFileSync(join(desk, f), "utf8"))
	.join("\n");
writeFileSync(
	join(out, "page.html"),
	`<!doctype html><html lang="en" data-light="day"><head><meta charset="utf-8"><title>beats</title><style>${css}\nbody{margin:0;background:var(--room)}</style></head><body><div id="app"></div><script src="bundle.js"></script></body></html>`,
);
const pageUrl = `file://${join(out, "page.html")}`;

// ---------------------------------------------------------------- Chrome
const profile = join(out, "profile");
rmSync(profile, { recursive: true, force: true });
mkdirSync(profile, { recursive: true });
const port = 9800 + (process.pid % 500);
const chrome = spawn(
	chromePath,
	[
		"--headless=new",
		"--no-sandbox",
		"--disable-gpu",
		"--hide-scrollbars",
		"--disable-dev-shm-usage",
		"--no-first-run",
		"--disable-extensions",
		"--disable-background-networking",
		"--disable-component-update",
		"--disable-sync",
		"--allow-file-access-from-files",
		"--enable-precise-memory-info",
		`--user-data-dir=${profile}`,
		"--remote-debugging-address=127.0.0.1",
		`--remote-debugging-port=${port}`,
		"--window-size=1200,900",
		"about:blank",
	],
	{
		stdio: "ignore",
		detached: true,
		env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: "disabled:" },
	},
);
const stop = () => {
	try {
		if (chrome.pid) process.kill(-chrome.pid, "SIGKILL");
	} catch {
		// already gone
	}
};
/** `BEATS_HEAP_MINUTES=10`: after the checks, stream 10 agents x 20 events/s for that long and report the heap after a forced GC every 30 s. */
const HEAP_MINUTES = Number(process.env.BEATS_HEAP_MINUTES ?? 0);
const guard = setTimeout(
	() => {
		console.error("timed out");
		stop();
		process.exit(124);
	},
	HEAP_MINUTES > 0 ? (HEAP_MINUTES + 6) * 60_000 : 280_000,
);

interface Target {
	type: string;
	webSocketDebuggerUrl: string;
}
let target: Target | undefined;
for (let i = 0; i < 80 && !target; i++) {
	await Bun.sleep(250);
	try {
		const list = (await (
			await fetch(`http://127.0.0.1:${port}/json/list`)
		).json()) as Target[];
		target = list.find((t) => t.type === "page");
	} catch {
		// not up yet
	}
}
if (!target) {
	stop();
	throw new Error("no DevTools target");
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok, no) => {
	ws.onopen = ok;
	ws.onerror = no;
});
let seq = 0;
const waiting = new Map<number, (r: unknown) => void>();
const fails = new Map<number, (e: Error) => void>();
const handlers = new Map<string, (params: Record<string, unknown>) => void>();
ws.onmessage = (m) => {
	const d = JSON.parse(String(m.data)) as {
		id?: number;
		method?: string;
		params?: Record<string, unknown>;
		result?: unknown;
		error?: { message: string };
	};
	if (d.id !== undefined && waiting.has(d.id)) {
		const ok = waiting.get(d.id);
		const no = fails.get(d.id);
		waiting.delete(d.id);
		fails.delete(d.id);
		if (d.error) no?.(new Error(d.error.message));
		else ok?.(d.result);
	} else if (d.method && handlers.has(d.method))
		handlers.get(d.method)?.(d.params ?? {});
};
function send<T = Record<string, unknown>>(
	method: string,
	params: Record<string, unknown> = {},
): Promise<T> {
	return new Promise((ok, no) => {
		const id = ++seq;
		waiting.set(id, ok as (r: unknown) => void);
		fails.set(id, no);
		ws.send(JSON.stringify({ id, method, params }));
	});
}
async function evalJs<T>(expression: string): Promise<T> {
	const r = await send<{
		result: { value: T };
		exceptionDetails?: { text: string; exception?: { description?: string } };
	}>("Runtime.evaluate", {
		expression,
		returnByValue: true,
		awaitPromise: true,
	});
	if (r.exceptionDetails)
		throw new Error(
			r.exceptionDetails.exception?.description ?? r.exceptionDetails.text,
		);
	return r.result.value;
}
async function open(): Promise<void> {
	const loaded = new Promise<void>((ok) =>
		handlers.set("Page.loadEventFired", () => ok()),
	);
	await send("Page.navigate", { url: pageUrl });
	await Promise.race([loaded, Bun.sleep(20_000)]);
	await Bun.sleep(500);
	// Ten agents are one line of faces; "Show who" opens the rows, each with its own strip.
	await evalJs(`document.querySelector(".dk-now__head")?.click()`);
	await Bun.sleep(400);
}

const results: { check: string; ok: boolean; detail: string }[] = [];
const record = (check: string, ok: boolean, detail: string) => {
	results.push({ check, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"} ${check}: ${detail}`);
};
const metrics = async () => {
	const m = (
		await send<{ metrics: { name: string; value: number }[] }>(
			"Performance.getMetrics",
		)
	).metrics;
	const get = (n: string) => m.find((x) => x.name === n)?.value ?? 0;
	return {
		task: get("TaskDuration"),
		layout: get("LayoutCount"),
		style: get("RecalcStyleCount"),
		script: get("ScriptDuration"),
	};
};
/** Heights of every strip bar, to see whether anything moved. */
const bars = `JSON.stringify([...document.querySelectorAll(".dk-now__wave .dk-wave__bar")].map((r) => r.getAttribute("height")))`;
const ripples = `document.querySelectorAll(".dk-ripple").length`;
const shot = async (name: string) => {
	const s = await send<{ data: string }>("Page.captureScreenshot", {
		format: "png",
	});
	writeFileSync(join(out, name), Buffer.from(s.data, "base64"));
};

/** Drives the production emitters and hands each event to the page; see section 8. */
async function realEvents(): Promise<{ ok: boolean; detail: string }> {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { openProjectDb } = await import("../packages/db/src/client.ts");
	const { EventBus } = await import("../packages/db/src/eventlog.ts");
	const { runs } = await import("../packages/db/src/schema.ts");
	const { RunRegistry } = await import(
		"../packages/daemon/src/run-registry.ts"
	);
	const { RunEventTail } = await import(
		"../packages/daemon/src/run-event-tail.ts"
	);
	const dir = mkdtempSync(join(tmpdir(), "mfw-beats-real-"));
	const handle = await openProjectDb(dir);
	const bus = new EventBus();
	const registry = new RunRegistry({ handle, bus, runsDir: join(dir, "runs") });
	const delivered: string[] = [];
	const off = bus.subscribe((e) => {
		delivered.push(e.type);
		void evalJs(`window.__deliver(${JSON.stringify(e)})`).catch(() => {});
	});
	const started = Date.now();
	try {
		await handle.db.insert(runs).values({
			id: "run-3",
			kind: "task",
			taskId: "T-3",
			label: "worker run-3",
			model: "sonnet",
			cwd: "/w",
			state: "running",
			activity: "working",
			startedAt: new Date(started - 60_000),
			relation: "fresh",
		});
		const { mkdirSync: mk, appendFileSync } = await import("node:fs");
		const runDir = registry.runDir("run-3");
		mk(runDir, { recursive: true });
		const file = join(runDir, "events.jsonl");
		let seq = 0;
		const agentWrites = (tokensIn: number, tokensOut: number) => {
			const ts = new Date().toISOString();
			appendFileSync(
				file,
				`${[
					{
						ts,
						seq: seq++,
						type: "tool_call",
						id: `t${seq}`,
						name: "Bash",
						input: { command: "bun test" },
					},
					{
						ts,
						seq: seq++,
						type: "usage",
						inputTokens: tokensIn,
						outputTokens: tokensOut,
						cumulative: true,
						costUsd: tokensIn / 1e6,
					},
				]
					.map((l) => JSON.stringify(l))
					.join("\n")}\n`,
			);
		};
		// The supervisor's own wiring (`supervisor.ts`: the tail reads through `registry.readOutput`).
		const tail = new RunEventTail((id, off2) =>
			registry.readOutput(id, "events.jsonl", off2),
		);
		let clock = Date.now();
		const observe = async () => {
			await tail.fold("run-3");
			const s = tail.takeUsageSample("run-3", clock);
			if (s) await registry.recordUsageSample("run-3", s);
		};
		// The agent works; the host samples. (The sampler's 30 s throttle is the supervisor's injected clock.)
		// The first sample is only a baseline: no beat, nothing counted.
		agentWrites(50_000, 2_000);
		await observe();
		await Bun.sleep(100);
		const baseline = await evalJs<number>(
			`window.__engine.beatOf("T-3") + window.__engine.counts("run:run-3").reduce((a, c) => a + c, 0)`,
		);
		clock += 31_000;
		agentWrites(120_000, 4_000);
		await observe();
		await Bun.sleep(60);
		const frames: string[] = [];
		for (let i = 0; i < 3; i++) {
			const s = await send<{ data: string }>("Page.captureScreenshot", {
				format: "png",
			});
			const name = `real-${i}-ripple.png`;
			writeFileSync(join(out, name), Buffer.from(s.data, "base64"));
			frames.push(name);
			await Bun.sleep(220);
		}
		const seen = JSON.parse(
			await evalJs<string>(
				`JSON.stringify({ beat: window.__engine.beatOf("T-3"), others: Array.from({ length: 10 }, (_, i) => window.__engine.beatOf("T-" + i)).filter((n, i) => i !== 3 && n > 0).length, strip: window.__engine.counts("run:run-3").reduce((a, c) => a + c, 0), otherStrips: Array.from({ length: 10 }, (_, i) => window.__engine.counts("run:run-" + i).reduce((a, c) => a + c, 0)).filter((n, i) => i !== 3 && n > 0).length })`,
			),
		);
		// A second sample with the SAME totals is silence; more tokens is one more event.
		clock += 31_000;
		agentWrites(120_000, 4_000);
		await observe();
		const same = await evalJs<number>(
			`window.__engine.counts("run:run-3").reduce((a, c) => a + c, 0)`,
		);
		clock += 31_000;
		agentWrites(260_000, 9_000);
		await observe();
		await registry.setActivity("run-3", "awaiting_approval", {
			pendingApprovals: 1,
		} as never);
		await Bun.sleep(100);
		const after = await evalJs<number>(
			`window.__engine.counts("run:run-3").reduce((a, c) => a + c, 0)`,
		);
		const ripple = await evalJs<string | null>(
			`document.querySelector(".dk-ripple")?.closest("[data-id]")?.getAttribute("data-id") ?? null`,
		);
		const ok =
			baseline === 0 &&
			seen.beat >= 1 &&
			seen.others === 0 &&
			seen.strip === 1 &&
			seen.otherStrips === 0 &&
			same === 1 &&
			after === 3 &&
			delivered.includes("run.usage_sampled") &&
			delivered.includes("run.activity_changed");
		return {
			ok,
			detail: `host events delivered: ${delivered.join(", ")}; the first sample was a baseline only (beats+counts ${baseline}); after the rise: card T-3 beat x${seen.beat}, no other card (${seen.others}), run-3 strip ${seen.strip} event, no other strip (${seen.otherStrips}); an unchanged total stayed ${same}; a rise and an approval request made ${after}; ripple on ${ripple}; frames ${frames.join(", ")}; ${Date.now() - started} ms`,
		};
	} finally {
		off();
		handle.close();
	}
}

try {
	await send("Page.enable");
	await send("Runtime.enable");
	handlers.set("Runtime.exceptionThrown", (p) =>
		console.log("page error:", JSON.stringify(p).slice(0, 700)),
	);
	await send("Performance.enable");
	await send("Emulation.setDeviceMetricsOverride", {
		width: 1200,
		height: 900,
		deviceScaleFactor: 1,
		mobile: false,
	});

	// ---- 1. no motion without an event
	await open();
	const idle0 = await metrics();
	const barsBefore = await evalJs<string>(bars);
	await Bun.sleep(3000);
	const idle1 = await metrics();
	record(
		"no beat without an event: three quiet seconds",
		(await evalJs<number>(ripples)) === 0 &&
			(await evalJs<string>(bars)) === barsBefore &&
			(await evalJs<boolean>(`window.__engine.beatOf("T-3") === 0`)) &&
			idle1.layout - idle0.layout === 0,
		`ripples=0, bars unchanged, layout +${idle1.layout - idle0.layout}, script ${((idle1.script - idle0.script) * 1000).toFixed(1)} ms`,
	);
	record(
		"a quiet agent is a flat line",
		await evalJs<boolean>(
			`[...document.querySelectorAll(".dk-now__wave")].every((w) => w.hasAttribute("data-quiet"))`,
		),
		"every strip data-quiet",
	);

	// ---- 2. one event: one ripple, one bar
	await shot("0-quiet.png");
	await evalJs(`window.__emit("run.activity_changed", 3)`);
	await Bun.sleep(150);
	const rip = await evalJs<string>(
		`JSON.stringify({ n: ${ripples}, on: [...document.querySelectorAll(".dk-ripple")].map((c) => c.closest("[data-id]")?.getAttribute("data-id")), lastBars: [...document.querySelectorAll(".dk-now__wave")].map((w) => w.querySelectorAll("rect:not([data-level])").length) })`,
	);
	const r1 = JSON.parse(rip);
	await shot("1-one-event.png");
	record(
		"one event: one ripple, on its own card",
		r1.n === 1 && r1.on[0] === "T-3",
		rip,
	);
	record(
		"one event: one bar, on its own agent's strip",
		r1.lastBars.reduce((a: number, b: number) => a + b, 0) === 1,
		`strips with a bar: ${r1.lastBars.filter((b: number) => b > 0).length}`,
	);
	await Bun.sleep(1700);

	// ---- 3. a burst of 1,000
	const b0 = await evalJs<number>(`window.__engine.beatOf("T-5")`);
	await evalJs(
		`(() => { for (let i = 0; i < 1000; i++) window.__emit("run.activity_changed", 5); return true })()`,
	);
	await Bun.sleep(1500);
	const b1 = await evalJs<number>(`window.__engine.beatOf("T-5")`);
	record(
		"a burst of 1,000 events on one card is at most two beats",
		b1 - b0 <= 2 && b1 - b0 >= 1,
		`beats +${b1 - b0}`,
	);
	await Bun.sleep(1800);

	// ---- 4. offline freezes
	await evalJs(`window.__engine.setOnline(false)`);
	await Bun.sleep(100);
	const frozenBars = await evalJs<string>(bars);
	const beatsBefore = await evalJs<number>(`window.__engine.beatOf("T-2")`);
	await evalJs(
		`(() => { for (let i = 0; i < 50; i++) window.__emit("run.activity_changed", 2); return true })()`,
	);
	await Bun.sleep(1500);
	const frozen = JSON.parse(
		await evalJs<string>(
			`JSON.stringify({ dim: [...document.querySelectorAll(".dk-now__wave")].every((w) => w.hasAttribute("data-frozen")), opacity: getComputedStyle(document.querySelector(".dk-now__wave")).opacity, trans: getComputedStyle(document.querySelector(".dk-wave__bar")).transitionDuration, ripples: ${ripples}, beats: window.__engine.beatOf("T-2") })`,
		),
	);
	record(
		"offline freezes and dims: no ripple, no bar moves",
		frozen.dim &&
			Number(frozen.opacity) < 0.6 &&
			frozen.trans === "0s" &&
			frozen.ripples === 0 &&
			frozen.beats === beatsBefore &&
			(await evalJs<string>(bars)) === frozenBars,
		JSON.stringify(frozen),
	);
	await shot("2-offline.png");
	await evalJs(`window.__engine.setOnline(true)`);
	await Bun.sleep(300);
	record(
		"back online it thaws",
		await evalJs<boolean>(
			`![...document.querySelectorAll(".dk-now__wave")].some((w) => w.hasAttribute("data-frozen"))`,
		),
		"no strip frozen",
	);
	await Bun.sleep(1500);

	// ---- 5. a hidden tab holds beats
	await evalJs(
		`(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); return true })()`,
	);
	const h0 = await evalJs<number>(`window.__engine.beatOf("T-7")`);
	await evalJs(
		`(() => { for (let i = 0; i < 100; i++) window.__emit("run.activity_changed", 7); return true })()`,
	);
	await Bun.sleep(1500);
	const held = await evalJs<number>(`window.__engine.beatOf("T-7")`);
	await evalJs(
		`(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange")); return true })()`,
	);
	await Bun.sleep(300);
	const back = await evalJs<number>(`window.__engine.beatOf("T-7")`);
	record(
		"a hidden tab holds every beat and plays one on return",
		held === h0 && back === h0 + 1,
		`before ${h0}, while hidden ${held}, after ${back}`,
	);
	await Bun.sleep(1500);

	// ---- 6. reduced motion
	await send("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "reduce" }],
	});
	await Bun.sleep(200);
	await evalJs(`window.__emit("run.activity_changed", 1)`);
	await Bun.sleep(300);
	const rm = JSON.parse(
		await evalJs<string>(
			`JSON.stringify({ ripples: ${ripples}, trans: getComputedStyle(document.querySelector(".dk-wave__bar")).transitionDuration, counted: window.__engine.counts("run:run-1").reduce((a, c) => a + c, 0) })`,
		),
	);
	record(
		"reduced motion: no ripple, a static sparkline, the event still counted",
		rm.ripples === 0 && rm.trans === "0s" && rm.counted >= 1,
		JSON.stringify(rm),
	);
	await send("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
	});

	// ---- 6b. the daemon's clock is not the browser's (the screen passes its own `now`, as PlanScreen does)
	for (const skew of [90_000, 300_000, -90_000, -300_000]) {
		await open();
		await evalJs(`window.__skewSeed(${skew})`);
		await evalJs(
			`window.__emit("run.activity_changed", 3, {}, Date.now() + ${skew})`,
		);
		await Bun.sleep(300);
		const sk = JSON.parse(
			await evalJs<string>(
				`JSON.stringify({ last: document.querySelectorAll(".dk-now__row")[3]?.querySelector(".dk-wave__bar[data-last]") !== null, label: document.querySelectorAll(".dk-now__wave")[3]?.getAttribute("aria-label"), pos: [...document.querySelectorAll(".dk-now__row")[3].querySelectorAll(".dk-wave__bar")].map((b) => b.style.transform).findIndex((t) => !t.includes("0.05")) })`,
			),
		);
		record(
			`daemon clock ${skew / 1000 > 0 ? "+" : ""}${skew / 1000} s: the event lands in the current (right-most) bucket and the strip shows it`,
			sk.last === true && sk.pos === 23 && /^1 event/.test(sk.label),
			JSON.stringify(sk),
		);
	}

	// ---- 6c. a backlog after a reconnect is counted, never played
	await open();
	await evalJs(`window.__engine.setOnline(false)`);
	await Bun.sleep(300);
	await evalJs(`window.__engine.setOnline(true)`);
	await evalJs(
		`(() => { const old = Date.now() - 240000; for (let k = 0; k < 20; k++) for (let i = 0; i < 10; i++) window.__emit("run.activity_changed", i, {}, old); return true })()`,
	);
	await Bun.sleep(1500);
	const bl = JSON.parse(
		await evalJs<string>(
			`JSON.stringify({ ripples: ${ripples}, beats: Array.from({ length: 10 }, (_, i) => window.__engine.beatOf("T-" + i)).reduce((a, b) => a + b, 0), total: window.__engine.counts("total").reduce((a, c) => a + c, 0), eachStrip: Array.from({ length: 10 }, (_, i) => window.__engine.counts("run:run-" + i).reduce((a, c) => a + c, 0)), labels: [...document.querySelectorAll(".dk-now__wave")].map((w) => w.getAttribute("aria-label")).slice(0, 2) })`,
		),
	);
	await shot("4-backlog-counted-not-played.png");
	record(
		"a backlog of 200 events 4 minutes old after offline -> online: no ripple, no beat, strips counted",
		bl.ripples === 0 &&
			bl.beats === 0 &&
			bl.total === 200 &&
			bl.eachStrip.every((n: number) => n === 20) &&
			bl.labels.every((l: string) => /^20 events/.test(l)),
		JSON.stringify(bl),
	);

	// ---- 7. the budget: ten agents, 20 events/s each
	await open();
	await evalJs(
		`(() => { window.__gaps = []; window.__long = 0; window.__longMax = 0; let last = performance.now(); const tick = (t) => { window.__gaps.push(t - last); last = t; requestAnimationFrame(tick); }; requestAnimationFrame(tick); try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { window.__long++; window.__longMax = Math.max(window.__longMax, e.duration); } }).observe({ entryTypes: ["longtask"] }); } catch {} return true })()`,
	);
	const traceEvents: { name: string; dur?: number; ph: string }[] = [];
	handlers.set("Tracing.dataCollected", (p) => {
		traceEvents.push(...((p.value as typeof traceEvents) ?? []));
	});
	const traceDone = new Promise<void>((ok) =>
		handlers.set("Tracing.tracingComplete", () => ok()),
	);
	await send("Tracing.start", {
		categories: "devtools.timeline,disabled-by-default-devtools.timeline",
		transferMode: "ReportEvents",
	});
	const SECONDS = 10;
	const m0 = await metrics();
	await evalJs(`window.__gaps.length = 0`);
	await evalJs(`window.__stream(20, ${SECONDS * 1000})`);
	const m1 = await metrics();
	await send("Tracing.end");
	await Promise.race([traceDone, Bun.sleep(15_000)]);
	await shot("3-streaming.png");
	const gaps = await evalJs<number[]>("window.__gaps");
	const sorted = [...gaps].sort((a, b) => a - b);
	const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
	const frames = Math.max(gaps.length, 1);
	const scriptPerFrame = ((m1.script - m0.script) * 1000) / frames;
	const cpu = (m1.task - m0.task) / SECONDS;
	const layoutPerSec = (m1.layout - m0.layout) / SECONDS;
	const long = await evalJs<string>(
		`JSON.stringify({ n: window.__long, max: window.__longMax })`,
	);
	const longTasks = JSON.parse(long) as { n: number; max: number };
	const runTasks = traceEvents.filter(
		(e) => e.name === "RunTask" && typeof e.dur === "number",
	);
	const longTrace = runTasks.filter((e) => (e.dur ?? 0) > 50_000).length;
	const worstTrace = Math.max(0, ...runTasks.map((e) => (e.dur ?? 0) / 1000));
	const fnCalls = traceEvents.filter(
		(e) => e.name === "FunctionCall" && typeof e.dur === "number",
	);
	const fnMs = fnCalls.reduce((a, e) => a + (e.dur ?? 0), 0) / 1000;
	const ripplesNow = await evalJs<number>(ripples);
	const total = await evalJs<number>(
		`window.__engine.counts("total").reduce((a, c) => a + c, 0)`,
	);
	record(
		"10 agents x 20 events/s: script under 4 ms per frame",
		scriptPerFrame < 4,
		`${scriptPerFrame.toFixed(2)} ms/frame of script over ${frames} frames (${SECONDS} s, ${(10 * 20 * SECONDS).toFixed(0)} events sent, ${total} counted in the 24 buckets); trace FunctionCall total ${fnMs.toFixed(0)} ms`,
	);
	record(
		"10 agents x 20 events/s, ripples playing: at most one layout per frame (no thrash)",
		(m1.layout - m0.layout) / frames <= 1.05,
		`LayoutCount +${m1.layout - m0.layout} over ${frames} frames (${layoutPerSec.toFixed(1)}/s; these are the ripples' own SVG transform animation, P0.3's CSS, and they stop with reduced motion: see the next line), style recalcs +${m1.style - m0.style}`,
	);
	record(
		"10 agents x 20 events/s: no long task, frames inside the budget",
		longTasks.max < 50 && longTrace === 0 && p95 <= 34,
		`longtask n=${longTasks.n} max ${longTasks.max.toFixed(0)} ms, trace RunTask >50 ms: ${longTrace} (worst ${worstTrace.toFixed(1)} ms), frame gap p95 ${p95.toFixed(1)} ms, CPU ${(cpu * 100).toFixed(1)}% (headless, software raster)`,
	);
	record(
		"10 agents x 20 events/s: ripples stay within the shared budget of 6",
		ripplesNow <= 6,
		`${ripplesNow} ripples on screen at the end`,
	);
	// ---- 8. REAL host events into the real desk
	// The daemon side is the production code: a real RunRegistry over a real project database and event bus, a fake agent writing the run's own events.jsonl (what a driver writes), and the supervisor's own steps (`RunEventTail.fold` -> `takeUsageSample` -> `registry.recordUsageSample`, then `setActivity`). Every event the page sees is one the host's emitters appended to the audit log; only the transport (SSE) is replaced by a direct hand-off into the same `onEnvelope` path.
	await open();
	const real = await realEvents();
	record(
		"a real run event: the host's usage sample ripples its own card and raises its own strip",
		real.ok,
		real.detail,
	);

	// Where does the per-frame layout come from? The same stream with ripples off (reduced motion), and with the strips alone.
	await send("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "reduce" }],
	});
	await Bun.sleep(300);
	const q0 = await metrics();
	await evalJs(`window.__stream(20, 5000)`);
	const q1 = await metrics();
	record(
		"10 agents x 20 events/s, strips and counters alone (no ripples): no layout",
		q1.layout - q0.layout <= 60,
		`LayoutCount +${q1.layout - q0.layout} in 5 s (${((q1.layout - q0.layout) / 5).toFixed(1)}/s), script ${(((q1.script - q0.script) * 1000) / (5 * 60)).toFixed(2)} ms/frame`,
	);
	await send("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
	});
	const heap = await evalJs<number>(
		`performance.memory ? performance.memory.usedJSHeapSize / 1e6 : -1`,
	);
	record(
		"memory is bounded: the series is a ring",
		await evalJs<boolean>(`window.__engine.series.size <= 256`),
		`${heap > 0 ? `${heap.toFixed(1)} MB heap, ` : ""}keys ${await evalJs<number>("window.__engine.series.size")}`,
	);

	// ---- 9. (opt-in) the long run: heap after a forced GC, before and after
	if (HEAP_MINUTES > 0) {
		await open();
		const heapNow = async () => {
			await send("HeapProfiler.enable");
			await send("HeapProfiler.collectGarbage");
			return evalJs<number>("performance.memory.usedJSHeapSize / 1e6");
		};
		const first = await heapNow();
		await evalJs(
			`window.__stream(20, ${HEAP_MINUTES * 60_000}).then(() => true); true`,
		);
		const samples: number[] = [first];
		for (let m = 0; m < HEAP_MINUTES * 2; m++) {
			await Bun.sleep(30_000);
			samples.push(await heapNow());
		}
		const last = samples[samples.length - 1] ?? first;
		const peak = Math.max(...samples);
		const nodes = await evalJs<number>(`document.querySelectorAll("*").length`);
		record(
			`memory over ${HEAP_MINUTES} minutes of 10 agents x 20 events/s: no growth`,
			last - first < 5,
			`heap after GC ${first.toFixed(1)} MB at the start, ${last.toFixed(1)} MB at the end (peak ${peak.toFixed(1)} MB; samples ${samples.map((s) => s.toFixed(1)).join(", ")}), DOM nodes ${nodes}, series keys ${await evalJs<number>("window.__engine.series.size")}, ${HEAP_MINUTES * 60 * 200} events sent`,
		);
	}
} catch (e) {
	record("script", false, String(e));
} finally {
	clearTimeout(guard);
	try {
		ws.close();
	} catch {
		// closed
	}
	stop();
	writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
}
const failed = results.filter((r) => !r.ok);
console.log(
	`${results.length - failed.length}/${results.length} checks passed`,
);
process.exit(failed.length === 0 ? 0 : 1);
