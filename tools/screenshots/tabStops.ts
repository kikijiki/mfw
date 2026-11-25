/**
 * The pure half of the Tab-stop check (`tabs-*` sections of the screenshots
 * run): what the lead's line makes of the keyboard. The browser half presses
 * Tab in headless Chrome (focus emulation on) and reports what had focus.
 *
 * The rule: ONE Tab stop per claim phrase that opens something (its tip), and
 * none for plain text, a label or punctuation. A stop must be a claim with
 * words of its own, with no space, stop or quote mark clinging to its edge.
 */

export interface FocusedThing {
	/** Inside the lead's line (`.dk-narr`). */
	inLine: boolean;
	tag: string;
	text: string;
	/** `data-claim`, when it is a claim phrase. */
	claim: string | null;
	/** It is a label (a name inside the line). */
	label: boolean;
}

export interface LineFacts {
	/** Elements the line declares focusable (`.dk-narr [tabindex="0"]`). */
	declared: number;
	/** Claim phrases of any class the line draws. */
	claims: number;
	/** Plain label names the line draws. */
	labels: number;
}

export interface TabStopReport {
	stops: FocusedThing[];
	line: LineFacts;
	problems: string[];
}

const CLAIMS = new Set(["host-observed", "agent-reported", "inference"]);
const HAS_WORDS = /[\p{L}\p{N}]/u;
const EDGE = /^[\s.,;:!?'"‘’“”]|[\s.,;:!?'"‘’“”]$/u;
/** A closing quote is allowed at the end of a phrase that opened one inside it. */
const balancedQuote = (t: string) =>
	(t.match(/“/g)?.length ?? 0) === (t.match(/”/g)?.length ?? 0);

export function checkTabStops(
	trail: readonly FocusedThing[],
	line: LineFacts,
): TabStopReport {
	const stops = trail.filter((t) => t.inLine);
	const problems: string[] = [];
	if (line.claims === 0 && stops.length === 0) return { stops, line, problems };
	if (stops.length !== line.declared)
		problems.push(
			`Tab reached ${stops.length} stop(s) in the line but it declares ${line.declared}`,
		);
	for (const s of stops) {
		const shown = JSON.stringify(s.text);
		if (s.label) problems.push(`a label is a Tab stop: ${shown}`);
		if (s.claim === null || !CLAIMS.has(s.claim))
			problems.push(`a stop that is not a claim phrase: ${shown}`);
		if (!HAS_WORDS.test(s.text))
			problems.push(`a stop with no words (punctuation only): ${shown}`);
		else if (
			EDGE.test(s.text) &&
			!(s.text.endsWith("”") && balancedQuote(s.text))
		)
			problems.push(
				`a stop with a space, stop or quote clinging to its edge: ${shown}`,
			);
	}
	if (new Set(stops.map((s) => s.text)).size !== stops.length)
		problems.push("the same phrase is a stop twice");
	return { stops, line, problems };
}
