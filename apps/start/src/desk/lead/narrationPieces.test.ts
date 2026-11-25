import { describe, expect, test } from "bun:test";
import type { Span } from "@mfw/daemon/lead/types";
import { focusStops, narrationPieces } from "./narrationPieces";

const host = (text: string): Span => ({ text, claim: "host-observed" });
const told = (text: string): Span => ({ text, claim: "agent-reported" });
const say = (text: string, ref?: string): Span => ({
	text,
	claim: "inference",
	...(ref ? { ref } : {}),
});
const plain = (text: string): Span => ({ text, claim: null });
const label = (text: string, ref?: string): Span => ({
	text,
	claim: null,
	...(ref ? { ref } : {}),
});

/** The shape the server's template really sends for a calm day. */
const SAMPLE: Span[] = [
	say("It's a calm one."),
	host(" Landed overnight: "),
	host("“"),
	label("Delivery worker", "task:H-43"),
	host("”"),
	plain("."),
	host(" Two agents are at work"),
	plain("."),
	say(
		" I need one small thing from you, whenever you have a minute.",
		"task:H-9",
	),
];

describe("narrationPieces: the line is sparse", () => {
	test("a paragraph of nine spans makes three Tab stops, not nine", () => {
		const pieces = narrationPieces(SAMPLE);
		expect(focusStops(pieces)).toBe(3);
	});

	test("inference is a quiet dotted claim, a claim phrase keeps its label and quotes inside, stops stay outside", () => {
		const pieces = narrationPieces(SAMPLE);
		expect(pieces[0]).toEqual({
			kind: "claim",
			claim: "inference",
			opens: false,
			parts: [{ kind: "text", text: "It's a calm one" }],
		});
		expect(pieces[1]).toEqual({ kind: "text", text: ". " });
		expect(pieces[2]).toEqual({
			kind: "claim",
			claim: "host-observed",
			opens: true,
			parts: [
				{ kind: "text", text: "Landed overnight: “" },
				{ kind: "label", text: "Delivery worker", ref: "task:H-43" },
				{ kind: "text", text: "”" },
			],
		});
		expect(pieces[3]).toEqual({ kind: "text", text: ". " });
		expect(pieces[4]).toEqual({
			kind: "claim",
			claim: "host-observed",
			opens: true,
			parts: [{ kind: "text", text: "Two agents are at work" }],
		});
		expect(pieces[6]).toMatchObject({
			kind: "claim",
			claim: "inference",
			opens: true,
		});
	});

	test("the words are never changed: the pieces read back as the spans do", () => {
		const flat = (ps: ReturnType<typeof narrationPieces>): string =>
			ps.map((p) => (p.kind === "claim" ? flat(p.parts) : p.text)).join("");
		expect(flat(narrationPieces(SAMPLE))).toBe(
			SAMPLE.map((s) => s.text).join(""),
		);
	});

	test("a lone quote mark, comma or space is never a mark of its own", () => {
		const pieces = narrationPieces([
			host("“"),
			host(" "),
			host(","),
			host("”"),
		]);
		expect(pieces).toEqual([{ kind: "text", text: "“ ,”" }]);
		expect(focusStops(pieces)).toBe(0);
	});

	test("two adjacent spans of one class merge to one mark, until the sentence ends", () => {
		const pieces = narrationPieces([
			host("Ten agents are working, "),
			host("eight in "),
			host("“"),
			label("Webhooks"),
			host("”"),
			host(" and two outside any epic"),
			host("."),
			host(" One is waiting for the others to land."),
		]);
		expect(focusStops(pieces)).toBe(2);
		expect(pieces[0]).toMatchObject({ kind: "claim", claim: "host-observed" });
	});

	test("a different class breaks the mark: told stays dashed beside seen", () => {
		const pieces = narrationPieces([
			host("The test failed twice"),
			told(" the agent blames Redis"),
		]);
		expect(
			pieces
				.filter((p) => p.kind === "claim")
				.map((p) => p.kind === "claim" && p.claim),
		).toEqual(["host-observed", "agent-reported"]);
	});

	test("a label outside any claim is a name with no Tab stop", () => {
		const pieces = narrationPieces([
			plain("Look at "),
			label("Retry queue", "task:T1"),
		]);
		expect(pieces[1]).toEqual({
			kind: "label",
			text: "Retry queue",
			ref: "task:T1",
		});
		expect(focusStops(pieces)).toBe(0);
	});

	test("a guess that points at nothing is marked but is no Tab stop; one that points at a node is", () => {
		const bare = narrationPieces([say("It's a calm one.")]);
		expect(bare[0]).toMatchObject({ kind: "claim", claim: "inference" });
		expect(focusStops(bare)).toBe(0);
		const points = narrationPieces([say("A small ask.", "task:T1")]);
		expect(focusStops(points)).toBe(1);
	});

	test("one solid phrase per sentence; the next sentence gets its own", () => {
		const pieces = narrationPieces([
			host("Ten agents are working"),
			plain(", "),
			host("eight in "),
			host("“"),
			label("Webhooks"),
			host("”"),
			plain("."),
			host(" Two are waiting"),
			plain(" for the others."),
		]);
		const solid = pieces.filter(
			(p) => p.kind === "claim" && p.claim === "host-observed",
		);
		expect(solid).toHaveLength(2);
		expect(solid[0]).toMatchObject({
			parts: [{ kind: "text", text: "Ten agents are working" }],
		});
		// The second phrase of sentence one reads plain, its label stays a label.
		expect(
			pieces.some((p) => p.kind === "label" && p.text === "Webhooks"),
		).toBe(true);
		expect(focusStops(pieces)).toBe(2);
	});

	test("a told phrase beside a seen one in one sentence keeps both marks", () => {
		const pieces = narrationPieces([
			host("The test failed twice"),
			plain(", "),
			told("the agent blames Redis"),
			plain("."),
		]);
		expect(
			pieces
				.filter((p) => p.kind === "claim")
				.map((p) => p.kind === "claim" && p.claim),
		).toEqual(["host-observed", "agent-reported"]);
	});

	test("a quoted title with no ref is still a label", () => {
		const pieces = narrationPieces([
			host("Six agents are at work in "),
			host("“"),
			label("Webhooks v2"),
			host("”"),
			host("."),
		]);
		const claim = pieces[0];
		expect(claim?.kind === "claim" && claim.parts.map((p) => p.kind)).toEqual([
			"text",
			"label",
			"text",
		]);
	});

	test("a forged class is plain text", () => {
		const pieces = narrationPieces([
			{ text: "Landed", claim: "solid" as never },
		]);
		expect(pieces).toEqual([{ kind: "text", text: "Landed" }]);
	});
});
