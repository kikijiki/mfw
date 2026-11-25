/**
 * Beat batching. A beat is "one real agent event, shown once". Live events can
 * arrive in bursts; a key (a task, a run) animates at most once per window
 * (800 ms). The first event fires at once; events inside the window collapse
 * into ONE trailing beat at the end of it. While paused (tab hidden) nothing
 * fires, and resuming fires a single catch-up beat per key that had events.
 */

export const BEAT_WINDOW_MS = 800;

export interface BeatClock {
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => unknown;
	clearTimeout: (handle: unknown) => void;
}

export interface BeatBatcher {
	/** Records one real event for `key`. */
	push: (key: string) => void;
	/** Holds every beat (the tab is hidden). */
	pause: () => void;
	/** Fires one catch-up beat per key that had events while paused. */
	resume: () => void;
	/** Drops timers and pending beats (unmount). */
	dispose: () => void;
}

export function createBeatBatcher(
	onBeat: (key: string) => void,
	windowMs: number = BEAT_WINDOW_MS,
	clock: BeatClock = {
		now: () => Date.now(),
		setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
		clearTimeout: (h) => globalThis.clearTimeout(h as number),
	},
): BeatBatcher {
	const lastFired = new Map<string, number>();
	const timers = new Map<string, unknown>();
	const held = new Set<string>();
	let paused = false;

	const fire = (key: string) => {
		lastFired.set(key, clock.now());
		onBeat(key);
	};

	return {
		push(key) {
			if (paused) {
				held.add(key);
				return;
			}
			if (timers.has(key)) return; // a trailing beat is already booked
			const last = lastFired.get(key);
			const wait = last === undefined ? 0 : last + windowMs - clock.now();
			if (wait <= 0) {
				fire(key);
				return;
			}
			timers.set(
				key,
				clock.setTimeout(() => {
					timers.delete(key);
					if (paused) held.add(key);
					else fire(key);
				}, wait),
			);
		},
		pause() {
			paused = true;
		},
		resume() {
			if (!paused) return;
			paused = false;
			for (const key of [...held]) {
				held.delete(key);
				if (!timers.has(key)) fire(key);
			}
		},
		dispose() {
			for (const h of timers.values()) clock.clearTimeout(h);
			timers.clear();
			held.clear();
			lastFired.clear();
		},
	};
}

/** At most this many ripples play at once on a screen. */
export const MAX_RIPPLES = 6;

/** The shared budget of concurrent ripples. */
export class SlotBudget {
	private used = 0;
	constructor(readonly max: number = MAX_RIPPLES) {}
	acquire(): boolean {
		if (this.used >= this.max) return false;
		this.used += 1;
		return true;
	}
	release(): void {
		if (this.used > 0) this.used -= 1;
	}
	get inUse(): number {
		return this.used;
	}
}

export const rippleBudget = new SlotBudget();
