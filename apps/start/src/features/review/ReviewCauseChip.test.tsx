import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { ReviewCauseChip } from "./ReviewCauseChip";

/**
 * Why a change waits for a person, in the review header. The longest of these is
 * several lines on a phone, and a chip is one line unless told otherwise: it was
 * cut off before it said that the change is the owner's to judge. A real
 * browser measures the result; this keeps what it depends on.
 */
describe("why the change waits for a person", () => {
	const html = renderToString(<ReviewCauseChip cause="change_not_whole" />);
	const classes = (/class="([^"]*)"/.exec(html)?.[1] ?? "").split(" ");

	test("is said in full", () => {
		expect(html).toContain(
			"No automatic review of the whole change: it is too large or not all text, or what delivers a criterion is more than one reviewer call holds. It is yours to judge",
		);
	});

	test("wraps within the header instead of running out of it", () => {
		expect(classes).toContain("whitespace-normal");
		expect(classes).toContain("min-w-0");
		expect(classes).toContain("shrink");
		expect(classes).toContain("h-auto");
		expect(classes).not.toContain("whitespace-nowrap");
		expect(classes).not.toContain("shrink-0");
		expect(classes).not.toContain("h-5");
	});
});
