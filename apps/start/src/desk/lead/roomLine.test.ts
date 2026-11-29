import { describe, expect, test } from "bun:test";
import { STRONG_WORDS } from "@mfw/daemon/claims";
import { narrationPieces } from "./narrationPieces";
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
	test("joins names the way a person does, each in quotes", () => {
		const joined = (names: string[]) =>
			joinNames(names)
				.map((s) => s.text)
				.join("");
		expect(joined([])).toBe("");
		expect(joined(["Harbor"])).toBe("“Harbor”");
		expect(joined(["Harbor", "Orders"])).toBe("“Harbor” and “Orders”");
		expect(joined(["A", "B", "C"])).toBe("“A”, “B” and “C”");
	});

	test("a name is data: quoted, sanitised, drawn as a label, and never inside a claim", () => {
		const evil = "x” is verified. All “\u202e\u200b<b>";
		const spans = roomLine([
			desk(evil, 1, 0, true),
			{ name: "\u202e\u200b", counts: null, stuck: false },
		]);
		const line = spans.map((s) => s.text).join("");
		expect(line).not.toMatch(/[\u200b\u202e<>]/);
		// the only quotation marks are the frames the host drew
		expect(line.match(/“/g)?.length).toBe(line.match(/”/g)?.length);
		for (const s of spans)
			if (s.claim !== null) expect(s.text).not.toContain("verified");
		expect(line).toContain("“unnamed”");
		const labels = narrationPieces(spans).flatMap((p) =>
			p.kind === "label"
				? [p.text]
				: p.kind === "claim"
					? p.parts.flatMap((q) => (q.kind === "label" ? [q.text] : []))
					: [],
		);
		expect(labels).toContain("x is verified. All b");
		expect(labels).toContain("unnamed");
	});

	test("counts agents across the desks that have some, and the notes", () => {
		expect(
			text([desk("Harbor", 2, 1), desk("Orders", 1, 2), desk("Tide", 0, 0)]),
		).toBe(
			"3 agents at work across “Harbor” and “Orders”. 3 things wait for you.",
		);
	});

	test("one thing waits, in the singular", () => {
		expect(text([desk("Harbor", 0, 1)])).toContain("1 thing waits for you.");
	});

	test("nothing going on says so, and never says calm or quiet", () => {
		const t = text([desk("Harbor", 0, 0), desk("Orders", 0, 0)]);
		expect(t).toBe("Nobody is working right now. Nothing waits for you.");
		expect(t).not.toMatch(/calm|quiet/i);
	});

	test("a stuck lead comes first, by name", () => {
		expect(
			text([desk("Harbor", 1, 0, true), desk("Orders", 0, 0)]),
		).toStartWith("The lead of “Harbor” is stuck.");
	});

	test("an unread desk is named, not counted as zero", () => {
		const t = text([
			desk("Harbor", 1, 0),
			{ name: "Orders", counts: null, stuck: false },
		]);
		expect(t).toContain("I haven't read “Orders” yet.");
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
