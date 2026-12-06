import { randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
	declareHostHome,
	loadBoardConfig,
	RefusedPathError,
	stateFiles,
} from "@mfw/board-core";
import type { CodexLoginHolder } from "@mfw/core/events";
import type { openProjectDb } from "@mfw/db/client";
import { EventBus, eventsSince, latestSeq, listEvents } from "@mfw/db/eventlog";
import { outcomePrior } from "@mfw/db/outcomes";
import { groupIdOf, taskAttemptOutcomes } from "@mfw/db/schema";
import { desc } from "drizzle-orm";
import { AdrService } from "./adrs.ts";
import { AgentHost } from "./agent-host.ts";
import { AgentReviewInference } from "./agent-review.ts";
import { AdapterRegistry } from "./agents/adapter.ts";
import { DEFAULT_PROVIDER_ID, providerConfigFor } from "./agents/catalogue.ts";
import { nameOnlyTokens } from "./auth/name-only-tokens.ts";
import { AUTH_HOLD_REASON } from "./auth-failure.ts";
import { assertNoForeignTasksDir } from "./board-guard.ts";
import {
	buildBoardLayoutRecord,
	firewalledPath,
	readProtectedBoardPaths,
	recordBoardLocation,
} from "./board-layout.ts";
import { getBoardTemplate } from "./board-templates.ts";
import { BootProgress } from "./boot-progress.ts";
import { BrainService, type InferenceClient } from "./brain.ts";
import { brainSocketFor } from "./brain-runtime/brain-socket.ts";
import {
	chatInferenceFor,
	chatTransportRefused,
} from "./brain-runtime/chat.ts";
import { ChatBudget, chatBudgetPath } from "./brain-runtime/chat-budget.ts";
import {
	assertFakeBrainLaunch,
	fakeBrain,
	fakeBrainEnabled,
	fakeBrainRefusal,
} from "./brain-runtime/fake-brain.ts";
import { BrainRuntime, resolveBrainConfig } from "./brain-runtime/runtime.ts";
import { brokenHostFiles } from "./broken-host-files.ts";
import { BudgetService } from "./budgets.ts";
import {
	CheckPolicy,
	savedChecksFrom,
	storedProjectChecks,
} from "./check-policy.ts";
import { registerGuardRepo } from "./claims-evidence.ts";
import { ClarifyService, continuationTerminalError } from "./clarify.ts";
import { CodexLane, grantsCarryCodexKey } from "./codex-lane.ts";
import {
	mfwHome as configuredMfwHome,
	effectiveAssistance,
	effectiveReview,
	loadConfig,
	mutateConfig,
	normalizeRoot,
	PROJECT_DEFAULTS,
} from "./config.ts";
import type { LauncherSteps } from "./containment/agent-launch.ts";
import { agentSandboxRefusal } from "./containment/agent-preflight.ts";
import { createCheckSandbox } from "./containment/check-sandbox.ts";
import {
	codexKills,
	codexRecordProblem,
	codexStuck,
	recoverCodexCheckout,
} from "./containment/codex-checkout.ts";
import {
	applyEnvCard,
	envCardArgs,
	raiseEnvCard,
} from "./containment/dev-env-card.ts";
import type { EnvConfig } from "./containment/dev-env-config.ts";
import { seedDeps } from "./containment/dev-env-deps.ts";
import { approvalPlan } from "./containment/dev-env-plan.ts";
import { resolveDevEnv } from "./containment/dev-env-resolve.ts";
import {
	type EnvTrustRecord,
	EnvTrustStore,
	envProtectionNow,
} from "./containment/dev-env-trust.ts";
import {
	codexTurnRule,
	serverCodexHomeProblem,
} from "./containment/fleet-paths.ts";
import { runDirLayout } from "./containment/run-dir.ts";
import { assertRunDead } from "./containment/run-liveness.ts";
import { ensureSocketRoot } from "./containment/socket-root.ts";
import { sourceRunRefusal } from "./containment/source-run-guard.ts";
import { CredentialStore, WorkloadSecretGrantStore } from "./credentials.ts";
import { criticInferenceFor } from "./critic-inference.ts";
import {
	holdsEarlierDatabase,
	isProvenNewcomer,
	openBoundDatabase,
} from "./database-binding.ts";
import { ensureBoardConfig } from "./default-board-config.ts";
import {
	type DeskNotice,
	RefusalLedger,
	unopenedNotice,
} from "./desk-notices.ts";
import { readMemAvailable } from "./dispatch-preflight.ts";
import { DocsService } from "./docs.ts";
import {
	ExecutionTargetRegistry,
	executionOwnerKey,
} from "./execution-target.ts";
import { settleParkedMerge } from "./finalize/settle-event.ts";
import { type CriticResult, StepRunner } from "./finalize/step-runner.ts";
import { git } from "./git.ts";
import { GlobalDispatch } from "./global-dispatch.ts";
import { Health } from "./health.ts";
import { quarantineRef, sweepIncomingRefs } from "./host-git/fetch.ts";
import { resolveReal } from "./host-git/paths.ts";
import { repoConfigRefusal } from "./host-git/repo-config.ts";
import { collectHostNotes, type HostNoteSources } from "./host-notes.ts";
import type { HostObservationServiceOptions } from "./host-observation-service.ts";
import {
	createProductionHostProbeRuntime,
	type HostProbeRuntime,
} from "./host-probe-runtime.ts";
import { createDefaultHostProbeAdapters } from "./host-probes.ts";
import {
	type HostConfig,
	HostRegistry,
	hostSlotResourceId,
	type RegisteredHost,
} from "./host-registry.ts";
import type { ProbeTransport } from "./host-registry-probe.ts";
import { remoteRunNotes } from "./host-remote-runs.ts";
import { HostService, registryTransport } from "./host-service.ts";
import { recordHumanAction } from "./human-actions.ts";
import { InboxService, NOTE_GONE_MS } from "./inbox.ts";
import { eachIsolated } from "./isolated.ts";
import {
	acquireKernelLock,
	type KernelLock,
	KernelLockError,
} from "./kernel-lock.ts";
import { blockedLandings } from "./landing-block.ts";
import { landingVerification } from "./landing-verify.ts";
import { deskNameKey } from "./lead/desk-name.ts";
import { captureCardCommands } from "./lead-commands.ts";
import { NO_LEGACY_RECORDS, readLegacyRecords } from "./legacy-runs.ts";
import { LifecycleService } from "./lifecycle.ts";
import { LifetimeManager } from "./lifetime.ts";
import { createLocalExecutionTarget } from "./local-execution-target.ts";
import { type Logger, rootLogger } from "./log.ts";
import { Maintenance } from "./maintenance.ts";
import {
	cancelSentence,
	claimGivenBackAs,
	goesToReview,
} from "./merge-approval.ts";
import { hostExecutedChange } from "./merge-gate.ts";
import { checkoutHold, settleLandingBranch } from "./merge-holds.ts";
import { type MergeJobView, MergeQueue } from "./merge-queue.ts";
import { makeNotifier, type NotifyConfig } from "./notify.ts";
import { OpenAICompatibleInference } from "./openai-compatible-inference.ts";
import { OpenRouterAccountService } from "./openrouter-account-service.ts";
import {
	OPENROUTER_MANAGEMENT_CREDENTIAL_ID,
	OpenRouterClient,
	type OpenRouterClientPort,
	openRouterCredentialSource,
} from "./openrouter-client.ts";
import { OutcomeRecorder } from "./outcome-recorder.ts";
import { hostLine, said } from "./outward.ts";
import {
	adoptOwnerDecisions,
	ownerDecisions,
	standingDecision,
} from "./owner-decision.ts";
import {
	assertBoardStaysInside,
	assertPlainStateDir,
	claimedByAnother,
	isSameFolder,
	leaseCostFor,
	type RunClaims,
} from "./ownership.ts";
import { assertAppearance } from "./project-appearance.ts";
import {
	canonicalRoot,
	isProjectRef,
	ProjectIdentitySharedError,
	ProjectIdentityTakenError,
	projectBinding,
	projectRef as projectRefOf,
	workloadSecretResolver,
} from "./project-binding.ts";
import {
	acceptBoardFolder,
	assertRealStateFolder,
	gitDirFiles,
} from "./project-boundaries.ts";
import {
	type AdmissionRecord,
	type AdmissionTransition,
	ProjectDispatchAdmission,
} from "./project-dispatch-admission.ts";
import { holdAppliesTo } from "./provider-holds.ts";
import { noteLandedDefinitions } from "./recurring-checks.ts";
import { remoteResultUnrecorded } from "./remote-workspace.ts";
import { RepoViewService } from "./repo-view.ts";
import { BudgetWindows, type Ledger } from "./resources/budget-windows.ts";
import {
	OpenRouterResource,
	openRouterPoolClient,
} from "./resources/builtin/openrouter.ts";
import { builtinPluginHost } from "./resources/builtin/plugin-host.ts";
import {
	type LeaseLiveness,
	ResourceCoordinator,
} from "./resources/coordinator.ts";
import { acquireDaemonLock } from "./resources/daemon-lock.ts";
import { HostLedger } from "./resources/host-ledger.ts";
import type { ProjectIdentity } from "./resources/host-types.ts";
import {
	readKernelBootId,
	readProjectIdentity,
	renewProjectIdentity,
	stableProjectIdentity,
} from "./resources/identity.ts";
import {
	type SessionLiveness,
	SystemLeaseLiveness,
} from "./resources/liveness.ts";
import { RunPodCoreBridge } from "./resources/runpod-bridge.ts";
import { openResourceStore, type ResourceStore } from "./resources/store.ts";
import { ResourceService } from "./resources.ts";
import { ReviewService } from "./review.ts";
import {
	holdKeyOf,
	parseExecutionTarget,
	placeRun,
	primaryHarness,
	primaryRef,
	type RoutingDecision,
	routingSettingsFrom,
} from "./routing.ts";
import { RunEngine } from "./run-engine.ts";
import { RunRegistry } from "./run-registry.ts";
import {
	configureRunWorkspace,
	createCheckClones,
	rebaseCloneOptions,
} from "./run-workspace/factory.ts";
import { rebaseQuarantineInScratch } from "./run-workspace/rebase-clone.ts";
import { sweepRoleClones } from "./run-workspace/role-clone.ts";
import { sandboxFinalSnapshot } from "./run-workspace/wip-snapshot.ts";
import {
	RunPodAccountService,
	type RunPodProviderClient,
} from "./runpod-account-service.ts";
import { RunPodClient, runPodCredentialSource } from "./runpod-client.ts";
import { createRunPodExecutionTarget } from "./runpod-execution-target.ts";
import { heldDetachAdvice } from "./runpod-held.ts";
import type {
	RunPodMachinePolicy,
	RunPodPlacementRequest,
	RunPodProjectPolicy,
} from "./runpod-policy.ts";
import { addAgentWritableRoots } from "./sandbox.ts";
import { Scheduler } from "./scheduler.ts";
import { branchChangedFiles } from "./scope-watchdog.ts";
import type {
	IdentityRefusal,
	Orchestrator,
	ProjectServices,
} from "./services.ts";
import { SessionService } from "./session.ts";
import {
	effectiveWatchdog,
	ProviderSettings,
	type SettingsLifecycle,
	SettingsService,
} from "./settings.ts";
import {
	SshExecutionTarget,
	type SshExecutionTransport,
} from "./ssh-execution-target.ts";
import { Supervisor } from "./supervisor.ts";
import { TaskService } from "./task-service.ts";
import { BoardRepo } from "./tasks/board-git.ts";
import { resolveTaskKey } from "./tasks/key.ts";
import { TriggerActionRegistry } from "./triggers/actions.ts";
import { createAgentAction } from "./triggers/agent-action.ts";
import { createCreateTaskAction } from "./triggers/create-task-action.ts";
import { createNotifyAction } from "./triggers/notify-action.ts";
import { createScriptAction, Semaphore } from "./triggers/script-action.ts";
import { TriggerService } from "./triggers/service.ts";
import { RateLimitObserver } from "./usage/claude-weekly.ts";
import {
	defaultUsageProbes,
	type UsageConfig,
	usageEnabled,
} from "./usage/default-probes.ts";
import { UsageMonitor, type UsageSubscription } from "./usage-monitor.ts";
import { VerificationCoordinator } from "./verification-coordinator.ts";
import { WorkspaceService } from "./workspace.ts";

/**
 * Composition root. Loops start eagerly so runs resume after a reboot without
 * the UI. Attach reads the board off disk before returning, so no service sees
 * an unbuilt index. Shutdown stops loops but leaves live runs to be adopted next boot.
 */

/** Added to a closed run's note when the board let its card go nowhere. */
const CARD_LEFT =
	" The board refused to move its card, so the card was left where it was, with no run claiming it.";

/** What the Codex lane needs to know of a route. */
const codexRoute = (route: Pick<RoutingDecision, "provider" | "endpoint">) => ({
	type: providerConfigFor(route.provider).type,
	endpoint: route.endpoint !== null,
});

export interface ProjectConfig {
	name: string;
	root: string;
	/** Where the board lives, if not `root` (see `config.ts`'s `projectSchema`). */
	boardRoot?: string;
	/**
	 * Attach-time only, never persisted: the BOARD_TEMPLATES id whose
	 * board.yaml is written when the board folder has none. An existing board
	 * is adopted as-is.
	 */
	template?: string;
	integrationBranch?: string;
	/** Display options, see `project-appearance.ts`; validated before attach. */
	icon?: string;
	color?: string;
	model?: string;
	/** Model per task `model_tier`, see `config.ts`. */
	modelTiers?: import("./config.ts").StoredProjectConfig["modelTiers"];
	/** Model for the semantic change review, see `config.ts`. */
	reviewModel?: string;
	/** Review mode, independence, rounds and fallbacks, see `config.ts`. */
	review?: import("./config.ts").StoredReviewPolicy;
	/** Provider reasoning budget. Codex applies it to each turn. */
	reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
	/** Provider permission handling for runs in this project. */
	approvalMode?: "autonomous" | "interactive";
	maxConcurrent?: number;
	/** `action: script` triggers' own semaphore, see `config.ts`. */
	maxConcurrentTriggers?: number;
	assistance?: import("./config.ts").RecoveryAssistance;
	/**
	 * Start dispatching at boot. Defaults to false: attaching must never spend
	 * a subscription on its own. The supervisor always runs (adopts in-flight runs).
	 */
	schedulerAutostart?: boolean;
	leaseMs?: number;
	notify?: NotifyConfig;
	/** Catalogue harness (+ env, + codex-cli endpoint id), see `config.ts`. */
	provider?: import("./config.ts").StoredProjectConfig["provider"];
	/** Endpoints, fallbacks, escalation (`routing.ts`). */
	routing?: import("./config.ts").StoredProjectConfig["routing"];
	/** The project brain's routes and limits; absent = off. */
	brain?: import("./config.ts").StoredBrainConfig;
	/** Spend budgets (`budgets.ts`); the config file entry, when present, wins live. */
	budgets?: import("./config.ts").StoredBudgets;
	/** The project's development environment (`containment/dev-env-config.ts`). */
	env?: EnvConfig;
	/** Exempt the task that broke main from the red-main dispatch gate so it can repair itself. */
	selfRepairMainRed?: boolean;
	/** Push the integration branch after every merge. Default on; no remote means no push and no error. */
	pushOnMerge?: boolean;
	pushUrl?: string;
	pushAllowLocalUrl?: boolean;
	/** Remote to push to. Defaults to `origin`. */
	pushRemote?: string;
	/** Let sandboxed runs reach their CLI's telemetry hosts; see `config.ts`. */
	agentEgressTelemetry?: boolean;
	/** Per-run upload limits through the egress proxy; see `config.ts`. */
	agentEgressUploadBudget?: {
		perDestinationBytes?: number;
		totalBytes?: number;
	};
	/** Failed expansion runs a draft tolerates before the bounded retry releases
	 * it as its captured intent. Project merge checks remain inherited policy. */
	draftExpandMaxAttempts?: number;
	/** Cap on simultaneous draft-expansion runs. */
	maxConcurrentDraftExpansions?: number;
	/** Dispatch preflight memory floor in MiB; see `config.ts`. */
	minFreeMemoryMb?: number;
	checkMaxTreeMb?: number;
	/** Live-run watchdog limits and scope policy; see `config.ts`. Applied live by settings. */
	watchdog?: import("./config.ts").WatchdogConfig;
	/** Optional narrowing of the machine-wide RunPod policy. */
	runpod?: RunPodProjectPolicy;
	/** Concrete bounded placement for tasks opting into the RunPod target. */
	runpodTarget?: RunPodPlacementRequest;
	/** Default workload credential grant IDs; tasks may add narrower IDs. */
	workloadSecretGrants?: string[];
}

export interface BootOptions {
	projects: ProjectConfig[];
	log?: Logger;
	/** Where the start is, for whoever has to say so before it ends (`boot-progress.ts`). */
	progress?: BootProgress;
	/** How often a check still under way is said in the log. */
	stillCheckingEveryMs?: number;
	/** Start project/host loops. Provider safety reconciliation remains on. */
	autostart?: boolean;
	supervisorIntervalMs?: number;
	/**
	 * How many supervisor passes apart maintenance runs, parked merges' retry
	 * with it. Default 150, about five minutes at the default pass interval.
	 */
	maintenanceEveryNPasses?: number;
	schedulerIntervalMs?: number;
	/** Machine-wide master stop from config.json. Absent = running; each project's own switch decides. */
	dispatchPaused?: boolean;
	/** Explicit coordination domain; production defaults to configured MFW_HOME. */
	mfwHome?: string;
	/**
	 * Test seam: the dispatch-time sandbox probe (`agentSandboxRefusal`).
	 * Production never sets it; the real launch still probes and attests.
	 */
	sandboxPreflight?: typeof agentSandboxRefusal;
	/**
	 * Test seam: the host steps of the reviewer's launch (agent review and the
	 * sandboxed critic). Production never sets it.
	 */
	reviewerSteps?: LauncherSteps;
	/** Recovery seams for deterministic boot/reboot tests. */
	hostLiveness?: LeaseLiveness;
	kernelBootId?: string | null;
	hostNow?: () => number;
	hostLeaseMs?: number;
	daemonLockTimeoutMs?: number;
	/** Deterministic seams for the sole process-global hardware poller. */
	hostProbes?: HostObservationServiceOptions & {
		runtime?: HostProbeRuntime;
	};
	/** Process-global RunPod account policy from config.json. */
	runpod?: RunPodMachinePolicy;
	/** Deterministic composition seam; production always uses RunPodClient. */
	runpodClient?: RunPodProviderClient;
	/** Deterministic composition seam; production always uses OpenRouterClient. */
	openrouterClient?: OpenRouterClientPort;
	/** Deterministic seam for the separately scoped management credential. */
	openrouterManagementClient?: OpenRouterClientPort;
	/**
	 * Subscription usage meters. Off under `bun test` (NODE_ENV=test) unless
	 * `usage.probes` or `usage.enabled: true` is given, so a test never reads the
	 * developer's real login.
	 */
	usage?: UsageConfig;
	afterAdmissionTransition?: (
		transition: AdmissionTransition,
		row: AdmissionRecord,
	) => void | Promise<void>;
	/** Deterministic seam for registry SSH hosts; production uses the pinned SshTransport. */
	sshTransport?: (
		host: RegisteredHost,
		pinned: readonly HostConfig[],
	) => SshExecutionTransport & ProbeTransport;
}

