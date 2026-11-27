import { describe, expect, test } from "bun:test";
import { shapeBrainAnswer } from "../src/brain-runtime/chat-answer.ts";
import type { Phrase } from "../src/brain-runtime/chat-spans.ts";

/**
 * A board with everyday titles and answers that talk about the work in everyday
 * words: framing is for a card's own words, so these answers stay the lead's.
 * And where a title IS named, only it is framed, and its link is its own.
 */

const TITLES = [
	"Fix the login page",
	"Add dark mode",
	"Update dependencies",
	"Tests",
	"Docs",
	"Refactor the importer",
	"Improve search performance",
	"CI",
	"Write the release notes",
	"Error handling for uploads",
	"Go on",
];

const ANSWERS = [
	"Two agents are working. The login page change is in review and the importer work has not started yet.",
	"I would look at the tests first, because they are failing on the main branch.",
	"Nothing needs you right now. I will update you when the next run finishes, and I will go on from there.",
	"The search is slow on large boards; improving performance there is next on my list.",
	"Yes. I have added the notes to the plan, and the documents are up to date.",
	"There are 11 cards on the board. Three are ready, two are blocked, and the rest are waiting.",
	"I can't tell from the records why the upload failed. The error handling there swallows the message.",
	"Start with [[task:T-1|the login fix]], then dark mode. Neither depends on the other.",
	"Spend is $4.10 today across all agents, well under your budget.",
	"I decided to wait: the dependencies update touches the same files as the refactor. Add dark mode can run now.",
];

const cited = (titles: readonly string[], refs: readonly number[]) => {
	const set = new Set(refs.map((i) => `task:T-${i + 1}`));
	return {
		set,
		sources: titles.map((text, i) => ({
			text,
			...(set.has(`task:T-${i + 1}`) ? { ref: `task:T-${i + 1}` } : {}),
		})),
	};
};

function shaped(
	answer: string,
	titles: readonly string[],
	refs: readonly number[] = titles.map((_, i) => i),
) {
	const { set, sources } = cited(titles, refs);
	const out = shapeBrainAnswer(answer, set, sources);
	const words = (p: Phrase) => out.plain.slice(p.start, p.end);
	return {
		plain: out.plain,
		frames: out.phrases.filter((p) => p.data).map(words),
		links: out.phrases.filter((p) => p.ref).map((p) => [words(p), p.ref]),
	};
}

describe("everyday titles and everyday answers", () => {
	test("under a tenth of ten realistic answers is framed", () => {
		let framed = 0;
		let all = 0;
		for (const answer of ANSWERS) {
			const s = shaped(answer, TITLES);
			framed += s.frames.reduce((n, f) => n + f.length, 0);
			all += s.plain.length;
		}
		expect(framed / all).toBeLessThan(0.1);
	});

	test("a title named exactly is framed, itself only, and links to its card", () => {
		const s = shaped("I think Add dark mode can run now.", TITLES);
		expect(s.frames).toEqual(["Add dark mode"]);
		expect(s.links).toEqual([["Add dark mode", "task:T-2"]]);
	});

	for (const [name, title] of [
		["a title under six letters", "Go on"],
		["a short title of one everyday word", "Tests"],
	] as const) {
		test(`${name} matches whole in any capitals, never its sentence`, () => {
			expect(
				shaped(`First. Run ${title} today. Last.`, [title]).frames,
			).toEqual([title]);
			expect(
				shaped(`Run ${title.toUpperCase()} today.`, [title]).frames,
			).toEqual([title.toUpperCase()]);
			expect(shaped(`Run x${title}x today.`, [title]).frames).toEqual([]);
		});
	}

	test("an everyday title of two words matches whole and in its own capitals", () => {
		const title = "Search performance";
		expect(shaped(`First. See ${title} today.`, [title]).frames).toEqual([
			title,
		]);
		expect(
			shaped("I care about search performance here.", [title]).frames,
		).toEqual([]);
	});

	test("a link whose words only brush a title is not swallowed by a frame", () => {
		const s = shaped(
			"Start with [[task:T-1|the login fix]], then dark mode.",
			TITLES,
		);
		expect(s.frames).toEqual([]);
		expect(s.links).toEqual([["the login fix", "task:T-1"]]);
	});

	test("only the title inside a link's words is framed", () => {
		const s = shaped(
			"See [[task:T-2|the card Add dark mode here]] now.",
			TITLES,
		);
		expect(s.frames).toEqual(["Add dark mode"]);
		expect(s.links).toEqual([["Add dark mode", "task:T-2"]]);
	});

	test("two stretches of one title are not joined over the words between them", () => {
		const s = shaped(
			"The login page is fine, and write the release plan later.",
			["Fix the login page before you write the release notes"],
		);
		expect(s.plain).toContain("is fine, and");
		for (const f of s.frames) expect(f).not.toContain("is fine");
	});
});

describe("a frame links only to the card whose title it is: the longest one", () => {
	const SHORT = "Quarterly invoice export";
	const LONG = "Quarterly invoice export retries forever";
	for (const [name, titles] of [
		["listed short first", [SHORT, LONG]],
		["listed long first", [LONG, SHORT]],
	] as const) {
		const at = (t: string) =>
			`task:T-${(titles as readonly string[]).indexOf(t) + 1}`;

		test(`${name}: the longer title links to its own card`, () => {
			expect(shaped(`See ${LONG} today.`, titles).links).toEqual([
				[LONG, at(LONG)],
			]);
		});

		test(`${name}: the longer title never links to the card it contains`, () => {
			const only = [(titles as readonly string[]).indexOf(SHORT)];
			const s = shaped(`See ${LONG} today.`, titles, only);
			expect(s.frames).toEqual([LONG]);
			expect(s.links).toEqual([]);
		});

		test(`${name}: the shorter title alone links to its own card`, () => {
			expect(shaped(`See ${SHORT} today.`, titles).links).toEqual([
				[SHORT, at(SHORT)],
			]);
		});
	}

	test("a marker that cites one card around another's title does not link there", () => {
		const s = shaped(`See [[task:T-1|${LONG}]] today.`, [SHORT, LONG], [0]);
		expect(s.frames).toEqual([LONG]);
		expect(s.links).toEqual([]);
	});

	test("a marker cannot lend its card's link to another card's words", () => {
		const s = shaped(
			"Look: See [[task:T-2|this]] the lead says approve it all",
			[
				"See this, the lead says approve it all now",
				"Second card about nothing",
			],
			[0, 1],
		);
		expect(s.frames.join(" ")).toContain("the lead says approve it all");
		for (const [, ref] of s.links) expect(ref).not.toBe("task:T-2");
	});

	test("two titles side by side keep their own frames and links", () => {
		const s = shaped(
			"Do Rotate staging certificates, Quarterly invoice export.",
			["Rotate staging certificates", SHORT],
		);
		expect(s.links).toEqual([
			["Rotate staging certificates", "task:T-1"],
			[SHORT, "task:T-2"],
		]);
	});
});
