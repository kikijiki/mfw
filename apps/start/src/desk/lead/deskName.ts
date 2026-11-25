/**
 * The short name a desk wears in the chrome and on the lead's side. mfw keeps
 * no display name for a project, only its attach name (often a slug such as
 * `northwind-site`), so the short form is derived and the full name stays the
 * accessible name:
 *
 *  - the first word of a slug (`northwind-site` becomes `Northwind`), when it
 *    is at least three letters and no other desk starts with the same word;
 *  - otherwise the name as it is. A name that is already one word is kept
 *    (only its first letter is raised when it is all lower-case).
 *
 * Never invents: every output is a piece of the project's own name.
 */
export function deskName(name: string, all: readonly string[] = []): string {
	const first = name.split(/[-_.\s]+/).find((p) => p !== "") ?? name;
	const word = first.length >= 3 ? first : name;
	const lone = (w: string) =>
		all.filter((n) => n !== name && startsWith(n, w)).length === 0;
	const chosen = word === name || lone(word) ? word : name;
	// A whole slug keeps its own spelling; only a single word is capitalised.
	return /^[a-z][^-_.\s]*$/.test(chosen)
		? chosen.charAt(0).toUpperCase() + chosen.slice(1)
		: chosen;
}

function startsWith(name: string, word: string): boolean {
	const first = name.split(/[-_.\s]+/).find((p) => p !== "") ?? name;
	return first.toLowerCase() === word.toLowerCase();
}
