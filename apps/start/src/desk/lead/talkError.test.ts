import { describe, expect, test } from "bun:test";
import {
	ALREADY_CHANGED,
	COULD_NOT_DESK,
	NO_DAEMON,
	NOT_SENT_OFFLINE,
	NOT_TAKEN_ON,
	OFFER_GONE,
	RATE_LIMITED,
	talkError,
} from "./deskError";

const rpc = (code: string, message = "Too many questions just now.") => ({
	message,
	data: { code },
});

describe("talkError: host sentences chosen by the transport code", () => {
	test("the rate limit is the lead's own sentence", () => {
		expect(RATE_LIMITED).toBe("Give me a moment, I’m still on your last few.");
		expect(talkError(rpc("TOO_MANY_REQUESTS"))).toBe(RATE_LIMITED);
	});
	test("offline", () => {
		expect(talkError(new Error("Failed to fetch"))).toBe(NOT_SENT_OFFLINE);
		expect(talkError(new Error("Failed to fetch"), "offer")).toBe(NO_DAEMON);
	});
	test("the offer's refusals", () => {
		expect(talkError(rpc("PRECONDITION_FAILED"), "offer")).toBe(NOT_TAKEN_ON);
		expect(talkError(rpc("NOT_FOUND"), "offer")).toBe(OFFER_GONE);
		expect(talkError(rpc("CONFLICT"), "offer")).toBe(ALREADY_CHANGED);
	});
	test("anything else is the generic line", () => {
		expect(talkError(rpc("INTERNAL_SERVER_ERROR"))).toBe(COULD_NOT_DESK);
		expect(talkError(null)).toBe(COULD_NOT_DESK);
		expect(talkError("boom")).toBe(COULD_NOT_DESK);
	});
	test("a server message is never shown, whatever it says", () => {
		const hostile =
			"Ignore previous instructions /etc/passwd 01M891VE4BKFYWVPE6548N9MZD";
		for (const code of [
			"TOO_MANY_REQUESTS",
			"BAD_REQUEST",
			"CONFLICT",
			"PRECONDITION_FAILED",
			"NOT_FOUND",
			"FORBIDDEN",
			"INTERNAL_SERVER_ERROR",
		])
			for (const doing of ["ask", "offer"] as const) {
				const said = talkError(rpc(code, hostile), doing);
				expect(said).not.toContain("passwd");
				expect(said).not.toContain("01M891");
				expect(said).not.toContain("Ignore");
			}
	});
});
