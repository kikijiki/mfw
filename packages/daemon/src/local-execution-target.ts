import type { LaunchSpec, RunExit } from "./agent-host.ts";
import type {
	CollectExecutionResult,
	DisposeExecutionResult,
	ExecutionControl,
	ExecutionInventoryItem,
	ExecutionObservation,
	ExecutionReconcileReport,
	ExecutionTarget,
	ExecutionTargetRef,
	LaunchExecutionRequest,
	PreparedExecution,
	PrepareExecutionRequest,
} from "./execution-target.ts";
import { isRunWorkspacePath } from "./host-git/legacy-guard.ts";
import {
	newestImportedWork,
	projectWorkspacePort,
	type WorkspacePort,
} from "./run-workspace/factory.ts";

/** The tmux-shaped mechanics needed by the local adapter, kept out of RunEngine. */
export interface LocalExecutionHost {
	launch(spec: LaunchSpec): Promise<void>;
	isAlive(runId: string): Promise<boolean>;
	ownsSession?(runDir: string, runId: string): Promise<boolean>;
	sessionElsewhere?(runDir: string, runId: string): Promise<boolean>;
	readExit(runDir: string): Promise<RunExit>;
	appendControl(
		runDir: string,
		event:
			| { type: "steer"; message: string }
			| { type: "interrupt" }
			| { type: "hold" }
			| { type: "release" }
			| {
					type: "approval";
					requestId: string;
					decision: "accept" | "acceptForSession" | "decline" | "cancel";
			  },
	): Promise<void>;
	appendSteer(runDir: string, message: string): Promise<void>;
	kill(runDir: string, runId: string, reason: string): Promise<void>;
}

export type LocalWorkspacePort = WorkspacePort;

export interface LocalExecutionTargetDeps {
	projectRoot: string;
	integrationBranch: string;
	host: LocalExecutionHost;
	workspaces?: LocalWorkspacePort;
}

const LOCAL_OBSERVED_SHAPE = { host: "daemon", transport: "tmux" } as const;

/** Current local workspace + tmux behavior expressed through the shared target contract. */
export class LocalExecutionTarget implements ExecutionTarget {
	readonly kind = "local";
	private readonly workspaces: LocalWorkspacePort;

	constructor(private readonly deps: LocalExecutionTargetDeps) {
		this.workspaces = deps.workspaces ?? projectWorkspacePort(deps.projectRoot);
	}

	async prepare(request: PrepareExecutionRequest): Promise<PreparedExecution> {
		// A brain turn reuses its scratch dir as is; only a run clone is continued.
		if (request.reuse && !isRunWorkspacePath(request.reuse.workspacePath)) {
			const { workspacePath, branch, baseSha } = request.reuse;
			if (!baseSha) throw new Error(`cannot reuse ${workspacePath}: no base`);
			return {
				targetKind: this.kind,
				workspace: {
					canonicalPath: workspacePath,
					executionPath: workspacePath,
					branch,
					baseSha,
				},
				globalLeaseRef: null,
				observedShape: LOCAL_OBSERVED_SHAPE,
			};
		}
		if (request.reuse) {
			// A clone's HEAD is agent-written, so its base is only ever the recorded one.
			const baseSha = request.reuse.baseSha;
			if (!baseSha) {
				throw new Error(
					`cannot continue ${request.reuse.workspacePath}: the clone has no recorded base`,
				);
			}
			// A continuation gets a clone of its own, seeded from the work the
			// host imported from the earlier one (its WIP snapshot included): an
			// import is keyed to the clone's run and happens once.
			const from =
				(await newestImportedWork(
					this.deps.projectRoot,
					request.reuse.workspacePath,
				)) ?? baseSha;
			const clone = await this.workspaces.create(request.owner.runId, from);
			return {
				targetKind: this.kind,
				workspace: {
					canonicalPath: clone.path,
					executionPath: clone.path,
					branch: clone.branch,
					// Judged against the original base, so the earlier work counts.
					baseSha,
				},
				globalLeaseRef: null,
				observedShape: LOCAL_OBSERVED_SHAPE,
			};
		}
		const workspace = await this.workspaces.create(
			request.owner.runId,
			request.integrationBranch,
		);
		return {
			targetKind: this.kind,
			workspace: {
				canonicalPath: workspace.path,
				executionPath: workspace.path,
				branch: workspace.branch,
				baseSha: workspace.baseSha,
			},
			globalLeaseRef: null,
			observedShape: LOCAL_OBSERVED_SHAPE,
		};
	}

	async rollbackPreparation(
		request: PrepareExecutionRequest,
		prepared: PreparedExecution,
	): Promise<void> {
		if (request.reuse && !isRunWorkspacePath(request.reuse.workspacePath)) {
			return;
		}
		await this.workspaces.remove({
			path: prepared.workspace.canonicalPath,
			branch: prepared.workspace.branch,
			baseSha: prepared.workspace.baseSha,
		});
	}

