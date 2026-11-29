import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AuthService,
	type IssuedSession,
	SESSION_IDLE_MS,
} from "@mfw/daemon/auth/service";
import type { Orchestrator, StoredEvent } from "@mfw/daemon/services";
import { guardRequest, REQUEST_KEY_HEADER } from "./auth-guard";
import { serveTrpc } from "./trpc-handler";

/**
 * LEAD-PLAN §7: the ONE `live.stream` ends with its credential, whatever topics it carries. The
 * REAL procedure runs here (the router, the transport wrapper and the real
 * AuthService); only the project behind it is a stub bus. For every way a
 * credential can stop being valid, the stream must end within a bounded time
 * and yield nothing after, even when an event is published afterwards.
 */

const ORIGIN = "http://localhost:7777";
const PASSWORD = "correct horse battery";
const RECHECK = 20;
/** Generous for a CI box; the recheck is 20 ms, a clean end is a few ticks. */
const BOUND_MS = 2000;

let dir: string;
let auth: AuthService;
let session: IssuedSession;
const clock = { t: 1_000_000_000_000 };
let publish: (event: StoredEvent) => void = () => {};
let subscribers = 0;

const PROJECT_REF = "a".repeat(64);

const project = {
	events: { since: async () => [], latestSeq: async () => 0 },
	bus: {
		subscribe(fn: (e: StoredEvent) => void) {
			subscribers += 1;
			publish = fn;
			return () => {
				subscribers -= 1;
			};
		},
	},
};
const orchestrator = (async () => ({
	bootId: "boot",
	startedAt: 0,
	list: () => [{ name: "p", projectRef: PROJECT_REF }],
	get: () => project,
})) as unknown as () => Promise<Orchestrator>;

const URL_ = `${ORIGIN}/api/trpc/live.stream`;
const SUBSCRIBE = `${ORIGIN}/api/trpc/live.subscribe`;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "mfw-live-revoke-"));
	auth = await AuthService.open(join(dir, "auth.db"), {
		now: () => clock.t,
		streamRecheckMs: RECHECK,
		tokenStreamRecheckMs: RECHECK,
		passwordCheckIntervalMs: 0,
	});
	const token = (await auth.beginFirstRun()) as string;
	session = await auth.setup(token, PASSWORD);
	subscribers = 0;
});

afterEach(() => {
	auth.close();
	rmSync(dir, { recursive: true, force: true });
});

async function send(req: Request, bearer: boolean) {
	return serveTrpc(
		req,
		await guardRequest(req, {
			auth,
			base: "/",
			env: {},
			api: true,
			...(bearer ? { bearer: true } : {}),
		}),
		{ auth, endpoint: "/api/trpc", orchestrator },
	);
}

async function open(headers: Record<string, string>, bearer = false) {
	const res = await send(
		new Request(URL_, { headers: { host: "localhost:7777", ...headers } }),
		bearer,
	);
	credentials.set(res, { headers, bearer });
	return res;
}

/** The headers a stream was opened with, so its topics are set as the same caller. */
const credentials = new WeakMap<
	Response,
	{ headers: Record<string, string>; bearer: boolean }
>();

const asOwner = (s: IssuedSession) => ({
	cookie: `mfw_session=${s.token}`,
	[REQUEST_KEY_HEADER]: s.requestKey,
});

const event = (seq: number) =>
	({ seq, ts: seq, type: "x", payload: {} }) as unknown as StoredEvent;

/** A read that timed out is still waiting: the next drain must take its chunk, not lose it. */
const waiting = new WeakMap<
	ReadableStreamDefaultReader<Uint8Array>,
	ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>
>();

/** Read until the stream is done or `ms` pass. Returns what arrived and whether it ended. */
async function drain(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	ms: number,
): Promise<{ text: string; ended: boolean }> {
	const dec = new TextDecoder();
	let text = "";
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		const read = waiting.get(reader) ?? reader.read();
		waiting.set(reader, read);
		const r = await Promise.race([
			read,
			Bun.sleep(Math.max(1, deadline - Date.now())).then(() => null),
		]);
		if (r === null) break;
		waiting.delete(reader);
		if (r.done) return { text, ended: true };
		text += dec.decode(r.value);
	}
	return { text, ended: false };
}

async function started(res: Response) {
	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toContain("text/event-stream");
	const reader = (res.body as ReadableStream<Uint8Array>).getReader();
	// hello names the stream; the topics are then set as the same credential.
	const hello = await drain(reader, 300);
	const streamId = /"streamId":"([^"]+)"/.exec(hello.text)?.[1];
	expect(streamId).toBeDefined();
	const who = credentials.get(res) as {
		headers: Record<string, string>;
		bearer: boolean;
	};
	const set = await send(
		new Request(SUBSCRIBE, {
			method: "POST",
			headers: {
				host: "localhost:7777",
				origin: ORIGIN,
				"content-type": "application/json",
				...who.headers,
			},
			body: JSON.stringify({
				json: {
					streamId,
					topics: [{ kind: "events", key: "e", project: "p", sinceSeq: 0 }],
				},
			}),
		}),
		who.bearer,
	);
	expect(set.status).toBe(200);
	// The stream is live: a published event arrives, tagged with its topic.
	for (let i = 0; i < 100 && subscribers === 0; i++) await Bun.sleep(10);
	expect(subscribers).toBe(1);
	publish(event(1));
	const first = await drain(reader, 300);
	expect(first.text).toContain('"seq":1');
	expect(first.text).toContain('"topic":"e"');
	return reader;
}

