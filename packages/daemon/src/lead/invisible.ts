/**
 * The one set of unseen characters, for the shared sanitizer (`quote-data.ts`)
 * and for the claim guard that reads text before and after it (`claims.ts`).
 * Client-safe, and imports nothing.
 */

/*
 * Every character that changes how text is drawn, read or ordered, or that is
 * not a character at all: format (Cf: bidi, zero-width, joiners, the byte-order
 * mark, interlinear marks, TAG characters), control (Cc), surrogate (Cs),
 * private use (Co), unassigned (Cn), the line and paragraph separators, and
 * the variation selectors.
 */
export const INVISIBLE =
	/\p{Cf}|\p{Cc}|\p{Cs}|\p{Co}|\p{Cn}|\p{Zl}|\p{Zp}|\p{Variation_Selector}|\p{Default_Ignorable_Code_Point}|\u034F|[\u2800\u3164\u115F\u1160\uFFA0\u17B4\u17B5\u180E\u2065]/u;

const PICTURE = /^\p{Extended_Pictographic}$/u;
const SKIN_TONE = /^\p{Emoji_Modifier}$/u;
const ZWNJ = "\u200c";
const ZWJ = "\u200d";
const VS16 = "\ufe0f";
const KEYCAP = "\u20e3";
const BLACK_FLAG = "\u{1f3f4}";

/** The three subdivision flags there are: England, Scotland, Wales. Any other run of tag characters is text nobody sees. */
const FLAG_TAGS = ["gbeng", "gbsct", "gbwls"].map((region) => [
	...Array.from(region, (c) =>
		String.fromCodePoint(0xe0000 + (c.codePointAt(0) ?? 0)),
	),
	"\u{e007f}",
]);

/** The scripts that are written with the zero-width non-joiner: Persian and its neighbours, and the Indic ones. */
const NON_JOINING = [
	"Arabic",
	"Syriac",
	"Devanagari",
	"Bengali",
	"Gurmukhi",
	"Gujarati",
	"Oriya",
	"Tamil",
	"Telugu",
	"Kannada",
	"Malayalam",
].map((s) => new RegExp(`^(?=\\p{L})\\p{Script=${s}}$`, "u"));

const picture = (c: string | undefined): boolean =>
	c !== undefined && PICTURE.test(c) && !INVISIBLE.test(c);

const EMOJI_BY_DEFAULT = /^\p{Emoji_Presentation}$/u;

/** The most pictures one joined emoji is made of; the longest in use have four. */
const MAX_JOINED = 8;

/**
 * Is there a picture at `at` that is drawn as an emoji? By default, or because
 * the selector or a skin tone follows it. The copyright and registered signs are
 * pictures too, but drawn as text, and a joiner between two of those shows nothing.
 */
const emojiAt = (chars: readonly string[], at: number): boolean => {
	const c = chars[at];
	if (c === undefined || !picture(c)) return false;
	const next = chars[at + 1];
	return (
		EMOJI_BY_DEFAULT.test(c) ||
		next === VS16 ||
		(next !== undefined && SKIN_TONE.test(next))
	);
};

/**
 * The zero-width joiners that make one emoji of two: an emoji on both sides, in
 * a sequence of at most {@link MAX_JOINED}. A longer one joins nothing anybody
 * draws, so none of its joiners counts.
 */
function emojiJoiners(chars: readonly string[]): number[] {
	const out: number[] = [];
	let chain: number[] = [];
	const close = () => {
		if (chain.length < MAX_JOINED) out.push(...chain);
		chain = [];
	};
	chars.forEach((c, i) => {
		if (c !== ZWJ) return;
		const before = chars[i - 1];
		const worn =
			before !== undefined && (before === VS16 || SKIN_TONE.test(before));
		const left = worn ? i - 2 : i - 1;
		if (!emojiAt(chars, left) || !emojiAt(chars, i + 1)) return;
		// The same sequence only where this one's left emoji follows the last joiner.
		const last = chain.at(-1);
		if (last !== undefined && last + 1 !== left) close();
		chain.push(i);
	});
	close();
	return out;
}

/**
 * Which of these code points are unseen characters doing visible work, and so
 * are part of what is read: a zero-width joiner between two emoji, the emoji
 * variation selector after an emoji or inside a keycap, the tag characters of
 * the three subdivision flags, and a zero-width non-joiner between two letters
 * of one script that uses it. Everywhere else the same characters are unseen.
 */
export function visibleJoiners(chars: readonly string[]): ReadonlySet<number> {
	const out = new Set<number>(emojiJoiners(chars));
	chars.forEach((c, i) => {
		const before = chars[i - 1];
		const after = chars[i + 1];
		if (c === VS16) {
			if (
				picture(before) ||
				(before !== undefined && /^[0-9#*]$/.test(before) && after === KEYCAP)
			)
				out.add(i);
		} else if (c === ZWNJ) {
			let j = i - 1;
			while (/^\p{M}$/u.test(chars[j] ?? "") && !INVISIBLE.test(chars[j] ?? ""))
				j--;
			const left = chars[j] ?? "";
			if (NON_JOINING.some((s) => s.test(left) && s.test(after ?? "")))
				out.add(i);
		} else if (c === BLACK_FLAG) {
			const tags = FLAG_TAGS.find((t) =>
				t.every((tag, k) => chars[i + 1 + k] === tag),
			);
			for (let k = 0; k < (tags?.length ?? 0); k++) out.add(i + 1 + k);
		}
	});
	return out;
}
