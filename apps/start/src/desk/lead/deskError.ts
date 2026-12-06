import { isPlainSentence } from "@mfw/daemon/lead/plain-errors";

/**
 * What the owner reads when anything on the desk fails: one plain sentence, in
 * the host's words, chosen by the failure's transport code. A message that came
 * back from the server is shown only if it is one of the exact sentences the
 * host itself wrote for the purpose (`plain-errors.ts`); its fix text, its ids
 * and anything it echoes are never shown. Every action on the desk (the note's
 * answers, the lead's menu, the dispatch switch) reports its failure through
 * this, in place, and opts out of the app's red toast (`meta.toast = false`),
 * which prints the server's message and `Fix:` text as they come.
 */

/** What the owner reads when an answer did not go through. No id, no code, no stack. */
export const REFRESHED = "That already changed. I\u2019ve refreshed the note.";
export const COULD_NOT =
	"I couldn\u2019t finish that. I\u2019ve refreshed the note so you can see where it stands.";
export const ANSWER_NOT_PICKED_UP =
	"I saved your answer, but the agent could not pick it up again. I\u2019ve refreshed the note.";
export const NO_DAEMON =
	"I can\u2019t reach the daemon right now. You can answer when we\u2019re back online.";

/** The same two sentences for an action that is not about a note (the lead's menu, the dispatch switch). */
export const ALREADY_CHANGED = "That already changed. Look again in a moment.";
export const COULD_NOT_DESK =
	"I couldn\u2019t finish that. Give it a moment and look again.";

/**
 * One plain sentence for any failure of an answer. The kind of failure comes
 * from the transport code, never from the words. A server message is shown
 * only when it is, character for character, one of the sentences the host wrote
 * for the purpose (`PLAIN_SENTENCES`); everything else it says is ignored.
 */
export function noteError(error: unknown): string {
	const e = error as { message?: unknown; data?: { code?: unknown } } | null;
	const code = typeof e?.data?.code === "string" ? e.data.code : null;
	const message = typeof e?.message === "string" ? e.message : "";
	if (
		/failed to fetch|networkerror|load failed|network request failed/i.test(
			message,
		)
	)
		return NO_DAEMON;
	switch (code) {
		case "NOT_FOUND":
		case "CONFLICT":
		case "PRECONDITION_FAILED":
			// Only a sentence the host itself wrote for this (`PLAIN.branchMoved`, say) is shown; anything else is the generic line.
			return isPlainSentence(message) ? message : REFRESHED;
		case "BAD_REQUEST":
		case "SERVICE_UNAVAILABLE":
			return isPlainSentence(message) ? message : COULD_NOT;
		case "UNAUTHORIZED":
		case "FORBIDDEN":
			return "You\u2019re signed out, or this isn\u2019t allowed from here. Sign in again and try once more.";
		case "TOO_MANY_REQUESTS":
			return "Give me a moment, then try again.";
		default:
			return COULD_NOT;
	}
}

/** `noteError` for an action that is not about a note: the same rules, without the words about "the note". */
export function deskError(error: unknown): string {
	const said = noteError(error);
	return said === REFRESHED
		? ALREADY_CHANGED
		: said === COULD_NOT
			? COULD_NOT_DESK
			: said;
}

/** The lead's own sentence when questions come faster than it can answer (the server allows six a minute). */
export const RATE_LIMITED = "Give me a moment, I’m still on your last few.";
export const NOT_SENT_OFFLINE =
	"I can’t reach the daemon right now, so that wasn’t sent. Your words are still in the box.";
export const NOT_TAKEN_ON =
	"I can’t take that on right now: no lead is running on this desk.";
export const OFFER_GONE = "That offer is gone, so I left it alone.";

/**
 * One plain sentence for a failure of the input (a question sent, an offer
 * taken). Chosen by the transport code and nothing the server said: its
 * message, its ids and anything it echoes are never shown. The owner's words
 * stay in the box (the caller does not clear them on failure).
 */
export function talkError(
	error: unknown,
	doing: "ask" | "offer" = "ask",
): string {
	const e = error as { message?: unknown; data?: { code?: unknown } } | null;
	const code = typeof e?.data?.code === "string" ? e.data.code : null;
	const message = typeof e?.message === "string" ? e.message : "";
	if (
		/failed to fetch|networkerror|load failed|network request failed/i.test(
			message,
		)
	)
		return doing === "ask" ? NOT_SENT_OFFLINE : NO_DAEMON;
	switch (code) {
		case "SERVICE_UNAVAILABLE":
			return isPlainSentence(message) ? message : COULD_NOT_DESK;
		case "TOO_MANY_REQUESTS":
			return RATE_LIMITED;
		case "BAD_REQUEST":
			return "I couldn’t take that as it is. Shorten it a little and send it again.";
		case "CONFLICT":
			return doing === "ask"
				? "I already have a question with that key. Change the words a little and send again."
				: ALREADY_CHANGED;
		case "PRECONDITION_FAILED":
			return doing === "offer" ? NOT_TAKEN_ON : COULD_NOT_DESK;
		case "NOT_FOUND":
			return doing === "offer" ? OFFER_GONE : COULD_NOT_DESK;
		case "UNAUTHORIZED":
		case "FORBIDDEN":
			return "You’re signed out, or this isn’t allowed from here. Sign in again and try once more.";
		default:
			return COULD_NOT_DESK;
	}
}
