import {
	sanitizeData,
	sliceCodePoints,
	stripInvisible,
} from "../lead/quote-data.ts";
import { MAX_PHRASES, type Phrase, readMarkers } from "./chat-spans.ts";
import { CHAT_ANSWER_MAX_CHARS } from "./chat-tools.ts";
import { clipTitle } from "./clip.ts";
import { isEveryday } from "./everyday-words.ts";

/**
 * What a chat answer's words may be before the owner reads them. The answer is
 * the model's text, drawn in the lead's own voice, and a model repeats what it
 * read: a card's title, the owner's question, a direction. Quoting those is not
 * safe, because the title may hold the closing mark. So:
 *
 *  - the whole answer goes through the shared sanitizer: no quote-like glyph,
 *    no invisible, bidi, tag or blank-filler character, one line, a cap in code
 *    points. Nothing in it can look as if it closes a frame;
 *  - the model's phrase markers are read (`chat-spans.ts`). It never saw a live
 *    one in anything someone else wrote (`clip.ts`);
 *  - what repeats a title is marked as DATA, only those words, and the screen
 *    draws them in a frame of their own:
 *      - a title under six letters, or of up to five everyday words
 *        (`everyday-words.ts`), only when it comes back whole: anything looser
 *        would frame the lead's ordinary talk about the work. Capitals,
 *        spacing and punctuation make no difference, except to an everyday
 *        title of one or two words, which must keep its own capitals;
 *      - any other title, whole or in part: six letters or more in one unbroken
 *        piece, in any case, spacing or punctuation, holding a word that is not
 *        everyday, or four words;
 *  - a frame links to a card only when the stretch names that card's own title,
 *    the longest one that fits.
 *
 * What this cannot see: a title the model reworded or translated, or spelled
 * with look-alike letters; an everyday title of one or two words in other
 * capitals; a short run of everyday words out of a longer title. Those words are the model's, marked as
 * its read, with no quote mark around them.
 */

/** Words someone else wrote that an answer might repeat. */
export interface Echoable {
	text: string;
	/** The ref of a card this answer cites: its title, named, links to it. */
	ref?: string;
	/** The shortest repeated stretch worth framing, in letters and digits. Absent for a card's title. */
	min?: number;
}

/** A part of a title this long, in letters and digits, can be the title's. */
export const MIN_TITLE_ECHO = 6;
/** The owner's own sentences, and a run's label: framed when this much comes back. */
export const MIN_WORDS_ECHO = 12;
/** A title of one letter or digit says nothing. */
const MIN_SHORT_TITLE = 2;
/** The most words an everyday title has. */
const EVERYDAY_WORDS = 5;
/** From so many words an everyday title is found in any capitals: it is no longer a passing phrase. */
const ANY_CASE_WORDS = 3;
/** So many words in one piece say something, everyday or not. */
const TELLING_WORDS = 4;
/** This much of a title from its start names it, short of the whole. */
const LINK_ECHO = 24;
/** How much of one source text is read: far more than an answer can hold. */
const SOURCE_CHARS = CHAT_ANSWER_MAX_CHARS * 2;

const LETTER = /[\p{L}\p{N}]/u;
const WORD = /[\p{L}\p{N}\p{M}]+(?:’[\p{L}\p{N}\p{M}]+)*/gu;

/** A text's letters and digits in one case, each with where it stood. */
interface Letters {
	chars: string[];
	start: number[];
	end: number[];
}

function lettersOf(text: string): Letters {
	const out: Letters = { chars: [], start: [], end: [] };
	let at = 0;
	for (const ch of text) {
		const next = at + ch.length;
		// Lower-cased one character at a time: a letter that lowers to two keeps one place.
		for (const low of ch.toLowerCase()) {
			if (!LETTER.test(low)) continue;
			out.chars.push(low);
			out.start.push(at);
			out.end.push(next);
		}
		at = next;
	}
	return out;
}

/** What to look for from one source: as the host holds it, and as a clipped read showed it. */
function formsOf(raw: string): {
	drawn: number;
	clean: string;
	forms: string[][];
} {
	// What cannot be seen goes first, so it cannot use up either cap.
	const seen = sliceCodePoints(stripInvisible(raw), SOURCE_CHARS);
	const clean = sanitizeData(seen, SOURCE_CHARS);
	const forms = [lettersOf(clean).chars];
	const clipped = clipTitle(seen);
	if (clipped !== seen)
		forms.push(lettersOf(sanitizeData(clipped, SOURCE_CHARS)).chars);
	return {
		drawn: Array.from(clean).length,
		clean,
		forms: forms.filter((f) => f.length > 0),
	};
}

