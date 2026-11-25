import { guardText, HostEvidence } from "../claims.ts";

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

/**
 * Every character that changes how text is drawn, read or ordered, or that is
 * not a character at all: format (Cf: bidi, zero-width, joiners, the byte-order
 * mark, interlinear marks, TAG characters), control (Cc), surrogate (Cs),
 * private use (Co), unassigned (Cn), the line and paragraph separators, and
 * the variation selectors.
 */
const INVISIBLE =
	/\p{Cf}|\p{Cc}|\p{Cs}|\p{Co}|\p{Cn}|\p{Zl}|\p{Zp}|\p{Variation_Selector}|\p{Default_Ignorable_Code_Point}|\u034F|[\u2800\u3164\u115F\u1160\uFFA0\u17B4\u17B5\u180E\u2065]/u;

/** At most this many combining marks follow one base character: more is a flood that smears the line. */
export const MAX_MARKS = 2;

/** NFKC first, so fullwidth and compatibility forms are what they look like before anything is checked. */
export const normalise = (text: string): string =>
	// Our own ellipsis is kept as it is: NFKC would spell it as three dots and the cap would then add another.
	text
		.split("\u2026")
		.map((part) => part.normalize("NFKC"))
		.join("\u2026");

export const ELLIPSIS = "…";

/** Cut to at most `max` code points, ending in an ellipsis when something was removed. */
export function cap(text: string, max: number): string {
	const points = Array.from(text);
	if (points.length <= max) return text;
	return `${points
		.slice(0, Math.max(0, max - 1))
		.join("")
		.trimEnd()}${ELLIPSIS}`;
}

/**
 * A one-line label drawn on its own (a node of the plan, a run's label): no
 * invisible, bidi or control character, whitespace collapsed. Quote marks stay,
 * because nothing wraps this in a quotation of the lead's. Not capped here.
 */
export function sanitizeLabel(raw: unknown): string {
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
		if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(ch) || /\s/u.test(ch)) out += " ";
		else if (!INVISIBLE.test(ch)) out += ch;
	}
	return out.replace(/ +/g, " ").trim();
}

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
	if (typeof raw !== "string") return "";
	let out = "";
	let marks = 0;
	for (const ch of normalise(raw)) {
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
function lonelyApostrophes(text: string): string {
	const chars = Array.from(text);
	const wordy = (c: string | undefined) =>
		c !== undefined && /[\p{L}\p{N}]/u.test(c);
	return chars
		.filter(
			(c, i) => c !== "\u2019" || (wordy(chars[i - 1]) && wordy(chars[i + 1])),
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

/**
 * Run `guard` over a sanitised line and keep the result within `max`. The
 * guard only ever adds marks after strong words, so when it makes the line too
 * long the author's words are shortened (with an ellipsis) and the guard runs
 * again: the cap holds, and no strong word is left without its mark.
 */
export function fitGuarded(
	line: string,
	max: number,
	rawGuard: (text: string) => string,
): string {
	// The guard puts its mark after a strong word: an apostrophe that sat between two letters may now sit after ")", so the apostrophe rule runs again on its result.
	const guard = (t: string) => lonelyApostrophes(rawGuard(t));
	let text = line;
	for (let i = 0; i < 8 && text; i++) {
		const out = guard(text);
		const over = Array.from(out).length - max;
		if (over <= 0) return out;
		const kept = Array.from(text).length - over - 1;
		text = sanitizeData(
			Array.from(text).slice(0, Math.max(0, kept)).join(""),
			max,
		);
		if (text && !text.endsWith(ELLIPSIS)) text = `${text}${ELLIPSIS}`;
	}
	return text ? cap(guard(text), max) : "";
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
