import type { ProjectDbHandle } from "@mfw/db/client";
import { dispatchAdmissions, runs } from "@mfw/db/schema";

/**
 * What a project's own database records from before projects were bound to
 * their repository: the runs, and the requests for capacity, written under the
 * bare id. Only for a project the host already knew at this path then
 * (`ResourceStore.claimProject`); a copy has another id or is not attached, and
 * a machine that never knew the project gets nothing.
 *
 * These runs are this project's: their ledger rows move to its binding, and
 * their remote machines are observed and stopped from here. Nothing is granted
 * by it: secret grants, arming and tokens are given again by the owner.
 */
interface LegacyRecords {
	runIds: ReadonlySet<string>;
	requestKeys: ReadonlySet<string>;
}

export const NO_LEGACY_RECORDS: LegacyRecords = {
	runIds: new Set(),
	requestKeys: new Set(),
};

export async function readLegacyRecords(
	handle: ProjectDbHandle,
	projectId: string,
): Promise<LegacyRecords> {
	const filed = await handle.db
		.select({ id: runs.id, target: runs.targetProjectId })
		.from(runs);
	const targets = new Map(filed.map((run) => [run.id, run.target]));
	const runIds = new Set(
		filed.filter((run) => run.target === projectId).map((run) => run.id),
	);
	const requestKeys = new Set<string>();
	for (const row of await handle.db
		.select({
			runId: dispatchAdmissions.runId,
			requestKey: dispatchAdmissions.requestKey,
		})
		.from(dispatchAdmissions)) {
		if (
			row.requestKey.startsWith(`${projectId}/`) &&
			(!targets.has(row.runId) || runIds.has(row.runId))
		)
			requestKeys.add(row.requestKey);
	}
	return { runIds, requestKeys };
}
