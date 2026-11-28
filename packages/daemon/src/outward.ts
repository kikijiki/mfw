import {
	type ClaimSubject,
	type GuardResult,
	guardText,
	type HostEvidence,
} from "./claims.ts";
import {
	type DataSource,
	quoteData,
	sanitizeLabel,
} from "./lead/quote-data.ts";

/**
 * The one builder of text that leaves the machine: a notification (a webhook or
 * a command) and the lead's notices in the inbox, which an MCP client reads.
 * There are two kinds, and no third:
 *
 *  - the LEAD's own words (`pageText`, `introduced`). They always
 *    start with one fixed line saying they were not checked. No list of words
 *    decides it: a reader of a phone must know whose words these are, whatever
 *    they say. Inside, each sentence keeps the claim guard's mark.
 *  - a HOST TEMPLATE (`hostLine`): mfw's own fixed words. Text someone else
 *    wrote (an agent, an error, a trigger) can only be put into one through
 *    `said`, which sanitises it, guards it and puts it in quotation marks.
 *
 * `OutwardText` is the only thing a notifier takes, and only this file makes
 * one. A sink that is handed anything else sends it as the lead's words.
 */

export const UNCHECKED_LINE =
	"From the lead; I have not checked this against my records:";

/** The longest quotation of someone else's words in one message. */
const SAID_MAX = 500;

class Outward {
	readonly #text: string;
	constructor(text: string) {
		this.#text = text;
	}
	static read(value: unknown): string | null {
		return typeof value === "object" && value !== null && #text in value
			? value.#text
			: null;
	}
	toString(): string {
		return this.#text;
	}
	toJSON(): string {
		return this.#text;
	}
}

/** Text that may leave the machine. The class is not exported on purpose. */
export type OutwardText = Outward;

/** Someone else's words, framed, to be put into a host template. */
export function said(raw: unknown, source: DataSource = "agent"): OutwardText {
	const text = quoteData(
		typeof raw === "string" ? raw : String(raw ?? ""),
		SAID_MAX,
		// "host" would skip the guard, and these are never the host's words.
		source === "host" ? "agent" : source,
	);
	return new Outward(`“${text || "nothing readable"}”`);
}

/**
 * mfw's own words, used as a tag: hostLine`trigger ${said(id)} failed`. A value
 * is a number or something this file already made; anything else is framed.
 */
export function hostLine(
	words: TemplateStringsArray,
	...values: readonly (number | OutwardText)[]
): OutwardText {
	let out = words[0] ?? "";
	values.forEach((value, i) => {
		const part =
			typeof value === "number"
				? String(value)
				: (Outward.read(value) ?? said(value).toString());
		out += `${part}${words[i + 1] ?? ""}`;
	});
	return new Outward(out);
}

/** What a sink sends. Text this file did not make is taken as unchecked. */
export function wireText(message: unknown): string {
	return (
		Outward.read(message) ?? `${UNCHECKED_LINE} ${said(message).toString()}`
	);
}

export interface LeadMessage {
	/** Guarded, without the line: `introduced` puts it in front. */
	title: string;
	body: string;
}

export function leadMessage(
	raw: { title: string; body: string },
	evidence: HostEvidence,
	subject: ClaimSubject | null,
): LeadMessage {
	const guard = (text: string): GuardResult =>
		guardText(text, evidence, { author: "brain", subject });
	return {
		title: sanitizeLabel(guard(raw.title).text),
		body: sanitizeLabel(guard(raw.body).text),
	};
}

/** `text`, the lead's, as it is shown or stored away from the chat. */
export const introduced = (text: string): string => `${UNCHECKED_LINE} ${text}`;

/**
 * A lead notice's title without its opening line, ONLY for a place on the desk
 * that quotes a few words of it as the lead's (a headline, the one line of the
 * notes list): the line would use the whole space up. The card, the inbox and
 * everything sent keep it.
 */
export const withoutLine = (text: string): string =>
	text.startsWith(`${UNCHECKED_LINE} `)
		? text.slice(UNCHECKED_LINE.length + 1)
		: text;

/** The page as it is sent. */
export const pageText = (kind: string, message: LeadMessage): OutwardText =>
	new Outward(introduced(`[${kind}] ${message.title}: ${message.body}`));
