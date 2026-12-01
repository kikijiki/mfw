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

/** What `read` answers of a task, as a pick or a decision is judged by it:
 *  "unknown" while its card cannot be read. */
export async function orUnreadable<T>(
	read: Promise<T>,
): Promise<T | "unknown"> {
	try {
		return await read;
	} catch (e) {
		if (!(e instanceof UnreadableCardError)) throw e;
		return "unknown";
	}
}
