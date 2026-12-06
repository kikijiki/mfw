import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService, type IssuedSession } from "@mfw/daemon/auth/service";
import type { BootProgress, StartingView } from "@mfw/daemon/boot-progress";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import type { Orchestrator } from "@mfw/daemon/services";
import superjson from "superjson";
import { guardRequest, REQUEST_KEY_HEADER } from "./auth-guard";
import { handleAuthAction, ProjectsStillStarting } from "./auth-routes";
import {
	GRACE_MS,
	startingAnswer,
	startingRefusal,
	startUp,
	tokenStillStarting,
} from "./startup";
import { serveTrpc } from "./trpc-handler";

const ORIGIN = "http://localhost:4999";
const ENDPOINT = "/api/trpc";

const view: StartingView = {
	stage: "checking",
	seconds: 42,
	projects: [
		{
			name: "secret-alpha",
			state: "checked",
			opening: false,
			seconds: 2,
			notice: null,
		},
		{
			name: "secret-beta",
			state: "checking",
			opening: false,
			seconds: 40,
			notice: null,
		},
		{
			name: "secret-gamma",
			state: "waiting",
			opening: false,
			seconds: null,
			notice: null,
		},
	],
};

const gate = <T>() => {
	let open!: (value: T) => void;
	let fail!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		open = res;
		fail = rej;
	});
	return { promise, open, fail };
};

const both = (ms: number) => ({ page: ms, call: ms });

describe("a start that is still going", () => {
	test("one that ends within the grace is waited for: nothing is said of it", async () => {
		const startup = startUp(
			async () => {
				await Bun.sleep(30);
				return "engine";
			},
			{ page: 2_000, call: 2_000 },
		);
		expect(await startup.starting()).toBeNull();
		expect(await startup.booted).toBe("engine");
	});

	test("a longer one is said, as it stands, until it ends", async () => {
		const engine = gate<string>();
		let progress!: BootProgress;
		const startup = startUp((p) => {
			progress = p;
			p.list(["a"]);
			return engine.promise;
		}, both(10));
		const first = await startup.starting();
		expect(first?.projects[0]?.state).toBe("waiting");
		progress.check(0);
		expect((await startup.starting())?.projects[0]?.state).toBe("checking");
		engine.open("engine");
		await startup.booted;
		expect(await startup.starting()).toBeNull();
	});

	test("the grace is counted from the start, not from each question", async () => {
		const engine = gate<string>();
		const startup = startUp(() => engine.promise, both(150));
		await Bun.sleep(170);
		const asked = performance.now();
		expect(await startup.starting()).not.toBeNull();
		expect(performance.now() - asked).toBeLessThan(100);
		engine.open("engine");
	});

	test("a call is held longer than a page: an ordinary restart refuses nobody", async () => {
		const engine = gate<string>();
		const startup = startUp(
			(p) => {
				p.list(["a"]);
				return engine.promise;
			},
			{ page: 10, call: 2_000 },
		);
		// A page is told at once.
		expect(await startup.starting("page")).not.toBeNull();
		// A call is held, and the engine that arrives meanwhile answers it.
		const held = startup.starting("call");
		await Bun.sleep(40);
		engine.open("engine");
		expect(await held).toBeNull();
	});

	test("a held call is let go when the start ends, not when its hold would", async () => {
		const engine = gate<string>();
		const startup = startUp(() => engine.promise, { page: 0, call: 5_000 });
		expect(startup.pending).toBe(true);
		const from = performance.now();
		const held = startup.starting("call");
		await Bun.sleep(20);
		engine.open("engine");
		expect(await held).toBeNull();
		expect(performance.now() - from).toBeLessThan(1_000);
		expect(startup.pending).toBe(false);
	});

	test("past its hold a call is refused at once, and a call is what is asked by default", async () => {
		const engine = gate<string>();
		const startup = startUp(() => engine.promise, { page: 0, call: 80 });
		const from = performance.now();
		expect(await startup.starting()).not.toBeNull();
		expect(performance.now() - from).toBeGreaterThanOrEqual(60);
		const again = performance.now();
		expect(await startup.starting("call")).not.toBeNull();
		expect(performance.now() - again).toBeLessThan(40);
		engine.open("engine");
	});

	test("the holds the server uses: a second for a page, a few for a call", () => {
		expect(GRACE_MS).toEqual({ page: 1_000, call: 5_000 });
	});

	test("one with no project to check is waited for, however long it takes", async () => {
		const engine = gate<string>();
		const startup = startUp((p) => {
			p.list([]);
			return engine.promise;
		}, both(10));
		await Bun.sleep(30);
		expect(await startup.starting()).toBeNull();
		engine.open("engine");
		expect(await startup.booted).toBe("engine");
	});

	test("before the projects are listed there may be some: it is said", async () => {
		const engine = gate<string>();
		const startup = startUp(() => engine.promise, both(0));
		expect((await startup.starting())?.stage).toBe("preparing");
		engine.open("engine");
	});

	test("one that fails is not called still going: the failure is the answer", async () => {
		const startup = startUp(async () => {
			throw new Error("fatal");
		}, both(2_000));
		expect(await startup.starting()).toBeNull();
		await expect(startup.booted).rejects.toThrow("fatal");
	});
});

