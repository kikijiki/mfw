import { describe, expect, test } from "bun:test";
import { type Pulse, pulseSchema } from "@mfw/daemon/lead/pulse";
import type { LiveEnvelope } from "../../lib/live";
import { BeatEngine } from "./engine";
import { runKey, SERIES_BUCKET_MS, TOTAL_KEY, taskKey } from "./series";
import { pulseOf, seriesSlot } from "./useDeskBeats";

/** A fake clock and a fake channel: the test drives time and events itself. */
function rig(project = "harbor") {
	let now = 10_000_000;
	let nextId = 1;
	const timers = new Map<number, { at: number; fn: () => void }>();
	const listeners = new Set<(e: LiveEnvelope) => void>();
	const engine = new BeatEngine({
		project,
		now: () => now,
		clock: {
			now: () => now,
			setTimeout: (fn, ms) => {
				const id = nextId++;
				timers.set(id, { at: now + ms, fn });
				return id;
			},
			clearTimeout: (id) => void timers.delete(id as number),
		},
	});
	const refetches: number[] = [];
	engine.sinks = { refetch: () => refetches.push(now) };
	const onEnvelope = (l: (e: LiveEnvelope) => void) => {
		listeners.add(l);
		return () => void listeners.delete(l);
	};
	const advance = (ms: number) => {
		const end = now + ms;
		for (;;) {
			const due = [...timers].filter(([, t]) => t.at <= end);
			if (due.length === 0) break;
			due.sort((a, b) => a[1].at - b[1].at);
			const [id, t] = due[0] as [number, { at: number; fn: () => void }];
			timers.delete(id);
			now = Math.max(now, t.at);
			t.fn();
		}
		now = end;
	};
	const send = (
		type: string,
		over: Record<string, unknown> = {},
		p = project,
	) => {
		for (const l of [...listeners])
			l({
				project: p,
				event: {
					type,
					ts: now,
					seq: 1,
					taskId: "T-1",
					runId: "r1",
					payload: {},
					...over,
				} as never,
			});
	};
	return {
		engine,
		onEnvelope,
		advance,
		send,
		refetches,
		listeners,
		timers,
		at: () => now,
	};
}

describe("no beat without an event", () => {
	test("a quiet engine never moves, however much time passes", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		let notes = 0;
		r.engine.subscribe("beat:T-1", () => notes++);
		r.engine.subscribe(runKey("r1"), () => notes++);
		r.advance(10 * 60_000);
		expect(notes).toBe(0);
		expect(r.engine.beatOf("T-1")).toBe(0);
		expect(r.engine.counts(runKey("r1")).every((c) => c === 0)).toBe(true);
		expect(r.timers.size).toBe(0);
	});

	test("an event for another project, or one that is not activity, moves nothing", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.send("run.activity_changed", {}, "elsewhere");
		r.send("scheduler.paused");
		r.send("budget.threshold");
		expect(r.engine.beatOf("T-1")).toBe(0);
		expect(r.engine.counts(TOTAL_KEY).every((c) => c === 0)).toBe(true);
	});

	test("an unchanged token total moves nothing", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		const s = (n: number) =>
			r.send("run.usage_sampled", { payload: { tokensIn: n, tokensOut: 0 } });
		const total = () =>
			r.engine.counts(runKey("r1")).reduce((a, c) => a + c, 0);
		s(100); // the first sample: a baseline, no beat, nothing counted
		r.advance(2000);
		expect(r.engine.beatOf("T-1")).toBe(0);
		expect(total()).toBe(0);
		s(150); // a rise: one beat
		r.advance(2000);
		expect(r.engine.beatOf("T-1")).toBe(1);
		expect(total()).toBe(1);
		s(150);
		s(150); // equal: silence
		r.advance(2000);
		expect(r.engine.beatOf("T-1")).toBe(1);
		expect(total()).toBe(1);
		s(20); // a reset: a new baseline, silence
		r.advance(2000);
		expect(r.engine.beatOf("T-1")).toBe(1);
		s(30); // the next rise beats again
		r.advance(2000);
		expect(r.engine.beatOf("T-1")).toBe(2);
		expect(total()).toBe(2);
	});

	test("1,000 token samples in a burst are at most two beats", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		for (let i = 1; i <= 1000; i++)
			r.send("run.usage_sampled", { payload: { tokensIn: i, tokensOut: 0 } });
		r.advance(5000);
		expect(r.engine.beatOf("T-1")).toBeLessThanOrEqual(2);
		expect(r.engine.beatOf("T-1")).toBeGreaterThanOrEqual(1);
	});

	test("agent text in an event is never kept: nothing but numbers lives in the engine", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.send("run.activity_changed", {
			payload: { question: "SO MUCH WORK RIGHT NOW" },
		});
		expect(JSON.stringify([...r.engine.counts(runKey("r1"))])).not.toContain(
			"WORK",
		);
		expect(JSON.stringify(r.engine)).not.toContain("SO MUCH");
	});
});

