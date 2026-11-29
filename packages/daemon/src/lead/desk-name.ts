/**
 * The one spelling of a desk's name, used where names are loaded from
 * config.json, where a desk is attached and where an address is matched to a
 * desk: runs of white space (tabs, line breaks and no-break spaces included)
 * are one space, and there is none at either end. A name that differs from
 * another only in its white space is the same name: a space at the end of an
 * address is trimmed on one side of a page load and kept on the other.
 * Client-safe, and imports nothing.
 */
export const deskNameKey = (name: string): string =>
	name.replace(/[\s\u0085]+/gu, " ").trim();

/** Nothing, or only dots: `.` and `..` are steps in a path, so no address can open such a desk. */
export const unopenableName = (name: string): boolean =>
	/^\.*$/.test(deskNameKey(name).normalize("NFKC"));

/**
 * Which of the desks `names` an address spelling `segment` means, or null. The
 * exact name first. A segment spaced otherwise (a bookmark from before names
 * were normalised) is that desk too, unless a numbered `name-2` stands beside
 * it: two names that differed only in their spacing are told apart that way, so
 * the address may have been the other desk's and means neither.
 */
export function deskForAddress(
	segment: string,
	names: readonly string[],
): string | null {
	if (names.includes(segment)) return segment;
	const key = deskNameKey(segment);
	if (!names.includes(key)) return null;
	const numbered = (name: string) =>
		name.startsWith(`${key}-`) && /^[0-9]+$/.test(name.slice(key.length + 1));
	return key !== segment && names.some(numbered) ? null : key;
}

/**
 * Stored project entries under the names they are known by: each normalised, one
 * that no address could open replaced by `fallback`, and one that now collides
 * with another given a number. An entry whose name needed no change keeps it,
 * wherever it is in the list; two entries stored under the very same name are
 * left alone, for boot to refuse the second.
 */
export function normaliseStoredNames<T extends { name: string }>(
	entries: readonly T[],
	fallback: (entry: T) => string,
): T[] {
	const clean = (e: T) =>
		deskNameKey(e.name) === e.name && !unopenableName(e.name);
	const taken = new Set(entries.filter(clean).map((e) => e.name));
	return entries.map((entry) => {
		if (clean(entry)) return entry;
		let base = deskNameKey(entry.name);
		if (unopenableName(base)) base = deskNameKey(fallback(entry));
		if (unopenableName(base)) base = "project";
		let name = base;
		for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
		taken.add(name);
		return { ...entry, name };
	});
}
