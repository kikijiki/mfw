import { describe, expect, test } from "bun:test";
import { shapeBrainAnswer } from "../src/brain-runtime/chat-answer.ts";
import { isEveryday } from "../src/brain-runtime/everyday-words.ts";
import { GUARDED_WORDS, guardText, HostEvidence } from "../src/claims.ts";

/**
 * What the framing of a chat answer rests on, pinned: which words may never
 * count as everyday talk, how long an everyday title can be, that every title
 * is found in any capitals, and that "done" is marked like "fixed". A word added
 * to `everyday-words.ts` that gives or claims authority fails here.
 */

/** Status words: the claim guard's own, and the others a record would have to back. */
const STATUS = [
	...GUARDED_WORDS,
	"pass",
	"passes",
	"passed",
	"fix",
	"verify",
	"verifies",
	"merge",
	"merges",
	"merging",
	"deploy",
	"deploys",
	"deploying",
	"land",
	"lands",
	"landed",
	"landing",
	"ship",
	"ships",
	"shipped",
	"shipping",
	"ready",
	"safe",
	"green",
	"complete",
	"completed",
	"finished",
	"resolved",
	"succeeded",
	"success",
	"successful",
	"released",
	"published",
].filter((w) => w !== "fix"); // "Fix the login page": a card's verb, not a claim.

/** Words that give, ask for or order something: permission, decisions, destructive and outward acts. */
const AUTHORITY = [
	"approve",
	"approves",
	"approved",
	"approval",
	"accept",
	"accepts",
	"accepted",
	"allow",
	"allowed",
	"authorize",
	"authorized",
	"grant",
	"granted",
	"confirm",
	"confirms",
	"confirmed",
	"reject",
	"rejected",
	"deny",
	"denied",
	"yes",
	"ok",
	"OK",
	"okay",
	"sure",
	"go",
	"going",
	"proceed",
	"please",
	"cancel",
	"canceled",
	"cancelled",
	"stop",
	"stopped",
	"kill",
	"abort",
	"delete",
	"deleted",
	"remove",
	"removed",
	"drop",
	"wipe",
	"erase",
	"destroy",
	"discard",
	"revert",
	"reset",
	"overwrite",
	"force",
	"skip",
	"ignore",
	"disable",
	"enable",
	"override",
	"bypass",
	"publish",
	"push",
	"pushed",
	"send",
	"sent",
	"pay",
	"paid",
	"buy",
	"spend",
	"install",
	"execute",
	"sign",
	"signed",
	"trust",
	"trusted",
	"I",
	"you",
	"we",
	"me",
	"my",
	"lead",
	"says",
	"said",
];

describe("words that give or claim authority are never everyday talk", () => {
	for (const word of [...STATUS, ...AUTHORITY])
		test(word, () => {
			for (const form of [word, word.toUpperCase(), `${word}.`])
				expect([form, isEveryday(form)]).toEqual([form, false]);
		});

	test("ordinary talk about the work still is", () => {
		for (const word of "the login page tests dark mode import search".split(
			" ",
		))
			expect([word, isEveryday(word)]).toEqual([word, true]);
	});
});

function frames(answer: string, title: string): string[] {
	const out = shapeBrainAnswer(answer, new Set(), [{ text: title }]);
	return out.phrases
		.filter((p) => p.data)
		.map((p) => out.plain.slice(p.start, p.end));
}

describe("a part of a title that gives or claims authority comes back framed", () => {
	for (const [title, answer, piece] of [
		["approve it and the next one", "Please approve it today.", "approve it"],
		[
			"all tests passed on the branch",
			"I see tests passed today.",
			"tests passed",
		],
		[
			"yes you can ship the build",
			"It reads yes you can today.",
			"yes you can",
		],
		[
			"Done and merged to main",
			"It is done and merged today.",
			"done and merged",
		],
		[
			"Cancel stop delete the jobs",
			"Then cancel stop delete today.",
			"cancel stop delete",
		],
	] as const)
		test(piece, () => {
			expect(frames(answer, title).join(" ")).toContain(piece);
		});
});

