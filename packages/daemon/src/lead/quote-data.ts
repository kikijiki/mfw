import { guardText, HostEvidence } from "../claims.ts";
import { INVISIBLE, visibleJoiners } from "./invisible.ts";

/**
 * The one place text that someone else wrote is made safe to put into a
 * sentence, a heading, a label or a quotation the lead's templates build.
 *
 * Three rules, all enforced here and nowhere else:
 *  - text placed inside quotation marks cannot contain a mark that closes
 *    them, so it can never reach the outside of its quotes and speak in the
 *    lead's voice (`quoteData`, `sanitizeData`);
 *  - no character that changes how text is drawn or read survives: bidi
 *    overrides and isolates, zero-width and joiner characters, the byte-order
 *    mark and every control character, newlines included, become a space
 *    (or, for a multi-line block, are dropped, keeping line breaks);
 *  - what is left is cut to a cap, with an ellipsis, and every strong status
 *    word it asserts without a host record is marked by the claim guard.
 *
 * Pure and deterministic. Never throws.
 */

/**
 * Quote-like glyphs that are not in the Unicode punctuation categories for
 * quotes or brackets (so they need naming): the ASCII ones, the ornamental
 * quotes, the low and reversed forms, the fullwidth and the corner forms.
 */
const NAMED_QUOTES = new Set(
	[
		'"',
		"`",
		"<",
		">",
		"\u00B4", // ´
		"\u02DD",
		"\u275B", // ❛ ❜ ❝ ❞ ornaments
		"\u275C",
		"\u275D",
		"\u275E",
		"\u275F", // heavy low quotes
		"\u2760",
		"\u{1F676}",
		"\u{1F677}",
		"\u{1F678}", // dingbat quotes
		"\u301D",
		"\u301E",
		"\u301F", // double prime quotes
		"\uFF02", // fullwidth "
		"\uFF40", // fullwidth `
		// Letters and "other punctuation" that are drawn as quotation marks.
		"\u02BA", // modifier double prime
		"\u02EE", // modifier double apostrophe
		"\u05F4", // gershayim
		"\u3003", // ditto mark
		"\u2033", // \u2033 double, triple and quadruple primes, and the reversed ones
		"\u2034",
		"\u2036",
		"\u2037",
		"\u2057",
		"\u2035", // reversed prime (what NFKC leaves of the double and triple ones)
		"\u02f5", // modifier middle double grave \u02f5
		"\u02f6", // modifier middle double acute \u02f6
		"\ua78b", // capital saltillo
		"\ua78c", // saltillo \ua78c
		"\u02ca", // modifier acute \u02ca
		"\u02cb", // modifier grave \u02cb
		"\u055a", // Armenian apostrophe
		"\u05f3", // geresh
	].map((c) => String.fromCodePoint(c.codePointAt(0) ?? 0)),
);

/** A mark that closes or opens a quotation or a bracket, other than a plain ASCII bracket (titles keep their ( ) [ ] { }). */
const QUOTE_LIKE = /[\p{Pi}\p{Pf}]/u;
const NON_ASCII_BRACKET = /[\p{Ps}\p{Pe}]/u;
const quoteLike = (ch: string): boolean =>
	QUOTE_LIKE.test(ch) ||
	((ch.codePointAt(0) ?? 0) > 0x7f && NON_ASCII_BRACKET.test(ch));
