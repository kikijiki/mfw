import { AgentHost, type LaunchSpec } from "../../src/agent-host.ts";
import type { LaunchExecutionRequest } from "../../src/execution-target.ts";
import { type LaunchPermit, permitLaunch } from "../../src/spend-gate.ts";

/**
 * A permit for a test that drives a launch sink by itself. It goes through the
 * real chokepoint, with a gate that has no limit and no pause.
 */
export function launchPermit(runId: string): Promise<LaunchPermit> {
	return permitLaunch(
		{ spending: { admit: async () => [] }, ownerPaused: async () => false },
		"a test launch",
		{ runId, kind: "action", accountKey: "claude-cli", taskId: null },
		{},
	);
}

/** A launch spec before the chokepoint has said yes. */
export type UnpermittedSpec = Omit<LaunchSpec, "permit">;

export type UnpermittedRequest = Omit<LaunchExecutionRequest, "permit">;

/** A real target, for tests about what its launch does once it is allowed. */
export function permitted<
	T extends { launch(request: LaunchExecutionRequest): Promise<void> },
>(target: T): T & { launch(request: UnpermittedRequest): Promise<void> } {
	const launch = target.launch.bind(target);
	return Object.assign(target, {
		launch: async (request: UnpermittedRequest) =>
			launch({
				...request,
				permit: await launchPermit(request.owner.runId),
			}),
	});
}

/** The real host, for tests about what a launch does once it is allowed. */
export class PermittedAgentHost extends AgentHost {
	override async launch(spec: UnpermittedSpec): Promise<void> {
		return super.launch({ ...spec, permit: await launchPermit(spec.runId) });
	}
}