/** One source made ready to be looked for. */
interface Sought {
	/** Its letters, as the host holds it and as a clipped read showed it. */
	forms: string[][];
	/** An everyday or very short title, as its words in their own capitals: looked for whole, and no other way. */
	exact: string[] | null;
	/** Whether that whole title counts in any capitals, spacing and punctuation. */
	anyCase: boolean;
	/** The fewest letters of a stretch of it that count. */
	need: number;
	ref?: string;
}

function sought(source: Echoable): Sought {
	const { drawn, clean, forms } = formsOf(source.text);
	const min = source.min ?? MIN_TITLE_ECHO;
	const words = clean.match(WORD) ?? [];
	const letters = forms[0]?.length ?? 0;
	const everyday =
		source.min === undefined &&
		(letters < MIN_TITLE_ECHO ||
			(words.length <= EVERYDAY_WORDS && words.every(isEveryday)));
	return {
		forms,
		exact: everyday && letters >= MIN_SHORT_TITLE ? words : null,
		anyCase: letters < MIN_TITLE_ECHO || words.length >= ANY_CASE_WORDS,
		// A sentence long enough on the screen but short of letters (mostly marks) counts as a whole.
		need: drawn >= min ? Math.min(min, Math.max(MIN_TITLE_ECHO, letters)) : min,
		...(source.ref ? { ref: source.ref } : {}),
		...(everyday ? { need: Number.POSITIVE_INFINITY } : {}),
	};
}

interface Range {
	start: number;
	end: number;
	ref?: string;
	/** Set where the stretch names a title: that card's ref, or "" for a card the answer cannot link. */
	title?: string;
	/** The cited refs whose own words are in the stretch. */
	from?: string[];
}

const wordsOf = (plain: string): Range[] =>
	[...plain.matchAll(WORD)].map((m) => ({
		start: m.index,
		end: m.index + m[0].length,
	}));

/** One stretch of the answer that repeats one source, in one unbroken piece. */
interface Match {
	start: number;
	end: number;
	/** How many letters of the answer it covers. */
	length: number;
	/** The ref of the source it repeats, when that is a cited card. */
	ref?: string | undefined;
	/** The source it names, when it is all of it or enough of its start to know it: it may be a link. */
	names: Sought | null;
}

/**
 * Everyday and short titles, whole, from the start of a word of the answer to
 * the end of one: the same words in the same capitals, or, where capitals make
 * no difference, the same letters however they are spaced and punctuated.
 */
function wholeTitles(
	plain: string,
	words: readonly Range[],
	list: readonly Sought[],
): Match[] {
	const said = words.map((w) => plain.slice(w.start, w.end));
	const folded = said.map((w) => lettersOf(w).chars.join(""));
	const out: Match[] = [];
	for (const source of list) {
		const title = source.exact;
		if (!title?.length) continue;
		const letters = lettersOf(title.join(" ")).chars.join("");
		/** The last word of the answer the title reaches from word `i`, or -1. */
		const endsAt = (i: number): number => {
			if (!source.anyCase)
				return title.every((w, n) => said[i + n] === w)
					? i + title.length - 1
					: -1;
			let read = "";
			for (let j = i; j < folded.length; j++) {
				read += folded[j];
				if (read === letters) return j;
				if (!letters.startsWith(read)) break;
			}
			return -1;
		};
		for (let i = 0; i < said.length; i++) {
			const last = endsAt(i);
			if (last < 0) continue;
			out.push({
				start: words[i]?.start ?? 0,
				end: words[last]?.end ?? 0,
				length: Array.from(letters).length,
				ref: source.ref,
				names: source,
			});
		}
	}
	return out;
}

/** Where each run of a source's letters stands, by how long a run must be to count. */
type Index = Map<
	number,
	Map<string, { source: Sought; form: string[]; at: number }[]>
>;

function indexOf(list: readonly Sought[]): Index {
	const index: Index = new Map();
	for (const source of list) {
		for (const form of source.forms) {
			if (form.length < source.need) continue;
			const grams = index.get(source.need) ?? new Map();
			index.set(source.need, grams);
			for (let at = 0; at + source.need <= form.length; at++) {
				const gram = form.slice(at, at + source.need).join("");
				const places = grams.get(gram) ?? [];
				places.push({ source, form, at });
				grams.set(gram, places);
			}
		}
	}
	return index;
}

