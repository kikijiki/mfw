import { describe, expect, test } from "bun:test";
import { removesRequestKey } from "./auth-client";
import type { HubState } from "./live-hub";
import {
	ATTEMPT_TIMEOUT_MS,
	AWAY_CHECKING,
	AWAY_CHECKING_FAILED,
	AWAY_SIGNED_OUT,
	guardRestore,
	type RestoreHost,
	SLOW_NOTICE_MS,
} from "./restore-guard";

const DESK_TITLE = "(2) a-desk · mfw";

/** The guard on a fake page, a fake hub and a fake clock. */
function rig(opts: { path?: string; paused?: boolean } = {}) {
	const win = new EventTarget();
	const doc = Object.assign(new EventTarget(), {
		visibilityState: (opts.paused
			? "hidden"
			: "visible") as DocumentVisibilityState,
	});
	let hubState: HubState = opts.paused ? "paused" : "connected";
	const hubListeners = new Set<() => void>();
	const setHub = (s: HubState) => {
		hubState = s;
		for (const l of [...hubListeners]) l();
	};
	let key: string | null = "key-1";
	let hidden = false;
	let title = DESK_TITLE;
	let note: { text: string; retry?: () => void } | null = null;
	const asked: Array<{
		answer: (state: "authenticated" | "login" | "setup") => void;
		fail: () => void;
		signal: AbortSignal;
	}> = [];
	let signedOut = 0;
	const elsewhere = new Set<() => void>();
	const unauthorized = new Set<() => void>();
	let now = 0;
	let timers: Array<{ fn: () => void; at: number; live: boolean }> = [];
	const host: RestoreHost = {
		window: win,
		document: doc,
		hub: {
			get state() {
				return hubState;
			},
			onState: (fn) => {
				hubListeners.add(fn);
				return () => hubListeners.delete(fn);
			},
		},
		signInPage: () => opts.path === "/login",
		hide: () => {
			hidden = true;
		},
		show: () => {
			hidden = false;
		},
		title: {
			get: () => title,
			set: (t) => {
				title = t;
			},
		},
		say: (text, retry) => {
			note = { text, retry };
		},
		hush: () => {
			note = null;
		},
		readKey: () => key,
		fetchState: (signal) =>
			new Promise((resolve, reject) => {
				asked.push({
					answer: (state) => resolve({ state }),
					fail: () => reject(new Error("raw network words")),
					signal,
				});
			}),
		signedOut: () => {
			signedOut += 1;
		},
		onSignedOutElsewhere: (fn) => {
			elsewhere.add(fn);
			return () => elsewhere.delete(fn);
		},
		onUnauthorized: (fn) => {
			unauthorized.add(fn);
			return () => unauthorized.delete(fn);
		},
		setTimer: (fn, ms) => {
			const t = { fn, at: now + ms, live: true };
			timers.push(t);
			return t;
		},
		clearTimer: (h) => {
			(h as { live: boolean }).live = false;
		},
	};
	const stop = guardRestore(host);
	const flush = async () => {
		for (let i = 0; i < 6; i++) await Promise.resolve();
	};
	const visibility = (v: DocumentVisibilityState) => {
		doc.visibilityState = v;
		doc.dispatchEvent(new Event("visibilitychange"));
	};
	const page = (type: "pagehide" | "pageshow", persisted: boolean) =>
		win.dispatchEvent(
			Object.assign(new Event(type), { persisted }) as unknown as Event,
		);
	return {
		stop,
		asked,
		hidden: () => hidden,
		title: () => title,
		rename: (t: string) => {
			title = t;
		},
		note: () => note,
		signedOut: () => signedOut,
		key: (k: string | null) => {
			key = k;
		},
		hub: setHub,
		/** Hidden past the grace: the page is hidden, then the hub lets go. */
		goAway: () => {
			visibility("hidden");
			setHub("paused");
		},
		/** The tab is shown: the hub's follower unpauses on the same event. */
		comeBack: () => {
			doc.visibilityState = "visible";
			setHub("connecting");
			doc.dispatchEvent(new Event("visibilitychange"));
		},
		visibility,
		leave: (persisted = true) => page("pagehide", persisted),
		back: (persisted = true) => page("pageshow", persisted),
		signOutElsewhere: () => {
			for (const l of [...elsewhere]) l();
		},
		refuseStream: () => {
			for (const l of [...unauthorized]) l();
		},
		flush,
		/** Move the clock, firing what falls due in order. */
		advance: async (ms: number) => {
			const end = now + ms;
			for (;;) {
				await flush();
				const due = timers
					.filter((t) => t.live && t.at <= end)
					.sort((a, b) => a.at - b.at)[0];
				if (!due) break;
				due.live = false;
				now = due.at;
				due.fn();
			}
			now = end;
			timers = timers.filter((t) => t.live);
			await flush();
		},
		pending: () => timers.filter((t) => t.live).length,
	};
}

