import type { Principal } from "@mfw/daemon/auth/service";
import type { Orchestrator } from "@mfw/daemon/services";
import type { StreamFrame, TopicSpec } from "../src/live-stream.ts";
import { appRouter } from "../src/root.ts";
import { createCallerFactory, type TokenAuditSink } from "../src/trpc.ts";

/** Tokens are audited by the transport; a throwaway sink stands in. */
export const internal: Principal = { kind: "internal", id: "internal" };

export const audit: TokenAuditSink = {
	begin: async () => 1,
	finish: async () => {},
	refuse: async () => {},
};

export function callerFor(orchestrator: Orchestrator, principal: Principal) {
	const make = (signal?: AbortSignal) =>
		createCallerFactory(appRouter)(
			{ orchestrator, principal, tokenAudit: audit },
			signal ? { signal } : undefined,
		);
	// A call's abort signal is fixed when the caller is made, so a stream gets its own.
	const base = make();
	return new Proxy(base, {
		get: (target, key, receiver) =>
			key === "withSignal" ? make : Reflect.get(target, key, receiver),
	}) as typeof base & { withSignal: typeof make };
}

type Caller = ReturnType<typeof callerFor>;

/** What a topic subscriber is handed: the payload of one frame. */
export type Inner = Record<string, unknown>;

const unwrap = (frame: StreamFrame): Inner =>
	"frame" in frame ? (frame.frame as Inner) : (frame as unknown as Inner);

/**
 * One open stream, driven the way the browser hub drives it: open, read the
 * hello for the stream id, then set topics with `live.subscribe`.
 */
export async function openLive(api: Caller, timeoutMs = 3000) {
	// The transport aborts a stream's signal when the client goes away.
	const ac = new AbortController();
	const iterator = (await api.withSignal(ac.signal).live.stream())[
		Symbol.asyncIterator
	]();
	const hello = (await iterator.next()).value as StreamFrame;
	if (hello.kind !== "hello") throw new Error("the first frame is not hello");
	const queues = new Map<string, StreamFrame[]>();
	let reading: Promise<void> | null = null;
	const pullOne = () => {
		reading ??= (async () => {
			const r = await iterator.next();
			if (r.done) throw new Error("the stream ended");
			const frame = r.value as StreamFrame;
			const k = "topic" in frame ? frame.topic : `_${frame.kind}`;
			const q = queues.get(k) ?? [];
			q.push(frame);
			queues.set(k, q);
		})().finally(() => {
			reading = null;
		});
		return reading;
	};
	const frameFor = async (
		key: string,
		ms = timeoutMs,
	): Promise<StreamFrame> => {
		const deadline = Date.now() + ms;
		for (;;) {
			const q = queues.get(key);
			const got = q?.shift();
			if (got) return got;
			const left = deadline - Date.now();
			if (left <= 0) throw new Error(`timed out waiting for '${key}'`);
			await Promise.race([
				pullOne(),
				Bun.sleep(left).then(() => {
					throw new Error(`timed out waiting for '${key}'`);
				}),
			]);
		}
	};
	const live = {
		id: hello.streamId,
		set: (topics: TopicSpec[]) =>
			api.live.subscribe({ streamId: hello.streamId, topics }),
		/** Next whole frame of a topic. */
		frame: frameFor,
		/** Next payload of a topic (the event/gap/delta/end, or the usage frame). */
		next: async (key: string, ms?: number) => unwrap(await frameFor(key, ms)),
		/** Everything that arrives for `key` within `ms`. */
		drain: async (key: string, ms = 150) => {
			const out: StreamFrame[] = [];
			for (;;) {
				try {
					out.push(await frameFor(key, ms));
				} catch {
					return out;
				}
			}
		},
		/** A topic read as an iterator, for tests written against the old streams. */
		topic: (key: string) => ({
			next: async () => ({ done: false, value: await live.next(key) }),
			return: async () => ({ done: true, value: undefined }),
		}),
		close: async () => {
			ac.abort();
			await iterator.return?.(undefined);
		},
	};
	return live;
}
