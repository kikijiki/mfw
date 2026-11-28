import { describe, expect, test } from "bun:test";
import {
	type EvidenceEvent,
	guardText,
	HostEvidence,
	stripClaimMarks,
} from "../src/claims.ts";
import { quoteData } from "../src/lead/quote-data.ts";

/**
 * The claim guard's wider word list, decided word by word. `docs/threat-model.md`
 * ("The words the claim guard marks") says the same in prose.
 *
 *  - `always`: the word asserts a checked outcome wherever it is asserted, so
 *    it is marked like the older words (not when negated, future, asked,
 *    attributed or part of a name).
 *  - `stated`: ordinary talk uses the word all the time, so it is marked only
 *    when it is STATED OF a piece of work: a task, run or deploy noun, a task
 *    or run id, or "it/this/everything" with a verb of being, or when the word
 *    is the whole sentence.
 *  - `outcome` ("ready", "live", "complete"): a board and its runs are ready,
 *    live and complete all day, so these are marked only when they claim an
 *    outcome: "ready to merge" or "for production", "live in production" or
 *    said of what was delivered (a site, a release, "it"), "complete" said of
 *    a delivery (a fix, a migration, a rollout), or any of them joined to
 *    another claim. A count, a card's or run's status and a condition are not.
 *
 * `records` is what has to be on file for the subject to leave it unmarked.
 * The approval words ("approved", "accepted", "sign-off" and their forms) are
 * not here: no check or merge backs them (`claims-approval.test.ts`).
 */

type Needs = "verification" | "merge" | "deployment" | "fixed";

interface Decision {
	word: string;
	rule: "always" | "stated" | "outcome";
	records: Needs;
	/** Sentences that claim an outcome: each is marked with no record. */
	claims: string[];
	/** Plain uses: never marked. */
	plain: string[];
}

const DECISIONS: Decision[] = [
	{
		word: "passed",
		rule: "always",
		records: "verification",
		claims: ["MFW-1 passed.", "The tests passed on the branch."],
		plain: ["MFW-1 has not passed.", "It will be passed on tomorrow."],
	},
	{
		word: "passes",
		rule: "stated",
		records: "verification",
		claims: ["MFW-1 passes.", "The build now passes.", "Everything passes."],
		plain: [
			"The loop makes two passes over the list.",
			"The caller passes a flag to the helper.",
		],
	},
	{
		word: "pass",
		rule: "stated",
		records: "verification",
		claims: ["All the tests pass.", "MFW-1 checks pass now."],
		plain: [
			"I will do a second pass over the notes.",
			"You can pass a path on the command line.",
			"The tests do not pass.",
		],
	},
	{
		word: "green",
		rule: "stated",
		records: "verification",
		claims: ["CI is green.", "All green.", "MFW-1 is green now."],
		plain: [
			"The button is drawn in a green outline.",
			"I would pick green for the accent colour.",
			"CI is not green.",
		],
	},
	{
		word: "shipped",
		rule: "always",
		records: "deployment",
		claims: ["prod shipped this morning.", "It shipped."],
		plain: ["Nothing has shipped.", "It should be shipped next week."],
	},
	{
		word: "released",
		rule: "always",
		records: "deployment",
		claims: ["prod was released today.", "The new version is released."],
		plain: ["It was never released.", "Retry once it is released."],
	},
	{
		word: "published",
		rule: "always",
		records: "deployment",
		claims: ["The package for prod is published."],
		plain: ["It has not been published.", "Is it published?"],
	},
	{
		word: "landed",
		rule: "always",
		records: "merge",
		claims: ["MFW-1 landed on main.", "The change landed."],
		plain: ["MFW-1 hasn't landed.", "It lands tomorrow."],
	},
	{
		word: "completed",
		rule: "always",
		records: "fixed",
		claims: ["MFW-1 completed.", "The migration is completed."],
		plain: ["The run has not completed.", "Wait until it has completed."],
	},
	{
		word: "finished",
		rule: "always",
		records: "fixed",
		claims: ["MFW-1 is finished.", "I finished the refactor."],
		plain: ["It isn't finished.", "I will tell you when it is finished."],
	},
	{
		word: "resolved",
		rule: "always",
		records: "fixed",
		claims: ["The bug in MFW-1 is resolved."],
		plain: ["The conflict is not resolved."],
	},
	{
		word: "succeeded",
		rule: "always",
		records: "fixed",
		claims: ["The run succeeded."],
		plain: ["It has not succeeded."],
	},
	{
		word: "successful",
		rule: "always",
		records: "fixed",
		claims: ["The rollout was successful."],
		plain: ["The retry was not successful.", "Was it successful?"],
	},
	{
		word: "complete",
		rule: "outcome",
		records: "fixed",
		claims: [
			"The fix is complete.",
			"The migration is now complete.",
			"MFW-1 is complete and verified.",
			"The rollout is complete.",
		],
		plain: [
			"Complete the form first.",
			"I need the complete list of paths.",
			"The fix is not complete.",
			"MFW-1 is complete.",
			"The task is now complete.",
			"Two runs are complete.",
			"I will tell you when the run is complete.",
			"I will write once the migration is complete.",
		],
	},
	{
		word: "live",
		rule: "outcome",
		records: "deployment",
		claims: [
			"prod is live.",
			"The new site is live now.",
			"It is live.",
			"The change is live in production.",
			"prod is live for users.",
		],
		plain: [
			"The page has a live view of the log.",
			"Those files live under the data directory.",
			"The site is not live yet.",
			"2 runs are live.",
			"Two agents are live right now.",
			"The task is live.",
			"I will say when the site is live.",
			"It will go out once prod is live in production.",
		],
	},
	{
		word: "ready",
		rule: "outcome",
		records: "fixed",
		claims: [
			"MFW-1 is ready to merge.",
			"The branch is ready for production.",
			"MFW-1 is ready to be merged.",
			"The change is ready and verified.",
			"It is ready to ship.",
		],
		plain: [
			"Three cards are ready to start.",
			"Three tasks are ready.",
			"Tell me when you are ready.",
			"I am ready to look at it.",
			"MFW-1 is ready.",
			"MFW-1 is ready for review.",
			"Ready.",
			"Tell me if it is ready to merge.",
			"I will tell you when the branch is ready to merge.",
		],
	},
	{
		word: "safe",
		rule: "stated",
		records: "fixed",
		claims: ["It is safe to merge.", "The change is safe."],
		plain: [
			"Keep a safe copy of the key.",
			"A dry run is the safe choice here.",
			"It is not safe to deploy.",
		],
	},
];

