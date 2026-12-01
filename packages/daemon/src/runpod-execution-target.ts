import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { SecretEnvironment } from "./execution-environment.ts";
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
import {
	ExecutionLaunchUncertainError,
	ForeignRemoteError,
} from "./execution-target.ts";
import {
	RemoteTransportError,
	RunPodSshTransport,
} from "./remote-agent-host.ts";
import {
	assertCollectionHasNoSecrets,
	assertPublicEnvironmentHasNoCredentials,
	bundledRemoteRuntime,
	bundleRemoteSupport,
	RemoteEvidenceSecretsUnavailableError,
	remoteBridgeArgv,
	remoteBun,
	remoteErrorCode,
	syncRemoteArtifacts,
} from "./remote-execution-support.ts";
import {
	assertRemoteNotAutonomous,
	assertRemoteTargetEnabled,
	remoteTargetEnabled,
} from "./remote-experimental.ts";
import {
	applyRemoteCollection,
	createRemoteStage,
	keepDownload,
} from "./remote-workspace.ts";
import {
	recordRemoteBroughtNothing,
	recordRemoteStarting,
} from "./run-workspace/clone-record.ts";
import {
	newestImportedWork,
	projectWorkspacePort,
	type WorkspacePort,
} from "./run-workspace/factory.ts";
import type {
	RunPodAccountService,
	RunPodLeaseConnection,
} from "./runpod-account-service.ts";
import { MFW_RUNPOD_CPU_IMAGE } from "./runpod-client.ts";
import {
	MFW_RUNPOD_CPU_READY_PATH,
	mfwRunPodCpuBootstrapCommand,
} from "./runpod-runtime.ts";
import { redeemLaunchPermit } from "./spend-gate.ts";
import { sleepUnless } from "./ssh-transport.ts";

export {
	RemoteEvidenceSecretsUnavailableError,
	RemoteSecretLeakError,
} from "./remote-execution-support.ts";

const DEFAULT_READINESS_MS = 10 * 60_000;

/**
 * How long to wait before asking again after a Pod that is not reachable: each
 * second at first, since a Pod mostly comes up soon, then twice as long each
 * time, and never over 15 s, so that one which comes back is collected soon.
 */
export const readinessDelayMs = (attempt: number): number =>
	attempt <= 5 ? 1_000 : Math.min(15_000, 1_000 * 2 ** (attempt - 5));
const DEFAULT_TRANSFER_BYTES = 64 * 1024 * 1024;

export interface RunPodExecutionAccount {
	putLeaseIntent: RunPodAccountService["putLeaseIntent"];
	command: RunPodAccountService["command"];
	observe: RunPodAccountService["observe"];
	inventory: RunPodAccountService["inventory"];
	reconcile: RunPodAccountService["reconcile"];
	connection(ref: string): Promise<RunPodLeaseConnection | null>;
	podPresent(podId: string): Promise<boolean>;
	leaseOwner: RunPodAccountService["leaseOwner"];
	holdResult: RunPodAccountService["holdResult"];
	releaseResult: RunPodAccountService["releaseResult"];
	noteResultKept: RunPodAccountService["noteResultKept"];
	stopRequested: RunPodAccountService["stopRequested"];
	/** Aborted once the account is stopping. */
	readonly stopping?: AbortSignal;
}

export interface RunPodExecutionTransport {
	waitUntilReady(
		deadlineMs: number,
		opts?: { delayMs?: (attempt: number) => number; signal?: AbortSignal },
	): Promise<void>;
	run(
		command: readonly string[],
		opts?: { timeoutMs?: number },
	): Promise<{
		stdout: string;
		stderr: string;
	}>;
	runWithSecrets: RunPodSshTransport["runWithSecrets"];
	upload(path: string, bytes: Uint8Array): Promise<void>;
	download(path: string): Promise<Uint8Array>;
}

