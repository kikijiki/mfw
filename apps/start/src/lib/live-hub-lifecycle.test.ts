import { describe, expect, test } from "bun:test";
import {
	HIDDEN_GRACE_MS,
	type HubOptions,
	type HubTransport,
	LiveHub,
	type StreamFrame,
	type StreamHandlers,
	type WireTopic,
} from "./live-hub";

/**
 * The hub through the page's life: a fake transport (the EventSource and the
 * subscribe call) and a fake clock that runs only what is due.
 */
function rig(opts: Pick<HubOptions, "keepLiveWhenHidden"> = {}) {
	const opened: Array<{ handlers: StreamHandlers; closed: boolean }> = [];
	const sets: Array<{
		streamId: string;
		topics: WireTopic[];
		signal: AbortSignal;
	}> = [];
	let failSet: unknown = null;
	/** When true, `setTopics` stays in flight until the test settles it. */
	let holdSets = false;
	const held: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
	const transport: HubTransport = {
		open(handlers) {
			const conn = { handlers, closed: false };
			opened.push(conn);
			return {
				close: () => {
					conn.closed = true;
				},
			};
		},
		setTopics(streamId, topics, signal) {
			sets.push({ streamId, topics, signal });
			if (failSet) return Promise.reject(failSet);
			if (!holdSets) return Promise.resolve();
			return new Promise<void>((resolve, reject) => {
				held.push({ resolve, reject });
			});
		},
	};
	let clock = 1_000;
	const timers: Array<{ fn: () => void; at: number; live: boolean }> = [];
	let unauthorized: () => void = () => {};
	const hub = new LiveHub(transport, {
		...opts,
		random: () => 0.5,
		now: () => clock,
		setTimer: (fn, ms) => {
			const t = { fn, at: clock + ms, live: true };
			timers.push(t);
			return t;
		},
		clearTimer: (h) => {
			(h as { live: boolean }).live = false;
		},
		onUnauthorized: (fn) => {
			unauthorized = fn;
			return () => {};
		},
	});
	const flush = async () => {
		for (let i = 0; i < 4; i++) await Promise.resolve();
	};
	/** Move the clock, running what falls due in order. */
	const advance = async (ms: number) => {
		const end = clock + ms;
		for (;;) {
			const due = timers
				.filter((t) => t.live && t.at <= end)
				.sort((a, b) => a.at - b.at)[0];
			if (!due) break;
			clock = due.at;
			due.live = false;
			due.fn();
			await flush();
		}
		clock = end;
		await flush();
	};
	const live = () => opened.filter((c) => !c.closed);
	const states: string[] = [];
	hub.onState(() => states.push(hub.state));
	let resumed = 0;
	hub.onResumed(() => {
		resumed += 1;
	});
	let dials = 0;
	hub.onDial(() => {
		dials += 1;
	});
	const seen: number[] = [];
	const watch = (project = "p1", since = 0) =>
		hub.events(project, since, (f) => {
			if (f.kind === "event") seen.push(f.event.seq);
		});
	return {
		hub,
		opened,
		sets,
		held,
		states,
		seen,
		watch,
		live,
		advance,
		flush,
		dials: () => dials,
		resumed: () => resumed,
		pendingTimers: () => timers.filter((t) => t.live).length,
		failSets: (e: unknown) => {
			failSet = e;
		},
		holdSets: (v: boolean) => {
			holdSets = v;
		},
		unauthorized: () => unauthorized(),
		hello: async (id: string) => {
			live().at(-1)?.handlers.onFrame({ kind: "hello", streamId: id, ts: 1 });
			await advance(0);
		},
		send: (frame: StreamFrame) => live().at(-1)?.handlers.onFrame(frame),
		drop: (error?: unknown) => live().at(-1)?.handlers.onDown(error),
	};
}

const ev = (seq: number): StreamFrame => ({
	kind: "events",
	topic: "events:p1",
	project: "p1",
	frame: {
		kind: "event",
		event: { seq, ts: seq, type: "x", payload: {} } as never,
	},
});

async function connected(opts: Parameters<typeof rig>[0] = {}) {
	const r = rig(opts);
	r.watch();
	await r.hello("a");
	r.send(ev(1));
	r.send(ev(2));
	return r;
}

