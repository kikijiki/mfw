/**
 * One stream per tab, measured in a real browser.
 *
 * Starts the BUILT server on a throwaway home with seven real projects (git
 * repos) and two live task runs with transcripts, signs in, and drives headless
 * Chrome over the DevTools protocol. Asserts, through CDP network events, that
 * a tab holding all seven desks, the usage meters and a transcript has exactly
 * ONE open event-stream connection, and that an ordinary request completes in
 * under 200 ms meanwhile. A control opens six streams from one page (the old
 * shape: a stream per desk) and shows the request starving on this same server.
 *
 * Run it after `bun run build` in apps/start: `bun run smoke:one-stream`.
 * Chrome must be on PATH (`MFW_SMOKE_CHROME=1` makes its absence a failure).
 */
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RunRegistry } from "@mfw/daemon/run-registry";
import { openProjectDb } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { validateTestHome } from "./root-test.ts";

const ROOT = resolve(import.meta.dir, "..");
const ENTRY =
	process.env.MFW_SMOKE_ENTRY ??
	join(ROOT, "apps/start/.output/server/index.mjs");
const PASSWORD = "one stream smoke passphrase";
const DESKS = 7;
const line = (seq: number, text: string) => ({
	ts: new Date().toISOString(),
	seq,
	type: "message",
	role: "assistant",
	text,
});
const BASE_PATH = "/mfw";
/** The bound the task sets for an ordinary request with everything open. */
const FAST_MS = 200;

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail: unknown = ""): void {
	if (ok) {
		passed += 1;
		console.log(`  ok   ${name}`);
	} else {
		failures.push(`${name} ${String(detail)}`);
		console.log(`  FAIL ${name} ${String(detail)}`);
	}
}

async function freePort(): Promise<number> {
	return new Promise((done, fail) => {
		const s = net.createServer();
		s.once("error", fail);
		s.listen(0, "127.0.0.1", () => {
			const a = s.address();
			const port = typeof a === "object" && a ? a.port : 0;
			s.close(() => done(port));
		});
	});
}

function chromeBinary(): string | null {
	return (
		Bun.which("google-chrome") ??
		Bun.which("google-chrome-stable") ??
		Bun.which("chromium")
	);
}