export interface RunPodExecutionTargetOptions {
	account: RunPodExecutionAccount;
	projectRoot: string;
	integrationBranch: string;
	/** Experimental, off by default: omitted reads MFW_EXPERIMENTAL_REMOTE=1. */
	enabled?: boolean;
	workspaces?: WorkspacePort;
	transport?: (connection: RunPodLeaseConnection) => RunPodExecutionTransport;
	readinessMs?: number;
	/** How the pauses between asks for a Pod are waited out (tests). */
	sleep?: (ms: number) => Promise<void>;
	maxTransferBytes?: number;
	remoteRoot?: string;
	/** Explicit absolute Git path in the selected image. */
	remoteGitPath?: string;
}

interface RemotePaths {
	root: string;
	workspace: string;
	runDir: string;
	stage: string;
	runtime: string;
	driver: string;
	bridge: string;
	config: string;
}

function paths(ref: string, remoteRoot: string): RemotePaths {
	if (!/^runpod_[a-f0-9]{32}$/.test(ref))
		throw new Error("invalid RunPod lease ref");
	const root = `${remoteRoot}/${ref}`;
	return {
		root,
		workspace: `${root}/workspace`,
		runDir: `${root}/run`,
		stage: `${root}/support/stage.json`,
		runtime: `${root}/support/runtime.js`,
		driver: `${root}/support/driver.js`,
		bridge: `${root}/support/bridge.js`,
		config: `${root}/support/runtime-config.json`,
	};
}

/** Provider capacity + secure SSH expressed through the shared target contract. */
export class RunPodExecutionTarget implements ExecutionTarget {
	readonly kind = "runpod";
	private readonly workspaces: NonNullable<
		RunPodExecutionTargetOptions["workspaces"]
	>;
	private readonly remoteRoot: string;

	constructor(private readonly options: RunPodExecutionTargetOptions) {
		this.workspaces =
			options.workspaces ?? projectWorkspacePort(options.projectRoot);
		this.remoteRoot = options.remoteRoot ?? "/workspace/mfw";
	}

	async prepare(request: PrepareExecutionRequest): Promise<PreparedExecution> {
		assertRemoteTargetEnabled(
			this.kind,
			remoteTargetEnabled(this.options.enabled),
		);
		const lease = await this.options.account.putLeaseIntent({
			operationId: `${request.owner.ownerKey}/prepare/intent`,
			targetKind: this.kind,
			owner: request.owner,
			requestedShape: request.requestedShape,
		});
		try {
			const workspace = request.reuse
				? {
						path: request.reuse.workspacePath,
						branch: request.reuse.branch,
						baseSha: request.reuse.baseSha ?? "",
					}
				: await this.workspaces.create(
						request.owner.runId,
						request.integrationBranch,
					);
			if (!workspace.baseSha)
				throw new Error("remote canonical workspace has no base SHA");
			return {
				targetKind: this.kind,
				workspace: {
					canonicalPath: workspace.path,
					executionPath: paths(lease.ref, this.remoteRoot).workspace,
					branch: workspace.branch,
					baseSha: workspace.baseSha,
				},
				globalLeaseRef: lease.ref,
				observedShape: lease.observedShape,
			};
		} catch (error) {
			await this.options.account.command(
				lease.ref,
				`${request.owner.ownerKey}/prepare-failed/dispose`,
				{ type: "dispose", reason: "prepare_failed" },
			);
			throw error;
		}
	}

	async rollbackPreparation(
		request: PrepareExecutionRequest,
		prepared: PreparedExecution,
	): Promise<void> {
		if (prepared.globalLeaseRef) {
			await this.options.account.command(
				prepared.globalLeaseRef,
				`${request.owner.ownerKey}/rollback/dispose`,
				{ type: "dispose", reason: "project_link_failed" },
			);
		}
		if (!request.reuse) {
			await this.workspaces.remove({
				path: prepared.workspace.canonicalPath,
				branch: prepared.workspace.branch,
				baseSha: prepared.workspace.baseSha,
			});
		}
	}

