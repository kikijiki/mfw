import { useSyncExternalStore } from "react";

/**
 * The clock behind "3h ago". The tick is a clock, not a poll: one app-wide interval, alive only
 * while a `<RelativeTime>` is mounted and paused while the tab is hidden, that
 * re-renders text derived from `now`.
 */

const TICK_MS = 30_000;

class Clock {
	private listeners = new Set<() => void>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private now = Date.now();

	subscribe = (fn: () => void): (() => void) => {
		this.listeners.add(fn);
		this.start();
		return () => {
			this.listeners.delete(fn);
			if (this.listeners.size === 0) this.stop();
		};
	};

	getSnapshot = (): number => this.now;
	/** SSR renders one fixed instant; the client corrects on hydration. */
	getServerSnapshot = (): number => 0;

	private start(): void {
		if (this.timer !== null || typeof window === "undefined") return;
		this.timer = setInterval(() => {
			// Skip hidden tabs; the next visible tick catches up.
			if (document.visibilityState === "hidden") return;
			this.now = Date.now();
			for (const fn of this.listeners) fn();
		}, TICK_MS);
	}

	private stop(): void {
		if (this.timer === null) return;
		clearInterval(this.timer);
		this.timer = null;
	}
}

const clock = new Clock();

export function useNow(): number {
	const now = useSyncExternalStore(
		clock.subscribe,
		clock.getSnapshot,
		clock.getServerSnapshot,
	);
	// `0` is the SSR sentinel: before hydration there is no meaningful clock.
	return now === 0 ? Date.now() : now;
}