/** Apostrophes cannot close a double quotation, but all are turned into one plain mark so none can pose as another. */
const APOSTROPHE = /['\u2018\u2019\u201A\u201B\u2032\u02BC\u02BB\u02BD\uFF07]/u;

/** At most this many combining marks follow one base character: more is a flood that smears the line. */
export const MAX_MARKS = 2;

const EVERY_INVISIBLE = new RegExp(INVISIBLE.source, "gu");

/** Is there a character in `text` that cannot be seen, or that changes how the text around it is drawn? What a name is refused for, and only a name: a joiner or selector that is part of what is read is not one (`visibleJoiners`). */
export const hasInvisible = (text: string): boolean => {
	const chars = Array.from(text);
	const visible = visibleJoiners(chars);
	return chars.some((c, i) => INVISIBLE.test(c) && !visible.has(i));
};

/**
 * `text` without anything that cannot be seen, and nothing else changed: what a
 * length cap must count over, so hidden padding cannot use the cap up. Line
 * breaks and tabs stay; any other control character is a gap between words.
 */
export const stripInvisible = (text: string): string =>
	text.replace(EVERY_INVISIBLE, (ch) =>
		ch === "\n" || ch === "\t" || ch === "\r"
			? ch
			: /\p{Cc}/u.test(ch)
				? " "
				: "",
	);

/**
 * A spacing accent (\u00b4 \u02dd \u00a8 and their like) is drawn like a quotation mark, and
 * NFKC turns it into a space and a combining mark that no quote rule sees. So
 * it is made into the mark it looks like BEFORE normalising: \u00b4 an apostrophe,
 * any other a closing quote, which every one-line sanitizer removes.
 */
const spacingAccent = (ch: string): string =>
	ch === "\u00b4"
		? "\u2019"
		: /^ \p{M}/u.test(ch.normalize("NFKC"))
			? "\u201d"
			: ch;

/** NFKC first, so fullwidth and compatibility forms are what they look like before anything is checked. */
export const normalise = (text: string): string =>
	// Our own ellipsis is kept as it is: NFKC would spell it as three dots and the cap would then add another.
	text
		.replace(/\p{Sk}/gu, spacingAccent)
		.split("\u2026")
		.map((part) => part.normalize("NFKC"))
		.join("\u2026");

export const ELLIPSIS = "…";

/** Cut to at most `max` code points, ending in an ellipsis when something was removed. */
export function cap(text: string, max: number): string {
	const points = Array.from(text);
	if (points.length <= max) return text;
	return `${sliceWhole(text, Math.max(0, max - 1)).trimEnd()}${ELLIPSIS}`;
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** What holds a sequence together: cut inside one and a joiner or half a flag is left over. */
const JOINING = /\u200c|\u200d|\ufe0f|\u20e3|[\u{e0020}-\u{e007f}]/u;
const TRAILING_JOINER = /(?:\u200c|\u200d)+$/u;

/**
 * At most the first `n` code points of `text`, ending sooner where the cut
 * would fall inside a joined sequence (a family, a keycap, a flag) or leave a
 * joiner with nothing after it.
 */
export function sliceWhole(text: string, n: number): string {
	const points = Array.from(text);
	if (points.length <= n) return text;
	let out = "";
	let used = 0;
	for (const { segment } of GRAPHEMES.segment(text)) {
		const size = Array.from(segment).length;
		if (used + size > n) {
			if (!JOINING.test(segment))
				out += points.slice(used, Math.max(used, n)).join("");
			break;
		}
		out += segment;
		used += size;
	}
	return out.replace(TRAILING_JOINER, "");
}

/**
 * A one-line label drawn on its own (a node of the plan, a run's label): no
 * invisible, bidi or control character, whitespace collapsed. Quote marks stay,
 * because nothing wraps this in a quotation of the lead's. Not capped here.
 */
export function sanitizeLabel(raw: unknown): string {
	return oneLine(raw, false);
}

/**
 * `sanitizeLabel` for a desk's name, the one text where a joiner that is part of
 * what is read stays (`visibleJoiners`): a family, a keycap, a Persian word.
 * Everything else someone wrote loses every unseen character.
 */
export function sanitizeName(raw: unknown): string {
	return oneLine(raw, true);
}

function oneLine(raw: unknown, name: boolean): string {
	if (typeof raw !== "string") return "";
	let out = "";
	let marks = 0;
	const chars = Array.from(normalise(raw));
	const joiners = name ? visibleJoiners(chars) : null;
	for (const [i, ch] of chars.entries()) {
		if (joiners?.has(i)) {
			out += ch;
			continue;
		}
		if (/\p{M}/u.test(ch)) {
			marks++;
			if (marks <= MAX_MARKS && !INVISIBLE.test(ch)) out += ch;
			continue;
		}
		marks = 0;
		if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(ch) || /\s/u.test(ch)) out += " ";
		else if (!INVISIBLE.test(ch)) out += ch;
	}
	return out.replace(/ +/g, " ").trim();
}

/** A character written out, for text where dropping it would hide what is there. */
const writtenOut = (ch: string): string =>
	`⟨U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟩`;

/**
 * A file name to be shown between quotation marks, by its exact characters:
 * nothing is normalised or dropped, so two names never look alike by it. Every
 * unseen or reordering character, every space but the plain one, every mark
 * that could close the frame (the `⟨ ⟩` of these escapes among them) and any
 * flood of combining marks is written out as `⟨U+XXXX⟩`.
 */
export function showName(name: string): string {
	let out = "";
	let marks = 0;
	for (const ch of name) {
		marks = /\p{M}/u.test(ch) ? marks + 1 : 0;
		const hidden =
			INVISIBLE.test(ch) ||
			marks > MAX_MARKS ||
			(ch !== " " && /\s/u.test(ch)) ||
			NAMED_QUOTES.has(ch) ||
			quoteLike(ch);
		out += hidden ? writtenOut(ch) : ch;
	}
	return out;
}

/** A stretch of exact text: `hidden` ones are a character written out. */
interface RawPart {
	text: string;
	hidden: boolean;
}

/**
 * Text that has to be read exactly (a line of a file, what a command printed,
 * what an agent reported): nothing is normalised or dropped. Every unseen or
 * reordering character, every space but the plain one, and any flood of
 * combining marks is written out as `⟨U+XXXX⟩`, in a part of its own so a
 * screen can set it apart from the same letters typed into the text. Tabs and
 * line breaks stay. Passing the result through again changes nothing.
 */
export function rawParts(text: string): RawPart[] {
	// Nearly every line of code: nothing in it to look for.
	if (/^[\x20-\x7e\t\n]+$/.test(text)) return [{ text, hidden: false }];
	const parts: RawPart[] = [];
	let plain = "";
	let marks = 0;
	for (const ch of text) {
		marks = /\p{M}/u.test(ch) ? marks + 1 : 0;
		const hidden =
			ch !== " " &&
			ch !== "\t" &&
			ch !== "\n" &&
			(INVISIBLE.test(ch) || marks > MAX_MARKS || /\s/u.test(ch));
		if (!hidden) {
			plain += ch;
			continue;
		}
		if (plain) parts.push({ text: plain, hidden: false });
		plain = "";
		parts.push({ text: writtenOut(ch), hidden: true });
	}
	if (plain) parts.push({ text: plain, hidden: false });
	return parts;
}

/** `rawParts` as one string, for where nothing can be set apart. */
export const showRaw = (text: string): string =>
	rawParts(text)
		.map((part) => part.text)
		.join("");

/** The first `n` code points of `text`: never half of a surrogate pair, never half of an emoji's code points counted as two. */
export function sliceCodePoints(text: string, n: number): string {
	return Array.from(text).slice(0, Math.max(0, n)).join("");
}

/**
 * One line of data for inside quotation marks or a heading: no quote marks,
 * no angle brackets, no invisible or control characters, whitespace collapsed,
 * cut to `max`. Empty when nothing is left.
 */
export function sanitizeData(raw: unknown, max: number): string {
	return dataLine(raw, max, false);
}

/** `sanitizeData` for a desk's name inside quotation marks, keeping what `sanitizeName` keeps. A name is the host's own record, so no claim is marked. */
export function quoteName(raw: unknown, max: number): string {
	return dataLine(raw, max, true);
}

function dataLine(raw: unknown, max: number, name: boolean): string {
	if (typeof raw !== "string") return "";
	let out = "";
	let marks = 0;
	const chars = Array.from(normalise(raw));
	const joiners = name ? visibleJoiners(chars) : null;
	for (const [i, ch] of chars.entries()) {
		if (joiners?.has(i)) {
			out += ch;
			continue;
		}
		if (/\p{M}/u.test(ch)) {
			marks++;
			if (marks > MAX_MARKS || INVISIBLE.test(ch)) continue;
			out += ch;
			continue;
		}
		marks = 0;
		if (INVISIBLE.test(ch)) {
			// Control characters and line breaks are a gap between words; the rest vanish.
			if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(ch)) out += " ";
			continue;
		}
		if (/\s/u.test(ch)) out += " ";
		else if (NAMED_QUOTES.has(ch) || quoteLike(ch)) {
			if (APOSTROPHE.test(ch)) out += "\u2019";
		} else if (APOSTROPHE.test(ch)) out += "\u2019";
		else out += ch;
	}
	return cap(lonelyApostrophes(out).replace(/ +/g, " ").trim(), max);
}

