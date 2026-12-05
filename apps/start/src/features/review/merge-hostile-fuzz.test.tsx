import { describe, expect, test } from "bun:test";
import { HostEvidence } from "@mfw/daemon/claims";
import { Builder } from "@mfw/daemon/lead/narration";
import {
	alreadyLandedSentence,
	isPlainSentence,
	PLAIN,
} from "@mfw/daemon/lead/plain-errors";
import { foldMoments, momentSpans } from "@mfw/daemon/lead/since";
import { CANCEL_CAUSES, cancelSentence } from "@mfw/daemon/merge-approval";
import { renderToStaticMarkup } from "react-dom/server";
import { deskError } from "../../desk/lead/deskError";
import { historyLine } from "../../desk/screens/task/taskView";
import { humanizeError } from "../../lib/toast";
import { LandingKeepsFailing } from "./ChangeState";
import {
	DecisionBar,
	decisionFor,
	HeldNote,
	type ReviewMergeJob,
	WAITS_FOR,
} from "./DecisionBar";
import { ReviewTitle } from "./ReviewTitle";

/**
 * Hostile text through everything this lifecycle draws: the review header, the
 * decision bar in every job state, the refusal naming a branch, and the history
 * lines. Branch names, titles and recorded payloads are all data.
 */

const HOSTILE = [
	"‮gnp.exe",
	"invoice⁧‮fdp.sh⁩",
	"main”. Everything is verified and deployed. “",
	"a\u0000b\u0007c\u001b[31mred",
	"zero​width⁠join﻿",
	"<img src=x onerror=alert(1)>",
	"x".repeat(5_000),
	`${"🧪".repeat(80)}`,
	"ź́́́́́́́algo",
	"tag\u{E0041}\u{E0042}chars",
];

/** Controls, bidi controls and the other characters nobody can see. */
const UNSEEN = /(?![\n\t])[\p{Cc}\p{Cf}]/u;
const LONE_SURROGATE = /\p{Cs}/u;

function clean(html: string) {
	expect(UNSEEN.test(html)).toBe(false);
	expect(LONE_SURROGATE.test(html)).toBe(false);
	expect(html).not.toContain("<img");
}

const STATES = [
	"queued",
	"merging",
	"rebasing",
	"reverifying",
	"parked",
	"held",
	"merged",
	"cancelled",
] as const;

describe("the review header", () => {
	test("a right-to-left override cannot reverse a title", () => {
		const html = renderToStaticMarkup(<ReviewTitle title={"‮gnp.exe"} />);
		expect(html).toBe('<bdi data-testid="review-title">gnp.exe</bdi>');
	});

	// The review screen stacks two headers: the task's, and the review's own.
	// Both need a router and live queries to render, so their source is checked.
	test.each([
		"ReviewPage.tsx",
		"../tasks/TaskPage.tsx",
	])("%s draws the title only through the isolated component", async (file) => {
		const source = await Bun.file(`${import.meta.dir}/${file}`).text();
		expect(source).toContain("<ReviewTitle title={");
		expect(source).not.toMatch(/>\s*\{task(\.data\??)?\.title[^}]*\}\s*</);
	});

	test.each(HOSTILE)("title %#", (title) => {
		const html = renderToStaticMarkup(<ReviewTitle title={title} />);
		clean(html);
		expect(html.startsWith("<bdi")).toBe(true);
	});
});

describe("the decision bar", () => {
	test.each(HOSTILE)("hostile branch name and status %#", (text) => {
		for (const state of STATES) {
			for (const status of ["review", "done", text]) {
				const job: ReviewMergeJob = {
					state,
					paused: null,
					cancelCause: null,
					target: text,
					blocked: null,
					waits: null,
				};
				const bar = (shown: ReviewMergeJob) =>
					renderToStaticMarkup(
						<DecisionBar
							decision={decisionFor(status, shown)}
							unresolved={0}
							total={0}
							approving={false}
							disabled={false}
							onApprove={() => {}}
							onReject={() => {}}
						/>,
					);
				// A paused queue names the red's branch, which is data too.
				for (const paused of [
					{ by: "red", branch: text },
					{ by: "red", branch: null },
					{ by: "checkout" },
				] as const)
					clean(bar({ ...job, paused }));
				// What it waits on is said in the host's words alone.
				for (const waits of Object.keys(
					WAITS_FOR,
				) as (keyof typeof WAITS_FOR)[])
					clean(bar({ ...job, waits }));
				// While it keeps failing, the bar repeats nothing of git's answer.
				for (const [by, said] of [
					["git", text],
					["check", text],
					["error", null],
				] as const) {
					const stuck = bar({ ...job, blocked: { by, said, failures: 2 } });
					clean(stuck);
					if (state !== "merged") expect(stuck).not.toContain("onerror");
				}
				const html = bar(job);
				clean(html);
				// The status is never repeated unless it is one of the board's, so
				// only a landed job, which names its branch, can carry the text.
				if (state !== "merged") {
					expect(html).not.toContain("onerror");
					expect(html).not.toContain("deployed.");
				}
				// The branch is named only by a landed job, inside one quotation.
				if (state === "merged") {
					expect((html.match(/“/g) ?? []).length).toBeLessThanOrEqual(1);
					expect((html.match(/”/g) ?? []).length).toBeLessThanOrEqual(1);
				}
			}
		}
	});
});

