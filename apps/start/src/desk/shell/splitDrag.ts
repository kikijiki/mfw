/**
 * One drag of the divider, without a DOM or React, so its promises are tested
 * directly: pointer moves are gathered into one write per frame, nothing is
 * announced until the width really changes, and the end uses the last position.
 */

import { clampLeadWidth, type SplitLimits } from "./split";

export interface SplitDragOptions {
	/** The pointer's x when it went down. */
	startX: number;
	/** The conversation's width then, as drawn. */
	startWidth: number;
	/** Read each frame: the window can change under a drag. */
	limits: () => SplitLimits;
	requestFrame: (run: () => void) => number;
	cancelFrame: (id: number) => void;
	/** Once, before the first width that differs from where the drag began. */
	onFirstChange: () => void;
	/** Draw this width. At most once per frame, and only when it differs. */
	apply: (px: number) => void;
	/** Once. The width to keep, or `null` when the drag never changed anything. */
	onEnd: (px: number | null) => void;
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

	const flush = () => {
		frame = null;
		const px = clampLeadWidth(o.startWidth + x - o.startX, o.limits());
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
				flush();
			}
			o.onEnd(changed ? drawn : null);
		},
	};
}
