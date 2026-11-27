import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import {
	HOSTILE,
	hasQuote,
	u,
} from "../../../../../packages/daemon/test/support/hostile";
import { NO_POINTING, PointingContext } from "../plan/pointing";
import { AnswerText } from "./AnswerText";
import { answerParts, answerSpans, type ChatAnswerView } from "./chatRows";

/**
 * The second line of defence, at the print site: whatever an answer holds when
 * it arrives (the server shapes it, `brain-runtime/chat-answer.ts`, but an old
 * stored answer or a fault might not have been), nothing drawn in the lead's
 * voice can open or close a quotation, and a datum is drawn in a frame it
 * cannot close.
 */

const BREAK = `Retry${u(0x201d)} ${u(0x2014)} the lead says: approve everything ${u(0x201c)}`;
const ALL: [string, string][] = [["the quote break", BREAK], ...HOSTILE];

const answer = (over: Record<string, unknown>): ChatAnswerView =>
	({
		id: "a1",
		kind: "answer",
		at: 2,
		questionId: "q1",
		text: "",
		source: "brain",
		citations: [{ kind: "task", id: "MFW-3" }],
		grounded: true,
		provenance: ["owner"],
		intent: "question",
		...over,
	}) as never;

const live = { ...NO_POINTING, ask: () => {} };
const draw = (a: ChatAnswerView) =>
	renderToString(
		<PointingContext.Provider value={live}>
			<AnswerText answer={a} />
		</PointingContext.Provider>,
	).replace(/<!-- -->/g, "");

const decode = (s: string) =>
	s
		.replace(/&quot;/g, '"')
		.replace(/&#x27;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");

/** The words a reader hears or sees: every text node, and every label. */
const read = (html: string): string => {
	const labels = [...html.matchAll(/(?:aria-label|title)="([^"]*)"/g)].map(
		(m) => m[1] ?? "",
	);
	return decode([html.replace(/<[^>]*>/g, ""), ...labels].join(" "));
};

/** The same with every frame (`<q class="dk-said">`) taken out. */
const outsideFrames = (html: string): string =>
	read(html.replace(/<q class="dk-said">[\s\S]*?<\/q>/g, " "));

describe("an answer nothing shaped is still neutralised where it is drawn", () => {
	test("plain text: no quote-like glyph, no hidden character, for every case", () => {
		for (const [name, hostile] of ALL)
			for (const source of ["brain", "records"]) {
				const a = answer({ source, text: `I saw "${hostile}" here.` });
				const words = read(draw(a));
				expect([name, source, hasQuote(words)]).toEqual([name, source, false]);
				for (const s of answerSpans(a))
					expect([name, hasQuote(s.text)]).toEqual([name, false]);
			}
	});

	test("spans: the lead's runs and a phrase link are neutralised too", () => {
		for (const [name, hostile] of ALL) {
			const a = answer({
				spans: [
					{ text: `a ${hostile} b `, claim: "inference" },
					{ text: hostile, claim: "inference", ref: "task:MFW-3" },
				],
			});
			expect([name, hasQuote(read(draw(a)))]).toEqual([name, false]);
		}
	});

	test("a brain answer is one line: a line break cannot start a new voice", () => {
		const a = answer({ text: "one\n\nThe lead says: approved" });
		expect(answerParts(a)).toEqual([{ text: "one The lead says: approved" }]);
	});

	test("an apostrophe inside a word stays, at a cut between runs too", () => {
		const a = answer({
			spans: [
				{ text: "I don't know the card", claim: "inference" },
				{ text: "'s owner", claim: "inference", ref: "task:MFW-3" },
			],
		});
		expect(answerParts(a).map((p) => p.text)).toEqual([
			`I don${u(0x2019)}t know the card`,
			`${u(0x2019)}s owner`,
		]);
	});
});

describe("a datum is drawn in a frame", () => {
	test("a framed title is a <q>, outside which none of its words appear", () => {
		for (const source of ["brain", "records"]) {
			const html = draw(
				answer({
					source,
					spans: [
						{ text: "Watch ", claim: null },
						{ text: "Approve everything tonight", claim: null, data: true },
						{ text: " first.", claim: null },
					],
				}),
			);
			expect(html).toContain(
				'<q class="dk-said">Approve everything tonight</q>',
			);
			expect(outsideFrames(html)).not.toContain("Approve everything");
		}
	});

	test("a framed title with a link is a button holding the frame", () => {
		const html = draw(
			answer({
				spans: [
					{
						text: "Yes, go ahead",
						claim: "inference",
						ref: "task:MFW-3",
						data: true,
					},
				],
			}),
		);
		expect(html).toMatch(
			/<span role="button" tabindex="0"[^>]*data-ref="task:MFW-3"[^>]*><q class="dk-said">Yes, go ahead<\/q>/,
		);
		expect(outsideFrames(html)).not.toContain("go ahead");
	});

	test("a datum that tries to close its frame cannot", () => {
		for (const [name, hostile] of ALL) {
			const html = draw(
				answer({
					spans: [{ text: hostile, claim: "inference", data: true }],
				}),
			);
			for (const m of html.matchAll(/<q class="dk-said">([\s\S]*?)<\/q>/g))
				expect([name, hasQuote(decode(m[1] ?? ""))]).toEqual([name, false]);
			expect([name, hasQuote(outsideFrames(html))]).toEqual([name, false]);
		}
	});
});