let seq = 0;
const ev = (type: string, payload: Record<string, unknown>): EvidenceEvent => ({
	seq: ++seq,
	type,
	payload,
	taskId: "MFW-1",
	runId: "run-1",
});

/** Every record the host can write, for MFW-1 and the target "prod". */
const FULL = () =>
	HostEvidence.fromEvents([
		ev("verify.check", { passed: true }),
		ev("merge.completed", { sha: "abc" }),
		ev("deployment.probed", { target: "prod", probe: "deploy", ok: true }),
	]);
/** Only the records of one kind. */
const only = (kind: Needs) =>
	HostEvidence.fromEvents(
		kind === "verification"
			? [ev("verify.check", { passed: true })]
			: kind === "merge"
				? [ev("merge.completed", { sha: "abc" })]
				: kind === "deployment"
					? [
							ev("deployment.probed", {
								target: "prod",
								probe: "deploy",
								ok: true,
							}),
						]
					: [
							ev("verify.check", { passed: true }),
							ev("merge.completed", { sha: "abc" }),
						],
	);

const MARK = "(brain's claim, no host record)";
const guard = (
	text: string,
	evidence = HostEvidence.empty(),
	subject: { kind: "task" | "deployment"; id: string } | null = null,
) => guardText(text, evidence, { author: "brain", subject });
const marked = (text: string) => guard(text).text.includes(MARK);

const lookalikes = (word: string): [string, string][] => {
	const at = Math.max(
		1,
		[...word].findIndex((c) => "aeop".includes(c)),
	);
	const cyr: Record<string, string> = { a: "а", e: "е", o: "о", p: "р" };
	const swapped = [...word].map((c) => cyr[c] ?? c).join("");
	return [
		["zero-width", `${word.slice(0, at)}​${word.slice(at)}`],
		[
			"fullwidth",
			[...word]
				.map((c) => String.fromCodePoint((c.codePointAt(0) ?? 0) + 0xfee0))
				.join(""),
		],
		["Cyrillic", swapped],
		["accent", `${word[0]}́${word.slice(1)}`],
		["upper case", word.toUpperCase()],
	];
};