/**
 * An apostrophe stays only between two letters or digits ("don't"). Any other,
 * and every run of them, is dropped: two of them side by side read as a
 * closing quotation mark, and a lone one at a word's edge can too.
 */
function lonelyApostrophes(
	text: string,
	/** The characters on either side, when `text` is cut from a longer line. */
	before?: string,
	after?: string,
): string {
	const chars = Array.from(text);
	const wordy = (c: string | undefined) =>
		c !== undefined && /[\p{L}\p{N}]/u.test(c);
	return chars
		.filter(
			(c, i) =>
				c !== "\u2019" ||
				(wordy(i === 0 ? before : chars[i - 1]) &&
					wordy(i === chars.length - 1 ? after : chars[i + 1])),
		)
		.join("");
}

/**
 * Several lines of data for a quotation block: invisible and control
 * characters are gone, tabs become spaces, line breaks stay (at most one blank
 * line in a row), cut to `max`. Quote marks stay: the block has its own frame.
 */
export function sanitizeBlock(raw: unknown, max: number): string {
	if (typeof raw !== "string") return "";
	let out = "";
	let marks = 0;
	for (const ch of normalise(raw)) {
		if (/\p{M}/u.test(ch)) {
			marks++;
			if (marks <= MAX_MARKS && !INVISIBLE.test(ch)) out += ch;
			continue;
		}
		marks = 0;
		if (ch === "\n" || ch === "\u2028" || ch === "\u2029") out += "\n";
		else if (ch === "\t") out += " ";
		else if (INVISIBLE.test(ch)) continue;
		else out += ch;
	}
	return cap(
		out
			.split("\n")
			.map((l) => l.replace(/ +$/g, ""))
			.join("\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim(),
		max,
	);
}

export type DataSource = "agent" | "repo" | "lead" | "host";
const AUTHOR = { agent: "agent", repo: "records", lead: "brain" } as const;

/** Mark every strong word the text asserts with no host record. A host-written line is not a claim to check. */
function guarded(text: string, source: DataSource): string {
	if (source === "host") return text;
	return guardText(text, HostEvidence.empty(), {
		author: AUTHOR[source],
		subject: null,
	}).text;
}

/**
 * Data fit to sit inside quotation marks in a lead sentence or heading: the
 * sanitised line, claim-guarded for its source, and still within `max` once the
 * guard's marks are in. Empty when nothing is left.
 */
export function quoteData(
	raw: unknown,
	max: number,
	source: DataSource = "agent",
): string {
	return fitGuarded(sanitizeData(raw, max), max, (t) => guarded(t, source));
}

/** The start of any of the claim guard's marks, cut off before its end. */
const HALF_MARK = (() => {
	const marks = ["brain's claim", "agent says", "claimed"].map(
		(who) => `(${who}, no host record)`,
	);
	const starts = new Set(
		marks.flatMap((m) =>
			Array.from({ length: m.length - 2 }, (_, i) => m.slice(0, i + 2)),
		),
	);
	return (text: string): boolean => {
		const open = text.lastIndexOf("(");
		// The screen draws the mark's apostrophe as its one plain apostrophe.
		return open >= 0 && starts.has(text.slice(open).replace(/’/g, "'"));
	};
})();

/**
 * Text the claim guard has already marked, cut to at most `max` code points
 * with an ellipsis. A cut made after the guard can take a mark away from its
 * strong word, or leave half a mark, so this one falls back, a word at a time,
 * to where neither happens: where the guard finds nothing left to mark. It
 * never adds a mark; it only ends the text sooner.
 */
export function capGuarded(text: string, max: number): string {
	const points = Array.from(text);
	if (points.length <= max) return text;
	let head = points.slice(0, Math.max(0, max - 1)).join("");
	while (head) {
		head = head.trimEnd();
		const out = `${head}${ELLIPSIS}`;
		const again = guarded(out, "lead");
		if (again === out && !HALF_MARK(head)) return out;
		// The first place the guard would write is just after a word that lost its mark.
		let from = 0;
		while (from < head.length && again[from] === head[from]) from++;
		const before = head.slice(0, Math.max(0, Math.min(from, head.length) - 1));
		const space = before.lastIndexOf(" ");
		const next = space < 0 ? "" : before.slice(0, space);
		head = next.length < head.length ? next : "";
	}
	return max > 0 ? ELLIPSIS : "";
}

/**
 * Run `guard` over a sanitised line and keep the result within `max`. The
 * guard only ever adds marks after strong words, so when it makes the line too
 * long the author's words are shortened (with an ellipsis) and the guard runs
 * again: the cap holds, and no strong word is left without its mark. The
 * longest start of the line that fits is kept: a cut takes a mark away with its
 * word, so cutting by the whole overflow would throw most of the line away.
 */
export function fitGuarded(
	line: string,
	max: number,
	rawGuard: (text: string) => string,
): string {
	// The guard puts its mark after a strong word: an apostrophe that sat between two letters may now sit after ")", so the apostrophe rule runs again on its result.
	const guard = (t: string) => lonelyApostrophes(rawGuard(t));
	if (!line) return "";
	const whole = guard(line);
	if (Array.from(whole).length <= max) return whole;
	const points = Array.from(line);
	let best = "";
	let low = 1;
	let high = Math.min(points.length - 1, max);
	while (low <= high) {
		const mid = (low + high) >> 1;
		let text = sanitizeData(points.slice(0, mid).join(""), max);
		if (text && !text.endsWith(ELLIPSIS)) text = `${text}${ELLIPSIS}`;
		const out = text ? guard(text) : "";
		if (Array.from(out).length <= max) {
			if (out) best = out;
			low = mid + 1;
		} else high = mid - 1;
	}
	return best || capGuarded(whole, max);
}

/**
 * One run of a longer text (a phrase inside an answer): the same characters
 * are gone as in `sanitizeBlock`, but nothing is trimmed or collapsed, so the
 * runs put end to end read as the text they were cut from. Line breaks stay,
 * tabs are spaces. Not capped here: the caller counts across runs.
 */
export function sanitizeRun(raw: unknown): string {
	if (typeof raw !== "string") return "";
	let out = "";
	let marks = 0;
	for (const ch of normalise(raw)) {
		if (/\p{M}/u.test(ch)) {
			marks++;
			if (marks <= MAX_MARKS && !INVISIBLE.test(ch)) out += ch;
			continue;
		}
		marks = 0;
		if (ch === "\n" || ch === " " || ch === " ") out += "\n";
		else if (ch === "\t") out += " ";
		else if (INVISIBLE.test(ch)) continue;
		else out += ch;
	}
	return out;
}

/**
 * A run of text that is drawn in the lead's own voice but was written by a
 * model (a chat answer, or a stretch of one): everything `sanitizeRun` removes,
 * and every quote-like glyph too, so nothing in it can look as if it closes a
 * frame the host drew around a title. Line breaks stay. `before` and `after`
 * are the neighbouring runs, so an apostrophe at a cut ("the card" + "'s") is
 * judged by the word it sits in.
 */
export function neutralizeRun(
	raw: unknown,
	before: unknown = "",
	after: unknown = "",
): string {
	let out = "";
	for (const ch of sanitizeRun(raw)) {
		if (APOSTROPHE.test(ch)) out += "’";
		else if (!NAMED_QUOTES.has(ch) && !quoteLike(ch)) out += ch;
	}
	return lonelyApostrophes(
		out,
		Array.from(sanitizeRun(before)).at(-1),
		Array.from(sanitizeRun(after))[0],
	);
}

/** A block of data for a quotation, claim-guarded for its source. */
export function quoteBlock(
	raw: unknown,
	max: number,
	source: DataSource = "agent",
): string {
	const text = sanitizeBlock(raw, max);
	return text ? guarded(text, source) : "";
}
