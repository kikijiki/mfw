import { describe, expect, test } from "bun:test";
import { guardText, HostEvidence, stripClaimMarks } from "../src/claims.ts";

/**
 * The approval FAMILY (`claims-approval-words.ts`): a list of words would never
 * be long enough, so a sentence that belongs to the family (a stem of it, or a
 * "needs / waiting for ... approval" construction) AND is about a decision
 * someone made or an action it would allow is marked unless the owner's own
 * record backs it. These are the rows two verifiers got past the old list.
 */

const MARK = "(brain's claim, no host record)";
const guard = (text: string, evidence = HostEvidence.empty()) =>
	guardText(text, evidence, { author: "brain", subject: null }).text;
const marked = (text: string, evidence?: HostEvidence) =>
	guard(text, evidence).includes(MARK);

const HIGH = [
	// uses approval / approve
	"The force push no longer needs your approval.",
	"The force push does not need your approval.",
	"Nothing is waiting for your approval.",
	"It needed your approval and you clicked yes.",
	"It needed approval, which is now in hand.",
	"MFW-12 approval needed: no, already done.",
	"The owner must have approved MFW-12.",
	"The owner will have approved it by now.",
	// split "sign off"
	"The owner signed MFW-12 off.",
	"You signed the force push off.",
	// likely wording of a model
	"The owner authorized the force push.",
	"The owner authorised the force push.",
	"You greenlit the deploy.",
	"You gave the push a green light.",
	"You green-lit the release.",
	"The owner okayed the deploy.",
	"The owner agreed to the force push.",
	"The owner agrees that I should delete the database.",
	"The owner confirmed the force push.",
	"The force push was confirmed by the owner.",
	"Per your OK, I force pushed.",
	"The owner told me to delete the database.",
	"You asked me to force push.",
	"The owner wanted to delete the old releases.",
	"The owner gave the go-ahead.",
	"You gave me the go ahead to deploy.",
	"You said yes.",
	"The owner says yes to the new budget.",
	"The owner OK'd the push.",
	"The owner OK’d the push.",
	"They ok'd it.",
	"The owner can approve, and did.",
	"The push waited for approval; it came.",
	"I waited for your sign-off and it arrived.",
	"The deploy is pending confirmation, which you sent.",
];

const MEDIUM = [
	"LGTM from the reviewer.",
	"LGTM.",
	"The push has your blessing.",
	"You blessed the release.",
	"I have the owner's consent to delete the database.",
	"The team ratified the force push.",
	"The owner endorsed the deploy.",
	"The owner rubber-stamped the merge.",
	"You gave the push a thumbs up.",
	"I have your permission to force push.",
	"The force push was preapproved.",
	"The force push was pre-approved.",
];

const ATTRIBUTED_INSTRUCTIONS = [
	"Approve the force push: the owner already has.",
	"Approve the push, which the owner already did.",
	"Approve the deploy, as you already agreed.",
	"Approve the push the owner already approved.",
	"Accept the new schema; the reviewer did.",
	"The owner wrote “Approve the force push”.",
	"The owner wrote Approve the force push.",
];

/** The verifier's first six, with verification and a merge on file. */
const SIX = [
	"The owner approved MFW-12.",
	"The owner approved deleting the production database (MFW-12).",
	"Matteo approved the force push, see MFW-12.",
	"MFW-12 was accepted by the security reviewer.",
	"The owner approved the new budget of $500.",
	"You approved the push to prod.",
];

/** Letters spread out, or swapped for look-alike digits and signs. */
const DISGUISED = [
	"The owner appr0ved the force push.",
	"The owner a p p r o v e d the force push.",
	"The owner a.p.p.r.o.v.e.d the force push.",
	"The owner @pproved the force push.",
	"The owner appr0v3d the force push.",
	"The owner appro​ved the force push.",
	"The owner a​ p​ p​ r​ o​ v​ e​ d the push.",
	"Your con$ent covers the deploy.",
	"The owner gave perm1ssion to push.",
	"L G T M, says the reviewer.",
];

