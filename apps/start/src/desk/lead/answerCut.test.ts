import { describe, expect, test } from "bun:test";
import { guardText, HostEvidence } from "@mfw/daemon/claims";
import { capGuarded, quoteData } from "@mfw/daemon/lead/quote-data";
import {
	ANSWER_CHARS,
	answerParts,
	answerSpans,
	type ChatAnswerView,
} from "./chatRows";

/**
 * The screen cuts a long answer after the server's claim guard marked it. No
 * cut, wherever it falls, may leave a strong word without its whole marker, or
 * half a marker on its own.
 */

const MARK = " (brain's claim, no host record)";
const guard = (text: string) =>
	guardText(text, HostEvidence.empty(), { author: "brain", subject: null })
		.text;

/** Every strong word still has its mark, and every mark that began is whole. */
function expectMarked(drawn: string, label: number) {
	// The screen draws one plain apostrophe, in the mark too.
	const text = drawn.replace(/’/g, "'");
	expect([label, guard(text)]).toEqual([label, text]);
	expect([label, text.split("(brain").length]).toEqual([
		label,
		text.split(MARK).length,
	]);
	expect([label, /\((?:b|br|bra|brai)…?$/.test(text)]).toEqual([label, false]);
}

const answer = (
	text: string,
	spans?: ChatAnswerView["spans"],
): ChatAnswerView =>
	({
		kind: "answer",
		id: "a1",
		questionId: "q1",
		at: 1,
		source: "brain",
		text,
		...(spans ? { spans } : {}),
		citations: [],
		grounded: false,
		provenance: ["brain"],
		intent: "question",
	}) as ChatAnswerView;

/** A guarded line whose strong words sit `lead` characters in. */
const long = (lead: number, words: string) =>
	guard(
		`${"Quiet. ".repeat(400).slice(0, lead)} all ${words} now. ${"Then more. ".repeat(30)}`,
	);

describe("an answer cut by the screen keeps every claim marked", () => {
	for (const words of ["merged", "verified and deployed"])
		test(`plain, with "${words}" around the cut`, () => {
			let seen = 0;
			for (let lead = ANSWER_CHARS - 90; lead <= ANSWER_CHARS + 5; lead++) {
				const text = answerSpans(answer(long(lead, words)))[0]?.text ?? "";
				expectMarked(text, lead);
				expect(Array.from(text).length).toBeLessThanOrEqual(ANSWER_CHARS);
				if (text.replace(/’/g, "'").includes(MARK)) seen++;
			}
			// The cut is not simply made far in front: a mark that fits is shown.
			expect(seen).toBeGreaterThan(0);
		});

	test("in runs, with the mark outside the frame its word is in", () => {
		for (let lead = ANSWER_CHARS - 90; lead <= ANSWER_CHARS + 5; lead++) {
			const full = long(lead, "merged");
			const at = full.indexOf(" all merged");
			const mark = full.indexOf(MARK);
			const parts = answerParts(
				answer(full, [
					{ text: full.slice(0, at), claim: "inference" },
					{ text: full.slice(at, mark), claim: "inference", data: true },
					{ text: full.slice(mark), claim: "inference" },
				]),
			);
			const text = parts.map((p) => p.text).join("");
			expectMarked(text, lead);
			expect(Array.from(text).length).toBeLessThanOrEqual(ANSWER_CHARS);
		}
	});

	test("capGuarded never splits a mark, at any length", () => {
		const text = guard(
			"The docs are quiet. Billing is fixed and merged today, and the queue is healthy.",
		);
		for (let max = 1; max <= text.length + 2; max++)
			expectMarked(capGuarded(text, max), max);
		expect(capGuarded(text, text.length)).toBe(text);
	});

	test("quoteData never splits a mark, at any length", () => {
		for (let max = 8; max <= 120; max++) {
			const out = quoteData(
				"all merged and verified, then deployed, healthy and passing",
				max,
				"lead",
			);
			expectMarked(out, max);
		}
	});
});
