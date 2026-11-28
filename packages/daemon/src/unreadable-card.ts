import { PLAIN } from "./lead/plain-errors.ts";

/**
 * A card that is there and cannot be read: it does not parse, a field of it is
 * not valid, or its file cannot be opened. Whoever asks about it learns that,
 * never that it is gone or that it asks for nothing. `reason` is for the log;
 * the message is the sentence the owner reads.
 */
export class UnreadableCardError extends Error {
	constructor(
		readonly id: string,
		readonly reason: string,
	) {
		super(PLAIN.cardUnreadable);
		this.name = "UnreadableCardError";
	}
}
