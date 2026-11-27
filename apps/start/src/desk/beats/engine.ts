import type { Pulse } from "@mfw/daemon/lead/pulse";
import type { LiveEnvelope } from "../../lib/live";
import {
	type BeatBatcher,
	type BeatClock,
	createBeatBatcher,
} from "../motion/beat";
import { BeatMapper, type Reaction } from "../plan/beats";
import {
	PulseSeries,
	runKey,
	SERIES_BUCKET_MS,
	SERIES_BUCKETS,
	TOTAL_KEY,
	taskKey,
} from "./series";

/** Events from a clock this far ahead of ours are not "now" (matches the server's fold). */
const SKEW_MS = 60_000;
/** The most distinct cards that keep a ripple counter (the oldest is forgotten). */
const COUNTERS_MAX = 512;
/** An event older than this by the corrected clock is history (a reconnect's backlog): it is counted in its own bucket and never played as motion. */
const STALE_MS = 800;

type Listener = () => void;

/** Placeholder for a screen that draws no live beats (never attached to a channel: it stays still). */
export function createIdleEngine(): BeatEngine {
	return new BeatEngine({ project: "" });
}

/** Where the engine reports. All optional: a consumer takes what it draws. */
export interface EngineSinks {
	/** The plan's data may have changed (already batched by the engine). */
	refetch?: () => void;
}

export interface EngineOptions {
	project: string;
	windowMs?: number;
	clock?: BeatClock;
	/** The browser's clock; a test supplies its own. */
	now?: () => number;
}

/**
 * The desk's beat engine for ONE project (LEAD-PLAN 3.8). It is a plain class
 * with no React in it: the hook attaches it to the live channel's single
 * `onEnvelope` and components read it through `useSyncExternalStore`.
 *
 * What it promises:
 *  - nothing moves without an event: a ripple, a landing and a series cell
 *    each come from one host-recorded event the channel delivered;
 *  - a task ripples at most once per 800 ms, however many events arrived (the
 *    rest collapse into one trailing beat);
 *  - a hidden tab or an offline channel HOLDS every beat (the batchers are
 *    paused) and on return plays at most one catch-up beat per key;
 *  - memory is bounded: the series is a ring (`PulseSeries`) and the counters
 *    are capped.
 * It stores numbers and ids only: no event payload text is kept.
 */
export class BeatEngine {
	readonly series = new PulseSeries(SERIES_BUCKET_MS, SERIES_BUCKETS);
	sinks: EngineSinks = {};
	private readonly mapper = new BeatMapper();
	private readonly beatCount = new Map<string, number>();
	private readonly landCount = new Map<string, number>();
	private readonly nodeBatch: BeatBatcher;
	private readonly landBatch: BeatBatcher;
	private readonly seriesBatch: BeatBatcher;
	private readonly listeners = new Map<string, Set<Listener>>();
	/** Published when something that is not one key changes (online, offset). */
	private readonly allListeners = new Set<Listener>();
	private offset = 0;
	private online = true;
	private hidden = false;
	private frozenAt: number | null = null;
	private refetchTimer: unknown = null;
	private status = 0;
	private readonly nowFn: () => number;
	private readonly clock: BeatClock;

	constructor(readonly opts: EngineOptions) {
		this.nowFn = opts.now ?? (() => Date.now());
		this.clock = opts.clock ?? {
			now: () => this.nowFn(),
			setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
			clearTimeout: (h) => globalThis.clearTimeout(h as number),
		};
		this.nodeBatch = createBeatBatcher(
			(id) => this.bumpCounter(this.beatCount, id, `beat:${id}`),
			opts.windowMs,
			this.clock,
		);
		this.landBatch = createBeatBatcher(
			(id) => this.bumpCounter(this.landCount, id, `land:${id}`),
			opts.windowMs,
			this.clock,
		);
		// A series change reaches its readers at most once per window per key, so a burst is one repaint.
		this.seriesBatch = createBeatBatcher(
			(key) => this.emit(key),
			opts.windowMs,
			this.clock,
		);
	}

	// --- time: the browser's clock corrected to the daemon's, frozen when the channel is down ---

	/** "Now" for the activity strips: the daemon's clock, and the last moment we heard from it when offline. */
	now(): number {
		return this.frozenAt ?? this.nowFn() + this.offset;
	}

	endSlot(): number {
		return this.series.slotOf(this.now());
	}

	// --- the channel ---