const DEFAULTS = PROJECT_DEFAULTS;

/** Reason stored with the master stop; reported by every project's status. */
const STOPPED_EVERYWHERE = "mfw is stopped everywhere (global stop)";
/** How long a desk keeps saying that mfw deleted a Pod. */
const POD_DELETION_SHOWN_MS = 7 * 24 * 60 * 60_000;
const STILL_CHECKING_EVERY_MS = 15_000;

/** Says in the log, for as long as it is not stopped, that a start is still on this. */
function sayStillAtIt(
	log: Logger,
	everyMs: number,
	fields: Record<string, unknown>,
	message: string,
): () => void {
	const began = performance.now();
	const timer = setInterval(() => {
		const seconds = Math.round((performance.now() - began) / 1000);
		log.info({ ...fields, seconds }, message);
	}, everyMs);
	timer.unref();
	return () => clearInterval(timer);
}

/**
 * mfw's own home holds what it trusts. Among a project's files it would take
 * whatever a clone, a copy or a merge put there, so no folder of a project
 * (`.mfw/` is the repository's too) may be it or hold it. Judged both as the
 * paths are written, since a link in a project is the project's to change, and
 * as where they lead.
 */
function assertHomeOutsideProject(
	project: { root: string; boardRoot: string; mfwDir: string },
	home: string,
): void {
	const same = (a: string, b: string) =>
		resolve(a) === resolve(b) || resolveReal(a) === resolveReal(b);
	if (same(project.mfwDir, home)) {
		throw new Error(
			"this repository's .mfw folder is mfw's own home. Fix: set MFW_HOME to a folder outside the project",
		);
	}
	const holds = (folder: string, path: string) =>
		path === folder || path.startsWith(`${folder}${sep}`);
	for (const [what, folder] of [
		["this project", project.root],
		["this project's board folder", project.boardRoot],
	] as const) {
		if (
			holds(resolve(folder), resolve(home)) ||
			holds(resolveReal(folder), resolveReal(home))
		) {
			throw new Error(
				`mfw's own home is inside ${what}, where the repository's files would lie among what mfw trusts. Fix: set MFW_HOME to a folder outside it`,
			);
		}
	}
}

/**
 * The merge target a start picks from the checkout alone: the branch checked
 * out, else, with a detached HEAD, one there is, `origin/HEAD`'s first. Only a
 * repository with no branch at all gets a made-up name, which `exists` says.
 */
