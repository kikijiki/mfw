import type { Principal } from "@mfw/daemon/auth/service";
import type { Orchestrator, StoredEvent } from "@mfw/daemon/services";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { hubFor } from "./run-output-hub.ts";
import { topicRefusal } from "./token-access.ts";

/**
 * The ONE push stream per browser tab. `live.stream` opens it and says hello
 * with a stream id; `live.subscribe` then sets the topics it carries (events of
 * a project, usage, one run's transcript). Every envelope is tagged with the
 * topic it belongs to and is authorized again, against the stream's principal,
 * at the moment it is queued. A browser holds about six HTTP/1.1 connections
 * per origin, so a stream per desk or per transcript starved ordinary requests.
 */

/** Bounded backfill: past this the client refetches instead of replaying. */
export const MAX_BACKFILL = 500;
/**
 * Heartbeat interval. Must stay well under the shortest idle timeout on the
 * path: `Bun.serve` defaults to `idleTimeout: 10` (seconds) and Nitro's bun
 * preset cannot raise it. The margin also covers proxies (tailscale serve, nginx).
 */
export const KEEPALIVE_MS = 5_000;
/** Topics one stream may carry, and how many of them may be transcripts. */
export const MAX_TOPICS = 64;
export const MAX_RUN_OUTPUT_TOPICS = 8;
/** Frames waiting for a slow client. A source is paused while this is full. */
export const MAX_OUTBOX = 256;
/** Streams one credential may hold open at once (stale tabs release theirs on close). */
export const MAX_STREAMS_PER_PRINCIPAL = 16;
/** Topic changes: a burst of this many, then this many per second. */
export const CHANGE_BURST = 30;
export const CHANGE_PER_SECOND = 5;

const key = z.string().min(1).max(200);
/** The desk a topic is about, by its name. Attaching limits a name to 80 characters (`project-name.ts`), but a desk attached before that has whatever it was given; this only bounds the input. */
const projectName = z.string().min(1).max(4096);

/** One thing the stream carries. `key` is the client's own name for it. */
export const topicSpec = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("events"),
		key,
		project: projectName,
		/** Resume point: the last audit seq the client applied. */
		sinceSeq: z.number().int().nonnegative(),
	}),
	z.object({ kind: z.literal("usage"), key }),
	z.object({
		kind: z.literal("runOutput"),
		key,
		project: projectName,
		runId: z.string().min(1).max(128),
		file: z.enum(["events.jsonl", "raw.log"]).default("events.jsonl"),
		/** Resume point: the byte offset the client has rendered. */
		offset: z.number().int().nonnegative(),
	}),
]);
export type TopicSpec = z.infer<typeof topicSpec>;

export const topicSet = z.array(topicSpec).max(MAX_TOPICS);

type EventsFrame =
	| { kind: "event"; event: StoredEvent }
	| { kind: "gap"; fromSeq: number; lastSeq: number }
	/** A fact that is not an audit event (no seq, never replayed): owner streams only. */
	| { kind: "signal"; name: "owner.seen"; seq: number; at: number | null };
type OutputFrame =
	| { kind: "delta"; chunk: string; offset: number }
	| { kind: "end"; state: string; offset: number };

/** What `live.stream` yields. Everything but hello/ping names its topic. */
export type StreamFrame =
	| { kind: "hello"; streamId: string; ts: number }
	| { kind: "ping"; ts: number }
	| { kind: "events"; topic: string; project: string; frame: EventsFrame }
	| { kind: "usage"; topic: string; ts: number }
	| {
			kind: "output";
			topic: string;
			project: string;
			runId: string;
			frame: OutputFrame;
	  }
	/** The topic stopped (unknown project, run read failed) and sends no more. */
	| { kind: "topic_error"; topic: string; code: "not_found" | "failed" };

// ---------------------------------------------------------------------------
// Sources: one pull-based generator per topic kind
// ---------------------------------------------------------------------------