	async launch(request: LaunchExecutionRequest): Promise<void> {
		redeemLaunchPermit(request.permit, request.owner.runId);
		assertRemoteNotAutonomous(this.kind, request.driver.approvalMode);
		assertPublicEnvironmentHasNoCredentials(request.driver.env);
		const ref = await this.ownLease(request);
		await this.options.account.command(
			ref,
			`${request.owner.ownerKey}/provision`,
			{ type: "provision" },
		);
		const { transport } = await this.readyTransport(ref);
		const remote = paths(ref, this.remoteRoot);
		// A retry after detached launch must observe, never launch a second driver.
		const prior = await this.remoteObservation(transport, remote).catch(
			(error) => {
				if (error instanceof RemoteTransportError) {
					if (error.failure === "remote_exit") return null;
					if (
						error.failure === "network_lost" ||
						error.failure === "deadline_exceeded"
					) {
						throw new ExecutionLaunchUncertainError(
							"could not determine whether the remote driver was already launched",
						);
					}
				}
				throw error;
			},
		);
		if (prior?.state === "running" || prior?.state === "exited") {
			await this.options.account.holdResult(ref);
			return;
		}

		await this.options.account.command(
			ref,
			`${request.owner.ownerKey}/phase/staging`,
			{ type: "phase", phase: "staging" },
		);
		const staged = await createRemoteStage({
			canonicalPath: request.workspace.canonicalPath,
			runDir: request.runDir,
			branch: request.workspace.branch,
			baseSha: request.workspace.baseSha,
			// From the trusted primary: the base, or the work a continued run imported.
			source: {
				repo: this.options.projectRoot,
				rev:
					(await newestImportedWork(
						this.options.projectRoot,
						request.workspace.canonicalPath,
					)) ?? request.workspace.baseSha,
			},
			maxTransferBytes: this.maxTransferBytes,
		});
		const bridgeLocal = request.driver.bridgeArgv?.find(
			(value) => isAbsolute(value) && /\.[cm]?[jt]s$/.test(value),
		);
		const [stageBytes, runtimeBytes, driverBytes, bridgeBytes] =
			await Promise.all([
				readFile(staged.stagePath),
				bundledRemoteRuntime(),
				bundleRemoteSupport(request.driver.driverScript),
				bridgeLocal ? bundleRemoteSupport(bridgeLocal) : Promise.resolve(null),
			]);
		await transport.upload(remote.stage, stageBytes);
		await transport.upload(remote.runtime, runtimeBytes);
		await transport.upload(remote.driver, driverBytes);
		if (bridgeBytes) await transport.upload(remote.bridge, bridgeBytes);
		await transport.run(
			[
				...remoteBun("bun"),
				"run",
				remote.runtime,
				"stage",
				remote.stage,
				remote.workspace,
				this.options.remoteGitPath ?? "/usr/bin/git",
			],
			{ timeoutMs: 10 * 60_000 },
		);

		const named = request.driver.bridgeArgv?.map((value) =>
			value === bridgeLocal ? remote.bridge : value,
		);
		const bridgeArgv = named && remoteBridgeArgv(named);
		const publicEnvironment = {
			...request.driver.env,
			MFW_REPORT_PATH: `${remote.workspace}/MFW_REPORT.json`,
		};
		const config = {
			runDir: remote.runDir,
			executionPath: remote.workspace,
			driverScript: remote.driver,
			secretNames: request.driver.secretEnvironment?.names() ?? [],
			driver: {
				argv: request.driver.agentArgv,
				bridgeArgv: bridgeArgv ?? request.driver.agentArgv,
				providerArgv: request.driver.providerArgv ?? [],
				cwd: remote.workspace,
				env: publicEnvironment,
				model: request.driver.model,
				reasoningEffort: request.driver.reasoningEffort,
				initialMessage: request.driver.initialMessage,
				steer: request.driver.steer,
				approvalMode: request.driver.approvalMode,
			},
		};
		await transport.upload(
			remote.config,
			new TextEncoder().encode(`${JSON.stringify(config)}\n`),
		);
		await this.options.account.command(
			ref,
			`${request.owner.ownerKey}/phase/executing`,
			{ type: "phase", phase: "executing" },
		);
		// From here the agent's work may exist on the other machine alone. The
		// account's record comes first: without it no agent is started.
		await this.options.account.holdResult(ref);
		recordRemoteStarting(request.workspace.canonicalPath);
		try {
			await transport.runWithSecrets(
				[
					"/usr/bin/setsid",
					"-f",
					...remoteBun("bun"),
					"run",
					remote.runtime,
					"run",
					remote.config,
				],
				publicEnvironment,
				request.driver.secretEnvironment ?? new SecretEnvironment({}),
				{ timeoutMs: 60_000 },
			);
		} catch (error) {
			if (
				error instanceof RemoteTransportError &&
				(error.failure === "network_lost" ||
					error.failure === "deadline_exceeded")
			) {
				throw new ExecutionLaunchUncertainError(
					"remote detached launch response was uncertain",
				);
			}
			// The command ran and failed, so nothing was left running.
			if (
				error instanceof RemoteTransportError &&
				error.failure === "remote_exit"
			) {
				recordRemoteBroughtNothing(request.workspace.canonicalPath);
				await this.options.account.releaseResult(ref, "never_started");
			}
			throw error;
		}
	}

