import { describe, expect, test } from "bun:test";
import {
	chartOf,
	daysOf,
	daysThisWeek,
	longDate,
	NEAR,
	PERIODS,
	paceDays,
	SPEND_EVENTS,
	sinceWords,
	soFarWords,
	spendInput,
	stateLine,
	stateOf,
	tzOf,
	untilWords,
} from "./spendView";
import {
	AS_OF,
	budgetLine,
	day,
	emptyData,
	spendData,
	textOf,
	WEEK,
} from "./testing";

const fixed = (min: number) => () => min;

/** Words that raise an alarm. The spend screen's voice is level about money. */
const ALARM =
	/\b(exceed(ed|s)?|overspen[dt]|over[- ]budget|warning|danger|critical|alert|urgent|emergency|blown|burn(ed|ing)? through|run(ning)? out|crisis|too much|breach)\b/i;

describe("this week, on the owner's clock", () => {
	// 2026-06-18 is a Thursday; 2026-06-21 a Sunday; 2026-06-15 a Monday.
	test("days since Monday, today included, at offsets -600, 0 and +540", () => {
		const thursdayNoon = Date.UTC(2026, 5, 18, 12);
		expect(daysThisWeek(thursdayNoon, fixed(0))).toBe(4);
		expect(daysThisWeek(Date.UTC(2026, 5, 15, 3), fixed(0))).toBe(1);
		expect(daysThisWeek(Date.UTC(2026, 5, 21, 23), fixed(0))).toBe(7);
		// 02:00Z on a Monday is still Sunday evening in Honolulu (-600) and Monday morning in Tokyo.
		const mondayEarly = Date.UTC(2026, 5, 15, 2);
		expect(daysThisWeek(mondayEarly, fixed(-600))).toBe(7);
		expect(daysThisWeek(mondayEarly, fixed(0))).toBe(1);
		expect(daysThisWeek(mondayEarly, fixed(540))).toBe(1);
		// 20:00Z on a Sunday is already Monday in Tokyo.
		const sundayEvening = Date.UTC(2026, 5, 21, 20);
		expect(daysThisWeek(sundayEvening, fixed(0))).toBe(7);
		expect(daysThisWeek(sundayEvening, fixed(540))).toBe(1);
	});

	test("the periods", () => {
		expect(PERIODS.map((p) => p.value)).toEqual(["week", "14", "30"]);
		expect(daysOf("14", AS_OF, fixed(0))).toBe(14);
		expect(daysOf("30", AS_OF, fixed(0))).toBe(30);
		expect(daysOf("week", AS_OF, fixed(0))).toBe(4);
	});
});

describe("the offset the question carries", () => {
	test("a steady clock is one number", () => {
		expect(tzOf(AS_OF, 7, fixed(540))).toEqual({ tzOffsetMinutes: 540 });
	});

	test("a clock change inside the window is found to the minute", () => {
		// UTC+0 until 01:00Z on 29 March 2026, UTC+1 after.
		const change = Date.UTC(2026, 2, 29, 1);
		const offsetAt = (ms: number) => (ms < change ? 0 : 60);
		const now = Date.UTC(2026, 2, 31, 12);
		const tz = tzOf(now, 7, offsetAt);
		expect(tz.tzOffsetMinutes).toBe(60);
		expect(tz.before?.tzOffsetMinutes).toBe(0);
		// within a minute of the real instant, and never before it
		expect(tz.before?.untilMs).toBeGreaterThanOrEqual(change);
		expect(tz.before?.untilMs).toBeLessThan(change + 60_000);
	});

	test("a change before the window is not carried", () => {
		const change = Date.UTC(2026, 2, 29, 1);
		const offsetAt = (ms: number) => (ms < change ? 0 : 60);
		expect(tzOf(Date.UTC(2026, 5, 18, 12), 7, offsetAt)).toEqual({
			tzOffsetMinutes: 60,
		});
	});

	test("the input names the desk or the room, the days and the offset", () => {
		expect(spendInput({ project: "harbor" }, "14", AS_OF, fixed(-600))).toEqual(
			{
				project: "harbor",
				days: 14,
				tzOffsetMinutes: -600,
			},
		);
		expect(spendInput({ room: true }, "week", AS_OF, fixed(0))).toEqual({
			room: true,
			days: 4,
			tzOffsetMinutes: 0,
		});
	});

	test("the events that make it be read again", () => {
		expect([...SPEND_EVENTS].sort()).toEqual([
			"budget.pause_resolved",
			"budget.paused",
			"merge.completed",
			"run.started",
			"run.state_changed",
			"run.usage_sampled",
		]);
	});
});

