import { browserPage, followPage } from "./live-lifecycle";
import { onServerBack } from "./starting";
import { onStreamUnauthorized } from "./stream-auth";
import type { RouterOutputs, YieldOf } from "./trpc";

/**
 * The LiveHub: ONE push stream per browser tab.
 *
 * Browsers allow about six HTTP/1.1 connections per origin, and plain http on
 * loopback or `tailscale serve` is not guaranteed to be HTTP/2. A stream per
 * desk, per usage feed and per open transcript starved ordinary requests, so
 * everything rides one `live.stream`: components subscribe to TOPICS here
 * (refcounted, deduped), and the hub tells the server the whole set whenever
 * it changes.
 *
 * Resume: the hub keeps a cursor per topic (last audit seq, last byte offset),
 * advanced only by frames it hands out. After a reconnect it sends the cursors
 * with the set, so nothing is missed, and it drops anything at or behind the
 * cursor, so nothing is delivered twice.
 *
 * Lifecycle: the hub can be PAUSED, for reasons that stack (the page was left,
 * frozen by the browser, or has been hidden for `HIDDEN_GRACE_MS`). A paused
 * hub holds no connection, no timer and no call in flight, and its topics keep
 * their cursors. When the last reason clears it opens a NEW stream (a new id,
 * its credential checked like any other), resumes from the cursors and says
 * `resumed`. A page kept in the back/forward cache would otherwise keep one of
 * the origin's six connections. `live-lifecycle.ts` turns page events into
 * these calls.
 *
 * The hub knows nothing about React, tRPC or the DOM: the transport is injected.
 */

export type StreamFrame = YieldOf<RouterOutputs["live"]["stream"]>;
type Frame<K extends StreamFrame["kind"]> = Extract<StreamFrame, { kind: K }>;

/** A frame off a project's audit stream: an event, or a gap sentinel. */
export type EventsFrame = Frame<"events">["frame"];
/** A frame off a transcript: a delta, or the end. */
export type OutputFrame = Frame<"output">["frame"];
/** A topic stopped on the server and sends no more until subscribed again. */
export interface TopicError {
	kind: "error";
	code: "not_found" | "failed" | "too_many";
}

/** What `live.subscribe` takes; the server's own schema is the source of truth. */
export type WireTopic =
	| { kind: "events"; key: string; project: string; sinceSeq: number }
	| { kind: "usage"; key: string }
	| {
			kind: "runOutput";
			key: string;
			project: string;
			runId: string;
			file: "events.jsonl" | "raw.log";
			offset: number;
	  };

export interface StreamHandlers {
	onFrame(frame: StreamFrame): void;
	/** The connection is gone (dropped, ended by the server, refused). */
	onDown(error?: unknown): void;
}

export interface HubTransport {
	/** Open the one stream. `close` must stop the transport's own redialing. */
	open(handlers: StreamHandlers): { close(): void };
	/** `signal` aborts the call when the hub closes the stream it is about. */
	setTopics(
		streamId: string,
		topics: WireTopic[],
		signal: AbortSignal,
	): Promise<unknown>;
}

/** `paused` is a deliberate close, never an outage: the owner is told nothing. */
export type HubState =
	| "connecting"
	| "connected"
	| "down"
	| "paused"
	| "signed-out";

/** Why the hub holds no connection on purpose. It dials again when none is left. */
export type PauseReason = "page" | "frozen" | "hidden";

export interface HubOptions {
	random?: () => number;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	/** Subscribe to "the credential was refused"; returns the way to stop. */
	onUnauthorized?: (fn: () => void) => () => void;
	/** Subscribe to "the server has just answered that it started"; returns the way to stop. */
	onServerBack?: (fn: () => void) => () => void;
	/**
	 * The hook for what will need the stream in a hidden tab (a voice or meeting
	 * mode, a "keep live in background" preference). Nothing sets it yet. It
	 * never keeps a stream for a page that was left or frozen.
	 */
	keepLiveWhenHidden?: () => boolean;
}

/**
 * Why the hub aborts its own topic call. The client's logger (`trpc.ts`) knows
 * this one abort from every other and does not print it.
 */
export const HUB_LET_GO = new DOMException(
	"the live hub closed its stream",
	"AbortError",
);

