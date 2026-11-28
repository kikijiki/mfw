import { sanitizeData } from "@mfw/daemon/lead/quote-data";
import type { ZodError } from "zod";

/**
 * What a failed validation says to a person: which field and what is wrong with
 * it, in one line. A schema error's own message is its issue list as JSON; the
 * structured form stays in `data.zodError` for a form to read.
 *
 * Field names can be a caller's own record keys, so both halves are cleaned.
 */
export function invalidInputSentence(error: ZodError): string {
	const parts = error.issues.slice(0, MAX_ISSUES).map((issue) => {
		const at = sanitizeData(issue.path.map(String).join("."), MAX_PART);
		const what = sanitizeData(issue.message, MAX_PART);
		return at ? `${at}: ${what}` : what;
	});
	const more = error.issues.length - parts.length;
	return `Not accepted: ${parts.join("; ")}${more > 0 ? ` (and ${more} more)` : ""}.`;
}

const MAX_ISSUES = 3;
const MAX_PART = 160;
