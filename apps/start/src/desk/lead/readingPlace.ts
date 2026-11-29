/**
 * The reader's place in the conversation while its width changes (the divider,
 * leaning in, the window): every line rewraps, and a pixel scroll position then
 * means another line. What is kept instead is what the reader sees: at the end,
 * the end; anywhere else, the first line in view, at the same height on screen.
 *
 * `ReadingPlace` is the rule, tested without a browser; `markIn` finds the line
 * in the page and `useReadingPlace` ties both to the conversation's scroller.
 */

import { type RefObject, useEffect } from "react";
import { atBottom, type Metrics } from "../ui/follow";

/** Something in the content that can say where it is now. */
export interface Mark {
	/** Its distance below the top of the view, px; `null` once it is gone. */
	top(): number | null;
}

/** `offsetWidth` is the pane's own width: the divider, leaning in and the window change it; lines arriving, a taller talk row and a scrollbar do not. */
type Scroller = Metrics & { readonly offsetWidth: number };

export class ReadingPlace {
	private end = true;
	private mark: Mark | null = null;
	/** Where the mark was when the place was read. */
	private at = 0;
	/** The pane's width the place was read at. */
	private width = 0;
	/** The scroll position the last repair left. While the view is still there, nobody has moved it. */
	private repaired: number | null = null;

	constructor(private readonly find: () => Mark | null) {}

	/** The reader scrolled, or the content changed: this is the place now. */
	read(el: Scroller): void {
		if (el.offsetWidth === 0) return;
		// A new width that has not been repaired yet: what is in view now was moved by the new layout, not by the reader.
		if (this.width !== 0 && el.offsetWidth !== this.width) return;
		this.width = el.offsetWidth;
		if (this.repaired !== null && Math.abs(el.scrollTop - this.repaired) < 1) {
			// Our own repair (its scroll event, or lines changing since): the same mark. After a rewrap another character starts the line, and taking that one would creep a line at a time.
			const top = this.mark?.top() ?? null;
			if (top !== null) this.at = top;
			return;
		}
		this.repaired = null;
		this.end = atBottom(el);
		this.mark = this.end ? null : this.find();
		const top = this.mark?.top() ?? null;
		if (top === null) this.mark = null;
		else this.at = top;
	}

	/** The view's size may have changed (called after layout, before paint): if its width did, put the place back. True when it had. */
	resized(el: Scroller): boolean {
		if (el.offsetWidth === 0 || el.offsetWidth === this.width) return false;
		this.width = el.offsetWidth;
		if (this.end) el.scrollTop = el.scrollHeight - el.clientHeight;
		else {
			const top = this.mark?.top() ?? null;
			if (top !== null) el.scrollTop += top - this.at;
		}
		this.repaired = el.scrollTop;
		return true;
	}
}

/** Under the thread's top fade (lead.css), where the first readable line is. */
const READING_LINE = 44;

/** The blocks a conversation is made of, outermost first. */
const BLOCKS =
	".dk-leftmark, .dk-narr, .dk-lead__notes, .dk-item, .dk-slip-line";

type CaretDocument = Document & {
	caretPositionFromPoint?: (
		x: number,
		y: number,
	) => { offsetNode: Node; offset: number } | null;
	caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

/** The character of `text` as a range, whose rectangle moves with its line when the text rewraps. */
function characterMark(
	view: HTMLElement,
	text: Node,
	offset: number,
): Mark | null {
	const length = text.textContent?.length ?? 0;
	if (length === 0) return null;
	const range = view.ownerDocument.createRange();
	const from = Math.min(offset, length - 1);
	range.setStart(text, from);
	range.setEnd(text, from + 1);
	return {
		top: () => {
			if (!view.contains(text)) return null;
			const r = range.getBoundingClientRect();
			return r.height === 0 ? null : r.top - view.getBoundingClientRect().top;
		},
	};
}

function elementMark(view: HTMLElement, el: Element): Mark {
	return {
		top: () =>
			view.contains(el)
				? el.getBoundingClientRect().top - view.getBoundingClientRect().top
				: null,
	};
}

/**
 * The nearest visible message and, inside it, the line being read: the first
 * line of text under the fade. Without a character there (an image, a gap), the
 * message's own top.
 */
function markIn(view: HTMLElement): Mark | null {
	const frame = view.getBoundingClientRect();
	const line = frame.top + READING_LINE;
	const block = Array.from(view.querySelectorAll(BLOCKS)).find(
		(el) => el.getBoundingClientRect().bottom > line,
	);
	if (!block) return null;
	const doc = view.ownerDocument as CaretDocument;
	const walker = doc.createTreeWalker(block, 4 /* text nodes */);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const range = doc.createRange();
		range.selectNodeContents(node);
		const rects = Array.from(range.getClientRects());
		const first = rects.find((r) => r.height > 0 && r.top >= line - 2);
		if (!first || first.top > frame.bottom) continue;
		// The character at the start of that line.
		const x = first.left + 1;
		const y = first.top + first.height / 2;
		const hit =
			doc.caretPositionFromPoint?.(x, y) ??
			(() => {
				const r = doc.caretRangeFromPoint?.(x, y);
				return r
					? { offsetNode: r.startContainer, offset: r.startOffset }
					: null;
			})();
		const found =
			hit && hit.offsetNode === node
				? characterMark(view, node, hit.offset)
				: null;
		return found ?? elementMark(view, node.parentElement ?? block);
	}
	return elementMark(view, block);
}

/** Hold the reader's place in `view` across every change of its width. */
export function useReadingPlace(view: RefObject<HTMLElement | null>): void {
	useEffect(() => {
		const el = view.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const place = new ReadingPlace(() => markIn(el));
		place.read(el);
		const read = () => place.read(el);
		el.addEventListener("scroll", read, { passive: true });
		// Lines added or rewritten above move the mark without a scroll.
		let frame = 0;
		const changed = new MutationObserver(() => {
			frame ||= requestAnimationFrame(() => {
				frame = 0;
				read();
			});
		});
		changed.observe(el, {
			childList: true,
			subtree: true,
			characterData: true,
		});
		const sized = new ResizeObserver(() => place.resized(el));
		sized.observe(el);
		return () => {
			el.removeEventListener("scroll", read);
			changed.disconnect();
			sized.disconnect();
			if (frame) cancelAnimationFrame(frame);
		};
	}, [view]);
}
