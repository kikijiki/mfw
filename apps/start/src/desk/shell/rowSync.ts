/**
 * How the screen's tab row follows its width without React drawing it every
 * frame. Every tab is in the page; which ones show is written straight onto the
 * elements (`hidden`), in the same frame the width was read. React is told only
 * when the SET of shown tabs changes, because More's menu is its to draw, and
 * not at all while the divider is being dragged: once, when the drag is over.
 */

import type { TabFit } from "./tabFit";

type Hideable = { hidden: boolean } | null | undefined;

/** `fit` null: every tab, no More (the phone's scrolling row, or nothing measured yet). */
export function paintRow(
	tabs: readonly Hideable[],
	more: Hideable,
	fit: TabFit | null,
): void {
	const over = new Set(fit?.overflow);
	tabs.forEach((el, i) => {
		if (el && el.hidden !== over.has(i)) el.hidden = over.has(i);
	});
	if (more) more.hidden = over.size === 0;
}

/** Which set of tabs this is; two readings with the same key look the same. */
function setKey(fit: TabFit | null): string {
	return fit === null ? "every" : fit.overflow.join(",");
}

interface RowSync {
	/** The widths were read again. */
	measured(): void;
	/** A drag is over. */
	settled(): void;
	/** React drew the row for this fit. */
	rendered(fit: TabFit | null): void;
}

export function createRowSync(o: {
	/** The fit for the newest reading. */
	current: () => TabFit | null;
	paint: (fit: TabFit | null) => void;
	/** Ask React to draw again. */
	commit: () => void;
	resizing: () => boolean;
}): RowSync {
	let drawn: string | null = null;
	const tell = (fit: TabFit | null) => {
		const key = setKey(fit);
		if (key === drawn) return;
		drawn = key;
		o.commit();
	};
	return {
		measured() {
			const fit = o.current();
			o.paint(fit);
			if (!o.resizing()) tell(fit);
		},
		settled() {
			tell(o.current());
		},
		rendered(fit) {
			drawn = setKey(fit);
		},
	};
}
