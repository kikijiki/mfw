import { describe, expect, test } from "bun:test";
import { PULSE_EVENT_TYPES, PULSE_EVENTS } from "@mfw/daemon/lead/pulse-events";
import { BeatMapper, PLAN_EVENTS, type PlanEvent } from "./beats";

const ev = (type: string, over: Partial<PlanEvent> = {}): PlanEvent => ({
	type,
	ts: 1,
	...over,
});

const SILENT = {
	beat: null,
	run: null,
	task: null,
	counted: false,
	land: null,
	refetch: false,
};

describe("what the plan reacts to", () => {
	test("an event that is not about work does nothing at all", () => {
		const m = new BeatMapper();
		for (const t of [
			"scheduler.paused",
			"main.red",
			"resource.locked",
			"rate_limit.hit",
		])
			expect(m.react(ev(t, { taskId: "T-1" }))).toEqual(SILENT);
	});

	test("a run's activity is a beat on its task and a count in its strip and its card", () => {
		const m = new BeatMapper();
		const r = m.react(
			ev("run.activity_changed", { runId: "r1", taskId: "T-1" }),
		);
		expect(r.beat).toBe("T-1");
		expect(r.run).toBe("r1");
		expect(r.task).toBe("T-1");
		expect(r.counted).toBe(true);
		expect(r.refetch).toBe(true);
		expect(r.land).toBeNull();
	});

	test("the task id may ride in the payload", () => {
		const m = new BeatMapper();
		const r = m.react(
			ev("run.started", { runId: "r1", payload: { taskId: "T-9" } }),
		);
		expect(r.beat).toBe("T-9");
	});

	test("a usage sample is a beat only when the agent did more", () => {
		const m = new BeatMapper();
		const s = (tokensIn: number, tokensOut: number) =>
			m.react(
				ev("run.usage_sampled", {
					runId: "r1",
					taskId: "T-1",
					payload: { tokensIn, tokensOut },
				}),
			);
		expect(s(100, 50)).toEqual(SILENT); // the first sample is not a delta: it only sets the baseline
		const rise = s(300, 80);
		expect(rise.beat).toBe("T-1");
		expect(rise.counted).toBe(true);
		expect(rise.refetch).toBe(false); // costs only: the plan is not read again
		expect(s(300, 80).beat).toBeNull(); // the same total: silence stays still
		expect(s(300, 80).run).toBeNull();
		expect(s(300, 80).counted).toBe(false);
		expect(s(301, 80).beat).toBe("T-1"); // any rise
	});

	test("a lower total (a reset) sets a new baseline and is silence; the next rise beats", () => {
		const m = new BeatMapper();
		const s = (n: number) =>
			m.react(
				ev("run.usage_sampled", {
					runId: "r1",
					taskId: "T-1",
					payload: { tokensIn: n, tokensOut: 0 },
				}),
			);
		s(500);
		expect(s(900).beat).toBe("T-1");
		expect(s(40)).toEqual(SILENT);
		expect(s(60).beat).toBe("T-1");
	});

	test("1,000 samples in a burst: only the rises count, and the batcher turns them into at most two beats", () => {
		const m = new BeatMapper();
		let counted = 0;
		for (let i = 0; i < 1000; i++)
			if (
				m.react(
					ev("run.usage_sampled", {
						runId: "r1",
						taskId: "T-1",
						payload: { tokensIn: i, tokensOut: 0 },
					}),
				).counted
			)
				counted++;
		expect(counted).toBe(999); // all but the first
	});

	test("a usage sample whose numbers are not numbers is silence", () => {
		const m = new BeatMapper();
		const r = m.react(
			ev("run.usage_sampled", {
				runId: "r1",
				taskId: "T-1",
				payload: { tokensIn: "999999", tokensOut: null },
			}),
		);
		expect(r).toEqual(SILENT);
	});

	test("a merge record plays the landing, counts, and reads the plan again, but is no ripple", () => {
		const m = new BeatMapper();
		const r = m.react(ev("merge.completed", { taskId: "T-2" }));
		expect(r.land).toBe("T-2");
		expect(r.counted).toBe(true);
		expect(r.beat).toBeNull();
		expect(r.refetch).toBe(true);
		// no task, no ring
		expect(m.react(ev("merge.completed")).land).toBeNull();
	});

	test("a card moving between statuses reads the plan again and beats", () => {
		const m = new BeatMapper();
		const r = m.react(ev("task.status_changed", { taskId: "T-3" }));
		expect(r.beat).toBe("T-3");
		expect(r.refetch).toBe(true);
	});

	test("the token memory is bounded", () => {
		const m = new BeatMapper();
		const sample = (id: string, n: number) =>
			m.react(
				ev("run.usage_sampled", {
					runId: id,
					taskId: "T-1",
					payload: { tokensIn: n, tokensOut: 0 },
				}),
			).counted;
		for (let i = 0; i < 5000; i++) sample(`r${i}`, 1);
		// a recent run remembers its baseline, so a higher total is a rise; the oldest was forgotten, so its next sample only sets a baseline
		expect(sample("r4999", 2)).toBe(true);
		expect(sample("r0", 2)).toBe(false);
	});
});