async function resolveIntegrationBranch(
	root: string,
): Promise<{ name: string; exists: boolean }> {
	const head = await git(["symbolic-ref", "--short", "-q", "HEAD"], root);
	if (head.exitCode === 0 && head.stdout.trim())
		return { name: head.stdout.trim(), exists: true };
	const remote = await git(
		["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"],
		root,
	);
	const origin =
		remote.exitCode === 0 && remote.stdout.trim()
			? remote.stdout.trim().replace(/^origin\//, "")
			: null;
	const locals = await git(
		[
			"for-each-ref",
			"--sort=-committerdate",
			"--format=%(refname:lstrip=2)",
			"refs/heads",
		],
		root,
	);
	const there = async (ref: string) =>
		(await git(["rev-parse", "--verify", "-q", ref], root)).exitCode === 0;
	for (const name of [
		origin,
		"main",
		"master",
		...(locals.exitCode === 0 ? locals.stdout.split("\n") : []),
	])
		if (
			name &&
			((await there(`refs/heads/${name}`)) ||
				(await there(`refs/remotes/origin/${name}`)))
		)
			return { name, exists: true };
	return { name: origin ?? "main", exists: false };
}

/**
 * The branch name comes from the repository's `HEAD`, which a clone takes from
 * its remote, and it is handed to git as an argument: one starting with `-` is
 * read as an option (`--output=<file>` makes `git diff` write that file).
 */
function assertBranchName(name: string, repo: string): string {
	if (name.startsWith("-") || /[\p{Cc}\s]/u.test(name)) {
		throw new RefusedPathError("reads-as-option", "branch", {
			root: repo,
			branch: name,
		});
	}
	return name;
}

const EXCLUDE_BEGIN = "# --- mfw (managed; rewritten on every attach) ---";
const EXCLUDE_END = "# --- end mfw ---";

/**
 * Keep runtime artifacts out of git via .git/info/exclude (never touches .gitignore).
 * Default-deny: exclude all of `.mfw/*`, then re-admit the human-meaningful paths.
 * Single `*` on purpose: git cannot re-include a file under an excluded directory.
 * A file a human puts in `.mfw/` needs `git add -f`.
 *
 * `.mfw/` holds daemon state only. The board (`board.yaml`, `tasks/`,
 * `adrs/`) sits at the root of its board folder as ordinary tracked paths, so
 * nothing here re-admits it, and a separate board repository gets no `.mfw`
 * entries at all because it will never contain an `.mfw`.
 */
async function ensureGitExclude(root: string, log: Logger): Promise<void> {
	const path = join(root, ".git", "info", "exclude");
	// A copied repository brings its `.git`: a link in it is not written through.
	const files = gitDirFiles(root);
	const block = [
		EXCLUDE_BEGIN,
		"MFW_REPORT.json",
		"/.mfw/*",
		"!/.mfw/config.yaml",
		"!/.mfw/AGENTS.md",
		"!/.mfw/lifetime/",
		"!/.mfw/triggers/",
		EXCLUDE_END,
	];

	let cur = "";
	try {
		cur = await files.readText(path);
	} catch {
		// no exclude file yet (created below), or one the write below refuses too
	}

	// Strip any previous managed block; keep the human's lines in order.
	const kept: string[] = [];
	let inBlock = false;
	for (const line of cur.split("\n")) {
		const t = line.trim();
		if (t === EXCLUDE_BEGIN) {
			inBlock = true;
			continue;
		}
		if (t === EXCLUDE_END) {
			inBlock = false;
			continue;
		}
		if (inBlock) continue;
		kept.push(line);
	}
	while (kept.length > 0 && kept[kept.length - 1]?.trim() === "") kept.pop();

	const next = `${[...kept, ...block].join("\n")}\n`;
	if (next === cur) return;
	try {
		const file = await files.openFile(
			path,
			constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
			{ parents: true },
		);
		try {
			await file.writeFile(next);
		} finally {
			await file.close();
		}
		log.info("git exclude block rewritten");
	} catch (e) {
		// Not a standard repo layout (bare, workspace, permissions), worth
		// knowing about, since the DB is then visible to `git add`.
		log.warn({ err: e, path }, "could not update .git/info/exclude");
	}
}

export async function attachProject(
	cfg: ProjectConfig,
	log: Logger,
	bootId: string,
	/** Loop period for a scheduler started after boot (settings or dispatch control), so it matches `config.json`. */
	opts: {
		schedulerIntervalMs?: number;
		maintenanceEveryNPasses?: number;
		/** Machine-wide master stop; all schedulers share this one getter. */
		globalPaused?: () => { reason: string } | null;
		/** The one process-global coordinator constructed by Orchestrator. */
		hostResources: HostLedger;
		/** Budget usage as core windows, shared by every project. */
		budgetWindows: BudgetWindows;
		/** RunPod capacity and cleanup records in the core. */
		runpodCore?: RunPodCoreBridge;
		mfwHome: string;
		sandboxPreflight?: BootOptions["sandboxPreflight"];
		reviewerSteps?: BootOptions["reviewerSteps"];
		afterAdmissionTransition?: BootOptions["afterAdmissionTransition"];
		/** The one process-global RunPod control plane. */
		runpod?: RunPodAccountService;
		/** Registry SSH hosts; absent = no `ssh` target. */
		hosts?: HostService;
		/** Machine-wide Codex login concurrency (`codex-lane.ts`); absent = unlimited. */
		codexLane?: CodexLane;
		sshTransport?: BootOptions["sshTransport"];
		credentials?: CredentialStore;
		workloadGrants?: WorkloadSecretGrantStore;
		/** The folders of the other configured projects (`claimOwnIdentity`). */
		otherRoots?: readonly string[];
		/** Announces durable ownership identity before DB migration can fail. */
		onProjectIdentity?: (identity: ProjectIdentity, ref: string) => void;
		/** The runs this project recorded under its bare id (`legacy-runs.ts`). */
		onLegacyRuns?: (projectId: string, runIds: ReadonlySet<string>) => void;
		/** The machine-wide records this desk's inbox speaks for (`host-notes.ts`). */
		hostShare?: (desk: {
			ref: string;
			projectId: string;
			name: string;
		}) => Pick<
			HostNoteSources,
			| "leases"
			| "unownedPods"
			| "capProblem"
			| "lockTrouble"
			| "unrentedPods"
			| "deletedPods"
			| "heldPods"
			| "lostTokens"
			| "projects"
		>;
		/** Shared attach/detach/settings serialization and generation guard. */
		lifecycle?: SettingsLifecycle;
		/** Every attached project's ledger, for machine-scoped budgets. */
		ledgers?: () => Ledger[];
		/** The repository and its large-file stores passed; the project is now being opened. */
		onRepositoryChecked?: () => void;
		/** Whether a sibling project owns this run id (shared tmux socket). */
		ownedElsewhere?: (runId: string) => Promise<boolean>;
		/** Machine-wide subscription usage, for the brain's capacity read. */
		usage?: () => UsageSubscription[];
		/** Machine-wide observer fed by finalized Claude rate_limit events; also read by the usage meter. */
		claudeRateLimits?: RateLimitObserver;
	},
): Promise<ProjectServices> {
	// Said before and after: the checks read the large-file stores, so they take
	// as long as those are large, and a boot waits for them.
	const checking = performance.now();
	log.info(
		{ project: cfg.name, root: cfg.root },
		"attaching: checking the repository and its large-file stores",
	);
	// Must run before any write: mkdir(recursive) would recreate a moved or
	// unmounted root and report a healthy attach.
	await assertGitRepo(cfg.root, log);
	// From source, host scripts come from the checkout: a project that merges
	// into that same repository could rewrite what the host runs next.
	const sourceRefusal = await sourceRunRefusal(import.meta.url, cfg.root);
	if (sourceRefusal) throw new Error(sourceRefusal);
	// A typo in `boardRoot` must not be "fixed" by mkdir(recursive) below.
	if (cfg.boardRoot) await assertBoardRoot(cfg.boardRoot, cfg.root, log);
	log.info(
		{ project: cfg.name, ms: Math.round(performance.now() - checking) },
		"attaching: the repository is checked",
	);
	opts.onRepositoryChecked?.();
	// Canonical root: git cwd, workspace base and path-escape prefix all compare
	// as strings, and boot() can be called without loadConfig's normalization.
	const root = normalizeRoot(cfg.root);
	const mfwDir = join(root, ".mfw");
	// The board (task.md/spec.md/adrs/board.yaml/templates) can live in a
	// completely separate checkout from the code being orchestrated — e.g. the
	// repo is `~/dev/app` but its board is tracked in `~/docs/projects/app`.
	// Everything orchestration-only (workspaces, runs, mfw.db, the daemon lock,
	// triggers, per-task sidecars) lives in `mfwDir`, the repository's `.mfw/`.
	// The board itself sits at the ROOT of `boardDir` (board.yaml, tasks/,
	// adrs/, templates/): the repository root unless `boardRoot` is set.
	const boardRoot = cfg.boardRoot ? normalizeRoot(cfg.boardRoot) : root;
	const boardDir = boardRoot;
	// Before anything is written: a link there would send it somewhere else.
	assertHomeOutsideProject({ root, boardRoot, mfwDir }, opts.mfwHome);
	await assertPlainStateDir(root);
	await assertBoardStaysInside(boardDir);
	// Where the board folder really is, judged and then held to: a repository
	// may not put a link on the way to it. And `.mfw/` must be real folders.
	const releaseBoard = await acceptBoardFolder(root, boardDir);
	let releaseProject: () => Promise<void>;
	try {
		assertRealStateFolder(mfwDir);
		await ensureGitExclude(root, log);
		await stateFiles(mfwDir).mkdir(mfwDir);
		releaseProject = await acquireProjectLock(mfwDir, bootId);
	} catch (error) {
		releaseBoard();
		throw error;
	}
	const releaseLock = async (): Promise<void> => {
		releaseBoard();
		await releaseProject();
	};
	let projectIdentity: ProjectIdentity;
	let taskKey: string;
	let handle: Awaited<ReturnType<typeof openProjectDb>>;
	let legacy = NO_LEGACY_RECORDS;
	let knewBefore = false;
	let databaseSetAside: string | null = null;
	try {
		const here = canonicalRoot(root);
		const claimed = await claimOwnIdentity({
			mfwDir,
			root: here,
			configuredRoot: root,
			otherRoots: opts.otherRoots ?? [],
			displayName: cfg.name,
			hostResources: opts.hostResources,
			workloadGrants: opts.workloadGrants,
			log,
		});
		projectIdentity = claimed.identity;
		const { preBinding } = claimed;
		opts.onProjectIdentity?.(
			projectIdentity,
			projectRefOf(projectBinding(projectIdentity.id, here)),
		);
		await assertNoForeignTasksDir(boardDir);
		// Resolved before board.yaml is written so a brand-new project's board
		// agrees with the ids it will really mint (resolveTaskKey reads
		// board.json/config.yaml/the raw files, never board.yaml itself) —
		// board-core now validates an id against its type's own-sequence
		// grammar, so a mismatched default key here would quarantine every id
		// this project writes.
		taskKey = await resolveTaskKey(mfwDir, root, boardDir);
		// The repository's own database, or a fresh one: never another's.
		const opened = await openBoundDatabase({
			mfwDir,
			binding: projectBinding(projectIdentity.id, root),
			preBinding,
			records: opts.hostResources.databaseRecords,
		});
		handle = opened.handle;
		databaseSetAside = opened.setAside;
		if (opened.setAside)
			log.warn(
				{ project: cfg.name, setAside: opened.setAside },
				"a database that is not this project's was set aside",
			);
		knewBefore = preBinding;
		if (preBinding) {
			legacy = await readLegacyRecords(handle, projectIdentity.id);
			opts.onLegacyRuns?.(projectIdentity.id, legacy.runIds);
		}
	} catch (error) {
		await releaseLock();
		throw error;
	}
	// Also upgrades an existing board.yaml in place (the task type's
	// `acceptance` checklist); a conflicting field refuses the attach.
	let boardConfig: Awaited<ReturnType<typeof loadBoardConfig>>;
	let boardYamlUpgraded: boolean;
	try {
		const template = cfg.template ? getBoardTemplate(cfg.template) : undefined;
		if (cfg.template && !template) {
			throw new Error(`unknown board template '${cfg.template}'`);
		}
		boardYamlUpgraded = (
			await ensureBoardConfig(
				boardDir,
				taskKey,
				template ? (key) => template.yaml(key) : undefined,
			)
		).upgraded;
		boardConfig = await loadBoardConfig(join(boardDir, "board.yaml"));
		// The merge firewall reads this.
		await recordBoardLocation(
			root,
			buildBoardLayoutRecord({
				repoRoot: root,
				boardFolder: boardDir,
				config: boardConfig,
			}),
		);
	} catch (error) {
		handle.close();
		await releaseLock();
		throw error;
	}
	const plog = log.child({ project: cfg.name });
	const bus = new EventBus();
	/**
	 * Keys what is granted to, held on or owned by this project, on the host:
	 * its id and canonical path. Never the name, never the id alone.
	 */
	const binding = projectBinding(projectIdentity.id, root);
	const ownRef = projectRefOf(binding);

	let integrationBranch: string;
	let boardIntegrationBranch: string;
	try {
		// Recorded by the host: a start with another branch checked out moves
		// neither where work lands nor what a red branch is red about. A name
		// git would read as an option is refused before anything records it.
		integrationBranch = await settleLandingBranch(handle, {
			root,
			saved: cfg.integrationBranch,
			checkout: () => resolveIntegrationBranch(root),
			accept: (name) => assertBranchName(name, root),
		});
		// When the board lives in its own checkout, it commits to THAT repo's
		// history, on whatever branch is checked out there — it has nothing to do
		// with the code repo's integration branch once the two are split.
		boardIntegrationBranch =
			boardRoot === root
				? integrationBranch
				: assertBranchName(
						(await resolveIntegrationBranch(boardRoot)).name,
						boardRoot,
					);
	} catch (error) {
		handle.close();
		await releaseLock();
		throw error;
	}

	// The one source of the project's saved checks (`check-policy.ts`).
	const projectChecks = savedChecksFrom(
		storedProjectChecks(opts.mfwHome, cfg.name),
	);
	const tasks = new TaskService({
		handle,
		bus,
		boardDir,
		stateDir: mfwDir,
		config: boardConfig,
		taskKey,
		log: plog,
		checks: projectChecks,
	});
	// The project's part of the checks an approval to merge carries.
	const checkPolicy = await CheckPolicy.open(projectChecks);
	// Board is committed path-scoped and pinned to its own integration branch;
	// on any other branch the on-disk board belongs to that branch. If
	// `boardRoot` isn't a git repo (or isn't one yet), `BoardRepo` stays
	// disabled and the board is simply unversioned — the same fallback as a
	// same-repo board with no git (MFW-ADR-5).
	const board = new BoardRepo({
		projectRoot: boardRoot,
		boardDir,
		integrationBranch: boardIntegrationBranch,
		log: plog,
	});
	tasks.onBoardChanged = () => board.touch();
	tasks.onBoardBranch = () => board.onIntegrationBranch();
	const adrs = new AdrService({
		boardDir,
		stateDir: mfwDir,
		taskKey,
		log: plog,
	});
	adrs.onBoardChanged = () => board.touch();
	// A board the loader distrusts (circuit breaker) must not be committed.
	tasks.onBoardSuspended = (on) => board.setSuspended(on);
	// What the claim guard asks git: whether approved work that landed is still in.
	registerGuardRepo(handle.db, root);
	const workspaceRoot = join(opts.mfwHome, "workspaces");
	const registry = new RunRegistry({
		handle,
		bus,
		runsDir: join(mfwDir, "runs"),
		places: { root, workspaceRoot },
	});
	const host = new AgentHost(plog, { projectRef: ownRef });
	const databaseId =
		(await opts.hostResources.databaseRecords.databaseRecord(ownRef))
			?.databaseId ?? "";
	// Who else this machine gave a run to: what holds a merge.
	const runClaims: RunClaims = {
		leasesNaming: (input) => opts.hostResources.leasesNaming(input),
		lineage: () => opts.hostResources.databaseLineage(databaseId, ownRef),
		rootOf: (id) => opts.hostResources.bindingRoot(id),
	};
	const mergeClaim = (runId: string): Promise<{ root: string | null } | null> =>
		claimedByAnother(
			runId,
			runClaims,
			{ ref: ownRef, projectId: projectIdentity.id },
			{ root, workspaceRoot },
		);
	// What this project's environment approval covers: a merge changing it is ask-first.
	const envProtected = async (): Promise<(path: string) => boolean> => {
		let store: EnvTrustStore;
		let record: EnvTrustRecord | null;
		try {
			store = new EnvTrustStore(opts.mfwHome);
			record = store.read(realpathSync(root));
		} catch {
			return () => false;
		}
		// A failure here fails the merge's gate: it takes nothing for unprotected.
		return envProtectionNow(store, record);
	};

	// The project's approved dev environment (containment/dev-env-resolve.ts),
	// decided at the integrated base. Only the dispatch preflight evaluates; a
	// launch or a check uses what is cached.
	const devEnvAt = (build: boolean) =>
		resolveDevEnv({
			mfwHome: opts.mfwHome,
			project: cfg.name,
			root,
			stateDir: mfwDir,
			config: cfg.env,
			rev: integrationBranch,
			build,
		});
	// Every run works in a private clone under `$MFW_HOME/workspaces`.
	configureRunWorkspace(root, {
		workspaceRoot,
		// A candidate's checks run only in the attested verifier role.
		checkRunner: createCheckSandbox({
			db: handle.db,
			mfwHome: opts.mfwHome,
			projectRoot: root,
			stateDir: mfwDir,
			...(cfg.checkMaxTreeMb
				? { maxTreeBytes: cfg.checkMaxTreeMb * 1024 * 1024 }
				: {}),
			devEnv: () => devEnvAt(false),
		}),
		// Every clone gets the approved environment's installed dependencies.
		prepareTree: async (tree) => {
			const env = await devEnvAt(false);
			if (env.kind === "ready" && env.deps) await seedDeps(tree, env.deps);
		},
		runDirOf: (runId) => registry.runDir(runId),
		controlPath: (runId) =>
			join(runDirLayout(registry.runDir(runId)).control, "control.jsonl"),
		finalSnapshot: sandboxFinalSnapshot({
			runDirOf: (runId) => registry.runDir(runId),
		}),
		onResultImport: async (runId, event) => {
			try {
				await registry.recordResultImport(runId, event);
			} catch (err) {
				plog.warn({ err, runId }, "could not record the result import");
			}
		},
		// The session must be gone and the launcher and sandbox have exited.
		assertProcessesDead: (runId) =>
			assertRunDead({
				runId,
				runDir: registry.runDir(runId),
				sessionLiveness: () => host.sessionLiveness(runId),
			}),
	});
	// Nothing imports yet: whatever is under `incoming` was left by a crash.
	await sweepIncomingRefs(root).catch((err) => {
		plog.warn({ err }, "could not sweep leftover incoming refs");
	});
	const adapters = new AdapterRegistry();
	const notifier = makeNotifier(cfg.notify, plog);
	// Built before mergeQueue/maintenance/stepRunner, which raise sessions.
	// `startSession` (needs RunEngine) and `dismissInboxItem` (needs InboxService) are late-bound below.
	const sessions = new SessionService({
		handle,
		bus,
		log: plog,
		tasks,
		registry,
	});
	// A planner's answers re-plan; a task run's answer wakes the brain, which
	// continues the run with `spawn workspace: continue:<runId>` (no autonomous
	// resume path).
	const clarify: ClarifyService = new ClarifyService({
		handle,
		bus,
		log: plog,
		// Late-bound: a re-plan starts a run and RunEngine does not exist yet.
		replan: async (input) => {
			const prior = await registry.get(input.continuationRunId);
			if (prior) {
				if (prior.kind !== "plan" || prior.parentRunId !== input.sourceRunId) {
					throw new Error(
						`continuation id ${input.continuationRunId} belongs to another run`,
					);
				}
				const terminalError = continuationTerminalError(prior);
				if (terminalError) throw terminalError;
				return { runId: prior.id };
			}
			const source = await registry.get(input.sourceRunId);
			return engine.startPlan(input.goal, {
				runId: input.continuationRunId,
				answers: input.answers,
				taskId:
					source?.kind === "plan" ? (source.taskId ?? undefined) : undefined,
				parentRunId: input.sourceRunId,
				...input.who,
			});
		},
	});
	// Live routing source (settings changes replace it; see `settings.ts`).
	// Resolved via the catalogue so an unknown provider or endpoint in
	// config.json fails at attach, not at every launch.
	let liveRouting = routingSettingsFrom({
		provider: {
			id: providerConfigFor(
				cfg.provider?.id ?? DEFAULT_PROVIDER_ID,
				cfg.provider?.env,
			).id,
			...(cfg.provider?.env ? { env: cfg.provider.env } : {}),
			...(cfg.provider?.endpoint ? { endpoint: cfg.provider.endpoint } : {}),
		},
		model: cfg.model ?? DEFAULTS.model,
		modelTiers: cfg.modelTiers ?? null,
		reasoningEffort: cfg.reasoningEffort ?? DEFAULTS.reasoningEffort,
		routing: cfg.routing ?? null,
	});
	const providerHolds = opts.hostResources.providerHolds;
	const brainInference = (): InferenceClient => {
		const endpoint = liveRouting.provider.endpoint;
		if (!endpoint)
			return criticInferenceFor(liveRouting.provider, {
				projectRoot: root,
				mfwHome: opts.mfwHome,
				stateDir: mfwDir,
				db: handle.db,
				...(opts.reviewerSteps ? { steps: opts.reviewerSteps } : {}),
			});
		const grant = liveRouting.routing?.endpoints?.[endpoint.id]?.grant;
		return new OpenAICompatibleInference({
			baseUrl: endpoint.baseUrl,
			// Daemon-side only: the brain is not an agent, so it reads the key
			// through the same grant the endpoint's agent runs use.
			apiKey: async () => {
				if (!grant || !endpoint.envKey) return undefined;
				if (!opts.credentials || !opts.workloadGrants)
					throw new Error("workload secret grant resolver is unavailable");
				const env = await opts.workloadGrants.resolve(
					{ ...binding, taskId: null, grantIds: [grant] },
					opts.credentials,
				);
				return env.materializeForLaunch()[endpoint.envKey];
			},
		});
	};

	const assistance = effectiveAssistance(cfg);
	const assistanceState = { ...assistance };
	const reviewPolicy = effectiveReview(cfg);
	const brain = new BrainService({
		review: reviewPolicy,
		// Agent review runs the project's current harness (read live, like the
		// brain's own transport), read-only, in a throwaway checkout of the run's
		// imported result (see agent-review.ts). Other harnesses fall back to the
		// critic.
		agentReview: (subject, reviewerRunId) => {
			const type = liveRouting.provider.type;
			if (type !== "claude-cli" && type !== "codex-cli") return null;
			return new AgentReviewInference({
				subject: {
					projectRoot: root,
					ref: quarantineRef(subject.runId),
					baseSha: subject.baseSha,
					runWorkspace: subject.runWorkspace,
				},
				harness: type,
				host: { mfwHome: opts.mfwHome, stateDir: mfwDir, db: handle.db },
				...(opts.reviewerSteps ? { steps: opts.reviewerSteps } : {}),
				...(reviewerRunId ? { reviewerRunId } : {}),
			});
		},
		// The reviewer signs in with the stored login: never an endpoint's key.
		reviewLogin: {
			claim: (runId) =>
				opts.codexLane?.claimReview(
					{ type: liveRouting.provider.type, endpoint: false },
					runId,
					ownRef,
				) ?? null,
			release: (runId) => opts.codexLane?.release(runId, ownRef),
		},
		registry,
		handle,
		bus,
		// Resolved per call so a live provider change reaches the brain too.
		inference: {
			complete: (prompt, o) => brainInference().complete(prompt, o),
		},
		tasks,
		log: plog,
		get model() {
			return liveRouting.model;
		},
		reviewModel: cfg.reviewModel,
		get providerId() {
			return liveRouting.provider.id;
		},
		get reasoningEffort() {
			return liveRouting.reasoningEffort ?? DEFAULTS.reasoningEffort;
		},
		// Late-bound: the budget service is built below.
		spending: {
			admit: (subject, o): ReturnType<BudgetService["admit"]> =>
				budgets.admit(subject, o),
		},
		get accountKey() {
			return holdKeyOf(
				liveRouting.provider.id,
				liveRouting.provider.endpoint?.id,
			);
		},
		// Dispatch planning always needs the brain; optional actions (diagnose,
		// conflicts, review) keep their own gates below.
		enabled: true,
		projectRoot: root,
	});
	/** The run's imported result in the primary, or null before an import. */
	const importedRef = async (runId: string): Promise<string | null> => {
		const ref = quarantineRef(runId);
		const found = await git(
			["rev-parse", "--verify", "-q", `${ref}^{commit}`],
			root,
		);
		return found.exitCode === 0 ? ref : null;
	};
	const verification = new VerificationCoordinator();
	// MergeQueue is built before Scheduler; the breaker exemption follows the live setting.
	let scheduler!: Scheduler;
	let maintenance!: Maintenance;
	let supervisor!: Supervisor;

	const verifierClones = createCheckClones(root);
	// A crashed daemon may have left verification clones and their pins behind.
	await verifierClones?.sweep().catch((e) => {
		plog.warn({ err: e }, "verifier clone sweep failed");
	});
	// A killed launcher leaves the Codex login lent out: bring it back.
	try {
		for (const line of recoverCodexCheckout(opts.mfwHome)) plog.warn(line);
		const damaged = codexRecordProblem(opts.mfwHome);
		if (damaged) {
			plog.warn(`codex: ${damaged.says}. Fix: ${damaged.fix}`);
		}
	} catch (err) {
		plog.warn({ err }, "could not recover the lent codex login");
	}
	await sweepRoleClones(root, (runId) => host.sessionLiveness(runId)).catch(
		(e) => {
			plog.warn({ err: e }, "role clone sweep failed");
		},
	);
	const rebaseOpts = rebaseCloneOptions(root);
	// Started once the project is attached.
	const outcomes = new OutcomeRecorder({ handle, bus, tasks, log: plog });
	const mergeQueue = new MergeQueue({
		handle,
		bus,
		heldElsewhere: mergeClaim,
		ownRunPath: (path) => registry.ownRunPath(path),
		projectRoot: root,
		log: plog,
		envProtectedPaths: envProtected,
		// The same lookup `reverify` makes, so "has checks" means it runs them.
		ledger: tasks.cardLedger,
		checkPolicy,
		ownerRequires: (checks) => tasks.stoppedChecks.ownerRequires(checks),
		approvalTask: (taskId) => tasks.approvalTask(taskId),
		boardTrusted: () => tasks.isBoardTrusted(),
		onChecksHeld: async ({ runId, taskId }, sentence, ownersDecision) => {
			const run = await registry.get(runId);
			const reason = ownersDecision
				? "review gate: the task waits on your earlier pick or approval"
				: "checks gate → review: the run's checks are no longer ones it may be approved under";
			if (run?.kind === "repair") {
				// A repair has no review of its own: a person is told instead.
				await registry.finish(runId, "failed", reason);
				await notifier.notify("blocked", {
					project: cfg.name,
					taskId,
					runId,
					message: hostLine`a repair run was not merged: ${said(sentence)}`,
				});
				return;
			}
			const task = await tasks.approvalTask(taskId);
			if (task && run && task.claimedByGroupId === groupIdOf(run)) {
				await tasks.release(taskId, runId, "review", "scheduler", reason);
			} else if (
				task &&
				task.claimedByGroupId === null &&
				(task.status === "ready" || task.status === "in_progress")
			) {
				await tasks.move(taskId, "review", "scheduler", reason);
			}
			if (run?.state === "merging") {
				await registry.finish(runId, "completed", reason);
				scheduler.wake();
			}
			await notifier
				.notify("review", {
					project: cfg.name,
					taskId,
					runId,
					message: hostLine`a run waits for your review: ${said(sentence)}`,
				})
				.catch(() => {
					// best-effort: the review card says it too
				});
			// Closing the run made the recorder start writing. Whoever asked for
			// the merge writes next: not beside that.
			await outcomes.idle();
		},
		onCancelled: async (job, cause, actor) => {
			const run = await registry.get(job.runId);
			let note = cancelSentence(cause);
			// Another attempt's job: its group's claim is the pick's, and stays.
			if (job.taskId && run && cause !== "other_attempt") {
				// A claim kept only for this landing goes back with it. A card that
				// cannot be read must not leave the run `merging`, holding a slot.
				try {
					const task = await tasks.approvalTask(job.taskId);
					if (task && task.claimedByGroupId === groupIdOf(run)) {
						const moved = await tasks.giveBack(
							job.taskId,
							job.runId,
							claimGivenBackAs(
								task.status,
								goesToReview(cause) && run.kind !== "repair",
							),
							note,
						);
						if (!moved) note += CARD_LEFT;
					}
				} catch (err) {
					plog.warn(
						{ err, taskId: job.taskId },
						"could not give back the claim of a cancelled merge job",
					);
				}
			}
			if (run?.state === "merging") {
				await registry.finish(job.runId, "completed", note);
				scheduler.wake();
			}
			if (actor === "human" || actor === "token") {
				await recordHumanAction(
					{ handle, log: plog },
					{
						by: actor,
						action: "merge.cancel",
						taskId: job.taskId,
						runId: job.runId,
						reason: cancelSentence(cause),
						input: { cause, mergeJobId: job.id },
					},
				);
			}
		},
		// Handed the run's record and nothing of the tasks or the config: what is
		// checked is the snapshot the queue passes in (`landing-verify.ts`).
		...landingVerification({
			projectRoot: root,
			runOf: (runId) => registry.get(runId),
			verification,
		}),
		onStranded: async (runId, taskId) => {
			const run = await registry.get(runId);
			if (run?.state !== "merging") return;
			let note =
				"mfw stopped before this run's merge was queued, so nothing was merged. Its work is kept: review it to merge it.";
			const repair = run.kind === "repair";
			if (taskId && !repair) {
				const task = await tasks.approvalTask(taskId);
				if (
					task &&
					task.claimedByGroupId === groupIdOf(run) &&
					!(await tasks.giveBack(taskId, runId, "review", note))
				)
					note += CARD_LEFT;
			}
			await registry.finish(runId, repair ? "failed" : "completed", note);
			scheduler.wake();
		},
		// A conflict rebases in a host-owned scratch clone.
		...(rebaseOpts
			? {
					rebaseClone: async (
						job: MergeJobView,
						onto: string,
						publishing: (tip: string) => Promise<void>,
					) =>
						rebaseQuarantineInScratch(rebaseOpts, {
							runId: job.runId,
							targetBranch: job.targetBranch,
							onto,
							isFirewalled: firewalledPath(await readProtectedBoardPaths(root)),
							publishing,
						}),
				}
			: {}),
		onMerged: async (job) => {
			const mergedRun = await registry.get(job.runId);
			if (job.taskId && mergedRun?.kind !== "repair") {
				// A board rule refusing `done` must not strand the run in `merging`.
				const landed = await tasks.releaseMerged(job.taskId, job.runId);
				if (landed.violation !== null) {
					plog.warn(
						{ taskId: job.taskId, runId: job.runId, to: landed.to },
						"merged task refused by a board rule",
					);
					await notifier
						.notify("review", {
							project: cfg.name,
							taskId: job.taskId,
							runId: job.runId,
							message: hostLine`merged, but a board rule refused done: ${said(landed.violation)}`,
						})
						.catch(() => {
							// best-effort: the task's status already says it needs a human
						});
				}
			}
			await registry.finish(job.runId, "completed", "merged");
			if (mergedRun?.kind === "repair") {
				supervisor.requestMaintenance();
			}
			await tasks.promoteReady(); // dependents may now be eligible
			// MergeQueue publishes as soon as this callback returns. Task release and
			// dependent promotion only mark the board dirty, while the normal board
			// commit is debounced until the next supervisor pass. Flush here so
			// "Push after merge" includes the resulting Done/Ready state in the same
			// push instead of stopping at the merge commit.
			await board.flush();
			scheduler.wake();
		},
		onParked: async (job, reason, kind) => {
			const parkedRun = await registry.get(job.runId);
			if (parkedRun?.kind === "repair") {
				// A main-red recovery run has no task to hand back: the sweep's
				// own escalation (main_red) is what tells a person.
				await registry.finish(job.runId, "failed", reason);
				await notifier.notify("blocked", {
					project: cfg.name,
					taskId: job.taskId ?? undefined,
					runId: job.runId,
					message: hostLine`the merge of a repair run was parked: ${said(reason)}`,
				});
				return;
			}
			// Retries are exhausted: the `merge_parked` settle, for the brain.
			await settleParkedMerge(
				{ handle, bus, registry, tasks, mergeQueue, log: plog },
				job,
				reason,
				kind,
			);
		},
		reclaimTask: async (job) => {
			if (job.taskId) await tasks.reclaimForRetry(job.taskId, job.runId);
		},
		sendTaskToReady: async (job) => {
			if (job.taskId)
				await tasks.move(
					job.taskId,
					"ready",
					"human",
					"merge parked, sent back to ready",
				);
		},
		push: {
			enabled: cfg.pushOnMerge !== false,
			remote: cfg.pushRemote ?? "origin",
			...(cfg.pushUrl ? { url: cfg.pushUrl } : {}),
			...(cfg.pushAllowLocalUrl ? { allowLocalUrl: true } : {}),
		},
		landingRoot: join(opts.mfwHome, "landing"),
		selfRepairMainRed: () => scheduler.selfRepairMainRed,
		// `triggers` is built later; this only runs once a merge lands.
		onLandedPaths: async (paths) => {
			await noteLandedDefinitions(handle, paths);
			await triggers.disarmForMergedPaths(paths);
		},
	});

	registry.startingChecks = (taskId) => mergeQueue.startingChecks(taskId);

	const executionTargets = new ExecutionTargetRegistry([
		createLocalExecutionTarget({
			projectRoot: root,
			integrationBranch,
			host,
		}),
		...(opts.runpod
			? [
					createRunPodExecutionTarget({
						account: opts.runpod,
						projectRoot: root,
						integrationBranch,
					}),
				]
			: []),
		...(opts.hosts
			? [
					new SshExecutionTarget({
						hosts: opts.hosts.registry,
						projectRoot: root,
						integrationBranch,
						transport:
							opts.sshTransport ??
							((host, pinned) =>
								registryTransport(host, pinned, {
									commandTimeoutMs: 10 * 60_000,
									maxOutputBytes: 96 * 1024 * 1024,
								})),
					}),
				]
			: []),
	]);
	const budgets: BudgetService = new BudgetService({
		heldResources: (runId) => opts.hostResources.resourcesHeldBy(ownRef, runId),
		handle,
		bus,
		log: plog,
		mfwHome: opts.mfwHome,
		project: cfg.name,
		stored: cfg.budgets,
		holds: providerHolds,
		windows: opts.budgetWindows,
		registry,
		// Late-bound: the engine and brain runtime are built below.
		stopRun: (runId): Promise<void> => engine.stop(runId),
		holdRun: (runId, held): Promise<void> => engine.hold(runId, held),
		...(opts.runpod
			? {
					// The ref is a run row's word.
					leaseCost: (leaseRef: string) =>
						leaseCostFor(opts.runpod as RunPodAccountService, leaseRef, {
							ref: ownRef,
							legacy: { id: projectIdentity.id, runIds: legacy.runIds },
						}),
				}
			: {}),
		ref: ownRef,
		ledgers: () => opts.ledgers?.() ?? [{ handle, ref: ownRef }],
		pauseBrain: (paused): Promise<void> => brainRuntime.setBudgetPause(paused),
	});
	// A run granted Codex's API key takes no stored login, so no turn for it.
	const bringsOwnCodexKey = async (grantIds: readonly string[]) =>
		grantIds.length > 0 &&
		!!opts.workloadGrants &&
		grantsCarryCodexKey(await opts.workloadGrants.list(), binding, grantIds);
	// Set once the Docs service exists (after settings); the import prompt reads it lazily.
	const docsRef: { current: DocsService | null } = { current: null };
	const engine = new RunEngine({
		assertStoppable: (runId) => mergeQueue.assertStoppable(runId),
		handle,
		registry,
		tasks,
		host,
		executionTargets,
		projectId: ownRef,
		legacyProject: { id: projectIdentity.id, runIds: legacy.runIds },
		workloadSecretGrantIds: cfg.workloadSecretGrants ?? [],
		resolveWorkloadSecrets: (selection) => {
			if (!opts.credentials || !opts.workloadGrants) {
				throw new Error("workload secret grant resolver is unavailable");
			}
			return workloadSecretResolver(
				opts.workloadGrants,
				opts.credentials,
				binding,
			)(selection);
		},
		resolveTaskExecutionTarget: async (task) => {
			if (task.executionTarget !== "runpod") {
				// Placement: task execution_target > project routing.placement > local.
				const hosts = opts.hosts;
				const wantsSsh =
					parseExecutionTarget(task.executionTarget).target === "ssh" ||
					(task.executionTarget === "local" &&
						liveRouting.routing?.placement?.target === "ssh");
				if (!wantsSsh) {
					// A local Codex run on a ChatGPT login holds the one slot of its
					// CODEX_HOME, so a second one waits in the host ledger.
					const ref =
						task.executionTarget === "local" && opts.codexLane
							? primaryRef(task, liveRouting)
							: null;
					const codexSlot =
						ref?.provider === "codex-cli" &&
						!ref.endpoint &&
						!(await bringsOwnCodexKey([
							...(cfg.workloadSecretGrants ?? []),
							...(task.workloadSecretGrants ?? []),
						]))
							? await opts.codexLane?.requirement()
							: null;
					return {
						kind: task.executionTarget,
						requiresResources: codexSlot
							? [...(task.requiresResources ?? []), codexSlot]
							: task.requiresResources,
						localStagingResources: task.localStagingResources,
					};
				}
				const placed = placeRun({
					taskTarget: task.executionTarget,
					placement: liveRouting.routing?.placement ?? null,
					hosts: hosts ? await hosts.candidates() : [],
					harness: primaryHarness(task, liveRouting),
					...(hosts ? { free: (id: string) => hosts.free(id) } : {}),
				});
				if (placed.target === "ssh" && placed.hostId) {
					return {
						kind: "ssh",
						requestedShape: {
							hostId: placed.hostId,
							placement: {
								rule: placed.rule,
								detail: placed.detail,
								harnesses: placed.harnesses,
							},
						},
						requiresResources: task.requiresResources,
						localStagingResources: task.localStagingResources,
						targetCapacity: [
							{ scope: "host", id: hostSlotResourceId(placed.hostId) },
						],
					};
				}
				return {
					kind: placed.target,
					requiresResources: task.requiresResources,
					localStagingResources: task.localStagingResources,
				};
			}
			if (!cfg.runpodTarget) {
				throw new Error(
					"execution_target: runpod requires project runpodTarget placement",
				);
			}
			const remoteGate = opts.runpod?.gate.gate();
			if (remoteGate) {
				throw new Error(remoteGate.reason);
			}
			return {
				kind: "runpod",
				requestedShape: cfg.runpodTarget,
				requiresResources: task.requiresResources,
				localStagingResources: task.localStagingResources,
			};
		},
		adapters,
		log: plog,
		projectRoot: root,
		projectName: cfg.name,
		integrationBranch,
		routing: () => liveRouting,
		providerHolds: providerHolds.forProject(ownRef),
		spending: budgets,
		loginWait: async (route, targetKind, who, grantIds) =>
			targetKind === "local" && opts.codexLane
				? opts.codexLane.waitReason(
						{
							...codexRoute(route),
							ownKey: await bringsOwnCodexKey(grantIds),
						},
						who,
					)
				: null,
		loginClaim: async (route, targetKind, runKind, grantIds, runId) =>
			targetKind === "local" && opts.codexLane
				? opts.codexLane.claim(
						{
							...codexRoute(route),
							ownKey: await bringsOwnCodexKey(grantIds),
						},
						runKind,
						runId,
						ownRef,
					)
				: null,
		loginRelease: (runId) => opts.codexLane?.release(runId, ownRef),
		loginWhy: () => codexTurnRule(opts.mfwHome).why,
		// Late-bound: the brain runtime is built below.
		ownerPaused: async (taskId): Promise<boolean> =>
			(await brainRuntime.executor.holds())[taskId]?.some(
				(h) => h.by === "human",
			) ?? false,
		dispatchStopped: () => scheduler.blockedReason(),
		outcomePriors: async () => {
			const rows = await handle.db
				.select()
				.from(taskAttemptOutcomes)
				.orderBy(desc(taskAttemptOutcomes.startedAt))
				.limit(2000);
			return (c) => outcomePrior(rows, { harness: c.harness, model: c.model });
		},
		defaults: {
			leaseMs: cfg.leaseMs ?? DEFAULTS.leaseMs,
			approvalMode: cfg.approvalMode ?? DEFAULTS.approvalMode,
		},
		preflight: {
			memoryFloorBytes:
				BigInt(cfg.minFreeMemoryMb ?? DEFAULTS.minFreeMemoryMb) * 1024n * 1024n,
			memAvailableBytes: readMemAvailable,
			// Autonomy is refused without the sandbox a real launch would get.
			sandbox: () =>
				(opts.sandboxPreflight ?? agentSandboxRefusal)({
					approvalMode: cfg.approvalMode ?? DEFAULTS.approvalMode,
					isolation: {
						mode: "bwrap",
						hidePaths: [opts.mfwHome],
						mfwHome: opts.mfwHome,
					},
					projectRoot: root,
					mfwHome: opts.mfwHome,
					// The one place the approved environment is evaluated and
					// installed, before anything is claimed. A refusal the owner can
					// answer becomes an ask-first card.
					devEnv: async () => {
						const env = await devEnvAt(true);
						const card = envCardArgs(cfg.name, cfg.env, env);
						if (card) {
							card.plan = await approvalPlan(
								realpathSync(root),
								card.commit,
								card.previousCommit ?? null,
							).catch(() => undefined);
							await raiseEnvCard(handle, bus, card).catch((err: unknown) =>
								plog.warn({ err }, "could not raise the dev environment card"),
							);
						}
						return env;
					},
				}),
		},
		globalPaused: opts.globalPaused,
		beforeLaunch: () => verification.preemptBackground(),
		buildPrompt: buildPrompts(
			tasks,
			registry,
			{ get: (runId) => clarify.get(runId) },
			{ hint: async () => (await docsRef.current?.promptHint()) ?? null },
		),
		// Hide the daemon's home (trigger arming store, credentials.json).
		isolation: {
			mode: "bwrap",
			hidePaths: [opts.mfwHome],
			mfwHome: opts.mfwHome,
			devEnv: () => devEnvAt(false),
			...(cfg.agentEgressTelemetry === true ? { egressTelemetry: true } : {}),
			...(cfg.agentEgressUploadBudget
				? { egressUploadBudget: cfg.agentEgressUploadBudget }
				: {}),
		},
	});
	const admission = new ProjectDispatchAdmission(
		{
			projectId: ownRef,
			projectName: cfg.name,
			older: { id: projectIdentity.id, ...legacy },
			handle,
			bus,
			tasks,
			registry,
			engine,
			host: opts.hostResources.coordinator,
			hostModel: () => opts.hostResources.readModel(),
			targetClaims: (target) =>
				target.kind === "runpod"
					? (opts.runpodCore?.claimsFor(target.requestedShape) ?? [])
					: [],
			claimFor: (id, amount) => opts.hostResources.claimFor(id, amount),
			projectSlotsOf: (leaseId) =>
				opts.hostResources.projectSlotsOf(ownRef, leaseId),
			sessionId: (runId) => host.session(runId),
			...(opts.codexLane
				? { loginNow: () => (opts.codexLane as CodexLane).loginNow() }
				: {}),
			log: plog,
		},
		{ afterTransition: opts.afterAdmissionTransition },
	);
	engine.setTaskAdmission(admission);

	// One machine-wide observer: finalized Claude rate_limit events feed the weekly meter.
	const claudeRateLimits = opts.claudeRateLimits ?? new RateLimitObserver();
	// What no screen counts as an agent at work: a run the owner has to move on,
	// and a finished one whose merge is held.
	registry.judgeHeld(async (run) =>
		run.state === "merging"
			? (await mergeClaim(run.id)) !== null
			: engine.waitsForOwner(run),
	);
	const stepRunner = new StepRunner({
		claudeRateLimits,
		handle,
		bus,
		registry,
		tasks,
		clarify,
		mergeQueue,
		host,
		brain: {
			get enabled() {
				return Object.values(assistanceState).includes("assisted");
			},
			get criticEnabled() {
				return assistanceState.changeReview === "assisted";
			},
			get humanReviewEnabled() {
				return assistanceState.changeReview === "human";
			},
			holdReview: (ctx) => brain.holdReview(ctx),
			critic: (ctx) => brain.critic(ctx),
		},
		notifier: {
			notify: async (kind, detail) => {
				await notifier.notify(kind, { project: cfg.name, ...detail });
			},
		},
		projectRoot: root,
		verification,
		providerHolds,
		projectRef: ownRef,
		log: plog,
		config: {
			draftExpandMaxAttempts:
				cfg.draftExpandMaxAttempts ?? DEFAULTS.draftExpandMaxAttempts,
		},
		eventTail: engine.eventTail,
		// The supervisor holds the live watchdog policy (settings apply it there).
		scopePolicy: () => supervisor.limits.scope,
	});
	sessions.startSession = (prompt, opts) => engine.startSession(prompt, opts);

	const lifetime = new LifetimeManager({
		handle,
		bus,
		tasks,
		log: plog,
		projectRoot: root,
		// Named predicates for `trigger.condition:`. `maintenance` is built later; safe because these run on tick.
		conditions: {
			main_is_red: async () => maintenance.isMainRed(),
			board_has_no_ready_tasks: async () =>
				(await tasks.readySet()).length === 0,
		},
	});

	// Action kinds. `script` has its own semaphore, separate from `maxConcurrent`,
	// so a chatty trigger cannot starve the board of agents.
	const triggerActions = new TriggerActionRegistry();
	const triggerCredentials = CredentialStore.at(opts.mfwHome);
	const triggerScriptSemaphore = new Semaphore(
		cfg.maxConcurrentTriggers ?? DEFAULTS.maxConcurrentTriggers,
	);
	triggerActions
		.register("notify", createNotifyAction({ notifier, tasks }))
		.register(
			"script",
			createScriptAction({
				log: plog,
				secrets: triggerCredentials,
				semaphore: triggerScriptSemaphore,
			}),
		)
		.register("agent", createAgentAction({ engine, tasks }))
		.register("create_task", createCreateTaskAction({ tasks }));
	const triggers = new TriggerService({
		handle,
		bus,
		log: plog,
		projectRoot: root,
		projectName: cfg.name,
		projectId: projectIdentity.id,
		mfwHome: opts.mfwHome,
		actions: triggerActions,
		notifier: {
			notify: async (kind, detail) => {
				await notifier.notify(kind, { project: cfg.name, ...detail });
			},
		},
		// `scheduler` is built later; safe because this is only called after construction.
		holdDispatch: (untilMs, reason) => scheduler.hold(untilMs, reason),
	});
	tasks.recurringDefinitions = async () => [
		...(await lifetime.definitions()),
		...(await triggers.taskDefinitions()),
	];

	maintenance = new Maintenance({
		handle,
		bus,
		tasks,
		registry,
		log: plog,
		projectRoot: root,
		mfwHome: opts.mfwHome,
		integrationBranch,
		selfRepair: () => scheduler.selfRepairMainRed,
		leaseMs: cfg.leaseMs ?? DEFAULTS.leaseMs,
		// `scheduler` is built later; safe because this is only called from the maintenance loop.
		dispatching: () => scheduler.status().then((s) => s.playing),
		// BrainService implements DiagnosePort structurally; the wrapper gates it
		// on the failure-diagnosis policy.
		diagnose: {
			enabled: true,
			diagnose: (ctx) => brain.diagnose(ctx),
		},
		sessions,
		startRepair: (taskId, incidentId, detail) =>
			scheduler.selfRepairMainRed
				? engine.startRegressionRepair(taskId, incidentId, detail)
				: Promise.resolve(null),
		// `settings` is built later; only the owner's action gets here.
		stopCheck: async (by, key) => {
			await tasks.stopRequiringCheck(by, key);
			await mergeQueue.ownerStopsCheck(by, key, () =>
				settings.dropProjectChecks(key),
			);
		},
	});

	// The project brain: off unless `brain.routes` is configured, and then it
	// decides what runs: the scheduler launches only its accepted spawns.
	// Settings replace this live: the runtime reads it on every tick.
	let liveBrainConfig = cfg.brain;
	// The scripted chat model exists for the screenshot tool's throwaway home only (see fake-brain.ts): it needs the variable AND the marker file there.
	const fakeChat = fakeBrainEnabled(process.env, opts.mfwHome);
	const fakeRefused = fakeBrainRefusal(process.env, opts.mfwHome);
	if (fakeRefused) plog.warn(fakeRefused);
	if (fakeChat)
		plog.warn("chat is answered by the scripted fake model (MFW_FAKE_BRAIN)");
	const brainRuntime = new BrainRuntime({
		projectRef: ownRef,
		handle,
		bus,
		registry,
		tasks,
		engine,
		log: plog,
		mfwDir,
		mfwHome: opts.mfwHome,
		projectName: cfg.name,
		bootId,
		config: () => resolveBrainConfig(liveBrainConfig),
		chat: {
			inference: (route) =>
				fakeChat
					? fakeBrain
					: chatInferenceFor(route, {
							projectRoot: root,
							mfwHome: opts.mfwHome,
							stateDir: mfwDir,
							db: handle.db,
						}),
			refusesTransport: chatTransportRefused,
			budget: new ChatBudget(chatBudgetPath(opts.mfwHome)),
			inbox: () => inbox.list(),
			integrationBranch,
		},
		spending: budgets,
		loginWait: async (route) =>
			opts.codexLane?.waitReason(
				{
					...codexRoute(route),
					ownKey: await bringsOwnCodexKey(cfg.workloadSecretGrants ?? []),
				},
				"brain",
			) ?? null,
		loginHolder: () => opts.codexLane?.holder() ?? null,
		exec: {
			projectRoot: root,
			integrationBranch,
			engine: {
				startGroupRun: (spec) => engine.startGroupRun(spec),
				assertContinueAllowed: (runId, who) =>
					engine.assertContinueAllowed(runId, who),
				stop: (runId) => engine.stop(runId),
				steer: (runId, message) => engine.steer(runId, message),
				startImport: (o) =>
					engine.startImport({
						runId: o.runId,
						...(o.model ? { model: o.model } : {}),
						...(o.originRef ? { originRef: o.originRef } : {}),
					}),
				startPlan: (goal, o) =>
					engine.startPlan(goal, {
						runId: o.runId,
						...(o.taskId ? { taskId: o.taskId } : {}),
						...(o.model ? { model: o.model } : {}),
						...(o.originRef ? { originRef: o.originRef } : {}),
					}),
			},
			mergeQueue,
			humanReviewGate: (task) =>
				task.requireReview || assistanceState.changeReview === "human",
			wakeScheduler: () => scheduler?.wake(),
			setBudget: async (input): Promise<Record<string, unknown>> => ({
				...(await budgets.applyBrainLimit(input)),
			}),
			answerQuestion: async (runId, answer) => {
				const current = await clarify.get(runId);
				if (!current) throw new Error(`no open question on run ${runId}`);
				const answers = current.items
					.map((item, index) => ({ item, index }))
					.filter(({ item }) => item.answer === null)
					.map(({ index }) => ({ index, answer }));
				if (answers.length === 0) {
					throw new Error(`run ${runId} has no unanswered question`);
				}
				await clarify.answer(runId, answers, { by: "brain" });
			},
			notifyHuman: async ({ kind, title, body, message, taskIds }) => {
				await notifier.notify("brain_escalation", {
					project: cfg.name,
					...(taskIds[0] ? { taskId: taskIds[0] } : {}),
					message,
				});
				for (const id of taskIds) {
					// Moving a task off what the owner decided on would end their
					// decision: it stays, and the message reaches them all the same.
					const decided = await standingDecision(
						handle.db,
						id,
						await tasks.pickTask(id),
					);
					if (!decided)
						await tasks
							.move(id, "blocked", "brain", `${kind}: ${title}`)
							.catch(() => {
								// a task with a live run keeps it; the hold still stops new spawns
							});
					await sessions
						.raise({
							source: "blocked",
							sourceKey: id,
							taskId: id,
							title: `${title} (${id})`,
							summary: body,
							whatWasTried: [`the project brain asked for a person (${kind})`],
							environment:
								"The brain does not work in a shell; this note is its escalation.",
						})
						.catch(() => {});
				}
			},
			review: async ({ runId }) => {
				const run = await registry.get(runId);
				if (!run) throw new Error(`no run '${runId}'`);
				const steps = await registry.steps(runId);
				const verify = steps.find(
					(s) => s.step === "verify" && s.status === "done",
				)?.result;
				const ctx = {
					runId,
					taskId: run.taskId,
					workspacePath: run.workspacePath,
					branch: run.branch,
					baseSha: run.baseSha,
					verify: (verify as never) ?? null,
					report: null,
				};
				// This answers a call a lead is waiting on, and the lead may be who
				// has the login: say so now.
				const hold = await brain.holdReview(ctx);
				if (hold && "waits" in hold) {
					return {
						status: "failed",
						reason: `the review did not run: the codex login is taken, ${hold.waits.words}. Ask for it again once that has ended`,
					};
				}
				const result = await brain.critic({
					...ctx,
					...(hold ? { reviewerRunId: hold.reviewerRunId } : {}),
				});
				if (result.status === "waiting") {
					return {
						status: "failed",
						reason: `the review stopped part way: the codex login is taken, ${result.waits?.words}. Ask for it again once that has ended, and it goes on from the parts already reviewed`,
					};
				}
				return {
					status: result.status,
					...(result.verdict ? { verdict: result.verdict } : {}),
					...(result.reason ? { reason: result.reason } : {}),
				};
			},
		},
		world: {
			maxConcurrent: () => scheduler.maxConcurrent,
			maxPlanRuns: () =>
				cfg.maxConcurrentDraftExpansions ??
				DEFAULTS.maxConcurrentDraftExpansions,
			// This project's view: machine holds and its own, never another desk's.
			providerHolds: async () =>
				Object.fromEntries(
					Object.entries(await providerHolds.active()).filter(([key]) =>
						holdAppliesTo(key, ownRef),
					),
				),
			subscriptionUsage: () => opts.usage?.() ?? [],
			budgets: (): ReturnType<BudgetService["list"]> => budgets.list(),
			budgetHold: (task): ReturnType<BudgetService["holdFor"]> =>
				budgets.holdFor(task),
			checkBudget: (input): ReturnType<BudgetService["checkBrainLimit"]> =>
				budgets.checkBrainLimit(input),
			// The same listing as the finalize scope check: from the host's repo,
			// never from the run's agent-writable workspace.
			// A run's work is in the primary only as its imported quarantine ref.
			changedFiles: async (run) => {
				if (!run.baseSha) return null;
				const ref = await importedRef(run.id);
				return ref ? branchChangedFiles(root, run.baseSha, ref) : null;
			},
			envDecision: (args, approved) =>
				applyEnvCard(
					{ mfwHome: opts.mfwHome, root, config: cfg.env },
					args,
					approved,
				),
			assertApprovable: async (run, commit, unshown) => {
				await review.assertApprovable(run.taskId, commit, unshown, run.id);
			},
			hostExecutedChange: async (run) => {
				if (!run.baseSha) return null;
				// No imported ref makes the diff throw: unknown is never "unprotected".
				return hostExecutedChange(
					root,
					run.baseSha,
					quarantineRef(run.id),
					await envProtected(),
				);
			},
			routeHeld: async (task, pick) => {
				const held = (await engine.routeTask(task, pick ? { brain: pick } : {}))
					.held;
				return held
					? { key: held.key, until: held.until, reason: held.reason }
					: null;
			},
			dispatchPaused: async () =>
				(await scheduler.blockedReason()) ?? opts.globalPaused?.() ?? null,
		},
		notifyStuck: (detail) =>
			notifier.notify("brain_stuck", {
				project: cfg.name,
				message: detail.error
					? hostLine`the project brain failed ${detail.failures} turns in a row and is paused: ${said(detail.error)}`
					: hostLine`the project brain failed ${detail.failures} turns in a row and is paused: no error recorded`,
			}),
	});

	supervisor = new Supervisor({
		handle,
		registry,
		tasks,
		host,
		execution: engine,
		brainRuntime,
		budgets,
		stepRunner,
		eventTail: engine.eventTail,
		// The tmux socket is machine-wide: a run another project owns is no orphan.
		ownedElsewhere: opts.ownedElsewhere,
		egressHome: opts.mfwHome,
		egressEvents: bus,
		notify: (kind, detail) =>
			notifier.notify(kind, { project: cfg.name, ...detail }),
		log: plog,
		projectRoot: root,
		bootId,
		leaseMs: cfg.leaseMs ?? DEFAULTS.leaseMs,
		limits: effectiveWatchdog(cfg),
		// Merging and housekeeping hang off the supervisor (always runs), so a
		// project with dispatch disabled still merges, grooms and sweeps.
		mergeQueue,
		triggers,
		// Reads are branch-pinned too: on another branch a reload would emit a
		// `task.deleted` per task. Hold the last integration-branch state instead.
		boardPoll: async () => {
			if (!(await board.onIntegrationBranch())) {
				tasks.boardNotBelieved();
				return [];
			}
			return tasks.refresh();
		},
		boardCommit: () => board.tick(),
		releaseSlots: async (runId) => {
			// A run that ended without its launcher taking the login drops it. Only
			// this desk's claim: a closed copy's run has the original's id.
			opts.codexLane?.release(runId, ownRef);
			await admission.releaseRun(runId);
		},
		renewAdmission: (runId) => admission.renewRun(runId),
		maintenance: async ({ exclusive }) => {
			// Checks nothing out, so it waits for no verification and no idle pass.
			await inbox.prune({ goneForMs: NOTE_GONE_MS }).catch((e) => {
				plog.warn({ err: e }, "periodic note pruning failed");
			});
			const coordinated = await verification.backgroundWork(async (signal) => {
				if (!exclusive) {
					// Provider runs are live: only groom and gc, never the sweep.
					await maintenance.tick(signal, { exclusive: false });
					return;
				}
				await lifetime.tick();
				await maintenance.tick(signal);
				// A parked merge is usually a stale conflict: requeue (bounded). This
				// cadence is the retry backoff.
				await mergeQueue.retryParked().catch((e) => {
					plog.warn({ err: e }, "periodic parked-merge retry failed");
				});
				// Full reconcile; the change poll only reloads when a hash moved.
				if (await board.onIntegrationBranch()) {
					await tasks.load().catch((e) => {
						plog.warn({ err: e }, "periodic board reconcile failed");
					});
				}
				// Backstop for board changes that bypassed a mutation.
				await board.tick(true).catch((e) => {
					plog.warn({ err: e }, "periodic board commit failed");
				});
				// Board-only commits have no merge to ride along with; this sweep pushes them.
				await mergeQueue.publishBranch(integrationBranch).catch((e) => {
					plog.warn({ err: e }, "periodic push failed");
				});
			});
			if (coordinated.status === "busy") {
				plog.debug("maintenance deferred behind foreground verification");
			}
		},
		maintenanceEveryNPasses: opts.maintenanceEveryNPasses ?? 150, // ~5 min at the 2s pass interval
	});

	scheduler = new Scheduler({
		integrationBranch,
		handle,
		bus,
		tasks,
		engine,
		registry,
		log: plog,
		// The brain's accepted spawn actions are the only source of runs.
		spawns: {
			pending: () => brainRuntime.executor.pendingSpawns(),
			launch: (actionId) => brainRuntime.executor.launch(actionId),
			holds: () => brainRuntime.executor.holds(),
		},
		// No brain route, no decider: dispatch is blocked and says why.
		brainRoute: () => resolveBrainConfig(liveBrainConfig) !== null,
		// Per candidate: a task whose route is held waits; others still start.
		routeHold: async (task) => (await engine.routeTask(task)).held,
		budgetHold: (task): ReturnType<BudgetService["holdFor"]> =>
			budgets.holdFor(task),
		providerHolds,
		config: {
			maxConcurrent: cfg.maxConcurrent ?? DEFAULTS.maxConcurrent,
			selfRepairMainRed: cfg.selfRepairMainRed ?? DEFAULTS.selfRepairMainRed,
		},
		globalPaused: opts.globalPaused,
	});

	const health = new Health({
		handle,
		tasks,
		bootId,
		startedAt: Date.now(),
		supervisor,
		scheduler,
		brain,
		admission,
		heldRuns: () => registry.heldRuns(),
	});

	const inbox = new InboxService({
		handle,
		project: cfg.name,
		integrationBranch,
		projectKey: projectIdentity.id,
		tasks,
		triggers,
		// Read live off the scheduler, not `cfg`, so settings changes apply immediately.
		selfRepairMainRed: () => scheduler.selfRepairMainRed,
		leadRoute: () => resolveBrainConfig(liveBrainConfig) !== null,
		mergeQueue,
		admission,
		budgets,
		hostNotes: (spokenFor) =>
			collectHostNotes({
				binding,
				grants: opts.workloadGrants,
				brokenFiles: () =>
					brokenHostFiles([
						...(opts.hosts
							? [
									{
										path: join(opts.mfwHome, "hosts.json"),
										read: () =>
											opts.hosts?.registry.list() ?? Promise.resolve([]),
									},
								]
							: []),
						{
							path: join(opts.mfwHome, "credentials.json"),
							read: () => opts.credentials?.list() ?? Promise.resolve([]),
						},
					]),
				remoteRuns: () =>
					remoteRunNotes({
						registry,
						engine,
						ref: ownRef,
						leasesNaming: (input) => opts.hostResources.leasesNaming(input),
						podLease: async (ref) =>
							(await opts.runpod?.leaseOwner(ref)) ?? null,
						hosts: opts.hosts,
						codexRunId: () => opts.codexLane?.holder()?.runId ?? null,
					}),
				heldMerges: () => mergeQueue.heldJobs(),
				checkoutHold: () => checkoutHold(handle.db, root),
				blockedLandings: async () =>
					(await blockedLandings(handle.db)).filter(
						(b) => !spokenFor.has(b.runId),
					),
				// A task no longer on the board has no later result to wait for.
				ownerDecisions: async () => {
					const all = await ownerDecisions(handle.db);
					const tasksOf = await Promise.all(
						all.map((d) => tasks.pickTask(d.taskId)),
					);
					return all.filter((_, i) => tasksOf[i] !== null);
				},
				setAside: async () =>
					databaseSetAside !== null &&
					(await stat(databaseSetAside).catch(() => null))
						? databaseSetAside
						: null,
				...(opts.hostShare?.({
					ref: ownRef,
					projectId: projectIdentity.id,
					name: cfg.name,
				}) ?? { leases: [], unownedPods: async () => [] }),
			}),
		heldRuns: () => registry.heldRuns(),
		// Late-bound: the brain runtime is built above or below, and is asked only when the inbox is read.
		leadLoginWait: (): { holder: CodexLoginHolder; since: number } | null =>
			brainRuntime.waitingForLogin(),
		codexStuck: () => (opts.codexLane ? codexStuck(opts.mfwHome) : null),
		codexRecordProblem: () =>
			opts.codexLane ? codexRecordProblem(opts.mfwHome) : null,
		codexKills: () => (opts.codexLane ? codexKills(opts.mfwHome) : []),
		authHolds: async () =>
			Object.entries(await providerHolds.activeAll())
				.filter(([key]) => holdAppliesTo(key, ownRef))
				.flatMap(([key, all]) => {
					// A longer hold on the same account does not hide the login's.
					const h = all.find((x) => x.reason === AUTH_HOLD_REASON);
					return h ? [{ key, since: h.since ?? 0, until: h.until }] : [];
				}),
	});
	// Agents write in the project, so a host tool is never taken from it.
	addAgentWritableRoots([root]);
	sessions.dismissInboxItem = (itemId) => inbox.dismiss(itemId);
	const review = new ReviewService({
		handle,
		registry,
		tasks,
		projectRoot: root,
		log: plog,
		mergeQueue,
		maxReviewRounds: reviewPolicy.maxRounds,
		closePicks: (taskId) => brainRuntime.executor.closeEndedPicks(taskId),
	});
	const lifecycle = new LifecycleService({
		handle,
		bus,
		registry,
		tasks,
		projectRoot: root,
		integrationBranch,
		log: plog,
	});
	tasks.closeGuard = lifecycle;
	tasks.mergeGuard = mergeQueue;
	// Once in a project's life: what its existing cards run, for the owner.
	tasks.onBoardRead = async (cards) => {
		try {
			if (!(await board.onIntegrationBranch())) return;
			await captureCardCommands(handle, {
				cards,
				accepted: (await mergeQueue.projectBaseline()) !== null,
				project: (await tasks.savedProjectChecks()).mergeChecks,
			});
		} catch (err) {
			// The next reading of the board tries again.
			plog.warn({ err }, "could not list what the cards run");
		}
	};
	const workspace = new WorkspaceService({ root: root, registry });
	const repoView = new RepoViewService({
		root,
		integrationBranch,
		registry,
		handle,
	});
	const resources = new ResourceService({
		handle,
		bus,
		projectId: ownRef,
		ledger: opts.hostResources,
	});
	const settings = new SettingsService({
		mfwHome: opts.mfwHome,
		project: cfg.name,
		root: root,
		integrationBranch,
		scheduler,
		brain,
		assistance: {
			get value() {
				return { ...assistanceState };
			},
			set(value) {
				Object.assign(assistanceState, value);
			},
		},
		mergeQueue,
		supervisor,
		brainConfig: {
			set(next) {
				liveBrainConfig = next;
			},
		},
		routing: {
			set(next) {
				liveRouting = next;
				scheduler.wake();
			},
		},
		schedulerIntervalMs: opts.schedulerIntervalMs,
		lifecycle: opts.lifecycle,
	});
	const docs = new DocsService({
		repoRoot: root,
		boardDir,
		stateDir: mfwDir,
		taskKey,
		log: plog,
		configured: async () => (await settings.get()).values.docs,
		save: async (next) => {
			await settings.update({ docs: next });
		},
	});
	docsRef.current = docs;

	// Before the board is read: creates the board dirs and the circuit-breaker sentinel.
	await board.ensureTracked();

	// Load before any service can query the shared in-memory index.
	const scan = await tasks.load();
	if (!(await board.onIntegrationBranch())) tasks.boardNotBelieved();
	await tasks.checkTemplates();
	plog.info(
		{
			tasks: scan.loaded,
			adopted: scan.adopted,
			quarantined: scan.quarantined.length,
			versioned: board.isEnabled,
		},
		"board loaded from disk",
	);
	// Before anything is queued, judged or recovered: what the owner decided
	// before it was recorded (`owner-decision.ts`).
	await adoptOwnerDecisions(handle, bus, (taskId) => tasks.pickTask(taskId));

	if (boardYamlUpgraded) {
		await board.commit("mfw: add mfw's task fields to board.yaml");
	}

	// Commit the freshly loaded board now instead of waiting for a transition.
	// Idempotent: nothing staged means no empty commit.
	board.touch();

	try {
		await opts.hostResources.registerProject({
			identity: projectIdentity,
			root: binding.root,
			displayName: cfg.name,
			metadata: {
				integrationBranch,
				canonicalRoot: true,
				// Kept across restarts: a remote run from then is still this project's.
				...(knewBefore ? { preBinding: true } : {}),
			},
		});
	} catch (error) {
		handle.close();
		await releaseLock();
		throw error;
	}
	await resources.syncPools();
	// Before anything is admitted or recovered: what the older ledger rows of
	// this project's own runs hold, they hold in this project's pools.
	if (knewBefore)
		await opts.hostResources.rebindProject({
			from: projectIdentity.id,
			to: ownRef,
			...legacy,
		});
	await admission.reconcile();
	outcomes.start();
	const releaseHostWake = opts.hostResources.subscribe(ownRef, () =>
		scheduler.wake(),
	);

	return {
		name: cfg.name,
		projectId: projectIdentity.id,
		projectRef: ownRef,
		legacyRunIds: legacy.runIds,
		root: root,
		mfwDir,
		boardDir,
		integrationBranch,
		schedulerAutostart: cfg.schedulerAutostart ?? false,
		handle,
		bus,
		log: plog,
		hostResources: opts.hostResources,
		releaseHostWake,
		tasks,
		registry,
		host,
		engine,
		admission,
		mergeQueue,
		supervisor,
		health,
		scheduler,
		brain,
		brainRuntime,
		budgets,
		releaseLock,
		board,
		inbox,
		review,
		lifecycle,
		maintenance,
		sessions,
		lifetime,
		triggers,
		clarify,
		adrs,
		docs,
		workspace,
		repoView,
		resources,
		settings,
		events: {
			since: (seq, limit) => eventsSince(handle.db, seq, limit),
			latestSeq: () => latestSeq(handle.db),
			list: (query) => listEvents(handle.db, query),
		},
	};
}

// Spec prose can be long; cap it so it cannot crowd out the task body. Truncation is marked.
const SPEC_CAP_BYTES = 24 * 1024;

/** Render a task's own `spec.md` as a delimited, capped section. */
function renderSpecSection(taskId: string, body: string): string {
	const text = body.trim();
	if (!text) return "";
	const shown =
		text.length > SPEC_CAP_BYTES
			? `${text.slice(0, SPEC_CAP_BYTES)}\n…(${taskId}'s spec truncated, over the ${SPEC_CAP_BYTES}-byte cap)`
			: text;
	return `\n## Spec\n\n${shown}`;
}

/** The paths a task may edit, and what to do when that is not enough. */
function renderScopeSection(owns: readonly string[]): string {
	if (owns.length === 0) return "";
	return [
		"\n## Scope",
		"Edit only these paths (repository-relative, globs allowed):",
		...owns.map((p) => `- \`${p}\``),
		"Other tasks may be editing the rest of the repository at the same time.",
		"If this task cannot be done inside these paths, stop: write",
		'MFW_REPORT.json with `"status": "blocked"` and name the paths you need in',
		"`issues`.",
	].join("\n");
}

/** Optional per-task fields the planner and importer may set. */
const PROPOSAL_TASK_FIELDS = [
	"Two optional fields per task:",
	'- `owns`: ["repo/relative/path", "src/dir/**"], the paths the task may edit.',
	"  Tasks whose `owns` overlap never run at the same time; omit it when the",
	"  task's footprint is not clear.",
	'- `model_tier`: "light" | "standard" | "strong". Set it only when the task',
	"  clearly needs a stronger model, or is simple enough for a cheaper one.",
].join("\n");

/** The implementation template, when the project has one. */
async function renderTemplateSection(tasks: TaskService): Promise<string> {
	const template = await tasks.templateFor("implementation");
	if (!template) return "";
	return [
		"",
		"## Task body template",
		"Every task `body` must fill in the required sections of this template",
		"(`##` headings; a heading ending in `(optional)` may be left out). Replace",
		"the guidance text; do not copy it.",
		"```markdown",
		template.text.trim(),
		"```",
	].join("\n");
}

/**
 * How a task run ends. Every task-run prompt carries it: a run is one-shot
 * (its session closes about a second after its turn ends), so work left in
 * the background dies unseen, and a question asked in prose is never read as
 * one.
 */
const RUN_RULES = [
	"\n## Ending your turn",
	"Your session ends when your turn ends, and nothing wakes you afterwards.",
	"Never end your turn with a background job, background agent or scheduled",
	"wakeup still running: run commands in the foreground and wait for them.",
	"If you cannot continue without a decision only the operator can make, write",
	'MFW_REPORT.json (at `$MFW_REPORT_PATH`) as `{"status": "question",',
	'"question": "...", "options": ["...", "..."]}` and end your turn. The',
	"answer resumes your work in this same workspace. A question asked only in",
	"your final message is not seen as one.",
].join("\n");

interface ReapedProcess {
	pid: number;
	command: string;
}

/** Background jobs the parent's transcript shows it never saw finish (journaled by `classify`). */
async function backgroundJobsOf(
	registry: RunRegistry,
	runId: string,
): Promise<{ tool: string; summary: string }[]> {
	const step = (await registry.steps(runId)).find(
		(s) => s.step === "classify" && s.status === "done",
	);
	const jobs = (step?.result as { background?: unknown } | undefined)
		?.background;
	if (!Array.isArray(jobs)) return [];
	return jobs.filter(
		(j): j is { tool: string; summary: string } =>
			typeof j === "object" &&
			j !== null &&
			typeof (j as { summary?: unknown }).summary === "string" &&
			typeof (j as { tool?: unknown }).tool === "string",
	);
}

/** What a parent run's `reap_leftovers` step found still running, if anything. */
async function leftoversOf(
	registry: RunRegistry,
	runId: string,
): Promise<ReapedProcess[]> {
	const step = (await registry.steps(runId)).find(
		(s) => s.step === "reap_leftovers" && s.status === "done",
	);
	const processes = (step?.result as { processes?: unknown } | undefined)
		?.processes;
	if (!Array.isArray(processes)) return [];
	return processes.filter(
		(p): p is ReapedProcess =>
			typeof p === "object" &&
			p !== null &&
			typeof (p as ReapedProcess).command === "string",
	);
}

/**
 * The repair brief for a review `fix` verdict (finalize T14f): the reviewer's
 * findings, addressed by file and line. Null when the parent's review did not
 * ask for fixes (a verification repair).
 */
export function reviewFixOf(
	steps: readonly { step: string; status: string; result: unknown }[],
): string | null {
	const critic = steps.find((s) => s.step === "critic" && s.status === "done");
	const r = critic?.result as CriticResult | undefined;
	if (r?.status !== "ok" || r.verdict !== "fix") return null;
	const findings = r.findings ?? [];
	const unmet = (r.criteria ?? []).filter(
		(c) => c.verdict !== "met" || c.evidenceClass === "claimed",
	);
	return [
		`## Review asked for changes (round ${r.round ?? 1})`,
		"Verification passed, but the reviewer found the work not ready to merge.",
		...(findings.length > 0
			? [
					"",
					"### Findings",
					...findings.map(
						(f) =>
							`- [${f.severity}] ${f.file ? `\`${f.file}${f.line ? `:${f.line}` : ""}\`` : "(general)"}: ${f.change}`,
					),
				]
			: []),
		...(unmet.length > 0
			? [
					"",
					"### Acceptance criteria not yet shown to be met",
					...unmet.map(
						(c) => `- ${c.criterion}${c.evidence ? ` (${c.evidence})` : ""}`,
					),
				]
			: []),
		...(r.reason ? ["", "### Reviewer notes", r.reason] : []),
		"",
		"The work so far is in this workspace. Address every blocker and major finding,",
		"and show each criterion is met. Verification and review run again afterwards.",
	].join("\n");
}

/** Prompt construction, kept out of RunEngine so wording is tunable separately from lifecycle. */
export function buildPrompts(
	tasks: TaskService,
	registry: RunRegistry,
	clarify?: {
		get(
			runId: string,
		): Promise<{ items: { question: string; answer: string | null }[] } | null>;
	},
	/** Where the repository keeps its documentation, told to the import survey. */
	docs?: { hint(): Promise<string | null> },
) {
	const describeTask = async (taskId: string): Promise<string> => {
		const t = await tasks.get(taskId);
		if (!t) return `Task ${taskId} (details unavailable).`;
		const criteria = t.criteria
			.map((c) => `- [${c.checked ? "x" : " "}] ${c.text}`)
			.join("\n");
		const taskVerification = t.verification
			? JSON.stringify(t.verification, null, 2)
			: "(none; project merge checks still apply)";
		const project = (await tasks.savedProjectChecks()).mergeChecks;
		const mergeChecks = project
			? JSON.stringify(project, null, 2)
			: "(none configured)";
		const spec = await tasks.getSpec(taskId);
		const feedback = tasks.pendingFeedback(taskId);
		return [
			`# ${t.id}: ${t.title}`,
			"",
			t.body,
			criteria ? `\n## Acceptance Criteria\n${criteria}` : "",
			`\n## Task verification checks\n\`\`\`json\n${taskVerification}\n\`\`\``,
			`\n## Project merge checks\n\`\`\`json\n${mergeChecks}\n\`\`\``,
			renderScopeSection(t.owns),
			renderSpecSection(taskId, spec?.body ?? ""),
			feedback ? `\n${feedback}` : "",
			RUN_RULES,
		].join("\n");
	};

	return {
		task: async (taskId: string) =>
			[
				await describeTask(taskId),
				"",
				"Implement this task in the current workspace. Commit your work.",
				"Project and task verification checks run independently after you finish.",
				"Semantic acceptance is also reviewed against the goal and every criterion;",
				"claiming success is evidence, not the acceptance decision.",
			].join("\n"),

		/**
		 * What a `continue:<runId>` spawn tells the continuing agent. The class the
		 * parent settled in selects the section; the parent's journal supplies the
		 * detail (failed checks, review findings, the answered question, the
		 * commands left running, the merge conflict).
		 */
		continuation: async (taskId: string, parentRunId: string) => {
			const steps = await registry.steps(parentRunId);
			const settled = steps.find(
				(s) => s.step === "settle" && s.status === "done",
			)?.result as { class?: string } | undefined;
			const leftovers = await leftoversOf(registry, parentRunId);
			const background = await backgroundJobsOf(registry, parentRunId);
			// A journal that predates `settle` (or a parent that never reached
			// it) still names what was left running.
			const cls =
				settled?.class ??
				(leftovers.length > 0 || background.length > 0
					? "background_work"
					: null);
			const head = await describeTask(taskId);
			if (cls === "question") {
				const asked = clarify ? await clarify.get(parentRunId) : null;
				const answers = (asked?.items ?? []).filter(
					(i): i is { question: string; answer: string } => i.answer !== null,
				);
				return [
					head,
					"",
					"## The question you asked was answered",
					`A previous run (${parentRunId}) stopped to ask:`,
					...answers.flatMap((a) => [
						"",
						"Question:",
						a.question,
						"",
						"Answer:",
						a.answer,
					]),
					"",
					"Its work is already in this workspace: inspect `git status` and `git log`",
					"before continuing, and do not redo what is done. Continue the task with",
					"this answer.",
				].join("\n");
			}
			if (cls === "merge_parked") {
				const parent = await registry.get(parentRunId);
				return [
					head,
					"",
					"## This task's branch would not merge",
					"mfw tried to merge this task's work into the target branch and could",
					"not, after retrying automatically against the current target several",
					"times:",
					"```",
					parent?.note ?? "(no reason recorded)",
					"```",
					"Resolve it in this workspace: rebase onto the target branch and fix",
					"the conflict (or otherwise make the branch mergeable), keeping the",
					"task's actual work intact. Verification and acceptance run again",
					"afterwards, and a passing result re-enters the merge queue like any",
					"other run; this does not merge anything by itself.",
				].join("\n");
			}
			if (
				cls === "background_work" ||
				cls === "interrupted" ||
				cls === "watchdog_killed"
			) {
				const parent = await registry.get(parentRunId);
				return [
					head,
					"",
					"## Resuming interrupted work",
					leftovers.length > 0 || background.length > 0
						? `A previous run (${parentRunId}) ended its session while commands it started were still running.`
						: `A previous run (${parentRunId}) was ${cls === "watchdog_killed" ? "stopped by a watchdog" : "interrupted"} before finishing.`,
					parent?.workspacePath
						? "Its work is already in this workspace: inspect `git status` and `git log` before continuing, and do not redo what is done."
						: "",
					...(leftovers.length > 0
						? [
								"",
								"## Commands left running",
								"These were still running when that session ended, and mfw stopped them:",
								"```",
								...leftovers.map((p) => p.command),
								"```",
								"Their results were never seen. Nothing wakes an agent after its",
								"session ends: a background job cannot report back to you. Run long",
								"commands in the foreground, wait for them, and finish all of your",
								"work within this session.",
							]
						: []),
					...(background.length > 0
						? [
								"",
								"## Background work that never finished",
								"Your previous turn ended while it was still running these in the",
								"background, so they were killed and you never saw their results:",
								...background.map((j) => `- ${j.tool}: ${j.summary}`),
								"Re-run them in the foreground and wait for each to finish.",
							]
						: []),
				].join("\n");
			}
			const review = reviewFixOf(steps);
			if (review) return [head, "", review].join("\n");
			const verifyStep = steps.find((s) => s.step === "verify");
			if (verifyStep?.result) {
				return [
					head,
					"",
					"## The previous attempt did not pass verification",
					"```json",
					JSON.stringify(verifyStep.result, null, 2),
					"```",
					"Fix exactly what failed. The same checks run again afterwards.",
				].join("\n");
			}
			return [
				head,
				"",
				"## Continuing earlier work",
				`A previous run (${parentRunId}) worked on this task${cls ? ` and settled as ${cls}` : ""}.`,
				"Its work is already in this workspace: inspect `git status` and `git log`",
				"before continuing, and do not redo what is done.",
			].join("\n");
		},

		/**
		 * An import describes a repository, so work may already be done and each
		 * task states its status. `in_progress` is absent on purpose
		 * (see IMPORT_STATUS_ALIASES in finalize/step-runner.ts).
		 */
		import: async () => {
			const docsHint = await docs?.hint();
			return [
				"Survey this repository and write its work as mfw tasks, plus a spec",
				"for each body of work that several tasks share a design for.",
				"Cover what is DONE as well as what is outstanding: this is a census",
				"of the repository, not a wishlist.",
				"",
				"Emit JSON in your final message:",
				'{"tasks": [{"title", "body", "status", "depends_on": [<indexes>],',
				'            "criteria": ["observable outcome", "..."], "verification": {...}}],',
				' "specs":  [{"title", "body", "tasks": [<indexes>]}],',
				' "questions": ["..."]}',
				"",
				'`status` per task is one of: "backlog" (planned), "ready", "blocked",',
				'"review", "done", "archived". Omit it and the task lands in backlog.',
				"A spec is the design a group of tasks is built against: the shared",
				"contract, constraints and decisions. mfw files it as the `spec.md` of a",
				"container task that the listed tasks become children of.",
				"",
				"`depends_on` and a spec's `tasks` refer to tasks by their INDEX in the",
				"`tasks` array above: ids do not exist yet; mfw assigns them. A spec's",
				"`tasks` list is the only place the link is recorded, so a spec with an",
				"empty list covers nothing.",
				"",
				PROPOSAL_TASK_FIELDS,
				await renderTemplateSection(tasks),
				"",
				"Every outstanding task needs explicit semantic acceptance criteria.",
				"Task verification is optional and focused; project merge checks always apply.",
				"Prefer few well-scoped tasks over many vague ones. If something about",
				"this repository is genuinely ambiguous, put it in `questions` rather",
				"than guessing.",
				...(docsHint ? ["", docsHint] : []),
			].join("\n");
		},

		/** `answers` is a previous run's answered clarify set, fed back into the plan prompt. */
		plan: async (
			goal: string,
			answers: { question: string; answer: string }[] = [],
			opts: { autonomous?: boolean } = {},
		) =>
			[
				`Decompose this goal into a dependency-ordered task DAG:\n\n${goal}`,
				answers.length > 0
					? [
							"",
							"## Answers to your earlier questions",
							"A previous planning run asked these; they are now settled: plan",
							"against them and do not ask them again.",
							...answers.map((a) => `\n**${a.question}**\n${a.answer}`),
						].join("\n")
					: "",
				"",
				"Emit JSON in your final message:",
				'{"tasks": [{"title", "body", "depends_on": [<indexes>],',
				'            "criteria": ["observable outcome", "..."], "verification": {...}}],',
				opts.autonomous
					? ' "specs": [{"title", "body", "tasks": [<indexes>]}]}'
					: ' "specs": [{"title", "body", "tasks": [<indexes>]}],',
				opts.autonomous ? "" : ' "questions": ["..."]}',
				"Every task needs explicit semantic acceptance criteria.",
				"Add focused task verification only where it gives evidence beyond the",
				"repository-wide project merge checks.",
				"`specs` is optional: emit one when several of the tasks must agree on a",
				"shared design (a contract, a format, an invariant). mfw files it as the",
				"`spec.md` of a container task those tasks become children of. Indexes in",
				"`depends_on` and in a spec's `tasks` refer to positions in the `tasks`",
				"array; mfw assigns the real ids.",
				PROPOSAL_TASK_FIELDS,
				await renderTemplateSection(tasks),
				opts.autonomous
					? "This task opted out of human review: decide any ambiguity yourself, note the assumption you made in the task body it affects, and emit a complete plan. Do not ask questions: nothing will be waiting to answer them."
					: "If a decision is genuinely ambiguous, ask rather than guess.",
			].join("\n"),
	};
}

/**
 * The identity this folder attaches under. An id the host knows at another path
 * is that project's: a copy (or a move) is not it, and gets nothing of it.
 * Where the host can prove this folder is the newcomer (`isProvenNewcomer`, and
 * it holds a database for the project at the other path), the folder is given
 * an identity of its own, with nothing to ask: a new identity has been granted
 * nothing, and nothing of the other project is read or written. Where it cannot
 * (this folder's history is not one the host made for the other, only an earlier
 * version ever saw the other, or both paths are one folder), attaching is
 * refused and nothing here changes: the other folder may well be the copy.
 *
 * An id only an earlier version attached is nobody's yet. While two folders
 * state it, the one it registered and any configured one, neither is attached.
 * Once the one it registered has given the id up, a folder with a database from
 * that version is the project.
 */
async function claimOwnIdentity(input: {
	mfwDir: string;
	root: string;
	configuredRoot: string;
	otherRoots: readonly string[];
	displayName: string;
	hostResources: HostLedger;
	workloadGrants?: WorkloadSecretGrantStore;
	log: Logger;
}): Promise<{ identity: ProjectIdentity; preBinding: boolean }> {
	const { mfwDir, root, hostResources } = input;
	let identity = await stableProjectIdentity(mfwDir);
	const earlier = await hostResources.unboundRoot(identity.id);
	let released: string | undefined;
	if (earlier !== null) {
		const sharer = await otherFolderStating(identity.id, mfwDir, [
			...input.otherRoots,
			earlier,
		]);
		if (sharer !== null) throw new ProjectIdentitySharedError(sharer);
		if (
			earlier !== root &&
			earlier !== input.configuredRoot &&
			(await hasGivenUp(earlier, identity.id)) &&
			(await holdsEarlierDatabase(mfwDir))
		)
			released = earlier;
	}
	for (let renewed = false; ; renewed = true) {
		// Before anything host-side hears of this project.
		const granted = (
			(await input.workloadGrants?.rootsFor(identity.id)) ?? []
		).find((path) => path !== root);
		const claim =
			granted === undefined
				? await hostResources.claimProject({
						identity,
						root,
						configuredRoot: input.configuredRoot,
						displayName: input.displayName,
						...(released === undefined ? {} : { released }),
					})
				: { knownRoot: granted, preBinding: false };
		const { knownRoot } = claim;
		if (knownRoot === null) return { identity, preBinding: claim.preBinding };
		const established = await hostResources.databaseRecords.databaseRecord(
			projectRefOf(projectBinding(identity.id, knownRoot)),
		);
		// Never on a guess: which of two folders came first here says nothing
		// about which one is the project.
		if (
			renewed ||
			!established ||
			(await isSameFolder(join(knownRoot, ".mfw"), mfwDir)) ||
			!(await isProvenNewcomer(
				mfwDir,
				{ root, projectId: identity.id },
				hostResources.databaseRecords,
			))
		)
			throw new ProjectIdentityTakenError(knownRoot);
		identity = await renewProjectIdentity(mfwDir);
		input.log.warn(
			{ project: input.displayName, knownRoot },
			"this folder carried another project's identity and was given its own",
		);
	}
}

/** The first of `roots` that is another folder than the one of `mfwDir` and states `id`. */
async function otherFolderStating(
	id: string,
	mfwDir: string,
	roots: readonly string[],
): Promise<string | null> {
	for (const path of roots) {
		const other = canonicalRoot(normalizeRoot(path));
		if (await isSameFolder(join(other, ".mfw"), mfwDir)) continue;
		// One that cannot be read states nothing; it gives nothing up either.
		const stated = await readProjectIdentity(join(other, ".mfw")).catch(
			() => null,
		);
		if (stated?.id === id) return other;
	}
	return null;
}

/** Whether the folder at `root` is there and plainly states another id than `id`, or none. */
async function hasGivenUp(root: string, id: string): Promise<boolean> {
	const mfwDir = join(root, ".mfw");
	const folder = await stat(mfwDir).catch(() => null);
	if (!folder?.isDirectory()) return false;
	return readProjectIdentity(mfwDir).then(
		(stated) => stated?.id !== id,
		() => false,
	);
}

/**
 * One daemon per project, enforced by a lifetime kernel lock. Boot clears
 * finalize claims not owned by this boot, so a second process would steal a
 * live peer's claims and double-finalize runs. The flock on the file's inode is
 * ownership; the file itself is persistent metadata.
 */
/**
 * On `globalThis`, not module scope: a bundler that emits this module into two
 * chunks gives each copy its own set and the double-attach check goes blind
 * (this booted two orchestrators in the production bundle).
 */
const LOCKS_KEY = Symbol.for("mfw.heldProjectLocks");
const globalScope = globalThis as Record<symbol, unknown>;
if (!globalScope[LOCKS_KEY]) globalScope[LOCKS_KEY] = new Set<string>();
const heldLocks = globalScope[LOCKS_KEY] as Set<string>;

async function acquireProjectLock(
	mfwDir: string,
	bootId: string,
): Promise<() => Promise<void>> {
	const lockPath = join(mfwDir, "server.lock");
	// In-process conflict (two orchestrators in one server, or a test booting
	// twice): the pid file cannot see this, since the pid is our own.
	if (heldLocks.has(mfwDir)) {
		throw new Error(
			`this process already owns ${mfwDir}; shut the other orchestrator down first`,
		);
	}
	let lock: KernelLock;
	try {
		lock = await acquireKernelLock(lockPath, {
			timeoutMs: 2_000,
			busyMessage:
				`another mfw daemon already owns ${mfwDir}; ` +
				"shut it down before attaching this repository",
			metadata: {
				pid: process.pid,
				bootId,
				project: resolve(mfwDir, ".."),
				acquiredAt: Date.now(),
			},
		});
	} catch (error) {
		if (error instanceof KernelLockError) throw new Error(error.message);
		throw error;
	}
	heldLocks.add(mfwDir);
	let released = false;
	return async () => {
		if (released) return;
		released = true;
		heldLocks.delete(mfwDir);
		await lock.release();
	};
}

export async function boot(opts: BootOptions): Promise<Orchestrator> {
	const bootId = randomUUID();
	const startedAt = Date.now();
	const log = (opts.log ?? rootLogger()).child({ bootId });
	const progress = opts.progress ?? new BootProgress();
	// Before the first await: whoever reads it finds every project listed.
	progress.list(opts.projects.map((project) => project.name));
	const stillEveryMs = opts.stillCheckingEveryMs ?? STILL_CHECKING_EVERY_MS;
	const home = resolve(opts.mfwHome ?? configuredMfwHome());
	declareHostHome(home);
	// Before anything is touched: a production launch may not ask for the scripted chat model without this boot's nonce.
	assertFakeBrainLaunch(process.env, home);
	// Nor may the owner's own codex, which the usage meter runs, be pointed at the agents' login.
	const codexHome = serverCodexHomeProblem(home, process.env, homedir());
	if (codexHome) throw new Error(codexHome);
	// Per-run unix sockets live in a short host-owned directory. Refuse to start
	// where none can exist, rather than fail the first sandboxed run with network.
	ensureSocketRoot(home);
	const kernelBootId =
		opts.kernelBootId === undefined
			? await readKernelBootId()
			: opts.kernelBootId;
	// First, so a second daemon never attaches, migrates, recovers or dispatches.
	const daemonLock = await acquireDaemonLock(home, {
		processBootId: bootId,
		timeoutMs: opts.daemonLockTimeoutMs,
	});
	let hostResources!: HostLedger;
	let resourceStore: ResourceStore | undefined;
	try {
		resourceStore = await openResourceStore(home, {
			processBootId: bootId,
			kernelBootId,
			...(opts.hostNow ? { now: opts.hostNow } : {}),
		});
		const livenessHost = new AgentHost(log);
		const sessions: SessionLiveness = {
			isAlive: (_sessionId, runId) => livenessHost.sessionLiveness(runId),
		};
		const probeRuntime =
			opts.hostProbes?.runtime ?? createProductionHostProbeRuntime();
		const {
			runtime: _runtime,
			adapters: injectedAdapters,
			...observationOptions
		} = opts.hostProbes ?? {};
		const now = opts.hostNow ?? Date.now;
		const pluginHost = builtinPluginHost(log.child({ svc: "resources" }), now);
		const coordinator = new ResourceCoordinator(resourceStore, {
			host: pluginHost,
			liveness:
				opts.hostLiveness ??
				new SystemLeaseLiveness({ kernelBootId, sessions }),
			...(opts.hostLeaseMs ? { leaseMs: opts.hostLeaseMs } : {}),
		});
		hostResources = new HostLedger({
			store: resourceStore,
			coordinator,
			host: pluginHost,
			observations: {
				...observationOptions,
				adapters:
					injectedAdapters ??
					createDefaultHostProbeAdapters({
						runtime: probeRuntime,
						processBootId: bootId,
						kernelBootId,
						freshnessMs: Math.max(
							1_000,
							(observationOptions.pollIntervalMs ?? 5_000) * 3,
						),
					}),
				clock: observationOptions.clock ?? probeRuntime.clock,
				timer: observationOptions.timer ?? probeRuntime.timer,
				log: observationOptions.log ?? log.child({ svc: "host-observation" }),
			},
		});
		await hostResources.load();
		if (opts.autostart !== false) await hostResources.observations.start();
		await hostResources.reconcile("startup");
	} catch (error) {
		if (hostResources) await hostResources.shutdown().catch(() => {});
		else resourceStore?.close();
		await daemonLock.release();
		throw error;
	}
	const projects = new Map<string, ProjectServices>();
	// One serialization domain per project name: attach, detach and settings calls.
	// A generation token is a tombstone; after detach, stale services cannot read, write or apply settings.
	const lifecycleTails = new Map<string, Promise<void>>();
	const projectGenerations = new Map<string, symbol>();
	const serializeProjectLifecycle = <T>(
		name: string,
		operation: () => Promise<T>,
	): Promise<T> => {
		const preceding = lifecycleTails.get(name) ?? Promise.resolve();
		const result = preceding.catch(() => {}).then(operation);
		const tail = result.then(
			() => {},
			() => {},
		);
		lifecycleTails.set(name, tail);
		void tail.finally(() => {
			if (lifecycleTails.get(name) === tail) lifecycleTails.delete(name);
		});
		return result;
	};
	const settingsLifecycle = (
		name: string,
		generation: symbol,
	): SettingsLifecycle => ({
		run: (operation) =>
			serializeProjectLifecycle(name, async () => {
				if (projectGenerations.get(name) !== generation) {
					throw new Error(`project '${name}' is detached`);
				}
				return operation();
			}),
	});
	const credentialStore = CredentialStore.at(home);
	const workloadGrants = WorkloadSecretGrantStore.at(home);
	const hosts = new HostService({
		registry: HostRegistry.at(home),
		ledger: hostResources,
		log: log.child({ svc: "ssh-hosts" }),
		...(opts.sshTransport ? { transport: opts.sshTransport } : {}),
	});
	const codexLane = new CodexLane({ ledger: hostResources, mfwHome: home });
	const openrouter = new OpenRouterAccountService({
		client:
			opts.openrouterClient ??
			new OpenRouterClient({
				credentials: openRouterCredentialSource(credentialStore),
			}),
		managementClient:
			opts.openrouterManagementClient ??
			new OpenRouterClient({
				credentials: openRouterCredentialSource(
					credentialStore,
					OPENROUTER_MANAGEMENT_CREDENTIAL_ID,
				),
			}),
		log: log.child({ svc: "openrouter-account" }),
	});
	const usageOn =
		usageEnabled(opts.usage) &&
		(opts.usage?.enabled === true ||
			opts.usage?.probes !== undefined ||
			process.env.NODE_ENV !== "test");
	const claudeRateLimits = new RateLimitObserver();
	const usage = new UsageMonitor({
		probes: usageOn
			? defaultUsageProbes({ ...opts.usage, claudeObserver: claudeRateLimits })
			: [],
		holds: hostResources.providerHolds,
		log: log.child({ svc: "usage" }),
	});
	// Keyed by stable run-ownership identity, not the editable project name.
	const runpodProjectPolicies = new Map<
		string,
		RunPodProjectPolicy | undefined
	>();
	const configuredRunpodOwners = new Map<string, { projectName: string }>();
	const unavailableConfiguredProjects = new Set(
		opts.projects.map((project) => project.name),
	);
	const budgetWindows = new BudgetWindows(hostResources.coordinator.store);
	const runpodClient =
		opts.runpodClient ??
		new RunPodClient({
			credentials: runPodCredentialSource(credentialStore),
		});
	const runpodCore = new RunPodCoreBridge({
		coordinator: hostResources.coordinator,
		client: runpodClient,
		policy: opts.runpod ?? { enabled: false },
		now: () => Date.now(),
	});
	/**
	 * The runs each project recorded under its bare id before bindings
	 * (`legacy-runs.ts`). Kept after a detach, so what that detach left behind
	 * can still be cleaned up.
	 */
	const legacyOwners = new Map<string, ReadonlySet<string>>();
	const legacyOwner = (owner: { projectId: string; runId: string }) =>
		legacyOwners.get(owner.projectId)?.has(owner.runId) === true;
	const rememberLegacyRuns = (id: string, runIds: ReadonlySet<string>) =>
		legacyOwners.set(id, runIds);
	const runpod = new RunPodAccountService({
		mfwHome: home,
		policy: opts.runpod ?? { enabled: false },
		client: runpodClient,
		core: runpodCore,
		log: log.child({ svc: "runpod-account" }),
		projectPolicy: (projectId) =>
			runpodProjectPolicies.get(projectId) ??
			runpodProjectPolicies.get(
				[...projects.values()].find(
					(p) => p.projectId === projectId && p.legacyRunIds.size > 0,
				)?.projectRef ?? "",
			),
		// An owner is a binding, or a run an attached project records from
		// before bindings. Anything else is nobody's here.
		isBoundOwner: (owner) =>
			isProjectRef(owner.projectId) || legacyOwner(owner),
		resolveOwner: async (owner, leaseRef, projectNameHint) => {
			const project = [...projects.values()].find(
				(candidate) =>
					candidate.projectRef === owner.project ||
					(candidate.projectId === owner.project &&
						candidate.legacyRunIds.has(owner.run)),
			);
			if (!project) {
				const configured = configuredRunpodOwners.get(owner.project);
				// Accepted joins: the project id from its .mfw identity, or the name on
				// the machine-wide lease. Never guess an owner from an arbitrary entry.
				const unavailableName =
					configured?.projectName ??
					(projectNameHint !== undefined &&
					unavailableConfiguredProjects.has(projectNameHint)
						? projectNameHint
						: undefined);
				if (unavailableName) {
					return {
						state: "unavailable",
						projectName: unavailableName,
						reason: "project_unavailable",
					};
				}
				// Ours, but possibly just unavailable rather than detached: keep it, close remote dispatch.
				return {
					state: "unavailable",
					projectName:
						`unresolved identity ${owner.project} ` +
						"(attach the matching project or inspect it in the provider console)",
					reason: "project_unavailable",
				};
			}
			let run: Awaited<ReturnType<typeof project.registry.get>>;
			try {
				run = await project.registry.get(owner.run);
			} catch {
				// "Could not read" is not "no such run": nothing is deleted on it.
				return {
					state: "unavailable",
					projectName: project.name,
					reason: "records_unreadable",
				};
			}
			if (!run) {
				return {
					state: "unrecoverable",
					projectName: project.name,
					reason: "run_missing",
				};
			}
			// Asked first, and of a Pod with no lease too: whether what this run
			// left may be only on the Pod. Of a run that waits for the owner that
			// cannot be told (its folder may not even be this repository's), so it
			// is taken to hold one.
			const thisPod =
				run.executionTarget === "runpod" &&
				(leaseRef === null || run.targetLeaseRef === leaseRef);
			if (thisPod && (await project.engine.waitsForOwner(run))) {
				return {
					state: "holding",
					projectName: project.name,
					reason: "waits_for_owner",
				};
			}
			const holdsResult =
				thisPod &&
				(run.foreignFolder === true ||
					(await remoteResultUnrecorded(run, project.registry.runDir(run.id))));
			const holding = {
				state: "holding",
				projectName: project.name,
				reason: "result_not_recorded",
			} as const;
			if (
				run.executionTarget !== "runpod" ||
				run.targetProjectId !== owner.project ||
				run.targetLeaseRef !== leaseRef ||
				run.taskId !== owner.task ||
				run.attempt !== owner.attempt ||
				executionOwnerKey(owner.project, run.id, run.attempt) !== owner.owner
			) {
				if (holdsResult) return holding;
				return {
					state: "unrecoverable",
					projectName: project.name,
					reason: "identity_mismatch",
				};
			}
			// Every state says it, so that no state is one in which it is not known.
			if (run.state === "starting" || run.state === "running") {
				return { state: "active", projectName: project.name, holdsResult };
			}
			if (run.state === "ended" || run.state === "finalizing") {
				return {
					state: "ended",
					projectName: project.name,
					holdsResult,
					resumeFinalization: () => project.supervisor.wake(),
				};
			}
			if (holdsResult) return holding;
			return {
				state: "unrecoverable",
				projectName: project.name,
				reason: "terminal",
			};
		},
	});
	/**
	 * What one desk is told of the records no desk owns: those that touch it,
	 * and, on one desk only, those that touch no attached desk at all, so that
	 * nothing goes unsaid.
	 */
	const hostShare: NonNullable<
		Parameters<typeof attachProject>[3]["hostShare"]
	> = (desk) => {
		const attached = () => [...projects.values()];
		const first = () =>
			attached()
				.map((p) => p.projectRef)
				.sort()[0];
		const mine = <T>(
			item: T,
			touches: (
				d: { ref: string; projectId: string; name: string },
				item: T,
			) => boolean,
		) =>
			touches(desk, item) ||
			(desk.ref === first() &&
				!attached().some((p) =>
					touches(
						{ ref: p.projectRef, projectId: p.projectId, name: p.name },
						item,
					),
				));
		return {
			projects: () =>
				attached().map((p) => ({ projectId: p.projectId, root: p.root })),
			leases: hostResources
				.unboundLeases()
				.filter((lease) =>
					mine(
						lease,
						(d, l) =>
							l.projectId === d.projectId ||
							hostResources.hasSemaphore(d.ref, l.semaphores),
					),
				),
			unownedPods: async () =>
				(await runpod.unboundPods())
					.filter((pod) => mine(pod, (d, p) => p.project === d.projectId))
					// No command: no attached project made these.
					.map((pod) => ({ podId: pod.podId })),
			deletedPods: async () =>
				(await runpod.deletions(Date.now() - POD_DELETION_SHOWN_MS)).filter(
					(pod) =>
						mine(
							pod,
							(d, p) => p.projectId === d.ref || p.projectId === d.projectId,
						),
				),
			heldPods: async () =>
				(await runpod.heldPods()).filter((pod) =>
					mine(
						pod,
						(d, p) => p.projectId === d.ref || p.projectId === d.projectId,
					),
				),
			capProblem: () => (desk.ref === first() ? runpod.capNotEnforced() : null),
			lockTrouble: () => (desk.ref === first() ? runpod.lockTrouble() : null),
			unrentedPods: () => runpod.unrentedListed(),
			lostTokens: async () =>
				(await nameOnlyTokens(home)).filter((token) =>
					mine(token, (d, t) => deskNameKey(t.project) === deskNameKey(d.name)),
				),
		};
	};
	// One per machine, created before attach so every scheduler shares the same getter.
	const globalDispatch = GlobalDispatch.from(
		{ dispatchPaused: opts.dispatchPaused },
		STOPPED_EVERYWHERE,
		home,
	);

	// Why each configured project that failed to open did, for the owner to see.
	const unopened = new Map<string, DeskNotice[]>();
	const refusals = new RefusalLedger();
	/** Configured desks refused over their identity: the owner's to settle, and told to them. */
	const identityRefusals = new Map<string, IdentityRefusal>();

	for (const [index, cfg] of opts.projects.entries()) {
		let configuredProjectId: string | null = null;
		const generation = Symbol(cfg.name);
		const check = progress.check(index);
		const checked = sayStillAtIt(
			log,
			stillEveryMs,
			{ project: cfg.name },
			"attaching: still being checked",
		);
		try {
			// Refuse duplicates: overwriting would orphan the first service with its lock, DB and loops.
			if (projects.has(cfg.name)) {
				throw new Error(
					`duplicate project name '${cfg.name}' in config.json: ` +
						"the second entry is ignored; give it a different name",
				);
			}
			const svc = await attachProject(cfg, log, bootId, {
				schedulerIntervalMs: opts.schedulerIntervalMs,
				maintenanceEveryNPasses: opts.maintenanceEveryNPasses,
				globalPaused: globalDispatch.gate,
				hostResources,
				budgetWindows,
				runpodCore,
				mfwHome: home,
				sandboxPreflight: opts.sandboxPreflight,
				reviewerSteps: opts.reviewerSteps,
				afterAdmissionTransition: opts.afterAdmissionTransition,
				runpod,
				hosts,
				codexLane,
				sshTransport: opts.sshTransport,
				credentials: credentialStore,
				workloadGrants,
				otherRoots: opts.projects.map((p) => p.root),
				lifecycle: settingsLifecycle(cfg.name, generation),
				ledgers: () =>
					[...projects.values()].map((p) => ({
						handle: p.handle,
						ref: p.projectRef,
					})),
				ownedElsewhere: async (runId) => {
					for (const [other, svc] of projects) {
						if (other !== cfg.name && (await svc.registry.get(runId)))
							return true;
					}
					return false;
				},
				usage: () => usage.snapshot(),
				claudeRateLimits,
				hostShare,
				onLegacyRuns: rememberLegacyRuns,
				onRepositoryChecked: check.repositoryChecked,
				onProjectIdentity: (_identity, ref) => {
					configuredProjectId = ref;
					configuredRunpodOwners.set(ref, { projectName: cfg.name });
				},
			});
			runpodProjectPolicies.set(svc.projectRef, cfg.runpod);
			await runpod.markProjectReattached(svc.projectRef, cfg.name);
			unavailableConfiguredProjects.delete(cfg.name);
			projectGenerations.set(cfg.name, generation);
			projects.set(cfg.name, svc);
			check.passed();
		} catch (e) {
			// Fail loudly: never run on a half-migrated schema or a missing repo.
			log.error({ err: e, project: cfg.name }, "project attach FAILED");
			const notice = unopenedNotice(cfg.name, e);
			unopened.set(cfg.name, [...(unopened.get(cfg.name) ?? []), notice]);
			check.failed(notice);
			if (e instanceof ProjectIdentityTakenError)
				identityRefusals.set(cfg.name, {
					project: cfg.name,
					folder: e.knownRoot,
					shared: e.shared,
				});
			if (configuredProjectId) {
				runpod.gate.close(
					`RunPod owner project '${cfg.name}' is configured but unavailable`,
				);
			}
		} finally {
			checked();
		}
	}
	progress.finishing();
	const finished = sayStillAtIt(
		log,
		stillEveryMs,
		{},
		"starting: still recovering what was in flight",
	);

	/** Reconcile and start the loops for one freshly-attached project. */
	const spinUp = async (svc: ProjectServices): Promise<void> => {
		await eachIsolated(
			[
				() => svc.supervisor.reconcile(),
				// What a crash left half done in the brain's outbox: adopt the spawns
				// whose runs exist, replay the other effects.
				() => svc.brainRuntime.executor.recover(),
				// Calls held by an earlier version show what they would run.
				() => svc.brainRuntime.actions.listHeldCommands(),
				() => svc.brainRuntime.chat.recover(),
				() => svc.brain.reconcileOrphans(),
			],
			(step) => step(),
			svc.log,
			"boot reconciliation failed",
		);
		// On its own: what landed is recorded, and its task closed, before anyone
		// can act on it, whatever else failed to recover.
		try {
			await svc.mergeQueue.resetInFlight();
		} catch (e) {
			svc.log.error({ err: e }, "merge queue recovery failed");
		}

		if (opts.autostart !== false) {
			svc.supervisor.start(opts.supervisorIntervalMs);
			if (svc.schedulerAutostart) {
				svc.scheduler.start(opts.schedulerIntervalMs);
			} else {
				svc.log.info(
					"scheduler not started (schedulerAutostart is off), runs are still supervised",
				);
			}
		}
	};

	/** Throws while a run's result is still only on its RunPod Pod. */
	const refuseHeldPods = async (svc: ProjectServices): Promise<void> => {
		for (const run of await svc.registry.list()) {
			if (run.executionTarget !== "runpod" || run.targetAbsenceConfirmedAt) {
				continue;
			}
			if (
				!run.foreignFolder &&
				!(await remoteResultUnrecorded(run, svc.registry.runDir(run.id)))
			) {
				continue;
			}
			await refuseWhilePod(svc.name, run.targetLeaseRef);
		}
	};

	/**
	 * With no Pod there is nothing to lose by detaching. That has to be shown:
	 * no recorded lease, or a listing that cannot be had, shows nothing, so it
	 * refuses.
	 */
	const refuseWhilePod = async (
		name: string,
		leaseRef: string | null,
	): Promise<void> => {
		if (leaseRef) {
			// What the project says is recorded first, so that one listing without
			// the Pod concludes nothing about it either (`leaseHasNoPod`).
			await runpod.holdResult(leaseRef).catch(() => {});
			if (await runpod.leaseHasNoPod(leaseRef).catch(() => false)) return;
		}
		// What to do, if anything, is what is true of the Pod now.
		const verdict = leaseRef
			? await runpod.heldVerdictOf(leaseRef).catch(() => null)
			: null;
		throw new Error(
			`not detached: a run of '${name}' has a result that is, as far as mfw knows, still only on its RunPod Pod, and with the project detached mfw could not bring it back. ${heldDetachAdvice(verdict)} mfw takes a Pod as gone once RunPod has not listed it for 10 minutes.`,
		);
	};

	/** Stop everything this project owns, in the order shutdown uses. */
	const windDown = async (
		svc: ProjectServices,
		mode: "handoff" | "detach" = "handoff",
	): Promise<void> => {
		const failures: unknown[] = [];
		const attempt = async (operation: () => unknown | Promise<unknown>) => {
			try {
				await operation();
			} catch (error) {
				failures.push(error);
			}
		};
		await attempt(() => svc.scheduler.stop());
		await attempt(() => svc.supervisor.stop());
		await attempt(() => svc.brainRuntime.chat.stop());
		if (mode === "detach") {
			// Detach must not leave provider spend behind. Ambiguous cleanup stays in the global journal for retry.
			await attempt(() => svc.engine.drainExecutionTargets("project_detach"));
		}
		await attempt(() => svc.board.flush());
		await attempt(() => svc.releaseHostWake());
		await attempt(() => hostResources.detachProject(svc.projectId));
		await attempt(() => svc.handle.close());
		await attempt(() => svc.releaseLock());
		if (failures.length > 0) {
			throw new AggregateError(
				failures,
				`failed to fully stop project '${svc.name}'`,
			);
		}
	};

	// Attach may make project/run metadata reachable again: reconcile before any scheduler starts.
	try {
		// Provider inventory precedes any remote dispatch; a failure closes only the RunPod gate.
		// Provider cleanup is machine safety and runs even when autostart is off.
		await runpodCore.start();
		await hostResources.coordinator.registerPlugin(
			new OpenRouterResource({
				client: openRouterPoolClient(() => openrouter.readModel()),
			}),
			{ maxObservationAgeMs: null },
		);
		await Promise.all([
			runpod.start(),
			// Both read files the owner edits by hand. A mistake in one is said on
			// the desks (`broken-host-files.ts`); it never stops the server.
			openrouter.start().catch((err) => {
				log.warn({ err }, "OpenRouter startup failed");
			}),
		]);
		// Not awaited: a slow `codex` spawn must not delay boot.
		if (opts.autostart !== false && usageOn) void usage.start();
		await hosts.syncSlots().catch((err) => {
			log.warn({ err }, "SSH hosts could not be read");
		});
		if (opts.autostart !== false) hosts.start();
		await hostResources.reconcile("project_attached");
		for (const svc of projects.values()) await spinUp(svc);
	} catch (error) {
		const failures: unknown[] = [error];
		await runpod.quiesce().catch((cleanupError) => failures.push(cleanupError));
		for (const svc of projects.values()) {
			await windDown(svc).catch((cleanupError) => failures.push(cleanupError));
		}
		await hostResources
			.shutdown()
			.catch((cleanupError) => failures.push(cleanupError));
		await runpod.stop().catch((cleanupError) => failures.push(cleanupError));
		await hosts.stop().catch((cleanupError) => failures.push(cleanupError));
		openrouter.stop();
		usage.stop();
		await daemonLock
			.release()
			.catch((cleanupError) => failures.push(cleanupError));
		refusals.close();
		throw new AggregateError(failures, "server boot failed");
	} finally {
		finished();
	}

	log.info({ projects: [...projects.keys()] }, "orchestrator ready");
	let shutDown = false;

	return {
		bootId,
		startedAt,
		mfwHome: home,
		projects,
		log,
		providerHolds: hostResources.providerHolds,
		// Process-global, not per project: one credentials file for the machine.
		providers: new ProviderSettings(credentialStore, {
			runpod,
			openrouter,
			openrouterManagement: {
				setCredential: (mutate) => openrouter.setManagementCredential(mutate),
				removeCredential: (mutate) =>
					openrouter.removeManagementCredential(mutate),
			},
		}),
		runpod,
		openrouter,
		usage,
		globalDispatch,
		hostResources,
		hosts,
		get(name) {
			const svc = projects.get(name);
			if (!svc) throw new Error(`unknown project '${name}'`);
			return svc;
		},
		list: () => [...projects.values()],
		notices: () => [
			...[...unopened.values()].flat(),
			...[...projects.values()].flatMap((svc) =>
				refusals.notices(svc.name, [svc.root, svc.boardDir]),
			),
		],
		refusedIdentities: () => [...identityRefusals.values()],

		/** Attach at runtime: validate, attach, then persist, so a failed attach never leaves a config.json entry that fails every boot. */
		async attach(cfg) {
			const name = cfg.name.trim();
			if (!name) throw new Error("a project needs a name");
			return serializeProjectLifecycle(name, async () => {
				if (projects.has(name)) {
					throw new Error(`project '${name}' is already attached`);
				}
				const generation = Symbol(name);
				const root = normalizeRoot(cfg.root);
				const assertConfigAvailable = (
					existing: Awaited<ReturnType<typeof loadConfig>>,
				) => {
					// Check against persisted config, not only attached projects: one whose
					// attach failed this boot is still in config.json, and reusing its name
					// would write a second entry that later shadows and orphans the first.
					if (existing.projects.some((p) => p.name === name)) {
						throw new Error(
							`project '${name}' is already in config.json (it is not attached: ` +
								"fix or remove that entry before reusing the name)",
						);
					}
					if (existing.projects.some((p) => normalizeRoot(p.root) === root)) {
						throw new Error(`${root} is already registered under another name`);
					}
				};
				const configured = await loadConfig(home);
				assertConfigAvailable(configured);
				// `template` only shapes a new board.yaml; it is not project config.
				const { template, ...stored } = cfg;
				if (template && !getBoardTemplate(template)) {
					throw new Error(`unknown board template '${template}'`);
				}
				assertAppearance(stored);
				const entry: ProjectConfig = { ...stored, name, root };
				const svc = await attachProject(
					template ? { ...entry, template } : entry,
					log,
					bootId,
					{
						schedulerIntervalMs: opts.schedulerIntervalMs,
						maintenanceEveryNPasses: opts.maintenanceEveryNPasses,
						globalPaused: globalDispatch.gate,
						hostResources,
						budgetWindows,
						runpodCore,
						mfwHome: home,
						sandboxPreflight: opts.sandboxPreflight,
						reviewerSteps: opts.reviewerSteps,
						afterAdmissionTransition: opts.afterAdmissionTransition,
						runpod,
						hosts,
						codexLane,
						sshTransport: opts.sshTransport,
						credentials: credentialStore,
						workloadGrants,
						otherRoots: configured.projects.map((p) => p.root),
						lifecycle: settingsLifecycle(name, generation),
						ledgers: () =>
							[...projects.values()].map((p) => ({
								handle: p.handle,
								ref: p.projectRef,
							})),
						ownedElsewhere: async (runId) => {
							for (const [other, svc] of projects) {
								if (other !== name && (await svc.registry.get(runId)))
									return true;
							}
							return false;
						},
						usage: () => usage.snapshot(),
						claudeRateLimits,
						hostShare,
						onLegacyRuns: rememberLegacyRuns,
						onProjectIdentity: (_identity, ref) => {
							configuredRunpodOwners.set(ref, { projectName: name });
						},
					},
				);
				try {
					await hostResources.reconcile("project_attached");
				} catch (error) {
					await windDown(svc).catch((cleanupError) => {
						log.error(
							{ err: cleanupError, project: name },
							"runtime attach cleanup failed",
						);
					});
					configuredRunpodOwners.delete(svc.projectRef);
					throw error;
				}
				try {
					await mutateConfig(home, (config) => {
						// Re-check inside the transaction; another attach may have committed meanwhile.
						assertConfigAvailable(config);
						config.projects.push(entry);
					});
				} catch (e) {
					// An unpersisted attach would vanish on restart; back it out.
					log.error(
						{ err: e, project: name },
						"could not persist the new project",
					);
					projects.delete(name);
					runpodProjectPolicies.delete(svc.projectRef);
					configuredRunpodOwners.delete(svc.projectRef);
					unavailableConfiguredProjects.delete(name);
					await windDown(svc).catch((cleanupError) => {
						log.error(
							{ err: cleanupError, project: name },
							"failed to clean up project after config persistence failure",
						);
					});
					throw e;
				}
				runpodProjectPolicies.set(svc.projectRef, entry.runpod);
				await runpod.markProjectReattached(svc.projectRef, name);
				unavailableConfiguredProjects.delete(name);
				identityRefusals.delete(name);
				projectGenerations.set(name, generation);
				projects.set(name, svc);
				if (runpod.policy.enabled) {
					await runpod.reconcile("project-attached").catch((error) => {
						log.warn(
							{ code: error instanceof Error ? error.name : "unknown" },
							"RunPod reconciliation after project attach kept remote dispatch closed",
						);
					});
				}
				await spinUp(svc);
				log.info({ project: name, root }, "project attached");
				return svc;
			});
		},

		/**
		 * Detach: removes only mfw's own state (loops, DB handle, lock, config
		 * entry). `tasks/`, `adrs/` and history stay, so re-attaching
		 * restores the project. windDown may add a final board commit.
		 */
		async detach(name) {
			return serializeProjectLifecycle(name, async () => {
				const svc = projects.get(name);
				// The mark below has RunPod delete the project's Pods.
				if (svc) await refuseHeldPods(svc);
				const detachedProjectIds = svc
					? [
							svc.projectRef,
							// What it recorded before bindings is detached with it. Pods
							// under that id that it does not record stay nobody's.
							...(svc.legacyRunIds.size > 0 ? [svc.projectId] : []),
						]
					: [...configuredRunpodOwners]
							.filter(([, owner]) => owner.projectName === name)
							.map(([projectId]) => projectId);
				// What the account itself records, which needs no attached project:
				// one that failed to attach is checked too.
				for (const leaseRef of await runpod.heldLeases(
					new Set(detachedProjectIds),
					name,
				)) {
					await refuseWhilePod(name, leaseRef);
				}
				for (const projectId of detachedProjectIds) {
					await runpod.markProjectDetached(projectId, name);
				}
				// Persist first: if config.json cannot be replaced, nothing is detached.
				let configRemoved: boolean;
				try {
					configRemoved = await mutateConfig(home, (config) => {
						const before = config.projects.length;
						config.projects = config.projects.filter((p) => p.name !== name);
						const removed = config.projects.length < before;
						if (!svc && !removed) throw new Error(`unknown project '${name}'`);
						return removed;
					});
				} catch (error) {
					// Detach did not happen: undo the detached marks.
					for (const projectId of detachedProjectIds) {
						await runpod.markProjectReattached(projectId, name).catch(() => {});
					}
					throw error;
				}
				const root = svc?.root ?? "";

				// In-memory transition right after the config commit, before fallible
				// cleanup, so a partial windDown cannot leave a config-less service reachable.
				projects.delete(name);
				unopened.delete(name);
				projectGenerations.delete(name);
				unavailableConfiguredProjects.delete(name);
				identityRefusals.delete(name);
				if (svc) {
					runpodProjectPolicies.delete(svc.projectRef);
					configuredRunpodOwners.delete(svc.projectRef);
				} else if (configRemoved) {
					for (const [projectId, owner] of configuredRunpodOwners) {
						if (owner.projectName === name) {
							configuredRunpodOwners.delete(projectId);
							runpodProjectPolicies.delete(projectId);
						}
					}
				}

				const failures: unknown[] = [];
				if (svc) {
					await windDown(svc, "detach").catch((error) => failures.push(error));
				}
				if (runpod.policy.enabled) {
					await runpod.reconcile("project-detached").catch((error) => {
						failures.push(error);
						log.warn(
							{ code: error instanceof Error ? error.name : "unknown" },
							"RunPod reconciliation after project detach remains pending",
						);
					});
				}

				log.info({ project: name, configRemoved }, "project detached");
				if (failures.length > 0) {
					throw new AggregateError(
						failures,
						`project '${name}' detached with cleanup errors`,
					);
				}
				return { name, root, configRemoved };
			});
		},

		async shutdown() {
			if (shutDown) return;
			shutDown = true;
			refusals.close();
			const failures: unknown[] = [];
			try {
				// No RunPod pass may read a project database while it closes.
				await runpod.quiesce().catch((error) => failures.push(error));
				for (const svc of projects.values()) {
					await windDown(svc).catch((error) => failures.push(error));
				}
				projects.clear();
				projectGenerations.clear();
				// The brain socket is per home: no turn can use it once projects are down.
				await brainSocketFor(home)
					.stop()
					.catch((error) => failures.push(error));
				await runpod.stop().catch((error) => failures.push(error));
				await hosts.stop().catch((error) => failures.push(error));
				openrouter.stop();
				usage.stop();
			} finally {
				await hostResources.shutdown().catch((error) => failures.push(error));
				await daemonLock.release().catch((error) => failures.push(error));
			}
			if (failures.length > 0)
				throw new AggregateError(failures, "orchestrator shutdown failed");
			log.info("orchestrator shut down");
		},
	};
}

/**
 * The board folder must already exist; it is not required to be a git
 * repository. One git would take a refused repository from is refused here.
 */
async function assertBoardRoot(
	rawBoardRoot: string,
	rawRoot: string,
	log: Logger,
): Promise<void> {
	const boardRoot = normalizeRoot(rawBoardRoot);
	try {
		const st = await stat(boardRoot);
		if (!st.isDirectory()) throw new Error("not a directory");
	} catch {
		throw new Error(
			`board folder ${boardRoot} does not exist or is not a directory; create it first or leave the board in the repository`,
		);
	}
	if (boardRoot === normalizeRoot(rawRoot)) return; // same as the repo: the default layout
	await assertUsableRepository(boardRoot, log);
}

/**
 * Throws what the audit of `folder` refuses, in the refusal's own words. Asked
 * at attach, so the large-file and annex stores are looked through too.
 */
async function assertUsableRepository(
	folder: string,
	log: Logger,
): Promise<void> {
	const refused = await repoConfigRefusal(folder, {
		stores: true,
		queued: () =>
			log.info(
				{ root: folder },
				"attaching: waiting for another look through large-file stores to end",
			),
	});
	if (refused) throw refused.error ?? new Error(refused.message);
}

/** A project must be a git repository (workspaces, merge queue, tracked board). Checked before anything is written. */
async function assertGitRepo(rawRoot: string, log: Logger): Promise<void> {
	// Normalize so a trailing slash from a hand-edited config does not fail the toplevel comparison.
	const root = normalizeRoot(rawRoot);
	try {
		const st = await stat(root);
		if (!st.isDirectory()) throw new Error("not a directory");
	} catch {
		throw new Error(`${root} does not exist or is not a directory`);
	}
	// First: a refused repository is one, and saying it is none would be wrong.
	await assertUsableRepository(root, log);
	const inside = await git(["rev-parse", "--is-inside-work-tree"], root);
	// 127 = `runProc` could not spawn git at all (no git on PATH, or no Bun.spawn
	// under a Node `vite dev` server); don't misreport it as "not a git repository".
	if (inside.exitCode === 127) {
		throw new Error(
			`could not run git while attaching ${root}: ${inside.stderr || "git could not be spawned"}`,
		);
	}
	if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
		throw new Error(`${root} is not a git repository`);
	}
	const top = await git(["rev-parse", "--show-toplevel"], root);
	if (top.exitCode === 0 && normalizeRoot(top.stdout.trim()) !== root) {
		throw new Error(
			`${root} is inside a git repository but is not its root (${top.stdout.trim()})`,
		);
	}
}
