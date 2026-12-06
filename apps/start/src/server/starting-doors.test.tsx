/**
 * Every door of the server during a start that does not end: the real route
 * handlers, the real root route and the browser's real tRPC client. Each must
 * answer at once; one that waited for the engine would wait for ever.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService, type IssuedSession } from "@mfw/daemon/auth/service";
import type { Orchestrator } from "@mfw/daemon/services";
import { QueryClient } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { renderToString } from "react-dom/server";
import { onStillStarting } from "../lib/starting";
import { REQUEST_KEY_HEADER, setServerAuth } from "./auth-guard";
import { setStartup, startingNow, startingSeen } from "./orchestrator";
import { startUp } from "./startup";

/** Never 7777: nothing here connects anywhere, and an address that might is refused. */
const PORT = "4999";
const ORIGIN = `http://localhost:${PORT}`;
const NAME = "secret-alpha";
const WITHIN_MS = 2_000;

/** What came of it, or "waited": it was still waiting for the engine. */
const within = <T,>(answer: Promise<T>): Promise<T | "waited"> =>
	Promise.race([answer, Bun.sleep(WITHIN_MS).then(() => "waited" as const)]);

type Handler = (input: {
	request: Request;
	params: Record<string, string>;
}) => Promise<Response>;
type Served = { options: { server?: { handlers?: unknown } } };

const saved = { base: process.env.BASE_URL, port: process.env.PORT };
let dir: string;
let auth: AuthService;
let session: IssuedSession;
let apiToken: string;
let before: ReturnType<typeof setStartup>;

const endless = () =>
	startUp<Orchestrator>(
		(progress) => {
			progress.list([NAME]);
			progress.check(0);
			return new Promise<Orchestrator>(() => {});
		},
		{ page: 0, call: 0 },
	);

beforeAll(async () => {
	// Vite's `base`, which a route module reads as it loads.
	process.env.BASE_URL = "/";
	process.env.PORT = PORT;
	dir = mkdtempSync(join(tmpdir(), "mfw-doors-"));
	auth = await AuthService.open(join(dir, "auth.db"));
	setServerAuth(auth);
	session = await auth.setup(
		(await auth.beginFirstRun()) as string,
		"correct horse battery",
	);
	const signedIn = await auth.authenticate(session.token);
	apiToken = (
		await auth.createToken(
			{ name: "ci", scopes: ["status:read"], ttlMs: 60_000_000 },
			{ sessionId: signedIn?.sessionId as string, projectRef: null },
		)
	).token;
	before = setStartup(endless());
});

