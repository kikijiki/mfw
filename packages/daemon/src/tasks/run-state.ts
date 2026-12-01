import { join } from "node:path";
import { documentIdSegment, isRefusedPath, stateFiles } from "@mfw/board-core";
import type { ReopenCondition } from "./types.ts";

/**
 * Daemon-only run bookkeeping with no home in `@mfw/board`: attempt/stall/
 * resume counters, preserved-workspace pointers, and draft-expansion state.
 * `@mfw/board`'s `TaskLease` (`.mfw/state/tasks/<ID>.json`) only carries the
 * claim itself (`claimedByRunId`/`claimedAt`/`leaseExpiresAt`/
 * `statusChangedAt`) — this is everything else the old `TaskState` had,
 * at a sibling path so the two sidecars never collide:
 * `.mfw/state/tasks/<ID>.run.json`.
 */
export interface RunState {
	attemptCount: number;
	stallCount: number;
	resumeCount: number;
	preservedWorkspace: string | null;
	preservedBranch: string | null;
	/** Consecutive failed expansion runs against a `draft` task. */
	draftAttempts: number;
	/** Expansion retries exhausted. Editing the captured intent clears it. */
	draftExhausted: boolean;
	/** Retained until the ready transition and one-shot field cleanup both finish. */
	reopenIntent?: { conditions: ReopenCondition[] };
	/**
	 * A human's rejection brief (reason plus the unresolved review comments at
	 * that moment), carried into every later run prompt until the task is done
	 * or archived, or replaced by a newer rejection.
	 */
	pendingFeedback?: { brief: string; at: number } | null;
	/**
	 * Review `fix` rounds consumed by the current attempt (each one spawned a
	 * repair with the reviewer's findings). Reset when the work merges, the
	 * task closes, or a human rejects it. Absent = 0.
	 */
	reviewRound?: number;
	/**
	 * The last API token that wrote to this task. Sticky: the text stays
	 * untrusted whoever edits it next. Kept here because `edited_by` exists only
	 * on boards that declare it.
	 */
	tokenAuthoredBy?: string | null;
	/** Last time anything about this task changed; `task-service.ts`'s `touch()`. */
	updatedAt: number | null;
}

export function emptyRunState(): RunState {
	return {
		attemptCount: 0,
		stallCount: 0,
		resumeCount: 0,
		preservedWorkspace: null,
		preservedBranch: null,
		draftAttempts: 0,
		draftExhausted: false,
		updatedAt: null,
	};
}

function runStateFile(root: string, id: string): string {
	return join(root, "state", "tasks", `${documentIdSegment(id)}.run.json`);
}

export async function readRunState(
	root: string,
	id: string,
): Promise<RunState> {
	const path = runStateFile(root, id);
	try {
		const raw = JSON.parse(
			await stateFiles(root).readText(path),
		) as Partial<RunState>;
		return { ...emptyRunState(), ...raw };
	} catch (e) {
		if (isRefusedPath(e)) throw e;
		return emptyRunState();
	}
}

export async function writeRunState(
	root: string,
	id: string,
	state: RunState,
): Promise<void> {
	await stateFiles(root).writeAtomic(
		runStateFile(root, id),
		`${JSON.stringify(state, null, 2)}\n`,
		{ parents: true },
	);
}

/** Read, merge, write, return the new state — same merge semantics as the
 * old `TaskStore.patchState`. */
export async function patchRunState(
	root: string,
	id: string,
	patch: Partial<RunState> | ((state: RunState) => Partial<RunState>),
): Promise<RunState> {
	const current = await readRunState(root, id);
	const next = {
		...current,
		...(typeof patch === "function" ? patch(current) : patch),
	};
	await writeRunState(root, id, next);
	return next;
}
