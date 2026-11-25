import type { Span } from "@mfw/daemon/lead/types";
import { CLAIM_CLASSES, type ClaimClass } from "../ui/Chip";

/**
 * What the lead's line is made of once it is read the way the prototype
 * shows it: running speech with a few marked phrases, not a wall of marks.
 *
 * The server sends a span for every phrase its template wrote, and gives each a
 * class. Drawing each of them as a claim underlines almost every word and
 * makes ten Tab stops out of one paragraph. So the line is regrouped here, for
 * drawing only. Nothing is reworded and no class is invented or changed:
 *
 *  - a `host-observed` or `agent-reported` run of spans becomes ONE claim
 *    phrase (a label inside it, and the quote marks around the label, stay
 *    inside it), ending at a sentence end;
 *  - spaces, commas, full stops and quote marks at the edge of a claim belong
 *    to the plain text beside it, never to the mark;
 *  - an `inference` run (the lead's own voice: "It's a calm one") is a claim
 *    phrase too, drawn with the very quiet dotted "my read" mark, so a guess is
 *    never indistinguishable from a fact. It is a Tab stop only when it points
 *    at something (a node ref); otherwise the mark is for the eye and for
 *    assistive tech, which reads "(my read)";
 *  - at most ONE solid (host-observed) phrase per sentence: the server marks
 *    the minimal asserting phrase, and anything a second host phrase in the
 *    same sentence would underline is drawn plain, so a sentence never reads
 *    as a row of underlines. A second phrase never changes class, it is only
 *    left unmarked;
 *  - a label (a quoted title: class null, with a node ref or between quote
 *    marks) is a name; a span with any other class value is plain text.
 */
export type Piece =
	| { kind: "text"; text: string }
	| { kind: "label"; text: string; ref?: string }
	| {
			kind: "claim";
			claim: ClaimClass;
			parts: Piece[];
			/** Reachable by Tab: it opens its tip (and, for a node ref, points at it). */
			opens: boolean;
	  };

const isMarked = (x: unknown): x is ClaimClass =>
	CLAIM_CLASSES.includes(x as ClaimClass);

