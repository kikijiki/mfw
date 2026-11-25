import { describe, expect, test } from "bun:test";
import { leftWhen } from "./leftWhen";

const at = (d: number, h: number, m: number) =>
	new Date(2026, 10, d, h, m).getTime();

describe("leftWhen: the marker line's words", () => {
	const now = at(25, 9, 0);
	test("today, yesterday, a weekday, a date", () => {
		expect(leftWhen(at(25, 7, 5), now)).toBe("today 07:05");
		expect(leftWhen(at(24, 18, 40), now)).toBe("yesterday 18:40");
		expect(leftWhen(at(22, 18, 40), now)).toBe("Sun 18:40");
		expect(leftWhen(at(3, 18, 40), now)).toBe("3 Nov 18:40");
	});
	test("a cursor from just before midnight is still yesterday, not today", () => {
		expect(leftWhen(at(24, 23, 59), at(25, 0, 1))).toBe("yesterday 23:59");
	});
});
