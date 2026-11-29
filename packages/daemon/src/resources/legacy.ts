import { isProjectRef } from "../project-binding.ts";
import { projectPoolId } from "./claims.ts";

/**
 * Rows the ledger filed under a project's bare identity, before a project was
 * its identity and its repository (`project-binding.ts`). One whose run is in
 * an attached project's own database is moved to that project
 * (`ResourceStore.rebindProject`). Any other counts against every project pool
 * of the same name until it is released: a limit may count too much, never too
 * little.
 */

/** What every semaphore pool of the project filed under `projectId` starts with. */
export const projectPoolPrefix = (projectId: string): string =>
	projectPoolId(projectId, "x").slice(0, -1);

/** The slugged resource name of a project semaphore pool, or null for any other pool. */
export function projectPoolName(poolId: string): string | null {
	const [kind, , name, ...rest] = poolId.split(".");
	return kind === "project" && name && rest.length === 0 ? name : null;
}

/**
 * The resource name an allocation holds if it is one of an older project's own
 * semaphores: its lease names no binding, and the pool is that lease's.
 */
export function unboundSemaphore(
	leaseProjectId: string,
	poolId: string,
): string | null {
	if (isProjectRef(leaseProjectId)) return null;
	return poolId.startsWith(projectPoolPrefix(leaseProjectId))
		? projectPoolName(poolId)
		: null;
}