describe("a hidden tab whose stream was paused", () => {
	test("is veiled while still hidden, before it can ever be shown; the tab keeps its name", () => {
		const r = rig();
		r.goAway();
		expect(r.hidden()).toBe(true);
		expect(r.note()?.text).toBe(AWAY_CHECKING);
		expect(r.title()).toBe(DESK_TITLE);
		expect(r.asked).toHaveLength(0);
		expect(r.pending()).toBe(0);
	});

	test("hidden within the grace (never paused) is not veiled and asks nothing", () => {
		const r = rig();
		r.visibility("hidden");
		r.visibility("visible");
		expect(r.hidden()).toBe(false);
		expect(r.asked).toHaveLength(0);
	});

	test("shown, still signed in: one question, veiled until its answer and not after", async () => {
		const r = rig();
		r.goAway();
		r.comeBack();
		expect(r.asked).toHaveLength(1);
		expect(r.hidden()).toBe(true);
		expect(r.note()?.text).toBe(AWAY_CHECKING);
		r.asked[0]?.answer("authenticated");
		await r.flush();
		expect(r.hidden()).toBe(false);
		expect(r.note()).toBeNull();
		expect(r.signedOut()).toBe(0);
		expect(r.pending()).toBe(0);
	});

	for (const state of ["login", "setup"] as const)
		test(`shown, revoked ("${state}"): never uncovered, wiped and sent to sign-in once`, async () => {
			const r = rig();
			r.goAway();
			r.comeBack();
			r.asked[0]?.answer(state);
			await r.flush();
			expect(r.hidden()).toBe(true);
			expect(r.title()).toBe("mfw");
			expect(r.note()?.text).toBe(AWAY_SIGNED_OUT);
			expect(r.note()?.retry).toBeUndefined();
			expect(r.signedOut()).toBe(1);
			expect(r.pending()).toBe(0);
		});

	test("shown, the server cannot be reached: stays veiled; the calm line becomes the unreachable one after 3 s, with a retry", async () => {
		const r = rig();
		r.goAway();
		r.comeBack();
		r.asked[0]?.fail();
		await r.advance(SLOW_NOTICE_MS - 1);
		expect(r.note()?.text).toBe(AWAY_CHECKING);
		expect(r.note()?.retry).toBeUndefined();
		await r.advance(1);
		expect(r.hidden()).toBe(true);
		expect(r.note()?.text).toBe(AWAY_CHECKING_FAILED);
		expect(r.note()?.text).not.toContain("raw network words");
		expect(r.note()?.retry).toBeDefined();
		expect(r.signedOut()).toBe(0);
	});

	test("it keeps retrying with a growing wait, and the line stays while it does", async () => {
		const r = rig();
		r.goAway();
		r.comeBack();
		const failAll = async (ms: number) => {
			for (let t = 0; t < ms; t += 500) {
				r.asked.at(-1)?.fail();
				await r.advance(500);
			}
		};
		await failAll(120_000);
		expect(r.hidden()).toBe(true);
		expect(r.note()?.text).toBe(AWAY_CHECKING_FAILED);
		// 1, 2, 4, 8, 16, then 30 s apart
		expect(r.asked.length).toBeGreaterThanOrEqual(7);
		expect(r.asked.length).toBeLessThanOrEqual(12);
		const before = r.asked.length;
		while (r.asked.length === before) await r.advance(500);
		r.asked.at(-1)?.answer("authenticated");
		await r.flush();
		expect(r.hidden()).toBe(false);
	});

	test("a slow answer that arrives after the 3 s line still uncovers (it is not thrown away)", async () => {
		const r = rig();
		r.goAway();
		r.comeBack();
		await r.advance(4_000);
		expect(r.note()?.text).toBe(AWAY_CHECKING_FAILED);
		expect(r.asked).toHaveLength(1);
		r.asked[0]?.answer("authenticated");
		await r.flush();
		expect(r.hidden()).toBe(false);
		expect(r.note()).toBeNull();
	});

	test("a question never answered is abandoned (its request aborted) and asked again", async () => {
		const r = rig();
		r.goAway();
		r.comeBack();
		await r.advance(ATTEMPT_TIMEOUT_MS);
		expect(r.asked[0]?.signal.aborted).toBe(true);
		await r.advance(1_000);
		expect(r.asked).toHaveLength(2);
		expect(r.hidden()).toBe(true);
	});

	test('"Try again" asks at once, shows the calm line, and abandons the old request', async () => {
		const r = rig();
		r.goAway();
		r.comeBack();
		await r.advance(SLOW_NOTICE_MS);
		const before = r.asked.length;
		r.note()?.retry?.();
		expect(r.asked).toHaveLength(before + 1);
		expect(r.asked[before - 1]?.signal.aborted).toBe(true);
		expect(r.note()?.text).toBe(AWAY_CHECKING);
		r.asked.at(-1)?.answer("authenticated");
		await r.flush();
		expect(r.hidden()).toBe(false);
	});

	test("hidden and paused again while asking: no more asking, and the late answer cannot uncover", async () => {
		const r = rig();
		r.goAway();
		r.comeBack();
		r.goAway();
		expect(r.asked[0]?.signal.aborted).toBe(true);
		expect(r.pending()).toBe(0);
		r.asked[0]?.answer("authenticated");
		await r.flush();
		expect(r.hidden()).toBe(true);
		r.comeBack();
		r.asked[1]?.answer("authenticated");
		await r.flush();
		expect(r.hidden()).toBe(false);
	});

	test("a pause that ends while the tab is still hidden asks only once the tab is shown", async () => {
		const r = rig();
		r.goAway();
		r.hub("connecting");
		expect(r.asked).toHaveLength(0);
		expect(r.hidden()).toBe(true);
		r.visibility("visible");
		expect(r.asked).toHaveLength(1);
	});

	test("a visible page whose stream was paused for any reason (frozen) is checked too", async () => {
		const r = rig();
		r.hub("paused");
		expect(r.hidden()).toBe(true);
		r.hub("connecting");
		expect(r.asked).toHaveLength(1);
		r.asked[0]?.answer("authenticated");
		await r.flush();
		expect(r.hidden()).toBe(false);
	});

	test("a page that loaded hidden is veiled as soon as the guard is installed", () => {
		const r = rig({ paused: true });
		expect(r.hidden()).toBe(true);
		r.comeBack();
		expect(r.asked).toHaveLength(1);
	});

	test("the stream is refused while veiled: signed out at once, without waiting for the answer", async () => {
		const r = rig();
		r.goAway();
		r.comeBack();
		r.refuseStream();
		expect(r.signedOut()).toBe(1);
		expect(r.note()?.text).toBe(AWAY_SIGNED_OUT);
		r.asked[0]?.answer("authenticated");
		await r.flush();
		expect(r.hidden()).toBe(true);
	});

	test("a refused stream on an uncovered page is left to the live channel", () => {
		const r = rig();
		r.refuseStream();
		expect(r.hidden()).toBe(false);
		expect(r.signedOut()).toBe(0);
	});
});