/**
 * THE TABLE: every event type the host emits that this feature knows, and what
 * the desk does with it. Names are the emitters' (`packages/core/src/events.ts`);
 * `lead-pulse.test.ts` fails when an emitter renames one, and this one fails
 * when the reaction to a name changes.
 */
interface Row {
	type: string;
	over?: Partial<PlanEvent>;
	beat: boolean;
	counted: boolean;
	land: boolean;
	refetch: boolean;
}
const row = (
	type: string,
	beat: boolean,
	counted: boolean,
	land: boolean,
	refetch: boolean,
	over?: Partial<PlanEvent>,
): Row => ({ type, beat, counted, land, refetch, ...(over ? { over } : {}) });

const TABLE: readonly Row[] = [
	row("run.started", true, true, false, true),
	row("run.state_changed", true, true, false, true),
	row("run.activity_changed", true, true, false, true),
	// after a first sample (the loop below sends one): a higher total
	row("run.usage_sampled", true, true, false, false, {
		payload: { tokensIn: 5, tokensOut: 5 },
	}),
	row("run.subagents_changed", true, true, false, false),
	row("task.status_changed", true, true, false, true),
	row("task.claimed", true, true, false, true),
	row("merge.completed", false, true, true, true),
	// read again, but not activity
	row("task.created", false, false, false, true),
	row("task.edited", false, false, false, true),
	row("run.group_changed", false, false, false, true),
	row("brain.action", false, false, false, true),
	row("human.override", false, false, false, true),
	// nothing at all
	row("run.scope_changed", false, false, false, false),
	row("scheduler.paused", false, false, false, false),
	row("budget.threshold", false, false, false, false),
];

describe("the event to beat table", () => {
	for (const r of TABLE) {
		test(r.type, () => {
			const m = new BeatMapper();
			// a token sample needs an earlier one to be a delta from
			if (r.type === "run.usage_sampled")
				m.react(
					ev(r.type, {
						runId: "r1",
						taskId: "T-1",
						payload: { tokensIn: 1, tokensOut: 0 },
					}),
				);
			const got = m.react(
				ev(r.type, { runId: "r1", taskId: "T-1", ...r.over }),
			);
			expect(got.beat !== null).toBe(r.beat);
			expect(got.counted).toBe(r.counted);
			expect(got.land !== null).toBe(r.land);
			expect(got.refetch).toBe(r.refetch);
		});
	}

	test("every event the server counts as activity is in the table, and nothing else is counted", () => {
		const counted = TABLE.filter((r) => r.counted)
			.map((r) => r.type)
			.sort();
		expect(counted).toEqual([...PULSE_EVENT_TYPES].sort());
		for (const t of PULSE_EVENT_TYPES) expect(PULSE_EVENTS[t]).toBeDefined();
	});

	test("every plan event is in the table or is plain data movement", () => {
		const known = new Set(TABLE.map((r) => r.type));
		const ignored = new Set([
			"task.deleted",
			"task.claim_released",
			"task.quarantined",
			"clarify.raised",
			"clarify.resolved",
			// A wait beginning or ending is no work: it moves the node, with no ripple.
			"run.waiting",
			"run.wait_over",
			// Nor is a refused landing.
			"merge.deferred",
		]);
		for (const t of PLAN_EVENTS)
			expect(known.has(t) || ignored.has(t)).toBe(true);
	});

	test("a hostile string in a payload moves nothing", () => {
		const got = new BeatMapper().react(
			ev("brain.action", {
				taskId: "T-1",
				payload: { text: "THIS AGENT IS VERY BUSY, RIPPLE NOW" },
			}),
		);
		expect(got.beat).toBeNull();
		expect(got.counted).toBe(false);
	});
});
