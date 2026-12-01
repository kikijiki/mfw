import {
	FRAMED_ERRORS,
	type RefusalFacts,
	refusalValues,
	SAID_MAX,
} from "@mfw/board-core";
import { quoteData } from "./lead/quote-data.ts";

/** The longest quote of a path or a name a screen is given. */
const QUOTE_MAX = 240;

/**
 * What a path refusal, or an error about board.yaml, is about, as a screen may
 * show it. The error's message is mfw's own fixed sentence; these are the
 * values a repository chose, each through the shared sanitizer (no quote mark,
 * nothing unseen, strong words marked), to be set inside quotation marks under
 * its fixed label.
 */
export interface RefusalView {
	quotes: { label: string; text: string }[];
}

export function refusalView(error: unknown): RefusalView | null {
	const e = error as { code?: unknown; facts?: RefusalFacts } | null;
	if (!FRAMED_ERRORS.has(e?.code) || !e?.facts) return null;
	return {
		quotes: refusalValues(e.facts).map(([label, value]) => ({
			label,
			text: quoteData(
				value,
				label === "it says" ? SAID_MAX : QUOTE_MAX,
				"repo",
			),
		})),
	};
}
