import type { ProjectDbHandle } from "@mfw/db/client";
import type { EventBus } from "@mfw/db/eventlog";
import { ulid } from "@mfw/db/ids";
import { type Actor, requireOwner } from "./auth/actor.ts";
import { finishHumanOverride, recordHumanOverride } from "./human-override.ts";
import type { RouteInput } from "./routing.ts";
import type { GroupRunSpec, RunEngine } from "./run-engine.ts";
import { TaskNotClaimableError } from "./run-engine.ts";
import {
	type HoldReaders,
	stillHeldOn,
	type TaskStillHeld,
} from "./run-pause.ts";
import type { RunRegistry } from "./run-registry.ts";
import { CLAIM_HOLDING_RUN_STATES } from "./run-registry.ts";
import type { StartedBy } from "./spend-gate.ts";

/**
 * Reroute (U4-04): a person moves a run's work to another harness, model or
 * host. Stop the run (its workspace is kept: an interrupted run's work is never
 * deleted), wait for it to settle, then spawn `continue:<runId>` through the
 * same `startGroupRun` path the brain's `spawn` uses, with the human's pick
 * ranked above a task pin. Recorded as one `role: human` decision that
 * reverses the run's spawning decision, which wakes the brain.
 */

export type RerouteCode =
	| "run_not_found"
	| "no_workspace"
	| "not_a_task_run"
	| "nothing_to_change"
	| "not_settled"
	| "already_finished"
	| "group_closed";

export class RerouteError extends Error {
	/** The remedy in the shape the API surfaces as `data.fix`. */
	readonly fix?: { kind: "ui"; text: string };
	constructor(
		readonly code: RerouteCode,
		message: string,
		fix?: string,
	) {
		super(message);
		this.name = "RerouteError";
		if (fix) this.fix = { kind: "ui", text: fix };
	}
}

export interface RerouteInput {
	runId: string;
	harness?: string;
	model?: string;
	effort?: NonNullable<RouteInput["brain"]>["effort"];
	/** `execution_target` syntax: `local`, `ssh:<host>`, `runpod`. */
	target?: string;
	/**
	 * Resume rather than move: continue on the run's own harness and model.
	 * Allows a request that changes nothing.
	 */
	keepRoute?: boolean;
	/** What the new run is told about why it is continuing. */
	brief?: string;
	/** Why the person did this; recorded on the decision. */
	reason?: string;
	/** The owner's "Run anyway" past a spending limit. */
	overBudget?: boolean;
	/** Who asks. A reroute is the owner's. */
	by: Actor;
}

export interface RerouteDeps {
	handle: ProjectDbHandle;
	bus: EventBus;
	registry: Pick<RunRegistry, "get" | "getGroup">;
	engine: Pick<
		RunEngine,
		| "stop"
		| "startGroupRun"
		| "assertSpendAllows"
		| "resolveTaskExecutionTarget"
	>;
	/** The task's holds: a resume lifts the owner's own pause (`run-pause.ts`). */
	holds: HoldReaders;
	/** Ask the supervisor to finalize the stopped run promptly. */
	wake?: () => void;
	/** How long to wait for the stopped run to settle. Default 60s. */
	settleMs?: number;
	/** Poll interval while waiting. Default 100ms. */
	pollMs?: number;
}

export interface RerouteResult {
	stoppedRunId: string;
	runId: string;
	groupId: string;
	decisionId: number;
	/** After a resume: what still holds the task from starting by itself. */
	stillHeld: TaskStillHeld[];
}