describe("pagehide and pageshow", () => {
	test("pagehide closes the stream, leaves no timer behind, and says paused", async () => {
		const r = await connected();
		r.hub.pause("page");
		expect(r.live()).toHaveLength(0);
		expect(r.hub.connectionOpen).toBe(false);
		expect(r.hub.state).toBe("paused");
		expect(r.pendingTimers()).toBe(0);
		await r.advance(10 * 60_000);
		expect(r.opened).toHaveLength(1);
	});

	test("pageshow reopens from the cursor with a NEW stream id: no duplicate, no gap", async () => {
		const r = await connected();
		r.hub.pause("page");
		const before = r.sets.length;
		r.hub.unpause("page");
		expect(r.live()).toHaveLength(1);
		expect(r.opened).toHaveLength(2);
		// nothing is sent until the new stream has said hello: the old id is gone
		await r.advance(0);
		expect(r.sets).toHaveLength(before);
		await r.hello("b");
		expect(r.sets.slice(before).map((s) => s.streamId)).toEqual(["b"]);
		expect(r.sets.at(-1)?.topics).toEqual([
			{ kind: "events", key: "events:p1", project: "p1", sinceSeq: 2 },
		]);
		r.send(ev(2));
		r.send(ev(3));
		expect(r.seen).toEqual([1, 2, 3]);
	});

	test("resumed is told once, only after the new stream took the set", async () => {
		const r = await connected();
		expect(r.resumed()).toBe(0);
		r.hub.pause("page");
		r.hub.unpause("page");
		expect(r.resumed()).toBe(0);
		r.holdSets(true);
		await r.hello("b");
		expect(r.resumed()).toBe(0);
		r.held.at(-1)?.resolve();
		await r.flush();
		expect(r.resumed()).toBe(1);
	});

	test("an ordinary reconnect is not a resume", async () => {
		const r = await connected();
		r.drop(new Error("network"));
		await r.advance(1_000);
		await r.hello("b");
		expect(r.resumed()).toBe(0);
	});

	test("the first pageshow, with nothing paused, does nothing", async () => {
		const r = await connected();
		r.hub.unpause("page");
		r.hub.unpause("frozen");
		await r.advance(0);
		expect(r.opened).toHaveLength(1);
		expect(r.hub.state).toBe("connected");
	});

	test("repeated: ten times over, one connection at most and nothing lost", async () => {
		const r = await connected();
		let seq = 2;
		for (let i = 0; i < 10; i++) {
			r.hub.pause("page");
			r.hub.pause("page");
			expect(r.live()).toHaveLength(0);
			r.hub.unpause("page");
			r.hub.unpause("page");
			expect(r.live()).toHaveLength(1);
			await r.hello(`s${i}`);
			expect(r.sets.at(-1)?.topics).toEqual([
				expect.objectContaining({ sinceSeq: seq }),
			]);
			r.send(ev(seq));
			seq += 1;
			r.send(ev(seq));
		}
		expect(r.seen).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
		expect(r.opened).toHaveLength(11);
	});

	test("while reconnecting: the retry timer is stopped, and the return dials at once", async () => {
		const r = await connected();
		r.drop(new Error("network"));
		expect(r.hub.state).toBe("down");
		expect(r.pendingTimers()).toBe(1);
		r.hub.pause("page");
		expect(r.pendingTimers()).toBe(0);
		await r.advance(60_000);
		expect(r.opened).toHaveLength(1);
		r.hub.unpause("page");
		expect(r.opened).toHaveLength(2);
		expect(r.hub.state).toBe("connecting");
		// the backoff was forgotten with the pause
		r.drop(new Error("network"));
		await r.advance(500);
		expect(r.opened).toHaveLength(3);
	});

	test("a subscribe call in flight is aborted, and its late answer or failure changes nothing", async () => {
		for (const outcome of ["resolve", "reject"] as const) {
			const r = rig();
			r.watch();
			r.holdSets(true);
			await r.hello("a");
			const call = r.sets.at(-1);
			expect(call?.signal.aborted).toBe(false);
			r.hub.pause("page");
			expect(call?.signal.aborted).toBe(true);
			if (outcome === "resolve") r.held[0]?.resolve();
			else r.held[0]?.reject({ data: { code: "NOT_FOUND" } });
			await r.advance(60_000);
			expect(r.hub.state).toBe("paused");
			expect(r.opened).toHaveLength(1);
			expect(r.resumed()).toBe(0);
		}
	});

	test("frames and failures of the closed connection are ignored", async () => {
		const r = await connected();
		const old = r.opened[0] as { handlers: StreamHandlers };
		r.hub.pause("page");
		old.handlers.onFrame(ev(50));
		old.handlers.onFrame({ kind: "hello", streamId: "a", ts: 1 });
		old.handlers.onDown(new Error("late"));
		await r.advance(60_000);
		expect(r.seen).toEqual([1, 2]);
		expect(r.hub.state).toBe("paused");
		expect(r.opened).toHaveLength(1);
		expect(r.sets).toHaveLength(1);
	});

	test("topics added and dropped while closed dial nothing and are all in the next set", async () => {
		const r = await connected();
		const dropMe = r.hub.usage(() => {});
		await r.advance(0);
		r.hub.pause("page");
		dropMe();
		r.watch("p2", 7);
		r.hub.runOutput({ project: "p1", runId: "r", offset: 40 }, () => {});
		await r.advance(60_000);
		expect(r.opened).toHaveLength(1);
		r.hub.unpause("page");
		await r.hello("b");
		expect(r.sets.at(-1)?.topics.map((t) => t.key)).toEqual([
			"events:p1",
			"events:p2",
			"out:p1:r:events.jsonl#40",
		]);
	});

	test("every topic leaving while closed keeps it paused; the return opens nothing", async () => {
		const r = rig();
		const off = r.watch();
		await r.hello("a");
		r.hub.pause("page");
		off();
		expect(r.hub.state).toBe("paused");
		r.hub.unpause("page");
		expect(r.opened).toHaveLength(1);
		expect(r.hub.state).toBe("connecting");
	});

	test("reconnect() cannot dial a paused hub", async () => {
		const r = await connected();
		r.hub.pause("page");
		r.hub.reconnect();
		expect(r.opened).toHaveLength(1);
	});

	test("a session refused on the way back: signed out, once, with no loop", async () => {
		const r = await connected();
		r.hub.pause("page");
		r.hub.unpause("page");
		r.drop({ data: { httpStatus: 401 } });
		expect(r.hub.state).toBe("signed-out");
		expect(r.pendingTimers()).toBe(0);
		for (let i = 0; i < 3; i++) {
			r.hub.pause("page");
			r.hub.unpause("page");
			r.hub.setHidden(true);
			await r.advance(HIDDEN_GRACE_MS);
			r.hub.setHidden(false);
		}
		expect(r.hub.state).toBe("signed-out");
		expect(r.opened).toHaveLength(2);
		expect(r.resumed()).toBe(0);
		expect(r.pendingTimers()).toBe(0);
	});

	test("already signed out when the page is hidden: it stays signed out", async () => {
		const r = await connected();
		r.unauthorized();
		r.hub.pause("page");
		expect(r.hub.state).toBe("signed-out");
		r.hub.unpause("page");
		expect(r.opened).toHaveLength(1);
	});

	test("a refusal reported while paused is kept", async () => {
		const r = await connected();
		r.hub.pause("page");
		r.unauthorized();
		r.hub.unpause("page");
		expect(r.hub.state).toBe("signed-out");
		expect(r.opened).toHaveLength(1);
	});
});

