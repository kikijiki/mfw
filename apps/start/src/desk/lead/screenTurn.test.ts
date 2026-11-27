import { describe, expect, test } from "bun:test";
import type { Screen } from "../shell/screen";
import {
	answerRefs,
	OWN_NAV_GUARD_MS,
	screenOfRef,
	screenShows,
	TURN_START,
	type TurnEvent,
	type TurnState,
	turnStep,
	turnTarget,
} from "./screenTurn";

/** A fake clock: nothing here reads the real one. */
function clock(start = 1_000_000) {
	let t = start;
	return {
		now: () => t,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

const PLAN: Screen = { kind: "plan" };
const answer = (
	c: ReturnType<typeof clock>,
	over: Partial<Extract<TurnEvent, { type: "answer" }>> = {},
): Extract<TurnEvent, { type: "answer" }> => ({
	type: "answer",
	at: c.now(),
	id: "A1",
	target: "task:MFW-3",
	screen: PLAN,
	drawn: new Set(["MFW-1"]),
	typing: false,
	peek: false,
	meeting: false,
	...over,
});

describe("what an answer is about", () => {
	test("distinct refs of citations and phrase links; a view is not a node", () => {
		expect(
			answerRefs({
				citations: [
					{ kind: "task", id: "MFW-3" },
					{ kind: "view", id: "capacity" },
					{ kind: "task", id: "MFW-3" },
				],
				spans: [{ ref: "task:MFW-3" }, {}],
			}),
		).toEqual(["task:MFW-3"]);
	});

	test("exactly one is a target; none or several is not", () => {
		expect(turnTarget(["task:MFW-3"])).toBe("task:MFW-3");
		expect(turnTarget([])).toBeNull();
		expect(turnTarget(["task:MFW-3", "run:01J"])).toBeNull();
	});

	test("an id that is not a node is not about anything", () => {
		expect(answerRefs({ citations: [{ kind: "task", id: "a b" }] })).toEqual(
			[],
		);
	});
});

describe("where a ref lives, and whether it is already there", () => {
	test("a task is shown on the plan near its neighbours; the rest have their screens", () => {
		expect(screenOfRef("task:MFW-3")).toEqual({
			kind: "plan",
			around: "MFW-3",
		});
		expect(screenOfRef("run:01J")).toEqual({ kind: "run", id: "01J" });
		expect(screenOfRef("decision:12")).toEqual({ kind: "decision", id: 12 });
		expect(screenOfRef("group:G")).toEqual({ kind: "compare", id: "G" });
		expect(screenOfRef("brain")).toEqual({ kind: "notebook" });
		expect(screenOfRef("turn:01J")).toBeNull();
		expect(screenOfRef("nonsense")).toBeNull();
	});

	test("the plan shows what it has drawn, and nothing else", () => {
		const drawn = new Set(["MFW-1"]);
		expect(screenShows(PLAN, "task:MFW-1", drawn)).toBe(true);
		expect(screenShows(PLAN, "task:MFW-2", drawn)).toBe(false);
		expect(screenShows(PLAN, "task:MFW-1", null)).toBe(false);
		expect(screenShows(PLAN, "run:01J", drawn)).toBe(false);
	});

	test("a screen of its own shows its own thing", () => {
		expect(screenShows({ kind: "task", id: "MFW-1" }, "task:MFW-1", null)).toBe(
			true,
		);
		expect(screenShows({ kind: "run", id: "01J" }, "run:01J", null)).toBe(true);
		expect(screenShows({ kind: "run", id: "01J" }, "run:02K", null)).toBe(
			false,
		);
		expect(screenShows({ kind: "decision", id: 3 }, "decision:3", null)).toBe(
			true,
		);
		expect(screenShows({ kind: "notebook" }, "brain", null)).toBe(true);
		expect(
			screenShows(
				{ kind: "board", search: { node: "task:MFW-1" } },
				"task:MFW-1",
				null,
			),
		).toBe(true);
	});
});

describe("the screen-turn rule", () => {
	test("an answer about one thing that is not on the screen turns it", () => {
		const c = clock();
		const { action } = turnStep(TURN_START, answer(c));
		expect(action).toEqual({
			kind: "turn",
			ref: "task:MFW-3",
			to: { kind: "plan", around: "MFW-3" },
		});
	});

	test("never within 10 s of the owner's own navigation, then yes", () => {
		const c = clock();
		let state: TurnState = TURN_START;
		state = turnStep(state, { type: "own-nav", at: c.now() }).state;
		for (const ms of [0, 1, 4_999, OWN_NAV_GUARD_MS - 1]) {
			const t = clock(c.now());
			t.advance(ms);
			const r = turnStep(state, answer(t, { id: `A-${ms}` }));
			expect(r.action).toEqual({ kind: "stay", why: "own-nav" });
		}
		c.advance(OWN_NAV_GUARD_MS);
		const r = turnStep(state, answer(c, { id: "A-late" }));
		expect(r.action?.kind).toBe("turn");
	});

	test("a later own navigation restarts the guard", () => {
		const c = clock();
		let s = turnStep(TURN_START, { type: "own-nav", at: c.now() }).state;
		c.advance(9_000);
		s = turnStep(s, { type: "own-nav", at: c.now() }).state;
		c.advance(9_000);
		expect(turnStep(s, answer(c)).action).toEqual({
			kind: "stay",
			why: "own-nav",
		});
		c.advance(1_000);
		expect(turnStep(s, answer(c)).action?.kind).toBe("turn");
	});

	test("never while typing, with a peek or dialog open, or in a meeting", () => {
		const c = clock();
		expect(turnStep(TURN_START, answer(c, { typing: true })).action).toEqual({
			kind: "stay",
			why: "typing",
		});
		expect(turnStep(TURN_START, answer(c, { peek: true })).action).toEqual({
			kind: "stay",
			why: "peek",
		});
		expect(turnStep(TURN_START, answer(c, { meeting: true })).action).toEqual({
			kind: "stay",
			why: "meeting",
		});
	});

	test("nothing turns for what is already on the screen, or for no single target", () => {
		const c = clock();
		expect(
			turnStep(TURN_START, answer(c, { target: "task:MFW-1" })).action,
		).toEqual({ kind: "stay", why: "already-shown" });
		expect(turnStep(TURN_START, answer(c, { target: null })).action).toEqual({
			kind: "stay",
			why: "no-target",
		});
	});

	test("one decision per answer: a repeat never turns it again", () => {
		const c = clock();
		const first = turnStep(TURN_START, answer(c));
		expect(first.action?.kind).toBe("turn");
		expect(turnStep(first.state, answer(c)).action).toEqual({
			kind: "stay",
			why: "handled",
		});
	});

	test("an answer that was not turned for is not turned for later either", () => {
		const c = clock();
		const blocked = turnStep(TURN_START, answer(c, { typing: true }));
		c.advance(60_000);
		expect(
			turnStep(blocked.state, answer(c, { typing: false })).action,
		).toEqual({ kind: "stay", why: "handled" });
	});

	test("the owner's navigation is the only thing that moves the guard: an answer never does", () => {
		const c = clock();
		const first = turnStep(TURN_START, answer(c, { id: "A1" }));
		expect(first.state.lastOwnNavAt).toBeNull();
		c.advance(1);
		expect(turnStep(first.state, answer(c, { id: "A2" })).action?.kind).toBe(
			"turn",
		);
	});
});
