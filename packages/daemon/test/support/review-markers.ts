/**
 * What a real reviewer does with the markers in its prompt: copy them into its
 * answer. A fake reviewer goes through here; one that must not (a shortened
 * prompt) does not.
 */

const MARKER = /\[review-marker:[0-9a-f]+\]/g;

/** The markers a prompt carries, in the order it shows them. */
export const markersIn = (prompt: string): string[] => [
	...new Set(prompt.match(MARKER) ?? []),
];

/** A prompt as it was before the markers went in: the lines taken out again. */
export const withoutMarkers = (prompt: string): string =>
	prompt.replace(/\[review-marker:[0-9a-f]+\]\n/g, "");

/**
 * `reply` with the prompt's markers in its JSON, as the last three the prompt
 * shows (a retry's feedback may follow them). A reply that holds no JSON object
 * is returned as it is.
 */
export function echoMarkers(prompt: string, reply: string): string {
	const markers = markersIn(prompt).slice(-3);
	if (markers.length === 0) return reply;
	const fence = /(```(?:json)?\s*\n)([\s\S]*?)(\n```)/.exec(reply);
	const body = fence ? (fence[2] as string) : reply;
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(body.trim()) as Record<string, unknown>;
	} catch {
		return reply;
	}
	if (!parsed || typeof parsed !== "object" || "markers" in parsed) {
		return reply;
	}
	const out = JSON.stringify({ ...parsed, markers });
	return fence
		? reply.replace(fence[0], () => `${fence[1]}${out}${fence[3]}`)
		: out;
}