describe("signed out in another tab of this browser", () => {
	test("a hidden paused tab leaves at once, without being shown", () => {
		const r = rig();
		r.goAway();
		r.signOutElsewhere();
		expect(r.signedOut()).toBe(1);
		expect(r.hidden()).toBe(true);
		expect(r.title()).toBe("mfw");
		expect(r.asked).toHaveLength(0);
	});

	test("a tab still inside its grace, or in view, covers and leaves at once", () => {
		const r = rig();
		r.signOutElsewhere();
		expect(r.hidden()).toBe(true);
		expect(r.note()?.text).toBe(AWAY_SIGNED_OUT);
		expect(r.signedOut()).toBe(1);
	});

	test("signed out is final: showing the tab again never uncovers it, and sends it to sign-in again", async () => {
		const r = rig();
		r.goAway();
		r.signOutElsewhere();
		r.comeBack();
		await r.flush();
		expect(r.hidden()).toBe(true);
		expect(r.asked).toHaveLength(0);
		// asking again to leave is harmless; not leaving would strand the tab
		expect(r.signedOut()).toBeGreaterThan(1);
	});

	test("the sign-in page is left alone", () => {
		const r = rig({ path: "/login" });
		r.signOutElsewhere();
		r.hub("paused");
		expect(r.hidden()).toBe(false);
		expect(r.signedOut()).toBe(0);
	});
});