// ---------------------------------------------------------------------------
// A minimal DevTools-protocol client
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;
class Cdp {
	private id = 0;
	private pending = new Map<number, (r: Json) => void>();
	readonly listeners: Array<(method: string, params: Json) => void> = [];
	constructor(private readonly ws: WebSocket) {
		ws.addEventListener("message", (m) => {
			const msg = JSON.parse(String(m.data)) as {
				id?: number;
				method?: string;
				params?: Json;
				result?: Json;
				error?: { message: string };
			};
			if (msg.id !== undefined) {
				const done = this.pending.get(msg.id);
				this.pending.delete(msg.id);
				done?.(msg.error ? { __error: msg.error.message } : (msg.result ?? {}));
			} else if (msg.method) {
				for (const l of this.listeners) l(msg.method, msg.params ?? {});
			}
		});
	}
	send(method: string, params: Json = {}): Promise<Json> {
		const id = ++this.id;
		this.ws.send(JSON.stringify({ id, method, params }));
		return new Promise((resolve) => this.pending.set(id, resolve));
	}
	async eval<T>(expression: string): Promise<T> {
		const r = (await this.send("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		})) as {
			result?: { value?: T };
			exceptionDetails?: { text: string; exception?: { description?: string } };
			__error?: string;
		};
		if (r.exceptionDetails)
			throw new Error(
				r.exceptionDetails.exception?.description ?? r.exceptionDetails.text,
			);
		return r.result?.value as T;
	}
}

async function launchChrome(scratch: string, bin: string) {
	const cdpPort = await freePort();
	const proc = Bun.spawn(
		[
			bin,
			"--headless=new",
			"--no-sandbox",
			"--disable-gpu",
			"--disable-dev-shm-usage",
			"--no-first-run",
			"--disable-background-networking",
			"--disable-component-update",
			"--no-proxy-server",
			`--user-data-dir=${join(scratch, "chrome")}`,
			`--remote-debugging-port=${cdpPort}`,
			"--remote-debugging-address=127.0.0.1",
			"about:blank",
		],
		{
			env: { PATH: process.env.PATH ?? "", HOME: join(scratch, "home") },
			stdout: "ignore",
			stderr: "ignore",
		},
	);
	const newPage = async (): Promise<Cdp> => {
		for (let i = 0; i < 150; i++) {
			try {
				const res = await fetch(
					`http://127.0.0.1:${cdpPort}/json/new?about:blank`,
					{
						method: "PUT",
					},
				);
				const target = (await res.json()) as { webSocketDebuggerUrl: string };
				const ws = new WebSocket(target.webSocketDebuggerUrl);
				await new Promise<void>((ok, fail) => {
					ws.addEventListener("open", () => ok(), { once: true });
					ws.addEventListener("error", () => fail(new Error("cdp socket")), {
						once: true,
					});
				});
				return new Cdp(ws);
			} catch {
				await Bun.sleep(100);
			}
		}
		throw new Error("Chrome did not come up");
	};
	return { proc, newPage };
}

// ---------------------------------------------------------------------------
// The server and its fixtures
// ---------------------------------------------------------------------------

function git(cwd: string, ...argv: string[]): void {
	Bun.spawnSync(
		[
			"git",
			"-c",
			"user.name=smoke",
			"-c",
			"user.email=smoke@localhost",
			...argv,
		],
		{ cwd },
	);
}

async function startServer(
	env: Record<string, string>,
	logFile: string,
	port: number,
) {
	const server = Bun.spawn([process.execPath, "run", ENTRY], {
		cwd: ROOT,
		env,
		stdout: Bun.file(logFile),
		stderr: Bun.file(logFile),
	});
	for (let i = 0; i < 300; i++) {
		const up = await fetch(`http://127.0.0.1:${port}${BASE_PATH}/api/health`)
			.then((r) => r.status === 200)
			.catch(() => false);
		if (up) return server;
		await Bun.sleep(100);
	}
	throw new Error(
		`server did not start:\n${readFileSync(logFile, "utf8").slice(-1500)}`,
	);
}

async function stopServer(server: ReturnType<typeof Bun.spawn>) {
	server.kill("SIGTERM");
	await Promise.race([server.exited, Bun.sleep(5000)]);
	server.kill("SIGKILL");
	await server.exited;
}

async function main(): Promise<number> {
	const chrome = chromeBinary();
	if (!chrome) {
		if (process.env.MFW_SMOKE_CHROME === "1") {
			console.error(
				"one-stream-smoke: MFW_SMOKE_CHROME=1 but Chrome is not on PATH",
			);
			return 1;
		}
		console.log("one-stream-smoke: no Chrome on PATH, not run");
		return 0;
	}
	const scratch = validateTestHome(mkdtempSync(join(tmpdir(), "mfw-test-")));
	const fakeHome = join(scratch, "home");
	const mfwHome = join(scratch, "mfw");
	mkdirSync(fakeHome);
	const port = await freePort();
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: fakeHome,
		MFW_HOME: mfwHome,
		PORT: String(port),
		HOST: "127.0.0.1",
		TMUX_TMPDIR: scratch,
		MFW_TMUX_SOCKET: `mfw-one-stream-${process.pid}`,
	};
	const logFile = join(scratch, "server.log");
	const origin = `http://127.0.0.1:${port}`;
	let server: ReturnType<typeof Bun.spawn> | null = null;
	let browser: Awaited<ReturnType<typeof launchChrome>> | null = null;
	try {
		server = await startServer(env, logFile, port);
		const tokenFile = join(mfwHome, "setup-token");
		for (let i = 0; i < 50; i++) {
			try {
				readFileSync(tokenFile);
				break;
			} catch {
				await Bun.sleep(100);
			}
		}
		const token = readFileSync(tokenFile, "utf8").trim();
		const setup = await fetch(`${origin}${BASE_PATH}/api/auth/setup`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-mfw-auth": "1" },
			body: JSON.stringify({ token, password: PASSWORD }),
		});
		const setupBody = (await setup.json()) as { requestKey?: string };
		// The session's cookie: the other Set-Cookie headers delete shadow cookies.
		const cookie =
			(
				setup.headers.getSetCookie().find((c) => !/Max-Age=0/i.test(c)) ?? ""
			).split(";")[0] ?? "";
		const key = setupBody.requestKey ?? "";
		check(
			"setup signs the owner in",
			setup.status === 200 && !!key,
			setup.status,
		);
		const call = async (
			type: "query" | "mutation",
			path: string,
			input?: unknown,
		) => {
			const body = JSON.stringify({ json: input ?? null });
			const url = `${origin}${BASE_PATH}/api/trpc/${path}`;
			const res = await fetch(
				type === "query" ? `${url}?input=${encodeURIComponent(body)}` : url,
				{
					method: type === "query" ? "GET" : "POST",
					headers: {
						cookie,
						"x-mfw-key": key,
						origin,
						"content-type": "application/json",
					},
					...(type === "mutation" ? { body } : {}),
				},
			);
			return (await res.json()) as { result?: { data?: { json?: unknown } } };
		};