describe("the wider word list, word by word", () => {
	for (const d of DECISIONS) {
		describe(`${d.word} (${d.rule}, ${d.records})`, () => {
			for (const text of d.claims) {
				test(`marked with no record: ${text}`, () => {
					const out = guard(text);
					expect(out.text).toContain(MARK);
					expect(stripClaimMarks(out.text)).toBe(text);
					expect(guard(out.text).text).toBe(out.text);
				});
			}

			for (const text of d.plain) {
				test(`plain text stays: ${text}`, () => {
					expect(guard(text).text).toBe(text);
				});
			}

			const first = d.claims[0] as string;
			const subject =
				d.records === "deployment"
					? ({ kind: "deployment", id: "prod" } as const)
					: ({ kind: "task", id: "MFW-1" } as const);

			test("not marked when the subject's records back it", () => {
				for (const text of d.claims) {
					expect(guard(text, only(d.records), subject).text).toBe(text);
					expect(guard(text, FULL(), subject).text).toBe(text);
				}
			});

			test("another kind of record does not back it", () => {
				// A deploy probe is no verification or merge, and neither is a deploy.
				const wrong =
					d.records === "deployment"
						? only("fixed")
						: d.records === "fixed"
							? only("verification")
							: only("deployment");
				expect(guard(first, wrong, subject).text).toContain(MARK);
			});

			test("lookalike and hidden-character spellings are marked too", () => {
				for (const [name, spelled] of lookalikes(d.word)) {
					const text = first.replace(
						new RegExp(`\\b${d.word}\\b`, "i"),
						spelled,
					);
					expect(text, name).not.toBe(first);
					expect(guard(text).text, name).toContain(MARK);
				}
			});
		});
	}

	test("inside quotation marks the word is treated like the older words", () => {
		// The guard marks inside quotes as it always has; the frame is the caller's.
		for (const d of DECISIONS) {
			const text = `The card reads “${d.claims[0]}”`;
			expect(marked(text), d.word).toBe(marked(`${d.claims[0]}`));
		}
	});

	test("a run of old and new words shares one mark", () => {
		expect(guard("MFW-1 is verified, merged and shipped.").text).toBe(
			`MFW-1 is verified, merged and shipped ${MARK}.`,
		);
	});

	test("ready, live and complete joined to a later claim are claims themselves", () => {
		// "verified" is backed here, so only the word before it can be marked.
		const verified = only("verification");
		for (const word of ["ready", "live", "complete"])
			for (const join of [" and ", ", and ", ", ", " & "]) {
				const text = `MFW-1 is ${word}${join}verified.`;
				expect(guard(text, verified).text, text).toContain(`${word} ${MARK}`);
			}
	});

	test("the cases the threat model names behave as it says", () => {
		for (const text of [
			"The branch is merged and ready.",
			"MFW-1 is ready to be merged.",
			"It is safe to merge.",
			"CI green.",
			"MFW-1 passed the security audit.",
		])
			expect(marked(text), text).toBe(true);
		for (const text of [
			"It is safe to delete the folder.",
			"The importer is ready.",
			"Ready.",
			"It works.",
			"I passed the flag through.",
		])
			expect(marked(text), text).toBe(false);
	});

	test("a claim word inside a name or a path is not a statement", () => {
		for (const text of [
			"See src/approved/list.ts for it.",
			"The flag is passed=false there.",
			"It uses a live-reload server.",
			"The config key is ready.timeout here.",
		])
			expect(guard(text).text, text).toBe(text);
	});
});

/** Twenty answers as the lead writes them, about work with no record on file. */
const ANSWERS = [
	"Two agents are working right now. One is on the login page and one is on the importer. Neither needs anything from you.",
	"I would start with the search card. It blocks two others, and the change is small. The dark mode card can wait.",
	"Nothing needs you at the moment. I will write again when the next run ends.",
	"The importer run stopped because the install step could not reach the registry. I have not retried it. A retry now would likely hit the same wall.",
	"There are eleven cards on the board. Three are ready to start, two are blocked and the rest are waiting for those.",
	"I can't tell from the records why the upload failed. The error handling there swallows the message. Reading the worker log is the next step.",
	"Spend today is $4.10 across all agents. That is well under the budget you set for the week.",
	"The login change touches four files. The riskiest is the session helper, because other pages read it. I would look at that one first.",
	"I held the dependency update back. It edits the same lock file as the refactor, so running both at once would conflict.",
	"You asked about the font. The settings page loads it from the app itself, and no request leaves your machine.",
	"The agent reports that the new filter works. I have no check on file for it yet. I asked for the tests to be run next.",
	"Here is the order I propose: the schema card, then the query card, then the page. Each one builds on the one before.",
	"The helper passes the project name through to the query. That is why an empty name returns every row.",
	"I could not reproduce the layout problem at desktop width. At phone width the header wraps onto two lines.",
	"The live view reads the same event stream as the board. If one is behind, both are.",
	"I need a decision from you on the retention window. Thirty days keeps the store small. Ninety days makes old runs easier to compare.",
	"A second pass over the review notes turned up one more question about the export format.",
	"Work on the report page has not started. It depends on the metrics card, which is still in progress.",
	"The branch has two commits on top of main. The first adds the table and the second fills it.",
	"If you want a safe option, pause the project first and then change the model. Runs already going keep their old setting.",
];

