import { describe, expect, test } from "bun:test";
import { GUARDED_WORDS } from "@mfw/daemon/claims";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { CANCEL_CAUSES, cancelSentence } from "@mfw/daemon/merge-approval";
import { renderToStaticMarkup } from "react-dom/server";

import {
	CANCELS_HINT,
	DecisionBar,
	decisionFor,
	PICKED_NOTE,
	PickNote,
	type ReviewMergeJob,
	WAITS_FOR,
} from "./DecisionBar";

/** The review screen's last row in each state of the merge job, as rendered. */

const LANDED = "This has already landed on “main”. To undo it, revert it.";
const LANDING = "It&#x27;s landing right now. Try again in a moment.";

const job = (
	state: NonNullable<ReviewMergeJob>["state"],
	over: Partial<NonNullable<ReviewMergeJob>> = {},
): ReviewMergeJob => ({
	state,
	paused: null,
	cancelCause: null,
	target: "main",
	blocked: null,
	waits: null,
	...over,
});

function render(
	status: string | undefined,
	mergeJob: ReviewMergeJob,
	otherPicked = false,
) {
	const html = renderToStaticMarkup(
		<DecisionBar
			decision={decisionFor(
				status,
				mergeJob,
				undefined,
				false,
				false,
				otherPicked,
			)}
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

	test("queued behind a red branch says the queue is paused, naming the branch that is red", () => {
		const r = render(
			"review",
			job("queued", {
				paused: { by: "red", branch: "trunk" },
				target: "develop",
			}),
		);
		expect(r.html).toContain("\u201ctrunk\u201d is red");
		// It waits for the branch, not for its turn.
		expect(r.html).not.toContain("behind the");
		expect(r.html).not.toContain("develop");
		expect(r.reject).toBe("on");
		// A red recorded before reds named a branch: the one the merge lands on.
		expect(
			render(
				"review",
				job("queued", {
					paused: { by: "red", branch: null },
					target: "trunk",
				}),
			).html,
		).toContain("\u201ctrunk\u201d is red");
	});

	test("queued while another checkout holds every merge says that, and nothing of a red", () => {
		const r = render("review", job("queued", { paused: { by: "checkout" } }));
		expect(r.html).toContain("every merge is held");
		expect(r.html).not.toContain("is red");
		expect(r.html).not.toContain("behind the merge lock");
		expect(r.reject).toBe("on");
	});

	// A merge that waits for more than its turn says what for, whether its task
	// is in review or still held by the group of attempts it was picked from.
	test.each(
		(Object.keys(WAITS_FOR) as (keyof typeof WAITS_FOR)[]).flatMap((why) => [
			[why, "review"] as const,
			[why, "in_progress"] as const,
		]),
	)("waits (%s, task %s): says what for, never the merge lock", (why, status) => {
		const r = render(
			status,
			job("queued", { waits: why, paused: { by: "red", branch: "main" } }),
		);
		const said = WAITS_FOR[why];
		expect(r.html).toContain(said);
		for (const wrong of ["merge lock", "No longer awaiting", "is red"])
			expect(r.html).not.toContain(wrong);
		expect([r.approve, r.reject]).toEqual(
			status === "review" ? ["off", "on"] : ["none", "none"],
		);
		expect(r.html).not.toMatch(/\blanded\b/i);
		expect(said).toMatch(/waiting|will not/);
	});

	test("a paused queue is said of a task still held by its group too", () => {
		const r = render(
			"in_progress",
			job("queued", { paused: { by: "red", branch: "main" } }),
		);
		expect(r.html).toContain("“main” is red");
		expect(r.html).not.toContain("No longer awaiting");
	});

	test("another attempt than the picked one: approve is off, and says why", () => {
		const r = render("review", null, true);
		expect([r.approve, r.reject]).toEqual(["off", "on"]);
		expect(r.html).toContain(PLAIN.otherAttemptPicked);
	});

	// Never merely queued, whoever queued it: an automatic merge's task is not
	// in review, and says the same.
	test.each([
		["review", "git", "git: fatal"],
		["in_progress", "git", "git: fatal"],
		["review", "check", "mfw will not use git"],
		["review", "error", null],
		["ready", "error", null],
	] as const)("landing keeps failing (task %s, by %s): says so, never merely queued", (status, by, said) => {
		const r = render(
			status,
			job("queued", { blocked: { by, said, failures: 2 } }),
		);
		const message =
			/data-testid="decision-message">([\s\S]*?)<\/span><\/span>/.exec(
				r.html,
			)?.[1] ?? "";
		expect(message).toContain("keeps failing");
		expect(message).toContain("note on the desk");
		// Only git's own refusal is said to be git's.
		expect(message.includes("git refuses")).toBe(by === "git");
		expect(message.includes("mfw will not run git")).toBe(by === "check");
		for (const calm of ["merge lock", "No longer awaiting", "Approved"])
			expect(message).not.toContain(calm);
		expect([r.approve, r.reject]).toEqual(
			status === "review" ? ["off", "on"] : ["none", "none"],
		);
		if (status === "review") expect(r.html).toContain(CANCELS_HINT);
		expect(r.html).not.toMatch(/\blanded\b/i);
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
		for (const said of [
			...Object.values(WAITS_FOR),
			PICKED_NOTE,
			PLAIN.otherAttemptPicked,
			renderToStaticMarkup(<PickNote offers />),
		])
			expect([said, word.test(said)]).toEqual([said, false]);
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