describe("batching: at most one beat per task per 800 ms", () => {
	test("the first event beats at once, a burst of 1,000 becomes one trailing beat", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		let notes = 0;
		r.engine.subscribe("beat:T-1", () => notes++);
		for (let i = 0; i < 1000; i++) r.send("run.activity_changed");
		expect(r.engine.beatOf("T-1")).toBe(1);
		r.advance(799);
		expect(r.engine.beatOf("T-1")).toBe(1);
		r.advance(1);
		expect(r.engine.beatOf("T-1")).toBe(2);
		r.advance(10_000);
		expect(r.engine.beatOf("T-1")).toBe(2);
		expect(notes).toBe(2);
	});

	test("a steady 20 events per second is still at most 1.25 beats per second", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		for (let t = 0; t < 20_000; t += 50) {
			r.send("run.activity_changed");
			r.advance(50);
		}
		r.advance(1000);
		// 20 s / 800 ms = 25 windows; one beat each at most
		expect(r.engine.beatOf("T-1")).toBeLessThanOrEqual(26);
		expect(r.engine.beatOf("T-1")).toBeGreaterThanOrEqual(24);
	});

	test("tasks are batched separately", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.send("run.activity_changed", { taskId: "T-1", runId: "r1" });
		r.send("run.activity_changed", { taskId: "T-2", runId: "r2" });
		r.send("run.activity_changed", { taskId: "T-1", runId: "r1" });
		expect(r.engine.beatOf("T-1")).toBe(1);
		expect(r.engine.beatOf("T-2")).toBe(1);
	});

	test("the plan is read again once per burst, 300 ms after the first", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		for (let i = 0; i < 30; i++) r.send("task.status_changed");
		r.advance(299);
		expect(r.refetches).toHaveLength(0);
		r.advance(1);
		expect(r.refetches).toHaveLength(1);
		r.advance(5000);
		expect(r.refetches).toHaveLength(1);
	});

	test("the landing ring is a merge event only, once per task per window", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.send("task.status_changed", { payload: { to: "done" } });
		expect(r.engine.landOf("T-1")).toBe(0);
		r.send("merge.completed");
		r.send("merge.completed");
		expect(r.engine.landOf("T-1")).toBe(1);
	});

	test("detaching drops every timer and listener", () => {
		const r = rig();
		const off = r.engine.attach(r.onEnvelope);
		r.send("run.activity_changed");
		r.send("run.activity_changed");
		off();
		expect(r.listeners.size).toBe(0);
		expect(r.timers.size).toBe(0);
	});
});

describe("the strips", () => {
	test("each real event is counted once in its run, its card and the total", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		for (let i = 0; i < 3; i++) r.send("run.activity_changed");
		r.send("run.started", { taskId: "T-2", runId: "r2" });
		const sum = (k: string) => r.engine.counts(k).reduce((a, c) => a + c, 0);
		expect(sum(runKey("r1"))).toBe(3);
		expect(sum(taskKey("T-1"))).toBe(3);
		expect(sum(runKey("r2"))).toBe(1);
		expect(sum(TOTAL_KEY)).toBe(4);
	});

	test("a strip repaints at most once per 800 ms however many events arrive", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		let paints = 0;
		r.engine.subscribe(runKey("r1"), () => paints++);
		for (let i = 0; i < 1000; i++) r.send("run.activity_changed");
		r.advance(5000);
		expect(paints).toBe(2);
		expect(r.engine.counts(runKey("r1")).at(-1)).toBe(1000);
	});

	test("a quiet agent is a flat line, and time passing alone changes no cell", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.send("run.started");
		const before = r.engine.series.version(runKey("r1"));
		r.advance(5 * SERIES_BUCKET_MS);
		expect(r.engine.series.version(runKey("r1"))).toBe(before);
		const c = r.engine.counts(runKey("r1"));
		expect(c.reduce((a, x) => a + x, 0)).toBe(1);
		expect(c.at(-1)).toBe(0); // the event slid left, nothing filled the newest cell
		const quiet = r.engine.counts(runKey("nobody"));
		expect(quiet.every((x) => x === 0)).toBe(true);
	});

	test("memory is bounded: a thousand runs keep a capped number of keys", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		for (let i = 0; i < 1000; i++)
			r.send("run.started", { runId: `r${i}`, taskId: `T-${i}` });
		expect(r.engine.series.size).toBeLessThanOrEqual(256);
	});

	test("an event stamped far in the future (a wrong clock) is not drawn as now", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.send("run.activity_changed", { ts: r.at() + 3_600_000 });
		expect(r.engine.counts(TOTAL_KEY).every((c) => c === 0)).toBe(true);
	});
});