describe("which storage change is a sign-out", () => {
	const key = "mfw:auth:request-key";
	test("the request key removed, or all of storage cleared", () => {
		expect(removesRequestKey({ key, newValue: null })).toBe(true);
		expect(removesRequestKey({ key: null, newValue: null })).toBe(true);
	});

	test("not a new key (a sign-in), nor any other entry", () => {
		expect(removesRequestKey({ key, newValue: "k2" })).toBe(false);
		expect(
			removesRequestKey({ key: "mfw:v2:live:seq:a", newValue: null }),
		).toBe(false);
	});
});

describe("the back/forward cache", () => {
	test("the desk is hidden and the tab title stops naming it", () => {
		const r = rig();
		// the hub's follower runs first on the same event
		r.hub("paused");
		r.leave();
		expect(r.hidden()).toBe(true);
		expect(r.title()).toBe("mfw");
	});

	test("a page that is not kept, and the sign-in page, are left alone by pagehide itself", () => {
		const gone = rig();
		gone.leave(false);
		expect(gone.hidden()).toBe(false);
		const signIn = rig({ path: "/login" });
		signIn.leave();
		expect(signIn.hidden()).toBe(false);
	});

	test("an ordinary load (pageshow, not persisted) asks nothing", () => {
		const r = rig();
		r.back(false);
		expect(r.asked).toHaveLength(0);
		expect(r.hidden()).toBe(false);
	});

	test("restored and still signed in: shown again, title and all, after one question", async () => {
		const r = rig();
		r.hub("paused");
		r.leave();
		r.hub("connecting");
		r.back();
		expect(r.asked).toHaveLength(1);
		expect(r.hidden()).toBe(true);
		r.asked[0]?.answer("authenticated");
		await r.flush();
		expect(r.hidden()).toBe(false);
		expect(r.title()).toBe(DESK_TITLE);
	});

	test("a title the app wrote while veiled is not overwritten by the old one", async () => {
		const r = rig();
		r.leave();
		r.back();
		r.rename("(3) a-desk · mfw");
		r.asked[0]?.answer("authenticated");
		await r.flush();
		expect(r.title()).toBe("(3) a-desk · mfw");
	});

	test("no key in this browser any more: signed out without asking", async () => {
		const r = rig();
		r.leave();
		r.key(null);
		r.back();
		await r.flush();
		expect(r.asked).toHaveLength(0);
		expect(r.hidden()).toBe(true);
		expect(r.signedOut()).toBe(1);
	});

	test("stop() ends it", () => {
		const r = rig();
		r.stop();
		r.leave();
		r.hub("paused");
		r.signOutElsewhere();
		expect(r.hidden()).toBe(false);
		expect(r.signedOut()).toBe(0);
	});
});
