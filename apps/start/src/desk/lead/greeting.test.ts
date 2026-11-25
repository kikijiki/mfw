import { describe, expect, test } from "bun:test";
import { greeting } from "./greeting";

describe("greeting by the browser's local hour", () => {
	const table: [number, string][] = [
		[0, "Night."],
		[4, "Night."],
		[5, "Morning."],
		[9, "Morning."],
		[11, "Morning."],
		[12, "Afternoon."],
		[17, "Afternoon."],
		[18, "Evening."],
		[22, "Evening."],
		[23, "Night."],
	];
	for (const [hour, word] of table)
		test(`${hour}:00 is ${word}`, () => expect(greeting(hour)).toBe(word));
	test("a nonsense hour does not throw", () => {
		expect(greeting(Number.NaN)).toBe("Afternoon.");
	});
});
