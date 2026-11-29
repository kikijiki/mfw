/**
 * The desk strip and the no-such-desk screen, rendered with 400 rounds of
 * hostile desk names (the same alphabet as the lead's fuzz: quotes of every
 * kind, bidi, tag and zero-width characters, newlines, strong words, HTML, "the
 * lead says"). A desk's name is the owner's, and the address bar is anyone's:
 *  - nothing invisible, bidi or control reaches the page;
 *  - no markup comes of a name;
 *  - in the no-desk screen the words outside the quotation are the host's alone,
 *    and the quotation holds no quotation mark and at most 60 code points.
 */

import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import {
	HAS_INVISIBLE,
	hasQuote,
	hostileString,
	mulberry32,
	points,
} from "../../../../../packages/daemon/test/support/hostile";
import { DeskStrip } from "./ChromeStrip";
import { DESK_LIST_CHARS, deskFullName, deskLabel } from "./deskLabel";
import { type DeskStripView, deskStripView } from "./deskStrip";
import { NoDeskScreen } from "./NoDeskScreen";

const ROUNDS = 400;

const unescapeHtml = (s: string) =>
	s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#x27;/g, "'")
		.replace(/&amp;/g, "&");
/** The text nodes and the labels: what is read or seen. Addresses (href) are percent-encoded and not words. */
function words(html: string): string[] {
	const text = html.replace(/<svg.*?<\/svg>/gs, "").replace(/<!-- -->/g, "");
	return [
		...[...text.matchAll(/>([^<]+)</g)].map((m) => m[1] ?? ""),
		...[...text.matchAll(/ (?:aria-label|title|alt)="([^"]*)"/g)].map(
			(m) => m[1] ?? "",
		),
	].map(unescapeHtml);
}
const ALLOWED_TAGS = new Set(
	"nav div a span button section h1 h2 p ul li q i svg circle ellipse rect g path".split(
		" ",
	),
);
const tags = (html: string) =>
	[...html.matchAll(/<([a-zA-Z][\w-]*)/g)].map((m) => m[1] ?? "");

function view(names: string[]): DeskStripView {
	return deskStripView({
		projects: names.map((name) => ({ name })),
		runs: [],
		inbox: names.slice(0, 1).map((project) => ({ project })),
		brains: [],
	});
}

describe("hostile desk names of any length", () => {
	test("labels are cut between whole characters at 24 and 40, the full name at 120, with nothing invisible", () => {
		const rand = mulberry32(20261127);
		for (let round = 0; round < ROUNDS; round++) {
			const where = `round ${round}`;
			// glued with no separator, so a name often has no short form; long enough to pass every cap
			let name = "";
			while (Array.from(name).length < 200)
				name += hostileString(rand) || "\u{1F600}";
			for (const [max, drawn] of [
				[24, deskLabel(name, [name])],
				[40, deskLabel(name, [name], DESK_LIST_CHARS)],
				[120, deskFullName(name)],
			] as const) {
				expect(points(drawn), where).toBeLessThanOrEqual(max);
				expect(drawn, where).not.toMatch(HAS_INVISIBLE);
				expect(drawn, where).not.toMatch(/\p{Cs}/u);
			}
			const html = renderToString(
				<DeskStrip
					tabs={view([name]).tabs}
					project={name}
					atHome={false}
					navigate={() => {}}
					onAddDesk={() => {}}
				/>,
			);
			for (const w of words(html)) {
				// the longest run: the full name (120) in brackets with the host's words for its state after it
				expect(points(w), `${where}: ${w}`).toBeLessThanOrEqual(170);
				expect(w, where).not.toMatch(HAS_INVISIBLE);
			}
		}
	});
});

describe("hostile desk names", () => {
	test("in the strip and in the no-desk screen", () => {
		const rand = mulberry32(20261126);
		for (let round = 0; round < ROUNDS; round++) {
			const where = `round ${round}`;
			const names = [0, 1, 2].map((i) => `${hostileString(rand)}${i}`);
			const v = view(names);
			const strip = renderToString(
				<DeskStrip
					tabs={v.tabs}
					project={names[1] ?? null}
					atHome={false}
					navigate={() => {}}
					onAddDesk={() => {}}
				/>,
			);
			const address = hostileString(rand);
			const screen = renderToString(
				<NoDeskScreen project={address} view={v} navigate={() => {}} />,
			);
			for (const html of [strip, screen]) {
				for (const tag of tags(html))
					expect(ALLOWED_TAGS.has(tag), `${where}: <${tag}>`).toBe(true);
				for (const w of words(html))
					expect(w, `${where}: ${JSON.stringify(w)}`).not.toMatch(
						HAS_INVISIBLE,
					);
			}
			const title = /<h1[^>]*>(.*?)<\/h1>/s.exec(screen)?.[1] ?? "";
			const quoted = unescapeHtml(/<q[^>]*>(.*?)<\/q>/s.exec(title)?.[1] ?? "");
			expect(hasQuote(quoted), `${where}: ${quoted}`).toBe(false);
			expect(points(quoted), where).toBeLessThanOrEqual(60);
			expect(
				title
					.replace(/<q[^>]*>.*?<\/q>/s, "")
					.replace(/<!-- -->/g, "")
					.trim(),
				where,
			).toBe(
				quoted ? "There’s no desk called" : "There’s no desk by that name",
			);
		}
	});
});
