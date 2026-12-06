/**
 * What the real-browser smokes share: a throwaway built server, headless
 * Chrome, and a minimal DevTools-protocol client. Used by
 * `one-stream-smoke.ts` and `navigation-smoke.ts`.
 */
import { readFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { spawnBrowser } from "./browser-process.ts";
import { untilStarted } from "./until-started.ts";

export const ROOT = resolve(import.meta.dir, "..");
export const ENTRY =
	process.env.MFW_SMOKE_ENTRY ??
	join(ROOT, "apps/start/.output/server/index.mjs");
export const BASE_PATH = "/mfw";

export type Json = Record<string, unknown>;

export function checker() {
	let passed = 0;
	const failures: string[] = [];
	return {
		check(name: string, ok: boolean, detail: unknown = ""): void {
			if (ok) {
				passed += 1;
				console.log(`  ok   ${name}`);
			} else {
				failures.push(`${name} ${String(detail)}`);
				console.log(`  FAIL ${name} ${String(detail)}`);
			}
		},
		/** The summary line; the exit code. */
		report(title: string): number {
			console.log(`${title}: ${passed} passed, ${failures.length} failed`);
			for (const f of failures) console.log(`  FAIL ${f}`);
			return failures.length ? 1 : 0;
		},
	};
}

export async function freePort(): Promise<number> {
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

export function chromeBinary(): string | null {
	return (
		Bun.which("google-chrome") ??
		Bun.which("google-chrome-stable") ??
		Bun.which("chromium")
	);
}

/** No Chrome: a failure when it is required, a skip when not. Null when there is one. */
export function exitWithoutChrome(title: string): number | null {
	if (chromeBinary()) return null;
	if (process.env.MFW_SMOKE_CHROME === "1") {
		console.error(`${title}: MFW_SMOKE_CHROME=1 but Chrome is not on PATH`);
		return 1;
	}
	console.log(`${title}: no Chrome on PATH, not run`);
	return 0;
}

export class Cdp {
	private id = 0;
	private pending = new Map<number, (r: Json) => void>();
	readonly listeners: Array<(method: string, params: Json) => void> = [];
	constructor(
		private readonly ws: WebSocket,
		/** The DevTools target (tab) this socket drives. */
		readonly targetId = "",
	) {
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
		if (r.__error) throw new Error(r.__error);
		if (r.exceptionDetails)
			throw new Error(
				r.exceptionDetails.exception?.description ?? r.exceptionDetails.text,
			);
		return r.result?.value as T;
	}
}

export async function launchChrome(scratch: string, bin: string) {
	const cdpPort = await freePort();
	const proc = spawnBrowser(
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
		{ PATH: process.env.PATH ?? "", HOME: join(scratch, "home") },
	);
	/** A new tab of the one browser context; it opens in front. */
	const newPage = async (): Promise<Cdp> => {
		for (let i = 0; i < 150; i++) {
			try {
				const res = await fetch(
					`http://127.0.0.1:${cdpPort}/json/new?about:blank`,
					{ method: "PUT" },
				);
				const target = (await res.json()) as {
					id: string;
					webSocketDebuggerUrl: string;
				};
				const ws = new WebSocket(target.webSocketDebuggerUrl);
				await new Promise<void>((ok, fail) => {
					ws.addEventListener("open", () => ok(), { once: true });
					ws.addEventListener("error", () => fail(new Error("cdp socket")), {
						once: true,
					});
				});
				return new Cdp(ws, target.id);
			} catch {
				await Bun.sleep(100);
			}
		}
		throw new Error("Chrome did not come up");
	};
	return { proc, newPage };
}

export function git(cwd: string, ...argv: string[]): void {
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

export async function startServer(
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

export async function stopServer(server: ReturnType<typeof Bun.spawn>) {
	server.kill("SIGTERM");
	await Promise.race([server.exited, Bun.sleep(5000)]);
	server.kill("SIGKILL");
	await server.exited;
}

/** Sign the first owner up over HTTP; the cookie and request key of that session. */
export async function setupOwner(
	origin: string,
	mfwHome: string,
	password: string,
) {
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
		body: JSON.stringify({ token, password }),
	});
	const body = (await setup.json()) as { requestKey?: string };
	// The session's cookie: the other Set-Cookie headers delete shadow cookies.
	const cookie =
		(
			setup.headers.getSetCookie().find((c) => !/Max-Age=0/i.test(c)) ?? ""
		).split(";")[0] ?? "";
	return { status: setup.status, cookie, key: body.requestKey ?? "" };
}

/** A tRPC caller over HTTP with a session's cookie and key. */
export function rpcCaller(origin: string, cookie: string, key: string) {
	return async (
		type: "query" | "mutation",
		path: string,
		input?: unknown,
	): Promise<{ result?: { data?: { json?: unknown } } }> => {
		const body = JSON.stringify({ json: input ?? null });
		const url = `${origin}${BASE_PATH}/api/trpc/${path}`;
		// After a restart, a call made before the last project was checked is refused.
		await untilStarted(`${origin}${BASE_PATH}`, { cookie, "x-mfw-key": key });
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
}

/** Sign the browser in from a page already on the login screen. */
export const browserLogin = (page: Cdp, password: string) =>
	page.eval<boolean>(`(async () => {
		const r = await fetch("${BASE_PATH}/api/auth/login", {
			method: "POST", credentials: "same-origin",
			headers: { "content-type": "application/json", "x-mfw-auth": "1" },
			body: JSON.stringify({ password: ${JSON.stringify(password)} }),
		});
		const d = await r.json();
		localStorage.setItem("mfw:auth:request-key", d.requestKey);
		return r.ok;
	})()`);
