import {
	fetchAuthState,
	readRequestKey,
	redirectToLogin,
	removesRequestKey,
} from "./auth-client";
import type { LiveHub } from "./live-hub";
import { onStreamUnauthorized, reportStreamUnauthorized } from "./stream-auth";

/**
 * The veil: the desk is not shown to anyone until this browser is known to be
 * signed in. It covers every way a page can come back showing what it last
 * showed:
 *
 *  - restored from the back/forward cache (the DOM as it was left, painted
 *    before any script can ask the server anything);
 *  - a tab whose live stream was PAUSED (hidden, frozen, left): nothing could
 *    tell it that its session ended meanwhile.
 *
 * It goes on while the page is away, so that it is there in the first frame of
 * the return, and comes off once the server says "signed in": one request.
 * Signed out, it stays on, the page's text is wiped and the tab leaves for
 * sign-in. Unable to ask, it stays on, says so after `SLOW_NOTICE_MS`, and
 * keeps asking.
 *
 * A sign-out in another tab of the same browser needs no return: removing the
 * request key reaches every tab as a `storage` event.
 *
 * A tab hidden for less than the hub's grace is never paused, so never veiled:
 * its stream is open, and the server ends it when the session ends. What is NOT
 * covered: a paused tab whose session is ended from ANOTHER browser hears
 * nothing until it is shown; it stays veiled, with its page still in memory.
 */

export const AWAY_CHECKING = "One moment, checking you're still signed in.";
export const AWAY_CHECKING_FAILED =
	"I can't reach mfw to check you're signed in.";
export const AWAY_SIGNED_OUT =
	"You are signed out. Sign in again to see what is happening.";
/** Past this the calm line becomes "can't reach", with a retry. */
export const SLOW_NOTICE_MS = 3_000;
/** A question this old is abandoned and asked again. */
export const ATTEMPT_TIMEOUT_MS = 10_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** What a veiled tab is called once its name must not stay. */
const BLANK_TITLE = "mfw";

export interface RestoreHost {
	window: EventTarget;
	document: EventTarget & { readonly visibilityState: DocumentVisibilityState };
	/** `paused` is the state of a stream closed on purpose. */
	hub: Pick<LiveHub, "state" | "onState">;
	/** The sign-in page holds nothing to hide. */
	signInPage(): boolean;
	hide(): void;
	show(): void;
	/** The tab's title names the desk. */
	title: { get(): string; set(title: string): void };
	/** One host-written sentence over the hidden page. */
	say(text: string, retry?: () => void): void;
	hush(): void;
	readKey(): string | null;
	fetchState(
		signal: AbortSignal,
	): Promise<{ state: "setup" | "login" | "authenticated" }>;
	/** Wipe what the page holds and leave for sign-in. */
	signedOut(): void;
	/** Another tab of this browser signed out. */
	onSignedOutElsewhere(fn: () => void): () => void;
	/** The server refused the live stream's credential. */
	onUnauthorized(fn: () => void): () => void;
	setTimer(fn: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
}

export function guardRestore(host: RestoreHost): () => void {
	let covered = false;
	/** Signed out: the veil never comes off this document again. */
	let gone = false;
	/** The title to put back; null while it was left alone. */
	let title: string | null = null;
	/** Bumped by every question and every leave, so a late answer does nothing. */
	let asking = 0;
	/** A return is being checked (asking, or waiting to ask again). */
	let checking = false;
	/** The unreachable line is up. */
	let slow = false;
	let failures = 0;
	let request: AbortController | null = null;
	let slowTimer: unknown = null;
	let attemptTimer: unknown = null;
	let retryTimer: unknown = null;

	const drop = (handle: unknown) => {
		if (handle !== null) host.clearTimer(handle);
		return null;
	};
	const abandon = () => {
		asking += 1;
		request?.abort();
		request = null;
		attemptTimer = drop(attemptTimer);
		retryTimer = drop(retryTimer);
	};
	const endCheck = () => {
		abandon();
		slowTimer = drop(slowTimer);
		checking = false;
		slow = false;
		failures = 0;
	};

	/** On, and quiet: nothing is asked until the page is back. */
	const cover = () => {
		endCheck();
		if (gone) return;
		covered = true;
		host.hide();
		host.say(AWAY_CHECKING);
	};
	const blankTitle = () => {
		if (title === null) title = host.title.get();
		host.title.set(BLANK_TITLE);
	};
	const reveal = () => {
		endCheck();
		covered = false;
		host.hush();
		host.show();
		// the app may have named the tab again meanwhile: that name is newer
		if (title !== null && host.title.get() === BLANK_TITLE)
			host.title.set(title);
		title = null;
	};
	const refuse = () => {
		const first = !gone;
		if (first) {
			endCheck();
			gone = true;
			covered = true;
			host.hide();
			blankTitle();
			host.say(AWAY_SIGNED_OUT);
		}
		host.signedOut();
	};

	const ask = () => {
		abandon();
		const mine = asking;
		// Signing out removes the key, so this needs no server.
		if (host.readKey() === null) {
			refuse();
			return;
		}
		const unanswered = () => {
			if (mine !== asking) return;
			abandon();
			const wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** failures);
			failures += 1;
			retryTimer = host.setTimer(() => {
				retryTimer = null;
				ask();
			}, wait);
		};
		request = new AbortController();
		attemptTimer = host.setTimer(unanswered, ATTEMPT_TIMEOUT_MS);
		host.fetchState(request.signal).then(({ state }) => {
			if (mine !== asking) return;
			if (state === "authenticated") reveal();
			else refuse();
		}, unanswered);
	};