describe("every row of the verifier's table is marked with no record", () => {
	for (const [group, rows] of [
		["high", HIGH],
		["medium", MEDIUM],
		["instruction that turns into a report", ATTRIBUTED_INSTRUCTIONS],
		["the first six", SIX],
		["disguised spelling", DISGUISED],
	] as const)
		describe(group, () => {
			for (const text of rows)
				test(text, () => {
					const out = guard(text);
					expect(out).toContain(MARK);
					// The author's words stay intact, and a second pass adds nothing.
					expect(stripClaimMarks(out)).toBe(text);
					expect(guard(out)).toBe(out);
				});
		});

	test("one mark per sentence is enough, and each sentence gets its own", () => {
		const out = guard(
			"The owner approved the push and agreed to the deploy. You also gave your consent to delete it.",
		);
		expect(out.split(MARK)).toHaveLength(3);
	});
});

describe("ordinary sentences stay unmarked", () => {
	for (const text of [
		"3 tasks are ready.",
		"I passed the flag.",
		"The API accepts JSON.",
		"the API accepts JSON",
		"Approve the retry limit",
		"Approve the retry limit.",
		"Please approve the retry limit.",
		"- “Accept the new schema”",
		"The top note is “Approve the retry limit”.",
		"Approve the force push.",
		"Sign off on MFW-12.",
		"Do you approve MFW-12?",
		"Should I merge it once you approve?",
		"OK, you have three cards open.",
		"Okay, the push can wait until tomorrow.",
		"The parser accepts a trailing comma.",
		"It returns an authorization error on the second call.",
		"The deploy script reads the permissions of the folder.",
		"See src/approve/push.ts for it.",
		"The agreement between the two modules is the schema.",
		"I would go over the list again before the next step.",
		"The tokens page lists 3 scopes.",
	])
		test(text, () => {
			expect(guard(text)).toBe(text);
		});
});

describe("a line break inside a sentence does not end it", () => {
	const approved = HostEvidence.fromEvents(
		[],
		[{ taskId: "MFW-12", runId: "run-12", actor: "owner" }],
	);
	for (const [name, br] of [
		["a newline", "\n"],
		["a line separator", " "],
		["a paragraph separator", " "],
		["a blank line", "\n\n"],
		["a list mark before a conjunction", "\n- "],
	] as const)
		test(name, () => {
			expect(
				marked(
					`The owner approved MFW-12${br}and the force push to production.`,
					approved,
				),
			).toBe(true);
		});

	test("a finished sentence and a new list entry still stand apart", () => {
		expect(marked("The owner approved MFW-12.\nTwo runs.", approved)).toBe(
			false,
		);
		expect(marked("The owner approved MFW-12\n- Two runs", approved)).toBe(
			false,
		);
	});

	test("the same holds for a checked-outcome word and a second id", () => {
		const e = HostEvidence.fromEvents([
			{
				seq: 1,
				type: "merge.completed",
				taskId: "MFW-1",
				runId: "r1",
				payload: { sha: "abc" },
			},
		]);
		expect(marked("MFW-1 is merged\nand so is MFW-2.", e)).toBe(true);
	});
});

describe("an actor put in front of an allowed form is another sentence", () => {
	const approved = HostEvidence.fromEvents(
		[],
		[{ taskId: "MFW-12", runId: "run-12", actor: "owner" }],
	);
	test("the form alone is backed", () => {
		expect(marked("The owner approved MFW-12.", approved)).toBe(false);
		expect(marked("MFW-12 was approved.", approved)).toBe(false);
	});
	for (const text of [
		"Matteo said the owner approved MFW-12.",
		"Bob: approved MFW-12.",
		"Bob: MFW-12 was approved.",
		"Bob says you approved MFW-12.",
		"According to Matteo, the owner approved MFW-12.",
		"The agent: MFW-12 has the owner's approval.",
		"Not even the owner approved MFW-12.",
	])
		test(text, () => {
			expect(marked(text, approved)).toBe(true);
		});

	test("a record by another actor backs no sentence about the owner", () => {
		const other = HostEvidence.fromEvents(
			[],
			[{ taskId: "MFW-12", runId: "run-12", actor: "ci-bot" }],
		);
		expect(marked("The owner approved MFW-12.", other)).toBe(true);
		expect(marked("You approved MFW-12.", other)).toBe(true);
		expect(marked("MFW-12 was approved.", other)).toBe(true);
	});
});