type Services = ReturnType<Orchestrator["get"]>;

/** Audit events since `sinceSeq`, with a `gap` sentinel when the reader is too far behind. */
export async function* eventSource(
	svc: Services,
	sinceSeq: number,
	signal: AbortSignal,
	/** `signals`: also carry the project's non-audit signals (the owner's seen cursor). Only an owner session's stream sets it. */
	opts: { signals?: boolean } = {},
): AsyncGenerator<EventsFrame> {
	const { events: eventStore, bus } = svc;
	const signalQueue: EventsFrame[] = [];
	let wakeSignal: (() => void) | null = null;
	const unsubscribeSignals =
		opts.signals && typeof bus.subscribeSignals === "function"
			? bus.subscribeSignals((s) => {
					signalQueue.push({ kind: "signal", ...s });
					wakeSignal?.();
				})
			: () => {};

	// Subscribe BEFORE backfilling: otherwise an event committed in between
	// lands in neither stream and the client goes silently stale. Overlap is
	// fine; `emit` dedupes by seq.
	const queue: StoredEvent[] = [];
	let wake: (() => void) | null = null;
	let overflowed = false;
	const unsubscribe = bus.subscribe((event) => {
		if (queue.length >= MAX_BACKFILL) {
			overflowed = true;
		} else {
			queue.push(event);
		}
		wake?.();
	});

	let lastSent = sinceSeq;
	const emit = (event: StoredEvent): EventsFrame | null => {
		if (event.seq <= lastSent) return null; // already delivered
		lastSent = event.seq;
		return { kind: "event", event };
	};
	/**
	 * Move a gap to a durable boundary without losing commits racing the head
	 * read. Clearing first makes already-published rows part of the head; rows
	 * arriving during the read are at/below it (covered by the client's
	 * refresh) or above it (kept, delivered after the gap). If the queue
	 * overflows again, resample: never claim a cursor with unaccounted rows.
	 */
	const recoverGap = async (): Promise<number> => {
		while (true) {
			queue.length = 0;
			overflowed = false;
			const head = await eventStore.latestSeq();
			if (overflowed) continue;

			let retained = 0;
			for (const event of queue) {
				if (event.seq > head) queue[retained++] = event;
			}
			queue.length = retained;
			lastSent = head;
			return head;
		}
	};

	try {
		const backfill = await eventStore.since(sinceSeq, MAX_BACKFILL + 1);
		if (backfill.length > MAX_BACKFILL) {
			const head = await recoverGap();
			yield { kind: "gap", fromSeq: sinceSeq, lastSeq: head };
		} else {
			for (const event of backfill) {
				const framed = emit(event);
				if (framed) yield framed;
			}
		}
		const abort = new Promise<void>((resolve) => {
			if (signal.aborted) resolve();
			else signal.addEventListener("abort", () => resolve(), { once: true });
		});
		while (!signal.aborted) {
			if (overflowed) {
				const fromSeq = lastSent;
				const head = await recoverGap();
				yield { kind: "gap", fromSeq, lastSeq: head };
				continue;
			}
			const sig = signalQueue.shift();
			if (sig) {
				yield sig;
				continue;
			}
			const next = queue.shift();
			if (next) {
				const framed = emit(next);
				if (framed) yield framed;
				continue;
			}
			await Promise.race([
				new Promise<void>((resolve) => {
					wake = resolve;
					wakeSignal = resolve;
				}),
				abort,
			]);
			wake = null;
			wakeSignal = null;
		}
	} finally {
		unsubscribe();
		unsubscribeSignals();
	}
}

/**
 * Transcript deltas for one run: only the bytes past `offset`, then follows the
 * file until the run reaches a terminal state. Every stream of one run shares
 * ONE reader (`run-output-hub.ts`): each serves itself from the hub's window by
 * byte offset and only falls back to a direct read to catch up from behind it.
 */
