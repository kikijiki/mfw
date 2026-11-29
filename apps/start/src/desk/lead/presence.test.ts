import { describe, expect, test } from "bun:test";
import { FACE_STATES } from "../motion/faces";
import { type PresenceInput, presenceOf } from "./presence";

const brain = (
	over: Partial<NonNullable<PresenceInput["brain"]>> = {},
): NonNullable<PresenceInput["brain"]> => ({
	enabled: true,
	state: "idle" as const,
	generation: 1,
	liveTurnRunId: null,
	failures: 0,
	error: null,
	holds: [],
	...over,
});

const base: PresenceInput = {
	brain: brain(),
	liveRuns: 0,
	actItems: 0,
	chatPending: 0,
	directionsOpen: 0,
	breakerOpen: false,
	stuckItem: false,
	live: "connected",
};
const w = (over: Partial<PresenceInput>): PresenceInput => ({
	...base,
	...over,
});

describe("presenceOf: the first match wins", () => {
	const table: [string, PresenceInput, string, boolean, string, string][] = [
		// name, input, mood, waiting, face, words
		[
			"nothing going on",
			base,
			"resting",
			false,
			"asleep",
			"resting, will wake if anything happens",
		],
		[
			"one agent",
			w({ liveRuns: 1 }),
			"watching",
			false,
			"working",
			"watching 1 agent work",
		],
		[
			"two agents",
			w({ liveRuns: 2 }),
			"watching",
			false,
			"working",
			"watching 2 agents work",
		],
		[
			"a turn is running",
			w({ brain: brain({ state: "turn" }) }),
			"thinking",
			false,
			"thinking",
			"thinking…",
		],
		[
			"a chat answer is pending",
			w({ chatPending: 1 }),
			"thinking",
			false,
			"thinking",
			"thinking…",
		],
		[
			"a direction is being drafted",
			w({ directionsOpen: 1 }),
			"thinking",
			false,
			"thinking",
			"thinking…",
		],
		[
			"paused by the owner",
			w({ brain: brain({ state: "paused" }) }),
			"paused",
			false,
			"paused",
			"paused by you",
		],
		[
			"the brain failed",
			w({ brain: brain({ state: "failed", failures: 3 }) }),
			"stuck",
			false,
			"stuck",
			"stuck, needs a hand",
		],
		[
			"the act breaker is open",
			w({ breakerOpen: true }),
			"stuck",
			false,
			"stuck",
			"stuck, needs a hand",
		],
		[
			"a stuck item is in the inbox",
			w({ stuckItem: true }),
			"stuck",
			false,
			"stuck",
			"stuck, needs a hand",
		],
		[
			"no lead configured",
			w({ brain: brain({ enabled: false, state: "off" }) }),
			"off",
			false,
			"offline",
			"no lead is set up here",
		],
		[
			"no brain row at all",
			w({ brain: undefined }),
			"off",
			false,
			"offline",
			"no lead is set up here",
		],
		[
			"offline",
			w({ live: "offline" }),
			"offline",
			false,
			"offline",
			"can't reach the daemon",
		],
		[
			"one question while resting",
			w({ actItems: 1 }),
			"resting",
			true,
			"waiting",
			"has a question for you",
		],
		[
			"one question while watching",
			w({ actItems: 1, liveRuns: 3 }),
			"watching",
			true,
			"waiting",
			"has a question for you",
		],
		[
			"three questions",
			w({ actItems: 3 }),
			"resting",
			true,
			"waiting",
			"has 3 things for you",
		],
		[
			"a question while thinking keeps the thinking face",
			w({ actItems: 1, chatPending: 1 }),
			"thinking",
			true,
			"thinking",
			"thinking…",
		],
		[
			"a question while paused",
			w({ actItems: 2, brain: brain({ state: "paused" }) }),
			"paused",
			true,
			"paused",
			"paused by you",
		],
		[
			"a question while stuck",
			w({ actItems: 1, stuckItem: true }),
			"stuck",
			true,
			"stuck",
			"stuck, needs a hand",
		],
	];
	for (const [name, input, mood, waiting, face, words] of table)
		test(name, () => {
			expect(presenceOf(input)).toEqual({
				mood: mood as never,
				waiting,
				face: face as never,
				words,
			});
		});

	test("offline beats everything, including a failed brain and a waiting note", () => {
		const p = presenceOf(
			w({
				live: "offline",
				brain: brain({ state: "failed" }),
				actItems: 4,
				liveRuns: 2,
				breakerOpen: true,
			}),
		);
		expect(p.mood).toBe("offline");
		expect(p.face).toBe("offline");
		expect(p.waiting).toBe(true);
	});

	test("a spending pause is waited for out loud, even by a lead it put on hold, and never called a question", () => {
		for (const over of [
			{},
			{ brain: brain({ state: "paused" }) },
			{ liveRuns: 2 },
			{ chatPending: 1 },
		]) {
			const p = presenceOf(w({ actItems: 3, spendPause: true, ...over }));
			expect(p.face).toBe("waiting");
			expect(p.words).toBe("waiting for you at a spending limit");
		}
		expect(
			presenceOf(w({ actItems: 1, spendPause: true, stuckItem: true })).face,
		).toBe("stuck");
	});

	test("reconnecting is not offline: the last known mood stays", () => {
		expect(presenceOf(w({ live: "reconnecting", liveRuns: 1 })).mood).toBe(
			"watching",
		);
	});

	test("every face it can pick is one the Face draws", () => {
		for (const [, input] of table)
			expect(FACE_STATES).toContain(presenceOf(input).face);
	});
});

describe("a lead that waits for the codex login", () => {
	const waiting = (over: Partial<PresenceInput> = {}) =>
		w({
			liveRuns: 1,
			// Its open direction used to make the face say it was thinking.
			directionsOpen: 1,
			brain: {
				...brain(),
				waitingForLogin: { holder: "task", since: 1, chatgpt: true },
			},
			...over,
		});

	test("never reads as thinking, watching or resting", () => {
		expect(presenceOf(waiting())).toMatchObject({
			mood: "queued",
			face: "paused",
			words: "waiting for the codex login",
		});
	});

	test("what is broken or paused is still said first", () => {
		expect(presenceOf(waiting({ live: "offline" })).mood).toBe("offline");
		expect(presenceOf(waiting({ breakerOpen: true })).mood).toBe("stuck");
	});

	test("something for the owner is still said", () => {
		expect(presenceOf(waiting({ actItems: 1 })).words).toBe(
			"has a question for you",
		);
	});
});
