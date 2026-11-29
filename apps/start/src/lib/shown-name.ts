/**
 * A desk's name as the older screens show it. The name an app asks the server
 * about is the stored one; what is drawn goes through the shared sanitiser,
 * because a desk attached by an older version may be stored with characters that
 * can't be seen or that turn the text around, and with any length.
 */
import {
	cap,
	quoteName,
	sanitizeName,
	sliceWhole,
} from "@mfw/daemon/lead/quote-data";

const SHOWN_CHARS = 80;

/** The name standing alone, as a label of its own. */
export const shownName = (project: string): string =>
	cap(sanitizeName(project), SHOWN_CHARS) || "unnamed";

/** The name inside a sentence of mfw's: in quotation marks that nothing in it can close. */
export const quotedName = (project: string): string =>
	`“${quoteName(project, SHOWN_CHARS) || "unnamed"}”`;

/** What the owner is asked to type to confirm: the shown name, without the ellipsis a long one would end in. */
export const typedName = (project: string): string =>
	sliceWhole(sanitizeName(project), SHOWN_CHARS).trim() || "unnamed";
