/**
 * A line mfw writes itself over its own records ("Merged into main …",
 * "approval needed: …") is not a claim to check: marking it would tell you mfw
 * does not believe its own record. What it CARRIES (a branch, a label, paths)
 * is someone else's, and is guarded where it stands.
 */

/** Present on a field that is a host template: the pieces of data inside it, in order. Empty for none. */
export interface HostTemplate {
	title?: readonly string[];
	detail?: readonly string[];
}

/** Where a piece starts that a length cap cut off at the end of the text, or -1. */
function cutStart(text: string, piece: string, from: number): number {
	if (!text.endsWith("…")) return -1;
	for (let i = from; i < text.length - 1; i++)
		if (piece.startsWith(text.slice(i, -1).trimEnd())) return i;
	return -1;
}

/**
 * `text` with only its data guarded. `shape` is what the screen does to the
 * text first (sanitising, a cap), done to each piece too. A piece that cannot
 * be found again means the template is not what it says: the whole text is
 * then guarded.
 */
export function guardHostText(
	text: string,
	data: readonly string[] | undefined,
	guard: (text: string) => string,
	shape: (text: string) => string = (t) => t,
): string {
	if (!data) return guard(text);
	let out = "";
	let at = 0;
	for (const piece of data) {
		const shaped = shape(piece);
		if (!shaped) continue;
		const found = text.indexOf(shaped, at);
		if (found < 0) {
			const cut = cutStart(text, shaped, at);
			if (cut < 0) return guard(text);
			return out + text.slice(at, cut) + guard(text.slice(cut));
		}
		out += text.slice(at, found) + guard(shaped);
		at = found + shaped.length;
	}
	return out + text.slice(at);
}
