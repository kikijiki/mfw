import {
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useRef,
} from "react";
import { LEAD_MIN, splitKey } from "./split";
import type { SplitDrag } from "./splitDrag";
import { pressDivider } from "./splitPress";
import type { DeskLayout } from "./useDeskLayout";

export const SPLITTER_LABEL = "Resize the conversation and the screen";

/** The width in words, for assistive tech: a number in the host's sentence. */
const widthWords = (px: number) => `Conversation ${px} pixels wide`;

/**
 * The divider between the lead's side and the lead's screen: a quiet line in
 * the gap that can be dragged, or moved with the keys (a `separator` with a
 * value). It sits in the desk's grid and takes no room of its own.
 *
 * A drag renders nothing in React: each frame writes one CSS variable on the
 * desk's grid and the divider's own value (`splitPress.ts`, `splitDrag.ts`).
 * React hears of it when the first change takes leaning in off, and once at the
 * end. The drag ends with the release, a cancel or a lost capture, and also
 * when the window changes width, loses the focus or is hidden.
 *
 * Where the window has no room to move it, it is disabled: not drawn, not a
 * tab stop, and the layout is the stylesheet's own.
 */
export function Splitter({
	layout,
	controls,
}: {
	layout: Pick<DeskLayout, "phone" | "lean" | "split">;
	/** The id of the pane whose width this is. */
	controls: string;
}) {
	const { phone, lean, split } = layout;
	const drag = useRef<{ run: SplitDrag; pointer: number } | null>(null);
	// The drag outlives renders, so it reads the newest actions, not those of the render it began in.
	const latest = useRef(split);
	latest.current = split;

	// A drag whose divider goes away (the window became a phone's) still ends.
	useEffect(() => () => drag.current?.run.end(), []);
	useEffect(() => {
		if (phone || !split.enabled) drag.current?.run.end();
	}, [phone, split.enabled]);

	if (phone) return null;
	const shown = lean ? LEAD_MIN : split.sitting;

	const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
		if (!split.enabled || e.button !== 0 || !e.isPrimary || drag.current)
			return;
		const handle = e.currentTarget;
		const root = handle.closest<HTMLElement>(".dk-desk");
		const grid = root?.querySelector<HTMLElement>(".dk-desk__main");
		const pane = document.getElementById(controls);
		if (!root || !grid || !pane) return;
		const run = pressDivider({
			pointer: e,
			handle,
			root,
			grid,
			// One read, before anything is written.
			startWidth: Math.round(pane.getBoundingClientRect().width),
			windowWidth: () => window.innerWidth,
			requestFrame: (f) => requestAnimationFrame(f),
			cancelFrame: (id) => cancelAnimationFrame(id),
			win: window,
			doc: document,
			split: () => latest.current,
			valueText: widthWords,
			done: () => {
				drag.current = null;
			},
		});
		drag.current = { run, pointer: e.pointerId };
	};

	const mine = (e: PointerEvent) => drag.current?.pointer === e.pointerId;
	const onPointerMove = (e: PointerEvent) => {
		if (mine(e)) drag.current?.run.move(e.clientX);
	};
	// Up, cancel and a lost capture all keep the width that is on screen.
	const onPointerEnd = (e: PointerEvent) => {
		if (mine(e)) drag.current?.run.end();
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (!split.enabled || drag.current) return;
		const move = splitKey(e, shown, split);
		if (!move) return;
		e.preventDefault();
		// Now it is the keyboard's: the focus bar shows.
		delete (e.currentTarget as HTMLElement).dataset.pointer;
		if (move.kind === "reset") split.reset();
		// A key that changes nothing (Left at the narrowest) leaves leaning in as it is.
		else if (move.px !== shown) split.resizeTo(move.px);
	};

	const on = split.enabled;
	return (
		// biome-ignore lint/a11y/useSemanticElements: an <hr> cannot be focused, dragged or hold a value
		<div
			className="dk-split"
			role="separator"
			aria-orientation="vertical"
			aria-label={SPLITTER_LABEL}
			aria-controls={controls}
			tabIndex={on ? 0 : undefined}
			aria-disabled={on ? undefined : true}
			aria-valuemin={on ? split.min : undefined}
			aria-valuemax={on ? split.max : undefined}
			aria-valuenow={on ? shown : undefined}
			aria-valuetext={on ? widthWords(shown) : undefined}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={onPointerEnd}
			onPointerCancel={onPointerEnd}
			onLostPointerCapture={onPointerEnd}
			onKeyDown={onKeyDown}
			onBlur={(e) => delete e.currentTarget.dataset.pointer}
			onDoubleClick={() => {
				if (split.enabled) split.reset();
			}}
		/>
	);
}
