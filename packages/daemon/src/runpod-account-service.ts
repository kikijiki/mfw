import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
	ExecutionAccountServicePort,
	ProviderLease,
	ProviderLeaseCommand,
	ProviderLeaseIntent,
} from "./execution-target.ts";
import type { DeletedPod } from "./host-notes.ts";
import type { Logger } from "./log.ts";
import {
	type EphemeralRunPodSshKey,
	generateEphemeralRunPodSshKey,
	loadEphemeralRunPodSshKey,
	RemoteTransportError,
	type RunPodSshEndpoint,
	scanRunPodDirectSshHostKey,
} from "./remote-agent-host.ts";
import type { RunPodCorePort } from "./resources/runpod-bridge.ts";
import {
	RunPodAccountStore,
	type RunPodAccountStoreOptions,
	type RunPodCleanupRecord,
	type RunPodHeldRecord,
	type RunPodLeaseRecord,
	type RunPodOperationState,
	type RunPodOperatorSettingsRecord,
} from "./runpod-account-store.ts";
import {
	type RunPodAccountBalance,
	RunPodApiError,
	type RunPodPod,
} from "./runpod-client.ts";
import {
	CAP_HELD,
	CAP_UNLISTED,
	CAP_UNPRICED_HELD,
	HELD_REFUSAL,
	type HeldFacts,
	type HeldLimit,
	type HeldOwnerNow,
	type HeldVerdict,
	heldDeleteRefusal,
	judgeHeld,
	LOOK_STEP_MS,
	UNLISTED_CONFIRM_MS,
} from "./runpod-held.ts";
import {
	decodeRunPodOwnership,
	encodeRunPodOwnership,
	makeRunPodOwnership,
	RUNPOD_OWNERSHIP_ENV,
	type RunPodOwnershipMetadata,
	sameRunPodOwnership,
} from "./runpod-ownership.ts";
import {
	type EnabledRunPodMachinePolicy,
	effectiveRunPodPolicy,
	enforceRunPodAccountCaps,
	enforceRunPodRequest,
	isRunPodShapeVerified,
	type ObservedRunPodShape,
	type RunPodMachinePolicy,
	RunPodMachinePolicySchema,
	type RunPodMachineSafety,
	RunPodMachineSafetySchema,
	RunPodPlacementRequestSchema,
	type RunPodProjectPolicy,
	runPodShapeViolations,
} from "./runpod-policy.ts";

const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;
/** How often held Pods are looked over, however far apart the passes are. */
const WATCH_BEAT_MS = 60_000;
/** A hold's watched time is not written more often than this. */
const WATCH_WRITE_MS = 30_000;

/** What a run of looks covers: when the latest was, and how much time. */
interface Covered {
	lastAt: number;
	coveredMs: number;
}

/** The looks so far and one at `now`, which adds the time since the last. */
const covering = (before: Covered | null, now: number): Covered => ({
	lastAt: now,
	coveredMs: before
		? before.coveredMs +
			Math.min(Math.max(0, now - before.lastAt), LOOK_STEP_MS)
		: 0,
});
const UNBOUND_GATE =
	"a RunPod Pod's record names no project repository: mfw leaves it running and does nothing to it";
const CAP_OVER =
	"the RunPod account is over its hard caps and the Pods left over are ones mfw may not delete: the caps are not being enforced";
const CAP_UNPRICED =
	"a RunPod Pod mfw may not delete has no trustworthy price: the spend cap cannot be enforced in full";
const CAP_ZERO_PRICE =
	"RunPod lists a Pod at a price of 0, which mfw does not take as free: the spend cap cannot be enforced in full";
const UNLISTED_REFUSAL =
	"RunPod's latest listing did not include this Pod, and a run's result may be only on it: mfw concludes nothing from one listing, and has not deleted it.";
const CANNOT_TELL_REFUSAL =
	"mfw will not delete this Pod: its project is not attached, so mfw cannot tell whether a run's result is only on it.";
/** A run's own end: the run's record says what became of its Pod. */
const TEARDOWN_REASONS: ReadonlySet<string> = new Set([
	"run_finalization",
	"prepare_failed",
	"project_link_failed",
]);
/** The newest deletes a desk is told of. */
const MAX_TOLD_DELETIONS = 100;
const CAP_CLEANUP =
	"a RunPod cleanup failed, so the account's hard caps are not being enforced until it succeeds";

const stoppedError = () =>
	new RunPodControlPlaneError(
		"shutting_down",
		"the RunPod account service has stopped",
	);

/** The Pods one reconcile pass leaves alone, and why. */
class KeptPods {
	readonly ids = new Set<string>();
	/** Some owner is configured but cannot attach: the pass is not complete. */
	unavailable = false;
	/** Some record names no owner mfw may act for. */
	unbound = false;

	/** A Pod that may hold a result: left alone, and the pass is complete. */
	holds(podId: string): void {
		this.ids.add(podId);
	}

	keep(podId: string, why: { unbound?: boolean }): void {
		this.ids.add(podId);
		if (why.unbound) this.unbound = true;
		else this.unavailable = true;
	}
}

function sshPublicKeyMaterial(value: string | null | undefined): string | null {
	if (!value) return null;
	const [algorithm, encoded] = value.trim().split(/\s+/);
	if (
		!algorithm ||
		!encoded ||
		!algorithm.startsWith("ssh-") ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
	) {
		return null;
	}
	return `${algorithm} ${encoded}`;
}

function sameSshPublicKey(
	observed: string | undefined,
	expected: string | null | undefined,
): boolean {
	const observedMaterial = sshPublicKeyMaterial(observed);
	const expectedMaterial = sshPublicKeyMaterial(expected);
	return observedMaterial !== null && observedMaterial === expectedMaterial;
}

export class RunPodControlPlaneError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "RunPodControlPlaneError";
	}
}

export interface RunPodGateStatus {
	open: boolean;
	reason: string | null;
	changedAt: number;
}

/** Independent from the local/global scheduler switch: this gates only remote dispatch. */
export class RunPodDispatchGate {
	private value: RunPodGateStatus = {
		open: false,
		reason: "RunPod inventory has not been reconciled",
		changedAt: Date.now(),
	};

	status(): RunPodGateStatus {
		return { ...this.value };
	}

	readonly gate = (): { reason: string } | null =>
		this.value.open
			? null
			: { reason: this.value.reason ?? "RunPod dispatch closed" };

	close(reason: string): void {
		this.value = { open: false, reason, changedAt: Date.now() };
	}

	open(): void {
		this.value = { open: true, reason: null, changedAt: Date.now() };
	}
}

export interface RunPodAccountServiceOptions {
	mfwHome: string;
	policy: RunPodMachinePolicy;
	client: RunPodProviderClient;
	log: Logger;
	projectPolicy?: (projectId: string) => RunPodProjectPolicy | undefined;
	/**
	 * Whether a record's owner says which project AND repository it is
	 * (`project-binding.ts`). One that does not is never deleted, adopted or
	 * commanded except by the owner's own confirmed cleanup, whatever detach
	 * record names it. Default: every owner does.
	 */
	isBoundOwner?: (owner: { projectId: string; runId: string }) => boolean;
	/** Joins provider ownership to an attached project DB when one is available. */
	resolveOwner?: (
		owner: RunPodOwnershipMetadata,
		leaseRef: string | null,
		projectNameHint?: string,
	) => Promise<RunPodOwnerResolution>;
	absenceAttempts?: number;
	absenceDelayMs?: number;
	sshKeygenPath?: string;
	/** How long one mutation lease lasts; the account store's own by default. */
	mutationLockMs?: number;
	sshKeyBootstrap?: (
		identifier: string,
		directory: string,
		mode: "create" | "load",
	) => Promise<EphemeralRunPodSshKey>;
	resolveSshHostKey?: (host: string, port: number) => Promise<string>;
	/** The resource core: account capacity and the durable cleanup record. */
	core?: RunPodCorePort;
	/** How often held Pods are looked over between passes. */
	watchBeatMs?: number;
}

export type RunPodOwnerResolution =
	/** `holdsResult`: the project's records say a result may be only on the Pod. */
	| { state: "active"; projectName: string; holdsResult: boolean }
	| {
			state: "ended";
			projectName: string;
			holdsResult: boolean;
			resumeFinalization: () => void;
	  }
	/**
	 * Nothing here is about to bring the result back: the run is settled without
	 * it, or is left alone until the owner acts.
	 */
	| {
			state: "holding";
			projectName: string;
			reason: "result_not_recorded" | "waits_for_owner";
	  }
	| {
			state: "unavailable";
			projectName: string;
			/** `records_unreadable`: attached, and not readable on this look. */
			reason: "project_unavailable" | "records_unreadable";
			/** The record names no project and repository, nor a run any attached project records. */
			unbound?: boolean;
	  }
	| {
			state: "unrecoverable";
			projectName: string | null;
			reason:
				| "project_missing"
				| "run_missing"
				| "identity_mismatch"
				| "terminal";
	  };

/** A Pod held for a result, what mfw says of it now, and what it costs. */
export interface RunPodHeldPod {
	podId: string;
	projectId: string;
	projectName: string;
	runId: string;
	since: number;
	/** What was found on this look. */
	facts: HeldFacts;
	/** What mfw makes of it (`runpod-held.ts`). */
	verdict: HeldVerdict;
	hourlyUsd: number | null;
	spentUsd: number | null;
	spendLimitUsd: number | null;
	runtimeLimitMinutes: number | null;
	overSpend: boolean;
	overRuntime: boolean;
}

/** How a run stands, in the terms its held Pod is judged in. */
function ownerNow(owner: RunPodOwnerResolution | null): HeldOwnerNow {
	if (!owner) return "not_asked";
	switch (owner.state) {
		case "active":
			return "working";
		case "ended":
			return "bringing_back";
		case "holding":
			return owner.reason === "waits_for_owner"
				? "waits_for_owner"
				: "run_over";
		case "unavailable":
			if (owner.unbound) return "no_record";
			return owner.reason === "records_unreadable"
				? "unreadable"
				: "not_attached";
		case "unrecoverable":
			return owner.reason === "terminal" ? "run_over" : "no_record";
	}
}

/** The limits a lease's violations amount to. A wrong key is none of them. */
function limitsOf(violations: readonly string[]): HeldLimit[] {
	const found = new Set<HeldLimit>();
	for (const violation of violations) {
		if (violation === "ssh_bootstrap_mismatch") continue;
		found.add(
			violation === "runtime_limit_reached"
				? "runtime"
				: violation === "spend_limit_reached"
					? "spend"
					: "policy",
		);
	}
	return (["runtime", "spend", "policy"] as const).filter((limit) =>
		found.has(limit),
	);
}

/** What the delete gate knows of one Pod. */
interface HeldAnswer {
	hold: RunPodHeldRecord | null;
	/** Why it must not be deleted, or null when it may be. */
	refusal: string | null;
}

export interface RunPodProviderClient {
	credentialReady(): Promise<boolean>;
	getAccountBalance(): Promise<RunPodAccountBalance>;
	listPods(): Promise<RunPodPod[]>;
	createPod(input: {
		name: string;
		request: import("./runpod-policy.ts").RunPodPlacementRequest;
		createEnv: Readonly<Record<string, string>>;
	}): Promise<RunPodPod>;
	deletePod(podId: string): Promise<void>;
}

export interface RunPodLeaseConnection {
	lease: ProviderLease;
	endpoint: RunPodSshEndpoint;
}

export interface RunPodAccountStatus {
	enabled: boolean;
	credentialReady: boolean;
	gate: RunPodGateStatus;
	accountId: string;
	dbPath: string;
	lastInventoryAt: number | null;
	lastInventoryError: string | null;
	livePods: number;
	liveHourlyBurn: number | null;
	lastReconcileAt: number | null;
	lastReconcileError: string | null;
	cleanupPending: number;
}

export type RunPodOwnershipClassification =
	| "owned_tracked"
	| "owned_untracked"
	| "foreign_account"
	| "unknown";

export type RunPodPriceBasis = "listing" | "last_listed" | "gone" | "ended";

export interface RunPodAccountReadModel {
	enabled: boolean;
	accountId: string;
	credential: {
		ready: boolean;
		checkedAt: number;
		validatedAt: number | null;
		validationError: string | null;
	};
	balance: {
		remainingCredits: number | null;
		currency: "USD";
		source: "RunPod clientBalance";
		inferredFromSpend: false;
		observedAt: number | null;
		checkedAt: number | null;
		fresh: boolean;
		error: string | null;
	};
	gate: RunPodGateStatus;
	settings: {
		version: number;
		dispatchPaused: boolean;
		updatedAt: number;
		updatedBy: string;
		reason: string;
		policy: RunPodMachinePolicy;
	};
	inventory: {
		observedAt: number | null;
		cause: string | null;
		fresh: boolean;
		error: string | null;
		podCount: number;
	};
	reconcile: {
		lastAttemptAt: number | null;
		lastError: string | null;
		cleanupPending: number;
	};
	policy: {
		hard: Record<string, unknown> | null;
	};
	pods: Array<{
		podId: string;
		name: string;
		desiredStatus: string;
		live: boolean;
		ownership: RunPodOwnershipClassification;
		projectId: string | null;
		projectName: string | null;
		taskId: string | null;
		runId: string | null;
		attempt: number | null;
		ownerKey: string | null;
		ownershipFingerprint: string | null;
		leaseRef: string | null;
		phase: string;
		/** A run's result may be only on it: mfw will not delete it. */
		resultHeld: boolean;
		requestedShape: Record<string, unknown> | null;
		actualShape: ObservedRunPodShape;
		ceilings: {
			hard: Record<string, unknown> | null;
			effective: Record<string, unknown> | null;
		};
		/**
		 * What the prices of this row are: of the latest listing; the last
		 * listed, of a Pod it left out that may still be billing; the last
		 * listed, of a Pod with a result on it that is taken as gone; or of one
		 * that ended with nothing on it and bills no more.
		 */
		priceBasis: RunPodPriceBasis;
		costPerHr: number | null;
		adjustedCostPerHr: number | null;
		hourlyBurn: number | null;
		estimatedRuntimeHours: number;
		estimatedInfrastructureCost: number | null;
		lifecycleAttempts: { teardown: number; cleanup: number };
		cleanup: {
			pending: boolean;
			requestedAt: number | null;
			pendingAgeMs: number | null;
			absenceConfirmedAt: number | null;
			lastError: string | null;
		};
	}>;
	costs: {
		providerInfrastructure: {
			label: "RunPod infrastructure";
			costPerHr: number | null;
			adjustedCostPerHr: number | null;
			hourlyBurn: number | null;
			estimatedCost: number | null;
			/** Pods in the hourly sums at a last listed price, not a current one. */
			lastListedPods: number;
		};
		agentTokens: {
			label: "Agent tokens";
			includedInInfrastructureCost: false;
			cost: null;
		};
	};
	historicalBilling: {
		available: false;
		key: "podId";
		gatesLiveSafety: false;
		records: [];
	};
	audit: Array<{
		id: number;
		kind: string;
		leaseRef: string | null;
		operationId: string | null;
		detail: Record<string, unknown>;
		createdAt: number;
	}>;
}

interface Inventory {
	pods: RunPodPod[];
	metadata: Map<string, RunPodOwnershipMetadata | null>;
	observedAt: number;
	cause: string;
}

interface InventoryInspection {
	untrackedOwned: Array<{
		pod: RunPodPod;
		metadata: RunPodOwnershipMetadata;
		encoded: string;
	}>;
}

function leaseRef(ownerKey: string): string {
	return `runpod_${createHash("sha256").update(ownerKey).digest("hex").slice(0, 32)}`;
}

function podHourlyPrice(pod: RunPodPod): number | null {
	// Nominal price is the conservative cap input. Savings may disappear.
	return pod.costPerHr ?? pod.adjustedCostPerHr;
}

/** The price a listing gives a Pod, or null: none, or 0, which is not taken as free. */
function listedPrice(pod: RunPodPod): number | null {
	return podHourlyPrice(pod) || null;
}

/**
 * What a lease's Pod is taken to cost an hour while no listing gives it a price:
 * the last one that did, or, for a Pod never priced, the most its run may pay
 * for one. Null while no Pod of it is known. An estimate: it is never shown as
 * the Pod's price, and no Pod is deleted on it.
 */
function estimatedPrice(lease: RunPodLeaseRecord): number | null {
	return (
		lease.lastPricedHourly ||
		lease.observedShape?.hourlyPrice ||
		(lease.providerPodId === null ? null : lease.quotedHourlyPrice) ||
		null
	);
}

function rawFinite(
	raw: Readonly<Record<string, unknown>> | undefined,
	key: string,
): number | null {
	const value = raw?.[key];
	const number = typeof value === "string" ? Number(value) : value;
	return typeof number === "number" && Number.isFinite(number) ? number : null;
}

export function observedRunPodShape(pod: RunPodPod): ObservedRunPodShape {
	const rawCloud = pod.raw?.cloudType;
	const cloud =
		rawCloud === "SECURE" || rawCloud === "COMMUNITY"
			? rawCloud
			: typeof pod.machine?.secureCloud === "boolean"
				? pod.machine.secureCloud
					? "SECURE"
					: "COMMUNITY"
				: null;
	const gpuType =
		(typeof pod.machine?.gpuTypeId === "string"
			? pod.machine.gpuTypeId
			: null) ?? (typeof pod.gpu?.id === "string" ? pod.gpu.id : null);
	const gpuCount =
		typeof pod.gpu?.count === "number" && Number.isFinite(pod.gpu.count)
			? pod.gpu.count
			: rawFinite(pod.raw, "gpuCount");
	const computeType = pod.cpuFlavorId ? "CPU" : gpuType ? "GPU" : null;
	return {
		computeType,
		offeringId: pod.cpuFlavorId ?? gpuType,
		gpuCount: computeType === "CPU" ? 0 : gpuCount,
		image: pod.image,
		cloud,
		hourlyPrice: podHourlyPrice(pod),
		vcpuCount: pod.vcpuCount,
		memoryInGb: pod.memoryInGb,
	};
}

function isLivePod(pod: RunPodPod): boolean {
	return pod.desiredStatus !== "TERMINATED" && pod.desiredStatus !== "EXITED";
}

function providerLease(lease: RunPodLeaseRecord): ProviderLease {
	return {
		ref: lease.ref,
		targetKind: "runpod",
		ownerKey: lease.owner.ownerKey,
		requestedShape: { ...lease.request },
		observedShape: lease.observedShape
			? {
					...lease.observedShape,
					phase: lease.phase,
					providerPodId: lease.providerPodId,
					verified: ["ready", "staging", "executing", "collecting"].includes(
						lease.phase,
					),
				}
			: {
					phase: lease.phase,
					providerPodId: lease.providerPodId,
					verified: false,
				},
	};
}

function createOperationRequest(
	lease: RunPodLeaseRecord,
): Record<string, unknown> {
	return {
		computeType: lease.request.computeType,
		image: lease.request.image,
		cloud: lease.request.cloud,
		maxHourlyPrice: lease.request.maxHourlyPrice,
	};
}

function isAmbiguousCreateBoundary(
	state: RunPodOperationState | null,
): boolean {
	return state === "submitted" || state === "ambiguous";
}

function safeCode(error: unknown): string {
	if (error instanceof RunPodApiError) return error.code;
	if (error instanceof RunPodControlPlaneError) return error.code;
	return "internal_error";
}

function redactedPodFact(
	pod: RunPodPod,
	metadata: RunPodOwnershipMetadata | null,
): Record<string, unknown> {
	return {
		podId: pod.id,
		desiredStatus: pod.desiredStatus,
		shape: observedRunPodShape(pod),
		costPerHr: pod.costPerHr,
		adjustedCostPerHr: pod.adjustedCostPerHr,
		ownership: metadata
			? {
					projectId: metadata.project,
					runId: metadata.run,
					taskId: metadata.task,
					attempt: metadata.attempt,
					ownerKey: metadata.owner,
				}
			: null,
	};
}

function policyCeilings(
	policy: EnabledRunPodMachinePolicy,
): Record<string, unknown> {
	return {
		maxHourlyPrice: policy.maxHourlyPrice,
		maxGpuCount: policy.maxGpuCount,
		maxConcurrentPods: policy.maxConcurrentPods,
		maxAggregateHourlyPrice: policy.maxAggregateHourlyPrice,
		maxRuntimeMinutes: policy.maxRuntimeMinutes,
		maxRunSpend: policy.maxRunSpend,
	};
}

function effectiveCeilings(
	policy: ReturnType<typeof effectiveRunPodPolicy>,
): Record<string, unknown> {
	return {
		maxHourlyPrice: policy.maxHourlyPrice,
		maxGpuCount: policy.maxGpuCount,
		maxConcurrentPods: policy.maxConcurrentPods,
		maxAggregateHourlyPrice: policy.maxAggregateHourlyPrice,
		maxRuntimeMinutes: policy.maxRuntimeMinutes,
		maxRunSpend: policy.maxRunSpend,
	};
}