describe("offline and hidden", () => {
	test("offline freezes: nothing paints, the clock stops, and one catch-up beat plays on return", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.send("run.activity_changed");
		r.advance(1000);
		const beat = r.engine.beatOf("T-1");
		const slot = r.engine.endSlot();
		r.engine.setOnline(false);
		expect(r.engine.isFrozen).toBe(true);
		r.advance(10 * 60_000);
		expect(r.engine.endSlot()).toBe(slot); // the strip does not slide
		r.send("run.activity_changed");
		r.send("run.activity_changed");
		r.advance(10_000);
		expect(r.engine.beatOf("T-1")).toBe(beat); // no motion without a channel
		r.engine.setOnline(true);
		expect(r.engine.beatOf("T-1")).toBe(beat + 1);
		expect(r.engine.isFrozen).toBe(false);
	});

	test("a hidden tab holds every beat and plays one on return", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.engine.setHidden(true);
		for (let i = 0; i < 50; i++) r.send("run.activity_changed");
		r.advance(5000);
		expect(r.engine.beatOf("T-1")).toBe(0);
		r.engine.setHidden(false);
		expect(r.engine.beatOf("T-1")).toBe(1);
		r.advance(5000);
		expect(r.engine.beatOf("T-1")).toBe(1);
	});

	test("coming back online while still hidden holds the beat", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.engine.setHidden(true);
		r.engine.setOnline(false);
		r.send("run.activity_changed");
		r.engine.setOnline(true);
		expect(r.engine.beatOf("T-1")).toBe(0);
		r.engine.setHidden(false);
		expect(r.engine.beatOf("T-1")).toBe(1);
	});
});

describe("seeding from lead.pulse", () => {
	const pulse = (over: Partial<Pulse> = {}): Pulse => ({
		now: 10_000_000 + 2_000,
		bucketMs: SERIES_BUCKET_MS,
		buckets: 24,
		endSlot: Math.floor((10_000_000 + 2_000) / SERIES_BUCKET_MS),
		events: ["run.started"],
		notCounted: [],
		total: Array.from({ length: 24 }, (_, i) => (i === 20 ? 3 : 0)),
		runs: [
			{
				runId: "r1",
				taskId: "T-1",
				counts: Array.from({ length: 24 }, (_, i) => (i === 20 ? 3 : 0)),
			},
		],
		tasks: [],
		truncated: false,
		...over,
	});

	test("the server's counts fill the strip, and the response is valid", () => {
		const r = rig();
		const p = pulse();
		pulseSchema.parse(p);
		r.engine.seed(p);
		expect(r.engine.counts(runKey("r1"))[20]).toBe(3);
	});

	test("a live event after the read adds to its own cell, never double-counts the read", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.engine.seed(pulse());
		r.send("run.activity_changed");
		const c = r.engine.counts(runKey("r1"));
		expect(c[20]).toBe(3);
		expect(c.at(-1)).toBe(1);
	});

	test("seeding twice is the same as once", () => {
		const r = rig();
		r.engine.seed(pulse());
		r.engine.seed(pulse());
		expect(r.engine.counts(runKey("r1"))[20]).toBe(3);
	});

	test("it corrects the engine's clock to the daemon's", () => {
		const r = rig();
		r.engine.seed(pulse({ now: 10_000_000 + 7 * 60_000 }));
		expect(r.engine.now()).toBeGreaterThanOrEqual(10_000_000 + 7 * 60_000);
	});
});