export async function* outputSource(
	svc: Services,
	runId: string,
	file: "events.jsonl" | "raw.log",
	startOffset: number,
	signal: AbortSignal,
): AsyncGenerator<OutputFrame> {
	const { registry } = svc;
	let offset = startOffset;
	const hub = hubFor(registry, runId, file, offset);
	hub.acquire();
	try {
		while (!signal.aborted) {
			if (hub.error) throw hub.error;
			const buffered = hub.from(offset);
			if (buffered) {
				for (const piece of buffered) {
					offset = piece.end;
					yield { kind: "delta", chunk: piece.text, offset };
				}
				continue;
			}
			if (offset >= hub.end) {
				if (hub.ended !== null) {
					yield { kind: "end", state: hub.ended, offset };
					return;
				}
			} else {
				// Behind the window (or off a piece boundary): read directly.
				const { chunk, size } = await registry.readOutput(runId, file, offset);
				if (chunk.length > 0) {
					offset = size;
					yield { kind: "delta", chunk, offset };
					continue;
				}
			}
			await hub.changed(signal, KEEPALIVE_MS);
		}
	} finally {
		hub.release();
	}
}

/** One frame now, then one per change in the subscription usage meters. */
export async function* usageSource(
	orchestrator: Orchestrator,
	signal: AbortSignal,
): AsyncGenerator<number> {
	const monitor = orchestrator.usage;
	let wake: (() => void) | null = null;
	let pending = false;
	const unsubscribe = monitor.subscribe(() => {
		pending = true;
		wake?.();
	});
	try {
		yield Date.now();
		const abort = new Promise<void>((resolve) => {
			if (signal.aborted) resolve();
			else signal.addEventListener("abort", () => resolve(), { once: true });
		});
		while (!signal.aborted) {
			if (pending) {
				pending = false;
				yield Date.now();
				continue;
			}
			await Promise.race([
				new Promise<void>((resolve) => {
					wake = resolve;
				}),
				abort,
			]);
			wake = null;
		}
	} finally {
		unsubscribe();
	}
}

// ---------------------------------------------------------------------------
// The stream: a bounded outbox fed by one pump per topic
// ---------------------------------------------------------------------------

/** Who owns a stream. A credential may only change its own stream's topics. */
export function principalKey(principal: Principal): string {
	switch (principal.kind) {
		case "owner":
			return `owner:${principal.sessionId}`;
		case "token":
			return `token:${principal.tokenId}`;
		case "brain":
			return `brain:${principal.sessionId}:${principal.runId}`;
		default:
			return "internal";
	}
}

interface ActiveTopic {
	spec: TopicSpec;
	abort: AbortController;
	done: Promise<void>;
}

export interface LiveStreamOptions {
	/** Test hook: the clock the change rate limit reads. */
	now?: () => number;
}

export class LiveStream {
	readonly id = crypto.randomUUID();
	readonly owner: string;
	private readonly topics = new Map<string, ActiveTopic>();
	private readonly outbox: StreamFrame[] = [];
	private readonly roomWaiters: Array<() => void> = [];
	private readonly dataWaiters = new Set<() => void>();
	private closed = false;
	private chain: Promise<unknown> = Promise.resolve();
	private tokens = CHANGE_BURST;
	private tokensAt: number;
	private readonly now: () => number;

	constructor(
		private readonly principal: Principal,
		private readonly orchestrator: Orchestrator,
		opts: LiveStreamOptions = {},
	) {
		this.owner = principalKey(principal);
		this.now = opts.now ?? Date.now;
		this.tokensAt = this.now();
	}

	get topicKeys(): string[] {
		return [...this.topics.keys()];
	}
	get queued(): number {
		return this.outbox.length;
	}

	/** Refuse a change when the burst allowance is spent. */
	private spendChange(): void {
		const t = this.now();
		this.tokens = Math.min(
			CHANGE_BURST,
			this.tokens + ((t - this.tokensAt) / 1000) * CHANGE_PER_SECOND,
		);
		this.tokensAt = t;
		if (this.tokens < 1)
			throw new TRPCError({
				code: "TOO_MANY_REQUESTS",
				message: "too many topic changes on this stream",
			});
		this.tokens -= 1;
	}