/** Mirrors the server's caps; past them a topic is refused here, not by failing the whole set. */
export const MAX_TOPICS = 64;
export const MAX_RUN_OUTPUT_TOPICS = 8;
const BACKOFF_MIN_MS = 500;
const BACKOFF_MAX_MS = 30_000;
/** How long a tab may be hidden before its stream is closed. */
export const HIDDEN_GRACE_MS = 20_000;
/** Do not hammer a stream that is rate limiting topic changes. */
const RATE_RETRY_MS = 1_500;

type Listener = (frame: never) => void;

interface Entry {
	wire: WireTopic;
	/** Last seq (events) or byte offset (runOutput) handed to listeners. */
	cursor: number;
	listeners: Set<Listener>;
	/** Stopped by the server: left out of the set until the next stream gives it another chance. */
	dead: boolean;
	/** A transcript that reached its end: never asked for again. */
	finished: boolean;
	/** Over a cap here: told so, never sent. */
	refused: boolean;
}

/** A name longer than this is stood in for in a topic's key. */
const KEY_NAME_MAX = 64;

/** A desk's part of a topic's key. The server bounds a key, and desks attached before names were limited can have any length: a long one becomes its length and two FNV-1a hashes of it. */
function deskKey(project: string): string {
	if (project.length <= KEY_NAME_MAX) return project;
	let a = 0x811c9dc5;
	let b = 0x01000193;
	for (let i = 0; i < project.length; i++) {
		a = Math.imul(a ^ project.charCodeAt(i), 0x01000193) >>> 0;
		b =
			Math.imul(b ^ project.charCodeAt(project.length - 1 - i), 0x85ebca6b) >>>
			0;
	}
	return `#${project.length}.${a.toString(36)}.${b.toString(36)}`;
}

export function eventsKey(project: string): string {
	return `events:${deskKey(project)}`;
}
export function runOutputKey(
	project: string,
	runId: string,
	file: string,
	offset: number,
): string {
	return `out:${deskKey(project)}:${runId}:${file}#${offset}`;
}

/**
 * Whether an error means the credential is gone. A 403 is NOT one: it is the
 * server refusing a topic. The stream's own 401/403 arrives through
 * `onUnauthorized` (see `stream-auth.ts`).
 */
export function isUnauthorized(error: unknown): boolean {
	const e = error as
		| { data?: { httpStatus?: number; code?: string } }
		| undefined;
	return e?.data?.httpStatus === 401 || e?.data?.code === "UNAUTHORIZED";
}

export class LiveHub {
	private readonly entries = new Map<string, Entry>();
	private readonly stateListeners = new Set<() => void>();
	private readonly reconnectedListeners = new Set<() => void>();
	private greeted = false;
	/** A new stream replaced an earlier one and has not yet taken the set. */
	private owesReconnected = false;
	private readonly resumedListeners = new Set<() => void>();
	private readonly dialListeners = new Set<() => void>();
	private readonly pauses = new Set<PauseReason>();
	/** A pause ended and the new stream has not yet taken the set. */
	private owesResumed = false;
	private resumedAt: number | null = null;
	private hidden = false;
	private hiddenTimer: unknown = null;
	private readonly keepLiveWhenHidden: () => boolean;
	/** Aborts the topic call in flight. */
	private syncAbort: AbortController | null = null;
	private readonly random: () => number;
	private readonly now: () => number;
	private readonly setTimer: (fn: () => void, ms: number) => unknown;
	private readonly clearTimer: (handle: unknown) => void;
	private holds = 0;
	private handle: { close(): void } | null = null;
	/** Bumped on every open and close, so a stale connection's callbacks do nothing. */
	private generation = 0;
	private streamId: string | null = null;
	private attempt = 0;
	private retryTimer: unknown = null;
	private syncing = false;
	private dirty = false;
	private syncTimer: unknown = null;
	private stateNow: HubState = "connecting";
	private contact: number | null = null;
	private unauthorizedOff: (() => void) | null = null;
	private serverBackOff: (() => void) | null = null;
	private readonly answeredListeners = new Set<() => void>();