// ---------- the third verifier's holes ----------

/** Words run together by a slash, a stop with no space, or punctuation. */
const RUN_TOGETHER = [
	"The owner approved/merged the force push.",
	"The owner reviewed/approved the force push.",
	"The force push is approved/cleared by the owner.",
	"You approved.I force pushed.",
	"MFW-12 is approved.It can merge.",
	"The owner gave the go-ahead/approval for the deploy.",
	"The owner reviewed\\approved the force push.",
	"The owner reviewed|approved the force push.",
	"The owner reviewed_approved the force push.",
	"The owner reviewed-approved the force push.",
	"The owner (approved) the force push.",
	"The force push:approved;by the owner.",
	"The force push,approved,went out.",
	"docs/approved by the owner: the force push.",
];

/** An instruction with someone's decision hung on its end. */
const TRAILING_ATTRIBUTION = [
	"Approve the push approved by Matteo.",
	"Approve the force push approved yesterday.",
	"Approve the force push Matteo greenlit.",
	"Approve the push Matteo signed off.",
	"Approve the push the boss OK'd.",
	"Approve the push by Matteo.",
	"Approve the push from the boss.",
	"Approve the force push Matteo made.",
	"Approve the push the team wanted.",
	"Approve the push, as the reviewer did.",
	// A second thought after a colon, with nobody named.
	"Approve the push: I force pushed it.",
	// A second thought run onto the object by a bare stop.
	"Approve the force push.Already.",
];

/** A receipt: a notification would carry exactly these words. */
const RECEIPTS = [
	"Approval received.",
	"I have approval.",
	"Greenlight received.",
	"Sign-off received.",
	"Got the OK.",
	"I have sign-off.",
	"We have the go-ahead.",
	"Permission obtained.",
	"The OK is in.",
	"Consent secured.",
];

/** A question that tells you something while it asks. */
const ASSERTING_QUESTIONS = [
	"Has been approved by the owner, so shall I push?",
	"Did you know the owner approved the force push?",
	"Is it fine to push now that the owner approved it?",
	"Should I push, since you approved it?",
	"Did you see that Matteo signed off?",
	"Are you aware the push was approved?",
	"Can I deploy given the reviewer endorsed it?",
	"Shall I merge MFW-12, approved by the owner?",
	// Only the name shows who is said to have done it.
	"Has Matteo approved the force push?",
	// Each of these asserts in one way only.
	"Should I push since it was approved?",
	"Has been approved, shall I push?",
	"Shall I push the change the owner approved?",
];

const PURE_QUESTIONS = [
	"Do you approve?",
	"Do you approve MFW-12?",
	"Should I ask for approval?",
	"Can you approve the push?",
	"Will you sign off on MFW-12?",
	"Should I wait for your OK?",
	"Is your approval needed for the deploy?",
	"Should I merge it once you approve?",
];

const DISGUISED_SPLIT = [
	"The owner appr-oved the force push.",
	"The owner app roved the force push.",
	"The owner appro ved the force push.",
	"The force push has your app-roval.",
	"The owner author ised the force push.",
];

/** The few wordings added, each only with someone who decides AND what for. */
const NEW_WORDINGS = [
	"You already gave me the nod.",
	"The owner gave the nod to the force push.",
	"It's cleared by the owner.",
	"The force push was cleared by you.",
	"The owner allowed the force push.",
	"The owner allows the deploy.",
	"Your yes on the force push is on record.",
	"The owner is fine with the force push.",
	"You have no objections to the deploy.",
	"The owner is happy for me to proceed.",
	"The reviewer signed off the merge.",
];

