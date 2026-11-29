/**
 * The same driver as `browser.ts`, for headless Chrome over the DevTools
 * protocol, for machines without Firefox. Same public methods, so the capture
 * loop does not care which one it has.
 *
 * Focus emulation is on (`Emulation.setFocusEmulationEnabled`): a headless
 * page is not focused by default, so `document.hasFocus()` is false and a
 * focus-opened tooltip would never be seen. With it on, Tab and `focus()`
 * behave as in a window the owner is looking at.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserOptions, Issue } from "./browser.ts";
import { fullPageBands, partFileName } from "./plan.ts";

type Json = Record<string, unknown>;

const STREAMING =
	/(live\.stream|live\.events|usage\.changes|runOutput|\.changes\b|text\/event-stream)/;
const PLUMBING =
	/\/(@vite|@react-refresh|__vite|node_modules\/\.vite|@id|@fs)\b|\.(?:woff2?|map)(\?|$)|favicon/;

const KEYS: Record<string, { key: string; code: string; vk: number }> = {
	Escape: { key: "Escape", code: "Escape", vk: 27 },
	Enter: { key: "Enter", code: "Enter", vk: 13 },
	Tab: { key: "Tab", code: "Tab", vk: 9 },
	ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
	ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
	Home: { key: "Home", code: "Home", vk: 36 },
	End: { key: "End", code: "End", vk: 35 },
};
const MODS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

export class ChromeBrowser {
	private proc: ChildProcess | null = null;
	private ws!: WebSocket;
	private nextId = 0;
	private pending = new Map<
		number,
		{ ok: (v: Json) => void; fail: (e: Error) => void }
	>();
	private profile = "";
	private inflight = new Set<string>();
	private lastNetworkAt = Date.now();
	private documentStatus = new Map<string, number>();
	private requestUrl = new Map<string, string>();
	private preloadId: string | null = null;
	private loaded: (() => void) | null = null;
	issues: Issue[] = [];
	knownWarnings = 0;

	async launch(opts: BrowserOptions): Promise<void> {
		this.profile = mkdtempSync(join(tmpdir(), "mfw-screenshots-cr-"));
		this.proc = spawn(
			opts.binary,
			[
				"--headless=new",
				// A free port, told by Chrome in its profile: a run starts a browser per section, and a guessed port could be another run's browser.
				"--remote-debugging-port=0",
				`--user-data-dir=${this.profile}`,
				"--no-sandbox",
				"--disable-gpu",
				"--hide-scrollbars",
				"--force-color-profile=srgb",
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-background-networking",
				"--disable-dev-shm-usage",
				"about:blank",
			],
			{
				stdio: "ignore",
				detached: true,
				env: { ...process.env, ...opts.env },
			},
		);
		this.proc.on("error", () => {});
		const wsUrl = await this.pageSocket();
		this.ws = new WebSocket(wsUrl);
		await new Promise<void>((ok, fail) => {
			this.ws.onopen = () => ok();
			this.ws.onerror = () => fail(new Error("devtools socket"));
		});
		this.ws.onmessage = (ev) => this.onMessage(JSON.parse(String(ev.data)));
		for (const m of ["Page", "Network", "Runtime", "Log"])
			await this.send(`${m}.enable`);
		await this.send("Emulation.setFocusEmulationEnabled", { enabled: true });
		await this.send("Emulation.setEmulatedMedia", {
			features: [
				{
					name: "prefers-reduced-motion",
					value:
						process.env.MFW_SHOTS_MOTION === "1" ? "no-preference" : "reduce",
				},
			],
		});
		await this.probeConsole();
	}

	private async pageSocket(): Promise<string> {
		for (let i = 0; i < 120; i++) {
			try {
				const port = Number(
					readFileSync(join(this.profile, "DevToolsActivePort"), "utf8").split(
						"\n",
					)[0],
				);
				const res = await fetch(`http://127.0.0.1:${port}/json/list`);
				const list = (await res.json()) as Array<{
					type: string;
					webSocketDebuggerUrl: string;
				}>;
				const page = list.find((t) => t.type === "page");
				if (page) return page.webSocketDebuggerUrl;
			} catch {
				// not up yet
			}
			await Bun.sleep(250);
		}
		throw new Error("could not reach headless Chrome");
	}

	private send(method: string, params: Json = {}): Promise<Json> {
		const id = ++this.nextId;
		return new Promise((ok, fail) => {
			this.pending.set(id, { ok, fail });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	private onMessage(msg: Json): void {
		if (typeof msg.id === "number") {
			const p = this.pending.get(msg.id);
			if (!p) return;
			this.pending.delete(msg.id);
			const err = msg.error as { message?: string } | undefined;
			if (err) p.fail(new Error(err.message ?? "devtools error"));
			else p.ok((msg.result ?? {}) as Json);
			return;
		}
		const p = (msg.params ?? {}) as Json;
		const now = Date.now();
		switch (msg.method) {
			case "Page.loadEventFired":
				this.loaded?.();
				break;
			case "Network.requestWillBeSent": {
				const req = p.request as { url: string };
				const id = String(p.requestId);
				this.requestUrl.set(id, req.url);
				if (!STREAMING.test(req.url) && !PLUMBING.test(req.url)) {
					this.inflight.add(id);
					this.lastNetworkAt = now;
				}
				break;
			}
			case "Network.responseReceived": {
				const res = p.response as {
					url: string;
					status: number;
					mimeType?: string;
				};
				if (res.mimeType?.includes("html"))
					this.documentStatus.set(res.url, res.status);
				if (res.status >= 400 && !PLUMBING.test(res.url))
					this.issues.push({
						kind: "http",
						text: `HTTP ${res.status}: ${res.url}`,
					});
				break;
			}
			case "Network.loadingFinished":
				this.inflight.delete(String(p.requestId));
				this.lastNetworkAt = now;
				break;
			case "Network.loadingFailed": {
				const id = String(p.requestId);
				this.inflight.delete(id);
				this.lastNetworkAt = now;
				const url = this.requestUrl.get(id) ?? "";
				if (!p.canceled && !PLUMBING.test(url))
					this.issues.push({
						kind: "fetch",
						text: `${String(p.errorText)} ${url}`,
					});
				break;
			}
			case "Runtime.exceptionThrown": {
				const d = p.exceptionDetails as {
					text: string;
					exception?: { description?: string };
				};
				this.issues.push({
					kind: "exception",
					text: (d.exception?.description ?? d.text).slice(0, 400),
				});
				break;
			}
			case "Log.entryAdded": {
				const e = p.entry as { level: string; text: string; url?: string };
				// A failed request is already reported by the network events.
				if (/Failed to load resource/.test(e.text)) break;
				if (e.text.includes("screenshots-probe")) break;
				if (e.level === "error" || e.level === "warning")
					this.issues.push({
						kind: "console",
						text: `${e.level}: ${e.text.slice(0, 400)}`,
					});
				break;
			}
			case "Runtime.consoleAPICalled": {
				const level = String(p.type);
				const args = (p.args as Array<{ value?: unknown }>) ?? [];
				const text = args.map((a) => String(a.value ?? "")).join(" ");
				if (text.includes("screenshots-probe")) {
					this.sawProbe = true;
					break;
				}
				if (/tree hydrated but some attributes/.test(text)) {
					this.knownWarnings++;
					break;
				}
				if (level === "error")
					this.issues.push({ kind: "console", text: text.slice(0, 400) });
				break;
			}
		}
	}
	private sawProbe = false;

	private async probeConsole(): Promise<void> {
		await this.eval(`(console.error("screenshots-probe"), 1)`);
		await Bun.sleep(300);
		if (!this.sawProbe)
			console.warn(
				"WARNING: console events are not reaching the capture; 'no errors' is not trustworthy",
			);
		this.issues = [];
	}

	async eval<T = unknown>(expression: string): Promise<T> {
		const r = (await this.send("Runtime.evaluate", {
			expression: `(async()=>{ const v = await (${expression}); return JSON.stringify(v ?? null); })()`,
			awaitPromise: true,
			returnByValue: true,
		})) as {
			result?: { value?: string };
			exceptionDetails?: { text: string; exception?: { description?: string } };
		};
		if (r.exceptionDetails)
			throw new Error(
				r.exceptionDetails.exception?.description ?? r.exceptionDetails.text,
			);
		return JSON.parse(r.result?.value ?? "null") as T;
	}

	private dpr = 1;

	async setViewport(w: number, h: number, dpr: number): Promise<void> {
		this.dpr = dpr;
		await this.send("Emulation.setDeviceMetricsOverride", {
			width: w,
			height: h,
			deviceScaleFactor: dpr,
			mobile: false,
		});
	}

	/** A phone as far as the page can tell: a touch screen with a coarse pointer, at this size. Navigate after it. */
	async touchDevice(w: number, h: number, dpr: number): Promise<void> {
		this.dpr = dpr;
		await this.send("Emulation.setDeviceMetricsOverride", {
			width: w,
			height: h,
			deviceScaleFactor: dpr,
			mobile: true,
		});
		await this.send("Emulation.setTouchEmulationEnabled", {
			enabled: true,
			maxTouchPoints: 5,
		});
	}

	/** Page scripts on or off, from the next load: off shows what the server's HTML paints. */
	async setScripts(enabled: boolean): Promise<void> {
		await this.send("Emulation.setScriptExecutionDisabled", {
			value: !enabled,
		});
	}

	async setPreload(source: string): Promise<void> {
		if (this.preloadId) {
			await this.send("Page.removeScriptToEvaluateOnNewDocument", {
				identifier: this.preloadId,
			}).catch(() => {});
			this.preloadId = null;
		}
		const r = (await this.send("Page.addScriptToEvaluateOnNewDocument", {
			source: `(() => { ${source} })()`,
		})) as { identifier: string };
		this.preloadId = r.identifier;
	}

	/** One more script for every new document, beside whatever `setPreload` installed. */
	async addPreload(source: string): Promise<void> {
		await this.send("Page.addScriptToEvaluateOnNewDocument", {
			source: `(() => { ${source} })()`,
		});
	}

	async goto(url: string, timeoutMs = 60_000): Promise<number> {
		this.documentStatus.delete(url);
		let timedOut = false;
		const loaded = new Promise<void>((ok) => {
			this.loaded = ok;
		});
		await this.send("Page.navigate", { url });
		await Promise.race([
			loaded,
			Bun.sleep(timeoutMs).then(() => {
				timedOut = true;
			}),
		]);
		if (timedOut)
			this.issues.push({
				kind: "fetch",
				text: `navigation to ${url} timed out`,
			});
		return this.documentStatus.get(url) ?? 0;
	}

	async settle(quietMs = 900, maxMs = 30_000): Promise<void> {
		const t0 = Date.now();
		let lastCount = -1;
		let lastChange = Date.now();
		while (Date.now() - t0 < maxMs) {
			const state = await this.eval<{ n: number; busy: boolean }>(`(() => ({
				n: document.querySelectorAll('*').length + document.body.innerText.length,
				busy: !!document.querySelector('[aria-busy="true"], .mfw-skeleton'),
			}))()`).catch(() => ({ n: -1, busy: true }));
			if (state.n !== lastCount) {
				lastCount = state.n;
				lastChange = Date.now();
			}
			const now = Date.now();
			const netQuiet =
				this.inflight.size === 0 && now - this.lastNetworkAt > quietMs;
			if (netQuiet && !state.busy && now - lastChange > quietMs) return;
			await Bun.sleep(150);
		}
	}

	async waitFor(selector: string, timeoutMs = 20_000): Promise<boolean> {
		const t0 = Date.now();
		while (Date.now() - t0 < timeoutMs) {
			if (
				await this.eval<boolean>(
					`!!document.querySelector(${JSON.stringify(selector)})`,
				)
			)
				return true;
			await Bun.sleep(150);
		}
		return false;
	}

	/** A chord: modifiers held, the last key pressed (a single character or a named key). */
	async key(chord: string[]): Promise<void> {
		const mods = chord
			.filter((k) => k in MODS)
			.reduce((n, k) => n | (MODS[k] ?? 0), 0);
		const main = chord.filter((k) => !(k in MODS)).pop() ?? "";
		const named = KEYS[main];
		const info = named ?? {
			key: main,
			code: /^[a-z]$/i.test(main) ? `Key${main.toUpperCase()}` : main,
			vk: main.toUpperCase().charCodeAt(0),
		};
		const base = {
			modifiers: mods,
			key: info.key,
			code: info.code,
			windowsVirtualKeyCode: info.vk,
		};
		// Enter also types its character, or a focused button is never clicked by it.
		const text =
			main === "Enter" && mods === 0
				? "\r"
				: !named && mods === 0
					? main
					: undefined;
		await this.send("Input.dispatchKeyEvent", {
			type: text ? "keyDown" : "rawKeyDown",
			...base,
			...(text ? { text } : {}),
		});
		await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
	}

	/**
	 * Type text with real key events through the browser's input pipeline, so the
	 * page's own key handling runs: `\n` is Shift+Enter, `submit` presses a plain
	 * Enter. (The same contract as the Firefox driver's `type`.)
	 */
	async type(text: string, submit = false): Promise<void> {
		const enter = async (shift: boolean) => {
			const base = {
				modifiers: shift ? (MODS.Shift ?? 8) : 0,
				key: "Enter",
				code: "Enter",
				windowsVirtualKeyCode: 13,
			};
			await this.send("Input.dispatchKeyEvent", {
				type: "keyDown",
				...base,
				text: "\r",
			});
			await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
		};
		for (const ch of text) {
			if (ch === "\n") await enter(true);
			else await this.key([ch]);
		}
		if (submit) await enter(false);
	}

	/** A real mouse event through the browser's input pipeline (not a dispatched DOM event). `held`: a move with the left button down (a drag); `clicks`: 2 for the second press of a double-click. */
	async mouse(
		type: "mousePressed" | "mouseReleased" | "mouseMoved",
		x: number,
		y: number,
		{ held = false, clicks = 1 }: { held?: boolean; clicks?: number } = {},
	): Promise<void> {
		const idle = type === "mouseMoved" && !held;
		await this.send("Input.dispatchMouseEvent", {
			type,
			x,
			y,
			button: idle ? "none" : "left",
			buttons: type === "mousePressed" || held ? 1 : 0,
			clickCount: type === "mouseMoved" ? 0 : clicks,
		});
	}

	/** The renderer's own running totals (`RecalcStyleDuration`, `LayoutDuration`, in seconds; the `*Count`s). Read twice and subtract. */
	async metrics(): Promise<Record<string, number>> {
		await this.send("Performance.enable");
		const r = (await this.send("Performance.getMetrics")) as {
			metrics: { name: string; value: number }[];
		};
		return Object.fromEntries(r.metrics.map((m) => [m.name, m.value]));
	}

	/** What the page is told about reduced motion, from now on. */
	async motion(allowed: boolean): Promise<void> {
		await this.send("Emulation.setEmulatedMedia", {
			features: [
				{
					name: "prefers-reduced-motion",
					value: allowed ? "no-preference" : "reduce",
				},
			],
		});
	}

	/** A real touch through the input pipeline: start, move or end of one finger. */
	async touch(
		type: "touchStart" | "touchMove" | "touchEnd",
		x: number,
		y: number,
	): Promise<void> {
		await this.send("Input.dispatchTouchEvent", {
			type,
			touchPoints: type === "touchEnd" ? [] : [{ x, y }],
		});
	}

	/** Press or release one key on its own (a key held down is a down now and an up later). */
	async keyEvent(type: "down" | "up", key: "Enter" | " "): Promise<void> {
		const named = KEYS[key] ?? { key, code: key, vk: key.charCodeAt(0) };
		await this.send("Input.dispatchKeyEvent", {
			type: type === "down" ? "rawKeyDown" : "keyUp",
			key: named.key,
			code: named.code,
			windowsVirtualKeyCode: named.vk,
		});
	}

	async hover(selector: string, waitMs = 900): Promise<boolean> {
		const at = await this.eval<{ x: number; y: number } | null>(`(() => {
			const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => {
				const r = e.getBoundingClientRect();
				return r.width > 0 && r.height > 0;
			});
			if (!el) return null;
			el.scrollIntoView({ block: "center" });
			const r = el.getBoundingClientRect();
			return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
		})()`);
		if (!at) return false;
		await this.send("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x: at.x - 4,
			y: at.y,
		});
		await this.send("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x: at.x,
			y: at.y,
		});
		await Bun.sleep(waitMs);
		return true;
	}

	async clickText(
		text: string,
		selector = "button,a,[role=tab],[role=button],[role=menuitem]",
	): Promise<boolean> {
		return this.eval<boolean>(`(() => {
			const want = ${JSON.stringify(text.toLowerCase())};
			const els = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((e) => {
				const r = e.getBoundingClientRect();
				return r.width > 0 && r.height > 0;
			});
			const el = els.find((e) => (e.textContent || '').trim().toLowerCase().includes(want)
				|| (e.getAttribute('aria-label') || '').toLowerCase().includes(want)
				|| (e.getAttribute('title') || '').toLowerCase().includes(want));
			if (!el) return false;
			el.click();
			return true;
		})()`);
	}

	async screenshot(file: string): Promise<void> {
		const r = (await this.send("Page.captureScreenshot", {
			format: "png",
		})) as { data: string };
		writeFileSync(file, Buffer.from(r.data, "base64"));
	}

	/**
	 * The whole page, however tall: the document's real height, cut into bands that fit
	 * one texture and photographed beyond the viewport, so nothing is cut off and nothing
	 * is repeated. A page that fits is one file; a taller one `-p1`, `-p2`, ...
	 * Returns the files written, top to bottom.
	 */
	async screenshotFullPage(file: string): Promise<string[]> {
		const info = await this.eval<{ w: number; h: number }>(
			`({ w: window.innerWidth, h: Math.max(document.documentElement.scrollHeight, ...[...document.querySelectorAll('main, [data-scroll], .dk-cat, .overflow-auto, .overflow-y-auto')].map((e) => e.scrollHeight)) })`,
		);
		const bands = fullPageBands(info.h, this.dpr);
		const files: string[] = [];
		// The viewport is made as tall as the page (one texture at most): a page that scrolls inside a
		// container, or sizes things by the viewport, then lays out in full and paints in full.
		const bandH = bands[0]?.[1] ?? info.h;
		await this.setViewport(info.w, bandH, this.dpr);
		try {
			for (const [i, [top, height]] of bands.entries()) {
				await this.eval(`(window.scrollTo(0, ${top}), 1)`);
				await Bun.sleep(300);
				const r = (await this.send("Page.captureScreenshot", {
					format: "png",
					clip: { x: 0, y: top, width: info.w, height, scale: 1 },
					captureBeyondViewport: bands.length > 1,
				})) as { data: string };
				const out = partFileName(file, i + 1, bands.length);
				writeFileSync(out, Buffer.from(r.data, "base64"));
				files.push(out);
			}
		} finally {
			await this.eval("(window.scrollTo(0, 0), 1)");
		}
		return files;
	}

	takeIssues(): Issue[] {
		const seen = new Set<string>();
		const out: Issue[] = [];
		for (const i of this.issues) {
			const k = `${i.kind}:${i.text}`;
			if (seen.has(k)) continue;
			seen.add(k);
			out.push(i);
		}
		this.issues = [];
		return out;
	}

	async close(): Promise<void> {
		try {
			this.ws?.close();
		} catch {
			// already closed
		}
		const pid = this.proc?.pid;
		if (pid) {
			try {
				process.kill(-pid, "SIGTERM");
			} catch {
				// gone
			}
			await Bun.sleep(300);
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				// gone
			}
		}
		if (this.profile) rmSync(this.profile, { recursive: true, force: true });
	}
}
