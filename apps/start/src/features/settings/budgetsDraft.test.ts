import { describe, expect, test } from "bun:test";
import {
	type BudgetRowLike,
	barPercent,
	blankDraft,
	budgetTone,
	consequenceOf,
	draftOf,
	formatAmount,
	spendReading,
	validateBudgetDraft,
} from "./budgetsDraft";

const row = (over: Partial<BudgetRowLike> = {}): BudgetRowLike => ({
	kind: "resource",
	scope: "project",
	key: "runpod:main",
	window: "month",
	unit: "usd",
	limit: 100,
	warnAt: 0.8,
	runLimit: null,
	runShare: null,
	used: 110,
	fraction: 1.1,
	phase: "exhausted",
	windowResetsAt: 0,
	...over,
});

describe("budget draft validation", () => {
	test("a resource draft becomes a set input with its unit field", () => {
		const d = {
			...blankDraft("resource"),
			key: " runpod:main ",
			limit: "200",
			warnPercent: "80",
		};
		expect(validateBudgetDraft(d)).toEqual({
			scope: "project",
			kind: "resource",
			key: "runpod:main",
			entry: { window: "month", limitUsd: 200, warnAt: 0.8 },
		});
	});

	test("an agent draft in tokens: an empty warn, share and run cap are omitted", () => {
		const out = validateBudgetDraft({
			...blankDraft("agent"),
			key: "claude-cli",
			window: "5h",
			limit: "40000000",
			warnPercent: "",
		});
		expect(out.entry).toEqual({ window: "5h", limitTokens: 40_000_000 });
	});

	test("the brain budget is keyed brain whatever was typed", () => {
		const out = validateBudgetDraft({
			...blankDraft("brain"),
			key: "ignored",
			window: "day",
			limit: "10",
		});
		expect(out.key).toBe("brain");
	});

	test.each([
		[{ key: "" }, /Resource must be/],
		[{ key: "has space" }, /Resource must be/],
		[{ window: "fortnight" }, /Window must be/],
		[{ limit: "0" }, /greater than zero/],
		[{ limit: "abc" }, /greater than zero/],
		[{ warnPercent: "150" }, /between 1 and 100/],
		[{ runLimit: "-3" }, /run's cap/],
		[{ runSharePercent: "0" }, /share must be/],
		[{ unit: "tokens" as const, limit: "1.5" }, /whole number/],
	])("refuses %j", (over, message) => {
		expect(() =>
			validateBudgetDraft({
				...blankDraft("resource"),
				key: "runpod:main",
				limit: "10",
				...over,
			}),
		).toThrow(message);
	});

	test("editing a row round-trips through the draft", () => {
		// Saving a budget again must not drop what its runs are capped at.
		const r = row({ limit: 250, warnAt: 0.5, runLimit: 30, runShare: 0.2 });
		const out = validateBudgetDraft(draftOf(r));
		expect(out.entry).toEqual({
			window: "month",
			limitUsd: 250,
			warnAt: 0.5,
			runLimit: 30,
			runShare: 0.2,
		});
	});
});

describe("budget readings", () => {
	test("spend against limit with a percentage", () => {
		expect(spendReading(row())).toBe("$110.00 of $100.00 (110%)");
		expect(
			spendReading(
				row({
					unit: "tokens",
					used: 1_500_000,
					limit: 40_000_000,
					fraction: 0.04,
				}),
			),
		).toBe("1.5M tokens of 40.0M tokens (4%)");
		expect(formatAmount(2.25, "slot_hours")).toBe("2.3 slot-h");
	});

	test("tone follows the phase and the bar clamps", () => {
		expect(budgetTone({ phase: "exhausted" })).toBe("critical");
		expect(budgetTone({ phase: "warned" })).toBe("warn");
		expect(budgetTone({ phase: "ok" })).toBe("ok");
		expect(barPercent({ fraction: 1.7 })).toBe(100);
		expect(barPercent({ fraction: 0.256 })).toBe(26);
	});

	test("each kind says that a cap pauses and asks", () => {
		for (const kind of ["agent", "resource", "brain"] as const) {
			expect(consequenceOf({ kind })).toMatch(/paus/);
			expect(consequenceOf({ kind })).toMatch(/asks you what to do/);
			expect(consequenceOf({ kind })).not.toMatch(/stop|kill/i);
		}
	});
});
