import type { Glance } from "@mfw/daemon/lead/types";

/**
 * The quick replies under the thread: at most three, chosen by rule from what
 * the glance already counts, never from model text. Each is a question the
 * records can answer on their own (the fallback answerer knows these topics),
 * so a tap is honest even when the lead cannot think. A tap sends it through
 * `chatAsk` like anything typed.
 */
export interface QuickReply {
	id: string;
	label: string;
	/** What is sent. The same words as the label: nothing is hidden behind a chip. */
	text: string;
}

export interface QuickState {
	/** The daemon cannot be heard: nothing can be sent. */
	offline: boolean;
	/** A question is still being answered. */
	pending: boolean;
	/** An answer's offer is open: its own two buttons are the replies. */
	offerOpen: boolean;
	/** A note is on the desk. */
	hasNote: boolean;
	/** From `lead.glance`; null until it arrives. */
	counts: Glance["counts"] | null;
}

const ASK = (id: string, text: string): QuickReply => ({
	id,
	label: text,
	text,
});

export const MAX_QUICK = 3;

export function quickReplies(state: QuickState): QuickReply[] {
	if (state.offline || state.pending || state.offerOpen || !state.counts)
		return [];
	const { counts } = state;
	const out: QuickReply[] = [];
	if (state.hasNote || counts.needsYou > 0 || counts.heldBack > 0)
		out.push(ASK("needs", "What needs me?"));
	if (counts.failedSince > 0) out.push(ASK("failed", "What failed recently?"));
	if (counts.working > 0) out.push(ASK("running", "What is running?"));
	if (counts.landedSince > 0) out.push(ASK("today", "What did you do today?"));
	// A desk with nothing to point at still has the money question, which is always answerable.
	if (out.length === 0 && counts.working === 0)
		out.push(ASK("spend", "How much did we spend?"));
	return out.slice(0, MAX_QUICK);
}
