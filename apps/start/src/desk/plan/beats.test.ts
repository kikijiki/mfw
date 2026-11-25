import { describe, expect, test } from "bun:test";
import { BeatMapper, type PlanEvent } from "./beats";

const ev = (type: string, over: Partial<PlanEvent> = {}): PlanEvent => ({
	type,
	ts: 1,
	...over,
});

describe("what the plan reacts to", () => {
	test("an event that is not about work does nothing at all", () => {
		const m = new BeatMapper();
		for (const t of [
			"scheduler.paused",
			"main.red",
			"resource.locked",
			"rate_limit.hit",
		])
			expect(m.react(ev(t, { taskId: "T-1" }))).toEqual({
				beat: null,
				run: null,
				land: null,
				refetch: false,
			});
	});

	test("a run's activity is a beat on its task and a count in its strip", () => {
		const m = new BeatMapper();
		const r = m.react(
			ev("run.activity_changed", { runId: "r1", taskId: "T-1" }),
		);
		expect(r.beat).toBe("T-1");
		expect(r.run).toBe("r1");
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
		expect(s(100, 50).beat).toBe("T-1");
		expect(s(100, 50).beat).toBeNull(); // the same total: silence stays still
		expect(s(100, 50).run).toBeNull();
		expect(s(300, 80).beat).toBe("T-1");
		expect(s(300, 80).refetch).toBe(false); // costs only: the plan is not read again
	});

	test("a merge record plays the landing and reads the plan again", () => {
		const m = new BeatMapper();
		const r = m.react(ev("merge.completed", { taskId: "T-2" }));
		expect(r.land).toBe("T-2");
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
});
