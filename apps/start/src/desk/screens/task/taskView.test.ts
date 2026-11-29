import { describe, expect, test } from "bun:test";
import { DESK_NODE_STATES } from "@mfw/daemon/lead/types";
import { STATE_LOOK } from "../../plan/planView";
import {
	HEAD_TITLE_MAX,
	headTitle,
	kicker,
	moreHistory,
	moreRuns,
	runLine,
	runStateWord,
	runToOpen,
	statusPhrase,
	stepResult,
	touchesTask,
} from "./taskView";
import { deskTask, liveTask, NOW } from "./testing";

describe("kicker: the id and the state, in the plan's own words", () => {
	test("every node state has its word, the same one the plan draws", () => {
		for (const state of DESK_NODE_STATES) {
			expect(kicker(deskTask({ task: { id: "H-1", state } }).task)).toBe(
				`H-1 · ${STATE_LOOK[state].word}`,
			);
		}
	});
	test("idle is said whole", () => {
		expect(kicker(deskTask({ task: { state: "idle" } }).task)).toContain(
			"marked in progress, nothing running",
		);
	});
});

describe("headTitle", () => {
	test("a short title is as it is; a long one is cut at the head's length and says there is more", () => {
		expect(headTitle("Retry queue")).toEqual({
			shown: "Retry queue",
			cut: false,
		});
		const long = headTitle("word ".repeat(100).trim());
		expect(Array.from(long.shown).length).toBeLessThanOrEqual(HEAD_TITLE_MAX);
		expect(long.cut).toBe(true);
	});
});

describe("words for the board's statuses and a run's states", () => {
	test("known statuses are the host's words; an unknown column is quoted data", () => {
		expect(statusPhrase("ready")).toBe("up next");
		expect(statusPhrase("done")).toBe("finished");
		expect(statusPhrase("Waiting on QA")).toBe("“Waiting on QA”");
	});
	test("a run state the table does not know reads as ended, never as a claim", () => {
		expect(runStateWord("running")).toBe("working");
		expect(runStateWord("failed")).toBe("failed");
		expect(runStateWord("mystery")).toBe("ended");
		expect(runLine({ state: "finalizing", waits: null })).toBe("wrapping up");
		expect(runLine({ state: "finalizing", waits: "brain" })).toBe(
			"waiting to be reviewed: when mfw last tried, a turn of a lead had the Codex login, and the review starts once it is free",
		);
	});
	test("a tool that reported an error says so; one that did not, or has no result yet, says nothing", () => {
		expect(stepResult(false)).toBe("the tool reported an error");
		expect(stepResult(true)).toBeNull();
		expect(stepResult(null)).toBeNull();
	});
});

describe("which run the header opens, and what is left to show", () => {
	test("the one at work, else the newest, else none", () => {
		expect(runToOpen(liveTask())).toBe("run-live");
		const done = deskTask({
			runs: {
				rows: [
					{
						runId: "new",
						label: "a",
						model: "m",
						state: "completed",
						activity: null,
						startedAt: NOW,
						finishedAt: NOW,
						costUsd: null,
						live: false,
						waits: null,
					},
				],
				total: 3,
				failed: 0,
			},
		});
		expect(runToOpen(done)).toBe("new");
		expect(runToOpen(deskTask())).toBeNull();
	});
	test("how much is left", () => {
		expect(moreHistory({ rows: new Array(20).fill(null), total: 301 })).toBe(
			281,
		);
		expect(moreHistory({ rows: [], total: 0 })).toBe(0);
		expect(
			moreRuns({ rows: new Array(10).fill(null), total: 80, failed: 0 }),
		).toBe(70);
	});
});

describe("touchesTask: which live events make the card be read again", () => {
	test("its own events, and run events (which carry no card id); nobody else's", () => {
		expect(
			touchesTask({ type: "task.status_changed", taskId: "H-1" }, "H-1"),
		).toBe(true);
		expect(
			touchesTask({ type: "task.status_changed", taskId: "H-2" }, "H-1"),
		).toBe(false);
		expect(touchesTask({ type: "run.state_changed" }, "H-1")).toBe(true);
		expect(touchesTask({ type: "verify.check", taskId: "H-1" }, "H-1")).toBe(
			true,
		);
		expect(touchesTask({ type: "run.usage_sampled" }, "H-1")).toBe(false);
		expect(touchesTask({ type: "something.else", taskId: "H-1" }, "H-1")).toBe(
			false,
		);
	});
});