afterAll(() => {
	setStartup(before);
	setServerAuth(null);
	auth.close();
	rmSync(dir, { recursive: true, force: true });
	for (const [name, value] of [
		["BASE_URL", saved.base],
		["PORT", saved.port],
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const signed = () => ({
	host: `localhost:${PORT}`,
	cookie: `mfw_session=${session.token}`,
	[REQUEST_KEY_HEADER]: session.requestKey,
});

async function ask(
	file: string,
	path: string,
	params: Record<string, string> = {},
	init: RequestInit & { anonymous?: boolean } = {},
) {
	const { Route } = (await import(`../routes/api/${file}.ts`)) as {
		Route: Served;
	};
	const handlers = Route.options.server?.handlers as Record<string, Handler>;
	const request = new Request(`${ORIGIN}/api/${path}`, {
		...init,
		headers: {
			...(init.anonymous ? { host: `localhost:${PORT}` } : signed()),
			...(init.headers as Record<string, string> | undefined),
		},
	});
	return within(
		(handlers[init.method ?? "GET"] as Handler)({ request, params }),
	);
}

const answered = async (res: Response | "waited") => {
	if (res === "waited") throw new Error("the route waited for the engine");
	return { status: res.status, text: await res.text() };
};

describe("the doors during a start", () => {
	test("the tRPC mount refuses a query and a mutation", async () => {
		for (const init of [
			{},
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			},
		]) {
			const path = init.method
				? "trpc/system.scheduler.setGlobal"
				: "trpc/system.projects";
			const res = await answered(await ask("trpc.$", path, {}, init));
			expect(res.status).toBe(503);
			expect(res.text).toContain("SERVICE_UNAVAILABLE");
			expect(res.text).not.toContain(NAME);
		}
	});

	test.each([
		["files.$project.$", "files/secret-alpha/x.png"],
		["docs.$project.$sourceId.$", "docs/secret-alpha/s/x.png"],
		[
			"attachments.$project.$taskId.$name",
			"attachments/secret-alpha/T-1/x.png",
		],
	])("the raw route %s refuses", async (file, path) => {
		const res = await answered(
			await ask(file, path, { project: NAME, _splat: "x.png" }),
		);
		expect(res.status).toBe(503);
		expect(res.text).toContain('"error":"starting"');
	});

	test("a token for a project is not made, and listing tokens is answered", async () => {
		const made = await answered(
			await ask(
				"auth.$action",
				"auth/tokens",
				{ action: "tokens" },
				{
					method: "POST",
					headers: { "content-type": "application/json", "x-mfw-auth": "1" },
					body: JSON.stringify({
						name: "p",
						scopes: ["status:read"],
						project: NAME,
						ttlMs: 60_000_000,
					}),
				},
			),
		);
		expect(made.status).toBe(503);
		expect(made.text).toContain("projects_unread");
		const listed = await answered(
			await ask("auth.$action", "auth/tokens", { action: "tokens" }),
		);
		expect(listed.status).toBe(200);
	});

	test("the starting screen's question is the owner's alone, by the route's own check", async () => {
		const anonymous = await answered(
			await ask("starting", "starting", {}, { anonymous: true }),
		);
		expect(anonymous.status).toBe(401);
		const noKey = await answered(
			await ask(
				"starting",
				"starting",
				{},
				{
					anonymous: true,
					headers: { cookie: `mfw_session=${session.token}` },
				},
			),
		);
		expect(noKey.status).toBe(403);
		const token = await answered(
			await ask(
				"starting",
				"starting",
				{},
				{ anonymous: true, headers: { authorization: `Bearer ${apiToken}` } },
			),
		);
		expect(token.status).toBe(403);
		for (const refused of [anonymous, noKey, token])
			expect(refused.text).not.toContain(NAME);
		const owner = await answered(await ask("starting", "starting"));
		expect(owner.status).toBe(200);
		expect(owner.text).toContain(NAME);
	});

	test("a call is held for the call's time; a page and a desk address are not", async () => {
		const was = setStartup(
			startUp<Orchestrator>(() => new Promise<Orchestrator>(() => {}), {
				page: 0,
				call: 400,
			}),
		);
		try {
			const took = async (ask: () => Promise<unknown>) => {
				const from = performance.now();
				await ask();
				return performance.now() - from;
			};
			const { deskExists } = await import("../lib/desk-exists");
			expect(await took(startingSeen)).toBeLessThan(200);
			expect(await took(() => deskExists("any"))).toBeLessThan(200);
			expect(await took(startingNow)).toBeGreaterThanOrEqual(300);
		} finally {
			setStartup(was);
		}
	});

	test("no desk address is called unknown", async () => {
		const { deskExists } = await import("../lib/desk-exists");
		expect(await within(deskExists("no-such-desk"))).toBe(true);
	});

	test("the browser's own client tells an open desk, from the mount's real answer", async () => {
		const { makeTRPCClient } = await import("../lib/trpc");
		const { Route } = await import("../routes/api/trpc.$");
		const handlers = (Route as Served).options.server?.handlers as Record<
			string,
			Handler
		>;
		const real = globalThis.fetch;
		globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
			const address = new URL(String(url));
			if (address.port !== PORT) throw new Error(`refusing ${address.host}`);
			const request = new Request(address, {
				method: init?.method ?? "GET",
				headers: { ...signed() },
			});
			return handlers.GET?.({ request, params: {} });
		}) as typeof fetch;
		let told = 0;
		const stop = onStillStarting(() => told++);
		try {
			const said = await within(
				makeTRPCClient()
					.system.projects.query()
					.then(
						() => "answered",
						(error: { data?: { code?: string } }) => error.data?.code,
					),
			);
			expect(said).toBe("SERVICE_UNAVAILABLE");
			expect(told).toBeGreaterThan(0);
		} finally {
			stop();
			globalThis.fetch = real;
		}
	});
});

/**
 * A start that a call waits for, and that ends when the test says. The engine it
 * ends with counts every touch: a call that may not go on must make none.
 */
async function held<T>(
	call: (signal: AbortSignal) => Promise<T>,
	meanwhile: (gone: AbortController) => Promise<unknown> = async () => {},
) {
	let open!: (engine: Orchestrator) => void;
	let touched = 0;
	const engine = new Proxy({} as Orchestrator, {
		get(_target, property) {
			// A promise resolving to it asks only whether it is a promise.
			if (property === "then") return undefined;
			touched++;
			if (property === "list") return () => [];
			if (property === "get")
				return () => {
					throw new Error("unknown project");
				};
			return undefined;
		},
	});
	const was = setStartup(
		startUp<Orchestrator>(
			(progress) => {
				progress.list([NAME]);
				return new Promise<Orchestrator>((resolve) => {
					open = resolve;
				});
			},
			{ page: 0, call: 10_000 },
		),
	);
	try {
		const gone = new AbortController();
		const answer = call(gone.signal);
		await Bun.sleep(30);
		await meanwhile(gone);
		open(engine);
		return { answer: await within(answer), touched: () => touched };
	} finally {
		setStartup(was);
	}
}

/** A start that goes on past the hold: the call is answered while it still does. */
async function outlasted(
	call: () => Promise<Response | "waited">,
	meanwhile: () => Promise<unknown> = async () => {},
) {
	const was = setStartup(
		startUp<Orchestrator>(
			(progress) => {
				progress.list([NAME]);
				return new Promise<Orchestrator>(() => {});
			},
			{ page: 150, call: 150 },
		),
	);
	try {
		const answer = call();
		await Bun.sleep(30);
		await meanwhile();
		return await answer;
	} finally {
		setStartup(was);
	}
}

/** The headers of a session of its own, so that ending it ends nothing else. */
async function anotherSession() {
	const made = await auth.login("correct horse battery");
	return {
		headers: {
			host: `localhost:${PORT}`,
			cookie: `mfw_session=${made.token}`,
			[REQUEST_KEY_HEADER]: made.requestKey,
		},
		signOut: () => auth.logout(made.token),
	};
}

/** Like `ask`, with these headers alone. */
async function askAs(
	file: string,
	path: string,
	headers: Record<string, string>,
	params: Record<string, string> = {},
	init: RequestInit = {},
) {
	return ask(file, path, params, { ...init, anonymous: true, headers });
}

describe("a call that waited for the start", () => {
	test("goes on when nothing has changed", async () => {
		const s = await anotherSession();
		const call = await held(() =>
			askAs("trpc.$", "trpc/system.projects", s.headers),
		);
		const res = await answered(call.answer as Response | "waited");
		expect(res.status).toBe(200);
		expect(call.touched()).toBeGreaterThan(0);
	});

	test("is refused when its session was signed out meanwhile", async () => {
		for (const [file, path, init] of [
			["trpc.$", "trpc/system.projects", {}],
			[
				"trpc.$",
				"trpc/system.scheduler.setGlobal",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: '{"json":{"enabled":false}}',
				},
			],
			["files.$project.$", "files/secret-alpha/x.png", {}],
			["docs.$project.$sourceId.$", "docs/secret-alpha/s/x.png", {}],
			[
				"attachments.$project.$taskId.$name",
				"attachments/secret-alpha/T-1/x.png",
				{},
			],
			["auth.$action", "auth/tokens", {}],
		] as const) {
			const s = await anotherSession();
			const call = await held(
				() =>
					askAs(
						file,
						path,
						{
							...s.headers,
							...("headers" in init ? init.headers : {}),
						},
						{ project: NAME, _splat: "x.png", action: "tokens" },
						{
							...("method" in init
								? { method: init.method, body: init.body }
								: {}),
						},
					),
				() => s.signOut(),
			);
			const res = await answered(call.answer as Response | "waited");
			expect(`${path} ${res.status}`).toBe(`${path} 401`);
			expect(call.touched()).toBe(0);
		}
	});

	test("is refused when its token was revoked meanwhile, and one that goes on is charged once", async () => {
		const signedIn = await auth.authenticate(session.token);
		const make = () =>
			auth.createToken(
				{ name: "held", scopes: ["status:read"], ttlMs: 60_000_000 },
				{ sessionId: signedIn?.sessionId as string, projectRef: null },
			);
		const bearer = (token: string) => ({
			host: `localhost:${PORT}`,
			authorization: `Bearer ${token}`,
		});
		const revoked = await make();
		const refused = await held(
			() => askAs("trpc.$", "trpc/system.health", bearer(revoked.token)),
			() => auth.revokeToken(revoked.info.id),
		);
		expect((await answered(refused.answer as Response | "waited")).status).toBe(
			401,
		);
		expect(refused.touched()).toBe(0);

		const kept = await make();
		const real = auth.takeTokenRate.bind(auth);
		let charged = 0;
		auth.takeTokenRate = (id: string) => {
			charged++;
			return real(id);
		};
		try {
			const call = await held(() =>
				askAs("trpc.$", "trpc/system.health", bearer(kept.token)),
			);
			expect(call.touched()).toBeGreaterThan(0);
			expect(charged).toBe(1);
		} finally {
			auth.takeTokenRate = real;
		}
	});

	test("is judged again when the start outlasts its hold, too", async () => {
		const doors = [
			["auth.$action", "auth/tokens", 200],
			["starting", "starting", 200],
			["trpc.$", "trpc/system.projects", 503],
		] as const;
		for (const [file, path, asBefore] of doors) {
			const s = await anotherSession();
			const call = () => askAs(file, path, s.headers, { action: "tokens" });
			const kept = await answered(await outlasted(call));
			expect(`${path} ${kept.status}`).toBe(`${path} ${asBefore}`);
			const gone = await answered(await outlasted(call, () => s.signOut()));
			expect(`${path} ${gone.status}`).toBe(`${path} 401`);
			expect(gone.text).not.toContain(NAME);
		}
	});

	test("is not carried out when its caller has gone meanwhile", async () => {
		for (const [file, path, init] of [
			[
				"trpc.$",
				"trpc/system.scheduler.setGlobal",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: '{"json":{"enabled":false}}',
				},
			],
			["files.$project.$", "files/secret-alpha/x.png", {}],
			["auth.$action", "auth/tokens", {}],
		] as const) {
			const call = await held(
				(signal) =>
					ask(
						file,
						path,
						{ project: NAME, _splat: "x.png", action: "tokens" },
						{ ...init, signal },
					),
				async (gone) => gone.abort(),
			);
			expect(`${path} ${call.touched()}`).toBe(`${path} 0`);
			const res = await answered(call.answer as Response | "waited");
			expect(res.status).toBe(503);
		}
	});
});

/** The document the app's own router renders for `path`. */
async function documentAt(path: string): Promise<string> {
	const { routeTree } = await import("../routeTree.gen");
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: [path] }),
		context: { queryClient: new QueryClient(), trpc: {} as never },
	});
	await router.load();
	return renderToString(<RouterProvider router={router} />);
}

describe("a page rendered during a start", () => {
	test("is the starting screen with no desk and no project's name, and has a title", async () => {
		const html = await within(documentAt("/fleet"));
		expect(html).not.toBe("waited");
		expect(html).toContain("still checking your projects");
		expect(html).not.toContain("dk-desk");
		expect(html).not.toContain(NAME);
		expect(html).toContain("<title>Still starting · mfw</title>");
	});

	test("once started, the same address is the desk", async () => {
		const started = startUp<Orchestrator>(async () => ({}) as Orchestrator);
		await started.booted;
		const endlessOne = setStartup(started);
		try {
			const html = (await documentAt("/fleet")) as string;
			expect(html).toContain("dk-desk");
			expect(html).not.toContain("still checking");
		} finally {
			setStartup(endlessOne);
		}
	});
});