	/**
	 * Make the stream carry exactly `specs`. A topic already carried keeps its
	 * cursor (the server's own, which is ahead of whatever the client sent);
	 * new ones start at their `since`/`offset`; the rest are dropped. All or
	 * nothing: a refused set changes nothing.
	 */
	setTopics(specs: TopicSpec[]): Promise<{ topics: string[] }> {
		const run = this.chain.then(() => this.apply(specs));
		this.chain = run.catch(() => undefined);
		return run;
	}

	private async apply(specs: TopicSpec[]): Promise<{ topics: string[] }> {
		if (this.closed)
			throw new TRPCError({ code: "NOT_FOUND", message: "no such stream" });
		this.spendChange();
		const wanted = new Map<string, TopicSpec>();
		for (const spec of specs) wanted.set(spec.key, spec);
		if (wanted.size > MAX_TOPICS)
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: `a stream carries at most ${MAX_TOPICS} topics`,
			});
		let outputs = 0;
		for (const spec of wanted.values()) {
			if (spec.kind === "runOutput") outputs += 1;
			const refusal = topicRefusal(this.principal, spec);
			if (refusal) throw new TRPCError({ code: "FORBIDDEN", message: refusal });
		}
		if (outputs > MAX_RUN_OUTPUT_TOPICS)
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: `a stream carries at most ${MAX_RUN_OUTPUT_TOPICS} transcripts`,
			});
		// A token reads task runs only: the same answer for a brain run, any other
		// internal run and a run that does not exist. Checked before anything starts.
		if (this.principal.kind === "token") {
			for (const spec of wanted.values()) {
				if (spec.kind !== "runOutput" || this.topics.has(spec.key)) continue;
				let run: { kind?: string } | null = null;
				try {
					run = await this.orchestrator
						.get(spec.project)
						.registry.get(spec.runId);
				} catch {
					run = null;
				}
				if (run?.kind !== "task")
					throw new TRPCError({
						code: "NOT_FOUND",
						message: "no such task run",
					});
			}
		}
		if (this.closed)
			throw new TRPCError({ code: "NOT_FOUND", message: "no such stream" });

		for (const [k, topic] of [...this.topics]) {
			if (wanted.has(k)) continue;
			topic.abort.abort();
			this.topics.delete(k);
		}
		for (const [k, spec] of wanted) {
			if (this.topics.has(k)) continue;
			const abort = new AbortController();
			const topic: ActiveTopic = {
				spec,
				abort,
				done: Promise.resolve(),
			};
			// A topic that ends by itself (a finished run) stays named but silent.
			topic.done = this.pump(topic);
			this.topics.set(k, topic);
		}
		return { topics: [...this.topics.keys()] };
	}

	private source(
		spec: TopicSpec,
		signal: AbortSignal,
	): AsyncGenerator<unknown> {
		switch (spec.kind) {
			case "events":
				return eventSource(
					this.orchestrator.get(spec.project),
					spec.sinceSeq,
					signal,
					// Only an owner session hears the seen cursor move: a token, even one bound to this project, never does.
					{ signals: this.principal.kind === "owner" },
				);
			case "runOutput":
				return outputSource(
					this.orchestrator.get(spec.project),
					spec.runId,
					spec.file,
					spec.offset,
					signal,
				);
			case "usage":
				return usageSource(this.orchestrator, signal);
		}
	}

	private async pump(topic: ActiveTopic): Promise<void> {
		const { spec } = topic;
		const signal = topic.abort.signal;
		let iterator: AsyncGenerator<unknown>;
		try {
			iterator = this.source(spec, signal);
		} catch {
			await this.push({
				kind: "topic_error",
				topic: spec.key,
				code: "not_found",
			});
			return;
		}
		try {
			for await (const frame of iterator) {
				if (signal.aborted || this.closed) return;
				// The check is on EVERY envelope, not only when the topic was set up.
				if (topicRefusal(this.principal, spec) !== null) {
					await this.push({
						kind: "topic_error",
						topic: spec.key,
						code: "not_found",
					});
					return;
				}
				if (spec.kind === "events")
					await this.push({
						kind: "events",
						topic: spec.key,
						project: spec.project,
						frame: frame as EventsFrame,
					});
				else if (spec.kind === "runOutput")
					await this.push({
						kind: "output",
						topic: spec.key,
						project: spec.project,
						runId: spec.runId,
						frame: frame as OutputFrame,
					});
				else
					await this.push({
						kind: "usage",
						topic: spec.key,
						ts: frame as number,
					});
			}
		} catch (e) {
			if (signal.aborted || this.closed) return;
			const unknown = (e as Error)?.name === "NotFoundError";
			if (!unknown)
				console.error("[mfw] live topic failed:", (e as Error).message);
			await this.push({
				kind: "topic_error",
				topic: spec.key,
				code: unknown ? "not_found" : "failed",
			});
		}
	}

	/** Queue a frame; resolves once there is room, which pauses the source meanwhile. */
	private async push(frame: StreamFrame): Promise<void> {
		while (this.outbox.length >= MAX_OUTBOX && !this.closed)
			await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
		if (this.closed) return;
		this.outbox.push(frame);
		for (const wake of [...this.dataWaiters]) wake();
	}

	/** The next queued frame, or null after `ms` (the heartbeat) or when `signal` aborts. */
	async next(ms: number, signal: AbortSignal): Promise<StreamFrame | null> {
		const take = (): StreamFrame | null => {
			const frame = this.outbox.shift() ?? null;
			if (frame) this.roomWaiters.shift()?.();
			return frame;
		};
		const ready = take();
		if (ready || signal.aborted) return ready;
		await new Promise<void>((resolve) => {
			let timer: ReturnType<typeof setTimeout> | null = null;
			const done = () => {
				if (timer) clearTimeout(timer);
				this.dataWaiters.delete(done);
				signal.removeEventListener("abort", done);
				resolve();
			};
			timer = setTimeout(done, ms);
			this.dataWaiters.add(done);
			signal.addEventListener("abort", done, { once: true });
		});
		return take();
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const topic of this.topics.values()) topic.abort.abort();
		this.topics.clear();
		this.outbox.length = 0;
		for (const wake of this.roomWaiters.splice(0)) wake();
		for (const wake of [...this.dataWaiters]) wake();
	}
}