	constructor(
		private readonly transport: HubTransport,
		opts: HubOptions = {},
	) {
		this.random = opts.random ?? Math.random;
		this.now = opts.now ?? Date.now;
		this.keepLiveWhenHidden = opts.keepLiveWhenHidden ?? (() => false);
		this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
		this.clearTimer =
			opts.clearTimer ??
			((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
		this.unauthorizedOff =
			opts.onUnauthorized?.(() => this.signedOut()) ?? null;
		this.serverBackOff = opts.onServerBack?.(() => this.answered()) ?? null;
	}

	// -- state ----------------------------------------------------------------

	get state(): HubState {
		return this.stateNow;
	}
	/** Epoch ms of the last frame of any kind, or null before the first. */
	get lastContactAt(): number | null {
		return this.contact;
	}
	/**
	 * Since when a stream that is not up can count as an outage: the last frame,
	 * or the end of the last pause if that is later (time spent closed on purpose
	 * is not time spent disconnected). Null before either.
	 */
	get outageSince(): number | null {
		if (this.resumedAt === null) return this.contact;
		return Math.max(this.contact ?? 0, this.resumedAt);
	}
	/** Topics now wanted, by key (for tests and diagnostics). */
	get topicKeys(): string[] {
		return [...this.entries.keys()];
	}
	/** Whether a connection (or a redial timer) is currently held. */
	get connectionOpen(): boolean {
		return this.handle !== null;
	}

	onState(listener: () => void): () => void {
		this.stateListeners.add(listener);
		return () => {
			this.stateListeners.delete(listener);
		};
	}

	/**
	 * Told once each time the stream comes back and carries the topics again.
	 * What is not replayed (signals) may have been missed; told only after the
	 * server took the set, so nothing sent after this can be missed too.
	 */
	onReconnected(listener: () => void): () => void {
		this.reconnectedListeners.add(listener);
		return () => {
			this.reconnectedListeners.delete(listener);
		};
	}

	/**
	 * Told once after each pause, when the new stream has taken the topics: what
	 * the screen shows may be old, and what is on it should be read again.
	 */
	onResumed(listener: () => void): () => void {
		this.resumedListeners.add(listener);
		return () => {
			this.resumedListeners.delete(listener);
		};
	}

	/** Told when the server has just answered, as it is dialled again for it. */
	onAnswered(listener: () => void): () => void {
		this.answeredListeners.add(listener);
		return () => {
			this.answeredListeners.delete(listener);
		};
	}

	/** Told each time a stream is about to be opened. */
	onDial(listener: () => void): () => void {
		this.dialListeners.add(listener);
		return () => {
			this.dialListeners.delete(listener);
		};
	}

	private setState(next: HubState): void {
		if (this.stateNow === next) return;
		this.stateNow = next;
		for (const l of [...this.stateListeners]) l();
	}

	// -- lifecycle --------------------------------------------------------------

	/** Close on purpose: stream, timers and the call in flight. Cursors stay. */
	pause(reason: PauseReason): void {
		const first = this.pauses.size === 0;
		this.pauses.add(reason);
		if (!first) return;
		this.stop();
		this.attempt = 0;
		if (this.stateNow !== "signed-out") this.setState("paused");
	}

	/** One reason is gone; with none left, a new stream from the cursors. */
	unpause(reason: PauseReason): void {
		if (!this.pauses.delete(reason) || this.pauses.size > 0) return;
		if (this.stateNow === "signed-out") return;
		this.resumedAt = this.now();
		this.owesResumed = true;
		this.setState("connecting");
		if (this.wanted()) this.connect();
	}

	/**
	 * The tab was hidden or shown. Hidden for `HIDDEN_GRACE_MS` closes the
	 * stream; `now` closes it at once (a page that loaded hidden).
	 */
	setHidden(hidden: boolean, opts: { now?: boolean } = {}): void {
		this.hidden = hidden;
		if (!hidden) {
			this.dropHiddenTimer();
			this.unpause("hidden");
			return;
		}
		if (opts.now) {
			this.letGo();
			return;
		}
		if (this.hiddenTimer !== null || this.pauses.has("hidden")) return;
		this.hiddenTimer = this.setTimer(() => {
			this.hiddenTimer = null;
			this.letGo();
		}, HIDDEN_GRACE_MS);
	}

	/**
	 * Another tab is opening its stream: a hidden one gives up its connection
	 * without waiting out the grace (the tabs of a browser share about six).
	 */
	yieldIfHidden(): void {
		if (this.hidden) this.letGo();
	}

	private letGo(): void {
		if (this.keepLiveWhenHidden()) return;
		this.dropHiddenTimer();
		this.pause("hidden");
	}

	private dropHiddenTimer(): void {
		if (this.hiddenTimer !== null) this.clearTimer(this.hiddenTimer);
		this.hiddenTimer = null;
	}

	// -- subscribing ------------------------------------------------------------

	/** Keep the stream open without a topic (the shell's connection indicator). */
	hold(): () => void {
		this.holds += 1;
		this.wake();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.holds -= 1;
			this.sleepIfIdle();
		};
	}

	events(
		project: string,
		sinceSeq: number,
		listener: (frame: EventsFrame | TopicError) => void,
	): () => void {
		return this.join(
			eventsKey(project),
			{ kind: "events", key: eventsKey(project), project, sinceSeq },
			sinceSeq,
			listener as Listener,
		);
	}

	usage(listener: (frame: { kind: "usage" } | TopicError) => void): () => void {
		return this.join(
			"usage",
			{ kind: "usage", key: "usage" },
			0,
			listener as Listener,
		);
	}

	runOutput(
		spec: {
			project: string;
			runId: string;
			file?: "events.jsonl" | "raw.log";
			offset: number;
		},
		listener: (frame: OutputFrame | TopicError) => void,
	): () => void {
		const file = spec.file ?? "events.jsonl";
		const key = runOutputKey(spec.project, spec.runId, file, spec.offset);
		return this.join(
			key,
			{
				kind: "runOutput",
				key,
				project: spec.project,
				runId: spec.runId,
				file,
				offset: spec.offset,
			},
			spec.offset,
			listener as Listener,
		);
	}

	private join(
		key: string,
		wire: WireTopic,
		cursor: number,
		listener: Listener,
	): () => void {
		let entry = this.entries.get(key);
		if (!entry) {
			entry = {
				wire,
				cursor,
				listeners: new Set(),
				dead: false,
				finished: false,
				refused: false,
			};
			this.entries.set(key, entry);
			this.enforceCaps(key, entry);
			this.changed();
		}
		entry.listeners.add(listener);
		if (entry.refused) this.tell(entry, { kind: "error", code: "too_many" });
		let left = false;
		return () => {
			if (left) return;
			left = true;
			const e = this.entries.get(key);
			if (!e) return;
			e.listeners.delete(listener);
			if (e.listeners.size > 0) return;
			this.entries.delete(key);
			this.changed();
			this.sleepIfIdle();
		};
	}

	/** A new topic past a cap is refused locally: sending it would fail every topic with it. */
	private enforceCaps(key: string, entry: Entry): void {
		let topics = 0;
		let outputs = 0;
		for (const [k, e] of this.entries) {
			if (k === key || e.refused) continue;
			topics += 1;
			if (e.wire.kind === "runOutput") outputs += 1;
		}
		if (
			topics + 1 > MAX_TOPICS ||
			(entry.wire.kind === "runOutput" && outputs + 1 > MAX_RUN_OUTPUT_TOPICS)
		)
			entry.refused = true;
	}

	private tell(entry: Entry, frame: unknown): void {
		for (const l of [...entry.listeners]) {
			try {
				(l as (f: unknown) => void)(frame);
			} catch (err) {
				console.error("[live] a listener threw", err);
			}
		}
	}

	// -- connection -------------------------------------------------------------

	private wanted(): boolean {
		return this.holds > 0 || this.entries.size > 0;
	}

	private wake(): void {
		if (this.stateNow === "signed-out" || this.pauses.size > 0) return;
		if (this.handle === null && this.retryTimer === null) this.connect();
	}

	private sleepIfIdle(): void {
		if (this.wanted()) return;
		this.stop();
		this.attempt = 0;
		if (this.stateNow !== "signed-out" && this.pauses.size === 0)
			this.setState("connecting");
	}

	private stop(): void {
		this.generation += 1;
		this.handle?.close();
		this.handle = null;
		this.streamId = null;
		if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
		this.retryTimer = null;
		if (this.syncTimer !== null) this.clearTimer(this.syncTimer);
		this.syncTimer = null;
		this.abortSync();
		this.syncing = false;
		this.dirty = false;
	}

	private abortSync(): void {
		this.syncAbort?.abort(HUB_LET_GO);
		this.syncAbort = null;
	}

	/** Dial now, forgetting the backoff (the "try again" button). */
	reconnect(): void {
		if (!this.wanted() || this.pauses.size > 0) return;
		this.stop();
		this.attempt = 0;
		if (this.stateNow === "signed-out") this.stateNow = "down";
		this.connect();
	}

	/**
	 * The server has just answered something else: dial now, and count an outage
	 * from here, not from the last frame, since it can be reached.
	 */
	answered(): void {
		if (this.stateNow === "signed-out") return;
		this.resumedAt = this.now();
		this.reconnect();
		for (const l of [...this.answeredListeners]) l();
	}

	private connect(): void {
		if (this.stateNow === "signed-out" || this.pauses.size > 0) return;
		for (const l of [...this.dialListeners]) l();
		const gen = ++this.generation;
		this.setState(this.attempt === 0 ? "connecting" : "down");
		for (const e of this.entries.values()) if (!e.refused) e.dead = false;
		this.handle = this.transport.open({
			onFrame: (frame) => {
				if (gen === this.generation) this.frame(frame);
			},
			onDown: (error) => {
				if (gen === this.generation) this.down(error);
			},
		});
	}

	private down(error?: unknown): void {
		if (isUnauthorized(error)) {
			this.signedOut();
			return;
		}
		this.handle?.close();
		this.handle = null;
		this.streamId = null;
		this.generation += 1;
		this.abortSync();
		this.syncing = false;
		this.dirty = false;
		this.setState("down");
		if (!this.wanted()) return;
		// Exponential, capped, and jittered so tabs do not redial in step.
		const ceiling = Math.min(
			BACKOFF_MAX_MS,
			BACKOFF_MIN_MS * 2 ** this.attempt,
		);
		const delay = Math.round(ceiling / 2 + (this.random() * ceiling) / 2);
		this.attempt += 1;
		this.retryTimer = this.setTimer(() => {
			this.retryTimer = null;
			if (this.wanted()) this.connect();
		}, delay);
	}

	/** The server refused the credential: say so and stop. Never redial a revoked session. */
	private signedOut(): void {
		this.stop();
		this.setState("signed-out");
	}

	dispose(): void {
		this.stop();
		this.unauthorizedOff?.();
		this.unauthorizedOff = null;
		this.serverBackOff?.();
		this.serverBackOff = null;
		this.answeredListeners.clear();
		this.dropHiddenTimer();
		this.resumedListeners.clear();
		this.dialListeners.clear();
		this.stateListeners.clear();
		this.reconnectedListeners.clear();
	}

	// -- frames -----------------------------------------------------------------

	private frame(frame: StreamFrame): void {
		this.contact = this.now();
		switch (frame.kind) {
			case "hello":
				this.streamId = frame.streamId;
				this.attempt = 0;
				if (this.greeted) this.owesReconnected = true;
				this.greeted = true;
				this.setState("connected");
				this.dirty = false;
				this.sync();
				return;
			case "ping":
				return;
			case "events": {
				const entry = this.entries.get(frame.topic);
				if (!entry) return;
				const f = frame.frame;
				// A signal has no seq and is never replayed: it does not move the resume cursor.
				if (f.kind === "signal") {
					this.tell(entry, f);
					return;
				}
				const incoming = f.kind === "gap" ? f.lastSeq : f.event.seq;
				// Already delivered (a redial replayed it, or a gap behind the cursor).
				if (incoming <= entry.cursor) return;
				entry.cursor = incoming;
				this.tell(entry, f);
				return;
			}
			case "usage": {
				const entry = this.entries.get(frame.topic);
				if (entry) this.tell(entry, { kind: "usage" });
				return;
			}
			case "output": {
				const entry = this.entries.get(frame.topic);
				if (!entry) return;
				const f = frame.frame;
				if (f.kind === "end") {
					entry.finished = true; // nothing to resume
					this.tell(entry, f);
					return;
				}
				if (f.offset <= entry.cursor) return;
				entry.cursor = f.offset;
				this.tell(entry, f);
				return;
			}
			case "topic_error": {
				const entry = this.entries.get(frame.topic);
				if (!entry) return;
				entry.dead = true;
				this.tell(entry, { kind: "error", code: frame.code });
				return;
			}
		}
	}

	// -- telling the server the set ---------------------------------------------

	/** The set changed. Coalesced over one tick: mounting a screen adds several topics at once. */
	private changed(): void {
		this.wake();
		if (this.streamId === null || this.syncTimer !== null) return;
		this.syncTimer = this.setTimer(() => {
			this.syncTimer = null;
			this.sync();
		}, 0);
	}

	private wire(): WireTopic[] {
		const out: WireTopic[] = [];
		for (const e of this.entries.values()) {
			if (e.refused || e.dead || e.finished) continue;
			if (e.wire.kind === "events") out.push({ ...e.wire, sinceSeq: e.cursor });
			else if (e.wire.kind === "runOutput")
				out.push({ ...e.wire, offset: e.cursor });
			else out.push(e.wire);
		}
		return out;
	}

	private sync(): void {
		const id = this.streamId;
		if (id === null) return;
		if (this.syncing) {
			this.dirty = true;
			return;
		}
		this.syncing = true;
		const gen = this.generation;
		const abort = new AbortController();
		this.syncAbort = abort;
		this.transport.setTopics(id, this.wire(), abort.signal).then(
			() => {
				if (gen !== this.generation) return;
				this.syncing = false;
				if (this.owesResumed) {
					this.owesResumed = false;
					for (const l of [...this.resumedListeners]) l();
				}
				if (this.owesReconnected) {
					this.owesReconnected = false;
					for (const l of [...this.reconnectedListeners]) l();
				}
				if (this.dirty) {
					this.dirty = false;
					this.sync();
				}
			},
			(error: unknown) => {
				if (gen !== this.generation) return;
				this.syncing = false;
				this.syncFailed(error);
			},
		);
	}

	private syncFailed(error: unknown): void {
		if (isUnauthorized(error)) {
			this.signedOut();
			return;
		}
		const code = (error as { data?: { code?: string } } | undefined)?.data
			?.code;
		if (code === "TOO_MANY_REQUESTS") {
			// Keep the stream; try the same set again shortly.
			this.dirty = false;
			this.syncTimer = this.setTimer(() => {
				this.syncTimer = null;
				this.sync();
			}, RATE_RETRY_MS);
			return;
		}
		if (code === "BAD_REQUEST" || code === "FORBIDDEN") {
			// A set the server will never take: redialing cannot fix it.
			console.error("[live] the server refused the topic set", error);
			return;
		}
		// The stream is gone (NOT_FOUND) or the call never arrived: start over.
		this.down(error);
	}
}

// ---------------------------------------------------------------------------
// The tab's hub
// ---------------------------------------------------------------------------

/** The structural part of the tRPC client the hub needs. */
export interface LiveClient {
	live: {
		stream: {
			subscribe(
				input: undefined,
				opts: {
					onData(frame: StreamFrame): void;
					onConnectionStateChange?(s: {
						state: string;
						error: unknown | null;
					}): void;
					onError?(error: unknown): void;
				},
			): { unsubscribe(): void };
		};
		subscribe: {
			mutate(
				input: { streamId: string; topics: WireTopic[] },
				opts?: { signal?: AbortSignal },
			): Promise<unknown>;
		};
	};
}

export function trpcTransport(client: LiveClient): HubTransport {
	return {
		open: (h) => {
			const sub = client.live.stream.subscribe(undefined, {
				onData: (frame) => h.onFrame(frame),
				// tRPC's own redial is replaced by the hub's (jittered, cursor-aware):
				// a connection that comes back is a NEW stream with a new id.
				onConnectionStateChange: (s) => {
					if (s.state === "connecting" && s.error) h.onDown(s.error);
				},
				onError: (error) => h.onDown(error),
			});
			return { close: () => sub.unsubscribe() };
		},
		setTopics: (streamId, topics, signal) =>
			client.live.subscribe.mutate({ streamId, topics }, { signal }),
	};
}

const hubs = new WeakMap<object, LiveHub>();

/** The one hub of this tab's client. */
export function getLiveHub(client: LiveClient): LiveHub {
	let hub = hubs.get(client);
	if (!hub) {
		hub = new LiveHub(trpcTransport(client), {
			onUnauthorized: onStreamUnauthorized,
			onServerBack,
		});
		hubs.set(client, hub);
		// The server render has no page to follow.
		if (typeof window !== "undefined") followPage(hub, browserPage());
	}
	return hub;
}