describe("which state it is in", () => {
	test("nothing booked and no budget is empty", () => {
		expect(stateOf(emptyData())).toBe("empty");
	});

	test("a budget with nothing booked is still empty, with its cap", () => {
		const d = emptyData({
			budget: budgetLine(40, 0),
			budgets: [budgetLine(40, 0)],
		});
		expect(stateOf(d)).toBe("empty");
	});

	test("spend without a budget is its own state", () => {
		expect(stateOf(spendData({ budget: null, budgets: [] }))).toBe("no-budget");
	});

	test("under, near and at the cap, counting what is still running as the plan does", () => {
		expect(stateOf(spendData({ budget: budgetLine(100, 30) }))).toBe("under");
		expect(stateOf(spendData({ budget: budgetLine(100, 100 * NEAR) }))).toBe(
			"near",
		);
		expect(stateOf(spendData({ budget: budgetLine(40, 40) }))).toBe("over");
		expect(stateOf(spendData({ budget: budgetLine(40, 55) }))).toBe("over");
		// booked 38 of 40 is near; with $2 more running it is at the cap
		const running = {
			usd: 2,
			runs: 1,
			items: [],
			othersUsd: 0,
			othersCount: 0,
		};
		expect(stateOf(spendData({ budget: budgetLine(40, 38) }))).toBe("near");
		expect(
			stateOf(spendData({ budget: budgetLine(40, 38, "week", 0, 2), running })),
		).toBe("over");
	});

	test("only running agents is not empty", () => {
		const d = emptyData({
			running: { usd: 1, runs: 1, items: [], othersUsd: 0, othersCount: 0 },
		});
		expect(stateOf(d)).toBe("no-budget");
	});
});