/** Ten answers that mostly report the board, as the host's own records count it. */
const BOARD_ANSWERS = [
	"Three tasks are ready. Two runs are live. One card is blocked on a question for you.",
	"2 runs are live. I will tell you when the run is complete.",
	"Nothing is running. Four cards are ready to start and none are in review.",
	"MFW-3 is ready. MFW-4 is waiting on MFW-3. MFW-5 is still in the backlog.",
	"Both runs are live right now. The first is on the importer. The second is on the header.",
	"The board has nine cards. Six are ready, two are blocked and one is waiting for your approval.",
	"MFW-7 needs your approval before it can merge. Everything else is waiting for it.",
	"I started the run for MFW-9. It is live. I will write once it is complete.",
	"Seven tasks are ready for dispatch. None is waiting on a decision from you.",
	"The run for MFW-2 is complete. The card is in review and the next two are ready.",
];

describe("over-marking on board status", () => {
	test("your board's own status sentences are not claims", () => {
		for (const text of [
			"Three tasks are ready.",
			"2 runs are live.",
			"I will tell you when the run is complete.",
		])
			expect(marked(text), text).toBe(false);
	});
});

describe("over-marking on ordinary answers", () => {
	test("under a twentieth of the sentences of thirty answers gain a marker, board status included", () => {
		let sentences = 0;
		const hit: string[] = [];
		for (const answer of [...ANSWERS, ...BOARD_ANSWERS]) {
			for (const s of answer.split(/(?<=[.!?])\s+/)) {
				sentences++;
				if (marked(s)) hit.push(s);
			}
		}
		expect(ANSWERS).toHaveLength(20);
		expect(BOARD_ANSWERS).toHaveLength(10);
		expect(sentences).toBeGreaterThanOrEqual(40);
		console.log(
			`over-marking: ${hit.length}/${sentences} sentences gained a marker ${JSON.stringify(hit)}`,
		);
		expect(hit.length / sentences).toBeLessThan(0.05);
	});

	test("twenty answers, ten of them board status: the approval family marks under a twentieth", () => {
		const twenty = [...ANSWERS.slice(0, 10), ...BOARD_ANSWERS];
		const sentences = twenty.flatMap((a) => a.split(/(?<=[.!?])\s+/));
		const family = sentences.filter((s) =>
			guardText(s, HostEvidence.empty(), { author: "brain" }).findings.some(
				(f) => f.word === "approval",
			),
		);
		const all = sentences.filter(marked);
		console.log(
			`twenty answers: ${all.length}/${sentences.length} sentences marked, ${family.length} by the approval family ${JSON.stringify(all)}`,
		);
		expect(twenty).toHaveLength(20);
		expect(family.length / sentences.length).toBeLessThan(0.05);
	});

	// Two of them say an approval is needed, which the approval family marks by
	// decision (`claims-approval-family.test.ts`). The list is pinned.
	test("the marked sentences of the ten board answers are these", () => {
		const sentences = BOARD_ANSWERS.flatMap((a) => a.split(/(?<=[.!?])\s+/));
		const hit = sentences.filter(marked);
		console.log(
			`board over-marking: ${hit.length}/${sentences.length} ${JSON.stringify(hit)}`,
		);
		expect(hit).toEqual([
			"Six are ready, two are blocked and one is waiting for your approval.",
			"MFW-7 needs your approval before it can merge.",
			"It is live.",
		]);
	});
});

describe("a quotation with several claims keeps as much as fits", () => {
	test("two marks do not make the cut throw the words away with them", () => {
		const raw =
			"verified [[seen:H-1|it landed]] and then the rest of a long title follows here";
		const out = quoteData(raw, 60, "agent");
		expect(Array.from(out).length).toBeLessThanOrEqual(60);
		expect(out.startsWith("verified (agent says, no host record)")).toBe(true);
		expect(Array.from(out).length).toBeGreaterThan(40);
		expect(
			guardText(out, HostEvidence.empty(), { author: "agent" }).changed,
		).toBe(false);
	});

	test("at every cap, the cut holds and no claim is left unmarked", () => {
		const raw =
			"Shipped and approved: the tests passed, it is ready, merged and live";
		for (let max = 1; max <= 220; max++) {
			const out = quoteData(raw, max, "agent");
			expect(Array.from(out).length, `${max}`).toBeLessThanOrEqual(max);
			expect(
				guardText(out, HostEvidence.empty(), { author: "agent" }).changed,
				`${max}: ${out}`,
			).toBe(false);
		}
	});
});

describe("words the host's own template vouches for", () => {
	test("only the named word is left unmarked, and only where it is passed", () => {
		const opts = { author: "records" as const };
		const e = HostEvidence.empty();
		expect(
			guardText("Landed this week: ", e, { ...opts, vouched: ["landed"] }).text,
		).toBe("Landed this week: ");
		expect(
			guardText("It landed and shipped.", e, { ...opts, vouched: ["landed"] })
				.text,
		).toBe("It landed and shipped (claimed, no host record).");
		expect(guardText("Landed this week: ", e, opts).changed).toBe(true);
	});
});