/** After the credential ends: the stream closes, nothing more arrives, the bus is let go. */
async function expectEnds(reader: ReadableStreamDefaultReader<Uint8Array>) {
	const out = await drain(reader, BOUND_MS);
	expect(out.ended).toBe(true);
	// Anything published now must not reach the client.
	publish(event(2));
	const after = await drain(reader, 100);
	expect(after.text).not.toContain('"seq":2');
	expect(out.text).not.toContain('"seq":2');
	for (let i = 0; i < 100 && subscribers > 0; i++) await Bun.sleep(10);
	expect(subscribers).toBe(0);
	expect(auth.watchedStreams).toBe(0);
}

describe("live.stream ends with the owner's session", () => {
	test("sign-out", async () => {
		const reader = await started(await open(asOwner(session)));
		await auth.logout(session.token);
		await expectEnds(reader);
	});

	test("revoke everything (the credential epoch is bumped)", async () => {
		const reader = await started(await open(asOwner(session)));
		await auth.revokeAll();
		await expectEnds(reader);
	});

	test("a password change ends every OTHER session's stream, and keeps the changing one's", async () => {
		const other = await auth.login(PASSWORD);
		const keep = session;
		const reader = await started(await open(asOwner(other)));
		await auth.changePassword(
			PASSWORD,
			"another long passphrase",
			keep.sessionId,
		);
		await expectEnds(reader);
	});

	test("the session going idle past its limit", async () => {
		const reader = await started(await open(asOwner(session)));
		clock.t += SESSION_IDLE_MS + 1000;
		await expectEnds(reader);
		clock.t -= SESSION_IDLE_MS + 1000;
	});
});

/**
 * A tab that closed its stream on purpose opens a new one later. That reopening
 * is checked like any first stream, and the id it had is worth nothing.
 */
describe("reopening after a deliberate close", () => {
	const subscribe = (streamId: string, headers: Record<string, string>) =>
		send(
			new Request(SUBSCRIBE, {
				method: "POST",
				headers: {
					host: "localhost:7777",
					origin: ORIGIN,
					"content-type": "application/json",
					...headers,
				},
				body: JSON.stringify({ json: { streamId, topics: [] } }),
			}),
			false,
		);
	const openAndName = async () => {
		const res = await open(asOwner(session));
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		const hello = await drain(reader, 300);
		return {
			reader,
			id: /"streamId":"([^"]+)"/.exec(hello.text)?.[1] as string,
		};
	};

	test("the closed stream's id is refused, to the same signed-in session", async () => {
		const first = await openAndName();
		expect((await subscribe(first.id, asOwner(session))).status).toBe(200);
		await first.reader.cancel();
		await Bun.sleep(50);
		expect((await subscribe(first.id, asOwner(session))).status).toBe(404);
		const second = await openAndName();
		expect(second.id).not.toBe(first.id);
		expect((await subscribe(first.id, asOwner(session))).status).toBe(404);
		await second.reader.cancel();
	});

	test("a session ended while closed: no new stream, and no use for the old id", async () => {
		const first = await openAndName();
		await first.reader.cancel();
		await auth.logout(session.token);
		const again = await open(asOwner(session));
		expect(again.status).toBe(401);
		expect(again.headers.get("content-type")).not.toContain("event-stream");
		expect((await subscribe(first.id, asOwner(session))).status).toBe(401);
		expect(auth.watchedStreams).toBe(0);
	});
});

describe("live.stream ends with an API token", () => {
	const mint = () =>
		auth.createToken(
			{ name: "t", scopes: ["status:read", "board:read"], project: "p" },
			{ projectRef: PROJECT_REF },
		);

	test("revoking the token", async () => {
		const t = await mint();
		const reader = await started(
			await open({ authorization: `Bearer ${t.token}` }, true),
		);
		expect(await auth.revokeToken(t.info.id)).toBe(true);
		await expectEnds(reader);
	});

	test("the token expiring", async () => {
		const t = await mint();
		const reader = await started(
			await open({ authorization: `Bearer ${t.token}` }, true),
		);
		clock.t += 25 * 60 * 60 * 1000;
		await expectEnds(reader);
		clock.t -= 25 * 60 * 60 * 1000;
	});

	test("revoking all (which also revokes tokens)", async () => {
		const t = await mint();
		const reader = await started(
			await open({ authorization: `Bearer ${t.token}` }, true),
		);
		await auth.revokeAll();
		await expectEnds(reader);
	});
});
