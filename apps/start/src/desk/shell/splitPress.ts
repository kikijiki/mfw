/**
 * A press on the divider, from the pointer going down to the drag being over,
 * against the few things it touches (so the whole of it runs in a test with
 * fakes). `Splitter.tsx` hands it the real elements; `splitDrag.ts` does the
 * arithmetic of the moves.
 */

import { beginResizing, endResizing } from "./resizing";
import {
	clampLeadWidth,
	fractionOf,
	type SplitStorage,
	splitLimits,
	writeLeadFraction,
} from "./split";
import { type SplitDrag, startSplitDrag } from "./splitDrag";

interface Listens {
	addEventListener(type: string, run: () => void): void;
	removeEventListener(type: string, run: () => void): void;
}

type Dataset = Partial<Record<string, string>>;

interface DividerPress {
	pointer: { pointerId: number; clientX: number; preventDefault(): void };
	/** The divider. */
	handle: {
		dataset: Dataset;
		focus(options?: { preventScroll?: boolean }): void;
		setPointerCapture(pointerId: number): void;
		setAttribute(name: string, value: string): void;
	};
	/** The desk's root, for the attributes the stylesheet reads. */
	root: { dataset: Dataset };
	/** The desk's grid, which holds the width (`--dk-lead-w`). Not the root: a variable written there restyles the whole desk every frame. */
	grid: { style: { setProperty(name: string, value: string): void } };
	/** The conversation's width as drawn, read before anything is written. */
	startWidth: number;
	windowWidth: () => number;
	requestFrame: (run: () => void) => number;
	cancelFrame: (id: number) => void;
	win: Listens;
	doc: Listens & { readonly visibilityState: string };
	/** Read when needed: the drag outlives renders. */
	split: () => {
		startResize: () => void;
		resizeTo: (px: number, windowWidth?: number) => void;
	};
	valueText: (px: number) => string;
	/** Once, when the drag is over. */
	done: () => void;
}

export function pressDivider(o: DividerPress): SplitDrag {
	const { handle, root, grid, win, doc } = o;
	// No text selection and no native drag; the focus this would have given is given by hand.
	o.pointer.preventDefault();
	// Focused by the pointer, so the arrow keys follow on; the browser would still ring a focus given by code, so the stylesheet is told not to keep the bar up.
	handle.dataset.pointer = "";
	handle.focus({ preventScroll: true });
	handle.setPointerCapture(o.pointer.pointerId);
	root.dataset.resizing = "";
	handle.dataset.dragging = "";
	beginResizing();

	const startWindow = o.windowWidth();
	const run = startSplitDrag({
		startX: o.pointer.clientX,
		startWidth: o.startWidth,
		windowWidth: o.windowWidth,
		requestFrame: o.requestFrame,
		cancelFrame: o.cancelFrame,
		onFirstChange: () => o.split().startResize(),
		apply: (px) => {
			grid.style.setProperty("--dk-lead-w", `${px}px`);
			root.dataset.split = "set";
			handle.setAttribute("aria-valuenow", String(px));
			handle.setAttribute("aria-valuetext", o.valueText(px));
		},
		onEnd: (kept) => {
			win.removeEventListener("resize", resized);
			win.removeEventListener("blur", end);
			doc.removeEventListener("visibilitychange", hidden);
			delete root.dataset.resizing;
			delete handle.dataset.dragging;
			o.done();
			if (kept) o.split().resizeTo(kept.px, kept.windowWidth);
			endResizing();
		},
	});

	// A drag is over when its window is no longer the one it is drawing in, or is no longer in front of the owner.
	const end = () => run.end();
	const resized = () => {
		if (o.windowWidth() !== startWindow) run.end();
	};
	const hidden = () => {
		if (doc.visibilityState === "hidden") run.end();
	};
	win.addEventListener("resize", resized);
	win.addEventListener("blur", end);
	doc.addEventListener("visibilitychange", hidden);
	return run;
}

/** What sizing the panes does to the desk's own choices (`useDeskLayout.ts` supplies them). */
export function sizingActions(o: {
	stopEasing: () => void;
	keepLean: (choice: "out") => void;
	setFraction: (fraction: number) => void;
	storage: () => SplitStorage | null;
	windowWidth: () => number;
}) {
	/** A drag changed the width for the first time: that is the owner sitting back. */
	const startResize = () => {
		o.stopEasing();
		o.keepLean("out");
	};
	/** Keep this width, as a share of the window it was drawn in. */
	const resizeTo = (px: number, windowWidth = o.windowWidth()) => {
		const limits = splitLimits(windowWidth);
		if (!limits.enabled) return;
		const share = fractionOf(clampLeadWidth(px, limits), windowWidth);
		o.setFraction(share);
		writeLeadFraction(o.storage(), share);
		startResize();
	};
	return { startResize, resizeTo };
}
