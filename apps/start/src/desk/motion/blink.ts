/**
 * The blink timer: a random 3 to 7 s gap, a 130 ms closed eye. A pure
 * scheduler over injected clock functions so a test can drive it: it holds
 * exactly one pending timer, and `stop()` leaves none.
 */

export const BLINK_MIN_MS = 3000;
export const BLINK_MAX_MS = 7000;
export const BLINK_HOLD_MS = 130;

export interface BlinkClock {
	setTimeout: (fn: () => void, ms: number) => unknown;
	clearTimeout: (handle: unknown) => void;
	random: () => number;
}

export interface BlinkTimer {
	start: () => void;
	stop: () => void;
	readonly running: boolean;
}

export function createBlinkTimer(
	onBlink: (closed: boolean) => void,
	clock: BlinkClock = {
		setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
		clearTimeout: (h) => globalThis.clearTimeout(h as number),
		random: Math.random,
	},
): BlinkTimer {
	let handle: unknown = null;
	let running = false;
	const gap = () =>
		BLINK_MIN_MS + clock.random() * (BLINK_MAX_MS - BLINK_MIN_MS);
	const schedule = () => {
		handle = clock.setTimeout(() => {
			onBlink(true);
			handle = clock.setTimeout(() => {
				onBlink(false);
				schedule();
			}, BLINK_HOLD_MS);
		}, gap());
	};
	return {
		start() {
			if (running) return;
			running = true;
			schedule();
		},
		stop() {
			if (!running) return;
			running = false;
			if (handle !== null) clock.clearTimeout(handle);
			handle = null;
			onBlink(false);
		},
		get running() {
			return running;
		},
	};
}

/**
 * Runs a blink timer only while the page is visible: stops it the moment the
 * tab is hidden and restarts it on return. `subscribe` is `subscribeHidden`.
 * Returns the disposer, which leaves no timer and no listener behind.
 */
export function blinkWhileVisible(
	onBlink: (closed: boolean) => void,
	env: {
		subscribe: (l: (hidden: boolean) => void) => () => void;
		isHidden: () => boolean;
		clock?: BlinkClock;
	},
): () => void {
	const timer = createBlinkTimer(onBlink, env.clock);
	const off = env.subscribe((hidden) =>
		hidden ? timer.stop() : timer.start(),
	);
	if (!env.isHidden()) timer.start();
	return () => {
		off();
		timer.stop();
	};
}
