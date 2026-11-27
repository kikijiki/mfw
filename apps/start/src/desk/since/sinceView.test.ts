import { describe, expect, test } from "bun:test";
import type { Moment } from "@mfw/daemon/lead/types";
import {
	clock,
	dayLabel,
	earlierLine,
	headWords,
	mergeMoments,
	rowsOf,
} from "./sinceView";

const NOW = Date.UTC(2026, 10, 25, 9, 0);
const moment = (seq: number, at: number): Moment => ({
	seq,
	at,
	until: at,
	hour: at,
	kind: "merged",
	count: 1,
	spans: [{ text: "x", claim: null }],
});

describe("the since screen's view", () => {
	test("clock and day are the owner's, by zone", () => {
		const at = Date.UTC(2026, 10, 25, 1, 5);
		expect(clock(at, 0)).toBe("01:05");
		expect(clock(at, -600)).toBe("15:05");
		expect(clock(at, 330)).toBe("06:35");
		expect(dayLabel(at, NOW, 0)).toBe("Today");
		expect(dayLabel(Date.UTC(2026, 10, 24, 12), NOW, 0)).toBe("Yesterday");
		expect(dayLabel(Date.UTC(2026, 10, 21, 12), NOW, 0)).toBe("Saturday");
		expect(dayLabel(Date.UTC(2026, 10, 3, 12), NOW, 0)).toBe("3 Nov");
	});

	test("a day heading wherever the day changes, and the first moment always has one", () => {
		const rows = rowsOf(
			[
				moment(1, Date.UTC(2026, 10, 24, 18, 40)),
				moment(2, Date.UTC(2026, 10, 24, 22, 5)),
				moment(3, Date.UTC(2026, 10, 25, 1, 30)),
			],
			NOW,
			0,
		);
		expect(
			rows.map((r) => (r.type === "day" ? r.label : r.moment.seq)),
		).toEqual(["Yesterday", 1, 2, "Today", 3]);
		expect(rowsOf([], NOW, 0)).toEqual([]);
	});

	test("pages merge into one story, oldest first, no moment twice", () => {
		const a = moment(5, 5);
		const b = moment(9, 9);
		const c = moment(2, 2);
		expect(mergeMoments([b, a], [c, a]).map((m) => m.seq)).toEqual([2, 5, 9]);
		expect(mergeMoments([], [])).toEqual([]);
	});

	test("the head says where you left, or that it is this week's", () => {
		const cursorAt = Date.UTC(2026, 10, 25, 7, 10);
		const words = headWords({ anchored: true, cursorAt }, NOW);
		expect(words.kicker).toBe("While you were away");
		expect(words.title).toMatch(/^Since today \d\d:\d\d$/);
		expect(headWords({ anchored: false, cursorAt: null }, NOW).title).toBe(
			"This week",
		);
		// an anchored story with no time written is still not a lie about when
		expect(headWords({ anchored: true, cursorAt: null }, NOW).title).toBe(
			"This week",
		);
	});

	test("what was left out is said plainly", () => {
		expect(earlierLine({ capped: false }, 0)).toBeNull();
		expect(earlierLine({ capped: false }, 1)).toBe(
			"1 earlier moment is not shown.",
		);
		expect(earlierLine({ capped: false }, 12)).toBe(
			"12 earlier moments are not shown.",
		);
		expect(earlierLine({ capped: true }, 0)).toBe(
			"There was more before this than I could read.",
		);
	});
});