// ---------------------------------------------------------------------------
// The registry `live.subscribe` finds a stream in
// ---------------------------------------------------------------------------

const streams = new Map<string, LiveStream>();

export function openStream(
	principal: Principal,
	orchestrator: Orchestrator,
	opts?: LiveStreamOptions,
): LiveStream {
	const owner = principalKey(principal);
	let held = 0;
	for (const s of streams.values()) if (s.owner === owner) held += 1;
	if (held >= MAX_STREAMS_PER_PRINCIPAL)
		throw new TRPCError({
			code: "TOO_MANY_REQUESTS",
			message: "too many open live streams for this credential",
		});
	const stream = new LiveStream(principal, orchestrator, opts);
	streams.set(stream.id, stream);
	return stream;
}

export function closeStream(stream: LiveStream): void {
	stream.close();
	streams.delete(stream.id);
}

/**
 * The stream `id` names, when it belongs to the caller. A stream of another
 * credential answers exactly like one that does not exist.
 */
export function streamOf(principal: Principal, id: string): LiveStream {
	const stream = streams.get(id);
	if (!stream || stream.owner !== principalKey(principal))
		throw new TRPCError({ code: "NOT_FOUND", message: "no such stream" });
	return stream;
}

export function openStreamCount(): number {
	return streams.size;
}