export async function rerouteRun(
	deps: RerouteDeps,
	input: RerouteInput,
): Promise<RerouteResult> {
	const owner = requireOwner(input.by);
	const run = await deps.registry.get(input.runId);
	if (!run) throw new RerouteError("run_not_found", `no run '${input.runId}'`);
	if (run.kind !== "task" || !run.taskId) {
		throw new RerouteError(
			"not_a_task_run",
			`${run.id} is not a task run`,
			"Only a task's worker run can be rerouted.",
		);
	}
	if (!run.workspacePath || !run.branch) {
		throw new RerouteError(
			"no_workspace",
			`${run.id} has no workspace to continue`,
			"Start the task again from the board instead.",
		);
	}
	if (
		!input.keepRoute &&
		!input.harness &&
		!input.model &&
		!input.effort &&
		!input.target
	) {
		throw new RerouteError(
			"nothing_to_change",
			"a reroute needs another harness, model, effort or host",
			"Pick at least one thing to change.",
		);
	}

	const live = (id: string) =>
		deps.registry
			.get(id)
			.then((r) => !!r && CLAIM_HOLDING_RUN_STATES.includes(r.state));

	// The group the new run joins: an open competing group keeps its member
	// count (the rerouted attempt replaces the stopped one); anything else
	// is a new group of one.
	const group = run.groupId ? await deps.registry.getGroup(run.groupId) : null;
	if (group && group.kind === "competing" && group.status !== "open") {
		throw new RerouteError(
			"group_closed",
			`group ${group.id} is ${group.status}`,
			"A decided group takes no more attempts.",
		);
	}
	const joining = group?.kind === "competing" ? group : null;

	const finished = (): RerouteError =>
		new RerouteError(
			"already_finished",
			`${run.id} had already finished by the time it was stopped`,
			"Its task is no longer waiting on it. Open the task and start it again, or reopen it first, if more work is needed.",
		);

	const keepProvider = input.keepRoute ? (run.harness ?? run.providerId) : null;
	const pick: NonNullable<GroupRunSpec["pick"]> = {
		...(input.harness
			? { provider: input.harness }
			: keepProvider
				? { provider: keepProvider }
				: {}),
		...(input.model
			? { model: input.model }
			: input.keepRoute
				? { model: run.model }
				: {}),
		...(input.effort ? { effort: input.effort } : {}),
		// A person's pick ranks above the task's own pin and the brain's routes.
		overrideHumanPin: true,
	};
	const who: StartedBy = {
		by: owner,
		...(input.overBudget ? { overBudget: true } : {}),
	};

	// 0. a spending limit that would refuse the new run is said before the old
	// one is stopped: a refusal, or a question, costs nothing.
	await deps.engine.assertSpendAllows(
		run.taskId,
		{
			pick,
			target: await deps.engine.resolveTaskExecutionTarget(
				run.taskId,
				undefined,
				input.target,
			),
		},
		who,
	);

	// 1. stop, keeping the workspace.
	if (await live(run.id)) {
		await deps.engine.stop(run.id);
		deps.wake?.();
		const deadline = Date.now() + (deps.settleMs ?? 60_000);
		while (await live(run.id)) {
			if (Date.now() > deadline) {
				throw new RerouteError(
					"not_settled",
					`${run.id} was stopped but has not settled yet`,
					"Try Reroute again in a moment; the workspace is kept.",
				);
			}
			await Bun.sleep(deps.pollMs ?? 100);
		}
		// The run completed on its own before the stop landed: its task has
		// moved on, so there is nothing left to continue.
		if ((await deps.registry.get(run.id))?.state === "completed") {
			throw finished();
		}
	}

	// 2. the decision, before the effect, so the new run names it.
	const newRunId = ulid();
	const groupId = joining?.id ?? newRunId;
	const reason =
		input.reason?.trim() ||
		(input.keepRoute
			? `resumed ${run.id} on its own route`
			: `rerouted ${run.id} from ${run.harness ?? run.providerId ?? "?"}:${run.model}`);
	const decisionId = await recordHumanOverride(deps, {
		by: owner,
		action: input.keepRoute ? "resume" : "reroute",
		taskId: run.taskId,
		subjectRunId: run.id,
		reason,
		input: {
			runId: run.id,
			harness: input.harness ?? null,
			model: input.model ?? null,
			effort: input.effort ?? null,
			target: input.target ?? null,
			continues: run.id,
		},
		accepted: { runId: newRunId, groupId },
		overriddenDecisionId: run.spawnedByDecisionId,
	});

	// 3. spawn continue:<runId> through the brain's own launch path.
	const spec: GroupRunSpec = {
		runId: newRunId,
		taskId: run.taskId,
		groupId,
		groupKind: joining ? "competing" : "single",
		selection: joining?.selection ?? "brain",
		role: joining ? "attempt" : "implement",
		decisionId,
		originRef: "human:ui",
		who,
		brief:
			input.brief?.trim() ||
			`A person moved this work from ${run.harness ?? run.providerId ?? "another harness"}:${run.model} to a new route. Continue in the existing workspace; do not start over.`,
		pick,
		...(input.target ? { target: input.target } : {}),
		workspace: { mode: "continue", runId: run.id },
	};
	try {
		await deps.engine.startGroupRun(spec);
	} catch (e) {
		await finishHumanOverride(deps.handle, decisionId, {
			ok: false,
			error: e instanceof Error ? e.message : String(e),
		});
		// The task left `ready` since the run began (it finished, or someone
		// moved it): say so, not "not claimable".
		if (e instanceof TaskNotClaimableError) throw finished();
		throw e;
	}
	await finishHumanOverride(deps.handle, decisionId, {
		ok: true,
		result: { runId: newRunId, groupId, stopped: run.id },
	});
	// A resume lifts the owner's pause of the task, and only once the run is
	// going: a resume that failed leaves the task as it was, held.
	let stillHeld: TaskStillHeld[] = [];
	if (input.keepRoute) {
		await deps.holds.executor.setHumanHolds({
			taskIds: [run.taskId],
			paused: false,
			reason: `resumed ${run.id}`,
			decisionId,
		});
		stillHeld = await stillHeldOn(deps.holds, [run.taskId]);
	}
	return {
		stoppedRunId: run.id,
		runId: newRunId,
		groupId,
		decisionId,
		stillHeld,
	};
}
