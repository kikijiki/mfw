/**
 * The arithmetic of the screen's tab row, pure so it is tested without a
 * browser: which tabs fit, where the arrow keys go, and how far the phone's
 * scrolling row must move to show the selected tab. `ScreenTabRow.tsx` does the
 * measuring.
 */

/** The space between tabs, and between the last one and More; `.dk-tabs` draws the same. */
const TAB_GAP = 3;

export interface TabFit {
	/** Indexes of the tabs in the row, in the order they are drawn. */
	shown: number[];
	/** Indexes of the tabs in More, in their own order. */
	overflow: number[];
}

/**
 * Every tab, if they all fit. Otherwise the LAST ones go into More: the row
 * keeps the longest run from the start that fits beside More. A selected tab
 * (`active`, -1 for none) is never hidden: when it would overflow it takes the
 * last visible place, displacing as many tabs as it needs.
 */
export function fitTabs({
	widths,
	moreWidth,
	gap,
	available,
	active,
}: {
	/** Each tab's natural width, px. */
	widths: readonly number[];
	/** The width of the More button, px. */
	moreWidth: number;
	/** The space between neighbours, px. */
	gap: number;
	/** The room for the tabs and More, px. */
	available: number;
	active: number;
}): TabFit {
	const all = widths.map((_, i) => i);
	const every = { shown: all, overflow: [] };
	// Not measured yet: hide nothing on a guess.
	if (available <= 0 || widths.some((w) => w <= 0)) return every;
	const total =
		widths.reduce((n, w) => n + w, 0) + gap * Math.max(0, widths.length - 1);
	if (total <= available) return every;

	const room = available - moreWidth;
	/** The width of these tabs, each followed by its gap (the last gap is the one before More). */
	const cost = (list: readonly number[]) =>
		list.reduce((n, i) => n + (widths[i] ?? 0) + gap, 0);
	let count = 0;
	while (count < widths.length && cost(all.slice(0, count + 1)) <= room)
		count++;
	let shown = all.slice(0, count);
	if (active >= 0 && active < widths.length && !shown.includes(active)) {
		while (shown.length > 0 && cost([...shown, active]) > room)
			shown = shown.slice(0, -1);
		shown = [...shown, active];
	}
	return { shown, overflow: all.filter((i) => !shown.includes(i)) };
}

/** One reading of the row from the browser, px. */
export interface RowMeasure {
	/** Each tab's natural width. */
	widths: number[];
	/** The width of the More button. */
	more: number;
	/** The room for the tabs and More. */
	available: number;
}

/**
 * What a new reading makes of the one held. A reading with a size missing is not
 * a layout (the copy is detached or not drawn), so it never replaces a real one;
 * an unchanged one keeps the same object, so nothing renders for it.
 */
export function nextMeasure(
	was: RowMeasure | null,
	read: RowMeasure,
): RowMeasure | null {
	if (read.available <= 0 || read.more <= 0 || read.widths.some((w) => w <= 0))
		return was;
	return was !== null &&
		was.more === read.more &&
		was.available === read.available &&
		was.widths.join() === read.widths.join()
		? was
		: read;
}

/**
 * The row as it should be drawn, or `null` for "every tab, no More": the phone
 * (its row scrolls), or no measure yet for this set of `count` tabs.
 */
export function rowFit({
	measure,
	phone,
	count,
	active,
}: {
	measure: RowMeasure | null;
	phone: boolean;
	count: number;
	active: number;
}): TabFit | null {
	if (phone || measure === null || measure.widths.length !== count) return null;
	return fitTabs({
		widths: measure.widths,
		moreWidth: measure.more,
		gap: TAB_GAP,
		available: measure.available,
		active,
	});
}

/**
 * Where a key takes the focus in a tab row of `count` tabs. `index === count`
 * stands for the More button, when there is one: Left and Right pass through
 * it, Home and End stay on the first and last tab. `null`: not the row's key.
 */
export function tabKeyTarget(
	key: string,
	index: number,
	count: number,
	hasMore: boolean,
): number | "more" | null {
	const stops = hasMore ? count + 1 : count;
	const at = (n: number) => {
		const to = (n + stops) % stops;
		return to === count ? "more" : to;
	};
	switch (key) {
		case "ArrowRight":
			return at(index + 1);
		case "ArrowLeft":
			return at(index - 1);
		case "Home":
			return 0;
		case "End":
			return count - 1;
		default:
			return null;
	}
}

/** The `scrollLeft` that shows a tab clear of the edge fades (`margin` px), moving no further than that. */
export function revealScroll(
	scrollLeft: number,
	clientWidth: number,
	tabLeft: number,
	tabWidth: number,
	margin: number,
): number {
	if (tabLeft - margin < scrollLeft) return Math.max(0, tabLeft - margin);
	if (tabLeft + tabWidth + margin > scrollLeft + clientWidth)
		return tabLeft + tabWidth + margin - clientWidth;
	return scrollLeft;
}
