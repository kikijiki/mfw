import { describe, expect, test } from "bun:test";
import { GUARDED_WORDS } from "@mfw/daemon/claims";
import { CANCEL_CAUSES, cancelSentence } from "@mfw/daemon/merge-approval";
import { renderToStaticMarkup } from "react-dom/server";

import {
	CANCELS_HINT,
	DecisionBar,
	decisionFor,
	type ReviewMergeJob,
} from "./DecisionBar";

/** The review screen's last row in each state of the merge job, as rendered. */

const LANDED = "This has already landed on “main”. To undo it, revert it.";
const LANDING = "It&#x27;s landing right now. Try again in a moment.";

const job = (
	state: NonNullable<ReviewMergeJob>["state"],
	over: Partial<NonNullable<ReviewMergeJob>> = {},
): ReviewMergeJob => ({
	state,
	paused: false,
	cancelCause: null,
	target: "main",
	...over,
});

function render(status: string | undefined, mergeJob: ReviewMergeJob) {
	const html = renderToStaticMarkup(
		<DecisionBar
			decision={decisionFor(status, mergeJob)}
			unresolved={0}
			total={0}
			approving={false}
			disabled={false}
			onApprove={() => {}}
			onReject={() => {}}
		/>,
	);
	const button = (id: string): "on" | "off" | "none" => {
		const tag = html.match(
			new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`),
		)?.[0];
		if (!tag) return "none";
		return /\sdisabled=""/.test(tag) ? "off" : "on";
	};
	return { html, approve: button("approve"), reject: button("reject") };
}

describe("the review screen's decision bar", () => {
	test("awaiting a decision: both buttons, no hint", () => {
		const r = render("review", null);
		expect([r.approve, r.reject]).toEqual(["on", "on"]);
		expect(r.html).not.toContain(CANCELS_HINT);
	});

	test.each([
		"queued",
		"rebasing",
		"reverifying",
		"parked",
		"held",
	] as const)("%s: rejecting stays possible and says it also cancels the merge", (state) => {
		const r = render("review", job(state));
		expect([r.approve, r.reject]).toEqual(["off", "on"]);
		expect(r.html).toContain(CANCELS_HINT);
		expect(r.html).toContain('aria-describedby="reject-hint"');
		expect(r.html).toContain("Approved");
	});

	test("queued behind a red main says the queue is paused", () => {
		const r = render(
			"review",
			job("queued", { paused: true, target: "trunk" }),
		);
		expect(r.html).toContain("\u201ctrunk\u201d is red");
		expect(r.reject).toBe("on");
	});

	test("landing: both disabled, with the sentence", () => {
		const r = render("review", job("merging"));
		expect([r.approve, r.reject]).toEqual(["off", "off"]);
		expect(r.html).toContain(LANDING);
		expect(r.html).not.toContain(CANCELS_HINT);
	});

	test.each([
		"done",
		"review",
		undefined,
	])("landed (task %s): both disabled, with the sentence", (status) => {
		const r = render(status, job("merged"));
		expect([r.approve, r.reject]).toEqual(["off", "off"]);
		expect(r.html).toContain(LANDED);
	});

	test("cancelled and no longer in review: the history line, no buttons", () => {
		const r = render("ready", job("cancelled", { cancelCause: "rejected" }));
		expect([r.approve, r.reject]).toEqual(["none", "none"]);
		expect(r.html).toContain("Landing is cancelled because you rejected it.");
	});

	test("cancelled and back in review: the history line and a new decision", () => {
		const r = render("review", job("cancelled", { cancelCause: "moved" }));
		expect([r.approve, r.reject]).toEqual(["on", "on"]);
		expect(r.html).toContain(
			"Landing is cancelled because the task was moved.",
		);
	});

	test("an unknown cause, and a status from the server, stay inside host sentences", () => {
		const r = render("ready", job("cancelled"));
		expect(r.html).toContain("Landing is cancelled.");
		expect(render("backlog", null).html).toContain(
			"No longer awaiting review (status: backlog). Read only.",
		);
	});

	test("no history line carries a word only a host record may state", () => {
		const word = new RegExp(`\\b(${GUARDED_WORDS.join("|")}|landed)\\b`, "i");
		for (const cause of CANCEL_CAUSES) {
			expect([cause, word.test(cancelSentence(cause))]).toEqual([cause, false]);
		}
		// "landed" is said only for a job the host recorded as landed.
		for (const state of [
			"queued",
			"merging",
			"rebasing",
			"reverifying",
			"parked",
			"held",
			"cancelled",
		] as const) {
			expect(render("review", job(state)).html).not.toMatch(/\blanded\b/i);
		}
	});
});