let dir: string;
let auth: AuthService;
let session: IssuedSession;
let token: string;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "mfw-startup-"));
	auth = await AuthService.open(join(dir, "auth.db"));
	const first = (await auth.beginFirstRun()) as string;
	session = await auth.setup(first, "correct horse battery");
	const signedIn = await auth.authenticate(session.token);
	token = (
		await auth.createToken(
			{ name: "ci", scopes: ["status:read"], ttlMs: 60_000_000 },
			{ sessionId: signedIn?.sessionId as string, projectRef: null },
		)
	).token;
});

afterAll(() => {
	auth.close();
	rmSync(dir, { recursive: true, force: true });
});

const sessionHeaders = () => ({
	host: "localhost:4999",
	cookie: `mfw_session=${session.token}`,
	[REQUEST_KEY_HEADER]: session.requestKey,
});

const never = async (): Promise<Orchestrator> => {
	throw new Error("the orchestrator must not be awaited while starting");
};

async function call(
	path: string,
	init: RequestInit = {},
	deps: {
		starting?: () => Promise<StartingView | null>;
		orchestrator?: () => Promise<Orchestrator>;
	} = {},
) {
	const req = new Request(`${ORIGIN}${ENDPOINT}/${path}`, init);
	return serveTrpc(
		req,
		await guardRequest(req, {
			auth,
			base: "/",
			env: {},
			api: true,
			bearer: true,
		}),
		{
			auth,
			endpoint: ENDPOINT,
			orchestrator: deps.orchestrator ?? never,
			starting: deps.starting ?? (async () => view),
		},
	);
}

interface ErrorShape {
	error: { json: { message: string; data: { code: string } } };
}

