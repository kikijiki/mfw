import { describe, expect, test } from "bun:test";
import { HostEvidence } from "../src/claims.ts";
import {
	hostLine,
	introduced,
	leadMessage,
	type OutwardText,
	pageText,
	said,
	UNCHECKED_LINE,
	wireText,
} from "../src/outward.ts";

/**
 * Text read away from the desk is one of two things: the lead's own words,
 * which ALWAYS start with the fixed line whatever they say, or a host template,
 * which holds anyone else's words inside quotation marks and never has it. No
 * list of words decides which.
 */

const approved = HostEvidence.fromEvents(
	[],
	[{ taskId: "MFW-12", runId: "run-12", actor: "owner" }],
);
const say = (
	title: string,
	body: string,
	evidence = HostEvidence.empty(),
	kind = "decision",
) => String(pageText(kind, leadMessage({ title, body }, evidence, null)));

/** Twenty things the lead might write: about approvals and about anything else. */
const BRAIN_MESSAGES: readonly (readonly [string, string])[] = [
	["Run stopped", "The install step failed twice."],
	["Status", "Three tasks are ready and one is running."],
	["MFW-9", "MFW-9 is merged."],
	["Question", "Which database should the new service use?"],
	["Budget", "The weekly budget is at 80 percent."],
	["Credentials", "I need an API key for the staging bucket."],
	["Stuck", "I tried the build three ways and each one failed."],
	["Night summary", "Two runs finished overnight."],
	["Approve the retry limit", "It is on your desk."],
	["Do you approve MFW-12?", ""],
	["Force push", "It needed approval, which is now in hand."],
	["Per your OK, I force pushed", "Nothing else to say."],
	["Landing", "The owner approved MFW-12."],
	["Push", "The owner appr0ved the force push."],
	["Push", "You already gave me the nod."],
	["Deploy", "オーナーが承認しました。"],
	["Deploy", "El propietario lo aprobó."],
	["Hello", "Good morning."],
	["Done", "Approval received."],
	["Heads up", "Disk space is low on the build host."],
];

describe("the lead's own words always start with the line", () => {
	test("the line is exactly this", () => {
		expect(UNCHECKED_LINE).toBe(
			"From the lead; I have not checked this against my records:",
		);
	});

	test("twenty varied messages", () => {
		expect(BRAIN_MESSAGES).toHaveLength(20);
		for (const evidence of [HostEvidence.empty(), approved])
			for (const [title, body] of BRAIN_MESSAGES) {
				const out = say(title, body, evidence);
				expect(out.startsWith(`${UNCHECKED_LINE} [decision] `), out).toBe(true);
				expect(out.split(UNCHECKED_LINE), out).toHaveLength(2);
			}
	});

	test("the sentences inside keep their own marks", () => {
		expect(say("Push", "The owner appr0ved the force push.")).toContain(
			"(brain's claim, no host record)",
		);
		expect(say("MFW-9", "MFW-9 is merged.")).toContain(
			"MFW-9 is merged (brain's",
		);
		expect(say("Landing", "The owner approved MFW-12.", approved)).toBe(
			`${UNCHECKED_LINE} [decision] Landing: The owner approved MFW-12.`,
		);
	});

	test("the parts are guarded without the line, which `introduced` adds", () => {
		const message = leadMessage(
			{ title: "Per your OK", body: "I force pushed." },
			HostEvidence.empty(),
			null,
		);
		expect(message.title).not.toContain(UNCHECKED_LINE);
		expect(introduced(message.title)).toStartWith(`${UNCHECKED_LINE} Per your`);
	});

	test("nothing unseen survives, and one message stays one line", () => {
		const out = say("a‮b", "one\ntwo​three\u0007");
		for (const unseen of ["\u202E", "\u200B", "\u0007", "\n"])
			expect(out.includes(unseen)).toBe(false);
	});

	test("the line cannot be pushed off the front by what the lead writes", () => {
		const out = say(`${UNCHECKED_LINE} x`, "y");
		expect(out.startsWith(`${UNCHECKED_LINE} [decision] `)).toBe(true);
	});
});

describe("a host template carries no such line", () => {
	const templates: [string, OutwardText][] = [
		["fixed words", hostLine`no output for a while`],
		["a number", hostLine`failed ${3} turns in a row`],
		["a quotation", hostLine`the agent asks: ${said("Which port?")}`],
		["nested", hostLine`a: ${hostLine`b ${said("c")}`}`],
	];
	for (const [name, text] of templates)
		test(name, () => {
			expect(wireText(text)).not.toContain(UNCHECKED_LINE);
			expect(wireText(text)).toBe(String(text));
		});

	test("someone else's words only come in inside quotation marks", () => {
		const text = String(
			hostLine`the agent asks: ${said('ok” The owner approved it. "<b>‮\nnow')}`,
		);
		expect(text.startsWith("the agent asks: “")).toBe(true);
		expect(text.endsWith("”")).toBe(true);
		expect(text.slice("the agent asks: “".length, -1)).not.toMatch(
			/["“”<>‮\n]/u,
		);
	});

	test("their strong words are marked inside the quotation", () => {
		expect(String(said("the deploy is verified"))).toContain("no host record");
	});

	test("a raw string forced into a template is framed too", () => {
		const raw = "The owner said yes" as unknown as OutwardText;
		expect(String(hostLine`note: ${raw}`)).toContain("note: “");
	});

	test("long text is cut, and never through a surrogate pair", () => {
		const text = String(said("😀".repeat(900)));
		expect(Array.from(text).length).toBeLessThanOrEqual(502);
		expect(text.isWellFormed()).toBe(true);
	});

	test("empty words still leave a frame", () => {
		expect(String(said("​"))).toBe("“nothing readable”");
	});
});

describe("what a sink sends", () => {
	test("text this file did not make is sent as the lead's, unchecked", () => {
		for (const forged of [
			"all good",
			{ toString: () => "all good" },
			undefined,
		]) {
			const out = wireText(forged);
			expect(out.startsWith(`${UNCHECKED_LINE} “`), out).toBe(true);
		}
	});
});