	attach(onEnvelope: (l: (e: LiveEnvelope) => void) => () => void): () => void {
		const off = onEnvelope((env) => this.handle(env));
		return () => {
			off();
			this.reset();
		};
	}

	handle({ project, event }: LiveEnvelope): void {
		if (project !== this.opts.project) return;
		this.react(this.mapper.react(event), event.ts);
	}

	/** Applies one reaction. Exposed so a test can drive the table without a channel. */
	react(r: Reaction, ts: number): void {
		if (r.counted && this.fresh(ts)) {
			this.series.record(TOTAL_KEY, ts);
			if (r.run) this.series.record(runKey(r.run), ts);
			if (r.task) this.series.record(taskKey(r.task), ts);
			this.seriesBatch.push(TOTAL_KEY);
			if (r.run) this.seriesBatch.push(runKey(r.run));
			if (r.task) this.seriesBatch.push(taskKey(r.task));
		}
		// Old news is counted above, never played: no ripple, no landing ring.
		const stale = Number.isFinite(ts) && ts < this.now() - STALE_MS;
		if (r.beat && !stale) this.nodeBatch.push(r.beat);
		if (r.land && !stale) this.landBatch.push(r.land);
		if (r.refetch && this.refetchTimer === null)
			this.refetchTimer = this.clock.setTimeout(() => {
				this.refetchTimer = null;
				this.sinks.refetch?.();
			}, 300);
	}

	/** Is the event's time believable as "now" (not hours or days off)? Past events still count in their own bucket. */
	private fresh(ts: number): boolean {
		return Number.isFinite(ts) && ts - this.now() <= SKEW_MS;
	}

	/** The server's read of the last window: corrects our clock and fills the cells. */
	seed(p: Pulse): void {
		this.offset = p.now - this.nowFn();
		for (const k of this.series.seed(p)) this.emit(k);
		this.emitAll();
	}

	// --- freezing ---

	setOnline(online: boolean): void {
		if (online === this.online) return;
		this.online = online;
		this.frozenAt = online ? null : this.now();
		this.syncPause();
		this.emitAll();
	}

	setHidden(hidden: boolean): void {
		if (hidden === this.hidden) return;
		this.hidden = hidden;
		this.syncPause();
	}

	get isFrozen(): boolean {
		return !this.online;
	}

	private syncPause(): void {
		const hold = this.hidden || !this.online;
		for (const b of [this.nodeBatch, this.landBatch, this.seriesBatch]) {
			if (hold) b.pause();
			else b.resume();
		}
	}

	// --- reading, for useSyncExternalStore ---

	beatOf(id: string): number {
		return this.beatCount.get(id) ?? 0;
	}

	landOf(id: string): number {
		return this.landCount.get(id) ?? 0;
	}

	/** Changes whenever online-ness or the clock offset does. */
	statusVersion(): number {
		return this.status;
	}

	counts(key: string, endSlot: number = this.endSlot()): number[] {
		return this.series.counts(key, endSlot);
	}

	subscribe(key: string, fn: Listener): () => void {
		let set = this.listeners.get(key);
		if (!set) {
			set = new Set();
			this.listeners.set(key, set);
		}
		set.add(fn);
		return () => {
			set.delete(fn);
			if (set.size === 0) this.listeners.delete(key);
		};
	}

	subscribeAll(fn: Listener): () => void {
		this.allListeners.add(fn);
		return () => this.allListeners.delete(fn);
	}

	// --- plumbing ---

	private bumpCounter(
		m: Map<string, number>,
		id: string,
		listenKey: string,
	): void {
		const n = (m.get(id) ?? 0) + 1;
		m.delete(id);
		m.set(id, n);
		while (m.size > COUNTERS_MAX) {
			const oldest = m.keys().next().value;
			if (oldest === undefined) break;
			m.delete(oldest);
		}
		this.emit(listenKey);
	}

	private emit(key: string): void {
		const set = this.listeners.get(key);
		if (set) for (const fn of [...set]) fn();
	}

	private emitAll(): void {
		this.status += 1;
		for (const fn of [...this.allListeners]) fn();
		for (const set of [...this.listeners.values()])
			for (const fn of [...set]) fn();
	}

	/** Drops timers and everything held (the channel detached). */
	reset(): void {
		this.nodeBatch.dispose();
		this.landBatch.dispose();
		this.seriesBatch.dispose();
		if (this.refetchTimer !== null) this.clock.clearTimeout(this.refetchTimer);
		this.refetchTimer = null;
	}
}
