import { describe, expect, test } from "bun:test";
import { STRONG_WORDS } from "@mfw/daemon/claims";
import { joinNames, type RoomDesk, roomLine } from "./roomLine";

const desk = (
	name: string,
	working: number,
	needsYou: number,
	stuck = false,
): RoomDesk => ({ name, counts: { working, needsYou }, stuck });
const text = (d: readonly RoomDesk[]) =>
	roomLine(d)
		.map((s) => s.text)
		.join("");

describe("roomLine", () => {
	test("joins names the way a person does", () => {
		expect(joinNames([])).toBe("");
		expect(joinNames(["Harbor"])).toBe("Harbor");
		expect(joinNames(["Harbor", "Orders"])).toBe("Harbor and Orders");
		expect(joinNames(["A", "B", "C"])).toBe("A, B and C");
	});

	test("counts agents across the desks that have some, and the notes", () => {
		expect(
			text([desk("Harbor", 2, 1), desk("Orders", 1, 2), desk("Tide", 0, 0)]),
		).toBe("3 agents at work across Harbor and Orders. 3 things wait for you.");
	});

	test("nothing going on says so, and never says calm or quiet", () => {
		const t = text([desk("Harbor", 0, 0), desk("Orders", 0, 0)]);
		expect(t).toBe("Nobody is working right now. Nothing waits for you.");
		expect(t).not.toMatch(/calm|quiet/i);
	});

	test("a stuck lead comes first, by name", () => {
		expect(
			text([desk("Harbor", 1, 0, true), desk("Orders", 0, 0)]),
		).toStartWith("Harbor's lead is stuck.");
	});

	test("an unread desk is named, not counted as zero", () => {
		const t = text([
			desk("Harbor", 1, 0),
			{ name: "Orders", counts: null, stuck: false },
		]);
		expect(t).toContain("I haven't read Orders yet.");
		expect(t).toContain("1 agent at work");
	});

	test("no desks at all", () => {
		expect(text([])).toContain("A blank room");
	});

	test("every count is host-observed and the connecting words claim nothing", () => {
		for (const s of roomLine([desk("Harbor", 2, 1)]))
			expect(["host-observed", null]).toContain(s.claim);
		expect(
			roomLine([desk("Harbor", 2, 1)]).some((s) => s.claim === "host-observed"),
		).toBe(true);
	});

	test("it uses no strong status word", () => {
		const words = new RegExp(`\\b(${STRONG_WORDS.join("|")})\\b`, "i");
		for (const set of [
			[desk("Harbor", 2, 1, true)],
			[desk("Harbor", 0, 0)],
			[],
		])
			expect(text(set)).not.toMatch(words);
	});
});
