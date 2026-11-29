/** Room kept between a peek and an edge. */
const PEEK_MARGIN = 12;
/** A peek's width (`.dk-peek`): a pane narrower than this cannot hold one. */
const PEEK_WIDTH = 290;

/** Less height than this between the window's top and a floor is no place to hold a peek: the window is used. */
const PEEK_MIN_HEIGHT = 320;

/**
 * The padding, from the window's edges, of the box a peek is placed in: side
 * to side the pane it belongs to; at the bottom, the lead's screen (`floor`,
 * its bottom edge), less the same margin; at the top the window, NOT the pane.
 * A pane is much shorter than the window, and a peek kept under its top has
 * often no side of its card with room, so it would run off the screen.
 */
export function peekPadding(
	pane: { left: number; right: number } | null,
	view: { width: number; height: number },
	floor: number | null = null,
): { top: number; right: number; bottom: number; left: number } {
	const under =
		floor !== null && floor - 2 * PEEK_MARGIN >= PEEK_MIN_HEIGHT
			? Math.max(0, view.height - floor)
			: 0;
	const left = Math.max(PEEK_MARGIN, (pane?.left ?? 0) + PEEK_MARGIN);
	const right = Math.max(
		PEEK_MARGIN,
		view.width - (pane?.right ?? view.width) + PEEK_MARGIN,
	);
	const holds = view.width - left - right >= PEEK_WIDTH;
	return {
		top: PEEK_MARGIN,
		right: holds ? right : PEEK_MARGIN,
		bottom: under + PEEK_MARGIN,
		left: holds ? left : PEEK_MARGIN,
	};
}
