/**
 * An approval that names work mfw cannot show, or other work than the owner was
 * shown. The message is one of the host's own sentences. A module of its own,
 * so the merge queue can refuse with it without being handed the review.
 */
export class ChangeNotApprovableError extends Error {
	constructor(sentence: string) {
		super(sentence);
		this.name = "ChangeNotApprovableError";
	}
}
