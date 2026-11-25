/**
 * The visibility pause. While the tab is hidden `data-hidden` sits on <html>;
 * the CSS pauses every desk animation under it, and the JS loops (the blink
 * timer, the beat batcher) subscribe here and stop. Browsers throttle hidden
 * tabs anyway, but "paused" has to be a promise we keep, not a courtesy.
 */

type Listener = (hidden: boolean) => void;

const listeners = new Set<Listener>();
let installed = false;

export function isHidden(): boolean {
	return typeof document !== "undefined" && document.hidden === true;
}

function paint(hidden: boolean): void {
	const root = document.documentElement;
	if (hidden) root.setAttribute("data-hidden", "");
	else root.removeAttribute("data-hidden");
}

function onChange(): void {
	const hidden = isHidden();
	paint(hidden);
	for (const l of [...listeners]) l(hidden);
}

/**
 * Subscribes to hidden / visible changes; installs the one document listener
 * on first use and removes it with the last subscriber. Returns the unsubscribe.
 */
export function subscribeHidden(listener: Listener): () => void {
	listeners.add(listener);
	if (!installed && typeof document !== "undefined") {
		installed = true;
		paint(isHidden());
		document.addEventListener("visibilitychange", onChange);
	}
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0 && installed) {
			installed = false;
			document.removeEventListener("visibilitychange", onChange);
			document.documentElement.removeAttribute("data-hidden");
		}
	};
}

/**
 * Tells `cb(true)` when the element leaves the viewport and `cb(false)` when
 * it returns, and paints `data-offscreen` on it so the CSS can hold its loops.
 * Without IntersectionObserver (old browsers, SSR) the element counts as on
 * screen. Returns the disposer.
 */
export function watchOnScreen(
	el: Element,
	cb: (offscreen: boolean) => void,
): () => void {
	if (typeof IntersectionObserver === "undefined") return () => {};
	const io = new IntersectionObserver((entries) => {
		const last = entries[entries.length - 1];
		if (!last) return;
		const offscreen = !last.isIntersecting;
		if (offscreen) el.setAttribute("data-offscreen", "");
		else el.removeAttribute("data-offscreen");
		cb(offscreen);
	});
	io.observe(el);
	return () => {
		io.disconnect();
		el.removeAttribute("data-offscreen");
	};
}
