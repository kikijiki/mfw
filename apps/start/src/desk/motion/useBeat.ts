import { useCallback, useEffect, useRef, useState } from "react";
import { BEAT_WINDOW_MS, createBeatBatcher } from "./beat";
import { subscribeHidden } from "./visibility";

export interface Beats {
	/** Per key, a counter that rises by one for each beat that fired. Pass it as `beat` to a `Ripple`. */
	beats: Readonly<Record<string, number>>;
	/** Feed every real live event here, as it arrives. */
	emit: (key: string) => void;
}

/**
 * Batches live events into beats: a key animates at most once per 800 ms, and
 * a hidden tab holds beats and shows one catch-up beat per key on return. The
 * consumer renders from `beats[key]`, so React work is one state update per
 * beat, not per event.
 */
export function useBeat(windowMs: number = BEAT_WINDOW_MS): Beats {
	const [beats, setBeats] = useState<Record<string, number>>({});
	const batcher = useRef<ReturnType<typeof createBeatBatcher> | null>(null);

	useEffect(() => {
		const b = createBeatBatcher(
			(key) => setBeats((prev) => ({ ...prev, [key]: (prev[key] ?? 0) + 1 })),
			windowMs,
		);
		batcher.current = b;
		const off = subscribeHidden((hidden) => (hidden ? b.pause() : b.resume()));
		if (typeof document !== "undefined" && document.hidden) b.pause();
		return () => {
			off();
			b.dispose();
			batcher.current = null;
		};
	}, [windowMs]);

	const emit = useCallback((key: string) => batcher.current?.push(key), []);
	return { beats, emit };
}
