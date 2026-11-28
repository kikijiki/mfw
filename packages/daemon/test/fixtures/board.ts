import { loadBoardConfig } from "@mfw/board-core";
import type { ProjectDbHandle } from "@mfw/db/client";
import type { EventBus } from "@mfw/db/eventlog";
import { savedChecksFrom } from "../../src/check-policy.ts";
import { ensureBoardConfig } from "../../src/default-board-config.ts";
import { silentLogger } from "../../src/log.ts";
import { TaskService } from "../../src/task-service.ts";
import type { VerificationPlan } from "../../src/tasks/types.ts";

/**
 * What `ensureGitExclude` writes, for fixtures that never call it.
 *
 * A blanket `.mfw/` line — which several of these fixtures used to write — is
 * not a harmless simplification now that the board is tracked: git refuses to
 * re-include a file whose parent directory is excluded, so `git add` on a board
 * path would stage nothing and every board assertion would pass vacuously.
 */
export const MFW_EXCLUDE = [
	"workspaces/",
	"MFW_REPORT.json",
	"/.mfw/*",
	"!/.mfw/config.yaml",
	"!/.mfw/AGENTS.md",
	"!/.mfw/lifetime/",
	"!/.mfw/triggers/",
	"!/.mfw/templates/",
	"!/.mfw/tasks/",
	"!/.mfw/adrs/",
	"!/.mfw/board.yaml",
	"",
].join("\n");

/** A project's saved checks, read through `merge` on every call. */
export const savedProject = (
	merge: () => VerificationPlan | null = () => null,
) => savedChecksFrom(async () => ({ mergeChecks: merge(), checkPrefix: null }));

/**
 * A TaskService wired the way `attachProject` wires one, including the initial
 * board load. Tests that skipped the load would get an empty index over a
 * populated directory — the one state the daemon itself can never be in.
 */
export async function makeTasks(
	handle: ProjectDbHandle,
	bus: EventBus,
	mfwDir: string,
	taskKey = "MFW",
	/** A plan, or a function for a test that changes the saved checks. */
	mergeChecks?: VerificationPlan | null | (() => VerificationPlan | null),
): Promise<TaskService> {
	await ensureBoardConfig(mfwDir, taskKey);
	const config = await loadBoardConfig(`${mfwDir}/board.yaml`);
	const svc = new TaskService({
		handle,
		bus,
		boardDir: mfwDir,
		stateDir: mfwDir,
		config,
		taskKey,
		log: silentLogger(),
		checks: savedProject(
			typeof mergeChecks === "function"
				? mergeChecks
				: () => mergeChecks ?? null,
		),
	});
	await svc.load();
	return svc;
}
