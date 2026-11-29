/**
 * One drag of the divider, without a DOM or React, so its promises are tested
 * directly: pointer moves are gathered into one write per frame, nothing is
 * announced until the width really changes, and the end uses the last position.
 */

import { clampLeadWidth, splitLimits } from "./split";

/** A width and the window it was drawn in, which is the window it is a share of. */
interface KeptWidth {
	px: number;
	windowWidth: number;
}

export interface SplitDragOptions {
	/** The pointer's x when it went down. */
	startX: number;
	/** The conversation's width then, as drawn. */
	startWidth: number;
	/** Read each frame: the window can change under a drag. */
	windowWidth: () => number;
	requestFrame: (run: () => void) => number;
	cancelFrame: (id: number) => void;
	/** Once, before the first width that differs from where the drag began. */
	onFirstChange: () => void;
	/** Draw this width. At most once per frame, and only when it differs. */
	apply: (px: number) => void;
	/** Once. The width to keep, or `null` when the drag never changed anything. */
	onEnd: (kept: KeptWidth | null) => void;
}

export interface SplitDrag {
	move: (x: number) => void;
	end: () => void;
}

export function startSplitDrag(o: SplitDragOptions): SplitDrag {
	let x = o.startX;
	let frame: number | null = null;
	let drawn = o.startWidth;
	let changed = false;
	let over = false;
	/** The window of the last drawn frame. */
	let drawnIn = o.windowWidth();

	const flush = () => {
		frame = null;
		const windowWidth = o.windowWidth();
		const px = clampLeadWidth(
			o.startWidth + x - o.startX,
			splitLimits(windowWidth),
		);
		drawnIn = windowWidth;
		if (px === drawn) return;
		if (!changed) {
			changed = true;
			o.onFirstChange();
		}
		drawn = px;
		o.apply(px);
	};

	return {
		move(next) {
			if (over) return;
			x = next;
			frame ??= o.requestFrame(flush);
		},
		end() {
			if (over) return;
			over = true;
			if (frame !== null) {
				o.cancelFrame(frame);
				frame = null;
				// In another window than the last frame's, the pending move was never drawn: dividing it by either width would keep something the owner never saw.
				if (o.windowWidth() === drawnIn) flush();
			}
			o.onEnd(
				changed
					? {
							px: clampLeadWidth(drawn, splitLimits(drawnIn)),
							windowWidth: drawnIn,
						}
					: null,
			);
		},
	};
}