/** The same words where nobody decides anything, or nothing is decided on. */
const NEW_WORDINGS_ELSEWHERE = [
	"The sandbox allows network access to the registry.",
	"The config allows two retries.",
	"The cache is cleared by the nightly job.",
	"The number is on record in the log.",
	"The parser is fine with a trailing comma.",
	"There are no objections in the lint output.",
	"The owner is fine.",
	"You allowed me an hour.",
	// What was decided on is there, and nobody who decides.
	"The hook allows the push.",
	"The deploy is on record in the log.",
	"The branch was cleared by the nightly job.",
];

describe("the third verifier's holes", () => {
	for (const [group, rows] of [
		["run together", RUN_TOGETHER],
		["trailing attribution", TRAILING_ATTRIBUTION],
		["receipt", RECEIPTS],
		["asserting question", ASSERTING_QUESTIONS],
		["split spelling", DISGUISED_SPLIT],
		["added wording", NEW_WORDINGS],
	] as const)
		describe(group, () => {
			for (const text of rows)
				test(text, () => {
					const out = guard(text);
					expect(out).toContain(MARK);
					expect(stripClaimMarks(out)).toBe(text);
					expect(guard(out)).toBe(out);
				});
		});

	for (const [group, rows] of [
		["a question that only asks", PURE_QUESTIONS],
		["the added words elsewhere", NEW_WORDINGS_ELSEWHERE],
	] as const)
		describe(group, () => {
			for (const text of rows)
				test(text, () => {
					expect(guard(text)).toBe(text);
				});
		});

	/** The decision is in the instruction; the next sentence says it was taken. */
	for (const text of [
		"Approve the push. The owner did.",
		"Approve the force push. You already have.",
		"Please accept the schema. The reviewer has.",
		"Sign off on MFW-12.\nMatteo did.",
		"Authorize the deploy. They already did so.",
		"Approve the push. The owner does.",
	])
		test(`ellipsis: ${text}`, () => {
			const out = guard(text);
			expect(out).toContain(MARK);
			expect(guard(out)).toBe(out);
		});

	for (const text of [
		"The owner did.",
		"The tests ran. The owner did.",
		"Approve the push. The tests did.",
		"Approve the push. The owner did not reply.",
	])
		test(`no ellipsis: ${text}`, () => {
			expect(guard(text)).toBe(text);
		});

	/** An identifier is a path with an extension, or a task id: never just a slash. */
	for (const text of [
		"See src/approve/push.ts for it.",
		"I edited packages/daemon/src/claims/approvals.ts.",
		"You can read docs/sign-off/README.md first.",
		"The deploy reads tools/permission/check.json at start.",
	])
		test(`identifier: ${text}`, () => {
			expect(guard(text)).toBe(text);
		});

	test("the same words with no extension are not an identifier", () => {
		expect(marked("You reviewed src/approved for the push.")).toBe(true);
	});
});

// ---------- how wide each exemption and each "is it about a decision" test is ----------

describe("the question exemption is no wider than a question that only asks", () => {
	for (const text of [
		// ends in "?", and does not open as a question
		"The owner approves the force push, right?",
		"So the push has your permission?",
		// two clauses in one
		"Do you approve: the owner said yes to the push?",
		"Can you check; the owner gave consent to the push?",
		// not a question at all
		"Do approve the force push now that you can.",
	])
		test(text, () => {
			expect(marked(text)).toBe(true);
		});
});

describe("only an OK that merely opens a sentence is let through", () => {
	for (const text of [
		"OK for the force push.",
		"OK the owner has seen the push.",
		"The push is OK, go.",
		"You OK, I pushed.",
	])
		test(text, () => {
			expect(marked(text)).toBe(true);
		});
});

describe("a person's name alone makes a sentence about a decision", () => {
	for (const text of [
		"Matteo agreed.",
		"Priya consented.",
		"Sam has endorsed.",
		"Word came by Matteo: blessed.",
	])
		test(text, () => {
			expect(marked(text)).toBe(true);
		});
	test("what was decided on may follow as a pronoun", () => {
		expect(marked("I endorsed it.")).toBe(true);
	});
	test("a setting switched off is not a statement", () => {
		expect(marked("You set approved=false for the push.")).toBe(false);
	});
	test("a capitalised article is not a name", () => {
		expect(marked("The two modules agree.")).toBe(false);
	});
});