describe("the API while starting", () => {
	test("the owner's query is answered at once, in the host's own sentence", async () => {
		const res = await call("system.projects", { headers: sessionHeaders() });
		expect(res.status).toBe(503);
		expect(res.headers.get("retry-after")).toBe("5");
		expect(res.headers.get("cache-control")).toBe("no-store");
		const body = (await res.json()) as ErrorShape;
		expect(body.error.json.message).toBe(PLAIN.stillStarting);
		expect(body.error.json.data.code).toBe("SERVICE_UNAVAILABLE");
	});

	test("every call of a batch gets the same answer", async () => {
		const res = await call("system.projects,inbox.list?batch=1&input=%7B%7D", {
			headers: sessionHeaders(),
		});
		const body = (await res.json()) as ErrorShape[];
		expect(res.status).toBe(503);
		expect(body.map((b) => b.error.json.data.code)).toEqual([
			"SERVICE_UNAVAILABLE",
			"SERVICE_UNAVAILABLE",
		]);
	});

	test("a mutation is refused without reaching anything", async () => {
		const res = await call("system.scheduler.setGlobal", {
			method: "POST",
			headers: { ...sessionHeaders(), "content-type": "application/json" },
			body: JSON.stringify(superjson.serialize({ paused: false })),
		});
		expect(res.status).toBe(503);
	});

	test("a stream is ended with the same refusal, as a stream says one", async () => {
		const res = await call("live.stream?input=%7B%7D", {
			headers: { ...sessionHeaders(), accept: "text/event-stream" },
		});
		const text = await res.text();
		expect(text).toContain("event: serialized-error");
		expect(text).toContain('"code":"SERVICE_UNAVAILABLE"');
		expect(text).toContain(PLAIN.stillStarting);
	});

	test("a token is told what is being checked and for how long, and no project's name", async () => {
		const res = await call("system.health", {
			headers: { host: "localhost:4999", authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(503);
		const text = await res.text();
		expect(text).not.toContain("secret-");
		const body = JSON.parse(text) as ErrorShape;
		expect(body.error.json.message).toBe(tokenStillStarting(view));
		expect(body.error.json.message).toContain(
			"the repository and large-file stores of project 2 of 3, for 40 s",
		);
		expect(body.error.json.message).toContain("42 s since the start");
		expect(body.error.json.message).toContain("This call did nothing");
	});

	test("each stage says truly what is under way", () => {
		// Said in every stage, so it claims no stage.
		expect(PLAIN.stillStarting).toStartWith("I’m still starting");
		expect(tokenStillStarting(view)).toStartWith("mfw is still starting: ");
		expect(
			tokenStillStarting({ ...view, stage: "preparing", seconds: 3 }),
		).toContain("reading this machine's own records");
		expect(
			tokenStillStarting({ ...view, stage: "finishing", seconds: 3 }),
		).toContain("all 3 projects have been looked at");
		const opening = tokenStillStarting({
			...view,
			projects: view.projects.map((p) =>
				p.state === "checking" ? { ...p, opening: true } : p,
			),
		});
		expect(opening).toContain("the board and records of project 2 of 3");
	});

	test("the request is still guarded first", async () => {
		const res = await call("system.projects", {
			headers: { host: "localhost:4999" },
		});
		expect(res.status).toBe(401);
	});

	test("once started, the call goes to the engine as before", async () => {
		let asked = 0;
		await expect(
			call(
				"system.projects",
				{ headers: sessionHeaders() },
				{
					starting: async () => null,
					orchestrator: async () => {
						asked++;
						throw new Error("reached");
					},
				},
			),
		).rejects.toThrow("reached");
		expect(asked).toBe(1);
	});
});

describe("the other doors while starting", () => {
	test("the starting screen's own question answers with the view", async () => {
		const res = startingAnswer(view);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.json()).toEqual({ starting: view });
		expect(await startingAnswer(null).json()).toEqual({ starting: null });
	});

	test("a raw file route refuses plainly, naming no project", async () => {
		const res = startingRefusal();
		expect(res.status).toBe(503);
		expect(res.headers.get("retry-after")).toBe("5");
		expect(await res.json()).toEqual({
			error: "starting",
			message: PLAIN.stillStarting,
		});
	});

	test("every API route that waits for the engine asks first whether it is still starting", () => {
		const routes = join(import.meta.dir, "..", "routes", "api");
		const waiting = readdirSync(routes).filter((name) =>
			readFileSync(join(routes, name), "utf8").includes("getOrchestrator"),
		);
		expect(waiting.sort()).toEqual([
			"attachments.$project.$taskId.$name.ts",
			"auth.$action.ts",
			"docs.$project.$sourceId.$.ts",
			"files.$project.$.ts",
			"trpc.$.ts",
		]);
		for (const name of waiting) {
			const text = readFileSync(join(routes, name), "utf8");
			expect(
				`${name}: ${/holdForStart\(|starting(Now)?[,(:]/.test(text)}`,
			).toBe(`${name}: true`);
		}
	});

	test("a project token asked for while the projects cannot be read is not told there is no such project", async () => {
		const signedIn = await auth.authenticate(session.token);
		const req = new Request(`${ORIGIN}/api/auth/tokens`, {
			method: "POST",
			headers: {
				...sessionHeaders(),
				"content-type": "application/json",
				"x-mfw-auth": "1",
			},
			body: JSON.stringify({
				name: "p",
				scopes: ["status:read"],
				project: "secret-alpha",
				ttlMs: 60_000_000,
			}),
		});
		const res = await handleAuthAction(
			"tokens",
			req,
			{ ok: true, session: signedIn, token: session.token, keyValid: true },
			auth,
			"/",
			undefined,
			async () => {
				throw new ProjectsStillStarting();
			},
		);
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({
			error: "projects_unread",
			message:
				"The projects cannot be read yet, so no token was made. Try again once mfw has started.",
		});
	});
});