	async observe(ref: ExecutionTargetRef): Promise<ExecutionObservation> {
		const leaseRef = await this.ownLease(ref);
		const connection = await this.options.account.connection(leaseRef);
		if (!connection) {
			const lease = await this.options.account.observe(leaseRef);
			const phase = String(lease?.observedShape?.phase ?? "unknown");
			return phase === "absent"
				? { state: "absent", observedShape: lease?.observedShape ?? undefined }
				: {
						state: "starting",
						observedShape: lease?.observedShape ?? undefined,
					};
		}
		const transport = this.transport(connection);
		const remote = paths(leaseRef, this.remoteRoot);
		if (!ref.evidenceSecretsUnavailable) {
			await this.syncArtifacts(
				transport,
				remote,
				ref.runDir,
				ref.secretEnvironment,
			);
		}
		const observed = await this.remoteObservation(transport, remote);
		return {
			...observed,
			observedShape: {
				...(connection.lease.observedShape ?? {}),
				...(ref.evidenceSecretsUnavailable
					? { evidenceSync: "blocked_secret_unavailable" }
					: {}),
			},
		};
	}

	async control(
		ref: ExecutionTargetRef,
		command: ExecutionControl,
	): Promise<void> {
		const leaseRef = await this.ownLease(ref);
		const { transport } = await this.readyTransport(leaseRef);
		const remote = paths(leaseRef, this.remoteRoot);
		const encoded = Buffer.from(JSON.stringify(command)).toString("base64");
		await transport.run([
			...remoteBun("bun"),
			"run",
			remote.runtime,
			"control",
			remote.runDir,
			encoded,
		]);
		if (!ref.evidenceSecretsUnavailable) {
			await this.syncArtifacts(
				transport,
				remote,
				ref.runDir,
				ref.secretEnvironment,
			);
		}
	}