		const templates = (await call("query", "system.boardTemplates")) as {
			result?: { data?: { json?: Array<{ id: string }> } };
		};
		const template = templates.result?.data?.json?.[0]?.id;
		const names: string[] = [];
		for (let i = 0; i < DESKS; i++) {
			const name = `desk${i}`;
			const repo = join(scratch, name);
			mkdirSync(repo);
			git(repo, "init", "-q", "-b", "main");
			git(repo, "commit", "-q", "--allow-empty", "-m", "init");
			const added = await call("mutation", "system.addProject", {
				name,
				root: repo,
				boardRoot: join(repo, "board"),
				createBoardFolder: true,
				template,
				integrationBranch: "main",
				schedulerAutostart: false,
			});
			if (!added.result)
				console.log("addProject:", JSON.stringify(added).slice(0, 300));
			names.push(name);
		}
		const listed = (await call("query", "system.projects")) as {
			result?: { data?: { json?: unknown[] } };
		};
		check(
			`${DESKS} projects are attached`,
			(listed.result?.data?.json?.length ?? 0) >= DESKS,
			JSON.stringify(listed).slice(0, 200),
		);

		// Restarted, so boot reconciliation (which ends runs the supervisor does
		// not own) has already run; the runs below are added afterwards.
		await stopServer(server);
		server = await startServer(env, logFile, port);

		// Two live transcripts: runs in a non-terminal state with a few lines.
		// Written straight into the project's database, which SQLite shares.
		const runIds: string[] = [];
		for (const n of [names[0], names[0]]) {
			const dir = join(scratch, n as string, ".mfw");
			const handle = await openProjectDb(dir);
			const registry = new RunRegistry({
				handle,
				bus: new EventBus(),
				runsDir: join(dir, "runs"),
			});
			const row = await registry.create({
				kind: "task",
				label: "one-stream transcript",
				model: "sonnet",
				cwd: "/tmp/wt",
				branch: "mfw/task/X-1/x",
			});
			writeFileSync(
				join(dir, "runs", row.id, "events.jsonl"),
				`${JSON.stringify(line(1, "hello from the run"))}\n`,
			);
			runIds.push(row.id);
			handle.close();
		}

		browser = await launchChrome(scratch, chrome);
		const page = await browser.newPage();
		await page.send("Page.enable");
		await page.send("Network.enable");

		// -- the network, as the browser sees it ------------------------------
		const requests = new Map<
			string,
			{ url: string; done: boolean; at: number }
		>();
		page.listeners.push((method, p) => {
			const id = String(p.requestId);
			if (method === "Network.requestWillBeSent")
				requests.set(id, {
					url: String((p.request as { url: string }).url),
					done: false,
					at: Date.now(),
				});
			if (
				method === "Network.loadingFinished" ||
				method === "Network.loadingFailed"
			) {
				const r = requests.get(id);
				if (r) r.done = true;
			}
		});
		const STREAM =
			/\/api\/trpc\/(live\.stream|live\.events|live\.runOutput|usage\.changes)/;
		const openStreams = () =>
			[...requests.values()].filter((r) => STREAM.test(r.url) && !r.done);
		const everStreams = () =>
			[...requests.values()].filter((r) => STREAM.test(r.url));
		/** A full page load: whatever the old document held open is gone with it. */
		const load = async (path: string) => {
			for (const r of requests.values()) r.done = true;
			requests.clear();
			await page.send("Page.navigate", { url: `${origin}${BASE_PATH}${path}` });
			await Bun.sleep(2000);
		};
		/** In-app navigation: the same document, the same stream. */
		const visit = async (path: string) => {
			await page.eval(
				`(() => { history.pushState({}, "", ${JSON.stringify(`${BASE_PATH}${path}`)}); dispatchEvent(new PopStateEvent("popstate")); })()`,
			);
			await Bun.sleep(700);
		};
		const timeQuery = () =>
			page.eval<number>(`(async () => {
				const key = localStorage.getItem("mfw:auth:request-key") || "";
				const t = performance.now();
				const input = encodeURIComponent(JSON.stringify({ json: null }));
				const r = await fetch("${BASE_PATH}/api/trpc/system.projects?input=" + input, {
					headers: { "x-mfw-key": key },
					signal: AbortSignal.timeout(8000),
				}).catch(() => null);
				if (r) await r.text();
				return r && r.ok ? performance.now() - t : -1;
			})()`);