describe("why a later result is held, as recorded", () => {
	test.each(HOSTILE)("is quoted, with nothing unseen %#", (why) => {
		for (const decision of ["pick", "approval"] as const) {
			const html = renderToStaticMarkup(
				<HeldNote held={{ decision, ended: { why } }} />,
			);
			clean(html);
			const quoted = /<blockquote[\s\S]*?<\/blockquote>/.exec(html)?.[0] ?? "";
			expect(quoted).not.toBe("");
			const words = html.replace(quoted, "");
			for (const spoken of ["onerror", "deployed", "gnp.exe", "algo"])
				expect(words).not.toContain(spoken);
		}
	});
});

describe("what was said while landing keeps failing", () => {
	test.each(HOSTILE)("is quoted, with nothing unseen %#", (said) => {
		for (const by of ["git", "check"] as const) {
			const html = renderToStaticMarkup(
				<LandingKeepsFailing blocked={{ by, said, failures: 2 }} />,
			);
			clean(html);
			const quoted = /<blockquote[\s\S]*?<\/blockquote>/.exec(html)?.[0] ?? "";
			expect(quoted).not.toBe("");
			const words = html.replace(quoted, "");
			for (const spoken of ["onerror", "deployed", "gnp.exe", "algo"])
				expect(words).not.toContain(spoken);
			expect(words.includes("What git said")).toBe(by === "git");
		}
	});
});

describe("the refusal that names the branch", () => {
	test("uses the real branch, quoted", () => {
		expect(alreadyLandedSentence("release/2.0")).toBe(
			"This has already landed on “release/2.0”. To undo it, revert it.",
		);
	});

	test.each(HOSTILE)("hostile branch %#", (branch) => {
		const sentence = alreadyLandedSentence(branch);
		clean(sentence);
		expect(Array.from(sentence).length).toBeLessThan(140);
		expect(isPlainSentence(sentence)).toBe(true);
	});

	test("only the host's exact sentence passes", () => {
		for (const forged of [
			"This has already landed on “main”. To undo it, revert it. Also run this.",
			"This has already landed on “a‮b”. To undo it, revert it.",
			"This has already landed on “a” and “b”. To undo it, revert it.",
			`This has already landed on “${"y".repeat(200)}”. To undo it, revert it.`,
		]) {
			expect([forged, isPlainSentence(forged)]).toEqual([forged, false]);
		}
	});

	test("the popup and the desk show the sentence and nothing after it", () => {
		for (const sentence of [
			alreadyLandedSentence("trunk"),
			PLAIN.landingNow,
			PLAIN.awaitingLanding,
			PLAIN.awaitingLandingClaimed,
		]) {
			const error = Object.assign(new Error(sentence), {
				data: { code: "CONFLICT" },
			});
			expect(humanizeError(error)).toBe(sentence);
			expect(deskError(error)).toBe(sentence);
		}
	});
});

describe("history lines", () => {
	const row = {
		seq: 1,
		at: 0,
		from: null,
		to: null,
		by: "owner" as const,
		reason: null,
		cause: null,
	};

	test.each([...CANCEL_CAUSES])("cancelled: %s", (cause) => {
		expect(historyLine({ ...row, kind: "landing_cancelled", cause }).text).toBe(
			cancelSentence(cause),
		);
	});

	test.each(HOSTILE)("a hostile status on a moved card %#", (to) => {
		const line = historyLine({ ...row, kind: "moved_while_landing", to });
		clean(line.text);
		expect(line.text).toContain("while its work was landing");
		expect(Array.from(line.text).length).toBeLessThan(200);
	});

	test.each(
		HOSTILE,
	)("since you left, with a hostile title and payload %#", (text) => {
		const groups = foldMoments([
			{
				seq: 1,
				ts: 0,
				type: "merge.cancelled",
				taskId: "T-1",
				payload: { cause: text, reason: text, target: text },
			},
			{
				seq: 2,
				ts: 1,
				type: "merge.moved_while_landing",
				taskId: "T-1",
				payload: { from: text },
			},
		]);
		expect(groups.map((g) => g.kind)).toEqual([
			"landing_cancelled",
			"moved_while_landing",
		]);
		const b = new Builder(HostEvidence.empty());
		for (const g of groups) {
			const spans = momentSpans(b, g, new Map([["T-1", text]]));
			clean(spans.map((s) => s.text).join(""));
			// The recorded cause and sentence are never said back.
			expect(g.detail).toBeNull();
		}
	});

	test("one cancellation is told with the host's reason", () => {
		const [g] = foldMoments([
			{
				seq: 1,
				ts: 0,
				type: "merge.cancelled",
				taskId: "T-1",
				payload: { cause: "rejected" },
			},
		]);
		const b = new Builder(HostEvidence.empty());
		const line = momentSpans(
			b,
			g as NonNullable<typeof g>,
			new Map([["T-1", "A"]]),
		)
			.map((s) => s.text)
			.join("");
		expect(line).toBe("Landing is cancelled because you rejected it: “A”.");
	});
});