	async collect(ref: ExecutionTargetRef): Promise<CollectExecutionResult> {
		const leaseRef = await this.ownLease(ref);
		if (!ref.workspace)
			throw new Error("RunPod collection has no canonical workspace");
		if (ref.evidenceSecretsUnavailable) {
			throw new RemoteEvidenceSecretsUnavailableError();
		}
		await this.options.account.command(
			leaseRef,
			`${ref.owner.ownerKey}/phase/collecting`,
			{ type: "phase", phase: "collecting" },
		);
		const { connection, transport } = await this.readyTransport(leaseRef);
		const remote = paths(leaseRef, this.remoteRoot);
		await this.syncArtifacts(
			transport,
			remote,
			ref.runDir,
			ref.secretEnvironment,
		);
		const collected = await transport.run(
			[
				...remoteBun("bun"),
				"run",
				remote.runtime,
				"collect",
				remote.workspace,
				remote.runDir,
				remote.stage,
			],
			{ timeoutMs: 10 * 60_000 },
		);
		const manifest = JSON.parse(collected.stdout) as {
			collectionPath: string;
			digest: string;
		};
		if (!/^[a-f0-9]{64}$/.test(manifest.digest)) {
			throw new Error("remote collection returned an invalid digest");
		}
		const bytes = await transport.download(manifest.collectionPath);
		if (bytes.byteLength > this.maxTransferBytes) {
			throw new Error(
				"remote collection exceeds the configured transfer bound",
			);
		}
		assertCollectionHasNoSecrets(
			bytes,
			ref.secretEnvironment ?? new SecretEnvironment({}),
		);
		// Whole on this machine, once this returns: the Pod no longer has the
		// only copy, whether or not it applies.
		const result = await keepDownload({
			runDir: ref.runDir,
			digest: manifest.digest,
			bytes,
			maxTransferBytes: this.maxTransferBytes,
		});
		await this.options.account.releaseResult(leaseRef, "downloaded");
		await applyRemoteCollection({
			...result,
			canonicalPath: ref.workspace.canonicalPath,
			runDir: ref.runDir,
		});
		return { observedShape: connection.lease.observedShape };
	}

	/** The run's finalization left its result on the Pod. */
	async keepingResult(ref: ExecutionTargetRef, gaveUp: boolean): Promise<void> {
		await this.options.account.noteResultKept(
			await this.ownLease(ref),
			gaveUp ? "collect_gave_up" : "collect_retrying",
		);
	}

	/** Why the run should be stopped so that its result can be brought back. */
	async stopRequested(ref: ExecutionTargetRef): Promise<string | null> {
		return this.options.account.stopRequested(await this.ownLease(ref));
	}

	async dispose(ref: ExecutionTargetRef): Promise<DisposeExecutionResult> {
		const leaseRef = await this.ownLease(ref);
		const lease = await this.options.account.command(
			leaseRef,
			`${ref.owner.ownerKey}/dispose`,
			{ type: "dispose", reason: "run_finalization" },
		);
		return {
			absenceConfirmed: lease.observedShape?.phase === "absent",
			observedShape: lease.observedShape,
		};
	}

	async inventory(
		refs: readonly ExecutionTargetRef[],
	): Promise<readonly ExecutionInventoryItem[]> {
		const leases = await this.options.account.inventory(this.kind);
		return Promise.all(
			refs.map(async (ref) => {
				const lease = leases.find((item) => item.ref === ref.globalLeaseRef);
				return {
					ownerKey: ref.owner.ownerKey,
					globalLeaseRef: ref.globalLeaseRef,
					observation: lease
						? await this.observe(ref)
						: { state: "absent" as const },
				};
			}),
		);
	}

	async reconcile(
		refs: readonly ExecutionTargetRef[],
	): Promise<ExecutionReconcileReport> {
		await this.options.account.reconcile(this.kind, "execution-target");
		const observations: ExecutionInventoryItem[] = [];
		const errors: { ownerKey: string; code: string }[] = [];
		for (const ref of refs) {
			try {
				observations.push({
					ownerKey: ref.owner.ownerKey,
					globalLeaseRef: ref.globalLeaseRef,
					observation: await this.observe(ref),
				});
			} catch (error) {
				errors.push({
					ownerKey: ref.owner.ownerKey,
					code: remoteErrorCode(error),
				});
			}
		}
		return { observations, errors };
	}

	private get maxTransferBytes(): number {
		return this.options.maxTransferBytes ?? DEFAULT_TRANSFER_BYTES;
	}

	private requireLease(ref: string | null): string {
		if (!ref) throw new Error("RunPod target has no durable global lease link");
		return ref;
	}

