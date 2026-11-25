import { describe, expect, test } from "bun:test";
import { directionBadge, directionsOpen } from "./directions";

describe("direction rules", () => {
	test("each status reads plainly, and an unreceived one is not drafting", () => {
		expect(directionBadge("drafting", false).label).toBe(
			"waiting for the lead",
		);
		expect(directionBadge("drafting", true).label).toBe("drafting");
		expect(directionBadge("drafted", true).label).toBe("drafted");
		expect(directionBadge("held", true)).toEqual({
			label: "held for you",
			tone: "warn",
		});
		expect(directionBadge("done", true).tone).toBe("ok");
		expect(directionBadge("no_draft", true).label).toBe("no draft");
	});

	test("polling stops once every direction is settled", () => {
		expect(directionsOpen([{ status: "done" }, { status: "no_draft" }])).toBe(
			false,
		);
		expect(directionsOpen([{ status: "held" }])).toBe(true);
		expect(directionsOpen(undefined)).toBe(false);
	});
});
