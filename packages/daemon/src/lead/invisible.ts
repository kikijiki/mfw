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