	/** The lease ref, when the account recorded it for exactly this owner and run. */
	private async ownLease(target: {
		globalLeaseRef: string | null;
		owner: { projectId: string; runId: string };
	}): Promise<string> {
		const ref = this.requireLease(target.globalLeaseRef);
		const owner = await this.options.account.leaseOwner(ref);
		if (
			owner &&
			(owner.projectId !== target.owner.projectId ||
				owner.runId !== target.owner.runId)
		)
			throw new ForeignRemoteError(
				"this run names a RunPod lease the account recorded for another project or run, so it is not touched",
			);
		return ref;
	}

	private transport(
		connection: RunPodLeaseConnection,
	): RunPodExecutionTransport {
		return this.options.transport
			? this.options.transport(connection)
			: new RunPodSshTransport({
					endpoint: connection.endpoint,
					commandTimeoutMs: 10 * 60_000,
					maxOutputBytes: Math.ceil(this.maxTransferBytes * 1.5),
					isPodPresent: (podId) => this.options.account.podPresent(podId),
				});
	}

	private async readyTransport(ref: string): Promise<{
		connection: RunPodLeaseConnection;
		transport: RunPodExecutionTransport;
	}> {
		const deadline =
			Date.now() + (this.options.readinessMs ?? DEFAULT_READINESS_MS);
		const { stopping } = this.options.account;
		for (let attempt = 1; ; attempt++) {
			if (stopping?.aborted)
				throw new Error("RunPod readiness wait given up: mfw is stopping");
			const connection = await this.options.account.connection(ref);
			if (connection) {
				const transport = this.transport(connection);
				await transport.waitUntilReady(deadline, {
					delayMs: readinessDelayMs,
					signal: stopping,
				});
				if (connection.lease.requestedShape.image === MFW_RUNPOD_CPU_IMAGE) {
					await transport.run(mfwRunPodCpuBootstrapCommand(), {
						timeoutMs: Math.max(1, deadline - Date.now()),
					});
					await transport.run(["test", "-f", MFW_RUNPOD_CPU_READY_PATH], {
						timeoutMs: Math.max(1, deadline - Date.now()),
					});
				}
				return { connection, transport };
			}
			const lease = await this.options.account.observe(ref);
			if (lease?.observedShape?.phase === "absent") {
				throw new RemoteTransportError(
					"pod_absent",
					"RunPod Pod became absent before remote transport was ready",
				);
			}
			if (Date.now() >= deadline)
				throw new Error("RunPod readiness deadline elapsed");
			await this.pause(
				Math.min(readinessDelayMs(attempt), deadline - Date.now()),
			);
		}
	}

	private async pause(ms: number): Promise<void> {
		if (this.options.sleep) return this.options.sleep(ms);
		await sleepUnless(ms, this.options.account.stopping);
	}

	private async remoteObservation(
		transport: RunPodExecutionTransport,
		remote: RemotePaths,
	): Promise<ExecutionObservation> {
		const result = await transport.run([
			...remoteBun("bun"),
			"run",
			remote.runtime,
			"observe",
			remote.runDir,
		]);
		const value = JSON.parse(result.stdout) as {
			state?: string;
			exit?: string;
		};
		if (value.state === "running") return { state: "running" };
		if (value.state === "exited") {
			const exit = /^exit:(\d+)$/.exec(value.exit ?? "");
			const killed = /^killed:(.+)$/.exec(value.exit ?? "");
			return {
				state: "exited",
				...(exit ? { exitCode: Number(exit[1]) } : {}),
				...(killed ? { killReason: killed[1] } : {}),
			};
		}
		return { state: "unknown" };
	}

	private async syncArtifacts(
		transport: RunPodExecutionTransport,
		remote: RemotePaths,
		localRunDir: string,
		secrets: SecretEnvironment | undefined,
	): Promise<void> {
		await syncRemoteArtifacts(
			transport,
			remote.runDir,
			localRunDir,
			secrets,
			this.maxTransferBytes,
		);
	}
}

export function createRunPodExecutionTarget(
	options: RunPodExecutionTargetOptions,
): RunPodExecutionTarget {
	return new RunPodExecutionTarget(options);
}
