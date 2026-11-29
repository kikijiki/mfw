import { describe, expect, test } from "bun:test";
import { fallbackTopic } from "@mfw/daemon/brain-runtime/chat-fallback";
import { MAX_QUICK, type QuickState, quickReplies } from "./quickReplies";

const counts = (over: Partial<NonNullable<QuickState["counts"]>> = {}) => ({
	working: 0,
	needsYou: 0,
	heldBack: 0,
	landedSince: 0,
	failedSince: 0,
	reviewsWaiting: 0,
	unfinished: 0,
	...over,
});
const state = (over: Partial<QuickState> = {}): QuickState => ({
	offline: false,
	pending: false,
	offerOpen: false,
	hasNote: false,
	counts: counts(),
	...over,
});
const ids = (s: QuickState) => quickReplies(s).map((q) => q.id);

describe("quick replies", () => {
	test.each([
		["a quiet desk offers the money question", state(), ["spend"]],
		[
			"a note on the desk",
			state({ hasNote: true, counts: counts({ needsYou: 1 }) }),
			["needs"],
		],
		["working agents", state({ counts: counts({ working: 2 }) }), ["running"]],
		[
			"a held-back thing still counts as something needing the owner",
			state({ counts: counts({ heldBack: 2 }) }),
			["needs"],
		],
		[
			"failures come before running",
			state({ counts: counts({ failedSince: 1, working: 1 }) }),
			["failed", "running"],
		],
		[
			"landed work",
			state({ counts: counts({ landedSince: 3, working: 1 }) }),
			["running", "today"],
		],
	])("%s", (_name, s, want) => {
		expect(ids(s)).toEqual(want);
	});

	test("never more than three", () => {
		const s = state({
			hasNote: true,
			counts: counts({
				needsYou: 1,
				failedSince: 1,
				working: 1,
				landedSince: 1,
			}),
		});
		expect(quickReplies(s)).toHaveLength(MAX_QUICK);
		expect(ids(s)).toEqual(["needs", "failed", "running"]);
	});

	test("none while offline, while a question is open, while an offer is open, or before the glance", () => {
		const busy = counts({ working: 2, needsYou: 1 });
		expect(quickReplies(state({ offline: true, counts: busy }))).toEqual([]);
		expect(quickReplies(state({ pending: true, counts: busy }))).toEqual([]);
		expect(quickReplies(state({ offerOpen: true, counts: busy }))).toEqual([]);
		expect(quickReplies(state({ counts: null }))).toEqual([]);
	});

	test("deterministic: the same state gives the same replies", () => {
		const s = state({
			hasNote: true,
			counts: counts({ needsYou: 1, working: 3 }),
		});
		expect(quickReplies(s)).toEqual(quickReplies({ ...s }));
	});

	test("each reply sends exactly the words it shows, and the records can answer it on their own", () => {
		const all = quickReplies(
			state({
				hasNote: true,
				counts: counts({
					needsYou: 1,
					failedSince: 1,
					working: 1,
					landedSince: 1,
				}),
			}),
		).concat(quickReplies(state()));
		for (const q of all) {
			expect(q.text).toBe(q.label);
			expect(fallbackTopic(q.text)).not.toBeNull();
		}
	});
});