describe("the lead's line, in a level voice", () => {
	const lines = (period: "week" | "14" | "30" = "week") => [
		stateLine(emptyData(), period),
		stateLine(emptyData({ budget: budgetLine(40, 0) }), period),
		stateLine(spendData({ budget: null }), period),
		stateLine(spendData({ budget: budgetLine(100, 30) }), period),
		stateLine(spendData({ budget: budgetLine(100, 85) }), period),
		stateLine(spendData({ budget: budgetLine(40, 40) }), period),
		stateLine(spendData({ budget: budgetLine(40, 90) }), period),
		stateLine(spendData({ budget: budgetLine(5, 6, "day") }), period),
		stateLine(spendData({ budget: budgetLine(5, 6, "6h") }), "30"),
	];

	test("no line raises an alarm or promises what the host will do", () => {
		for (const l of lines()) {
			expect(l, l).not.toMatch(ALARM);
			expect(l, l).not.toMatch(
				/\b(will|won't|stop|block|halt|pause|held back)\b/i,
			);
		}
	});

	test("at the cap is 'the cap', with when the count starts again", () => {
		const l = stateLine(spendData({ budget: budgetLine(40, 40) }), "week");
		expect(l).toBe(
			"This desk is at the cap, counting since Monday. The count starts again in about 4 days.",
		);
	});

	// A machine-wide budget's figure holds every desk's spending. A desk must
	// never be said to be at a cap that other desks filled.
	const shared = (limit: number, used: number) => ({
		...budgetLine(limit, used),
		scope: "machine" as const,
		project: null,
	});

	test("a machine-wide cap is never called this desk's, in any state", () => {
		for (const used of [30, 85, 100, 4000]) {
			const l = stateLine(spendData({ budget: shared(100, used) }), "week");
			expect(l, l).not.toContain("This desk");
			expect(l, l).toContain("all desks on this machine share");
		}
		expect(stateLine(spendData({ budget: shared(40, 40) }), "week")).toBe(
			"The cap all desks on this machine share is reached, counting since Monday. The count starts again in about 4 days.",
		);
	});

	test("in the room, one desk's own cap is not called the room's", () => {
		const l = stateLine(
			spendData({ scope: "room", budget: budgetLine(40, 40) }),
			"week",
		);
		expect(l).toContain("One desk is at its own cap");
		expect(l).not.toContain("This room");
	});

	test("the room says 'room', not 'desk'", () => {
		const l = stateLine(
			spendData({ scope: "room", budget: shared(40, 40) }),
			"week",
		);
		expect(l).toContain("This room is at the cap");
	});

	// 7d is cut in blocks counted from 1 January 1970, a Thursday: at noon on Thursday 18 June 2026 the block is 12 hours old.
	const block = Math.floor(AS_OF / (7 * 86_400_000)) * 7 * 86_400_000;
	const utc = () => 0;
	const east9 = () => 540;
	const west5 = () => -300;

	test("the words say when the count began, on the owner's clock, never a calendar period the window may not follow", () => {
		expect(block).toBe(Date.UTC(2026, 5, 18));
		expect(sinceWords(block, AS_OF, utc)).toBe("since midnight");
		expect(sinceWords(block, AS_OF + 86_400_000, utc)).toBe("since yesterday");
		expect(sinceWords(block, AS_OF + 3 * 86_400_000, utc)).toBe(
			"since Thursday",
		);
		// the same instant is 09:00 on Thursday in the east and 19:00 on Wednesday in the west
		expect(sinceWords(block, AS_OF + 3 * 86_400_000, east9)).toBe(
			"since Thursday 09:00",
		);
		expect(sinceWords(block, AS_OF + 3 * 86_400_000, west5)).toBe(
			"since Wednesday 19:00",
		);
		expect(sinceWords(block, AS_OF, east9)).toBe("since 09:00");
		expect(sinceWords(block, AS_OF, west5)).toBe("since yesterday 19:00");
		// a week or more back, a weekday would name two days: the date is said
		expect(sinceWords(block, AS_OF + 7 * 86_400_000, utc)).toBe(
			"since 18 June",
		);
		expect(sinceWords(Date.UTC(2026, 5, 1), AS_OF, () => 120)).toBe(
			"since 1 June 02:00",
		);
		expect(sinceWords(undefined, AS_OF, utc)).toBe("in this budget period");
		expect(soFarWords("since midnight")).toBe("so far today");
		expect(soFarWords("since Thursday")).toBe("since Thursday");
	});

	test("the lead's lines for a seven-day budget never say 'week'", () => {
		const sevenDays = (limit: number, used: number) => ({
			...budgetLine(limit, used, "7d"),
			windowStart: Date.UTC(2026, 5, 11),
		});
		const at = (limit: number, used: number) =>
			stateLine(spendData({ budget: sevenDays(limit, used) }), "30");
		expect(at(100, 30)).toBe("30 percent of the cap is used since 11 June.");
		expect(at(100, 90)).toBe(
			"Close to the cap: 90 percent used since 11 June.",
		);
		expect(at(40, 40)).toBe(
			"This desk is at the cap, counting since 11 June. The count starts again in about 4 days.",
		);
		for (const l of [at(100, 30), at(100, 90), at(40, 40)])
			expect(l).not.toMatch(/\bweek|\bper\b/);
	});

	test("a window that began at midnight is 'since midnight' in the lead's lines, never 'counting today' beside a reset days away", () => {
		const fresh = {
			...budgetLine(40, 40, "7d"),
			windowStart: Math.floor(AS_OF / 86_400_000) * 86_400_000,
			resetsAt: AS_OF + 7 * 86_400_000,
		};
		expect(stateLine(spendData({ budget: fresh }), "week")).toBe(
			"This desk is at the cap, counting since midnight. The count starts again in about 7 days.",
		);
	});

	test("when the count starts again", () => {
		expect(untilWords(AS_OF + 30 * 60_000, AS_OF)).toBe("within the hour");
		expect(untilWords(AS_OF + 3 * 3_600_000, AS_OF)).toBe("in about 3 hours");
		expect(untilWords(AS_OF + 86_400_000, AS_OF)).toBe("in about 1 day");
		expect(untilWords(AS_OF - 1, AS_OF)).toBe("now");
	});

	test("never a raw float", () => {
		for (const l of lines()) expect(l).not.toMatch(/\d+\.\d{3,}/);
	});
});

describe("the bars", () => {
	test("one bar per day, inside the drawing, the tallest highest", () => {
		const c = chartOf(spendData());
		expect(c.bars).toHaveLength(4);
		expect(c.bars.map((b) => b.label)).toEqual(["Mon", "Tue", "Wed", "Thu"]);
		for (const b of c.bars) {
			expect(b.x).toBeGreaterThanOrEqual(0);
			expect(b.x).toBeLessThan(640);
			expect(b.top).toBeLessThanOrEqual(b.bottom);
			expect(b.top).toBeGreaterThanOrEqual(0);
		}
		const tallest = [...c.bars].sort((a, b) => a.top - b.top)[0];
		expect(tallest?.date).toBe("2026-06-17");
		expect(c.bars.filter((b) => b.today).map((b) => b.date)).toEqual([
			"2026-06-18",
		]);
	});

	test("a weekly cap is a dashed even-pace line, a quarter of the way to a month's", () => {
		const c = chartOf(spendData({ budget: budgetLine(70, 31.4) }));
		expect(c.pace?.usd).toBe(10);
		expect(paceDays(budgetLine(70, 1))).toBe(7);
		expect(paceDays(budgetLine(5, 1, "day"))).toBe(1);
		expect(paceDays(budgetLine(30, 1, "3d"))).toBe(3);
		expect(paceDays(budgetLine(5, 1, "6h"))).toBeNull();
		expect(paceDays(null)).toBeNull();
		expect(chartOf(spendData({ budget: null })).pace).toBeNull();
	});

	test("what is still running stands on top of today's bar, not in it", () => {
		const running = {
			usd: 2,
			runs: 1,
			items: [],
			othersUsd: 0,
			othersCount: 0,
		};
		const c = chartOf(spendData({ running }));
		const today = c.bars[3];
		expect(today?.usd).toBe(6.1);
		expect(today?.runTop).not.toBeNull();
		expect((today?.runTop ?? 0) < (today?.top ?? 0)).toBe(true);
		expect(c.bars[2]?.runTop).toBeNull();
	});

	test("a month of days labels every fifth day and keeps all of them in the table", () => {
		const days = Array.from({ length: 30 }, (_, i) =>
			day(`2026-06-${String(i + 1).padStart(2, "0")}`, i % 3),
		);
		const c = chartOf(spendData({ days }));
		expect(c.bars).toHaveLength(30);
		expect(c.labelEvery).toBe(5);
		expect(c.bars[0]?.label).toBe("1");
	});

	test("a calendar date is read as a date, never through the browser's zone", () => {
		expect(longDate("2026-06-17")).toBe("Wed 17 June");
		expect(longDate("2026-01-01")).toBe("Thu 1 January");
		expect(WEEK).toHaveLength(4);
	});

	test("the screen's words are read from the figures, not written here", () => {
		expect(textOf("<p>a&amp;b</p>")).toBe("a&b");
	});
});