describe("the daemon's clock, not the browser's", () => {
	const CLIENT_NOW = 10_000_000;
	const pulseAt = (daemonNow: number): Pulse => ({
		now: daemonNow,
		bucketMs: SERIES_BUCKET_MS,
		buckets: 24,
		endSlot: Math.floor(daemonNow / SERIES_BUCKET_MS),
		events: [],
		notCounted: [],
		total: new Array(24).fill(0),
		runs: [],
		tasks: [],
		truncated: false,
	});
	for (const skew of [90_000, 300_000, -90_000, -300_000]) {
		test(`with the daemon ${skew / 1000} s off the browser a live event lands in the current bucket, as the screen reads it`, () => {
			const r = rig();
			r.engine.attach(r.onEnvelope);
			r.engine.seed(pulseAt(CLIENT_NOW + skew));
			// the daemon stamps events with ITS clock
			r.send("run.activity_changed", { ts: CLIENT_NOW + skew });
			// what a screen reads: the slot the hook picks while hydrated (never the browser's own `now` prop)
			const slot = seriesSlot(r.engine, CLIENT_NOW, false);
			const c = r.engine.counts(runKey("r1"), slot);
			expect(c.at(-1)).toBe(1);
			expect(c.slice(0, -1).every((x) => x === 0)).toBe(true);
			// the browser's own clock would have put it in the wrong place
			const wrong = r.engine.counts(
				runKey("r1"),
				r.engine.series.slotOf(CLIENT_NOW),
			);
			expect(wrong.at(-1)).toBe(0);
		});
	}

	test("the server render's `now` is only the fallback before there is a window", () => {
		const e = new BeatEngine({ project: "p", now: () => CLIENT_NOW });
		e.seed(pulseAt(CLIENT_NOW + 90_000));
		expect(seriesSlot(e, 5 * SERIES_BUCKET_MS, true)).toBe(5);
		expect(seriesSlot(e, 5 * SERIES_BUCKET_MS, false)).toBe(e.endSlot());
	});
});

describe("a backlog is counted, never played as motion", () => {
	test("200 events 4 minutes old across 20 tasks, delivered right after offline -> online: zero beats, the strips count them", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.engine.setOnline(false);
		r.advance(1000);
		r.engine.setOnline(true);
		const old = r.at() - 240_000;
		for (let i = 0; i < 200; i++)
			r.send("run.activity_changed", {
				ts: old,
				taskId: `T-${i % 20}`,
				runId: `r${i % 20}`,
			});
		r.advance(5000);
		for (let i = 0; i < 20; i++) expect(r.engine.beatOf(`T-${i}`)).toBe(0);
		const sum = (k: string) => r.engine.counts(k).reduce((a, c) => a + c, 0);
		expect(sum(TOTAL_KEY)).toBe(200);
		for (let i = 0; i < 20; i++) expect(sum(runKey(`r${i}`))).toBe(10);
		// the cells are in the bucket of the event's own time (4 minutes ago = 8 buckets back)
		expect(r.engine.counts(TOTAL_KEY).at(-9)).toBe(200);
	});

	test("a replayed merge plays no landing ring either", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.send("merge.completed", { ts: r.at() - 240_000 });
		expect(r.engine.landOf("T-1")).toBe(0);
	});

	test("the pulse of several desks (useDeskPulse's own function): seeded per desk, summed per bucket, frozen only when every desk is", () => {
		const NOW = 10_000_000;
		const mk = (skew: number, cells: Record<number, number>) => {
			const e = new BeatEngine({ project: "p", now: () => NOW });
			const total = new Array(24).fill(0);
			for (const [i, n] of Object.entries(cells)) total[Number(i)] = n;
			const daemonNow = NOW + skew;
			e.seed({
				now: daemonNow,
				bucketMs: SERIES_BUCKET_MS,
				buckets: 24,
				endSlot: Math.floor(daemonNow / SERIES_BUCKET_MS),
				events: [],
				notCounted: [],
				total,
				runs: [],
				tasks: [],
				truncated: false,
			});
			return e;
		};
		// two desks whose daemons disagree with the browser, and with each other
		const a = mk(90_000, { 23: 2, 20: 1 });
		const b = mk(-300_000, { 23: 5, 10: 4 });
		const idle = mk(0, {});
		const both = pulseOf([a, b], NOW, false);
		expect(both.counts[23]).toBe(7);
		expect(both.counts[20]).toBe(1);
		expect(both.counts[10]).toBe(4);
		expect(both.counts.reduce((x, y) => x + y, 0)).toBe(12);
		expect(pulseOf([a, b, idle], NOW, false).counts).toEqual(both.counts);
		expect(pulseOf([], NOW, false).counts.every((c) => c === 0)).toBe(true);
		// frozen only when every desk's channel is down
		a.setOnline(false);
		expect(pulseOf([a, b], NOW, false).frozen).toBe(false);
		b.setOnline(false);
		expect(pulseOf([a, b], NOW, false).frozen).toBe(true);
		expect(pulseOf([], NOW, false).frozen).toBe(false);
		// the slot signature changes when a desk's clock moves a bucket
		const s0 = pulseOf([idle], NOW, false).slotSig;
		const later = new BeatEngine({ project: "p", now: () => NOW + 31_000 });
		expect(pulseOf([later], NOW, false).slotSig).not.toBe(s0);
	});

	test("an event stamped now still beats at once", () => {
		const r = rig();
		r.engine.attach(r.onEnvelope);
		r.send("run.activity_changed", { ts: r.at() - 200 });
		expect(r.engine.beatOf("T-1")).toBe(1);
	});
});
