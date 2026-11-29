import { CODEX_LOGIN_HOLDERS, type CodexLoginHolder } from "@mfw/core/events";
import type { ProjectDb } from "@mfw/db/client";
import { runSteps, runs } from "@mfw/db/schema";
import { and, eq, inArray } from "drizzle-orm";

/** A review that cannot start yet, as its step row records it. */
export interface ReviewWait {
	/** Who had the Codex login when mfw last tried. */
	holder: CodexLoginHolder;
	/** When this wait began (ms), whoever has had the login since. */
	since: number;
}

/**
 * The reviews that wait for the Codex login, by run: of the runs named, or of
 * every run. A wait is one only while its run is finalizing; a row a run left
 * behind says nothing.
 */
export async function reviewWaits(
	db: ProjectDb,
	runIds?: readonly string[],
): Promise<Map<string, ReviewWait>> {
	if (runIds?.length === 0) return new Map();
	const rows = await db
		.select({
			runId: runSteps.runId,
			result: runSteps.result,
			startedAt: runSteps.startedAt,
		})
		.from(runSteps)
		.innerJoin(runs, eq(runs.id, runSteps.runId))
		.where(
			and(
				eq(runs.state, "finalizing"),
				eq(runSteps.step, "critic"),
				eq(runSteps.status, "waiting"),
				...(runIds ? [inArray(runSteps.runId, [...runIds])] : []),
			),
		);
	return new Map(
		rows.flatMap((row) => {
			const result = row.result as {
				holder?: unknown;
				since?: unknown;
			} | null;
			const holder = CODEX_LOGIN_HOLDERS.find((h) => h === result?.holder);
			if (!holder) return [];
			const since =
				typeof result?.since === "number"
					? result.since
					: row.startedAt.getTime();
			return [[row.runId, { holder, since }] as const];
		}),
	);
}
