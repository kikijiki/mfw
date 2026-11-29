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
const FOLLOW_SLACK_PX = 32;

export interface Metrics {
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
}

export function atBottom(m: Metrics, slack = FOLLOW_SLACK_PX): boolean {
	return m.scrollHeight - m.scrollTop - m.clientHeight <= slack;
}

/** Where to put the view after the content changed: the end while following, nowhere (null) otherwise. */
function followTarget(following: boolean, m: Metrics): number | null {
	return following ? m.scrollHeight - m.clientHeight : null;
}

/**
 * The line the owner is reading, as the item at the top of the view and how far
 * into it the view starts. After older items are added above, or rows above
 * are measured, scrolling to `anchorTop(newOffset, delta)` keeps it in place.
 */
interface Anchor {
	key: string | number;
	/** `scrollTop` minus the item's offset at the time. */
	delta: number;
	/** The item's height then: a change of width rewraps it, and the reader stays as far through it. */
	height: number;
}

function anchorAt(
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
	const from = offsets[i] ?? 0;
	return key === undefined
		? null
		: {
				key,
				delta: scrollTop - from,
				height: (offsets[i + 1] ?? from) - from,
			};
}

/**
 * Where a long list's view goes, held apart from the component so the whole
 * rule runs in a test. The list reports what happens (asked to follow, the
 * reader scrolled, the content changed, a jump) and this alone writes
 * `scrollTop`.
 */
export class FollowPin {
	/** At the end RIGHT NOW: set by every scroll event, so rows measured after the reader scrolled up can never snap them back. */
	private atEnd = true;
	/** The line being read, while not at the end. */
	private anchor: Anchor | null = null;
	private keys: readonly (string | number)[] = [];
	private offsets: ArrayLike<number> = [0];

	get following(): boolean {
		return this.atEnd;
	}

	/** Asked to follow: to the end, once. */
	pin(el: Metrics): void {
		el.scrollTop = el.scrollHeight;
		this.atEnd = true;
	}

	/** A scroll event. The anchor is kept current so a later change above it can be undone. */
	scrolled(el: Metrics): void {
		this.atEnd = atBottom(el);
		this.readAnchor(el);
	}

	/** The content or a measured height changed. The view moves by itself only while at the end; otherwise it stays on the line being read. */
	content(
		el: Metrics,
		follow: boolean,
		keys: readonly (string | number)[],
		offsets: ArrayLike<number>,
	): void {
		this.keys = keys;
		this.offsets = offsets;
		const target = followTarget(follow && this.atEnd, el);
		if (target !== null) el.scrollTop = target;
		else if (this.anchor) {
			const top = anchorTop(this.anchor, keys, offsets);
			if (top !== null && Math.abs(el.scrollTop - top) > 1) el.scrollTop = top;
		}
		this.readAnchor(el);
	}

	/** The owner asked for a place (a search hit). */
	jumpTo(el: Metrics, top: number): void {
		el.scrollTop = top;
		this.atEnd = atBottom(el);
		this.readAnchor(el);
	}

	/** The owner asked for the newest line. Said now, not when the scroll event arrives a frame later: a redraw in between must not put the old line back. */
	jumpToEnd(el: Metrics): void {
		this.atEnd = true;
		this.anchor = null;
		el.scrollTop = el.scrollHeight;
	}

	private readAnchor(el: Metrics): void {
		this.anchor = this.atEnd
			? null
			: anchorAt(this.keys, this.offsets, el.scrollTop);
	}
}

/** The `scrollTop` that keeps the anchor where it was, or null when it is gone. */
function anchorTop(
	anchor: Anchor,
	keys: readonly (string | number)[],
	offsets: ArrayLike<number>,
): number | null {
	const i = keys.indexOf(anchor.key);
	if (i < 0) return null;
	const from = offsets[i] ?? 0;
	const height = (offsets[i + 1] ?? from) - from;
	const { delta } = anchor;
	// Inside the item and the item rewrapped: the same share of it is above the view.
	const through =
		delta > 0 && delta < anchor.height && height > 0 && height !== anchor.height
			? (delta * height) / anchor.height
			: delta;
	return from + through;
}
