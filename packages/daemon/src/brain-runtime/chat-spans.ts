import { parseNodeRef } from "@mfw/core/node-ref";
import { stripClaimMarks } from "../claims.ts";
import { NODE_REF, type Span } from "../lead/types.ts";
import type { ChatCitation } from "./chat-tools.ts";

/** One of the claim guard's markers, with the space it is inserted after. */
const CLAIM_MARK =
	" \\((?:brain's claim|agent says|claimed), no host record\\)";

/**
 * Phrase links in a brain answer (LEAD-PLAN 3.4, 3.7). The answer prompt lets
 * the model write `[[task:MFW-3|the importer]]`; the host keeps a marker only
 * when its ref is one of the answer's validated citations, and otherwise turns
 * it into its plain words. The result is `Span[]`:
 *
 *  - the class of every span comes from the answer's SOURCE and nowhere else: a
 *    brain answer is `inference` (never `host-observed`), a records answer is
 *    `null`. No text, marker or ref can pick a class;
 *  - `ref` is only ever a node ref the host itself resolved from a citation.
 *
 * Everything here is linear in the text (no backtracking pattern), because the
 * text is the model's and so, in the worst case, someone else's.
 */

/** The most links one answer carries; the rest are plain words. */
export const MAX_PHRASES = 6;
/** The longest phrase, in code points. */
export const MAX_PHRASE_CHARS = 120;
const MAX_REF_CHARS = 120;

/** The node ref a citation is, or `null` for a citation that is not a node (a view). */
export function citationRef(c: ChatCitation): string | null {
	if (c.kind === "view") return null;
	const ref = `${c.kind}:${c.id}`;
	return NODE_REF.test(ref) && parseNodeRef(ref) !== null ? ref : null;
}

export interface Phrase {
	/** Offsets into `plain`, in UTF-16 units. */
	start: number;
	end: number;
	/** The cited node these words point at; absent for data with nothing to open. */
	ref?: string;
	/** The words are someone else's (a card's title): drawn in a frame. */
	data?: boolean;
}

export interface Marked {
	/** The text with every marker replaced by its words, and stray marker brackets gone. */
	plain: string;
	/** The markers whose ref is cited, in order. */
	phrases: (Phrase & { ref: string })[];
}

/**
 * Read the markers out of `text`. A marker is `[[ref|words]]` with no bracket
 * inside it. A marker whose ref is not in `cited` is replaced by its words; a
 * nested or unterminated one never makes a link, and its brackets are dropped.
 */
export function readMarkers(text: string, cited: ReadonlySet<string>): Marked {
	let plain = "";
	const phrases: Marked["phrases"] = [];
	let i = 0;
	// The next `]]` only moves forward, so it is searched for once per stretch of text, not once per opener.
	let close = -2;
	while (i < text.length) {
		const open = text.indexOf("[[", i);
		if (open < 0) {
			plain += text.slice(i);
			break;
		}
		plain += text.slice(i, open);
		if (close !== -1 && close < open + 2) close = text.indexOf("]]", open + 2);
		if (close < 0) {
			// Unterminated: the brackets are not words.
			i = open + 2;
			continue;
		}
		const inner = text.indexOf("[[", open + 2);
		if (inner >= 0 && inner < close) {
			// A marker opened inside this one: this opener is stray, the inner one gets its turn.
			i = open + 2;
			continue;
		}
		const body = text.slice(open + 2, close);
		i = close + 2;
		const bar = body.indexOf("|");
		if (bar < 0) {
			// `[[words]]` names nothing to point at.
			plain += body;
			continue;
		}
		const ref = body.slice(0, bar).trim();
		const words = body.slice(bar + 1).replace(/\|/g, " ");
		const wordy = words.trim();
		if (wordy === "") continue;
		const ok =
			phrases.length < MAX_PHRASES &&
			ref.length <= MAX_REF_CHARS &&
			Array.from(wordy).length <= MAX_PHRASE_CHARS &&
			cited.has(ref);
		if (ok) {
			const start = plain.length;
			plain += wordy;
			phrases.push({ start, end: plain.length, ref });
		} else plain += words;
	}
	// A bracket pair left lying about (a `]]` with no opener) is not words either.
	return { plain: dropStray(plain, phrases), phrases };
}

