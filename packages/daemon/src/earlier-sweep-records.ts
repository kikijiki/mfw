import type { ProjectDbHandle } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { eq, inArray } from "drizzle-orm";
import type { Check } from "./checks-baseline.ts";
import { checkLabel } from "./verifier.ts";

/**
 * What the sweep stored before it knew which checks had passed: its unresolved
 * regressions by TASK, and the last tip a whole sweep passed on. A project
 * upgraded with those rows has seen checks pass that nothing records per check.
 * The sweep turns each row into tracked checks (`Maintenance.trackEarlier`), so
 * a regression known or still unnoticed is not taken for a check never passed.
 * A row naming a check it cannot find stays as it is, and the branch stays red
 * for it: an upgrade lifts nothing.
 */
export interface EarlierRow {
	since: number;
	attempts: number;
	/** What that version said failed: `checkLabel`s joined by ", ". */
	detail: string;
	/** A sweep of this version has looked for the checks it names, and not
	 *  found them all: only such a row is offered to be stopped. */
	unfound?: boolean;
}

export interface EarlierRecords {
	/** A commit every check of that sweep passed on; null when none ever did. */
	greenSha: string | null;
	/** The tasks it held as broken, with what it knew of each. */
	broken: Map<string, EarlierRow>;
}

const GREEN_KEY = "sweep_last_green_sha";

/** Rows of `sweep_regressions`; this version's each name a check. */
export const REGRESSIONS_KEY = "sweep_regressions";

/** The rows of an earlier version in a stored `sweep_regressions` value. */
export function earlierRows(value: unknown): Map<string, EarlierRow> {
	const broken = new Map<string, EarlierRow>();
	for (const [id, row] of Object.entries(value ?? {})) {
		const v = row as {
			check?: unknown;
			since?: unknown;
			attempts?: unknown;
			detail?: unknown;
			unfound?: unknown;
		} | null;
		if (!v || v.check !== undefined) continue;
		broken.set(id, {
			since: typeof v.since === "number" ? v.since : 0,
			attempts: typeof v.attempts === "number" ? v.attempts : 0,
			detail: typeof v.detail === "string" ? v.detail : "",
			...(v.unfound === true ? { unfound: true } : {}),
		});
	}
	return broken;
}

export async function readEarlierRecords(
	db: ProjectDbHandle["db"],
): Promise<EarlierRecords | null> {
	const rows = await db
		.select()
		.from(engineKv)
		.where(inArray(engineKv.key, [GREEN_KEY, REGRESSIONS_KEY]));
	const at = (key: string) => rows.find((r) => r.key === key)?.value;
	const sha = (at(GREEN_KEY) as { sha?: unknown } | undefined)?.sha;
	const greenSha = typeof sha === "string" && sha !== "" ? sha : null;
	const broken = earlierRows(at(REGRESSIONS_KEY));
	return greenSha === null && broken.size === 0 ? null : { greenSha, broken };
}

/**
 * Which of a task's checks an earlier row names, and whether they are all it
 * names. A row that says nothing of what failed stands for all of them.
 */
export function namedBy<T extends Check>(
	detail: string,
	checks: readonly T[],
): { named: T[]; covered: boolean } {
	if (detail === "") return { named: [...checks], covered: checks.length > 0 };
	const named = checks.filter((c) => detail.includes(checkLabel(c)));
	const labels = named.map(checkLabel).sort((a, b) => b.length - a.length);
	const rest = labels.reduce(
		(left, label) => left.split(label).join(""),
		detail,
	);
	return { named, covered: named.length > 0 && /^[\s,]*$/.test(rest) };
}

/**
 * The tracked checks and the rows still not turned into one, in one
 * transaction: a crash before it leaves what was stored to be read again.
 */
export function storeRegressions(
	handle: ProjectDbHandle,
	tracked: Record<string, unknown>,
	left: ReadonlyMap<string, EarlierRow>,
	/** Not a sweep's writing: the earlier version's commit is still to be read. */
	opts: { keepGreen?: boolean } = {},
): Promise<void> {
	const value = { ...Object.fromEntries(left), ...tracked };
	return handle.withTx(async (tx) => {
		await tx
			.insert(engineKv)
			.values({ key: REGRESSIONS_KEY, value, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value, updatedAt: new Date() },
			});
		if (!opts.keepGreen)
			await tx.delete(engineKv).where(eq(engineKv.key, GREEN_KEY));
	});
}
