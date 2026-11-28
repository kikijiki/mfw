import { type Actor, requireOwner } from "./auth/actor.ts";
import type { BrainActionService } from "./brain-runtime/actions.ts";
import type { BrainActionExecutor } from "./brain-runtime/executor.ts";
import type { BudgetService } from "./budgets.ts";
import type { RunEngine } from "./run-engine.ts";
import type { RunRegistry } from "./run-registry.ts";

/**
 * The owner's Pause on a run: the run is stopped with its workspace kept, and
 * the owner's own pause goes on its task, so that nothing starts a run on it
 * by itself (`RunEngine` refuses, and the scheduler and the lead's validators
 * read the same hold). The owner's resume of the run (`reroute.ts`, keeping
 * its route) or of the task (`holds.resume`) lifts that reason and no other.
 * A plain Stop holds nothing.
 */

interface PauseRunDeps {
	registry: Pick<RunRegistry, "get">;
	engine: Pick<RunEngine, "stop" | "assertStoppable">;
	actions: Pick<BrainActionService, "holdAsHuman">;
}

export async function pauseRun(
	deps: PauseRunDeps,
	runId: string,
	by: Actor,
): Promise<{ taskId: string | null }> {
	const owner = requireOwner(by);
	const run = await deps.registry.get(runId);
	if (!run) throw new Error(`unknown run ${runId}`);
	// A stop that would be refused leaves no hold behind.
	await deps.engine.assertStoppable(runId);
	// The hold goes on first: no start fits between the stop and the hold. If
	// the stop then fails, the task stays held, the safe way round.
	if (run.taskId) {
		await deps.actions.holdAsHuman({
			by: owner,
			taskIds: [run.taskId],
			paused: true,
			reason: `paused run ${run.id}`,
		});
	}
	await deps.engine.stop(runId);
	return { taskId: run.taskId };
}

/** What holds a task besides the owner's own pause. */
export type TaskStillHeld = "pause" | "awaiting_human" | "spending";

export interface HoldReaders {
	executor: Pick<BrainActionExecutor, "holds" | "setHumanHolds">;
	budgets: Pick<BudgetService, "pauses">;
}

/** After the owner's resume: every reason left on any of these tasks. */
export async function stillHeldOn(
	deps: HoldReaders,
	taskIds: readonly string[],
): Promise<TaskStillHeld[]> {
	const holds = await deps.executor.holds();
	const spending = (await deps.budgets.pauses()).filter(
		(p) => p.status === "open",
	);
	const left = new Set<TaskStillHeld>();
	for (const id of taskIds) {
		for (const h of holds[id] ?? []) if (h.by !== "human") left.add(h.by);
		if (spending.some((p) => p.taskId === id)) left.add("spending");
	}
	return [...left];
}