/** Remove `]]` and `[[` left in the plain text, moving the phrase offsets with it. */
function dropStray(plain: string, phrases: Phrase[]): string {
	if (!plain.includes("]]") && !plain.includes("[[")) return plain;
	const cuts: number[] = [];
	for (let at = 0; at < plain.length - 1; ) {
		const c = plain.charCodeAt(at);
		if ((c === 0x5d || c === 0x5b) && plain.charCodeAt(at + 1) === c) {
			cuts.push(at);
			at += 2;
		} else at++;
	}
	const shift = (p: number) =>
		cuts.reduce((n, c) => (c + 2 <= p ? n + 2 : c < p ? n + (p - c) : n), 0);
	for (const ph of phrases) {
		ph.start -= shift(ph.start);
		ph.end -= shift(ph.end);
	}
	let out = "";
	let last = 0;
	for (const c of cuts) {
		out += plain.slice(last, c);
		last = c + 2;
	}
	return out + plain.slice(last);
}

/**
 * Where the plain text's characters ended up once the claim guard (which only
 * ever adds text) had run. The guard's own markers are stepped over whole, so
 * a letter of a marker is never taken for a letter of the answer; any other
 * addition is matched greedily, in order. `null` when nothing was added.
 */
function alignment(plain: string, guarded: string): number[] | null {
	if (plain === guarded) return null;
	const map: number[] = [];
	const mark = new RegExp(CLAIM_MARK, "y");
	let g = 0;
	for (let p = 0; p < plain.length; p++) {
		for (;;) {
			mark.lastIndex = g;
			const m = mark.exec(guarded);
			if (!m || plain.startsWith(m[0], p)) break;
			g += m[0].length;
		}
		while (g < guarded.length && guarded[g] !== plain[p]) g++;
		if (g >= guarded.length) return [];
		map.push(g++);
	}
	return map;
}

/**
 * The spans of `guarded` (the text the owner will read), with each phrase put
 * back where its words now are. A link whose words the guard touched or that
 * cannot be found exactly is plain: a missing link is harmless, a wrong one is
 * not. A DATA stretch is not allowed to go missing, because its words would
 * then read as the lead's: it keeps the guard's markers inside its frame, and
 * if it cannot be placed at all the whole answer is one datum. `claim` is the
 * answer source's class: `inference` for the brain.
 *
 * Nothing here cuts: the text was capped BEFORE the guard ran, and a cut made
 * after it could take a marker away from its strong word, or leave half of one.
 */
export function buildSpans(
	guarded: string,
	plain: string,
	phrases: readonly Phrase[],
	claim: Span["claim"],
): Span[] {
	const map = alignment(plain, guarded);
	const found: (Phrase & { start: number })[] = [];
	let floor = 0;
	for (const ph of phrases) {
		const words = plain.slice(ph.start, ph.end);
		let start = ph.start;
		let end = ph.end;
		if (map) {
			start = map[ph.start] ?? -1;
			end = (map[ph.end - 1] ?? -2) + 1;
		}
		const slice = guarded.slice(start, end);
		const placed =
			start >= floor &&
			end > start &&
			(slice === words ||
				(ph.data === true &&
					stripClaimMarks(slice) === stripClaimMarks(words)));
		if (!placed) {
			if (ph.data) return [{ text: guarded, claim, data: true }];
			continue;
		}
		found.push({ ...ph, start, end });
		floor = end;
	}
	const spans: Span[] = [];
	let at = 0;
	const text = (t: string) => {
		if (t !== "") spans.push({ text: t, claim });
	};
	for (const f of found) {
		text(guarded.slice(at, f.start));
		spans.push({
			text: guarded.slice(f.start, f.end),
			claim,
			...(f.ref ? { ref: f.ref } : {}),
			...(f.data ? { data: true as const } : {}),
		});
		at = f.end;
	}
	text(guarded.slice(at));
	return spans;
}

/** The answer's words as one string: the spans end to end, each datum inside the host's quotes. */
export const composeAnswer = (spans: readonly Span[]): string =>
	spans.map((s) => (s.data ? `“${s.text}”` : s.text)).join("");