	async launch(request: LaunchExecutionRequest): Promise<void> {
		const ref = this.refFromLaunch(request);
		const before = await this.observe(ref);
		// A retry after launch (including a driver which already exited) must not
		// create a second tmux session or execute the driver twice.
		if (before.state !== "absent") return;
		try {
			await this.deps.host.launch({
				permit: request.permit,
				runId: request.owner.runId,
				runDir: request.runDir,
				cwd: request.workspace.executionPath,
				projectRoot: request.projectRoot,
				driverScript: request.driver.driverScript,
				agentArgv: request.driver.agentArgv,
				bridgeArgv: request.driver.bridgeArgv,
				providerArgv: request.driver.providerArgv,
				env: request.driver.env,
				secretEnvironment: request.driver.secretEnvironment,
				model: request.driver.model,
				reasoningEffort: request.driver.reasoningEffort,
				initialMessage: request.driver.initialMessage,
				steer: request.driver.steer,
				approvalMode: request.driver.approvalMode,
				isolation: requireIsolation(request.driver.isolation),
				runKind: request.driver.runKind,
				providerId: request.driver.providerId,
			});
		} catch (error) {
			// `tmux new-session` may have succeeded just before pipe/send failed or
			// the caller lost the response. Live/finished ownership makes this an
			// idempotent success; only proven absence is safe to report as failure.
			if ((await this.observe(ref)).state === "absent") throw error;
		}
	}

	async observe(ref: ExecutionTargetRef): Promise<ExecutionObservation> {
		const exit = await this.deps.host.readExit(ref.runDir);
		if (exit.kind === "exit") {
			return {
				state: "exited",
				exitCode: exit.code,
				observedShape: LOCAL_OBSERVED_SHAPE,
			};
		}
		if (exit.kind === "killed") {
			return {
				state: "exited",
				killReason: exit.reason,
				observedShape: LOCAL_OBSERVED_SHAPE,
			};
		}
		return (await this.aliveHere(ref))
			? { state: "running", observedShape: LOCAL_OBSERVED_SHAPE }
			: { state: "absent", observedShape: LOCAL_OBSERVED_SHAPE };
	}

	/** Alive, and started from this run's own folder (`AgentHost.ownsSession`). */
	private async aliveHere(ref: ExecutionTargetRef): Promise<boolean> {
		if (!(await this.deps.host.isAlive(ref.owner.runId))) return false;
		return (
			(await this.deps.host.ownsSession?.(ref.runDir, ref.owner.runId)) ?? true
		);
	}

	async control(
		ref: ExecutionTargetRef,
		command: ExecutionControl,
	): Promise<void> {
		switch (command.type) {
			case "interrupt":
				await this.deps.host.appendControl(ref.runDir, { type: "interrupt" });
				return;
			case "hold":
			case "release":
				await this.deps.host.appendControl(ref.runDir, command);
				return;
			case "kill":
				await this.deps.host.kill(ref.runDir, ref.owner.runId, command.reason);
				return;
			case "steer":
				if (command.interruptCapable) {
					await this.deps.host.appendControl(ref.runDir, {
						type: "steer",
						message: command.message,
					});
				} else {
					await this.deps.host.appendSteer(ref.runDir, command.message);
				}
				return;
			case "approval":
				await this.deps.host.appendControl(ref.runDir, command);
				return;
		}
	}

	async collect(_ref: ExecutionTargetRef): Promise<CollectExecutionResult> {
		// The canonical workspace and run directory already are local.
		return { observedShape: LOCAL_OBSERVED_SHAPE };
	}

	async dispose(ref: ExecutionTargetRef): Promise<DisposeExecutionResult> {
		if (await this.aliveHere(ref)) {
			await this.deps.host.kill(ref.runDir, ref.owner.runId, "dispose");
		}
		return {
			absenceConfirmed: !(await this.aliveHere(ref)),
			observedShape: LOCAL_OBSERVED_SHAPE,
		};
	}

	async inventory(
		refs: readonly ExecutionTargetRef[],
	): Promise<readonly ExecutionInventoryItem[]> {
		return Promise.all(
			refs.map(async (ref) => ({
				ownerKey: ref.owner.ownerKey,
				globalLeaseRef: ref.globalLeaseRef,
				observation: await this.observe(ref),
			})),
		);
	}

	async reconcile(
		refs: readonly ExecutionTargetRef[],
	): Promise<ExecutionReconcileReport> {
		return { observations: await this.inventory(refs), errors: [] };
	}

	private refFromLaunch(request: LaunchExecutionRequest): ExecutionTargetRef {
		return {
			owner: request.owner,
			runDir: request.runDir,
			globalLeaseRef: request.globalLeaseRef,
			workspace: request.workspace,
		};
	}
}

export function createLocalExecutionTarget(
	deps: LocalExecutionTargetDeps,
): LocalExecutionTarget {
	return new LocalExecutionTarget(deps);
}

/** A local run always launches in the sandbox; a request without one is a bug. */
function requireIsolation<T>(isolation: T | undefined): T {
	if (!isolation) throw new Error("a local run launches only in its sandbox");
	return isolation;
}