	/** A new round of asking, from the calm line. */
	const check = () => {
		endCheck();
		checking = true;
		host.say(AWAY_CHECKING);
		slowTimer = host.setTimer(() => {
			slowTimer = null;
			slow = true;
			host.say(AWAY_CHECKING_FAILED, check);
		}, SLOW_NOTICE_MS);
		ask();
	};

	/** Check, if the page is veiled and now in front of somebody. */
	const comeBack = () => {
		if (!covered || checking || slow) return;
		if (host.document.visibilityState !== "visible") return;
		if (host.hub.state === "paused") return;
		if (gone) {
			host.signedOut();
			return;
		}
		check();
	};

	const onHubState = () => {
		if (host.signInPage()) return;
		if (host.hub.state === "paused") cover();
		else comeBack();
	};
	const onHide = (event: Event) => {
		if (!(event as PageTransitionEvent).persisted || host.signInPage()) return;
		cover();
		blankTitle();
	};
	const onShow = (event: Event) => {
		if ((event as PageTransitionEvent).persisted) comeBack();
	};
	const onElsewhere = () => {
		if (!gone && !host.signInPage()) refuse();
	};

	host.window.addEventListener("pagehide", onHide);
	host.window.addEventListener("pageshow", onShow);
	host.document.addEventListener("visibilitychange", comeBack);
	const offState = host.hub.onState(onHubState);
	const offElsewhere = host.onSignedOutElsewhere(onElsewhere);
	const offUnauthorized = host.onUnauthorized(() => {
		if (covered && !gone) refuse();
	});
	// A page that loaded hidden was paused before the guard was there.
	onHubState();

	return () => {
		endCheck();
		host.window.removeEventListener("pagehide", onHide);
		host.window.removeEventListener("pageshow", onShow);
		host.document.removeEventListener("visibilitychange", comeBack);
		offState();
		offElsewhere();
		offUnauthorized();
	};
}

/** The attribute `shell.css` hides the whole page under. */
const AWAY = "data-away";
const NOTE = "data-away-note";
const NOTE_SELECTOR = "[data-away-note]";

/** Blank every word the page holds, leaving its structure to the app. */
function wipeText(root: HTMLElement): void {
	const inNote = (node: Node) =>
		(node instanceof Element ? node : node.parentElement)?.closest(
			NOTE_SELECTOR,
		) !== null;
	const walker = document.createTreeWalker(
		root,
		NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
	);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (inNote(node)) continue;
		if (node instanceof Text) node.data = "";
		else if (node instanceof Element) {
			for (const name of ["aria-label", "title", "alt", "placeholder"])
				node.removeAttribute(name);
			if (
				node instanceof HTMLInputElement ||
				node instanceof HTMLTextAreaElement
			)
				node.value = "";
		}
	}
}

/** The guard on the real page. `forget` drops what the app has cached. */
export function browserRestoreHost(
	hub: RestoreHost["hub"],
	forget: () => void,
): RestoreHost {
	let note: HTMLElement | null = null;
	let shownText: string | null = null;
	/** Hiding takes the focus away: it is given back with the page. */
	let focused: HTMLElement | null = null;
	const hush = () => {
		note?.remove();
		note = null;
		shownText = null;
	};
	return {
		window,
		document,
		hub,
		signInPage: () => /\/login\/?$/.test(window.location.pathname),
		hide: () => {
			if (document.documentElement.hasAttribute(AWAY)) return;
			const active = document.activeElement;
			focused =
				active instanceof HTMLElement && active !== document.body
					? active
					: null;
			document.documentElement.setAttribute(AWAY, "");
		},
		show: () => {
			document.documentElement.removeAttribute(AWAY);
			if (focused?.isConnected && document.activeElement === document.body)
				focused.focus({ preventScroll: true });
			focused = null;
		},
		title: {
			get: () => document.title,
			set: (t) => {
				document.title = t;
			},
		},
		say: (text, retry) => {
			// the same words again: the button keeps its place and its focus
			if (shownText === text && note?.isConnected) return;
			hush();
			shownText = text;
			note = document.createElement("div");
			note.className = "dk-away";
			note.setAttribute(NOTE, "");
			note.setAttribute("role", "status");
			const line = document.createElement("p");
			line.textContent = text;
			note.append(line);
			if (retry) {
				const button = document.createElement("button");
				button.type = "button";
				button.textContent = "Try again";
				button.addEventListener("click", retry);
				note.append(button);
			}
			document.body.append(note);
		},
		hush,
		readKey: readRequestKey,
		fetchState: fetchAuthState,
		signedOut: () => {
			forget();
			wipeText(document.body);
			// The live hub stops and says so too.
			reportStreamUnauthorized();
			redirectToLogin();
		},
		onSignedOutElsewhere: (fn) => {
			const listener = (event: StorageEvent) => {
				if (removesRequestKey(event)) fn();
			};
			window.addEventListener("storage", listener);
			return () => window.removeEventListener("storage", listener);
		},
		onUnauthorized: onStreamUnauthorized,
		setTimer: (fn, ms) => setTimeout(fn, ms),
		clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
	};
}
