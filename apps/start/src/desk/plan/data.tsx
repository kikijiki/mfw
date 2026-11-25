import { quoteData } from "@mfw/daemon/lead/quote-data";
import type { ReactNode } from "react";

/**
 * Words someone else wrote (a card's title, an agent's label, an epic's name)
 * are DATA. On this screen they reach a visible string, a label or a sentence
 * only through the shared sanitizer, `quoteData` (the same code the lead's own
 * templates use): no quote mark that could close a quotation and let the text
 * speak in the lead's voice, no bidi, zero-width, tag or control character, a
 * code-point cap, and every strong status word it claims without a host record
 * marked. `lead.plan` already strips and caps what it sends; this runs again
 * at the print site, because the plan may come from other places later.
 *
 * In a sentence the data is always inside real quotation marks (`said`), which
 * a screen reader pauses at, and on screen it is drawn in a quote frame
 * (`Framed`), never as part of the lead's own words.
 */

/** Longest a title is kept: a card's name, a group's name, a goal. */
export const TITLE_MAX = 100;
/** Longest an agent's label or model is kept. */
export const LABEL_MAX = 40;
/** What stands in for a title with nothing visible left in it. Host-written. */
export const UNTITLED = "(untitled)";

/** A title or name, fit to draw: sanitised, capped, claim-marked; the stand-in word when nothing is left. */
export function dataTitle(raw: unknown, max: number = TITLE_MAX): string {
	return quoteData(raw, max, "agent") || UNTITLED;
}

/** A short piece of data (an agent's label, a model): empty when nothing is left, so a caller can leave it out. */
export function dataLabel(raw: unknown, max: number = LABEL_MAX): string {
	return quoteData(raw, max, "agent");
}

/** Data inside real quotation marks, for a sentence. The marks are the only ones in it: the data has none. */
export function said(raw: unknown, max: number = TITLE_MAX): string {
	return `“${dataTitle(raw, max)}”`;
}

/** A list of data in a sentence: each inside its own quotation marks. */
export function saidList(
	items: readonly unknown[],
	max: number = TITLE_MAX,
): string {
	return items.map((i) => said(i, max)).join(", ");
}

/**
 * A sentence that holds quoted data, drawn with each quotation in a frame
 * (`<q>`, in the quote style) so the data is never read as the lead speaking.
 * The sentence comes from `said`: its data cannot contain a quotation mark, so
 * splitting on the marks finds exactly the data.
 */
export function Framed({ text }: { text: string }): ReactNode {
	const parts = text.split(/“([^“”]*)”/);
	return parts.map((part, i) =>
		i % 2 === 1 ? (
			// biome-ignore lint/suspicious/noArrayIndexKey: a fixed sentence, split once
			<q key={i} className="dk-said">
				{part}
			</q>
		) : (
			part
		),
	);
}
