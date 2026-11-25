/**
 * Hold to approve: the gesture for an answer that spends, reaches out or runs
 * something (the prototype's meeting mode). Pure: the clock and the timer are
 * passed in, so the whole interaction is tested without a browser.
 *
 * The rules:
 *  - a pointer press (mouse, touch or pen), or Enter or Space held down,
 *    starts a hold; it completes once, after `HOLD_MS`;
 *  - letting go early cancels it and offers the other way: "Confirm", a plain
 *    button, because a gesture is never the only way in;
 *  - a repeated key event (the key held down) is not a new press;
 *  - after it completes, nothing fires again until `reset`.
 */

export const HOLD_MS = 700;

export type HoldPhase = "idle" | "holding" | "done" | "hint";

export interface HoldState {
	phase: HoldPhase;
	/** What started the hold, while it is on. */
	by: "pointer" | "key" | null;
}

export interface HoldDeps {
	onChange: (state: HoldState) => void;
	onComplete: () => void;
	/** Start a timer; returns its cancel. */
	schedule: (ms: number, fn: () => void) => () => void;
	durationMs?: number;
}

export interface Hold {
	state: () => HoldState;
	pointerDown: () => void;
	/** Released, left the button or was cancelled: all end a pointer hold. */
	pointerEnd: () => void;
	keyDown: (key: string, repeat: boolean) => void;
	keyUp: (key: string) => void;
	/** Activated without a press or a held key (a screen reader's click): offer the plain confirm. */
	hint: () => void;
	/** The non-hold way: finish at once. */
	confirm: () => void;
	reset: () => void;
	dispose: () => void;
}

export const isHoldKey = (key: string) => key === "Enter" || key === " ";

export function createHold(deps: HoldDeps): Hold {
	let state: HoldState = { phase: "idle", by: null };
	let cancel: (() => void) | null = null;
	const set = (next: HoldState) => {
		state = next;
		deps.onChange(next);
	};
	const stopTimer = () => {
		cancel?.();
		cancel = null;
	};
	const complete = () => {
		stopTimer();
		if (state.phase === "done") return;
		set({ phase: "done", by: null });
		deps.onComplete();
	};
	const start = (by: "pointer" | "key") => {
		if (state.phase === "done" || state.phase === "holding") return;
		set({ phase: "holding", by });
		cancel = deps.schedule(deps.durationMs ?? HOLD_MS, complete);
	};
	const end = (by: "pointer" | "key") => {
		if (state.phase !== "holding" || state.by !== by) return;
		stopTimer();
		set({ phase: "hint", by: null });
	};
	return {
		state: () => state,
		pointerDown: () => start("pointer"),
		pointerEnd: () => end("pointer"),
		keyDown: (key, repeat) => {
			if (isHoldKey(key) && !repeat) start("key");
		},
		keyUp: (key) => {
			if (isHoldKey(key)) end("key");
		},
		hint: () => {
			if (state.phase === "idle") set({ phase: "hint", by: null });
		},
		confirm: complete,
		reset: () => {
			stopTimer();
			set({ phase: "idle", by: null });
		},
		dispose: stopTimer,
	};
}
