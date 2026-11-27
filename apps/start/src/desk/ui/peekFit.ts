/** Room kept between a peek and an edge. */
const PEEK_MARGIN = 12;
/** A peek's width (`.dk-peek`): a pane narrower than this cannot hold one. */
const PEEK_WIDTH = 290;

/**
 * The padding, from the window's edges, of the box a peek is placed in: side
 * to side the pane it belongs to, top to bottom the whole window. A pane is
 * shorter than the window, and a peek kept inside it top to bottom has often
 * no side of its card with room, so it would run off the screen.
 */
export function peekPadding(
	pane: { left: number; right: number } | null,
	view: { width: number; height: number },
): { top: number; right: number; bottom: number; left: number } {
	const left = Math.max(PEEK_MARGIN, (pane?.left ?? 0) + PEEK_MARGIN);
	const right = Math.max(
		PEEK_MARGIN,
		view.width - (pane?.right ?? view.width) + PEEK_MARGIN,
	);
	const holds = view.width - left - right >= PEEK_WIDTH;
	return {
		top: PEEK_MARGIN,
		right: holds ? right : PEEK_MARGIN,
		bottom: PEEK_MARGIN,
		left: holds ? left : PEEK_MARGIN,
	};
}