/**
 * Stretches of the other sources: from the start of a word of the answer, the
 * longest run of letters that ONE source also holds in one piece, kept to whole
 * words (a word the answer itself cut short is kept too). A part of a source
 * counts when it says something: a word that is not everyday, or four words.
 */
function partsRepeated(
	plain: string,
	words: readonly Range[],
	list: readonly Sought[],
): Match[] {
	const answer = lettersOf(plain);
	const index = indexOf(list.filter((s) => !s.exact));
	/** Each word's own letters, as places in the answer's: the first, and one past the last. */
	let next = 0;
	const spans = words.map((w) => {
		while (next < answer.chars.length && (answer.start[next] ?? 0) < w.start)
			next++;
		const from = next;
		while (next < answer.chars.length && (answer.start[next] ?? 0) < w.end)
			next++;
		return { from, to: next };
	});
	const out: Match[] = [];
	for (let w = 0; w < words.length; w++) {
		const from = spans[w]?.from ?? 0;
		for (const [need, grams] of index) {
			if (from + need > answer.chars.length) continue;
			const places = grams.get(answer.chars.slice(from, from + need).join(""));
			for (const { source, form, at } of places ?? []) {
				let n = need;
				while (
					from + n < answer.chars.length &&
					at + n < form.length &&
					answer.chars[from + n] === form[at + n]
				)
					n++;
				const stop = from + n;
				let last = w;
				while ((spans[last]?.to ?? stop) < stop) last++;
				if ((spans[last]?.to ?? stop) > stop) {
					const end = words[last]?.end ?? 0;
					// A word the match only partly holds is the answer's own, unless the answer cut it short there.
					if (end !== plain.length && !plain.startsWith("…", end)) last--;
				}
				const length = Math.min(spans[last]?.to ?? from, stop) - from;
				if (last < w || length < need) continue;
				const whole = at === 0 && n === form.length;
				const says =
					whole ||
					last - w + 1 >= TELLING_WORDS ||
					words
						.slice(w, last + 1)
						.some(
							(x, i) =>
								(spans[w + i]?.to ?? 0) <= stop &&
								!isEveryday(plain.slice(x.start, x.end)),
						);
				if (!says) continue;
				out.push({
					start: words[w]?.start ?? 0,
					end: words[last]?.end ?? 0,
					length,
					ref: source.ref,
					names: whole || (at === 0 && n >= LINK_ECHO) ? source : null,
				});
			}
		}
	}
	return out;
}

/**
 * Which stretches name a title, and which card that makes them lead to. The
 * titles named are taken longest first, none over another, and a stretch links
 * only to the card whose title it is: so a title that holds a shorter one never
 * leads to the shorter one's card, cited or not. Two cited cards that could
 * equally be meant make no link.
 */
function titlesNamed(matches: readonly Match[]): Range[] {
	const named = matches
		.filter((m) => m.names)
		.sort(
			(a, b) =>
				b.length - a.length ||
				a.start - b.start ||
				Number(!a.names?.ref) - Number(!b.names?.ref),
		);
	const taken: Range[] = [];
	for (const m of named) {
		if (taken.some((t) => m.start < t.end && t.start < m.end)) continue;
		const ref = m.names?.ref;
		const another = named.some(
			(o) =>
				o.start === m.start &&
				o.length === m.length &&
				o.names?.ref !== undefined &&
				o.names.ref !== ref,
		);
		const own = another ? undefined : ref;
		taken.push({
			start: m.start,
			end: m.end,
			title: own ?? "",
			...(own ? { ref: own } : {}),
		});
	}
	return taken;
}

/** The round brackets of `text` that have no partner in it. */
function unpartnered(text: string): { open: number; close: number } {
	let open = 0;
	let close = 0;
	for (const ch of text) {
		if (ch === "(") open++;
		else if (ch === ")") {
			if (open > 0) open--;
			else close++;
		}
	}
	return { open, close };
}

/**
 * A stretch grown to take the partner of a bracket it holds, so that a title's
 * own brackets are not left half outside its frame. Only brackets and other
 * punctuation are ever added, never a letter.
 */
function balanced(plain: string, range: Range): Range {
	let { start, end } = range;
	for (;;) {
		const loose = unpartnered(plain.slice(start, end));
		const before =
			loose.close > 0
				? /\([^()\p{L}\p{N}]*$/u.exec(plain.slice(0, start))
				: null;
		const after =
			loose.open > 0 ? /^[^()\p{L}\p{N}]*\)/u.exec(plain.slice(end)) : null;
		if (!before && !after) return { ...range, start, end };
		if (before) start = before.index;
		if (after) end += after[0].length;
	}
}

