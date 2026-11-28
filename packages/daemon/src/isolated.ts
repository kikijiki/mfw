import type { Logger } from "./log.ts";

/**
 * `each` for every item of a pass over tasks, runs or jobs. One that throws is
 * logged and waits for the next pass; the others still have their turn. The
 * errors come back, for a caller that must not take the pass for a success.
 *
 * `fatal` names an error that must end the pass (a test's crash seam).
 */
export async function eachIsolated<T>(
	items: Iterable<T>,
	each: (item: T) => Promise<unknown>,
	log: Pick<Logger, "error">,
	what: string,
	fatal: (error: unknown) => boolean = () => false,
): Promise<unknown[]> {
	const failed: unknown[] = [];
	for (const item of items) {
		try {
			await each(item);
		} catch (err) {
			if (fatal(err)) throw err;
			failed.push(err);
			log.error({ err, item: idOf(item) }, what);
		}
	}
	return failed;
}

function idOf(item: unknown): unknown {
	return typeof item === "object" && item !== null
		? (item as { id?: unknown }).id
		: item;
}
