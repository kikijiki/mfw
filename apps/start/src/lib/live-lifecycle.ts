import type { LiveHub } from "./live-hub";

/**
 * Page events turned into the live hub's pauses (`live-hub.ts`).
 *
 *  - `pagehide` (persisted or not): a page that is left lets go of its stream.
 *    One kept in the back/forward cache would otherwise hold one of the six
 *    connections the origin has, and after a few full-page navigations every
 *    request waited tens of seconds. `pageshow` brings it back.
 *  - `freeze` / `resume`: the browser is about to stop the page's tasks.
 *  - `visibilitychange`: the hub closes after a grace period; a page that LOADS
 *    hidden never opens one.
 *  - Between tabs: a visible tab that opens its stream says "claim" on a
 *    BroadcastChannel, and hidden tabs let go at once instead of after their
 *    grace. Without this, eight tabs opened quickly would fill the six
 *    connections before the first grace ran out. The message carries nothing,
 *    and losing it only costs the grace period.
 */

export type LifecycleHub = Pick<
	LiveHub,
	"pause" | "unpause" | "setHidden" | "yieldIfHidden" | "onDial"
>;

/** The part of a `BroadcastChannel` this uses. */
export interface TabChannel {
	postMessage(message: unknown): void;
	close(): void;
	onmessage: ((event: { data: unknown }) => void) | null;
}

export interface PageHost {
	window: EventTarget;
	document: EventTarget & { readonly visibilityState: DocumentVisibilityState };
	/** Null where the browser has none. */
	openChannel(): TabChannel | null;
}

const CHANNEL = "mfw:live";
const CLAIM = "claim";

export function browserPage(): PageHost {
	return {
		window,
		document,
		openChannel: () =>
			typeof BroadcastChannel === "function"
				? (new BroadcastChannel(CHANNEL) as unknown as TabChannel)
				: null,
	};
}

/** Wire `hub` to the page. Returns the way to stop. */
export function followPage(hub: LifecycleHub, page: PageHost): () => void {
	const doc = page.document;
	const hidden = () => doc.visibilityState === "hidden";

	// Closed while the page is away: a message reaching a page in the
	// back/forward cache makes Chrome throw the cached page away.
	let channel: TabChannel | null = null;
	const join = () => {
		if (channel) return;
		channel = page.openChannel();
		if (channel)
			channel.onmessage = (event) => {
				if (event.data === CLAIM) hub.yieldIfHidden();
			};
	};
	const part = () => {
		channel?.close();
		channel = null;
	};

	const listeners: Array<[EventTarget, string, () => void]> = [
		[
			page.window,
			"pagehide",
			() => {
				part();
				hub.pause("page");
			},
		],
		[
			page.window,
			"pageshow",
			() => {
				join();
				hub.unpause("page");
				// A cached page may come back without a `resume` of its own.
				hub.unpause("frozen");
				hub.setHidden(hidden());
			},
		],
		[doc, "freeze", () => hub.pause("frozen")],
		[doc, "resume", () => hub.unpause("frozen")],
		[doc, "visibilitychange", () => hub.setHidden(hidden())],
	];
	for (const [target, type, listener] of listeners)
		target.addEventListener(type, listener);

	join();
	const stopDial = hub.onDial(() => {
		if (!hidden()) channel?.postMessage(CLAIM);
	});
	if (hidden()) hub.setHidden(true, { now: true });

	return () => {
		for (const [target, type, listener] of listeners)
			target.removeEventListener(type, listener);
		stopDial();
		part();
	};
}
