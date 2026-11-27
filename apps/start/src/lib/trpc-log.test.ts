import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import {
	HUB_LET_GO,
	LiveHub,
	type StreamHandlers,
	trpcTransport,
} from "./live-hub";
import { logsResult, makeTRPCClient } from "./trpc";

/**
 * The client's logger prints failures to the console. A refusal the host wrote
 * for the owner (shown in place on the note) is not a fault and is not printed,
 * nor is the topic call the live hub aborts itself when it closes its stream;
 * everything else still is.
 */
const down = (result: unknown) => ({ direction: "down" as const, result });
const err = (message: string, code: string) =>
	Object.assign(new Error(message), { data: { code } });

describe("what the client logs", () => {
	test("a host-written 4xx refusal is not a console error", () => {
		expect(logsResult(down(err(PLAIN.cardIncomplete, "BAD_REQUEST")))).toBe(
			false,
		);
		expect(logsResult(down(err(PLAIN.branchMoved, "CONFLICT")))).toBe(false);
	});

	test("a server fault, any other message, and the same words with a 5xx are logged", () => {
		expect(logsResult(down(err("disk", "INTERNAL_SERVER_ERROR")))).toBe(true);
		expect(logsResult(down(err("unknown run 1", "NOT_FOUND")))).toBe(true);
		expect(
			logsResult(down(err(PLAIN.cardIncomplete, "INTERNAL_SERVER_ERROR"))),
		).toBe(true);
		expect(logsResult(down(new Error("fetch failed")))).toBe(true);
	});

	test("an upstream operation and a successful result are not", () => {
		expect(logsResult({ direction: "up" })).toBe(false);
		expect(logsResult(down({ ok: true }))).toBe(false);
	});

	const aborted = Object.assign(new Error("signal is aborted without reason"), {
		cause: new DOMException("signal is aborted without reason", "AbortError"),
	});
	const signal = (reason?: unknown) => {
		const abort = new AbortController();
		abort.abort(reason);
		return abort.signal;
	};

	test("an abort the live hub made itself is not logged", () => {
		expect(logsResult({ ...down(aborted), signal: signal(HUB_LET_GO) })).toBe(
			false,
		);
	});

	test("an abort nobody here asked for, and a real failure of a call the hub also let go, are logged", () => {
		expect(logsResult(down(aborted))).toBe(true);
		expect(logsResult({ ...down(aborted), signal: signal() })).toBe(true);
		expect(
			logsResult({
				...down(err("disk", "INTERNAL_SERVER_ERROR")),
				signal: signal(HUB_LET_GO),
			}),
		).toBe(true);
	});
});

describe("the real client, with the real hub", () => {
	const realFetch = globalThis.fetch;
	const realBase = process.env.BASE_URL;
	afterEach(() => {
		globalThis.fetch = realFetch;
		if (realBase === undefined) delete process.env.BASE_URL;
		else process.env.BASE_URL = realBase;
	});
	const settle = () => new Promise((done) => setTimeout(done, 30));

	/** A hub whose topic call goes through the app's client and its links. */
	async function inFlight() {
		process.env.BASE_URL = "/";
		let called = 0;
		/** A server that never answers; the request ends only by its signal. */
		globalThis.fetch = Object.assign(
			(_input: RequestInfo | URL, init?: RequestInit) => {
				called += 1;
				return new Promise<Response>((_done, fail) => {
					const give = () =>
						// what a browser rejects with: the reason, or its own AbortError
						fail(
							init?.signal?.reason ??
								new DOMException(
									"signal is aborted without reason",
									"AbortError",
								),
						);
					init?.signal?.addEventListener("abort", give, { once: true });
				});
			},
			{ preconnect: realFetch.preconnect },
		) as typeof fetch;
		const real = trpcTransport(makeTRPCClient() as never);
		let stream: StreamHandlers | null = null;
		const hub = new LiveHub({
			open: (handlers) => {
				stream = handlers;
				return { close: () => {} };
			},
			setTopics: real.setTopics,
		});
		hub.hold();
		(stream as StreamHandlers | null)?.onFrame({
			kind: "hello",
			streamId: "s-1",
		} as never);
		await settle();
		expect(called).toBe(1);
		return hub;
	}

	for (const [how, letGo] of [
		["the page is left", (hub: LiveHub) => hub.pause("page")],
		["the browser freezes the page", (hub: LiveHub) => hub.pause("frozen")],
		["the stream is dialed again", (hub: LiveHub) => hub.reconnect()],
		["the hub is disposed", (hub: LiveHub) => hub.dispose()],
	] as const)
		test(`${how} while live.subscribe is in flight: nothing on the console`, async () => {
			const hub = await inFlight();
			const error = spyOn(console, "error").mockImplementation(() => {});
			const warn = spyOn(console, "warn").mockImplementation(() => {});
			const log = spyOn(console, "log").mockImplementation(() => {});
			try {
				letGo(hub);
				await settle();
				expect(error.mock.calls).toEqual([]);
				expect(warn.mock.calls).toEqual([]);
				expect(log.mock.calls).toEqual([]);
			} finally {
				error.mockRestore();
				warn.mockRestore();
				log.mockRestore();
				hub.dispose();
			}
		});
});
