/**
 * Real-browser check of the desk's motion primitives (apps/start/src/desk/motion).
 *
 *   bun run tools/desk-motion-check.ts <outDir>
 *
 * Bundles the real components with Bun into a throwaway page under <outDir>
 * (no dev server, no route), opens it in headless Chrome over the DevTools
 * protocol, and checks what a unit test cannot:
 *
 *   1. reduced motion, by COMPUTED STYLE: with the OS preference emulated every
 *      animated desk element reports `animation-name: none`; the Settings
 *      override Full brings the breath back and Calm removes it with no OS
 *      preference;
 *   2. the visibility pause: `data-hidden` pauses the loops and the blink timer
 *      stops; it resumes on return;
 *   3. the offscreen pause: a face scrolled out of view is marked and paused;
 *   4. the frame budget: ten faces, five windows moving and five still in turn:
 *      what the animation adds to TaskDuration (`motion-cpu-budget.ts`), layout
 *      count and the frame gaps seen by requestAnimationFrame. Set
 *      PERF_BURN_MS to burn that long in every moving frame, to see the check
 *      fail;
 *   5. screenshots of every face state at 1x and 3x, in Daylight and in Lamp.
 *
 * Needs Chrome: set CHROME, or have google-chrome-stable on PATH. Exits
 * non-zero when a check fails. Foreground only; it starts and stops its own
 * browser and leaves nothing running.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { judgeMotionCpu, MIN_WINDOWS } from "./motion-cpu-budget.ts";

const root = resolve(import.meta.dir, "..");
const desk = join(root, "apps/start/src/desk");
const out = resolve(process.argv[2] ?? join(root, ".work/motion-check"));
mkdirSync(out, { recursive: true });

const chromePath = process.env.CHROME ?? Bun.which("google-chrome-stable");
if (!chromePath) {
	console.error("no Chrome: set CHROME or put google-chrome-stable on PATH");
	process.exit(2);
}

// ---------------------------------------------------------------- the page
// The entry lives under apps/start/node_modules (ignored by git) so `react` resolves from the app.
const entryDir = join(root, "apps/start/node_modules/.cache/desk-motion-check");
mkdirSync(entryDir, { recursive: true });
const entry = join(entryDir, "entry.tsx");
writeFileSync(
	entry,
	`import { createRoot } from "react-dom/client";
import { Face } from ${JSON.stringify(join(desk, "motion/Face"))};
import { MotionCatalog } from ${JSON.stringify(join(desk, "motion/MotionCatalog"))};
import { FACE_STATES } from ${JSON.stringify(join(desk, "motion/faces"))};

const q = new URLSearchParams(location.search);
const perf = q.has("perf");
const only = q.get("states")?.split(",") ?? null;
const pool = only ? FACE_STATES.filter((s) => only.includes(s)) : FACE_STATES;
const host = document.getElementById("app");
if (host) {
	createRoot(host).render(
		perf ? (
			<div style={{ display: "flex", gap: 16, padding: 16, flexWrap: "wrap" }}>
				{Array.from({ length: 10 }, (_, i) => (
					<Face key={i} state={pool[i % pool.length]} size={i % 2 ? 58 : 88} />
				))}
			</div>
		) : (
			<div className="dk-paper" style={{ background: "var(--room)", color: "var(--ink)", fontFamily: "var(--font-text)", padding: 24, maxWidth: 1100 }}>
				<MotionCatalog />
				<div style={{ height: 3000 }} />
				<Face state="working" size={58} className="far" />
			</div>
		),
	);
}
`,
);
const built = await Bun.build({
	entrypoints: [entry],
	target: "browser",
	format: "iife",
	minify: false,
	define: { "process.env.NODE_ENV": '"production"' },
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
]
	.map((f) => readFileSync(join(desk, f), "utf8"))
	.join("\n");
writeFileSync(
	join(out, "page.html"),
	`<!doctype html><html lang="en" data-light="day"><head><meta charset="utf-8"><title>motion</title><style>${css}\nbody{margin:0;background:var(--room)}</style></head><body><div id="app"></div><script src="bundle.js"></script></body></html>`,
);
const pageUrl = `file://${join(out, "page.html")}`;

// ---------------------------------------------------------------- Chrome
const profile = join(out, "profile");
rmSync(profile, { recursive: true, force: true });
mkdirSync(profile, { recursive: true });
const port = 9300 + (process.pid % 500);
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
const guard = setTimeout(() => {
	console.error("timed out");
	stop();
	process.exit(124);
}, 240_000);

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
const events = new Map<string, () => void>();
ws.onmessage = (m) => {
	const d = JSON.parse(String(m.data)) as {
		id?: number;
		method?: string;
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
	} else if (d.method && events.has(d.method)) events.get(d.method)?.();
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
		exceptionDetails?: { text: string };
	}>("Runtime.evaluate", {
		expression,
		returnByValue: true,
		awaitPromise: true,
	});
	if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
	return r.result.value;
}
async function open(query = ""): Promise<void> {
	const loaded = new Promise<void>((ok) =>
		events.set("Page.loadEventFired", ok),
	);
	await send("Page.navigate", { url: pageUrl + query });
	await Promise.race([loaded, Bun.sleep(20_000)]);
	await Bun.sleep(600);
}

const results: { check: string; ok: boolean; detail: string }[] = [];
const record = (check: string, ok: boolean, detail: string) => {
	results.push({ check, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"} ${check}: ${detail}`);
};

try {
	await send("Page.enable");
	await send("Emulation.setDeviceMetricsOverride", {
		width: 1200,
		height: 900,
		deviceScaleFactor: 1,
		mobile: false,
	});
	await send("Performance.enable");

	// ---- 1. reduced motion, by computed style
	const probe = `(() => {
	  const names = (sel) => [...document.querySelectorAll(sel)].map((e) => getComputedStyle(e).animationName);
	  const allNone = (a) => a.length > 0 && a.every((n) => n === "none");
	  const face = names(".dk-face");
	  const dots = names(".dk-face__dots i");
	  const listen = names(".dk-face__listen");
	  const halo = names(".dk-halo");
	  const speak = names('.dk-face[data-state="speaking"] .dk-face__speak');
	  return JSON.stringify({ faces: face.length, faceNone: allNone(face), dotsNone: allNone(dots), listenNone: allNone(listen), haloNone: allNone(halo), speakNone: allNone(speak), faceNames: [...new Set(face)] });
	})()`;
	await open();
	const base = JSON.parse(await evalJs<string>(probe));
	record(
		"motion on by default",
		base.faceNames.includes("dk-breathe") && !base.dotsNone,
		`faces=${base.faces} names=${base.faceNames.join(",")}`,
	);
	await send("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "reduce" }],
	});
	const os = JSON.parse(await evalJs<string>(probe));
	record(
		"OS reduced motion removes every animation (computed style)",
		os.faceNone && os.dotsNone && os.listenNone && os.haloNone && os.speakNone,
		JSON.stringify(os),
	);
	await evalJs(`document.documentElement.setAttribute("data-motion","full")`);
	const full = JSON.parse(await evalJs<string>(probe));
	record(
		"Settings 'Full' beats the OS preference",
		full.faceNames.includes("dk-breathe"),
		`names=${full.faceNames.join(",")}`,
	);
	await send("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
	});
	await evalJs(`document.documentElement.setAttribute("data-motion","reduce")`);
	const calm = JSON.parse(await evalJs<string>(probe));
	record(
		"Settings 'Calm' removes animation with no OS preference",
		calm.faceNone && calm.dotsNone && calm.haloNone,
		JSON.stringify(calm),
	);
	await evalJs(`document.documentElement.removeAttribute("data-motion")`);

	// ---- 2. the visibility pause
	const blinkLog = `(() => { window.__blinks = 0; const seen = new WeakSet(); new MutationObserver((ms) => { for (const m of ms) if (m.attributeName === "data-blink" && m.target.hasAttribute("data-blink")) window.__blinks++; }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-blink"] }); return true })()`;
	await open();
	await evalJs(blinkLog);
	await Bun.sleep(8500);
	const blinksVisible = await evalJs<number>("window.__blinks");
	record(
		"blink timer runs while visible",
		blinksVisible > 0,
		`${blinksVisible} blinks in 8.5 s`,
	);
	await evalJs(
		`(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); window.__blinks = 0; })()`,
	);
	await Bun.sleep(8500);
	const hiddenState = JSON.parse(
		await evalJs<string>(
			`JSON.stringify({ blinks: window.__blinks, attr: document.documentElement.hasAttribute("data-hidden"), paused: getComputedStyle(document.querySelector(".dk-face")).animationPlayState, eyesOpen: document.querySelectorAll(".dk-face[data-blink]").length })`,
		),
	);
	record(
		"hidden tab: data-hidden set, animations paused, blink timer stopped",
		hiddenState.attr &&
			hiddenState.paused === "paused" &&
			hiddenState.blinks === 0 &&
			hiddenState.eyesOpen === 0,
		JSON.stringify(hiddenState),
	);
	await evalJs(
		`(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange")); window.__blinks = 0; })()`,
	);
	await Bun.sleep(8500);
	const back = await evalJs<number>("window.__blinks");
	record("blink timer resumes on return", back > 0, `${back} blinks in 8.5 s`);

	// ---- 3. offscreen pause
	await evalJs(`window.scrollTo(0, 0)`);
	await Bun.sleep(400);
	const off = JSON.parse(
		await evalJs<string>(
			`JSON.stringify({ far: document.querySelector(".far")?.hasAttribute("data-offscreen"), near: document.querySelector(".dk-face:not(.far)")?.hasAttribute("data-offscreen"), farState: getComputedStyle(document.querySelector(".far")).animationPlayState })`,
		),
	);
	record(
		"a face scrolled out of view is paused",
		off.far === true && off.near === false && off.farState === "paused",
		JSON.stringify(off),
	);

	// ---- 4. frame budget: ten faces
	await open(
		`?perf=1${process.env.PERF_STATES ? `&states=${process.env.PERF_STATES}` : ""}`,
	);
	await evalJs(
		`(() => { window.__gaps = []; let last = performance.now(); const tick = (t) => { window.__gaps.push(t - last); last = t; window.__raf = requestAnimationFrame(tick); }; window.__raf = requestAnimationFrame(tick); return true })()`,
	);
	const metric = async () => {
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
	// Windows in turn, still then moving, so that drift on the machine hits both.
	const WINDOW = 1.5;
	const burn = Number(process.env.PERF_BURN_MS ?? 0);
	if (burn > 0)
		await evalJs(
			`(() => { const burn = () => { if (!document.documentElement.hasAttribute("data-motion")) { const end = performance.now() + ${burn}; while (performance.now() < end); } requestAnimationFrame(burn); }; burn(); return true })()`,
		);
	const still: number[] = [];
	const moving: number[] = [];
	let layouts = 0;
	let styles = 0;
	let script = 0;
	for (let i = 0; i < MIN_WINDOWS * 2; i++) {
		const isStill = i % 2 === 0;
		await evalJs(
			isStill
				? `document.documentElement.setAttribute("data-motion","reduce")`
				: `document.documentElement.removeAttribute("data-motion")`,
		);
		await Bun.sleep(250);
		const from = await metric();
		await Bun.sleep(WINDOW * 1000);
		const to = await metric();
		(isStill ? still : moving).push((to.task - from.task) / WINDOW);
		if (!isStill) {
			layouts += to.layout - from.layout;
			styles += to.style - from.style;
			script += to.script - from.script;
		}
	}
	const gaps = await evalJs<number[]>("window.__gaps");
	const sorted = [...gaps].sort((a, b) => a - b);
	const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
	const over = gaps.filter((g) => g > 24).length;
	const faces = await evalJs<number>(
		`document.querySelectorAll(".dk-face").length`,
	);
	const cpu = judgeMotionCpu(still, moving);
	record(
		"10 faces animating: the CPU it adds (TaskDuration)",
		faces === 10 && cpu.ok,
		`${cpu.detail}; ${faces} faces (headless, software raster)`,
	);
	record(
		"10 faces animating: no layout thrash",
		layouts < 30,
		`LayoutCount +${layouts}, style recalcs +${styles}, script ${(script * 1000).toFixed(0)} ms (moving windows)`,
	);
	record(
		"10 faces animating: frames stay inside the budget",
		over / Math.max(gaps.length, 1) < 0.02 && p95 <= 24,
		`${gaps.length} frames, p95 gap ${p95.toFixed(1)} ms, ${over} over 24 ms`,
	);

	// ---- 5. screenshots: every state at 1x and 3x, Daylight and Lamp
	await send("Emulation.setDeviceMetricsOverride", {
		width: 1200,
		height: 900,
		deviceScaleFactor: 1,
		mobile: false,
	});
	for (const light of ["day", "lamp"]) {
		await open();
		await evalJs(
			`document.documentElement.setAttribute("data-light", ${JSON.stringify(light)}); document.querySelector(".far")?.remove(); [...document.querySelectorAll("div")].filter(d => d.style.height === "3000px").forEach(d => d.remove()); document.documentElement.setAttribute("data-motion","reduce"); true`,
		);
		await Bun.sleep(1000);
		const h = await evalJs<number>(
			`Math.ceil(document.documentElement.scrollHeight)`,
		);
		await send("Emulation.setDeviceMetricsOverride", {
			width: 1200,
			height: h,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await Bun.sleep(300);
		const shot = await send<{ data: string }>("Page.captureScreenshot", {
			format: "png",
		});
		writeFileSync(
			join(out, `catalog-${light}.png`),
			Buffer.from(shot.data, "base64"),
		);
		console.log(`shot ${join(out, `catalog-${light}.png`)} (${h}px tall)`);
		await send("Emulation.setDeviceMetricsOverride", {
			width: 1200,
			height: 900,
			deviceScaleFactor: 1,
			mobile: false,
		});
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