export class RunPodAccountService implements ExecutionAccountServicePort {
	readonly gate = new RunPodDispatchGate();
	readonly accountId: string;
	readonly dbPath: string;
	private currentPolicy: RunPodMachinePolicy;
	private operatorSettings: RunPodOperatorSettingsRecord | null = null;
	private store: RunPodAccountStore | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private started = false;
	private mutationQueue: Promise<unknown> = Promise.resolve();
	private lastInventoryAt: number | null = null;
	private lastInventoryError: string | null = null;
	private lastReconcileAt: number | null = null;
	private lastReconcileError: string | null = null;
	private lastCredentialValidationAt: number | null = null;
	private lastCredentialValidationError: string | null = null;
	private credentialChangeInProgress = false;
	private latestInventory: RunPodPod[] = [];
	/** The leases the latest cap pass asked to have their runs stopped. */
	private capsAsked = new Set<string>();
	/**
	 * By hold: what this server's requests that its run stop cover, without a
	 * break in the Pod being past a limit. Not recorded: what an earlier server
	 * asked is not something this one has asked.
	 */
	private readonly asked = new Map<string, Covered>();
	/**
	 * By hold: watched time that could not be written, so that a disk that takes
	 * no writes does not stop the owner being told.
	 */
	private readonly unwritten = new Map<string, Covered>();
	private beat: ReturnType<typeof setInterval> | null = null;
	/** The look the beat has under way. */
	private beating: Promise<void> | null = null;
	/** `stop` has begun: no new work is taken on. */
	private ending = false;
	/** `stop` has ended: no record is opened again. */
	private ended = false;
	/** Aborted when `stop` begins, for what waits on a Pod. */
	private closing = new AbortController();
	/** Other accounts' databases under this home, opened to tell of their holds. */
	private readonly otherStores = new Map<string, RunPodAccountStore>();
	private lockLost: { since: number } | null = null;
	private capProblem: string | null = null;
	private readonly absenceAttempts: number;
	private readonly absenceDelayMs: number;
	private readonly sshKeygenPath: string;

	constructor(private readonly options: RunPodAccountServiceOptions) {
		this.currentPolicy = RunPodMachinePolicySchema.parse(options.policy);
		this.accountId = this.currentPolicy.accountId ?? "default";
		this.dbPath = RunPodAccountStore.path(options.mfwHome, this.accountId);
		this.absenceAttempts = options.absenceAttempts ?? 4;
		this.absenceDelayMs = options.absenceDelayMs ?? 250;
		this.sshKeygenPath =
			options.sshKeygenPath ?? Bun.which("ssh-keygen") ?? "/usr/bin/ssh-keygen";
		if (!this.currentPolicy.enabled)
			this.gate.close("RunPod is disabled by machine policy");
	}

	get policy(): RunPodMachinePolicy {
		return this.currentPolicy;
	}

	private openGate(): void {
		if (this.credentialChangeInProgress) {
			this.gate.close(
				"RunPod credential change is awaiting provider validation and reconciliation",
			);
			return;
		}
		if (this.operatorSettings?.dispatchPaused) {
			this.gate.close("RunPod dispatch is paused by the operator");
			return;
		}
		this.gate.open();
	}

	/** Aborted once the service is stopping: a wait for a Pod gives up. */
	get stopping(): AbortSignal {
		return this.closing.signal;
	}

	private assertRunning(): void {
		if (this.ended) throw stoppedError();
	}

	private async accountStore(): Promise<RunPodAccountStore> {
		this.assertRunning();
		if (!this.store) {
			const store = await RunPodAccountStore.open(
				this.options.mfwHome,
				this.accountId,
				this.storeOptions(),
			);
			store.afterAbsent = (lease) => this.reportAbsent(lease);
			this.store = store;
		}
		return this.store;
	}

	/**
	 * Since when a mutation lease has run out, or been taken, with none renewed
	 * after it; null while leases hold. Said on a desk (`host-notes.ts`).
	 */
	lockTrouble(): { since: number } | null {
		return this.lockLost;
	}

	private storeOptions(): RunPodAccountStoreOptions {
		return {
			...(this.options.mutationLockMs
				? { lockMs: this.options.mutationLockMs }
				: {}),
			onLockSound: () => {
				this.lockLost = null;
			},
			onLockTrouble: ({ error, lapsed }) => {
				if (lapsed) this.lockLost ??= { since: Date.now() };
				const { code } = error as { code?: unknown };
				const facts = {
					code: typeof code === "string" ? code : safeCode(error),
				};
				if (lapsed)
					this.options.log.error(
						facts,
						"the RunPod mutation lock ran out or was taken while its holder was at work",
					);
				else
					this.options.log.warn(
						facts,
						"the RunPod mutation lock could not be renewed; it is tried again",
					);
			},
		};
	}

	/**
	 * The record stays open if this fails, keeping the capacity held, and the
	 * next reconcile retries. The provider-side result has already committed.
	 */
	private async reportAbsent(lease: RunPodLeaseRecord): Promise<void> {
		try {
			await this.options.core?.absent(lease.ref, lease.ownershipEncoded);
		} catch (error) {
			this.options.log.warn(
				{ leaseRef: lease.ref, code: safeCode(error) },
				"RunPod cleanup record could not be closed yet",
			);
		}
	}