		// Sign in as the browser would, then use the app.
		await load("/login");
		const signedIn = await page.eval<boolean>(`(async () => {
			const r = await fetch("${BASE_PATH}/api/auth/login", {
				method: "POST", credentials: "same-origin",
				headers: { "content-type": "application/json", "x-mfw-auth": "1" },
				body: JSON.stringify({ password: ${JSON.stringify(PASSWORD)} }),
			});
			const d = await r.json();
			localStorage.setItem("mfw:auth:request-key", d.requestKey);
			return r.ok;
		})()`);
		check("the browser signs in", signedIn);

		// -- 7 desks, the usage feed and a transcript, in ONE tab -------------
		// One page load; every later move is in-app, so the document (and what
		// it holds open) is the same throughout.
		await load(`/p/${names[0]}`);
		for (const n of names) await visit(`/p/${n}`);
		await visit(`/p/${names[0]}/runs/${runIds[0]}`);
		await Bun.sleep(1500);
		const open = openStreams();
		check(
			`one open event stream with ${DESKS} desks and a transcript (saw ${open.length})`,
			open.length === 1,
			open.map((r) => r.url).join(" "),
		);
		check(
			"one stream was ever opened by this tab, and no per-project, usage or transcript stream",
			everStreams().length === 1 &&
				/live\.stream/.test(everStreams()[0]?.url ?? ""),
			everStreams()
				.map((r) => r.url)
				.join(" "),
		);
		const shown = () =>
			page.eval<boolean>(
				`document.body.innerText.includes("hello from the run")`,
			);
		check("the transcript snapshot renders", await shown());
		check(
			"still exactly one open stream afterwards",
			openStreams().length === 1,
			openStreams().length,
		);

		const samples: number[] = [];
		for (let i = 0; i < 12; i++) samples.push(await timeQuery());
		samples.sort((a, b) => a - b);
		const median = samples[Math.floor(samples.length / 2)] as number;
		const worst = samples.at(-1) as number;
		console.log(
			`  measured: median ${median.toFixed(1)} ms, worst ${worst.toFixed(1)} ms over ${samples.length} requests with ${openStreams().length} stream(s) open`,
		);
		check(
			`a request completes in < ${FAST_MS} ms`,
			worst >= 0 && worst < FAST_MS,
			samples.join(","),
		);

		// Switching desks is in-app too: it adds no connection.
		for (const n of names) await visit(`/p/${n}`);
		check(
			"switching through every desk again opens no stream",
			everStreams().length === 1 && openStreams().length === 1,
			everStreams().length,
		);

