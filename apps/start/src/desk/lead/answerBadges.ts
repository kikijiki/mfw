import type { ChatAnswerView } from "./chatRows";

export interface AnswerBadge {
	label: string;
	tone: "neutral" | "accent" | "ok" | "warn";
	/** One more sentence, shown in the tip. */
	tip: string;
}

/** What kind of answer this is, so the lead's own reading never reads as a record. */
export function answerBadges(a: ChatAnswerView): AnswerBadge[] {
	const out: AnswerBadge[] = [
		a.source === "brain"
			? {
					label: "my words",
					tone: "accent",
					tip: "The lead's own reading, not a host record.",
				}
			: {
					label: "from the records",
					tone: "neutral",
					tip: "Read straight from the database, with no model involved.",
				},
	];
	if (!a.grounded) {
		out.push({
			label: "unverified: no record",
			tone: "warn",
			tip: "No record backs this answer.",
		});
	}
	if (a.unbackedClaims) {
		out.push({
			label: `${a.unbackedClaims} unbacked claim${a.unbackedClaims === 1 ? "" : "s"}`,
			tone: "warn",
			tip: "Marked in the text: no host record backs these words.",
		});
	}
	if (a.provenance.includes("agent") || a.provenance.includes("external")) {
		out.push({
			label: "drew on agent text",
			tone: "warn",
			tip: "This answer read text written by agents or outside sources.",
		});
	}
	return out;
}
