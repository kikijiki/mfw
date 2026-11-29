/**
 * "The owner is dragging the divider." While that is so, what is expensive to
 * lay out again (the plan's route) holds still and fits once at the end, and
 * what floats over the panes (a peek) closes. A signal, not React state: the
 * shell must not render for it.
 */

type Listener = () => void;

let active = false;
const starts = new Set<Listener>();
const ends = new Set<Listener>();

export function isResizing(): boolean {
	return active;
}

export function beginResizing(): void {
	if (active) return;
	active = true;
	for (const run of [...starts]) run();
}

export function endResizing(): void {
	if (!active) return;
	active = false;
	for (const run of [...ends]) run();
}

const on =
	(set: Set<Listener>) =>
	(run: Listener): (() => void) => {
		set.add(run);
		return () => void set.delete(run);
	};

/** Each returns its own way to stop listening. */
export const onResizeStart = on(starts);
export const onResizeEnd = on(ends);

/** What floats over the panes (a peek) closes when a drag starts: what it is anchored to is about to move. An effect: returns its own cleanup. */
export function closeWhenResizeStarts(
	open: boolean,
	close: () => void,
): (() => void) | undefined {
	return open ? onResizeStart(close) : undefined;
}

/** For what is expensive to fit again (the plan's route): `measure` reads only while nobody is dragging, and the end of a drag reads once. */
export function holdWhileResizing(read: () => void): {
	measure: () => void;
	stop: () => void;
} {
	return {
		measure: () => {
			if (!active) read();
		},
		stop: onResizeEnd(read),
	};
}
