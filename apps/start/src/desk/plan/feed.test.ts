import { describe, expect, test } from "bun:test";
import type { LiveEnvelope } from "../../lib/live";
import { PlanFeed, type PlanSinks } from "./feed";

/** A fake clock and a fake channel, so the test drives time and events itself. */
function rig(project = "harbor") {
	let now = 0;
	const timers = new Map<number, { at: number; fn: () => void }>();
	let nextId = 1;
	const listeners = new Set<(e: LiveEnvelope) => void>();
	const calls = {
		refetch: 0,
		beat: [] as string[],
		land: [] as string[],
		strip: 0,
	};
	const sinks: PlanSinks = {
		project,
		beat: (k) => calls.beat.push(k),
		land: (k) => calls.land.push(k),
		strip: () => calls.strip++,
		refetch: () => calls.refetch++,
	};
	const feed = new PlanFeed(sinks, {
		set: (fn, ms) => {
			const id = nextId++;
			timers.set(id, { at: now + ms, fn });
			return id;
		},
		clear: (id) => void timers.delete(id as number),
	});
	const onEnvelope = (l: (e: LiveEnvelope) => void) => {
		listeners.add(l);
		return () => void listeners.delete(l);
	};
	const advance = (ms: number) => {
		now += ms;
		for (const [id, t] of [...timers])
			if (t.at <= now) {
				timers.delete(id);
				t.fn();
			}
	};
	const send = (type: string, p = project) => {
		for (const l of listeners)
			l({
				project: p,
				event: { type, ts: now, taskId: "T-1", runId: "r1", seq: 1 } as never,
			});
	};
	return { feed, onEnvelope, advance, send, calls, timers, listeners };
}

describe("the plan's live feed", () => {
	test("a burst of events reads the plan once, 300 ms after the first", () => {
		const r = rig();
		r.feed.attach(r.onEnvelope);
		for (let i = 0; i < 30; i++) r.send("task.status_changed");
		expect(r.calls.refetch).toBe(0);
		r.advance(299);
		expect(r.calls.refetch).toBe(0);
		r.advance(1);
		expect(r.calls.refetch).toBe(1);
		r.advance(1000);
		expect(r.calls.refetch).toBe(1);
	});

	test("the next burst reads it once more", () => {
		const r = rig();
		r.feed.attach(r.onEnvelope);
		r.send("task.created");
		r.advance(300);
		r.send("task.created");
		r.advance(300);
		expect(r.calls.refetch).toBe(2);
	});

	test("new sinks on a re-render neither clear the timer nor subscribe again", () => {
		const r = rig();
		r.feed.attach(r.onEnvelope);
		r.send("task.created");
		for (let i = 0; i < 5; i++) r.feed.sinks = { ...r.feed.sinks };
		expect(r.listeners.size).toBe(1);
		expect(r.timers.size).toBe(1);
		r.advance(300);
		expect(r.calls.refetch).toBe(1);
	});

	test("detaching clears the timer and the listener; nothing fires after", () => {
		const r = rig();
		const off = r.feed.attach(r.onEnvelope);
		r.send("task.created");
		off();
		expect(r.listeners.size).toBe(0);
		expect(r.timers.size).toBe(0);
		r.advance(1000);
		expect(r.calls.refetch).toBe(0);
	});

	test("events of another desk and events that are not about work do nothing", () => {
		const r = rig();
		r.feed.attach(r.onEnvelope);
		r.send("task.created", "other");
		r.send("scheduler.paused");
		r.advance(1000);
		expect(r.calls.refetch).toBe(0);
		expect(r.calls.beat).toEqual([]);
	});

	test("an event draws its beat and strip count, and a merge its landing", () => {
		const r = rig();
		r.feed.attach(r.onEnvelope);
		r.send("run.activity_changed");
		r.send("merge.completed");
		expect(r.calls.beat).toEqual(["T-1"]);
		expect(r.calls.strip).toBe(1);
		expect(r.calls.land).toEqual(["T-1"]);
	});
});