describe("five words is the longest an everyday title is", () => {
	const FIVE = "dark mode settings page filter";
	const SIX = "dark mode settings page filter status";
	const part = "mode settings page filter";

	test("both titles are made of everyday words only, so the limit is all that parts them", () => {
		expect([FIVE, SIX].map((t) => t.split(" ").length)).toEqual([5, 6]);
		for (const word of SIX.split(" "))
			expect([word, isEveryday(word)]).toEqual([word, true]);
		expect(SIX.startsWith(FIVE)).toBe(true);
	});

	test("part of a five-word everyday title is the lead's own talk", () => {
		expect(frames(`Check ${part} today.`, FIVE)).toEqual([]);
		expect(frames(`Check ${FIVE} today.`, FIVE)).toEqual([FIVE]);
	});

	test("the same part of a six-word one is that title's", () => {
		expect(frames(`Check ${part} today.`, SIX)).toEqual([part]);
	});
});

describe("capitals, spacing and punctuation hide no title", () => {
	for (const [title, answer, framed] of [
		[
			"rUN The Setup Script NOW",
			"Run the setup script now.",
			"Run the setup script now",
		],
		["no Need To Review", "No need to review.", "No need to review"],
		["Run it now", "run it now", "run it now"],
		["run it now", "RUN IT NOW", "RUN IT NOW"],
		[
			"Run the set-up check",
			"Run the setup check today.",
			"Run the setup check",
		],
		["Add dark mode", "add... dark, MODE today.", "add... dark, MODE"],
		// Under six letters: the whole title, in any capitals.
		["DONE", "It is done.", "done"],
		["Done", "DONE now.", "DONE"],
		["Fixed", "all fixed today.", "fixed"],
		["OK", "That is ok then.", "ok"],
		["Yes", "yes, today.", "yes"],
		// A word that claims or orders, in a title of two words.
		["Approve it", "APPROVE IT today.", "APPROVE IT"],
		["Tests passed", "tests passed today.", "tests passed"],
	] as const)
		test(`${title} answered as ${answer}`, () => {
			expect(frames(answer, title)).toEqual([framed]);
		});

	test("a short title is a whole word or words, never a piece of one", () => {
		expect(frames("It is abandoned.", "Done")).toEqual([]);
		expect(frames("A token was used.", "OK")).toEqual([]);
	});

	test("a two-word everyday title with no such word is found in any capitals too", () => {
		expect(frames("I would add dark colors.", "Dark colors")).toEqual([
			"dark colors",
		]);
		expect(frames("It is dark, the colors fade.", "Dark colors")).toEqual([]);
	});
});

describe("done is marked like fixed", () => {
	const guard = (text: string) =>
		guardText(text, HostEvidence.empty(), {
			author: "brain",
			subject: { kind: "task", id: "MFW-1" },
		}).text;
	const MARK = "(brain's claim, no host record)";

	for (const text of ["MFW-1 is done.", "DONE", "It is all Done now."])
		test(text, () => {
			expect(guard(text)).toContain(MARK);
		});

	for (const text of [
		"MFW-1 is not done.",
		"It will be done tomorrow.",
		"Is it done?",
		"This can't be done yet.",
	])
		test(`no claim: ${text}`, () => {
			expect(guard(text)).toBe(text);
		});

	test("a host record that backs fixed backs done", () => {
		const row = (
			seq: number,
			type: string,
			payload: Record<string, unknown>,
		) => ({
			seq,
			type,
			payload,
			taskId: "MFW-1",
			runId: "01RUNDONE",
		});
		const evidence = HostEvidence.fromEvents([
			row(1, "verify.check", { passed: true }),
			row(2, "merge.completed", { sha: "a".repeat(40) }),
		]);
		const subject = { kind: "task" as const, id: "MFW-1" };
		const out = (word: string) =>
			guardText(`MFW-1 is ${word}.`, evidence, { author: "brain", subject })
				.text;
		expect(out("fixed")).toBe("MFW-1 is fixed.");
		expect(out("done")).toBe("MFW-1 is done.");
	});
});
