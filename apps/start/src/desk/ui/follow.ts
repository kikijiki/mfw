/**
 * When a scrolling list may move the owner's view by itself. One rule: only
 * when they are already at the bottom. Everything else (rows being measured,
 * older lines being added above, new lines arriving while they read upward)
 * leaves what they are looking at where it is.
 *
 * Pure, so the rule is tested without a browser; `VirtualList` and the
 * conversation apply it, and the real-browser check proves the two agree.
 */

/** Within this many pixels of the end still counts as "at the bottom". */
export const FOLLOW_SLACK_PX = 32;

export interface Metrics {
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
}

export function atBottom(m: Metrics, slack = FOLLOW_SLACK_PX): boolean {
	return m.scrollHeight - m.scrollTop - m.clientHeight <= slack;
}

/** Where to put the view after the content changed: the end while following, nowhere (null) otherwise. */
export function followTarget(following: boolean, m: Metrics): number | null {
	return following ? m.scrollHeight - m.clientHeight : null;
}

/**
 * The line the owner is reading, as the item at the top of the view and how far
 * into it the view starts. After older items are added above, or rows above
 * are measured, scrolling to `anchorTop(newOffset, delta)` keeps it in place.
 */
export interface Anchor {
	key: string | number;
	/** `scrollTop` minus the item's offset at the time. */
	delta: number;
}

export function anchorAt(
	keys: readonly (string | number)[],
	offsets: ArrayLike<number>,
	scrollTop: number,
): Anchor | null {
	if (keys.length === 0) return null;
	let lo = 0;
	let hi = keys.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if ((offsets[mid + 1] ?? 0) <= scrollTop) lo = mid + 1;
		else hi = mid;
	}
	const i = Math.min(lo, keys.length - 1);
	const key = keys[i];
	return key === undefined
		? null
		: { key, delta: scrollTop - (offsets[i] ?? 0) };
}

/** The `scrollTop` that keeps the anchor where it was, or null when it is gone. */
export function anchorTop(
	anchor: Anchor,
	keys: readonly (string | number)[],
	offsets: ArrayLike<number>,
): number | null {
	const i = keys.indexOf(anchor.key);
	return i < 0 ? null : (offsets[i] ?? 0) + anchor.delta;
}