/** Stretches that overlap, or have no letter between them, become one frame; two that lead to different cards stay two. */
function merge(plain: string, ranges: readonly Range[]): Range[] {
	const sorted = [...ranges].sort(
		(a, b) => a.start - b.start || b.end - a.end || (a.ref ? -1 : 1),
	);
	const out: Range[] = [];
	for (const r of sorted) {
		const last = out[out.length - 1];
		const apart =
			!last ||
			(r.start >= last.end &&
				(LETTER.test(plain.slice(last.end, r.start)) ||
					(last.ref !== undefined &&
						r.ref !== undefined &&
						last.ref !== r.ref)));
		if (!last || apart) {
			out.push({ ...r });
			continue;
		}
		last.end = Math.max(last.end, r.end);
		last.ref ??= r.ref;
		last.title ??= r.title;
		if (r.from) last.from = [...(last.from ?? []), ...r.from];
	}
	return out;
}

/** Every stretch of `plain` that must be drawn as data. */
function dataStretches(plain: string, sources: readonly Echoable[]): Range[] {
	const words = wordsOf(plain);
	const list = sources.map(sought);
	const matches = [
		...wholeTitles(plain, words, list),
		...partsRepeated(plain, words, list),
	];
	const named = titlesNamed(matches);
	const found = [
		...named,
		...matches.map((m) => ({
			start: m.start,
			end: m.end,
			from: m.ref ? [m.ref] : [],
		})),
	];
	return merge(
		plain,
		merge(plain, found).map((r) => balanced(plain, r)),
	);
}

/**
 * The phrase links and the data stretches as one ordered list with no overlap.
 * Where a link's words hold data, the link is the data and no more: the rest of
 * the model's words stay its own, unframed and unlinked. And where that data
 * names a title, the model's marker may lead there only if it is its card's.
 */
function combine(phrases: readonly Phrase[], data: Range[]): Phrase[] {
	const frames = data.map((d) => ({ ...d }));
	const loose: Phrase[] = [];
	for (const p of phrases) {
		const hit = frames.filter((d) => p.start < d.end && d.start < p.end);
		if (hit.length === 0) {
			loose.push({ ...p });
			continue;
		}
		// Every frame it reaches must hold its own card's words, and name no other card.
		const own = hit.every(
			(d) =>
				d.from?.includes(p.ref ?? "") &&
				(d.title === undefined || d.title === p.ref),
		);
		if (!own) continue;
		// The longest frame the link reaches carries it.
		const [carrier] = [...hit].sort(
			(a, b) => b.end - b.start - (a.end - a.start),
		);
		if (carrier && p.ref) carrier.ref ??= p.ref;
	}
	const all: Phrase[] = [
		...loose,
		...frames.map((d) => ({
			start: d.start,
			end: d.end,
			...(d.ref ? { ref: d.ref } : {}),
			data: true,
		})),
	].sort((a, b) => a.start - b.start);
	let links = 0;
	return all.map((p) => {
		if (!p.ref) return p;
		links += 1;
		if (links <= MAX_PHRASES) return p;
		const { ref: _ref, ...rest } = p;
		return rest;
	});
}

export interface ShapedAnswer {
	/** The words, with no frame and no marker. */
	plain: string;
	/** The links and the data stretches, in order, as offsets into `plain`. */
	phrases: Phrase[];
}

/** A brain answer's words, ready for the claim guard and `buildSpans`. */
export function shapeBrainAnswer(
	raw: string,
	cited: ReadonlySet<string>,
	others: readonly Echoable[],
): ShapedAnswer {
	const marked = readMarkers(sanitizeData(raw, CHAT_ANSWER_MAX_CHARS), cited);
	const plain = marked.plain;
	return {
		plain,
		phrases: combine(marked.phrases, dataStretches(plain, others)),
	};
}

const FRAME = /“([^“”]*)”/;

/**
 * A records answer's words. The host wrote them (`chat-fallback.ts`) and put
 * every datum in its own pair of curly quotes, which no datum can hold: the
 * pairs are exactly the data.
 */
export function shapeRecordsAnswer(text: string): ShapedAnswer {
	let plain = "";
	const phrases: Phrase[] = [];
	for (const [i, part] of text.split(new RegExp(FRAME, "g")).entries()) {
		if (i % 2 === 1 && part !== "") {
			phrases.push({
				start: plain.length,
				end: plain.length + part.length,
				data: true,
			});
		}
		plain += part;
	}
	return { plain, phrases };
}
