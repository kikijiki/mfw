import { describe, expect, test } from "bun:test";
import { answerBadges } from "./answerBadges";

const answer = (over: Record<string, unknown> = {}) =>
	({
		id: "a1",
		kind: "answer",
		at: 2,
		questionId: "q1",
		text: "One run is live.",
		source: "records",
		citations: [],
		grounded: true,
		provenance: ["host"],
		intent: "question",
		...over,
	}) as never;

describe("an answer says what it is", () => {
	const label = (o: Record<string, unknown>) =>
		answerBadges(answer(o)).map((b) => b.label);
	test("records and the lead's own words are told apart", () => {
		expect(label({})).toEqual(["from the records"]);
		expect(label({ source: "brain", grounded: false })).toEqual([
			"my words",
			"unverified: no record",
		]);
	});
	test("unbacked claims and agent text are said", () => {
		expect(label({ source: "brain", unbackedClaims: 2 })).toContain(
			"2 unbacked claims",
		);
		expect(label({ unbackedClaims: 1 })).toContain("1 unbacked claim");
		expect(
			label({ source: "brain", provenance: ["owner", "agent"] }),
		).toContain("drew on agent text");
		expect(label({ provenance: ["external"] })).toContain("drew on agent text");
	});
	test("every badge carries a tip", () => {
		for (const b of answerBadges(
			answer({
				source: "brain",
				grounded: false,
				unbackedClaims: 1,
				provenance: ["agent"],
			}),
		))
			expect(b.tip.length).toBeGreaterThan(0);
	});
});
