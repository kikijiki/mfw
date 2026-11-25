import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import {
	HAS_INVISIBLE_BLOCK,
	HOSTILE,
	hasQuote,
	hostileString,
	mulberry32,
	points,
	TOKEN,
} from "../../../../../packages/daemon/test/support/hostile";
import { ConversationView } from "./Conversation";
import { chatRows, type DirectionView, threadItems } from "./chatRows";
import type { NoteReceipt } from "./noteActions";

/**
 * The thread through the real renderer with hostile text in every place a
 * stranger's words can reach it: the owner's own line (the owner can paste
 * anything), an answer's text, an offer, a citation's id, a direction's text
 * and task ids, and a receipt. Seeded, deterministic.
 *
 * For every round:
 *  - nothing is injected: no element, no handler, no javascript: link;
 *  - no invisible, bidi, tag or control character is drawn (line breaks aside);
 *  - the furniture cannot be forged: the buttons, labels and frames are exactly
 *    as many as the structure says, whatever the text says;
 *  - no solid "seen" mark exists anywhere in a thread: nothing here is a record;
 *  - a direction's quoted words and every citation are clean one-line data.
 */

const ROUNDS = 400;
const INTENTS = ["question", "request", "both"] as const;

const textOf = (html: string) =>
	html
		.replace(/<[^>]*>/g, " ")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&#x27;", "'")
		.replaceAll("&amp;", "&");

const ALLOWED_TAGS = new Set([
	"ol",
	"li",
	"div",
	"p",
	"span",
	"button",
	"a",
	"figure",
	"figcaption",
	"blockquote",
	"q",
	"svg",
	"circle",
	"g",
	"ellipse",
	"rect",
	"path",
	"i",
	"b",
	"nav",
]);

/** Every real element in the markup: only the thread's own, never one made from text, and no handler attribute on any. */
function checkElements(html: string, where: string) {
	for (const m of html.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g)) {
		expect(ALLOWED_TAGS.has(m[1] ?? ""), `${where}: <${m[1]}>`).toBe(true);
		expect(m[2], where).not.toMatch(/\son[a-z]+=|javascript:/i);
	}
}

function render(h: () => string, round: number) {
	const entries: unknown[] = [];
	let offers = 0;
	let answered = 0;
	const n = 1 + (round % 4);
	for (let i = 0; i < n; i++) {
		entries.push({ id: `q${i}`, kind: "question", at: i * 10, text: h() });
		if (i === n - 1 && round % 5 === 0) continue; // an open question
		const intent = INTENTS[(round + i) % 3] ?? "question";
		const offer = intent === "question" ? undefined : h();
		if (offer !== undefined) offers++;
		answered++;
		entries.push({
			id: `a${i}`,
			kind: "answer",
			at: i * 10 + 1,
			questionId: `q${i}`,
			text: h(),
			source: round % 2 ? "brain" : "records",
			citations: [
				{ kind: "task", id: h() },
				{ kind: "run", id: h() },
				{ kind: "decision", id: h() },
				{ kind: "view", id: h() },
			],
			grounded: round % 3 !== 0,
			provenance: ["owner", ...(round % 4 === 0 ? ["agent"] : [])],
			intent,
			...(offer !== undefined ? { offer } : {}),
		});
	}
	const directions: DirectionView[] = [0, 1].map((i) => ({
		id: `D${i}`,
		text: h(),
		at: 5 + i,
		status:
			(["drafting", "held", "done", "no_draft"] as const)[(round + i) % 4] ??
			"done",
		received: true,
		taskIds: [h(), h(), h(), h()],
		heldActionIds: [],
	}));
	const receipts: NoteReceipt[] = [
		{
			id: "r1",
			project: "harbor",
			itemId: "x",
			text: h(),
			tone: "failed",
			at: 3,
		},
	];
	const rows = chatRows(entries as never);
	const items = threadItems(rows, directions, receipts);
	const html = renderToString(
		<ConversationView
			project="harbor"
			items={items}
			earlier={0}
			onEarlier={() => {}}
			offline={false}
			cannotGive={null}
			givingId={null}
			problem={null}
			folded={new Set()}
			onGive={() => {}}
			onFold={() => {}}
			onSeeNote={() => {}}
			navigate={() => {}}
		/>,
	);
	return { html, offers, answered, directions };
}

describe(`the thread under hostile text, ${ROUNDS} seeded rounds`, () => {
	test("nothing is injected, nothing invisible is drawn, the furniture cannot be forged", () => {
		const rng = mulberry32(31337);
		const h = () => hostileString(rng);
		for (let round = 0; round < ROUNDS; round++) {
			const { html, offers, answered } = render(h, round);
			const where = `round ${round}`;
			checkElements(html, where);
			// The only anchors are the shell's own links to its screens.
			for (const m of html.matchAll(/href="([^"]*)"/g))
				expect(m[1], where).toMatch(/^\/(p\/harbor(\/|$)|fleet|capacity)/);
			const bad = Array.from(textOf(html)).filter((c) =>
				HAS_INVISIBLE_BLOCK.test(c),
			);
			expect(
				bad.map((c) => c.codePointAt(0)?.toString(16)),
				where,
			).toEqual([]);
			// as many offers and labels as the structure says, not as the text claims
			expect(html.match(/<button[^>]*>Take it on</g)?.length ?? 0, where).toBe(
				offers,
			);
			expect(html.match(/<p class="dk-you__label"/g)?.length ?? 0, where).toBe(
				answered,
			);
			expect(html.match(/<div class="dk-offer"/g)?.length ?? 0, where).toBe(
				offers,
			);
			expect(
				html.match(/<figure class="dk-quote" data-by="owner"/g)?.length ?? 0,
				where,
			).toBe(offers);
			// nothing in a thread is a host record
			expect(html, where).not.toContain('data-claim="host-observed"');
			expect(html, where).not.toContain('data-claim="agent-reported"');
			// citations are clean one-line data
			for (const m of html.matchAll(
				/<a class="dk-cite"[^>]*>([\s\S]*?)<\/a>/g,
			)) {
				const label = textOf(m[1] ?? "");
				expect(hasQuote(label), `${where}: ${label}`).toBe(false);
				expect(label, where).not.toMatch(/\n/);
				expect(points(label), where).toBeLessThanOrEqual(24 + 4);
			}
			// a direction's quoted words hold no mark that could close the quote
			for (const m of html.matchAll(
				/<q class="dk-aside__q">([\s\S]*?)<\/q>/g,
			)) {
				const inner = textOf(m[1] ?? "");
				expect(hasQuote(inner), `${where}: ${inner}`).toBe(false);
				expect(points(inner), where).toBeLessThanOrEqual(90);
			}
		}
	});

	test("every named hostile case in every place, once", () => {
		for (const [name, raw] of HOSTILE) {
			const one = () => raw;
			const { html, offers } = render(one, 1);
			checkElements(html, name);
			expect(html.match(/<button[^>]*>Take it on</g)?.length ?? 0, name).toBe(
				offers,
			);
			expect(html, name).not.toContain(TOKEN);
		}
	});
});
