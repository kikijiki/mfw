import { describe, expect, setSystemTime, test } from "bun:test";
import { followConnection, type LiveStatus } from "./live";
import {
	getLiveHub,
	type HubTransport,
	type LiveClient,
	LiveHub,
	MAX_RUN_OUTPUT_TOPICS,
	type StreamFrame,
	type StreamHandlers,
	type WireTopic,
} from "./live-hub";
import { onServerBack, tellServerBack } from "./starting";

/** The hub on a fake transport and a fake clock: every timer waits for the test. */
function rig(
	opts: {
		random?: () => number;
		now?: () => number;
		onServerBack?: (fn: () => void) => () => void;
	} = {},
) {
	const opened: Array<{ handlers: StreamHandlers; closed: boolean }> = [];
	const sets: Array<{ streamId: string; topics: WireTopic[] }> = [];
	let failSet: unknown = null;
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
		async setTopics(streamId, topics) {
			sets.push({ streamId, topics });
			if (failSet) throw failSet;
		},
	};
	const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
	let unauthorized: () => void = () => {};
	const hub = new LiveHub(transport, {
		onServerBack: opts.onServerBack,
		random: opts.random ?? (() => 0.5),
		now: opts.now ?? (() => 1000),
		setTimer: (fn, ms) => {
			const t = { fn, ms, live: true };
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
	const live = () => opened.filter((c) => !c.closed);
	return {
		hub,
		opened,
		sets,
		live,
		failSets: (e: unknown) => {
			failSet = e;
		},
		unauthorized: () => unauthorized(),
		/** Run every timer that is due (a tick, not a clock). */
		tick: async () => {
			for (const t of [...timers]) {
				if (!t.live) continue;
				t.live = false;
				t.fn();
			}
			await Promise.resolve();
			await Promise.resolve();
		},
		timers,
		hello: (id = "s1") => {
			live().at(-1)?.handlers.onFrame({ kind: "hello", streamId: id, ts: 1 });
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
const out = (runId: string, offset: number, topic: string): StreamFrame => ({
	kind: "output",
	topic,
	project: "p1",
	runId,
	frame: { kind: "delta", chunk: "x", offset },
});

describe("a topic's key does not grow with a desk's name", () => {
	test("short names are in the key as they are; a long one is stood in for, within the server's 200", async () => {
		const long = "n".repeat(600);
		const other = `${"n".repeat(599)}m`;
		const emoji = "\u{1F600}".repeat(600);
		const r = rig();
		const seen: number[] = [];
		for (const name of ["p1", long, other, emoji]) {
			r.hub.events(name, 0, (f) => f.kind === "event" && seen.push(1));
			r.hub.runOutput(
				{ project: name, runId: "01JABCDEF0123456789ABCDEFG", offset: 7 },
				() => {},
			);
		}
		r.hello();
		await r.tick();
		const sent = r.sets.at(-1)?.topics ?? [];
		expect(sent).toHaveLength(8);
		expect(new Set(sent.map((t) => t.key)).size).toBe(8);
		for (const t of sent) expect(t.key.length).toBeLessThanOrEqual(200);
		expect(sent[0]?.key).toBe("events:p1");
		// the project itself still travels whole: it is what the server finds the desk by
		expect(sent.map((t) => ("project" in t ? t.project : ""))).toContain(long);
		// and a frame tagged with the key reaches the long desk's listener
		const key = sent.find(
			(t) => t.kind === "events" && t.project === long,
		)?.key;
		r.send({ ...ev(1), topic: key as string, project: long } as StreamFrame);
		expect(seen).toEqual([1]);
	});
});

describe("refcounted, deduped topics", () => {
	test("two listeners of one project share one topic; it goes when the last leaves", async () => {
		const r = rig();
		const a: number[] = [];
		const b: number[] = [];
		r.hub.hold(); // the shell's own hold keeps the stream open
		const offA = r.hub.events(
			"p1",
			0,
			(f) => f.kind === "event" && a.push(f.event.seq),
		);
		const offB = r.hub.events(
			"p1",
			0,
			(f) => f.kind === "event" && b.push(f.event.seq),
		);
		expect(r.hub.topicKeys).toEqual(["events:p1"]);
		r.hello();
		await r.tick();
		r.send(ev(1));
		expect([a, b]).toEqual([[1], [1]]);
		offA();
		r.send(ev(2));
		expect([a, b]).toEqual([[1], [1, 2]]);
		expect(r.hub.topicKeys).toEqual(["events:p1"]);
		offB();
		expect(r.hub.topicKeys).toEqual([]);
		await r.tick();
		expect(r.sets.at(-1)?.topics).toEqual([]);
	});

	test("many topics, one connection", () => {
		const r = rig();
		for (let i = 0; i < 7; i++) r.hub.events(`p${i}`, 0, () => {});
		r.hub.usage(() => {});
		for (let i = 0; i < 2; i++)
			r.hub.runOutput({ project: "p0", runId: `r${i}`, offset: 0 }, () => {});
		expect(r.opened).toHaveLength(1);
		expect(r.live()).toHaveLength(1);
	});

	test("the set is sent once per tick, whole, with the cursors", async () => {
		const r = rig();
		r.hub.events("p1", 10, () => {});
		r.hello();
		await r.tick();
		r.hub.events("p2", 5, () => {});
		r.hub.usage(() => {});
		r.hub.runOutput({ project: "p1", runId: "r", offset: 40 }, () => {});
		await r.tick();
		const last = r.sets.at(-1);
		expect(last?.streamId).toBe("s1");
		expect(last?.topics.map((t) => t.key)).toEqual([
			"events:p1",
			"events:p2",
			"usage",
			"out:p1:r:events.jsonl#40",
		]);
		expect(r.sets.filter((s) => s.topics.length === 4)).toHaveLength(1);
	});

	test("a stream with nothing to carry is closed, and wakes on the next subscriber", () => {
		const r = rig();
		const off = r.hub.usage(() => {});
		expect(r.live()).toHaveLength(1);
		off();
		expect(r.live()).toHaveLength(0);
		r.hub.usage(() => {});
		expect(r.live()).toHaveLength(1);
		expect(r.opened).toHaveLength(2);
	});

	test("a hold keeps the stream open without topics", () => {
		const r = rig();
		const release = r.hub.hold();
		expect(r.live()).toHaveLength(1);
		release();
		expect(r.live()).toHaveLength(0);
	});
});

describe("reconnected: the stream came back and carries the topics again", () => {
	const watch = () => {
		const r = rig();
		let times = 0;
		const off = r.hub.onReconnected(() => {
			times += 1;
		});
		r.hub.events("p1", 0, () => {});
		return { r, off, times: () => times };
	};

	test("not for the first connection", async () => {
		const w = watch();
		w.r.hello("s1");
		await w.r.tick();
		expect(w.times()).toBe(0);
	});

	test("once per comeback, and only after the new stream took the set (so nothing falls between)", async () => {
		const w = watch();
		w.r.hello("s1");
		await w.r.tick();
		w.r.drop();
		await w.r.tick();
		w.r.hello("s2");
		// the set is on its way, not taken yet
		expect(w.times()).toBe(0);
		await w.r.tick();
		expect(w.times()).toBe(1);
		// later changes of the set are not comebacks
		w.r.hub.usage(() => {});
		await w.r.tick();
		expect(w.times()).toBe(1);
		w.r.drop();
		await w.r.tick();
		w.r.hello("s3");
		await w.r.tick();
		expect(w.times()).toBe(2);
	});

	test("a comeback whose set was refused is still owed when it succeeds; a listener can leave", async () => {
		const w = watch();
		w.r.hello("s1");
		await w.r.tick();
		w.r.drop();
		await w.r.tick();
		w.r.failSets({ data: { code: "TOO_MANY_REQUESTS" } });
		w.r.hello("s2");
		await w.r.tick();
		expect(w.times()).toBe(0);
		w.r.failSets(null);
		await w.r.tick();
		expect(w.times()).toBe(1);
		w.off();
		w.r.drop();
		await w.r.tick();
		w.r.hello("s3");
		await w.r.tick();
		expect(w.times()).toBe(1);
	});
});

describe("signals: facts that are not audit events", () => {
	const signal = (seq: number): StreamFrame => ({
		kind: "events",
		topic: "events:p1",
		project: "p1",
		frame: { kind: "signal", name: "owner.seen", seq, at: 5 },
	});

	test("a signal reaches the listener every time and never moves the resume cursor", async () => {
		const r = rig();
		const kinds: string[] = [];
		r.hub.events("p1", 5, (f) => kinds.push(f.kind));
		r.hello();
		await r.tick();
		// a signal with a seq at or below the cursor is still told (it is not an event)
		r.send(signal(3));
		r.send(signal(3));
		r.send(ev(6));
		r.send(signal(99));
		// the next event is still the next one: the signal's seq did not become the cursor
		r.send(ev(7));
		expect(kinds).toEqual(["signal", "signal", "event", "signal", "event"]);
		// a redial resumes from the last EVENT, not from a signal
		r.drop();
		await r.tick();
		r.hello("s2");
		await r.tick();
		expect(r.sets.at(-1)?.topics).toEqual([
			expect.objectContaining({ kind: "events", sinceSeq: 7 }),
		]);
	});
});

describe("resume: resubscribe after a reconnect, no duplicate, no gap", () => {
	test("the new stream is told the cursors the hub reached", async () => {
		const r = rig();
		const seen: number[] = [];
		r.hub.events("p1", 0, (f) => f.kind === "event" && seen.push(f.event.seq));
		let bytes = 0;
		r.hub.runOutput({ project: "p1", runId: "r", offset: 100 }, (f) => {
			if (f.kind === "delta") bytes = f.offset;
		});
		r.hello("a");
		await r.tick();
		r.send(ev(1));
		r.send(ev(2));
		r.send(out("r", 130, "out:p1:r:events.jsonl#100"));
		r.drop(new Error("network"));
		expect(r.live()).toHaveLength(0);
		await r.tick(); // the backoff timer
		expect(r.live()).toHaveLength(1);
		r.hello("b");
		await r.tick();
		expect(r.sets.at(-1)).toEqual({
			streamId: "b",
			topics: [
				{ kind: "events", key: "events:p1", project: "p1", sinceSeq: 2 },
				{
					kind: "runOutput",
					key: "out:p1:r:events.jsonl#100",
					project: "p1",
					runId: "r",
					file: "events.jsonl",
					offset: 130,
				},
			],
		});
		// The server replays 2 (overlap) then 3: only 3 is new.
		r.send(ev(2));
		r.send(ev(3));
		r.send(out("r", 130, "out:p1:r:events.jsonl#100"));
		r.send(out("r", 150, "out:p1:r:events.jsonl#100"));
		expect(seen).toEqual([1, 2, 3]);
		expect(bytes).toBe(150);
	});

	test("a gap behind the cursor is dropped, one ahead is delivered once", async () => {
		const r = rig();
		const kinds: string[] = [];
		r.hub.events("p1", 5, (f) => kinds.push(f.kind));
		r.hello();
		await r.tick();
		const gap = (lastSeq: number): StreamFrame => ({
			kind: "events",
			topic: "events:p1",
			project: "p1",
			frame: { kind: "gap", fromSeq: 0, lastSeq },
		});
		r.send(gap(4));
		r.send(gap(9));
		r.send(gap(9));
		r.send(ev(10));
		expect(kinds).toEqual(["gap", "event"]);
	});

	test("a finished transcript is not asked for again", async () => {
		const r = rig();
		const got: string[] = [];
		r.hub.runOutput({ project: "p1", runId: "r", offset: 0 }, (f) =>
			got.push(f.kind),
		);
		r.hello("a");
		await r.tick();
		r.send({
			kind: "output",
			topic: "out:p1:r:events.jsonl#0",
			project: "p1",
			runId: "r",
			frame: { kind: "end", state: "completed", offset: 9 },
		});
		expect(got).toEqual(["end"]);
		r.drop(new Error("x"));
		await r.tick();
		r.hello("b");
		await r.tick();
		expect(r.sets.at(-1)?.topics).toEqual([]);
	});

	test("a topic the server stopped is told so, and retried on a fresh stream", async () => {
		const r = rig();
		const got: string[] = [];
		r.hub.events("gone", 0, (f) => got.push(f.kind));
		r.hello("a");
		await r.tick();
		r.send({ kind: "topic_error", topic: "events:gone", code: "not_found" });
		expect(got).toEqual(["error"]);
		r.drop(new Error("x"));
		await r.tick();
		r.hello("b");
		await r.tick();
		expect(r.sets.at(-1)?.topics.map((t) => t.key)).toEqual(["events:gone"]);
	});

	test("frames of a connection that was replaced are ignored", async () => {
		const r = rig();
		const seen: number[] = [];
		r.hub.events("p1", 0, (f) => f.kind === "event" && seen.push(f.event.seq));
		r.hello("a");
		const stale = r.live().at(-1) as { handlers: StreamHandlers };
		r.drop(new Error("x"));
		await r.tick();
		r.hello("b");
		stale.handlers.onFrame(ev(99));
		stale.handlers.onDown(new Error("late"));
		expect(seen).toEqual([]);
		expect(r.hub.state).toBe("connected");
	});
});

describe("reconnect: jittered backoff", () => {
	test("delays grow, stay inside their jitter window, and reset after a hello", async () => {
		for (const random of [0, 0.999]) {
			const r = rig({ random: () => random });
			r.hub.usage(() => {});
			const delays: number[] = [];
			for (let i = 0; i < 4; i++) {
				r.drop(new Error("x"));
				const t = r.timers.filter((t) => t.live).at(-1);
				delays.push(t?.ms ?? -1);
				await r.tick();
			}
			const ceilings = [500, 1000, 2000, 4000];
			delays.forEach((d, i) => {
				const c = ceilings[i] as number;
				expect(d).toBeGreaterThanOrEqual(c / 2);
				expect(d).toBeLessThanOrEqual(c);
			});
			r.hello();
			r.drop(new Error("x"));
			expect(r.timers.filter((t) => t.live).at(-1)?.ms).toBeLessThanOrEqual(
				500,
			);
		}
	});

	test("the delay is capped", async () => {
		const r = rig({ random: () => 0.999 });
		r.hub.usage(() => {});
		let last = 0;
		for (let i = 0; i < 12; i++) {
			r.drop(new Error("x"));
			last = r.timers.filter((t) => t.live).at(-1)?.ms ?? 0;
			await r.tick();
		}
		expect(last).toBeLessThanOrEqual(30_000);
		expect(last).toBeGreaterThan(14_000);
	});

	test("state goes connecting, connected, down, connected", async () => {
		const r = rig();
		const states: string[] = [r.hub.state];
		r.hub.onState(() => states.push(r.hub.state));
		r.hub.usage(() => {});
		r.hello();
		r.drop(new Error("x"));
		await r.tick();
		r.hello();
		expect(states).toEqual(["connecting", "connected", "down", "connected"]);
		expect(r.hub.lastContactAt).toBe(1000);
	});

	test("reconnect() dials now and forgets the backoff", () => {
		const r = rig();
		r.hub.usage(() => {});
		r.drop(new Error("x"));
		expect(r.live()).toHaveLength(0);
		r.hub.reconnect();
		expect(r.live()).toHaveLength(1);
	});
});

describe("signed out", () => {
	test("a refused credential stops the hub: no redial, ever", async () => {
		const r = rig();
		r.hub.usage(() => {});
		r.hello();
		r.unauthorized();
		expect(r.hub.state).toBe("signed-out");
		expect(r.live()).toHaveLength(0);
		await r.tick();
		r.hub.events("p1", 0, () => {});
		expect(r.live()).toHaveLength(0);
		expect(r.opened).toHaveLength(1);
		expect(r.timers.filter((t) => t.live)).toHaveLength(0);
	});

	test("a 401 on the stream, or on the topic call, is the same", async () => {
		const a = rig();
		a.hub.usage(() => {});
		a.drop({ data: { httpStatus: 401 } });
		expect(a.hub.state).toBe("signed-out");

		const b = rig();
		b.hub.usage(() => {});
		b.hello();
		await b.tick();
		b.failSets({ data: { code: "UNAUTHORIZED", httpStatus: 401 } });
		b.hub.events("p1", 0, () => {});
		await b.tick();
		await b.tick();
		expect(b.hub.state).toBe("signed-out");
		expect(b.timers.filter((t) => t.live)).toHaveLength(0);
	});

	test("a refused topic is not a sign-out", async () => {
		const r = rig();
		r.hub.usage(() => {});
		r.hello();
		await r.tick();
		r.failSets({ data: { code: "FORBIDDEN", httpStatus: 403 } });
		r.hub.events("p1", 0, () => {});
		await r.tick();
		await r.tick();
		expect(r.hub.state).toBe("connected");
	});

	test("a lost stream (NOT_FOUND on the topic call) starts over on a new one", async () => {
		const r = rig();
		r.hub.usage(() => {});
		r.hello("a");
		await r.tick();
		r.failSets({ data: { code: "NOT_FOUND", httpStatus: 404 } });
		r.hub.events("p1", 0, () => {});
		await r.tick();
		await r.tick();
		expect(r.hub.state).toBe("down");
		r.failSets(null);
		await r.tick();
		expect(r.live()).toHaveLength(1);
	});
});

describe("caps", () => {
	test(`the ${MAX_RUN_OUTPUT_TOPICS + 1}th transcript is refused here and never sent`, async () => {
		const r = rig();
		const verdicts: string[] = [];
		for (let i = 0; i < MAX_RUN_OUTPUT_TOPICS + 1; i++)
			r.hub.runOutput({ project: "p1", runId: `r${i}`, offset: 0 }, (f) => {
				if (f.kind === "error") verdicts.push(`${i}:${f.code}`);
			});
		r.hello();
		await r.tick();
		expect(verdicts).toEqual([`${MAX_RUN_OUTPUT_TOPICS}:too_many`]);
		expect(r.sets.at(-1)?.topics).toHaveLength(MAX_RUN_OUTPUT_TOPICS);
	});
});

describe("the server has just answered", () => {
	test("it is dialled at once, whatever the backoff, and the outage counted from now", async () => {
		const r = rig();
		const release = r.hub.hold();
		r.hello();
		for (let i = 0; i < 8; i++) {
			r.drop();
			await r.tick();
		}
		r.drop();
		const before = r.opened.length;
		const waiting = r.timers.filter((t) => t.live).at(-1);
		expect(waiting?.ms).toBeGreaterThan(5_000);
		let told = 0;
		r.hub.onAnswered(() => told++);
		r.hub.answered();
		expect(r.opened.length).toBe(before + 1);
		expect(waiting?.live).toBe(false);
		expect(r.hub.outageSince).toBe(1000);
		expect(told).toBe(1);
		// Should it fail after all, the redials start small again.
		r.drop();
		expect(r.timers.filter((t) => t.live).at(-1)?.ms).toBeLessThanOrEqual(500);
		release();
	});

	test("a signed-out desk is not dialled for it", () => {
		const r = rig();
		const release = r.hub.hold();
		r.unauthorized();
		const before = r.opened.length;
		r.hub.answered();
		expect(r.opened.length).toBe(before);
		expect(r.hub.state).toBe("signed-out");
		release();
	});

	test("a hub that is put away stops listening, and so does whoever lets go", () => {
		let left = 0;
		const r = rig({
			onServerBack: () => () => {
				left++;
			},
		});
		r.hub.dispose();
		expect(left).toBe(1);
		let told = 0;
		const stop = onServerBack(() => told++);
		tellServerBack();
		stop();
		tellServerBack();
		expect(told).toBe(1);
	});

	test("the tab's own hub hears of it", () => {
		let opens = 0;
		const client = {
			live: {
				stream: {
					subscribe: () => {
						opens++;
						return { unsubscribe: () => {} };
					},
				},
				subscribe: { mutate: async () => ({}) },
			},
		} as unknown as LiveClient;
		const hub = getLiveHub(client);
		const release = hub.hold();
		expect(opens).toBe(1);
		tellServerBack();
		expect(opens).toBe(2);
		release();
		hub.dispose();
		tellServerBack();
		expect(opens).toBe(2);
	});
});

describe("what the desk says of the line", () => {
	/** The desk's account of the line, over a hub on a fake transport and a set clock. */
	function line() {
		const start = Date.UTC(2027, 0, 20, 12);
		setSystemTime(new Date(start));
		const r = rig({ now: () => Date.now() });
		const release = r.hub.hold();
		const said: { status: LiveStatus } = { status: "connected" };
		const wasOffline = { current: false };
		let caughtUp = 0;
		const follow = followConnection(
			r.hub,
			{
				status: (next) => {
					said.status = typeof next === "function" ? next(said.status) : next;
				},
				signedOut: () => {},
				lastContact: () => {},
			},
			{ servable: () => true, wasOffline, caughtUp: () => caughtUp++ },
		);
		let at = start;
		return {
			r,
			said,
			caughtUp: () => caughtUp,
			later(ms: number) {
				at += ms;
				setSystemTime(new Date(at));
				follow.check();
			},
			stop() {
				follow.stop();
				release();
				setSystemTime();
			},
		};
	}

	test("long down it is offline; the moment the server answers it no longer says so", () => {
		const l = line();
		try {
			l.r.hello();
			l.r.drop();
			l.later(31_000);
			expect(l.said.status).toBe("offline");
			l.r.hub.answered();
			expect(l.said.status).toBe("reconnecting");
			l.r.hello("s2");
			expect(l.said.status).toBe("connected");
			expect(l.caughtUp()).toBe(1);
		} finally {
			l.stop();
		}
	});

	/** How many timers the line's account arms while `run` runs. */
	function armed(run: () => void): number {
		const real = globalThis.setTimeout;
		let count = 0;
		globalThis.setTimeout = ((fn: () => void, ms?: number) => {
			count++;
			return real(fn, ms);
		}) as typeof setTimeout;
		try {
			run();
		} finally {
			globalThis.setTimeout = real;
		}
		return count;
	}

	test("a first dial still under way is watched from the answer on: unanswered, it is an outage", () => {
		const l = line();
		try {
			// Never greeted: answered, it goes from dialling to dialling, which no state change tells.
			expect(armed(() => l.r.hub.answered())).toBeGreaterThan(0);
			l.later(31_000);
			expect(l.said.status).toBe("offline");
		} finally {
			l.stop();
		}
	});

	test("once stopped, nothing it had timed says anything", async () => {
		const l = line();
		try {
			l.r.hello();
			l.r.drop();
			// Half a second short of saying so: that is what is timed.
			l.later(1_000);
			l.stop();
			setSystemTime(new Date(Date.UTC(2027, 0, 20, 12, 5)));
			await Bun.sleep(700);
			expect(l.said.status).toBe("connected");
		} finally {
			setSystemTime();
		}
	});

	test("a redial that fails after the answer is no outage until it has lasted one", () => {
		const l = line();
		try {
			l.r.hello();
			l.r.drop();
			l.later(31_000);
			l.r.hub.answered();
			l.r.drop();
			l.later(1_000);
			expect(l.said.status).toBe("reconnecting");
			l.later(30_000);
			expect(l.said.status).toBe("offline");
		} finally {
			l.stop();
		}
	});
});