describe("freeze and resume", () => {
	test("freeze closes, resume reopens", async () => {
		const r = await connected();
		r.hub.pause("frozen");
		expect(r.live()).toHaveLength(0);
		r.hub.unpause("frozen");
		expect(r.live()).toHaveLength(1);
	});

	test("into and out of the cache (pagehide, freeze, resume, pageshow): one new stream, at the last step", async () => {
		const r = await connected();
		r.hub.pause("page");
		r.hub.pause("frozen");
		r.hub.unpause("frozen");
		expect(r.live()).toHaveLength(0);
		r.hub.unpause("page");
		expect(r.live()).toHaveLength(1);
		expect(r.opened).toHaveLength(2);
	});
});

describe("hidden tabs", () => {
	test(`the stream stays for ${HIDDEN_GRACE_MS} ms, then closes`, async () => {
		const r = await connected();
		r.hub.setHidden(true);
		await r.advance(HIDDEN_GRACE_MS - 1);
		expect(r.live()).toHaveLength(1);
		await r.advance(1);
		expect(r.live()).toHaveLength(0);
		expect(r.hub.state).toBe("paused");
		expect(r.pendingTimers()).toBe(0);
	});

	test("back before the grace ends: the same stream, no timer left", async () => {
		const r = await connected();
		r.hub.setHidden(true);
		await r.advance(5_000);
		r.hub.setHidden(false);
		expect(r.pendingTimers()).toBe(0);
		await r.advance(HIDDEN_GRACE_MS * 2);
		expect(r.opened).toHaveLength(1);
		expect(r.live()).toHaveLength(1);
	});

	test("saying hidden again does not restart the grace", async () => {
		const r = await connected();
		r.hub.setHidden(true);
		await r.advance(HIDDEN_GRACE_MS - 1_000);
		r.hub.setHidden(true);
		await r.advance(1_000);
		expect(r.live()).toHaveLength(0);
	});

	test("visible again: reopens from the cursor and tells resumed", async () => {
		const r = await connected();
		r.hub.setHidden(true);
		await r.advance(HIDDEN_GRACE_MS);
		r.hub.setHidden(false);
		await r.hello("b");
		expect(r.sets.at(-1)?.topics).toEqual([
			expect.objectContaining({ sinceSeq: 2 }),
		]);
		expect(r.resumed()).toBe(1);
	});

	test("a transcript topic closes too and is asked for from its offset on return", async () => {
		const r = rig();
		let got = "";
		const key = "out:p1:r:events.jsonl#100";
		r.hub.runOutput({ project: "p1", runId: "r", offset: 100 }, (f) => {
			if (f.kind === "delta") got += f.chunk;
		});
		await r.hello("a");
		const delta = (chunk: string, offset: number): StreamFrame => ({
			kind: "output",
			topic: key,
			project: "p1",
			runId: "r",
			frame: { kind: "delta", chunk, offset },
		});
		r.send(delta("one ", 130));
		r.hub.setHidden(true);
		await r.advance(HIDDEN_GRACE_MS);
		expect(r.live()).toHaveLength(0);
		r.hub.setHidden(false);
		await r.hello("b");
		expect(r.sets.at(-1)?.topics).toEqual([
			expect.objectContaining({ kind: "runOutput", offset: 130 }),
		]);
		r.send(delta("one ", 130));
		r.send(delta("two", 150));
		expect(got).toBe("one two");
	});

	test("a page that loaded hidden never dials until it is shown", async () => {
		const r = rig();
		r.hub.setHidden(true, { now: true });
		r.watch();
		r.hub.hold();
		await r.advance(HIDDEN_GRACE_MS * 3);
		expect(r.opened).toHaveLength(0);
		expect(r.hub.state).toBe("paused");
		r.hub.setHidden(false);
		expect(r.opened).toHaveLength(1);
	});

	test("another tab asking for room: a hidden tab lets go at once, a visible one keeps its stream", async () => {
		const r = await connected();
		r.hub.yieldIfHidden();
		expect(r.live()).toHaveLength(1);
		r.hub.setHidden(true);
		r.hub.yieldIfHidden();
		expect(r.live()).toHaveLength(0);
		expect(r.pendingTimers()).toBe(0);
		r.hub.setHidden(false);
		expect(r.live()).toHaveLength(1);
	});

	test("the keep-live hook (unused today) holds the stream through both", async () => {
		const r = await connected({ keepLiveWhenHidden: () => true });
		r.hub.setHidden(true);
		await r.advance(HIDDEN_GRACE_MS * 3);
		r.hub.yieldIfHidden();
		expect(r.live()).toHaveLength(1);
		// it is for hidden tabs only: a page being left always lets go
		r.hub.pause("page");
		expect(r.live()).toHaveLength(0);
	});

	test("hidden and left: both reasons must clear before it dials", async () => {
		const r = await connected();
		r.hub.setHidden(true);
		await r.advance(HIDDEN_GRACE_MS);
		r.hub.pause("page");
		r.hub.unpause("page");
		expect(r.live()).toHaveLength(0);
		r.hub.setHidden(false);
		expect(r.live()).toHaveLength(1);
	});

	test("every dial is announced, so other tabs can be asked to make room", async () => {
		const r = await connected();
		expect(r.dials()).toBe(1);
		r.hub.pause("page");
		r.hub.unpause("page");
		expect(r.dials()).toBe(2);
	});
});

describe("how long an outage has lasted", () => {
	test("counts from the return, not from the last frame before a deliberate close", async () => {
		const r = await connected();
		const contact = r.hub.lastContactAt as number;
		expect(r.hub.outageSince).toBe(contact);
		r.hub.setHidden(true);
		await r.advance(HIDDEN_GRACE_MS + 10 * 60_000);
		r.hub.setHidden(false);
		expect(r.hub.outageSince).toBeGreaterThan(contact + 10 * 60_000);
		// what the banner would quote as the last contact stays the truth
		expect(r.hub.lastContactAt).toBe(contact);
	});

	test("an outage that began after the return counts from the last frame", async () => {
		const r = await connected();
		r.hub.pause("page");
		await r.advance(60_000);
		r.hub.unpause("page");
		await r.advance(5_000);
		await r.hello("b");
		expect(r.hub.outageSince).toBe(r.hub.lastContactAt);
	});
});