/** Spaces, stops, separators and quote marks: never worth a mark of their own. */
const EDGE = /^[\s.,;:!?—–\-‘’“”"'`()]*$/u;
const LEAD_EDGE = /^[\s.,;:!?—–\-‘’“”"'`()]+/u;
const TAIL_EDGE = /[\s.,;:!?—–\-‘’“”"'`()]+$/u;
const ENDS_SENTENCE = /[.!?]["”’')]*\s*$/u;

const isLabel = (s: Span, prev: Span | undefined, next: Span | undefined) =>
	s.claim === null &&
	(s.ref !== undefined ||
		(prev !== undefined &&
			/“\s*$/u.test(prev.text) &&
			next !== undefined &&
			/^\s*”/u.test(next.text)));

type Atom =
	| { t: "text"; text: string }
	| { t: "label"; text: string; ref?: string };

const asLabel = (a: Extract<Atom, { t: "label" }>): Piece => ({
	kind: "label",
	text: a.text,
	...(a.ref ? { ref: a.ref } : {}),
});

function pushText(out: Piece[], text: string) {
	if (text === "") return;
	const last = out[out.length - 1];
	if (last?.kind === "text") last.text += text;
	else out.push({ kind: "text", text });
}

/** Turn one claim run into [text before, claim, text after] with the edges peeled off. */
function emitClaim(
	out: Piece[],
	claim: ClaimClass,
	atoms: Atom[],
	pointsAt: boolean,
) {
	const inner = [...atoms];
	const before: string[] = [];
	const after: string[] = [];
	for (;;) {
		const first = inner[0];
		if (first?.t !== "text") break;
		const m = LEAD_EDGE.exec(first.text);
		if (!m) break;
		before.push(m[0]);
		if (m[0].length === first.text.length) inner.shift();
		else first.text = first.text.slice(m[0].length);
	}
	const count = (re: RegExp) =>
		inner.reduce(
			(n, a) => n + (a.t === "text" ? (a.text.match(re)?.length ?? 0) : 0),
			0,
		);
	for (;;) {
		const last = inner[inner.length - 1];
		if (last?.t !== "text") break;
		const m = TAIL_EDGE.exec(last.text);
		if (!m) break;
		let cut = m[0];
		// A quote opened inside the mark is closed inside it.
		const at = cut.indexOf("\u201d");
		if (at >= 0 && count(/\u201c/gu) >= count(/\u201d/gu))
			cut = cut.slice(at + 1);
		if (cut === "") break;
		after.unshift(cut);
		if (cut.length === last.text.length) inner.pop();
		else last.text = last.text.slice(0, last.text.length - cut.length);
	}
	// A run with no words of its own is punctuation: plain.
	const hasWords = inner.some((a) => a.t === "text" && !EDGE.test(a.text));
	if (!hasWords) {
		for (const a of atoms) {
			if (a.t === "text") pushText(out, a.text);
			else out.push(asLabel(a));
		}
		return;
	}
	pushText(out, before.join(""));
	out.push({
		kind: "claim",
		claim,
		opens: claim !== "inference" || pointsAt,
		parts: inner.reduce<Piece[]>((acc, a) => {
			if (a.t === "text") pushText(acc, a.text);
			else acc.push(asLabel(a));
			return acc;
		}, []),
	});
	pushText(out, after.join(""));
}

function groupSpans(spans: readonly Span[]): Piece[] {
	const out: Piece[] = [];
	let i = 0;
	while (i < spans.length) {
		const s = spans[i] as Span;
		if (isMarked(s.claim)) {
			const claim = s.claim;
			const atoms: Atom[] = [];
			let pointsAt = false;
			let end = i;
			while (end < spans.length) {
				const cur = spans[end] as Span;
				const label = isLabel(cur, spans[end - 1], spans[end + 1]);
				if (cur.claim !== claim && !label) break;
				if (!label && cur.ref) pointsAt = true;
				atoms.push(
					label
						? {
								t: "label",
								text: cur.text,
								...(cur.ref ? { ref: cur.ref } : {}),
							}
						: { t: "text", text: cur.text },
				);
				end++;
				if (!label && ENDS_SENTENCE.test(cur.text)) break;
			}
			// A label with no claim words after it is a name beside the claim, not inside it.
			let tail = atoms.length;
			while (tail > 0 && atoms[tail - 1]?.t === "label") tail--;
			const spill = atoms.splice(tail);
			emitClaim(out, claim, atoms, pointsAt);
			for (const a of spill) if (a.t === "label") out.push(asLabel(a));
			i = end;
			continue;
		}
		const label = isLabel(s, spans[i - 1], spans[i + 1]);
		if (label)
			out.push({
				kind: "label",
				text: s.text,
				...(s.ref ? { ref: s.ref } : {}),
			});
		else pushText(out, s.text);
		i++;
	}
	return out;
}

/** How many Tab stops the line makes: one per claim phrase that opens something. */
export const focusStops = (pieces: readonly Piece[]) =>
	pieces.filter((p) => p.kind === "claim" && p.opens).length;

const SENTENCE_END = /[.!?]["\u201d\u2019')]*(?:\s|$)/u;

/** A claim phrase drawn as the plain words it covers (a label stays a label). */
function unmark(out: Piece[], piece: Extract<Piece, { kind: "claim" }>) {
	for (const part of piece.parts) {
		if (part.kind === "text") pushText(out, part.text);
		else out.push(part);
	}
}

/** At most one solid phrase per sentence: a later one in the same sentence is left plain. */
function oneSolidPerSentence(pieces: readonly Piece[]): Piece[] {
	const out: Piece[] = [];
	let solid = false;
	for (const p of pieces) {
		if (p.kind === "text") {
			if (SENTENCE_END.test(p.text)) solid = false;
			pushText(out, p.text);
		} else if (p.kind === "claim" && p.claim === "host-observed") {
			if (solid) unmark(out, p);
			else {
				solid = true;
				out.push(p);
			}
		} else out.push(p);
	}
	return out;
}

export function narrationPieces(spans: readonly Span[]): Piece[] {
	return oneSolidPerSentence(groupSpans(spans));
}