		// -- the protocol end to end: 7 desks, usage and 2 transcripts on ONE stream
		// A page speaking `live.stream` / `live.subscribe` by hand over the real
		// HTTP stack: the topics a busy tab holds, all on a single connection.
		const browserKey = await page.eval<string>(
			`localStorage.getItem("mfw:auth:request-key") || ""`,
		);
		const rawPage = await browser.newPage();
		await rawPage.send("Page.enable");
		await rawPage.send("Page.navigate", { url: `${origin}${BASE_PATH}/login` });
		await Bun.sleep(1200);
		const wire = await rawPage.eval<{
			status: number;
			subscribe: number;
			text: string;
			ms: number;
		}>(`(async () => {
			const key = ${JSON.stringify(browserKey)};
			const ac = new AbortController();
			const res = await fetch("${BASE_PATH}/api/trpc/live.stream", {
				headers: { "x-mfw-key": key, accept: "text/event-stream" },
				signal: ac.signal,
			});
			const reader = res.body.getReader();
			const dec = new TextDecoder();
			let text = "";
			const pump = (async () => {
				for (;;) {
					const r = await reader.read().catch(() => ({ done: true }));
					if (r.done) return;
					text += dec.decode(r.value);
				}
			})();
			for (let i = 0; i < 100 && !/"streamId":"/.test(text); i++)
				await new Promise((r) => setTimeout(r, 20));
			const streamId = /"streamId":"([^"]+)"/.exec(text)?.[1];
			const names = ${JSON.stringify(names)};
			const runs = ${JSON.stringify(runIds)};
			const topics = [
				{ kind: "usage", key: "usage" },
				...names.map((n) => ({ kind: "events", key: "events:" + n, project: n, sinceSeq: 0 })),
				...runs.map((id, i) => ({
					kind: "runOutput", key: "out" + i, project: names[0], runId: id,
					file: "events.jsonl", offset: 0,
				})),
			];
			const sub = await fetch("${BASE_PATH}/api/trpc/live.subscribe", {
				method: "POST",
				headers: { "x-mfw-key": key, "content-type": "application/json" },
				body: JSON.stringify({ json: { streamId, topics } }),
			});
			await new Promise((r) => setTimeout(r, 2500));
			const t = performance.now();
			const input = encodeURIComponent(JSON.stringify({ json: null }));
			const q = await fetch("${BASE_PATH}/api/trpc/system.projects?input=" + input, {
				headers: { "x-mfw-key": key },
			});
			await q.text();
			const ms = performance.now() - t;
			ac.abort();
			return { status: res.status, subscribe: sub.status, text, ms };
		})()`);
		check(
			"the raw stream opens and takes the topic set",
			wire.status === 200 && wire.subscribe === 200,
			`${wire.status}/${wire.subscribe}`,
		);
		check(
			"the usage topic delivers on it",
			/"kind":"usage"/.test(wire.text) && /"topic":"usage"/.test(wire.text),
		);
		for (const i of [0, 1])
			check(
				`transcript ${i} (a runOutput topic) delivers its bytes, tagged`,
				new RegExp(`"topic":"out${i}"`).test(wire.text),
			);
		check(
			"the transcript text came through",
			wire.text.includes("hello from the run"),
		);
		check(
			`a request beside 7 desks and 2 transcripts takes < ${FAST_MS} ms (${wire.ms.toFixed(1)} ms)`,
			wire.ms < FAST_MS,
		);
		await rawPage.eval("0");

		// -- control: the old shape, a stream per desk, starves requests -------
		const control = await browser.newPage();
		await control.send("Page.enable");
		await control.send("Page.navigate", { url: `${origin}${BASE_PATH}/login` });
		await Bun.sleep(1200);
		const starved = await control.eval<{
			streams: number;
			ms: number;
			st: unknown;
		}>(`(async () => {
			const key = ${JSON.stringify(browserKey)};
			const aborts = [];
			// Six event streams from one page: the connection limit per origin.
			for (let i = 0; i < 6; i++) {
				const ac = new AbortController();
				aborts.push(ac);
				fetch("${BASE_PATH}/api/trpc/live.stream", {
					headers: { "x-mfw-key": key, accept: "text/event-stream" },
					signal: ac.signal,
				}).then(r => { window.__st = (window.__st || []).concat(r.status); return r.body && r.body.getReader().read(); }).catch((e) => { window.__st = (window.__st || []).concat(String(e)); });
			}
			await new Promise(r => setTimeout(r, 500));
			const t = performance.now();
			const input = encodeURIComponent(JSON.stringify({ json: null }));
			const r = await fetch("${BASE_PATH}/api/trpc/system.projects?input=" + input, {
				headers: { "x-mfw-key": key },
				signal: AbortSignal.timeout(3000),
			}).catch(() => null);
			const ms = r ? performance.now() - t : -1;
			for (const ac of aborts) ac.abort();
			console.log("control statuses", JSON.stringify(window.__st));
			return { streams: aborts.length, ms, st: window.__st };
		})()`);
		console.log("  control statuses:", JSON.stringify(starved.st));
		console.log(
			`  control: with ${starved.streams} streams open from one page, the same request ${starved.ms < 0 ? "did not answer in 3000 ms" : `took ${starved.ms.toFixed(0)} ms`}`,
		);
		check(
			"control: six streams starve an ordinary request (the problem this fixes)",
			starved.ms < 0 || starved.ms > 1000,
			starved.ms,
		);

		check(
			"the server log has no secret",
			!readFileSync(logFile, "utf8").includes(PASSWORD),
		);
	} finally {
		browser?.proc.kill("SIGKILL");
		if (server) await stopServer(server);
		rmSync(validateTestHome(scratch), { recursive: true, force: true });
	}
	console.log(`one-stream-smoke: ${passed} passed, ${failures.length} failed`);
	for (const f of failures) console.log(`  FAIL ${f}`);
	return failures.length ? 1 : 0;
}

if (import.meta.main) process.exit(await main());
