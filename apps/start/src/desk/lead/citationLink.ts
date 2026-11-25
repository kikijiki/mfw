import { quoteData } from "@mfw/daemon/lead/quote-data";
import type { Screen } from "../shell/screen";
import type { ChatCitationView } from "./chatRows";

/**
 * Where a citation in an answer leads: a screen of the desk, never a URL built
 * here (the shell's `hrefOf` encodes every id). The label is what the link
 * says; an id is shown only after it has gone through the shared sanitizer, so
 * a stray character in one can neither break the line nor pose as the lead.
 * A citation that cannot be a link (a decision id that is not a number) is
 * plain text.
 */
export function citationLink(c: ChatCitationView): {
	screen: Screen | null;
	label: string;
} {
	const shown = quoteData(c.id, 24, "host");
	switch (c.kind) {
		case "task":
			return { screen: { kind: "task", id: c.id }, label: shown };
		case "run":
			return {
				screen: { kind: "run", id: c.id },
				label: `run ${quoteData(c.id.slice(-6), 6, "host")}`,
			};
		case "decision": {
			const n = Number(c.id);
			return {
				screen: Number.isSafeInteger(n) ? { kind: "decision", id: n } : null,
				label: `decision ${shown}`,
			};
		}
		case "view":
			switch (c.id) {
				case "capacity":
					return {
						screen: { kind: "capacity", tab: "overview" },
						label: "capacity",
					};
				case "decisions":
					return { screen: { kind: "notebook" }, label: "decisions" };
				case "runs":
					return { screen: { kind: "plan" }, label: "runs" };
				case "needs_you":
					return { screen: { kind: "plan" }, label: "needs you" };
				default:
					return { screen: { kind: "plan" }, label: shown };
			}
	}
}