	/** Persist explicit project intent before its config entry disappears. */
	async markProjectDetached(
		projectId: string,
		projectName: string,
	): Promise<void> {
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.withMutationLock(async () => {
				await store.markProjectDetached(projectId, projectName);
				await store.audit({
					kind: "project_detached",
					detail: { projectId, projectName },
				});
			});
		});
	}

	/** Exact stable-identity reattachment supersedes an old detach intent. */
	async markProjectReattached(
		projectId: string,
		projectName: string,
	): Promise<void> {
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.withMutationLock(async () => {
				const detached = await store.getDetachedProject(projectId);
				if (!detached) return;
				await store.clearDetachedProject(projectId);
				await store.audit({
					kind: "project_reattached",
					detail: { projectId, projectName },
				});
			});
		});
	}

	private async resolveOwner(
		metadata: RunPodOwnershipMetadata,
		leaseRef: string | null,
		projectNameHint?: string,
	): Promise<RunPodOwnerResolution | null> {
		if (this.unbound({ projectId: metadata.project, runId: metadata.run }))
			return {
				state: "unavailable",
				projectName: "",
				reason: "project_unavailable",
				unbound: true,
			};
		const resolution = this.options.resolveOwner
			? await this.options.resolveOwner(metadata, leaseRef, projectNameHint)
			: null;
		// An attached project is authoritative even over a stale tombstone; only the
		// exact stable id in durable detach state turns retention into cleanup.
		if (resolution && resolution.state !== "unavailable") return resolution;
		const detached = await (await this.accountStore()).getDetachedProject(
			metadata.project,
		);
		if (!detached) return resolution;
		return {
			state: "unrecoverable",
			projectName: detached.projectName,
			reason: "project_missing",
		};
	}

	private unbound(owner: { projectId: string; runId: string }): boolean {
		return this.options.isBoundOwner?.(owner) === false;
	}

	/** Close remote dispatch over an owner mfw may not act for, saying which case it is. */
	private closeForOwner(owner: {
		projectName: string;
		unbound?: boolean;
	}): void {
		this.gate.close(
			owner.unbound
				? UNBOUND_GATE
				: `RunPod owner project '${owner.projectName}' is configured but unavailable`,
		);
	}

	/** The Pod id the account recorded for a run's lease, or null. */
	async podIdOfLease(leaseRef: string): Promise<string | null> {
		if (!this.policy.enabled) return null;
		const store = await this.accountStore();
		return (await store.getLease(leaseRef))?.providerPodId ?? null;
	}

	/**
	 * Whom the account recorded a lease for, and the Pod it got. A lease ref
	 * comes from a project's database, so nothing is done with one before this.
	 */
	async leaseOwner(leaseRef: string): Promise<{
		projectId: string;
		runId: string;
		podId: string | null;
	} | null> {
		if (!this.policy.enabled) return null;
		const lease = await (await this.accountStore()).getLease(leaseRef);
		return lease
			? {
					projectId: lease.owner.projectId,
					runId: lease.owner.runId,
					podId: lease.providerPodId,
				}
			: null;
	}

	/**
	 * Every Pod mfw deleted lately other than at a run's own end or at the
	 * owner's click, with whose each was and why: what the desk is told.
	 */
	async deletions(
		sinceMs: number,
	): Promise<(DeletedPod & { projectId: string })[]> {
		if (!this.policy.enabled) return [];
		const store = await this.accountStore();
		const out: (DeletedPod & { projectId: string })[] = [];
		const told = (await store.completedDeletes(sinceMs)).filter(
			(d) => !d.byOwner && !TEARDOWN_REASONS.has(d.reason),
		);
		for (const d of told.slice(0, MAX_TOLD_DELETIONS)) {
			const lease = d.leaseRef ? await store.getLease(d.leaseRef) : null;
			out.push({
				podId: d.podId,
				why: d.leaseRef ? d.reason : "untracked",
				at: d.at,
				projectId:
					lease?.owner.projectId ??
					(await store.getCleanup(d.podId))?.projectId ??
					"",
			});
		}
		return out;
	}

	/**
	 * Record that a run's result may from now be only on its Pod. Called before
	 * the remote agent can start; it throws when it cannot be recorded.
	 */
	async holdResult(leaseRef: string): Promise<void> {
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.withMutationLock(async () => {
				const lease = await store.getLease(leaseRef);
				if (!lease) throw new Error(`unknown RunPod lease ${leaseRef}`);
				await store.holdResult({
					subject: lease.ref,
					leaseRef: lease.ref,
					ownerKey: lease.owner.ownerKey,
					projectId: lease.owner.projectId,
					projectName: lease.owner.projectName,
					runId: lease.owner.runId,
				});
			});
		});
	}

	/**
	 * The one way a hold ends: the result is whole on this machine, or no agent
	 * ever ran, so there is none.
	 */
	async releaseResult(
		leaseRef: string,
		why: "downloaded" | "never_started",
	): Promise<void> {
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.withMutationLock(async () => {
				const lease = await store.getLease(leaseRef);
				await store.releaseResult(
					leaseRef,
					lease?.owner.ownerKey ?? leaseRef,
					why,
				);
			});
		});
	}

	/** The run's finalization left its result on the Pod. */
	async noteResultKept(
		leaseRef: string,
		why: "collect_retrying" | "collect_gave_up",
	): Promise<void> {
		await this.holdResult(leaseRef);
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.setHeldCollect(leaseRef, {
				at: Date.now(),
				gaveUp: why === "collect_gave_up",
			});
		});
	}

	/**
	 * Why a run should be stopped so that its result can be brought back: what
	 * its Pod is past right now, or that the latest cap pass asked for it. It is
	 * worked out each time and never stored.
	 */
	async stopRequested(leaseRef: string): Promise<HeldLimit | null> {
		if (!this.policy.enabled) return null;
		const store = await this.accountStore();
		const lease = await store.getLease(leaseRef);
		if (!lease) return null;
		const hold = await store.openHold(leaseRef, lease.owner.ownerKey);
		if (!hold) return null;
		const limits = this.limitsNow(lease, this.latestPodOf(lease));
		const key = this.holdKey(store, hold);
		if (limits.length === 0) {
			this.asked.delete(key);
			return null;
		}
		await this.countWatched(store, hold);
		this.asked.set(key, covering(this.asked.get(key) ?? null, Date.now()));
		return limits[0] ?? null;
	}

	/** A hold taken again after it ended is another hold. */
	private holdKey(store: RunPodAccountStore, hold: RunPodHeldRecord): string {
		return `${store.path}\n${hold.subject}\n${hold.since}`;
	}

	/** One more look at a hold whose Pod is past a limit. */
	private async countWatched(
		store: RunPodAccountStore,
		hold: RunPodHeldRecord,
	): Promise<void> {
		const now = Date.now();
		const before = this.watchedOf(store, hold);
		const since = before ? now - before.lastAt : null;
		if (since !== null && since >= 0 && since < WATCH_WRITE_MS) return;
		const watched = covering(before, now);
		const key = this.holdKey(store, hold);
		try {
			await store.setHeldWatched(hold.subject, hold.since, watched);
			this.unwritten.delete(key);
		} catch (error) {
			// A request that the run stop must not fail over this.
			this.unwritten.set(key, watched);
			this.options.log.warn(
				{ code: safeCode(error) },
				"how long a held RunPod Pod has been watched could not be written",
			);
		}
	}

	/** The looks at a hold so far, written or not. */
	private watchedOf(
		store: RunPodAccountStore,
		hold: RunPodHeldRecord,
	): Covered | null {
		return this.unwritten.get(this.holdKey(store, hold)) ?? hold.watched;
	}

	/**
	 * Looks over every hold of an account, after a pass, finished or not: what
	 * stops one pass must not stop the owner being told. It only ever adds: that
	 * a Pod is past nothing is for a whole pass to say (`dateHolds`).
	 */
	private async watchHolds(
		store: RunPodAccountStore,
		current: boolean,
	): Promise<void> {
		for (const hold of await store.openHolds()) {
			const lease = hold.leaseRef ? await store.getLease(hold.leaseRef) : null;
			if (!lease) continue;
			const listed = current ? this.latestPodOf(lease) : null;
			if (this.limitsShown(lease, current, listed).length > 0)
				await this.countWatched(store, hold);
		}
	}

	/**
	 * What a held Pod's note says it is past. Of an account mfw is not checking,
	 * the current policy and caps say nothing.
	 */
	private limitsShown(
		lease: RunPodLeaseRecord,
		current: boolean,
		listed: RunPodPod | null,
	): HeldLimit[] {
		return current
			? this.limitsNow(lease, listed)
			: this.heldLimits(lease, null, false);
	}

	/** The same between passes, which may be an hour apart. Asks RunPod nothing. */
	private lookOver(): void {
		if (this.beating || this.ending) return;
		this.beating = this.heldStores()
			.then(async (stores) => {
				for (const { store, current } of stores)
					await this.watchHolds(store, current);
			})
			.catch((error) => {
				this.options.log.warn(
					{ code: safeCode(error) },
					"RunPod Pods held for a result could not be looked over",
				);
			})
			.finally(() => {
				this.beating = null;
			});
	}

	/** The leases of a project that still hold a result, attached or not. */
	async heldLeases(
		projectIds: ReadonlySet<string>,
		projectName: string,
	): Promise<string[]> {
		if (!this.policy.enabled) return [];
		return (await (await this.accountStore()).openHolds()).flatMap((hold) =>
			hold.leaseRef &&
			(projectIds.has(hold.projectId) || hold.projectName === projectName)
				? [hold.leaseRef]
				: [],
		);
	}

	/**
	 * The Pods to tell the owner about, each judged on what is true now
	 * (`runpod-held.ts`): by this account's latest look, by what the run's
	 * project says at this moment, and by the limits as they stand. It reads
	 * every account database under this home, so a hold is told of with RunPod
	 * turned off, or set up for another account. Changes nothing.
	 */
	async heldPods(): Promise<RunPodHeldPod[]> {
		const out: RunPodHeldPod[] = [];
		for (const { store, current } of await this.heldStores()) {
			for (const hold of await store.openHolds()) {
				const report = await this.reportHeld(store, hold, current);
				if (report) out.push(report);
			}
		}
		return out.sort((a, b) => a.podId.localeCompare(b.podId));
	}

	/**
	 * Every account database under this home, with whether it is the one mfw is
	 * checking now. Only databases that are there are opened.
	 */
	private async heldStores(): Promise<
		{ store: RunPodAccountStore; current: boolean }[]
	> {
		this.assertRunning();
		const root = dirname(dirname(this.dbPath));
		const home = dirname(root);
		const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [] as string[];
			throw error;
		});
		const out: { store: RunPodAccountStore; current: boolean }[] = [];
		for (const name of names.sort()) {
			let path: string;
			try {
				path = RunPodAccountStore.path(home, name);
			} catch {
				continue;
			}
			if (!(await stat(path).catch(() => null))?.isFile()) continue;
			if (path === this.dbPath) {
				out.push({
					store: await this.accountStore(),
					current: this.policy.enabled,
				});
				continue;
			}
			try {
				const other =
					this.otherStores.get(name) ??
					(await RunPodAccountStore.open(home, name, this.storeOptions()));
				this.otherStores.set(name, other);
				out.push({ store: other, current: false });
			} catch (error) {
				this.options.log.warn(
					{ code: safeCode(error) },
					"a RunPod account database could not be read",
				);
			}
		}
		return out;
	}

	private async reportHeld(
		store: RunPodAccountStore,
		hold: RunPodHeldRecord,
		current: boolean,
	): Promise<RunPodHeldPod | null> {
		const lease = hold.leaseRef ? await store.getLease(hold.leaseRef) : null;
		const podId =
			lease?.providerPodId ??
			(hold.subject.startsWith("pod:") ? hold.subject.slice(4) : null);
		if (!podId) return null;
		const now = Date.now();
		const listed =
			current && this.lastInventoryAt !== null
				? lease
					? this.latestPodOf(lease)
					: (this.latestInventory.find((item) => item.id === podId) ?? null)
				: null;
		/** Taken as gone only once listing after listing has missed it. */
		const goneForGood = lease
			? lease.phase === "absent"
			: (hold.unlisted?.coveredMs ?? 0) >= UNLISTED_CONFIRM_MS;
		let pod: HeldFacts["pod"] = "unchecked";
		let unchecked: HeldFacts["unchecked"] = null;
		if (goneForGood && !listed) pod = "gone";
		else if (!current)
			unchecked = this.policy.enabled ? "other_account" : "runpod_off";
		else if (this.lastInventoryError !== null) unchecked = "listing_failed";
		else if (this.lastInventoryAt === null) unchecked = "not_yet";
		else if (!listed) pod = "unlisted";
		else pod = isLivePod(listed) ? "running" : "stopped";

		const metadata = lease
			? decodeRunPodOwnership(lease.ownershipEncoded)
			: listed
				? decodeRunPodOwnership(listed.env[RUNPOD_OWNERSHIP_ENV])
				: null;
		let owner: HeldOwnerNow = "not_asked";
		if (current && metadata) {
			try {
				owner = ownerNow(
					await this.resolveOwner(
						metadata,
						lease?.ref ?? null,
						lease?.owner.projectName,
					),
				);
			} catch {
				owner = "unreadable";
			}
		}
		const limits = lease ? this.limitsShown(lease, current, listed) : [];
		const hourlyUsd =
			((listed ? podHourlyPrice(listed) : null) ??
				lease?.observedHourlyPrice) ||
			null;
		/** When it went past the first of them: dated by mfw, or worked out. */
		const since: number[] = [];
		if (lease && limits.length > 0) {
			if (hold.overSince !== null) since.push(hold.overSince);
			if (limits.includes("runtime"))
				since.push(lease.createdAt + lease.request.maxRuntimeMinutes * 60_000);
			if (limits.includes("spend") && hourlyUsd)
				since.push(
					lease.createdAt + (lease.request.maxSpend / hourlyUsd) * 3_600_000,
				);
		}
		const over = limits.length > 0;
		const watched = this.watchedOf(store, hold);
		const facts: HeldFacts = {
			watchedForMs: over && watched ? covering(watched, now).coveredMs : 0,
			askedForMs: over
				? (this.asked.get(this.holdKey(store, hold))?.coveredMs ?? null)
				: null,
			owner,
			pod,
			unchecked,
			keyMismatch: Boolean(lease && listed && this.keyMismatch(lease, listed)),
			limits,
			spendEstimated:
				lease !== null &&
				limits.includes("spend") &&
				this.overSpendOnEstimate(lease, current ? listed : null),
			overForMs: since.length > 0 ? Math.max(0, now - Math.min(...since)) : 0,
			collectFailed: hold.collectFailedAt !== null,
			gaveUp: hold.gaveUpAt !== null,
		};
		const verdict = judgeHeld(facts);
		if (!verdict) return null;
		const end =
			pod === "gone"
				? (hold.unlisted?.since ?? lease?.lastObservedAt ?? now)
				: now;
		const hours = lease ? Math.max(0, end - lease.createdAt) / 3_600_000 : null;
		const spentUsd =
			hourlyUsd === null || hours === null ? null : hourlyUsd * hours;
		const spendLimitUsd = lease?.request.maxSpend ?? null;
		const runtimeLimitMinutes = lease?.request.maxRuntimeMinutes ?? null;
		return {
			podId,
			projectId: hold.projectId,
			projectName: hold.projectName,
			runId: hold.runId,
			since: hold.since,
			facts,
			verdict,
			hourlyUsd,
			spentUsd,
			spendLimitUsd,
			runtimeLimitMinutes,
			overSpend:
				spentUsd !== null &&
				spendLimitUsd !== null &&
				spentUsd >= spendLimitUsd,
			overRuntime:
				hours !== null &&
				runtimeLimitMinutes !== null &&
				hours * 60 >= runtimeLimitMinutes,
		};
	}

	/** A lease's Pod in the latest listing, by its ownership record. */
	private latestPodOf(lease: RunPodLeaseRecord): RunPodPod | null {
		const expected = decodeRunPodOwnership(lease.ownershipEncoded);
		if (!expected) return null;
		return (
			this.latestInventory.find((pod) => {
				const actual = decodeRunPodOwnership(pod.env[RUNPOD_OWNERSHIP_ENV]);
				return actual ? sameRunPodOwnership(actual, expected) : false;
			}) ?? null
		);
	}

	/** Whether a Pod lacks the SSH key mfw made for its lease. */
	private keyMismatch(lease: RunPodLeaseRecord, pod: RunPodPod): boolean {
		return (
			!lease.sshPublicKey ||
			pod.env.SSH_PUBLIC_KEY !== lease.sshPublicKey ||
			(pod.env.PUBLIC_KEY !== undefined &&
				!sameSshPublicKey(pod.env.PUBLIC_KEY, lease.sshPublicKey))
		);
	}

	/**
	 * What a lease breaks right now: its listed Pod's shape and key, the current
	 * policy (`policyApplies`), and its own runtime and spend limits. Without a
	 * listed Pod, only what needs none can be told.
	 */
	private violationsNow(
		lease: RunPodLeaseRecord,
		pod: RunPodPod | null,
		policyApplies: boolean,
	): string[] {
		const observed = pod ? observedRunPodShape(pod) : null;
		const violations = observed
			? runPodShapeViolations(lease.request, observed)
			: [];
		if (pod && this.keyMismatch(lease, pod))
			violations.push("ssh_bootstrap_mismatch");
		if (policyApplies && this.policy.enabled) {
			try {
				enforceRunPodRequest(
					lease.request,
					effectiveRunPodPolicy(
						this.policy,
						this.options.projectPolicy?.(lease.owner.projectId),
					),
				);
			} catch {
				violations.push("current_policy_rejects_lease");
			}
		}
		const ageHours = Math.max(0, Date.now() - lease.createdAt) / 3_600_000;
		if (ageHours * 60 >= lease.request.maxRuntimeMinutes)
			violations.push("runtime_limit_reached");
		const price = observed ? observed.hourlyPrice : lease.observedHourlyPrice;
		if (price !== null && price * ageHours >= lease.request.maxSpend)
			violations.push("spend_limit_reached");
		return violations;
	}

	/**
	 * Whether a lease with no price to go by is past its spend limit by mfw's
	 * estimate. For asking its run to stop, never for deleting its Pod.
	 */
	private overSpendOnEstimate(
		lease: RunPodLeaseRecord,
		pod: RunPodPod | null,
	): boolean {
		if (pod ? listedPrice(pod) : lease.observedHourlyPrice) return false;
		const price = estimatedPrice(lease);
		const ageHours = Math.max(0, Date.now() - lease.createdAt) / 3_600_000;
		return price !== null && price * ageHours >= lease.request.maxSpend;
	}

	/** The limits a held Pod is past, as its run is asked to stop for them. */
	private heldLimits(
		lease: RunPodLeaseRecord,
		pod: RunPodPod | null,
		policyApplies: boolean,
	): HeldLimit[] {
		return limitsOf([
			...this.violationsNow(lease, pod, policyApplies),
			...(this.overSpendOnEstimate(lease, pod) ? ["spend_limit_reached"] : []),
		]);
	}

	private limitsNow(
		lease: RunPodLeaseRecord,
		pod: RunPodPod | null,
	): HeldLimit[] {
		return [
			...this.heldLimits(lease, pod, true),
			...(this.capsAsked.has(lease.ref) ? (["caps"] as const) : []),
		];
	}

	/**
	 * One more listing missed a held Pod. How much time the listings that did,
	 * one after another, now cover: each adds the time since the one before, and
	 * no more than a few minutes, so a sleeping host or a stopped server adds
	 * almost nothing.
	 */
	private async countMiss(
		store: RunPodAccountStore,
		hold: RunPodHeldRecord,
	): Promise<number> {
		const now = Date.now();
		const before = hold.unlisted;
		const misses = {
			since: before?.since ?? now,
			...covering(before, now),
		};
		await store.setHeldUnlisted(hold.subject, misses);
		return misses.coveredMs;
	}

	/**
	 * A listing missed a lease's Pod. True while the lease holds a result and
	 * the Pod may not be taken as gone yet: one listing concludes nothing about
	 * a Pod that may have a run's only result.
	 */
	private async missingButHeld(lease: RunPodLeaseRecord): Promise<boolean> {
		const store = await this.accountStore();
		const hold = await store.openHold(lease.ref, lease.owner.ownerKey);
		if (!hold || lease.phase === "absent") return false;
		return (await this.countMiss(store, hold)) < UNLISTED_CONFIRM_MS;
	}

	/**
	 * Any listing that shows a held Pod, whoever asked for it, ends the count of
	 * those that missed it.
	 */
	private async noteSightings(inventory: Inventory): Promise<void> {
		const store = await this.accountStore();
		for (const hold of await store.openHolds()) {
			if (!hold.unlisted) continue;
			const lease = hold.leaseRef ? await store.getLease(hold.leaseRef) : null;
			const shown = lease
				? this.latestPodOf(lease) !== null
				: inventory.pods.some((pod) => `pod:${pod.id}` === hold.subject);
			if (shown) await store.setHeldUnlisted(hold.subject, null);
		}
	}

	/**
	 * The held Pods this listing left out that are not on record as gone. One
	 * listing proves nothing, so against a cap each is still there, at its last
	 * listed price (null where none is on record). `except` is the lease a Pod
	 * is being rented for.
	 */
	private async unlistedHeld(
		inventory: Inventory,
		except?: string,
	): Promise<{ id: string; hourlyPrice: number | null; projectId: string }[]> {
		const store = await this.accountStore();
		const cleanup = await store.listCleanup();
		const out: {
			id: string;
			hourlyPrice: number | null;
			projectId: string;
		}[] = [];
		for (const hold of await store.openHolds()) {
			if (!hold.leaseRef) {
				const id = hold.subject.slice("pod:".length);
				if (
					inventory.pods.some((pod) => pod.id === id) ||
					(hold.unlisted?.coveredMs ?? 0) >= UNLISTED_CONFIRM_MS
				)
					continue;
				const record = cleanup.find((item) => item.podId === id);
				out.push({
					id,
					hourlyPrice: record
						? podHourlyPrice(record.observedPod as RunPodPod) || null
						: null,
					projectId: hold.projectId,
				});
				continue;
			}
			const lease = await store.getLease(hold.leaseRef);
			if (
				!lease?.providerPodId ||
				lease.ref === except ||
				lease.phase === "absent" ||
				this.matchingPods(lease, inventory).length > 0
			)
				continue;
			out.push({
				id: lease.providerPodId,
				hourlyPrice: lease.observedHourlyPrice || null,
				projectId: lease.owner.projectId,
			});
		}
		return out;
	}

	/**
	 * Keep each hold's dates true to the listing just made. A pass that set the
	 * caps aside (`capsJudged` false) cannot say that one no longer asks, so it
	 * ends nothing.
	 */
	private async dateHolds(
		inventory: Inventory,
		capsJudged: boolean,
	): Promise<void> {
		const store = await this.accountStore();
		const now = Date.now();
		for (const hold of await store.openHolds()) {
			if (!hold.leaseRef) {
				const there = inventory.pods.some(
					(pod) => `pod:${pod.id}` === hold.subject,
				);
				if (!there) await this.countMiss(store, hold);
				continue;
			}
			const lease = await store.getLease(hold.leaseRef);
			if (!lease) continue;
			const pod = this.matchingPods(lease, inventory)[0] ?? null;
			const over = this.limitsNow(lease, pod).length > 0;
			if (!over && !capsJudged) continue;
			await store.setHeldOver(hold.subject, over ? now : null);
			if (!over) {
				this.asked.delete(this.holdKey(store, hold));
				this.unwritten.delete(this.holdKey(store, hold));
			}
		}
	}

	/**
	 * Why the account's hard caps are not being enforced right now, or null.
	 * Set by the last reconcile pass, and said on the desk while it stands.
	 */
	capNotEnforced(): string | null {
		return this.capProblem;
	}

	/**
	 * How many live Pods in the latest listing mfw has no record of renting: no
	 * mark of this mfw's namespace, and no lease, cleanup record or hold naming
	 * them. They count toward the caps like any other. 0 where the latest try at
	 * a listing failed, or where it cannot be told.
	 */
	async unrentedListed(): Promise<number> {
		const policy = this.policy;
		if (!policy.enabled || this.lastInventoryError !== null) return 0;
		try {
			const store = await this.accountStore();
			const [leases, cleanup, holds] = await Promise.all([
				store.listLeases(),
				store.listCleanup(),
				store.openHolds(),
			]);
			const known = new Set([
				...leases.map((lease) => lease.providerPodId),
				...cleanup.map((record) => record.podId),
				...holds.map((hold) => hold.subject.replace(/^pod:/, "")),
			]);
			return this.latestInventory.filter(
				(pod) =>
					isLivePod(pod) &&
					!known.has(pod.id) &&
					decodeRunPodOwnership(pod.env[RUNPOD_OWNERSHIP_ENV])?.ns !==
						policy.ownershipNamespace,
			).length;
		} catch (error) {
			this.options.log.warn(
				{ code: safeCode(error) },
				"could not count the RunPod Pods mfw has no record of renting",
			);
			return 0;
		}
	}

	/**
	 * What forbids deleting one Pod. The account's own hold decides by itself.
	 * Where it has none, the project is asked, and its yes is recorded, so that
	 * it still holds when the project cannot be asked any more. A project that
	 * cannot be asked at all forbids it too, except to the owner's own
	 * confirmed cleanup of that Pod (`byOwner`): that is the owner's call to
	 * make where mfw knows of no result. A record that names no repository is
	 * left to `refuseUnbound`: only the owner's own cleanup reaches it.
	 */
	private async heldAnswer(
		lease: RunPodLeaseRecord | null,
		ownership: RunPodOwnershipMetadata | null,
		podId: string,
		byOwner = false,
	): Promise<HeldAnswer> {
		const store = await this.accountStore();
		const metadata =
			ownership ??
			(lease ? decodeRunPodOwnership(lease.ownershipEncoded) : null);
		const ownerKey = metadata?.owner ?? lease?.owner.ownerKey ?? "";
		const open = await store.openHold(lease?.ref ?? null, ownerKey);
		if (open) return { hold: open, refusal: HELD_REFUSAL };
		const owner = metadata
			? await this.resolveOwner(
					metadata,
					lease?.ref ?? null,
					lease?.owner.projectName,
				)
			: null;
		if (owner?.state === "unavailable")
			return {
				hold: null,
				refusal: owner.unbound || byOwner ? null : CANNOT_TELL_REFUSAL,
			};
		const says =
			owner?.state === "holding" ||
			((owner?.state === "active" || owner?.state === "ended") &&
				owner.holdsResult);
		if (!says || !metadata) return { hold: null, refusal: null };
		const hold = await store.holdResult({
			subject: lease?.ref ?? `pod:${podId}`,
			leaseRef: lease?.ref ?? null,
			ownerKey: metadata.owner,
			projectId: metadata.project,
			projectName: lease?.owner.projectName ?? owner.projectName,
			runId: metadata.run,
		});
		return { hold, refusal: HELD_REFUSAL };
	}

	private async refuseHeldDelete(
		lease: RunPodLeaseRecord | null,
		ownership: RunPodOwnershipMetadata | null,
		podId: string,
		byOwner: boolean,
	): Promise<void> {
		const { refusal, hold } = await this.heldAnswer(
			lease,
			ownership,
			podId,
			byOwner,
		);
		if (!refusal) return;
		throw new RunPodControlPlaneError(
			"result_held",
			byOwner && hold ? await this.refusalNow(hold, refusal) : refusal,
		);
	}

	/**
	 * The refusal shown to the owner at once, with what is true of the Pod now.
	 * Anything automatic gets the bare fact, which may be saved.
	 */
	private async refusalNow(
		hold: RunPodHeldRecord,
		bare: string,
	): Promise<string> {
		try {
			const report = await this.reportHeld(
				await this.accountStore(),
				hold,
				true,
			);
			return heldDeleteRefusal(report?.verdict ?? null);
		} catch {
			return bare;
		}
	}

	/** What is true of one lease's held Pod now; null for a healthy or unheld one. */
	async heldVerdictOf(leaseRef: string): Promise<HeldVerdict | null> {
		const store = await this.accountStore();
		const lease = await store.getLease(leaseRef);
		if (!lease) return null;
		const hold = await store.openHold(leaseRef, lease.owner.ownerKey);
		if (!hold) return null;
		return (await this.reportHeld(store, hold, true))?.verdict ?? null;
	}

	/** The only place a Pod is deleted. */
	private async deleteAtProvider(
		podId: string,
		lease: RunPodLeaseRecord | null,
		ownership: RunPodOwnershipMetadata | null,
		byOwner: boolean,
	): Promise<void> {
		await this.refuseHeldDelete(lease, ownership, podId, byOwner);
		await this.options.client.deletePod(podId);
	}

	/** Leave a Pod running for its result, and record the decision. */
	private async retain(
		inventory: Inventory,
		lease: RunPodLeaseRecord,
		podId: string,
		why: "stopped" | "unlisted" | "run_over" | "waits_for_owner" | "no_owner",
	): Promise<void> {
		await this.auditDecision(inventory, {
			kind: "runpod_decision",
			reason: "a run's result may be only on this Pod",
			decision: "retain_owned_pod",
			attempt: 1,
			result: why,
			leaseRef: lease.ref,
			extra: { podId },
		});
	}

	/** Refuse to act on a lease whose owner names no repository, and keep remote dispatch closed. */
	private refuseUnbound(lease: RunPodLeaseRecord): void {
		if (!this.unbound(lease.owner)) return;
		this.gate.close(UNBOUND_GATE);
		throw new RunPodControlPlaneError("owner_unavailable", UNBOUND_GATE);
	}

	/**
	 * The account's Pods in the latest inventory that mfw made and will not act
	 * on, because no attached project and repository owns them: for the note
	 * that says they are left running.
	 */
	async unboundPods(): Promise<{ podId: string; project: string }[]> {
		const policy = this.policy;
		if (!policy.enabled) return [];
		const out: { podId: string; project: string }[] = [];
		for (const pod of this.latestInventory) {
			const metadata = decodeRunPodOwnership(pod.env[RUNPOD_OWNERSHIP_ENV]);
			if (
				metadata?.ns !== policy.ownershipNamespace ||
				metadata.account !== policy.accountId
			)
				continue;
			const owner = await this.resolveOwner(metadata, null);
			if (owner?.state === "unavailable")
				out.push({ podId: pod.id, project: metadata.project });
		}
		return out;
	}

	private sshDirectory(identifier: string): string {
		if (!/^runpod_[a-f0-9]{32}$/.test(identifier)) {
			throw new RunPodControlPlaneError(
				"ssh_bootstrap_invalid",
				"RunPod SSH bootstrap identity is invalid",
			);
		}
		return join(dirname(this.dbPath), "ssh", identifier);
	}

	private async keyBootstrap(
		identifier: string,
		mode: "create" | "load",
	): Promise<EphemeralRunPodSshKey> {
		const directory = this.sshDirectory(identifier);
		if (this.options.sshKeyBootstrap) {
			return this.options.sshKeyBootstrap(identifier, directory, mode);
		}
		const opts = {
			identifier,
			directory,
			keygenPath: this.sshKeygenPath,
		};
		return mode === "create"
			? generateEphemeralRunPodSshKey(opts)
			: loadEphemeralRunPodSshKey(opts);
	}

	/**
	 * What the store already knows a lease costs, for the spend ledger. Reads
	 * the account store only; never calls the provider.
	 */
	async leaseCost(ref: string): Promise<{
		hourlyUsd: number;
		startMs: number;
		endMs: number | null;
		/** No price is listed: `hourlyUsd` is mfw's estimate of one. */
		estimate?: boolean;
	} | null> {
		const lease = await (await this.accountStore()).getLease(ref);
		if (!lease) return null;
		const listed = lease.observedHourlyPrice || null;
		const hourlyUsd = listed ?? estimatedPrice(lease);
		if (hourlyUsd === null) return null;
		return {
			hourlyUsd,
			startMs: lease.createdAt,
			endMs: lease.phase === "absent" ? lease.lastObservedAt : null,
			...(listed === null ? { estimate: true } : {}),
		};
	}

	/** Create is legal only before a durable lease exists; retries always load. */
	private async ensurePreSubmissionBootstrap(
		ref: string,
	): Promise<EphemeralRunPodSshKey> {
		const store = await this.accountStore();
		const lease = await store.getLease(ref);
		// Once a lease references the key bytes, retries load them; replacement is only for an owner with no lease or provider linkage.
		if (lease) return this.loadLeaseBootstrap(lease);
		try {
			return await this.keyBootstrap(ref, "create");
		} catch {
			// No durable lease or submitted provider effect can reference these bytes.
			// rm unlinks a malicious directory symlink itself; it does not traverse it.
			await rm(this.sshDirectory(ref), { recursive: true, force: true });
			return this.keyBootstrap(ref, "create");
		}
	}

	private async loadLeaseBootstrap(
		lease: RunPodLeaseRecord,
	): Promise<EphemeralRunPodSshKey> {
		if (
			lease.sshBootstrapId !== lease.ref ||
			!lease.sshPrivateKeyPath ||
			!lease.sshPublicKey
		) {
			this.gate.close("RunPod SSH bootstrap metadata is incomplete");
			throw new RunPodControlPlaneError(
				"ssh_bootstrap_missing",
				"submitted RunPod lease has no complete durable SSH bootstrap",
			);
		}
		let key: EphemeralRunPodSshKey;
		try {
			key = await this.keyBootstrap(lease.ref, "load");
		} catch {
			this.gate.close("RunPod SSH bootstrap is unavailable or unsafe");
			throw new RunPodControlPlaneError(
				"ssh_bootstrap_invalid",
				"submitted RunPod lease SSH bootstrap is unavailable or unsafe",
			);
		}
		if (
			key.privateKeyPath !== lease.sshPrivateKeyPath ||
			key.publicKey !== lease.sshPublicKey
		) {
			this.gate.close("RunPod SSH bootstrap does not match durable metadata");
			throw new RunPodControlPlaneError(
				"ssh_bootstrap_mismatch",
				"submitted RunPod lease SSH bootstrap does not match durable metadata",
			);
		}
		return key;
	}

	private async removeLeaseBootstrap(lease: RunPodLeaseRecord): Promise<void> {
		// The key of a held Pod is how its result comes back: whatever a listing
		// said, it stays until the hold ends.
		const store = await this.accountStore();
		if (await store.openHold(lease.ref, lease.owner.ownerKey)) return;
		if (
			lease.sshBootstrapId === null &&
			lease.sshPrivateKeyPath === null &&
			lease.sshPublicKey === null
		) {
			return;
		}
		const expectedDirectory = this.sshDirectory(lease.ref);
		if (
			lease.sshBootstrapId !== lease.ref ||
			!lease.sshPrivateKeyPath ||
			!lease.sshPrivateKeyPath.startsWith(`${expectedDirectory}/`)
		) {
			throw new RunPodControlPlaneError(
				"ssh_bootstrap_invalid",
				"RunPod SSH bootstrap cleanup target is not proven",
			);
		}
		await rm(expectedDirectory, { recursive: true, force: true });
	}

	private serializeMutation<T>(fn: () => Promise<T>): Promise<T> {
		if (this.ending) return Promise.reject(stoppedError());
		const next = this.mutationQueue.then(fn, fn);
		this.mutationQueue = next.catch(() => {});
		return next;
	}

	async start(): Promise<void> {
		if (this.started) return;
		this.started = true;
		this.ending = false;
		this.ended = false;
		if (this.closing.signal.aborted) this.closing = new AbortController();
		try {
			const store = await this.accountStore();
			this.operatorSettings = await store.initializeOperatorSettings(
				this.currentPolicy,
			);
			this.currentPolicy = RunPodMachinePolicySchema.parse(
				this.operatorSettings.policy,
			);
			if ((this.currentPolicy.accountId ?? "default") !== this.accountId) {
				throw new Error(
					"persisted RunPod account id does not match its database",
				);
			}
			const sshRoot = join(dirname(this.dbPath), "ssh");
			await mkdir(sshRoot, { recursive: true, mode: 0o700 });
		} catch (error) {
			this.started = false;
			throw error;
		}
		// Local phase is never proof of provider absence. Reconciliation performs
		// fresh inventory first and owns all lease-key cleanup decisions.
		if (this.currentPolicy.enabled) {
			await this.reconcile("startup").catch((error) => {
				this.options.log.warn(
					{ code: safeCode(error) },
					"RunPod startup reconciliation closed remote dispatch",
				);
			});
		} else {
			this.gate.close("RunPod is disabled by machine policy");
			await this.refreshAccountBalance("startup-disabled");
		}
		const schedule = (): void => {
			if (!this.started) return;
			const interval =
				(this.policy.enabled ? this.policy.reconcileIntervalMs : undefined) ??
				DEFAULT_RECONCILE_INTERVAL_MS;
			this.timer = setTimeout(async () => {
				this.timer = null;
				if (this.policy.enabled)
					await this.reconcile("periodic").catch((error) => {
						this.options.log.warn(
							{ code: safeCode(error) },
							"RunPod periodic reconciliation failed",
						);
					});
				else
					await this.serializeMutation(() =>
						this.refreshAccountBalance("periodic-disabled"),
					);
				schedule();
			}, interval);
			this.timer.unref?.();
		};
		schedule();
		this.beat = setInterval(
			() => this.lookOver(),
			this.options.watchBeatMs ?? WATCH_BEAT_MS,
		);
		this.beat.unref?.();
	}

	/**
	 * No more timed passes, and any under way is finished. What closes the
	 * project databases a pass reads waits for this first.
	 */
	async quiesce(): Promise<void> {
		this.started = false;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		if (this.beat) clearInterval(this.beat);
		this.beat = null;
		await this.beating;
		await this.mutationQueue.catch(() => {});
	}

	async stop(): Promise<void> {
		// A stop still waiting on a Pod must give up, open nothing again, and
		// ask RunPod nothing more.
		this.ending = true;
		this.closing.abort();
		await this.quiesce();
		for (const other of this.otherStores.values()) other.close();
		this.otherStores.clear();
		if (this.store) {
			const pending = (await this.store.listLeases()).filter(
				(lease) => lease.phase !== "absent",
			);
			for (const lease of pending) {
				await this.store.audit({
					kind: "shutdown_cleanup_handoff",
					leaseRef: lease.ref,
					detail: { phase: lease.phase },
				});
			}
		}
		this.store?.close();
		this.store = null;
		this.operatorSettings = null;
		this.ended = true;
	}

	/** Credential write, provider validation and ownership reconciliation share the create/delete queue and cross-process lock. */
	async setCredential(
		mutate: (validate: () => Promise<void>) => Promise<void>,
	): Promise<void> {
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.withMutationLock(async () => {
				this.credentialChangeInProgress = true;
				this.gate.close(
					"RunPod credential change is awaiting provider validation and reconciliation",
				);
				let restoreGate = false;
				let candidateFailureCode: string | null = null;
				let candidateValidated = false;
				try {
					await mutate(async () => {
						try {
							await this.validateStoredCredential(store);
							await store.audit({
								kind: "credential_validated",
								detail: { result: "provider_account_read_succeeded" },
							});
							if (this.policy.enabled) {
								await this.reconcileWithLock("credential-set", store);
							} else {
								this.gate.close("RunPod is disabled by machine policy");
							}
							candidateValidated = true;
						} catch (error) {
							candidateFailureCode = safeCode(error);
							await store.audit({
								kind: "credential_validation_failed",
								detail: { result: candidateFailureCode },
							});
							throw error;
						}
					});
					if (!candidateValidated) {
						throw new RunPodControlPlaneError(
							"credential_validation_missing",
							"RunPod credential storage skipped candidate validation",
						);
					}
					restoreGate = this.policy.enabled;
				} catch (error) {
					const code = candidateFailureCode ?? safeCode(error);
					await store.audit({
						kind: "credential_change_rolled_back",
						detail: { result: code },
					});

					if (!(await this.options.client.credentialReady())) {
						this.lastCredentialValidationAt = null;
						this.lastCredentialValidationError = "credential_missing";
						await store.recordAccountBalanceFailure("credential_missing");
						this.gate.close(
							"RunPod rejected the new credential; no prior credential is stored",
						);
					} else {
						try {
							await this.validateStoredCredential(store);
							if (this.policy.enabled) {
								await this.reconcileWithLock("credential-rollback", store);
							} else {
								this.gate.close("RunPod is disabled by machine policy");
							}
							await store.audit({
								kind: "credential_rollback_validated",
								detail: { result: "prior_credential_restored" },
							});
							restoreGate = this.policy.enabled;
						} catch (restoreError) {
							const restoreCode = safeCode(restoreError);
							this.gate.close(
								"RunPod restored the prior credential but could not validate account safety",
							);
							await store.audit({
								kind: "credential_rollback_validation_failed",
								detail: { result: restoreCode },
							});
							throw new RunPodControlPlaneError(
								"credential_recovery_failed",
								`The prior RunPod credential was restored but could not be validated (${restoreCode})`,
							);
						}
					}
					throw new RunPodControlPlaneError(
						code === "credential_missing"
							? "credential_missing"
							: "credential_validation_failed",
						code === "credential_missing"
							? "The proposed RunPod credential is unavailable"
							: `RunPod rejected the proposed credential (${code})`,
					);
				} finally {
					this.credentialChangeInProgress = false;
					if (restoreGate) this.openGate();
				}
			});
		});
	}

	private async validateStoredCredential(
		store: RunPodAccountStore,
	): Promise<void> {
		if (!(await this.options.client.credentialReady())) {
			this.lastCredentialValidationAt = null;
			this.lastCredentialValidationError = "credential_missing";
			await store.recordAccountBalanceFailure("credential_missing");
			throw new RunPodControlPlaneError(
				"credential_missing",
				"The stored RunPod credential is unavailable",
			);
		}
		try {
			const balance = await this.options.client.getAccountBalance();
			await store.recordAccountBalanceSuccess(balance.remainingCredits);
			this.lastCredentialValidationAt = Date.now();
			this.lastCredentialValidationError = null;
		} catch (error) {
			const code = safeCode(error);
			this.lastCredentialValidationAt = null;
			this.lastCredentialValidationError = code;
			await store.recordAccountBalanceFailure(code);
			throw error;
		}
	}

	/** Removal is fail-closed before the credential bytes change and stays so. */
	async removeCredential(mutate: () => Promise<void>): Promise<void> {
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.withMutationLock(async () => {
				this.gate.close("RunPod credential was removed");
				await mutate();
				this.lastCredentialValidationAt = null;
				this.lastCredentialValidationError = "credential_missing";
				await store.recordAccountBalanceFailure("credential_missing");
				await store.audit({
					kind: "credential_removed",
					detail: { result: "remote_dispatch_closed" },
				});
			});
		});
	}

	async status(): Promise<RunPodAccountStatus> {
		const credentialReady = await this.options.client.credentialReady();
		const live = this.latestInventory.filter(isLivePod);
		const prices = live.map(listedPrice);
		const cleanupPending = this.policy.enabled
			? (await (await this.accountStore()).listCleanup()).filter(
					(record) => record.absenceConfirmedAt === null,
				).length
			: 0;
		return {
			enabled: this.policy.enabled,
			credentialReady,
			gate: this.gate.status(),
			accountId: this.accountId,
			dbPath: this.dbPath,
			lastInventoryAt: this.lastInventoryAt,
			lastInventoryError: this.lastInventoryError,
			livePods: live.length,
			liveHourlyBurn: prices.every((price) => price !== null)
				? prices.reduce<number>((sum, price) => sum + (price ?? 0), 0)
				: null,
			lastReconcileAt: this.lastReconcileAt,
			lastReconcileError: this.lastReconcileError,
			cleanupPending,
		};
	}

	private requireEnabled(): EnabledRunPodMachinePolicy {
		if (!this.policy.enabled) {
			throw new RunPodControlPlaneError(
				"account_disabled",
				"RunPod is disabled",
			);
		}
		return this.policy;
	}

	private async refreshAccountBalance(cause: string): Promise<void> {
		const store = await this.accountStore();
		try {
			const balance = await this.options.client.getAccountBalance();
			if (!Number.isFinite(balance.remainingCredits)) {
				throw new RunPodApiError(
					"invalid_response",
					"RunPod account balance was not finite",
				);
			}
			await store.recordAccountBalanceSuccess(balance.remainingCredits);
		} catch (error) {
			const code = safeCode(error);
			await store.recordAccountBalanceFailure(code);
			await store.audit({
				kind: "account_balance_failure",
				detail: { reason: cause, result: code },
			});
		}
	}

	private async fullInventory(cause: string): Promise<Inventory> {
		this.requireEnabled();
		const store = await this.accountStore();
		const operationId = `inventory/${Date.now()}/${randomUUID()}`;
		await store.recordOperationIntent({
			operationId,
			leaseRef: null,
			kind: "inventory",
			request: { cause, fullAccount: true },
		});
		let pods: RunPodPod[];
		try {
			pods = await this.options.client.listPods();
			if (!Array.isArray(pods)) {
				throw new RunPodApiError(
					"invalid_response",
					"RunPod Pod inventory was not an array",
				);
			}
			const ids = new Set<string>();
			for (const pod of pods) {
				const validNumber = (value: unknown): boolean =>
					value === null ||
					(typeof value === "number" && Number.isFinite(value) && value >= 0);
				if (
					!pod ||
					typeof pod !== "object" ||
					typeof pod.id !== "string" ||
					pod.id.length === 0 ||
					typeof pod.desiredStatus !== "string" ||
					typeof pod.name !== "string" ||
					!(pod.image === null || typeof pod.image === "string") ||
					!validNumber(pod.costPerHr) ||
					!validNumber(pod.adjustedCostPerHr) ||
					!validNumber(pod.vcpuCount) ||
					!validNumber(pod.memoryInGb) ||
					!pod.env ||
					typeof pod.env !== "object" ||
					Array.isArray(pod.env) ||
					Object.values(pod.env).some((value) => typeof value !== "string") ||
					ids.has(pod.id)
				) {
					throw new RunPodApiError(
						"invalid_response",
						"RunPod Pod inventory was malformed or contained duplicate ids",
					);
				}
				ids.add(pod.id);
			}
		} catch (error) {
			const code = safeCode(error);
			await store.finishOperation(operationId, "failed", { errorCode: code });
			await store.audit({
				kind: "inventory_failure",
				operationId,
				detail: {
					reason: cause,
					decision: "close_remote_dispatch",
					attempt: 1,
					result: code,
				},
			});
			this.lastInventoryError = code;
			this.gate.close(`RunPod full inventory failed (${code})`);
			throw error;
		}
		const metadata = new Map<string, RunPodOwnershipMetadata | null>();
		const encoded = new Map<string, string | null>();
		for (const pod of pods) {
			const value = pod.env[RUNPOD_OWNERSHIP_ENV];
			const decoded = decodeRunPodOwnership(value);
			metadata.set(pod.id, decoded);
			// Never persist an arbitrary value from provider environment data.
			encoded.set(pod.id, decoded ? (value ?? null) : null);
		}
		await store.recordInventory(cause, pods, encoded);
		await store.finishOperation(operationId, "completed", {
			result: { podCount: pods.length },
		});
		const observedAt = Date.now();
		this.latestInventory = pods;
		this.lastInventoryAt = observedAt;
		this.lastInventoryError = null;
		const inventory = { pods, metadata, observedAt, cause };
		await this.noteSightings(inventory);
		await this.noteListedPrices(inventory);
		return inventory;
	}

	/**
	 * Saves the price every listing shows of each Pod on record, whoever asked
	 * for the listing and whatever is then done with the Pod. A Pod a later
	 * listing leaves out is shown, and counted against the caps, at what the
	 * latest listing to show it said, or as unknown where that gave no price.
	 */
	private async noteListedPrices(inventory: Inventory): Promise<void> {
		const marked = inventory.pods.filter((pod) =>
			inventory.metadata.get(pod.id),
		);
		if (marked.length === 0) return;
		const store = await this.accountStore();
		for (const lease of await store.listLeases()) {
			const expected = decodeRunPodOwnership(lease.ownershipEncoded);
			if (!expected) continue;
			const [shown, ...others] = marked.filter((pod) => {
				const actual = inventory.metadata.get(pod.id);
				return actual ? sameRunPodOwnership(actual, expected) : false;
			});
			// Two Pods under one record: neither is known to be its Pod.
			if (!shown || others.length > 0) continue;
			const price = podHourlyPrice(shown);
			if (price !== lease.observedHourlyPrice)
				await store.updateLease(lease.ref, { observedHourlyPrice: price });
		}
		for (const record of await store.listCleanup()) {
			const shown = marked.find(
				(pod) =>
					pod.id === record.podId &&
					pod.env[RUNPOD_OWNERSHIP_ENV] === record.ownershipEncoded,
			);
			if (
				shown &&
				(shown.costPerHr !== record.observedPod.costPerHr ||
					shown.adjustedCostPerHr !== record.observedPod.adjustedCostPerHr)
			)
				await store.setCleanupObserved(record.podId, shown);
		}
	}

	private async assertUnambiguousInventory(
		inventory: Inventory,
	): Promise<InventoryInspection> {
		const policy = this.requireEnabled();
		const ownershipCounts = new Map<string, number>();
		const store = await this.accountStore();
		const [leases, cleanup] = await Promise.all([
			store.listLeases(),
			store.listCleanup(),
		]);
		const leaseOwnership = new Set(
			leases.map((lease) => lease.ownershipEncoded),
		);
		const cleanupByOwnership = new Map(
			cleanup.map((record) => [record.ownershipEncoded, record]),
		);
		const knownByOwner = new Map([
			...leases.map(
				(lease) => [lease.owner.ownerKey, lease.ownershipEncoded] as const,
			),
			...cleanup.map(
				(record) => [record.ownerKey, record.ownershipEncoded] as const,
			),
		]);
		const cleanupByPod = new Map(
			cleanup.map((record) => [record.podId, record.ownershipEncoded]),
		);
		const untrackedOwned: InventoryInspection["untrackedOwned"] = [];
		for (const pod of inventory.pods) {
			const raw = pod.env[RUNPOD_OWNERSHIP_ENV];
			const metadata = inventory.metadata.get(pod.id);
			if (raw && !metadata) {
				await this.auditDecision(inventory, {
					kind: "critical_safety_incident",
					reason: "malformed ownership metadata",
					decision: "close_remote_dispatch",
					attempt: 1,
					result: "ambiguous_ownership",
					extra: { podId: pod.id },
				});
				this.gate.close(
					"RunPod inventory contains malformed mfw ownership metadata",
				);
				throw new RunPodControlPlaneError(
					"ambiguous_ownership",
					"RunPod inventory contains malformed mfw ownership metadata",
				);
			}
			if (
				metadata?.ns === policy.ownershipNamespace &&
				metadata.account === policy.accountId
			) {
				if (cleanupByPod.has(pod.id) && cleanupByPod.get(pod.id) !== raw) {
					await this.auditDecision(inventory, {
						kind: "critical_safety_incident",
						reason: "cleanup Pod identity changed ownership",
						decision: "close_remote_dispatch",
						attempt: 1,
						result: "ambiguous_ownership",
						extra: { podId: pod.id },
					});
					this.gate.close("RunPod cleanup ownership changed unexpectedly");
					throw new RunPodControlPlaneError(
						"ambiguous_ownership",
						"RunPod cleanup ownership changed unexpectedly",
					);
				}
				const knownForOwner = knownByOwner.get(metadata.owner);
				if (knownForOwner && knownForOwner !== raw) {
					await this.auditDecision(inventory, {
						kind: "critical_safety_incident",
						reason: "ownership conflicts with durable lease",
						decision: "close_remote_dispatch",
						attempt: 1,
						result: "ambiguous_ownership",
						extra: { podId: pod.id, ownerKey: metadata.owner },
					});
					this.gate.close(
						"RunPod inventory ownership conflicts with a durable lease",
					);
					throw new RunPodControlPlaneError(
						"ambiguous_ownership",
						"RunPod inventory ownership conflicts with a durable lease",
					);
				}
				if (raw && !leaseOwnership.has(raw)) {
					const queued = cleanupByOwnership.get(raw);
					if (!queued || queued.absenceConfirmedAt !== null) {
						untrackedOwned.push({ pod, metadata, encoded: raw });
					}
				}
				ownershipCounts.set(
					metadata.owner,
					(ownershipCounts.get(metadata.owner) ?? 0) + 1,
				);
			}
		}
		if ([...ownershipCounts.values()].some((count) => count > 1)) {
			await this.auditDecision(inventory, {
				kind: "critical_safety_incident",
				reason: "duplicate strong ownership identity",
				decision: "close_remote_dispatch",
				attempt: 1,
				result: "ambiguous_ownership",
			});
			this.gate.close("RunPod inventory contains duplicate ownership claims");
			throw new RunPodControlPlaneError(
				"ambiguous_ownership",
				"RunPod inventory contains duplicate ownership claims",
			);
		}
		if (untrackedOwned.length > 0) {
			this.gate.close(
				"RunPod inventory contains an untracked namespace-owned Pod",
			);
		}
		return { untrackedOwned };
	}

	private async auditDecision(
		inventory: Inventory,
		input: {
			kind: string;
			reason: string;
			decision: string;
			attempt: number;
			result: string;
			leaseRef?: string;
			operationId?: string;
			extra?: Record<string, unknown>;
		},
	): Promise<void> {
		await (await this.accountStore()).audit({
			kind: input.kind,
			leaseRef: input.leaseRef,
			operationId: input.operationId,
			detail: {
				reason: input.reason,
				decision: input.decision,
				attempt: input.attempt,
				result: input.result,
				inventory: {
					cause: inventory.cause,
					observedAt: inventory.observedAt,
					pods: inventory.pods.map((pod) =>
						redactedPodFact(pod, inventory.metadata.get(pod.id) ?? null),
					),
				},
				...(input.extra ?? {}),
			},
		});
	}

	private async assertCleanupDrained(
		inventory: Inventory,
		store: RunPodAccountStore,
	): Promise<void> {
		const [cleanup, leases] = await Promise.all([
			store.listCleanup(),
			store.listLeases(),
		]);
		const pending = cleanup.filter(
			(record) => record.absenceConfirmedAt === null,
		).length;
		const terminating = leases.filter(
			(lease) => lease.phase === "terminating",
		).length;
		if (pending === 0 && terminating === 0) return;
		await this.auditDecision(inventory, {
			kind: "runpod_decision",
			reason: "prior owned cleanup still requires absence confirmation",
			decision: "defer_remote_create",
			attempt: 1,
			result: "cleanup_pending",
			extra: { pending, terminating },
		});
		this.gate.close("RunPod cleanup remains pending absence proof");
		throw new RunPodControlPlaneError(
			"cleanup_pending",
			"RunPod cleanup remains pending absence proof",
		);
	}

	private async openGateIfSafe(store: RunPodAccountStore): Promise<void> {
		const [cleanup, leases, unsafeCreate] = await Promise.all([
			store.listCleanup(),
			store.listLeases(),
			store.hasUnsafeCreateBoundary(),
		]);
		const policy = this.requireEnabled();
		const knownOwnership = new Set([
			...cleanup
				.filter((record) => record.absenceConfirmedAt === null)
				.map((record) => record.ownershipEncoded),
			...leases.map((lease) => lease.ownershipEncoded),
		]);
		const liveUntracked = this.latestInventory.some((pod) => {
			const encoded = pod.env[RUNPOD_OWNERSHIP_ENV];
			const owner = decodeRunPodOwnership(encoded);
			return (
				owner?.ns === policy.ownershipNamespace &&
				owner.account === policy.accountId &&
				!knownOwnership.has(encoded ?? "")
			);
		});
		const held = new Set(
			(await store.openHolds()).map((hold) => hold.leaseRef),
		);
		if (
			cleanup.some((record) => record.absenceConfirmedAt === null) ||
			leases.some(
				(lease) => lease.phase === "terminating" && !held.has(lease.ref),
			) ||
			leases.some(
				(lease) => lease.phase !== "absent" && this.unbound(lease.owner),
			) ||
			unsafeCreate ||
			liveUntracked
		) {
			return;
		}
		this.openGate();
	}

	private matchingPods(
		lease: RunPodLeaseRecord,
		inventory: Inventory,
	): RunPodPod[] {
		const expected = decodeRunPodOwnership(lease.ownershipEncoded);
		if (!expected)
			throw new Error(`lease ${lease.ref} ownership record is invalid`);
		return inventory.pods.filter((pod) => {
			const actual = inventory.metadata.get(pod.id);
			return actual ? sameRunPodOwnership(actual, expected) : false;
		});
	}

	private async adopt(
		lease: RunPodLeaseRecord,
		pod: RunPodPod,
		operationId: string,
		inventory?: Inventory,
		/** `launch`: an agent is about to be started on it. */
		purpose: "keep" | "launch" = "keep",
	): Promise<RunPodLeaseRecord> {
		this.refuseUnbound(lease);
		const store = await this.accountStore();
		const decisionInventory =
			inventory ?? (await this.fullInventory("before-adopt-decision"));
		await this.assertUnambiguousInventory(decisionInventory);
		const current = this.matchingPods(lease, decisionInventory).filter(
			isLivePod,
		);
		if (current.length !== 1 || current[0]?.id !== pod.id) {
			this.gate.close("RunPod adoption lost its fresh ownership proof");
			throw new RunPodControlPlaneError(
				"ownership_not_proven",
				"RunPod adoption lost its fresh ownership proof",
			);
		}
		await store.recordOperationIntent({
			operationId,
			leaseRef: lease.ref,
			kind: "adopt",
			request: { podId: pod.id },
		});
		await this.options.core?.created(lease.ref, pod.id);
		const observed = observedRunPodShape(pod);
		const violations = this.violationsNow(lease, pod, true);
		let stopping = false;
		if (violations.length > 0) {
			const { hold, refusal } = await this.heldAnswer(lease, null, pod.id);
			await this.auditDecision(decisionInventory, {
				kind: "runpod_decision",
				reason: violations.join(","),
				decision: refusal ? "retain_owned_pod" : "reject_and_cleanup",
				attempt: lease.teardownAttempts + 1,
				result: "policy_violation",
				leaseRef: lease.ref,
				operationId,
				extra: {
					podId: pod.id,
					sshEvidence: {
						sshPublicKeyPresent: "SSH_PUBLIC_KEY" in pod.env,
						sshPublicKeyMatches:
							Boolean(lease.sshPublicKey) &&
							pod.env.SSH_PUBLIC_KEY === lease.sshPublicKey,
						publicKeyAliasPresent: "PUBLIC_KEY" in pod.env,
						publicKeyAliasMatches:
							pod.env.PUBLIC_KEY !== undefined &&
							sameSshPublicKey(pod.env.PUBLIC_KEY, lease.sshPublicKey),
					},
				},
			});
			const mismatch = violations.includes("ssh_bootstrap_mismatch");
			// A Pod that is kept for its result stays reachable, so that the
			// result can be brought back first. One whose key is not the lease's
			// is not connected to, and no agent is started on any of them.
			stopping = hold !== null && !mismatch && purpose === "keep";
			if (!stopping) {
				await store.finishOperation(operationId, "failed", {
					errorCode: violations[0],
					result: { podId: pod.id, violations },
				});
				if (!refusal)
					await this.deleteAndConfirm(
						lease,
						pod,
						`${operationId}/policy-delete`,
						violations.join(","),
					);
				else if (purpose === "keep") return lease;
				throw new RunPodControlPlaneError(
					"live_shape_policy_violation",
					"RunPod returned a Pod outside the enforced shape or price policy",
				);
			}
		}
		const verified = stopping || isRunPodShapeVerified(lease.request, observed);
		// A lease with a result to bring back keeps a phase it can be collected
		// in, whatever can be said of the Pod's shape right now.
		const holds =
			(await store.openHold(lease.ref, lease.owner.ownerKey)) !== null;
		const collectable =
			holds && ["executing", "collecting"].includes(lease.phase);
		const phase = verified
			? ["staging", "executing", "collecting"].includes(lease.phase)
				? lease.phase
				: "ready"
			: collectable
				? lease.phase
				: // One taken back after it went unlisted: usable, to collect.
					holds && lease.phase === "absent"
					? "ready"
					: "provisioning";
		await this.auditDecision(decisionInventory, {
			kind: "runpod_decision",
			reason: "strong ownership and current shape policy verified",
			decision: "adopt",
			attempt: 1,
			result: phase,
			leaseRef: lease.ref,
			operationId,
			extra: { podId: pod.id },
		});
		const updated = await store.updateLease(lease.ref, {
			phase,
			providerPodId: pod.id,
			observedShape: observed,
			observedHourlyPrice: observed.hourlyPrice,
			lastObservedAt: Date.now(),
			lastErrorCode: null,
		});
		await store.finishOperation(operationId, "completed", {
			result: { podId: pod.id, phase },
		});
		return updated;
	}

	private async completeRecoveredCreate(
		store: RunPodAccountStore,
		lease: RunPodLeaseRecord,
		pod: RunPodPod,
	): Promise<void> {
		await store.recordOperationIntent({
			operationId: lease.createOperationId,
			leaseRef: lease.ref,
			kind: "create",
			request: createOperationRequest(lease),
		});
		await store.finishOperation(lease.createOperationId, "completed", {
			result: {
				podId: pod.id,
				recoveredFromSubmittedCreate: true,
			},
		});
	}

	private closeAmbiguousCreate(): never {
		this.gate.close("a submitted create has no matching live RunPod Pod");
		throw new RunPodControlPlaneError(
			"ambiguous_create",
			"a prior create operation cannot be retried without its live Pod",
		);
	}

	async putLeaseIntent(intent: ProviderLeaseIntent): Promise<ProviderLease> {
		this.requireEnabled();
		if (intent.targetKind !== "runpod") {
			throw new RunPodControlPlaneError(
				"wrong_target",
				`RunPod service cannot create a ${intent.targetKind} lease`,
			);
		}
		const request = RunPodPlacementRequestSchema.parse(intent.requestedShape);
		const policy = effectiveRunPodPolicy(
			this.policy,
			this.options.projectPolicy?.(intent.owner.projectId),
		);
		enforceRunPodRequest(request, policy);
		const ref = leaseRef(intent.owner.ownerKey);
		const createOperationId = `${intent.operationId}/provider-create`;
		return this.serializeMutation(async () => {
			const store = await this.accountStore();
			return store.withMutationLock(async () => {
				const inventory = await this.fullInventory("before-lease-intent");
				const inspection = await this.assertUnambiguousInventory(inventory);
				if (inspection.untrackedOwned.length > 0) {
					await this.registerUntrackedOwned(inventory, inspection);
					this.gate.close(
						"RunPod inventory contains an untracked namespace-owned Pod",
					);
					throw new RunPodControlPlaneError(
						"untracked_owned_pod",
						"RunPod inventory contains an untracked namespace-owned Pod",
					);
				}
				await this.assertCleanupDrained(inventory, store);
				await this.auditDecision(inventory, {
					kind: "runpod_decision",
					reason:
						"request and effective project policy validated against fresh inventory",
					decision: "record_lease_intent",
					attempt: intent.owner.attempt,
					result: "approved",
					leaseRef: ref,
					operationId: intent.operationId,
					extra: { requestedShape: request },
				});
				const metadata = makeRunPodOwnership(
					policy.machine.ownershipNamespace,
					policy.machine.accountId,
					intent.owner,
					createOperationId,
					randomUUID(),
				);
				const ssh = await this.ensurePreSubmissionBootstrap(ref);
				const lease = await store.putLeaseIntent({
					ref,
					createOperationId,
					owner: intent.owner,
					request,
					policy,
					ownershipEncoded: encodeRunPodOwnership(metadata),
					sshBootstrapId: ref,
					sshPrivateKeyPath: ssh.privateKeyPath,
					sshPublicKey: ssh.publicKey,
				});
				return providerLease(lease);
			});
		});
	}

	async command(
		leaseRefValue: string,
		operationId: string,
		command: ProviderLeaseCommand,
	): Promise<ProviderLease> {
		if (command.type === "provision") {
			return this.provision(leaseRefValue, operationId);
		}
		if (command.type === "dispose") {
			return this.dispose(leaseRefValue, operationId, command.reason);
		}
		if (command.type === "phase") {
			return this.serializeMutation(async () => {
				const store = await this.accountStore();
				return store.withMutationLock(async () => {
					const lease = await store.getLease(leaseRefValue);
					if (!lease) throw new Error(`unknown RunPod lease ${leaseRefValue}`);
					this.refuseUnbound(lease);
					if (
						!["ready", "staging", "executing", "collecting"].includes(
							lease.phase,
						)
					) {
						throw new RunPodControlPlaneError(
							"invalid_phase",
							`RunPod lease cannot enter ${command.phase} from ${lease.phase}`,
						);
					}
					const inventory = await this.fullInventory("before-phase-decision");
					await this.assertUnambiguousInventory(inventory);
					const matching = this.matchingPods(lease, inventory);
					if (matching.length !== 1) {
						throw new RunPodControlPlaneError(
							"ownership_not_proven",
							"RunPod phase transition requires one freshly owned Pod",
						);
					}
					await this.auditDecision(inventory, {
						kind: "runpod_decision",
						reason: "execution adapter lifecycle transition",
						decision: `enter_${command.phase}`,
						attempt: lease.owner.attempt,
						result: "approved",
						leaseRef: lease.ref,
						operationId,
						extra: { podId: matching[0]?.id },
					});
					if (command.phase === "collecting") {
						// A new try at the result: how the last one went is past.
						const hold = await store.openHold(lease.ref, lease.owner.ownerKey);
						if (hold) await store.setHeldCollect(hold.subject, null);
					}
					return providerLease(
						await store.updateLease(leaseRefValue, { phase: command.phase }),
					);
				});
			});
		}
		if (command.type === "collect") {
			const observed = await this.observe(leaseRefValue);
			if (!observed) throw new Error(`unknown RunPod lease ${leaseRefValue}`);
			return observed;
		}
		throw new RunPodControlPlaneError(
			"remote_control_boundary",
			"RunPod process control belongs to the remote execution adapter",
		);
	}

	private async provision(
		ref: string,
		_commandOperationId: string,
	): Promise<ProviderLease> {
		return this.serializeMutation(async () => {
			const store = await this.accountStore();
			return store.withMutationLock(async () => {
				const lease = await store.getLease(ref);
				if (!lease) throw new Error(`unknown RunPod lease ${ref}`);
				this.refuseUnbound(lease);
				if (lease.phase === "absent") {
					throw new RunPodControlPlaneError(
						"lease_absent",
						"an absent RunPod lease cannot be reprovisioned",
					);
				}
				// Post-linkage and every restart are validation-only. Missing, partial,
				// unsafe, or mismatched evidence must fail before any provider decision.
				const ssh = await this.loadLeaseBootstrap(lease);
				const createRequest = createOperationRequest(lease);
				const inventory = await this.fullInventory("before-provision");
				const inspection = await this.assertUnambiguousInventory(inventory);
				if (inspection.untrackedOwned.length > 0) {
					await this.registerUntrackedOwned(inventory, inspection);
					this.gate.close(
						"RunPod inventory contains an untracked namespace-owned Pod",
					);
					throw new RunPodControlPlaneError(
						"untracked_owned_pod",
						"RunPod inventory contains an untracked namespace-owned Pod",
					);
				}
				await this.assertCleanupDrained(inventory, store);
				const matching = this.matchingPods(lease, inventory);
				const liveMatching = matching.filter(isLivePod);
				if (matching.length === 1 && liveMatching.length === 1) {
					await this.completeRecoveredCreate(
						store,
						lease,
						liveMatching[0] as RunPodPod,
					);
					const adopted = await this.adopt(
						lease,
						liveMatching[0] as RunPodPod,
						`${lease.createOperationId}/adopt`,
						inventory,
						"launch",
					);
					await this.openGateIfSafe(store);
					return providerLease(adopted);
				}
				if (matching.length > 1) {
					this.gate.close("multiple Pods match one RunPod create operation");
					throw new RunPodControlPlaneError(
						"ambiguous_create",
						"multiple Pods match one RunPod create operation",
					);
				}
				if (matching.length === 1) {
					this.closeAmbiguousCreate();
				}
				const currentPolicy = effectiveRunPodPolicy(
					this.policy,
					this.options.projectPolicy?.(lease.owner.projectId),
				);
				enforceRunPodRequest(lease.request, currentPolicy);
				const unseen = await this.unlistedHeld(inventory, lease.ref);
				const live = [
					...inventory.pods.filter(isLivePod).map((pod) => ({
						id: pod.id,
						hourlyPrice: listedPrice(pod),
					})),
					...unseen,
				];
				enforceRunPodAccountCaps(live, lease.request, {
					...currentPolicy,
					maxConcurrentPods: currentPolicy.machine.maxConcurrentPods ?? null,
				});
				const projectUnseen = unseen.filter(
					(pod) => pod.projectId === lease.owner.projectId,
				).length;
				const projectListed = inventory.pods.filter((pod) => {
					if (!isLivePod(pod)) return false;
					const metadata = inventory.metadata.get(pod.id);
					return (
						metadata?.ns === currentPolicy.machine.ownershipNamespace &&
						metadata.account === currentPolicy.machine.accountId &&
						metadata.project === lease.owner.projectId
					);
				}).length;
				const projectLive = projectListed + projectUnseen;
				if (
					currentPolicy.maxConcurrentPods !== null &&
					projectLive >= currentPolicy.maxConcurrentPods
				) {
					throw new RunPodControlPlaneError(
						"project_concurrency_cap",
						"RunPod project concurrent Pod ceiling reached",
					);
				}
				// The record commits first, so every create is findable after a crash.
				await this.options.core?.beforeCreate(lease.owner, lease.ref);
				const state = await store.recordOperationIntent({
					operationId: lease.createOperationId,
					leaseRef: lease.ref,
					kind: "create",
					request: createRequest,
				});
				if (state !== "intent") {
					this.closeAmbiguousCreate();
				}
				await this.auditDecision(inventory, {
					kind: "runpod_decision",
					reason: "fresh account and project caps admit the requested shape",
					decision: "create_owned_pod",
					attempt: lease.owner.attempt,
					result: "submitted",
					leaseRef: lease.ref,
					operationId: lease.createOperationId,
					extra: { requestedShape: lease.request },
				});
				await store.updateLease(ref, { phase: "provisioning" });
				// Validate the restart bootstrap while replacement is still legally
				// possible. Once `submitted` commits, this evidence is immutable.
				const mayCallProvider = await store.markOperationSubmitted(
					lease.createOperationId,
				);
				if (!mayCallProvider) {
					this.closeAmbiguousCreate();
				}
				let createFailed = false;
				try {
					await this.options.client.createPod({
						name: `mfw-${lease.owner.runId.slice(0, 24)}`,
						request: lease.request,
						createEnv: {
							[RUNPOD_OWNERSHIP_ENV]: lease.ownershipEncoded,
							SSH_PUBLIC_KEY: ssh.publicKey,
							PUBLIC_KEY: ssh.publicKey,
						},
					});
				} catch {
					// A timeout may have happened after RunPod committed the create.
					createFailed = true;
				}
				let after: Inventory;
				try {
					after = await this.fullInventory("after-create");
				} catch (error) {
					await store.finishOperation(lease.createOperationId, "ambiguous", {
						errorCode: "inventory_failed_after_create",
					});
					throw error;
				}
				await this.assertUnambiguousInventory(after);
				const createdMatches = this.matchingPods(lease, after);
				const created = createdMatches.filter(isLivePod);
				if (created.length !== 1 || createdMatches.length !== 1) {
					await this.auditDecision(after, {
						kind: "runpod_decision_result",
						reason: "provider create outcome requires exactly one strong match",
						decision: "create_owned_pod",
						attempt: lease.owner.attempt,
						result: "ambiguous",
						leaseRef: lease.ref,
						operationId: lease.createOperationId,
					});
					await store.finishOperation(lease.createOperationId, "ambiguous", {
						errorCode:
							createdMatches.length > 1
								? "duplicate_create"
								: "create_outcome_unknown",
					});
					this.gate.close(
						"RunPod create outcome is ambiguous; automatic retry is forbidden",
					);
					throw new RunPodControlPlaneError(
						"ambiguous_create",
						"RunPod create outcome is ambiguous; automatic retry is forbidden",
					);
				}
				await store.finishOperation(lease.createOperationId, "completed", {
					result: { podId: created[0]?.id, recoveredAfterError: createFailed },
				});
				const adopted = await this.adopt(
					lease,
					created[0] as RunPodPod,
					`${lease.createOperationId}/post-create-adopt`,
					after,
				);
				await this.openGateIfSafe(store);
				return providerLease(adopted);
			});
		});
	}

	private async deleteAndConfirm(
		lease: RunPodLeaseRecord,
		pod: RunPodPod,
		operationId: string,
		reason: string,
		byOwner = false,
	): Promise<RunPodLeaseRecord> {
		const store = await this.accountStore();
		const decisionInventory = await this.fullInventory(
			"before-delete-decision",
		);
		await this.assertUnambiguousInventory(decisionInventory);
		const freshPod = decisionInventory.pods.find(
			(candidate) => candidate.id === pod.id,
		);
		if (!freshPod) {
			if (this.matchingPods(lease, decisionInventory).length > 0) {
				this.gate.close("RunPod lease ownership moved to a different Pod id");
				throw new RunPodControlPlaneError(
					"ambiguous_ownership",
					"RunPod lease ownership moved to a different Pod id",
				);
			}
			if (await this.missingButHeld(lease))
				throw new RunPodControlPlaneError("result_held", UNLISTED_REFUSAL);
			await this.auditDecision(decisionInventory, {
				kind: "runpod_decision",
				reason,
				decision: "confirm_absence",
				attempt: lease.teardownAttempts,
				result: "absent",
				leaseRef: lease.ref,
				operationId,
				extra: { podId: pod.id },
			});
			await this.removeLeaseBootstrap(lease);
			return store.updateLease(lease.ref, {
				phase: "absent",
				lastObservedAt: decisionInventory.observedAt,
				lastErrorCode: null,
			});
		}
		const expected = decodeRunPodOwnership(lease.ownershipEncoded);
		const actual = decodeRunPodOwnership(freshPod.env[RUNPOD_OWNERSHIP_ENV]);
		if (!expected || !actual || !sameRunPodOwnership(expected, actual)) {
			this.gate.close("RunPod delete refused because ownership proof failed");
			throw new RunPodControlPlaneError(
				"ownership_not_proven",
				"RunPod delete refused because ownership proof failed",
			);
		}
		// Before anything is recorded or marked as being deleted.
		await this.refuseHeldDelete(lease, actual, freshPod.id, byOwner);
		await store.recordOperationIntent({
			operationId,
			leaseRef: lease.ref,
			kind: "delete",
			request: { podId: pod.id, reason, ...(byOwner ? { byOwner } : {}) },
		});
		await this.auditDecision(decisionInventory, {
			kind: "runpod_decision",
			reason,
			decision: "delete_owned_pod",
			attempt: lease.teardownAttempts + 1,
			result: "submitted",
			leaseRef: lease.ref,
			operationId,
			extra: { podId: freshPod.id },
		});
		await store.updateLease(lease.ref, {
			phase: "terminating",
			providerPodId: pod.id,
			incrementTeardown: true,
		});
		let deleteError: unknown = null;
		try {
			await this.deleteAtProvider(freshPod.id, lease, actual, byOwner);
		} catch (error) {
			deleteError = error;
		}
		for (let attempt = 0; attempt < this.absenceAttempts; attempt++) {
			const inventory = await this.fullInventory("confirm-absence");
			await this.assertUnambiguousInventory(inventory);
			if (
				!inventory.pods.some((candidate) => candidate.id === freshPod.id) &&
				this.matchingPods(lease, inventory).length === 0
			) {
				try {
					await this.removeLeaseBootstrap(lease);
				} catch {
					await store.finishOperation(operationId, "failed", {
						errorCode: "ssh_key_cleanup_failed",
					});
					await store.updateLease(lease.ref, {
						phase: "terminating",
						lastErrorCode: "ssh_key_cleanup_failed",
					});
					throw new RunPodControlPlaneError(
						"ssh_key_cleanup_failed",
						"RunPod is absent but SSH bootstrap cleanup is incomplete",
					);
				}
				await store.finishOperation(operationId, "completed", {
					result: { podId: freshPod.id, absenceConfirmed: true },
				});
				await this.auditDecision(inventory, {
					kind: "runpod_decision_result",
					reason,
					decision: "delete_owned_pod",
					attempt: lease.teardownAttempts + 1,
					result: "absence_confirmed",
					leaseRef: lease.ref,
					operationId,
					extra: { podId: freshPod.id },
				});
				return store.updateLease(lease.ref, {
					phase: "absent",
					lastObservedAt: Date.now(),
					lastErrorCode: null,
				});
			}
			if (attempt + 1 < this.absenceAttempts)
				await Bun.sleep(this.absenceDelayMs);
		}
		const code = deleteError ? safeCode(deleteError) : "absence_not_confirmed";
		await store.finishOperation(operationId, "ambiguous", { errorCode: code });
		await store.updateLease(lease.ref, {
			phase: "terminating",
			lastErrorCode: code,
		});
		await this.auditDecision(decisionInventory, {
			kind: "runpod_decision_result",
			reason,
			decision: "delete_owned_pod",
			attempt: lease.teardownAttempts + 1,
			result: "cleanup_pending",
			leaseRef: lease.ref,
			operationId,
			extra: { podId: freshPod.id, errorCode: code },
		});
		this.gate.close("RunPod deletion has not been confirmed absent");
		throw new RunPodControlPlaneError(
			"absence_not_confirmed",
			"RunPod deletion has not been confirmed absent",
		);
	}

	private async cleanupUntrackedOwned(
		record: RunPodCleanupRecord,
		reason: string,
		byOwner = false,
	): Promise<void> {
		const store = await this.accountStore();
		const inventory = await this.fullInventory(
			"before-untracked-delete-decision",
		);
		await this.assertUnambiguousInventory(inventory);
		const expected = decodeRunPodOwnership(record.ownershipEncoded);
		if (!expected) {
			throw new RunPodControlPlaneError(
				"ownership_not_proven",
				"RunPod cleanup has invalid durable ownership proof",
			);
		}
		const pod = inventory.pods.find(
			(candidate) => candidate.id === record.podId,
		);
		if (!pod) {
			const movedIdentity = inventory.pods.some((candidate) => {
				const actual = inventory.metadata.get(candidate.id);
				return actual ? sameRunPodOwnership(expected, actual) : false;
			});
			if (movedIdentity) {
				this.gate.close("RunPod cleanup ownership moved to a different Pod id");
				throw new RunPodControlPlaneError(
					"ambiguous_ownership",
					"RunPod cleanup ownership moved to a different Pod id",
				);
			}
			await this.auditDecision(inventory, {
				kind: "runpod_decision_result",
				reason,
				decision: "cleanup_untracked_owned_pod",
				attempt: record.cleanupAttempts,
				result: "absence_confirmed",
				extra: { podId: record.podId },
			});
			await store.confirmCleanupAbsence(record.podId, inventory.observedAt);
			return;
		}
		const actual = decodeRunPodOwnership(pod.env[RUNPOD_OWNERSHIP_ENV]);
		const policy = this.requireEnabled();
		if (
			!expected ||
			!actual ||
			!sameRunPodOwnership(expected, actual) ||
			actual.ns !== policy.ownershipNamespace ||
			actual.account !== policy.accountId
		) {
			this.gate.close(
				"RunPod untracked cleanup refused because ownership proof changed",
			);
			throw new RunPodControlPlaneError(
				"ownership_not_proven",
				"RunPod untracked cleanup refused because ownership proof changed",
			);
		}
		await this.refuseHeldDelete(null, actual, pod.id, byOwner);
		const operationId = `cleanup/${pod.id}/${record.cleanupAttempts + 1}`;
		await store.recordOperationIntent({
			operationId,
			leaseRef: null,
			kind: "delete",
			request: {
				podId: pod.id,
				reason,
				ownership: "strong_token",
				...(byOwner ? { byOwner } : {}),
			},
		});
		await this.auditDecision(inventory, {
			kind: "runpod_decision",
			reason,
			decision: "cleanup_untracked_owned_pod",
			attempt: record.cleanupAttempts + 1,
			result: "submitted",
			operationId,
			extra: { podId: pod.id },
		});
		await store.recordCleanupAttempt(pod.id, null);
		let deleteError: unknown = null;
		try {
			await this.deleteAtProvider(pod.id, null, actual, byOwner);
		} catch (error) {
			deleteError = error;
		}
		for (let attempt = 0; attempt < this.absenceAttempts; attempt++) {
			const confirmation = await this.fullInventory(
				"confirm-untracked-absence",
			);
			await this.assertUnambiguousInventory(confirmation);
			const ownershipPresent = confirmation.pods.some((candidate) => {
				const actual = confirmation.metadata.get(candidate.id);
				return actual ? sameRunPodOwnership(expected, actual) : false;
			});
			if (
				!confirmation.pods.some((candidate) => candidate.id === pod.id) &&
				!ownershipPresent
			) {
				await this.auditDecision(confirmation, {
					kind: "runpod_decision_result",
					reason,
					decision: "cleanup_untracked_owned_pod",
					attempt: record.cleanupAttempts + 1,
					result: "absence_confirmed",
					operationId,
					extra: { podId: pod.id },
				});
				await store.confirmCleanupAbsence(pod.id, confirmation.observedAt);
				await store.finishOperation(operationId, "completed", {
					result: { podId: pod.id, absenceConfirmed: true },
				});
				return;
			}
			if (attempt + 1 < this.absenceAttempts) {
				await Bun.sleep(this.absenceDelayMs);
			}
		}
		const code = deleteError ? safeCode(deleteError) : "absence_not_confirmed";
		await store.setCleanupError(pod.id, code);
		await store.finishOperation(operationId, "ambiguous", { errorCode: code });
		this.gate.close("RunPod owned cleanup has not been confirmed absent");
		throw new RunPodControlPlaneError(
			"absence_not_confirmed",
			"RunPod owned cleanup has not been confirmed absent",
		);
	}

	private async registerUntrackedOwned(
		inventory: Inventory,
		inspection: InventoryInspection,
		kept: KeptPods = new KeptPods(),
	): Promise<{ records: RunPodCleanupRecord[] }> {
		const store = await this.accountStore();
		const records: RunPodCleanupRecord[] = [];
		for (const { pod, metadata, encoded } of inspection.untrackedOwned) {
			const ownerResolution = await this.resolveOwner(metadata, null);
			if (ownerResolution?.state === "unavailable") {
				kept.keep(pod.id, ownerResolution);
				this.closeForOwner(ownerResolution);
				await this.auditDecision(inventory, {
					kind: "owner_unavailable",
					reason: ownerResolution.unbound
						? "the Pod's owner names no repository"
						: "the configured owner project could not attach; ownership is not authoritatively detached",
					decision: "retain_owned_pod_and_close_dispatch",
					attempt: 1,
					result: ownerResolution.reason,
					extra: { podId: pod.id, ownerKey: metadata.owner },
				});
				continue;
			}
			const held = await this.heldAnswer(null, metadata, pod.id);
			if (held.refusal) {
				kept.holds(pod.id);
				continue;
			}
			const record = await store.enqueueCleanup({
				podId: pod.id,
				pod,
				ownershipEncoded: encoded,
				projectId: metadata.project,
				runId: metadata.run,
				taskId: metadata.task,
				attempt: metadata.attempt,
				ownerKey: metadata.owner,
			});
			records.push(record);
			await this.auditDecision(inventory, {
				kind: "untracked_owned_pod",
				reason: "namespace ownership is valid but no durable lease exists",
				decision: "enqueue_cleanup",
				attempt: record.cleanupAttempts + 1,
				result: "cleanup_pending",
				extra: { podId: pod.id, ownerKey: metadata.owner },
			});
		}
		return { records };
	}

	private async dispose(
		ref: string,
		operationId: string,
		reason: string,
	): Promise<ProviderLease> {
		return this.serializeMutation(async () => {
			const store = await this.accountStore();
			return store.withMutationLock(async () => {
				const lease = await store.getLease(ref);
				if (!lease) throw new Error(`unknown RunPod lease ${ref}`);
				const inventory = await this.fullInventory("before-delete");
				await this.assertUnambiguousInventory(inventory);
				const matching = this.matchingPods(lease, inventory);
				if (matching.length > 0) this.refuseUnbound(lease);
				if (matching.length === 0) {
					if (await this.missingButHeld(lease))
						throw new RunPodControlPlaneError("result_held", UNLISTED_REFUSAL);
					await this.auditDecision(inventory, {
						kind: "runpod_decision",
						reason,
						decision: "confirm_absence",
						attempt: lease.teardownAttempts,
						result: "absent",
						leaseRef: lease.ref,
						operationId,
					});
					await this.removeLeaseBootstrap(lease);
					const absent = await store.updateLease(ref, {
						phase: "absent",
						lastObservedAt: Date.now(),
					});
					await this.openGateIfSafe(store);
					return providerLease(absent);
				}
				if (matching.length !== 1) {
					this.gate.close("RunPod delete target ownership is ambiguous");
					throw new RunPodControlPlaneError(
						"ambiguous_ownership",
						"RunPod delete target ownership is ambiguous",
					);
				}
				const absent = await this.deleteAndConfirm(
					lease,
					matching[0] as RunPodPod,
					operationId,
					reason,
				);
				await this.openGateIfSafe(store);
				return providerLease(absent);
			});
		});
	}

	async observe(ref: string): Promise<ProviderLease | null> {
		if (!this.policy.enabled) return null;
		return this.serializeMutation(async () => {
			const store = await this.accountStore();
			return store.withMutationLock(async () => {
				const lease = await store.getLease(ref);
				if (!lease) return null;
				const inventory = await this.fullInventory("observe");
				await this.assertUnambiguousInventory(inventory);
				const matching = this.matchingPods(lease, inventory);
				const liveMatching = matching.filter(isLivePod);
				const createState = await store.getOperationState(
					lease.createOperationId,
				);
				// Observed as it was recorded: nothing is concluded or done.
				if (matching.length > 0 && this.unbound(lease.owner)) {
					this.gate.close(UNBOUND_GATE);
					return providerLease(lease);
				}
				if (matching.length === 0) {
					if (isAmbiguousCreateBoundary(createState)) {
						this.closeAmbiguousCreate();
					}
					if (lease.phase !== "intent" && (await this.missingButHeld(lease))) {
						await this.retain(
							inventory,
							lease,
							lease.providerPodId ?? "",
							"unlisted",
						);
						return providerLease(lease);
					}
					if (lease.phase !== "intent") {
						await this.auditDecision(inventory, {
							kind: "runpod_decision",
							reason: "fresh observation contains no matching Pod",
							decision: "confirm_absence",
							attempt: lease.teardownAttempts,
							result: "absent",
							leaseRef: lease.ref,
						});
						await this.removeLeaseBootstrap(lease);
					} else {
						await this.auditDecision(inventory, {
							kind: "runpod_decision",
							reason: "fresh observation contains no submitted Pod",
							decision: "close_unused_intent",
							attempt: lease.owner.attempt,
							result: "absent",
							leaseRef: lease.ref,
						});
					}
					return providerLease(
						await store.updateLease(ref, {
							phase: "absent",
							lastObservedAt: Date.now(),
						}),
					);
				}
				if (matching.length !== 1 || liveMatching.length > 1) {
					this.gate.close("RunPod observation found ambiguous ownership");
					throw new RunPodControlPlaneError(
						"ambiguous_ownership",
						"RunPod observation found ambiguous ownership",
					);
				}
				if (liveMatching.length === 0) {
					if (isAmbiguousCreateBoundary(createState)) {
						this.closeAmbiguousCreate();
					}
					const stopped = await this.heldAnswer(
						lease,
						null,
						(matching[0] as RunPodPod).id,
					);
					if (stopped.refusal) {
						await this.retain(
							inventory,
							lease,
							(matching[0] as RunPodPod).id,
							"stopped",
						);
						return providerLease(lease);
					}
					return providerLease(
						await this.deleteAndConfirm(
							lease,
							matching[0] as RunPodPod,
							`${lease.ref}/observe-non-live-delete/${Date.now()}`,
							"owned_non_live_pod",
						),
					);
				}
				const pod = liveMatching[0] as RunPodPod;
				const recoveredCreate = createState !== "completed";
				if (recoveredCreate) {
					await this.completeRecoveredCreate(store, lease, pod);
				}
				if (
					!recoveredCreate &&
					(lease.phase === "absent" || lease.phase === "failed")
				) {
					const orphan = await this.heldAnswer(lease, null, pod.id);
					if (!orphan.refusal) {
						return providerLease(
							await this.deleteAndConfirm(
								lease,
								pod,
								`${lease.ref}/observe-orphan-delete/${Date.now()}`,
								"owned_orphan",
							),
						);
					}
					// With a result on it, it is taken back so that the result can
					// be collected. Where mfw cannot tell, it is left as it is.
					if (!orphan.hold) return providerLease(lease);
				}
				return providerLease(
					await this.adopt(
						lease,
						pod,
						`${ref}/observe/${Date.now()}`,
						inventory,
					),
				);
			});
		});
	}

	/** Freshly prove the lease/Pod/key binding before constructing SSH transport. */
	async connection(ref: string): Promise<RunPodLeaseConnection | null> {
		if (!this.policy.enabled) return null;
		this.requireEnabled();
		return this.serializeMutation(async () => {
			const store = await this.accountStore();
			return store.withMutationLock(async () => {
				const lease = await store.getLease(ref);
				if (!lease) throw new Error(`unknown RunPod lease ${ref}`);
				this.refuseUnbound(lease);
				const inventory = await this.fullInventory("ssh-connection");
				await this.assertUnambiguousInventory(inventory);
				const matching = this.matchingPods(lease, inventory).filter(isLivePod);
				if (matching.length === 0) return null;
				if (matching.length !== 1) {
					throw new RunPodControlPlaneError(
						"ambiguous_ownership",
						"RunPod SSH connection ownership is ambiguous",
					);
				}
				const pod = matching[0] as RunPodPod;
				if (
					lease.providerPodId !== pod.id ||
					!["ready", "staging", "executing", "collecting"].includes(
						lease.phase,
					) ||
					pod.desiredStatus !== "RUNNING" ||
					pod.machine === null
				) {
					return null;
				}
				const key = await this.loadLeaseBootstrap(lease);
				if (
					pod.env.SSH_PUBLIC_KEY !== key.publicKey ||
					(pod.env.PUBLIC_KEY !== undefined &&
						!sameSshPublicKey(pod.env.PUBLIC_KEY, key.publicKey))
				) {
					throw new RunPodControlPlaneError(
						"ssh_bootstrap_mismatch",
						"live RunPod Pod does not carry the lease SSH public key",
					);
				}
				const host = pod.publicIp;
				const port = pod.portMappings["22"];
				if (!host || !port) return null;
				let pinned = lease;
				if (
					lease.sshHost === null &&
					lease.sshPort === null &&
					lease.sshHostPublicKey === null
				) {
					let hostPublicKey: string;
					try {
						hostPublicKey = this.options.resolveSshHostKey
							? await this.options.resolveSshHostKey(host, port)
							: await scanRunPodDirectSshHostKey({ host, port });
					} catch (error) {
						// RUNNING and the SSH port can be published before sshd accepts
						// connections: treat that as "not ready yet". Identity failures stay fatal.
						if (
							error instanceof RemoteTransportError &&
							error.failure === "network_lost"
						)
							return null;
						throw error;
					}
					pinned = await store.pinLeaseSshEndpoint(lease.ref, {
						host,
						port,
						hostPublicKey,
					});
				}
				if (
					pinned.sshHost !== host ||
					pinned.sshPort !== port ||
					!pinned.sshHostPublicKey
				) {
					this.gate.close("RunPod SSH endpoint changed after it was pinned");
					throw new RunPodControlPlaneError(
						"ssh_endpoint_mismatch",
						"RunPod SSH endpoint changed after it was pinned",
					);
				}
				return {
					lease: providerLease(lease),
					endpoint: {
						mode: "runpod-direct",
						podId: pod.id,
						principal: "root",
						host,
						port,
						privateKeyPath: key.privateKeyPath,
						hostPublicKey: pinned.sshHostPublicKey,
					},
				};
			});
		});
	}

	async podPresent(podId: string): Promise<boolean> {
		if (!this.policy.enabled) return false;
		return this.serializeMutation(async () =>
			(await this.fullInventory("ssh-failure-presence")).pods.some(
				(pod) => pod.id === podId,
			),
		);
	}

	/**
	 * Whether a lease has no Pod left, by what the account has recorded or a
	 * fresh listing. Reads only: nothing is deleted or adopted.
	 */
	async leaseHasNoPod(ref: string): Promise<boolean> {
		if (!this.policy.enabled) return false;
		return this.serializeMutation(async () => {
			const store = await this.accountStore();
			const lease = await store.getLease(ref);
			if (!lease || lease.phase === "absent") return true;
			// A create that may still arrive is not a Pod that is gone.
			const create = await store.getOperationState(lease.createOperationId);
			if (isAmbiguousCreateBoundary(create)) return false;
			const inventory = await this.fullInventory("held-result-check");
			if (this.matchingPods(lease, inventory).length > 0) return false;
			// A held one is gone only once listing after listing has missed it.
			return !(await this.missingButHeld(lease));
		});
	}

	async inventory(targetKind: string): Promise<readonly ProviderLease[]> {
		if (targetKind !== "runpod" || !this.policy.enabled) return [];
		await this.reconcile("inventory");
		return (await (await this.accountStore()).listLeases()).map(providerLease);
	}

	/** Global API command: refresh uses the always-on reconciler itself. */
	async refresh(reason = "operator_refresh"): Promise<RunPodAccountReadModel> {
		if (this.policy.enabled) await this.reconcile(`api:${reason}`);
		else {
			await this.serializeMutation(() =>
				this.refreshAccountBalance(`api:${reason}`),
			);
		}
		return this.readModel();
	}

	private async settings(): Promise<RunPodOperatorSettingsRecord> {
		if (this.operatorSettings) return this.operatorSettings;
		const store = await this.accountStore();
		this.operatorSettings = await store.initializeOperatorSettings(
			this.currentPolicy,
		);
		this.currentPolicy = RunPodMachinePolicySchema.parse(
			this.operatorSettings.policy,
		);
		return this.operatorSettings;
	}

	private policyWeakening(
		next: RunPodMachinePolicy,
		allowCostLimitChanges = false,
	): string | null {
		if ((next.accountId ?? "default") !== this.accountId) {
			return "RunPod account id cannot be changed in-place";
		}
		if (!this.currentPolicy.enabled) return null;
		if (!next.enabled) {
			return "An enabled RunPod account must be paused instead of discarding its ownership identity";
		}
		for (const field of [
			"ownershipNamespace",
			"sshProxyAccountSuffix",
			"sshHostPublicKey",
		] as const) {
			if (next[field] !== this.currentPolicy[field]) {
				return `RunPod ${field} is immutable after account enablement`;
			}
		}
		for (const field of [
			"allowedGpuTypes",
			"allowedCpuFlavors",
			"allowedImages",
			"allowedClouds",
		] as const) {
			const before = this.currentPolicy[field];
			const after = next[field];
			if (before !== undefined && after === undefined) {
				return `RunPod ${field} cannot become unrestricted after account enablement`;
			}
			const prior = new Set<string>(before ?? []);
			if (after?.some((value) => !prior.has(value))) {
				return `RunPod ${field} cannot be expanded after account enablement`;
			}
		}
		for (const field of [
			"maxHourlyPrice",
			"maxGpuCount",
			"maxConcurrentPods",
			"maxAggregateHourlyPrice",
			"maxRuntimeMinutes",
			"maxRunSpend",
		] as const) {
			if (
				allowCostLimitChanges &&
				(field === "maxHourlyPrice" ||
					field === "maxAggregateHourlyPrice" ||
					field === "maxRuntimeMinutes" ||
					field === "maxRunSpend")
			)
				continue;
			const before = this.currentPolicy[field];
			const after = next[field];
			if (before !== undefined && after === undefined) {
				return `RunPod ${field} cannot become unrestricted after account enablement`;
			}
			if (before !== undefined && after !== undefined && after > before) {
				return `RunPod ${field} cannot be raised after account enablement`;
			}
		}
		const priorInterval =
			this.currentPolicy.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
		const nextInterval =
			next.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
		if (nextInterval > priorInterval) {
			return "RunPod reconciliation interval cannot be weakened after account enablement";
		}
		return null;
	}

	async updateMachineSafety(input: {
		expectedVersion: number;
		safety: unknown;
		actor: string;
	}): Promise<RunPodAccountReadModel> {
		const safety: RunPodMachineSafety = RunPodMachineSafetySchema.parse(
			input.safety,
		);
		if (!safety.enabled) {
			throw new RunPodControlPlaneError(
				"invalid_operator_change",
				"RunPod is paused from the operations page instead of disabling its ownership identity",
			);
		}
		let next: RunPodMachinePolicy;
		if (this.currentPolicy.enabled) {
			next = { ...this.currentPolicy, ...safety, enabled: true };
		} else {
			next = {
				...safety,
				enabled: true,
				accountId: this.accountId,
				ownershipNamespace: `mfw:${randomUUID()}`,
				reconcileIntervalMs: DEFAULT_RECONCILE_INTERVAL_MS,
			};
		}
		return this.updateMachinePolicy({
			expectedVersion: input.expectedVersion,
			policy: next,
			actor: input.actor,
			allowCostLimitChanges: true,
		});
	}

	async updateMachinePolicy(input: {
		expectedVersion: number;
		policy: unknown;
		actor: string;
		reason?: string;
		allowCostLimitChanges?: boolean;
	}): Promise<RunPodAccountReadModel> {
		const actor = input.actor.trim();
		const reason = input.reason?.trim() || "Updated RunPod safety settings";
		if (!actor) {
			throw new RunPodControlPlaneError(
				"invalid_operator_change",
				"RunPod policy changes require an actor",
			);
		}
		const parsed = RunPodMachinePolicySchema.safeParse(input.policy);
		if (!parsed.success) {
			const store = await this.accountStore();
			await store.audit({
				kind: "operator_policy_rejected",
				detail: {
					actor,
					reason,
					result: "invalid_policy",
					issues: parsed.error.issues.map((issue) => ({
						path: issue.path.join("."),
						message: issue.message,
					})),
				},
			});
			throw new RunPodControlPlaneError(
				"invalid_machine_policy",
				"RunPod machine policy is invalid",
			);
		}
		const next = parsed.data;
		const weakening = this.policyWeakening(next, input.allowCostLimitChanges);
		if (weakening) {
			const store = await this.accountStore();
			await store.audit({
				kind: "operator_policy_rejected",
				detail: {
					actor,
					reason,
					result: "safety_boundary_weakened",
					message: weakening,
				},
			});
			throw new RunPodControlPlaneError(
				"policy_safety_boundary_weakened",
				weakening,
			);
		}
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.withMutationLock(async () => {
				const prior = await this.settings();
				if (prior.version !== input.expectedVersion) {
					throw new RunPodControlPlaneError(
						"settings_version_conflict",
						"RunPod operator settings changed; refresh before retrying",
					);
				}
				this.gate.close(
					"RunPod policy change is awaiting fresh reconciliation",
				);
				try {
					this.operatorSettings = await store.updateOperatorSettings({
						expectedVersion: input.expectedVersion,
						policy: next,
						dispatchPaused: prior.dispatchPaused,
						actor,
						reason,
					});
				} catch (error) {
					if (
						error instanceof Error &&
						error.message.includes("version conflict")
					) {
						throw new RunPodControlPlaneError(
							"settings_version_conflict",
							"RunPod operator settings changed; refresh before retrying",
						);
					}
					throw error;
				}
				this.currentPolicy = next;
				await this.options.core?.policyChanged(next);
				await store.audit({
					kind: "operator_policy_updated",
					detail: {
						actor,
						reason,
						version: this.operatorSettings.version,
						enabled: next.enabled,
						ceilings: next.enabled ? policyCeilings(next) : null,
						allowedGpuTypes: next.enabled
							? (next.allowedGpuTypes ?? null)
							: null,
						allowedCpuFlavors: next.enabled
							? (next.allowedCpuFlavors ?? null)
							: null,
						allowedImages: next.enabled ? (next.allowedImages ?? null) : null,
						allowedClouds: next.enabled ? (next.allowedClouds ?? null) : null,
					},
				});
			});
		});
		if (next.enabled) await this.reconcile("operator-policy-change");
		return this.readModel();
	}

	async setDispatchPaused(input: {
		expectedVersion: number;
		paused: boolean;
		actor: string;
		reason?: string;
	}): Promise<RunPodAccountReadModel> {
		const actor = input.actor.trim();
		const reason =
			input.reason?.trim() ||
			(input.paused ? "Paused RunPod dispatch" : "Resumed RunPod dispatch");
		if (!actor) {
			throw new RunPodControlPlaneError(
				"invalid_operator_change",
				"RunPod pause changes require an actor",
			);
		}
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.withMutationLock(async () => {
				const prior = await this.settings();
				if (prior.version !== input.expectedVersion) {
					throw new RunPodControlPlaneError(
						"settings_version_conflict",
						"RunPod operator settings changed; refresh before retrying",
					);
				}
				if (input.paused) {
					this.gate.close("RunPod dispatch is paused by the operator");
				} else {
					this.gate.close(
						"RunPod resume is awaiting credential validation and fresh reconciliation",
					);
					this.requireEnabled();
					if (!(await this.options.client.credentialReady())) {
						throw new RunPodControlPlaneError(
							"credential_missing",
							"RunPod dispatch cannot resume without a stored credential",
						);
					}
					// Reconcile while the durable operator pause is still set. A failure
					// therefore leaves both the requested state and effective gate closed.
					await this.reconcileWithLock("operator-resume-prerequisite", store);
				}
				this.operatorSettings = await store.updateOperatorSettings({
					expectedVersion: input.expectedVersion,
					policy: this.currentPolicy,
					dispatchPaused: input.paused,
					actor,
					reason,
				});
				await store.audit({
					kind: input.paused
						? "operator_dispatch_paused"
						: "operator_dispatch_resumed",
					detail: {
						actor,
						reason,
						version: this.operatorSettings.version,
					},
				});
				if (!input.paused) this.openGate();
			});
		});
		return this.readModel();
	}

	/** Global API command: no provider mutation exists outside this lock/queue. */
	async requestCleanup(input: {
		podId: string;
		reason: string;
		actor: string;
		confirmed: true;
		expectedOwnershipFingerprint: string;
		expectedObservedAt: number;
	}): Promise<RunPodAccountReadModel> {
		const { podId, reason } = input;
		if (!podId.trim() || !reason.trim()) {
			throw new RunPodControlPlaneError(
				"invalid_cleanup_request",
				"RunPod cleanup requires a Pod id and reason",
			);
		}
		this.requireEnabled();
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.withMutationLock(async () => {
				const inventory = await this.fullInventory("api:cleanup");
				if (!input.confirmed || !input.actor.trim()) {
					throw new RunPodControlPlaneError(
						"cleanup_confirmation_required",
						"RunPod cleanup requires explicit operator confirmation",
					);
				}
				const inspection = await this.assertUnambiguousInventory(inventory);
				await this.registerUntrackedOwned(inventory, inspection);
				const pod = inventory.pods.find((candidate) => candidate.id === podId);
				if (inventory.observedAt < input.expectedObservedAt) {
					throw new RunPodControlPlaneError(
						"stale_cleanup_confirmation",
						"RunPod cleanup confirmation is newer than the provider inventory",
					);
				}
				const encoded = pod ? pod.env[RUNPOD_OWNERSHIP_ENV] : undefined;
				const fingerprint = encoded
					? createHash("sha256").update(encoded).digest("hex")
					: null;
				if (pod && fingerprint !== input.expectedOwnershipFingerprint) {
					throw new RunPodControlPlaneError(
						"cleanup_identity_changed",
						"RunPod cleanup refused because the live ownership identity changed",
					);
				}
				await store.audit({
					kind: "operator_cleanup_confirmed",
					detail: { podId, reason, actor: input.actor.trim() },
				});
				if (!pod) {
					const queued = await store.getCleanup(podId);
					if (queued) {
						const expected = decodeRunPodOwnership(queued.ownershipEncoded);
						if (
							expected &&
							inventory.pods.some((candidate) => {
								const actual = inventory.metadata.get(candidate.id);
								return actual ? sameRunPodOwnership(expected, actual) : false;
							})
						) {
							this.gate.close(
								"RunPod cleanup ownership moved to a different Pod id",
							);
							throw new RunPodControlPlaneError(
								"ambiguous_ownership",
								"RunPod cleanup ownership moved to a different Pod id",
							);
						}
						await this.auditDecision(inventory, {
							kind: "runpod_decision_result",
							reason,
							decision: "cleanup_untracked_owned_pod",
							attempt: queued.cleanupAttempts,
							result: "absence_confirmed",
							extra: { podId },
						});
						await store.confirmCleanupAbsence(podId, inventory.observedAt);
						return;
					}
					throw new RunPodControlPlaneError(
						"pod_not_found",
						"RunPod Pod is absent from fresh full inventory",
					);
				}
				const lease = (await store.listLeases()).find(
					(candidate) =>
						this.matchingPods(candidate, inventory)[0]?.id === podId,
				);
				if (lease) {
					await this.deleteAndConfirm(
						lease,
						pod,
						`${lease.ref}/operator-delete/${Date.now()}`,
						reason,
						true,
					);
					return;
				}
				let queued = await store.getCleanup(podId);
				if (!queued) {
					const currentOwned = inspection.untrackedOwned.find(
						(candidate) => candidate.pod.id === podId,
					);
					if (!currentOwned || currentOwned.encoded !== encoded) {
						throw new RunPodControlPlaneError(
							"ownership_not_proven",
							"RunPod cleanup refused because ownership is not proven",
						);
					}
					queued = await store.enqueueCleanup({
						podId: currentOwned.pod.id,
						pod: currentOwned.pod,
						ownershipEncoded: currentOwned.encoded,
						projectId: currentOwned.metadata.project,
						runId: currentOwned.metadata.run,
						taskId: currentOwned.metadata.task,
						attempt: currentOwned.metadata.attempt,
						ownerKey: currentOwned.metadata.owner,
					});
					await this.auditDecision(inventory, {
						kind: "operator_untracked_cleanup_enqueued",
						reason,
						decision: "enqueue_confirmed_current_account_ownership",
						attempt: queued.cleanupAttempts + 1,
						result: "cleanup_pending",
						extra: {
							podId,
							ownerKey: currentOwned.metadata.owner,
						},
					});
				}
				await this.cleanupUntrackedOwned(queued, reason, true);
			});
		});
		return this.readModel();
	}

	async readModel(auditLimit = 200): Promise<RunPodAccountReadModel> {
		const settings = await this.settings();
		const credentialCheckedAt = Date.now();
		const credentialReady = await this.options.client.credentialReady();
		const hard = this.policy.enabled ? policyCeilings(this.policy) : null;
		const accountBalance = await (await this.accountStore()).accountBalance();
		const balanceFreshnessMs =
			(this.policy.enabled
				? (this.policy.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS)
				: DEFAULT_RECONCILE_INTERVAL_MS) * 2;
		const balance: RunPodAccountReadModel["balance"] = {
			remainingCredits: accountBalance?.remainingCredits ?? null,
			currency: "USD",
			source: "RunPod clientBalance",
			inferredFromSpend: false,
			observedAt: accountBalance?.observedAt ?? null,
			checkedAt: accountBalance?.checkedAt ?? null,
			fresh:
				accountBalance?.remainingCredits !== null &&
				accountBalance?.remainingCredits !== undefined &&
				accountBalance.observedAt !== null &&
				accountBalance.errorCode === null &&
				Date.now() - accountBalance.observedAt <= balanceFreshnessMs,
			error: accountBalance?.errorCode ?? null,
		};
		if (!this.policy.enabled) {
			const mayBill = (await this.heldPods()).some(
				(held) => held.facts.pod !== "gone",
			);
			const none = mayBill ? null : 0;
			return {
				enabled: false,
				accountId: this.accountId,
				credential: {
					ready: credentialReady,
					checkedAt: credentialCheckedAt,
					validatedAt:
						credentialReady &&
						(this.lastCredentialValidationError ?? accountBalance?.errorCode) ==
							null
							? (this.lastCredentialValidationAt ??
								accountBalance?.observedAt ??
								null)
							: null,
					validationError:
						this.lastCredentialValidationError ??
						accountBalance?.errorCode ??
						null,
				},
				balance,
				gate: this.gate.status(),
				settings: {
					version: settings.version,
					dispatchPaused: settings.dispatchPaused,
					updatedAt: settings.updatedAt,
					updatedBy: settings.updatedBy,
					reason: settings.reason,
					policy: settings.policy,
				},
				inventory: {
					observedAt: null,
					cause: null,
					fresh: false,
					error: null,
					podCount: 0,
				},
				reconcile: {
					lastAttemptAt: null,
					lastError: null,
					cleanupPending: 0,
				},
				policy: { hard: null },
				pods: [],
				costs: {
					providerInfrastructure: {
						label: "RunPod infrastructure",
						costPerHr: none,
						adjustedCostPerHr: none,
						hourlyBurn: none,
						estimatedCost: none,
						lastListedPods: 0,
					},
					agentTokens: {
						label: "Agent tokens",
						includedInInfrastructureCost: false,
						cost: null,
					},
				},
				historicalBilling: {
					available: false,
					key: "podId",
					gatesLiveSafety: false,
					records: [],
				},
				audit: [],
			};
		}

		const store = await this.accountStore();
		const [
			inventoryRows,
			snapshot,
			leases,
			cleanup,
			firstDeleteAttempts,
			latestInventoryOperation,
			latestReconcileOperation,
			audit,
		] = await Promise.all([
			store.listInventory(),
			store.latestInventorySnapshot(),
			store.listLeases(),
			store.listCleanup(),
			store.firstDeleteAttempts(),
			store.latestOperation("inventory"),
			store.latestOperation("reconcile"),
			store.listAudit(auditLimit),
		]);
		const leaseByOwnership = new Map(
			leases.map((lease) => [lease.ownershipEncoded, lease]),
		);
		const cleanupByPod = new Map(
			cleanup.map((record) => [record.podId, record]),
		);
		const cleanupByOwnership = new Map(
			cleanup.map((record) => [record.ownershipEncoded, record]),
		);
		const enabledPolicy = this.requireEnabled();
		const now = Date.now();
		const holds = await store.openHolds();
		const isHeld = (
			podId: string,
			leaseRef: string | null,
			ownerKey: string | null,
		): boolean =>
			holds.some(
				(hold) =>
					hold.subject === `pod:${podId}` ||
					(leaseRef !== null && hold.leaseRef === leaseRef) ||
					(ownerKey !== null && hold.ownerKey === ownerKey),
			);
		const pods: RunPodAccountReadModel["pods"] = inventoryRows.map((row) => {
			const metadata = decodeRunPodOwnership(row.ownershipEncoded ?? undefined);
			const lease = row.ownershipEncoded
				? leaseByOwnership.get(row.ownershipEncoded)
				: undefined;
			const queued =
				cleanupByPod.get(row.pod.id) ??
				(row.ownershipEncoded
					? cleanupByOwnership.get(row.ownershipEncoded)
					: undefined);
			const ownedAccount =
				metadata?.ns === enabledPolicy.ownershipNamespace &&
				metadata.account === enabledPolicy.accountId;
			const ownership: RunPodOwnershipClassification = lease
				? "owned_tracked"
				: ownedAccount
					? "owned_untracked"
					: metadata
						? "foreign_account"
						: "unknown";
			let effective: Record<string, unknown> | null = null;
			if (lease) {
				try {
					effective = effectiveCeilings(
						effectiveRunPodPolicy(
							this.policy,
							this.options.projectPolicy?.(lease.owner.projectId),
						),
					);
				} catch {
					effective = effectiveCeilings(lease.policy);
				}
			}
			const start = lease?.createdAt ?? queued?.firstSeenAt ?? row.observedAt;
			const end = queued?.absenceConfirmedAt ?? now;
			const estimatedRuntimeHours = Math.max(0, end - start) / 3_600_000;
			const hourlyBurn = listedPrice(row.pod as RunPodPod);
			const cleanupPending =
				queued?.absenceConfirmedAt === null || lease?.phase === "terminating";
			const cleanupRequestedAt =
				queued?.cleanupRequestedAt ??
				(lease ? (firstDeleteAttempts.get(lease.ref) ?? null) : null);
			return {
				podId: row.pod.id,
				name: row.pod.name,
				desiredStatus: row.pod.desiredStatus,
				live: isLivePod(row.pod as RunPodPod),
				ownership,
				projectId: lease?.owner.projectId ?? metadata?.project ?? null,
				projectName: lease?.owner.projectName ?? null,
				taskId: lease?.owner.taskId ?? metadata?.task ?? null,
				runId: lease?.owner.runId ?? metadata?.run ?? null,
				attempt: lease?.owner.attempt ?? metadata?.attempt ?? null,
				ownerKey: lease?.owner.ownerKey ?? metadata?.owner ?? null,
				ownershipFingerprint: row.ownershipEncoded
					? createHash("sha256").update(row.ownershipEncoded).digest("hex")
					: null,
				leaseRef: lease?.ref ?? null,
				phase:
					lease?.phase ?? (cleanupPending ? "cleanup_pending" : "observed"),
				resultHeld: isHeld(
					row.pod.id,
					lease?.ref ?? null,
					lease?.owner.ownerKey ?? metadata?.owner ?? null,
				),
				requestedShape: lease ? { ...lease.request } : null,
				actualShape: observedRunPodShape(row.pod as RunPodPod),
				ceilings: { hard, effective },
				priceBasis: "listing" as const,
				costPerHr: hourlyBurn === null ? null : row.pod.costPerHr,
				adjustedCostPerHr:
					hourlyBurn === null ? null : row.pod.adjustedCostPerHr,
				hourlyBurn,
				estimatedRuntimeHours,
				estimatedInfrastructureCost:
					hourlyBurn === null ? null : hourlyBurn * estimatedRuntimeHours,
				lifecycleAttempts: {
					teardown: lease?.teardownAttempts ?? 0,
					cleanup: queued?.cleanupAttempts ?? 0,
				},
				cleanup: {
					pending: cleanupPending,
					requestedAt: cleanupRequestedAt,
					pendingAgeMs:
						cleanupPending && cleanupRequestedAt !== null
							? Math.max(0, now - cleanupRequestedAt)
							: null,
					absenceConfirmedAt: queued?.absenceConfirmedAt ?? null,
					lastError: queued?.lastErrorCode ?? lease?.lastErrorCode ?? null,
				},
			};
		});
		const visibleOwnership = new Set(
			inventoryRows
				.map((row) => row.ownershipEncoded)
				.filter((value): value is string => value !== null),
		);
		for (const lease of leases) {
			if (
				visibleOwnership.has(lease.ownershipEncoded) ||
				!lease.providerPodId ||
				!lease.observedShape
			) {
				continue;
			}
			let effective: Record<string, unknown> | null = null;
			try {
				effective = effectiveCeilings(
					effectiveRunPodPolicy(
						this.policy,
						this.options.projectPolicy?.(lease.owner.projectId),
					),
				);
			} catch {
				effective = effectiveCeilings(lease.policy);
			}
			const resultHeld = isHeld(
				lease.providerPodId,
				lease.ref,
				lease.owner.ownerKey,
			);
			const priceBasis: RunPodPriceBasis =
				lease.phase !== "absent"
					? "last_listed"
					: resultHeld
						? "gone"
						: "ended";
			// One that may still be there may have billed up to now.
			const end =
				priceBasis === "last_listed" ? now : (lease.lastObservedAt ?? now);
			const runtime = Math.max(0, end - lease.createdAt) / 3_600_000;
			const price = lease.observedHourlyPrice || null;
			const cleanupRequestedAt = firstDeleteAttempts.get(lease.ref) ?? null;
			const pending = lease.phase === "terminating";
			pods.push({
				podId: lease.providerPodId,
				name: "",
				desiredStatus: lease.phase === "absent" ? "ABSENT" : "UNOBSERVED",
				live: false,
				ownership: "owned_tracked",
				projectId: lease.owner.projectId,
				projectName: lease.owner.projectName,
				taskId: lease.owner.taskId,
				runId: lease.owner.runId,
				attempt: lease.owner.attempt,
				ownerKey: lease.owner.ownerKey,
				ownershipFingerprint: createHash("sha256")
					.update(lease.ownershipEncoded)
					.digest("hex"),
				leaseRef: lease.ref,
				phase: lease.phase,
				resultHeld,
				requestedShape: { ...lease.request },
				actualShape: lease.observedShape,
				ceilings: { hard, effective },
				priceBasis,
				costPerHr: price,
				adjustedCostPerHr: null,
				hourlyBurn: priceBasis === "ended" ? 0 : price,
				estimatedRuntimeHours: runtime,
				estimatedInfrastructureCost: price === null ? null : price * runtime,
				lifecycleAttempts: {
					teardown: lease.teardownAttempts,
					cleanup: 0,
				},
				cleanup: {
					pending,
					requestedAt: cleanupRequestedAt,
					pendingAgeMs:
						pending && cleanupRequestedAt !== null
							? Math.max(0, now - cleanupRequestedAt)
							: null,
					absenceConfirmedAt:
						lease.phase === "absent" ? lease.lastObservedAt : null,
					lastError: lease.lastErrorCode,
				},
			});
		}
		const currentPodIds = new Set(inventoryRows.map((row) => row.pod.id));
		for (const record of cleanup) {
			if (
				currentPodIds.has(record.podId) ||
				visibleOwnership.has(record.ownershipEncoded) ||
				leaseByOwnership.has(record.ownershipEncoded)
			) {
				continue;
			}
			const metadata = decodeRunPodOwnership(record.ownershipEncoded);
			const end = record.absenceConfirmedAt ?? now;
			const runtime = Math.max(0, end - record.firstSeenAt) / 3_600_000;
			const rate = podHourlyPrice(record.observedPod as RunPodPod) || null;
			const pending = record.absenceConfirmedAt === null;
			const resultHeld = isHeld(record.podId, null, record.ownerKey);
			const takenAsGone =
				!pending ||
				holds.some(
					(hold) =>
						hold.subject === `pod:${record.podId}` &&
						(hold.unlisted?.coveredMs ?? 0) >= UNLISTED_CONFIRM_MS,
				);
			const priceBasis: RunPodPriceBasis = !takenAsGone
				? "last_listed"
				: resultHeld
					? "gone"
					: "ended";
			pods.push({
				podId: record.podId,
				name: record.observedPod.name,
				desiredStatus: pending ? "UNOBSERVED" : "ABSENT",
				live: false,
				ownership: "owned_untracked",
				projectId: metadata?.project ?? record.projectId,
				projectName: null,
				taskId: metadata?.task ?? record.taskId,
				runId: metadata?.run ?? record.runId,
				attempt: metadata?.attempt ?? record.attempt,
				ownerKey: metadata?.owner ?? record.ownerKey,
				ownershipFingerprint: createHash("sha256")
					.update(record.ownershipEncoded)
					.digest("hex"),
				leaseRef: null,
				phase: pending ? "cleanup_pending" : "absent",
				resultHeld,
				requestedShape: null,
				actualShape: observedRunPodShape(record.observedPod as RunPodPod),
				ceilings: { hard, effective: null },
				priceBasis,
				costPerHr: record.observedPod.costPerHr || null,
				adjustedCostPerHr: record.observedPod.adjustedCostPerHr || null,
				hourlyBurn: priceBasis === "ended" ? 0 : rate,
				estimatedRuntimeHours: runtime,
				estimatedInfrastructureCost: rate === null ? null : rate * runtime,
				lifecycleAttempts: {
					teardown: 0,
					cleanup: record.cleanupAttempts,
				},
				cleanup: {
					pending,
					requestedAt: record.cleanupRequestedAt,
					pendingAgeMs: pending
						? Math.max(0, now - record.cleanupRequestedAt)
						: null,
					absenceConfirmedAt: record.absenceConfirmedAt,
					lastError: record.lastErrorCode,
				},
			});
		}
		// What the account may be billing for: the listed Pods, and each one a
		// listing left out that is not on record as gone.
		const counted = pods.filter(
			(pod) => currentPodIds.has(pod.podId) || pod.priceBasis === "last_listed",
		);
		const sumOrNull = (values: Array<number | null>): number | null =>
			values.every((value) => value !== null)
				? values.reduce<number>((sum, value) => sum + (value ?? 0), 0)
				: null;
		const estimatedCost = sumOrNull(
			pods.map((pod) => pod.estimatedInfrastructureCost),
		);
		const freshnessMs = (this.policy.reconcileIntervalMs ?? 60_000) * 2;
		const inventoryError =
			latestInventoryOperation?.state === "failed"
				? latestInventoryOperation.errorCode
				: null;
		const reconcileError =
			latestReconcileOperation?.state === "failed"
				? latestReconcileOperation.errorCode
				: null;
		return {
			enabled: true,
			accountId: this.accountId,
			credential: {
				ready: credentialReady,
				checkedAt: credentialCheckedAt,
				validatedAt:
					credentialReady &&
					(this.lastCredentialValidationError ?? inventoryError) === null
						? (this.lastCredentialValidationAt ?? snapshot?.observedAt ?? null)
						: null,
				validationError: this.lastCredentialValidationError ?? inventoryError,
			},
			balance,
			gate: this.gate.status(),
			settings: {
				version: settings.version,
				dispatchPaused: settings.dispatchPaused,
				updatedAt: settings.updatedAt,
				updatedBy: settings.updatedBy,
				reason: settings.reason,
				policy: settings.policy,
			},
			inventory: {
				observedAt: snapshot?.observedAt ?? null,
				cause: snapshot?.cause ?? null,
				fresh:
					Boolean(snapshot) &&
					inventoryError === null &&
					now - (snapshot?.observedAt ?? 0) <= freshnessMs,
				error: inventoryError,
				podCount: snapshot?.podCount ?? 0,
			},
			reconcile: {
				lastAttemptAt:
					this.lastReconcileAt ?? latestReconcileOperation?.updatedAt ?? null,
				lastError: this.lastReconcileError ?? reconcileError,
				cleanupPending: cleanup.filter(
					(record) => record.absenceConfirmedAt === null,
				).length,
			},
			policy: { hard },
			pods,
			costs: {
				providerInfrastructure: {
					label: "RunPod infrastructure",
					costPerHr: sumOrNull(counted.map((pod) => pod.costPerHr)),
					adjustedCostPerHr: sumOrNull(
						counted.map((pod) => pod.adjustedCostPerHr),
					),
					hourlyBurn: sumOrNull(counted.map((pod) => pod.hourlyBurn)),
					estimatedCost,
					lastListedPods: counted.filter((pod) => !currentPodIds.has(pod.podId))
						.length,
				},
				agentTokens: {
					label: "Agent tokens",
					includedInInfrastructureCost: false,
					cost: null,
				},
			},
			historicalBilling: {
				available: false,
				key: "podId",
				gatesLiveSafety: false,
				records: [],
			},
			audit,
		};
	}

	/**
	 * Keeps the account under its hard caps by deleting its own newest Pods. A
	 * Pod it may not act for (`kept`), or one that may hold a run's result,
	 * still counts and is never the one deleted; the newest of the runs with
	 * results are asked to stop instead, as many as would bring the account
	 * within the caps. Until then the others are still enforced and
	 * {@link capNotEnforced} says so.
	 */
	private async enforceLiveAccountPolicy(
		inventory: Inventory,
		leases: readonly RunPodLeaseRecord[],
		kept: ReadonlySet<string>,
	): Promise<boolean> {
		const policy = this.requireEnabled();
		let live = inventory.pods.filter(isLivePod);
		let deleted = false;
		const leaseForPod = (pod: RunPodPod): RunPodLeaseRecord | null =>
			leases.find(
				(lease) => this.matchingPods(lease, inventory)[0]?.id === pod.id,
			) ?? null;
		/** A Pod with no price that cannot be deleted, and whether it is kept. */
		let unpricedOther = false;
		let unpricedHeld = false;
		/** One listed at 0 that could be deleted: it is not, for that. */
		let zeroPriced = false;
		/** By Pod: those that may hold a result, with the lease each is for. */
		const held = new Map<
			string,
			{ lease: RunPodLeaseRecord; answer: HeldAnswer }
		>();
		for (const lease of leases) {
			const pod = this.matchingPods(lease, inventory).find(isLivePod);
			if (!pod || kept.has(pod.id)) continue;
			const answer = await this.heldAnswer(lease, null, pod.id);
			if (answer.refusal) held.set(pod.id, { lease, answer });
		}
		const untouchable = (pod: { id: string }) =>
			kept.has(pod.id) || held.has(pod.id);
		const askToStop = (podId: string) => {
			const entry = held.get(podId);
			if (entry?.answer.hold) this.capsAsked.add(entry.lease.ref);
		};
		// What this pass asks for replaces what the last one did.
		this.capsAsked = new Set();

		for (const pod of [...live]) {
			if (listedPrice(pod) !== null) continue;
			if (untouchable(pod)) {
				if (held.has(pod.id)) unpricedHeld = true;
				else unpricedOther = true;
				askToStop(pod.id);
				continue;
			}
			if (podHourlyPrice(pod) === 0) {
				zeroPriced = true;
				continue;
			}
			const lease = leaseForPod(pod);
			if (!lease) {
				this.gate.close("an unowned live RunPod Pod has no trustworthy price");
				throw new RunPodControlPlaneError(
					"unknown_live_burn",
					"an unowned live RunPod Pod has no trustworthy price",
				);
			}
			await this.deleteAndConfirm(
				lease,
				pod,
				`${lease.ref}/unknown-burn-delete/${Date.now()}`,
				"unknown_live_burn",
			);
			live = live.filter((candidate) => candidate.id !== pod.id);
			deleted = true;
		}

		const burn = (pods: readonly RunPodPod[]) =>
			pods.reduce((sum, pod) => sum + (podHourlyPrice(pod) ?? 0), 0);
		const newestOwned = leases
			.map((lease) => ({
				lease,
				pod: this.matchingPods(lease, inventory).find(isLivePod),
			}))
			.filter(
				(entry): entry is { lease: RunPodLeaseRecord; pod: RunPodPod } =>
					entry.pod !== undefined && !untouchable(entry.pod),
			)
			.sort((a, b) => b.lease.createdAt - a.lease.createdAt);
		const over = (pods: readonly RunPodPod[]) =>
			(policy.maxConcurrentPods !== undefined &&
				pods.length > policy.maxConcurrentPods) ||
			burn(pods) > policy.maxAggregateHourlyPrice;
		while (over(live)) {
			const candidate = newestOwned.find((entry) =>
				live.some((pod) => pod.id === entry.pod.id),
			);
			if (!candidate && live.some(untouchable)) {
				let without = live;
				for (const [podId] of [...held].sort(
					(a, b) => b[1].lease.createdAt - a[1].lease.createdAt,
				)) {
					if (!over(without)) break;
					askToStop(podId);
					without = without.filter((pod) => pod.id !== podId);
				}
				// Over even without every kept Pod: those do not account for it.
				const problem = held.size === 0 || over(without) ? CAP_OVER : CAP_HELD;
				this.capProblem = problem;
				this.gate.close(problem);
				return deleted;
			}
			if (!candidate) {
				this.gate.close("external Pods exceed the RunPod account hard caps");
				throw new RunPodControlPlaneError(
					"account_cap_exceeded",
					"external Pods exceed the RunPod account hard caps",
				);
			}
			await this.deleteAndConfirm(
				candidate.lease,
				candidate.pod,
				`${candidate.lease.ref}/account-cap-delete/${Date.now()}`,
				"account_hard_cap",
			);
			live = live.filter((pod) => pod.id !== candidate.pod.id);
			deleted = true;
		}
		// A Pod the listing left out never costs another Pod its life: it only
		// keeps mfw from saying the account is within its caps.
		const unseen = await this.unlistedHeld(inventory);
		const unseenUnpriced = unseen.some((pod) => pod.hourlyPrice === null);
		const overWithUnseen =
			unseen.length > 0 &&
			((policy.maxConcurrentPods !== undefined &&
				live.length + unseen.length > policy.maxConcurrentPods) ||
				unseen.reduce((sum, pod) => sum + (pod.hourlyPrice ?? 0), burn(live)) >
					policy.maxAggregateHourlyPrice);
		this.capProblem = unpricedOther
			? CAP_UNPRICED
			: unpricedHeld || unseenUnpriced
				? CAP_UNPRICED_HELD
				: overWithUnseen
					? CAP_UNLISTED
					: zeroPriced
						? CAP_ZERO_PRICE
						: null;
		if (this.capProblem !== null && (unseenUnpriced || overWithUnseen))
			this.gate.close(this.capProblem);
		return deleted;
	}

	async reconcile(targetKind: string, cause?: string): Promise<void>;
	async reconcile(cause: string): Promise<void>;
	async reconcile(
		targetKindOrCause: string,
		maybeCause?: string,
	): Promise<void> {
		if (!this.policy.enabled) return;
		if (maybeCause !== undefined && targetKindOrCause !== "runpod") return;
		const cause = maybeCause ?? targetKindOrCause;
		await this.serializeMutation(async () => {
			const store = await this.accountStore();
			await store.withMutationLock(async () => {
				try {
					await this.reconcileWithLock(cause, store);
				} finally {
					await this.watchHolds(store, true).catch(() => {});
				}
			});
		});
	}

	private async reconcileWithLock(
		cause: string,
		store: RunPodAccountStore,
	): Promise<void> {
		const reconcileOperationId = `reconcile/${Date.now()}/${randomUUID()}`;
		await store.recordOperationIntent({
			operationId: reconcileOperationId,
			leaseRef: null,
			kind: "reconcile",
			request: { cause },
		});
		try {
			await this.refreshAccountBalance(`reconcile:${cause}`);
			let inventory = await this.fullInventory(`reconcile:${cause}`);
			this.lastCredentialValidationAt = inventory.observedAt;
			this.lastCredentialValidationError = null;
			let inspection = await this.assertUnambiguousInventory(inventory);
			const kept = new KeptPods();
			await this.registerUntrackedOwned(inventory, inspection, kept);
			const initialLeases = await store.listLeases();
			for (const lease of initialLeases) {
				const createState = await store.getOperationState(
					lease.createOperationId,
				);
				if (
					isAmbiguousCreateBoundary(createState) &&
					this.matchingPods(lease, inventory).length === 0
				) {
					this.closeAmbiguousCreate();
				}
			}

			let cleanupError: unknown = null;
			for (const cleanup of (await store.listCleanup()).filter(
				(record) => record.absenceConfirmedAt === null,
			)) {
				try {
					const metadata = decodeRunPodOwnership(cleanup.ownershipEncoded);
					const ownerResolution = metadata
						? await this.resolveOwner(metadata, null)
						: null;
					if (ownerResolution?.state === "unavailable") {
						kept.keep(cleanup.podId, ownerResolution);
						this.closeForOwner(ownerResolution);
						continue;
					}
					await this.cleanupUntrackedOwned(
						cleanup,
						"owned Pod has no recoverable global lease",
					);
				} catch (error) {
					// Kept for a result is not a cleanup that failed.
					if (safeCode(error) !== "result_held") cleanupError ??= error;
				}
			}

			inventory = await this.fullInventory(
				`reconcile:${cause}:after-cleanup-queue`,
			);
			inspection = await this.assertUnambiguousInventory(inventory);
			// A Pod that appeared after the first account list is not ignored.
			if (inspection.untrackedOwned.length > 0) {
				const registered = await this.registerUntrackedOwned(
					inventory,
					inspection,
					kept,
				);
				if (registered.records.length > 0) {
					cleanupError ??= new RunPodControlPlaneError(
						"cleanup_pending",
						"new owned untracked RunPod Pods await the next cleanup pass",
					);
				}
			}
			let leases = await store.listLeases();
			// Establish attachment availability before hard-cap cleanup mutates any live owned Pod.
			for (const lease of leases) {
				const pod = this.matchingPods(lease, inventory).find(isLivePod);
				const metadata = pod ? inventory.metadata.get(pod.id) : null;
				const resolution = metadata
					? await this.resolveOwner(
							metadata,
							lease.ref,
							lease.owner.projectName,
						)
					: null;
				if (pod && resolution?.state === "unavailable") {
					kept.keep(pod.id, resolution);
					this.closeForOwner(resolution);
				}
			}
			for (const lease of leases) {
				if (this.unbound(lease.owner))
					for (const pod of this.matchingPods(lease, inventory))
						kept.keep(pod.id, { unbound: true });
			}
			const capsJudged = !cleanupError;
			if (cleanupError) {
				this.capProblem = CAP_CLEANUP;
				this.capsAsked = new Set();
			} else if (
				await this.enforceLiveAccountPolicy(inventory, leases, kept.ids)
			) {
				inventory = await this.fullInventory(
					`reconcile:${cause}:after-hard-policy`,
				);
				await this.assertUnambiguousInventory(inventory);
				leases = await store.listLeases();
			}
			for (const lease of leases) {
				const matching = this.matchingPods(lease, inventory);
				const liveMatching = matching.filter(isLivePod);
				const createState = await store.getOperationState(
					lease.createOperationId,
				);
				if (matching.length === 0) {
					if (isAmbiguousCreateBoundary(createState)) {
						this.closeAmbiguousCreate();
					}
					if (lease.phase !== "intent" && (await this.missingButHeld(lease))) {
						await this.retain(
							inventory,
							lease,
							lease.providerPodId ?? "",
							"unlisted",
						);
						continue;
					}
					if (lease.phase !== "intent") {
						await this.auditDecision(inventory, {
							kind: "runpod_decision",
							reason: "fresh full inventory contains no matching Pod",
							decision: "confirm_absence",
							attempt: lease.teardownAttempts,
							result: "absent",
							leaseRef: lease.ref,
						});
						await this.removeLeaseBootstrap(lease);
						await store.updateLease(lease.ref, {
							phase: "absent",
							lastObservedAt: inventory.observedAt,
						});
					}
					continue;
				}
				if (matching.length !== 1) {
					this.gate.close("RunPod reconciliation found ambiguous ownership");
					throw new RunPodControlPlaneError(
						"ambiguous_ownership",
						"RunPod reconciliation found ambiguous ownership",
					);
				}
				// Before any delete: a stopped or terminating Pod of a record that
				// names no repository is left as it is too.
				if (this.unbound(lease.owner)) {
					kept.keep(matching[0]?.id ?? "", { unbound: true });
					this.gate.close(UNBOUND_GATE);
					await this.auditDecision(inventory, {
						kind: "owner_unavailable",
						reason: "the lease's owner names no repository",
						decision: "retain_owned_pod_and_close_dispatch",
						attempt: 1,
						result: "project_unavailable",
						leaseRef: lease.ref,
						extra: { podId: matching[0]?.id },
					});
					continue;
				}
				const found = (matching[0] as RunPodPod).id;
				const held = await this.heldAnswer(lease, null, found);
				if (liveMatching.length === 0) {
					if (isAmbiguousCreateBoundary(createState)) {
						this.closeAmbiguousCreate();
					}
					if (held.refusal) {
						await this.retain(inventory, lease, found, "stopped");
						continue;
					}
					await this.deleteAndConfirm(
						lease,
						matching[0] as RunPodPod,
						`${lease.ref}/non-live-delete/${Date.now()}`,
						"owned_non_live_pod",
					);
					continue;
				}
				const pod = liveMatching[0] as RunPodPod;
				// Listed again after it was taken as gone, with a result on it: its
				// lease is taken back, so that the result can be collected, whatever
				// becomes of the run.
				const phase =
					lease.phase === "absent" && held.hold
						? (
								await this.adopt(
									lease,
									pod,
									`${lease.ref}/listed-again/${Date.now()}`,
									inventory,
								)
							).phase
						: lease.phase;
				const metadata = inventory.metadata.get(pod.id);
				if (!metadata) {
					throw new RunPodControlPlaneError(
						"ownership_not_proven",
						"tracked RunPod Pod has no decoded ownership",
					);
				}
				const ownerResolution = await this.resolveOwner(
					metadata,
					lease.ref,
					lease.owner.projectName,
				);
				if (ownerResolution?.state === "unavailable") {
					kept.keep(pod.id, ownerResolution);
					this.closeForOwner(ownerResolution);
					await this.auditDecision(inventory, {
						kind: "owner_unavailable",
						reason:
							"the configured owner project could not attach; ownership is not authoritatively detached",
						decision: "retain_owned_pod_and_close_dispatch",
						attempt: 1,
						result: ownerResolution.reason,
						leaseRef: lease.ref,
						extra: { podId: pod.id, ownerKey: metadata.owner },
					});
					continue;
				}
				// Nothing here is about to bring the result back: it is left as
				// it is, and not adopted for more work.
				if (ownerResolution?.state === "holding") {
					await this.retain(
						inventory,
						lease,
						pod.id,
						ownerResolution.reason === "waits_for_owner"
							? "waits_for_owner"
							: "run_over",
					);
					continue;
				}
				if (held.refusal && ownerResolution?.state === "unrecoverable") {
					await this.retain(
						inventory,
						lease,
						pod.id,
						ownerResolution.reason === "terminal" ? "run_over" : "no_owner",
					);
					continue;
				}
				// A delete asked for earlier is not retried over a held result.
				if (phase === "terminating" && !held.refusal) {
					try {
						await this.deleteAndConfirm(
							lease,
							pod,
							`${lease.ref}/cleanup-retry/${Date.now()}`,
							"cleanup_retry",
						);
					} catch (error) {
						cleanupError ??= error;
					}
					continue;
				}
				if (ownerResolution?.state === "unrecoverable") {
					try {
						await this.deleteAndConfirm(
							lease,
							pod,
							`${lease.ref}/unrecoverable-delete/${Date.now()}`,
							ownerResolution.reason,
						);
					} catch (error) {
						cleanupError ??= error;
					}
					continue;
				}
				const recoveredCreate = createState !== "completed";
				if (recoveredCreate) {
					await this.completeRecoveredCreate(store, lease, pod);
				}
				if (phase === "absent" || phase === "failed") {
					if (recoveredCreate) {
						await this.adopt(
							lease,
							pod,
							`${lease.ref}/recovered-create/${Date.now()}`,
							inventory,
						);
						if (ownerResolution?.state === "ended") {
							ownerResolution.resumeFinalization();
						}
						continue;
					}
					if (!held.refusal) {
						await this.deleteAndConfirm(
							lease,
							pod,
							`${lease.ref}/orphan-delete/${Date.now()}`,
							"owned_orphan",
						);
						continue;
					}
					// With a result on it, it is taken back, below.
				}
				await this.adopt(
					lease,
					pod,
					`${lease.ref}/reconcile/${Date.now()}`,
					inventory,
				);
				if (ownerResolution?.state === "ended") {
					ownerResolution.resumeFinalization();
				}
			}
			await this.dateHolds(inventory, capsJudged);
			if (cleanupError) throw cleanupError;
			if (kept.unavailable) {
				throw new RunPodControlPlaneError(
					"owner_unavailable",
					"RunPod ownership cannot be reconciled until every configured owner project attaches or is explicitly detached",
				);
			}
			const holds = await store.openHolds();
			const [pending, pendingLeases] = await Promise.all([
				store
					.listCleanup()
					.then((records) =>
						records.filter(
							(record) =>
								record.absenceConfirmedAt === null &&
								!holds.some((hold) => hold.ownerKey === record.ownerKey),
						),
					),
				store
					.listLeases()
					.then((records) =>
						records.filter(
							(lease) =>
								lease.phase === "terminating" &&
								!this.unbound(lease.owner) &&
								!holds.some((hold) => hold.leaseRef === lease.ref),
						),
					),
			]);
			if (pending.length > 0 || pendingLeases.length > 0) {
				throw new RunPodControlPlaneError(
					"cleanup_pending",
					"RunPod cleanup remains pending absence proof",
				);
			}
			const detachedProjects = await store.listDetachedProjects();
			if (detachedProjects.length > 0) {
				// Tombstones are compacted only against a fresh, complete ownership
				// inventory after all cleanup queues have converged.
				const proof = await this.fullInventory(
					`reconcile:${cause}:detached-project-absence-proof`,
				);
				await this.assertUnambiguousInventory(proof);
				const presentProjectIds = new Set(
					[...proof.metadata.values()]
						.filter(
							(metadata): metadata is RunPodOwnershipMetadata =>
								metadata !== null,
						)
						.map((metadata) => metadata.project),
				);
				for (const detached of detachedProjects) {
					if (!presentProjectIds.has(detached.projectId)) {
						await store.clearDetachedProject(detached.projectId);
						await store.audit({
							kind: "project_detach_cleanup_proven",
							detail: {
								projectId: detached.projectId,
								projectName: detached.projectName,
								observedAt: proof.observedAt,
							},
						});
					}
				}
			}
			await this.options.core?.settle(async (ref) => {
				const lease = await store.getLease(ref);
				return lease?.phase === "absent" ? lease.ownershipEncoded : null;
			});
			// Pods no one here may act for are left as they are, and dispatch stays
			// closed over them. That is a state to be told, not a failed pass: a
			// detach or a cleanup of the other Pods has done its work.
			if (kept.unbound) this.gate.close(UNBOUND_GATE);
			else if (this.capProblem === null) this.openGate();
			this.lastReconcileAt = Date.now();
			this.lastReconcileError = null;
			await store.finishOperation(reconcileOperationId, "completed", {
				result: {
					podCount: inventory.pods.length,
					leaseCount: leases.length,
				},
			});
		} catch (error) {
			this.lastReconcileAt = Date.now();
			this.lastReconcileError = safeCode(error);
			await store.finishOperation(reconcileOperationId, "failed", {
				errorCode: safeCode(error),
			});
			throw error;
		}
	}
}
