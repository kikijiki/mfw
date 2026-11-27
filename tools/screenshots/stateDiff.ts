/**
 * Comparing two reads of the daemon's state in a real-HTTP check ("nothing
 * changed after a refused request"): where two JSON values differ, as paths,
 * so a failure names what moved.
 */

/** `inbox.list`'s `budget.*.debt.oldestAgeMs`: how old the oldest held item is, right now. */
const CLOCK_AGES = ["oldestAgeMs"];

export function stateDiff(before: unknown, after: unknown, at = "$"): string[] {
	if (Object.is(before, after)) return [];
	// Read from the wall clock at the moment of each request: they differ between two reads of an unchanged world.
	if (CLOCK_AGES.some((k) => at.endsWith(`.${k}`))) {
		if (typeof before === "number" && typeof after === "number") return [];
	}
	if (
		typeof before !== "object" ||
		typeof after !== "object" ||
		before === null ||
		after === null ||
		Array.isArray(before) !== Array.isArray(after)
	)
		return [`${at}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`];
	const a = before as Record<string, unknown>;
	const b = after as Record<string, unknown>;
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	return [...keys].flatMap((k) => stateDiff(a[k], b[k], `${at}.${k}`));
}
