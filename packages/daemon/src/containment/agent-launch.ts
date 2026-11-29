/**
 * The one path by which an agent CLI starts in a sandbox (design "Bridge on the
 * host", "Probe barrier"):
 *
 *   profile -> compile -> probe -> attestation row -> gate -> launchSandbox
 *
 * Every step refuses with a fix, and nothing falls back to a weaker sandbox.
 * The scope is never chosen here, so `launchSandbox` applies its systemd
 * default, and an attestation made without that scope cannot pass the gate.
 *
 * The authorization is an in-process token, so this runs in the process that
 * spawns the child: `agent-launch-main.ts`, which drivers and bridges execute
 * in place of the agent CLI.
 */

import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ProjectDb } from "@mfw/db/client";
import { launchArgvProblem } from "@mfw/plugin-api/harness-launch";
import { builtinHarnessRegistry } from "@mfw/plugin-api/harness-registry";
import { z } from "zod";
import {
	installWipHelper,
	wipSnapshotArgv,
	wipSupervisorArgv,
} from "../run-workspace/wip-helper-install.ts";
import { HOST_BUN_FLAGS } from "./agent-launch-argv.ts";
import {
	AgentProfileError,
	agentToolCandidates,
	autonomyFlags,
	buildRunProfile,
	cloneLayout,
	declaredAgentBinaries,
	findLaunchSecret,
	findWritableBindParent,
} from "./agent-profile.ts";
import { authorizeAutonomousLaunch } from "./attestation-gate.ts";
import { releaseCodexClaim } from "./codex-checkout.ts";
import {
	type CompileHost,
	compileBwrap,
	SANDBOX_PATHS,
} from "./compile-bwrap.ts";
import {
	type DevEnvCapture,
	devEnvBindRoot,
	devEnvSection,
	loadDevEnv,
} from "./dev-env-cached.ts";
import { harnessFleetEnv } from "./egress-allowlists.ts";
import { EGRESS_SOCKET_NAME } from "./egress-run.ts";
import {
	discardFleetLaunch,
	type FleetConfigCode,
	FleetConfigError,
	type FleetLaunch,
	finishFleetLaunch,
	fleetAreaDir,
	fleetRunState,
	lendFleetLogin,
	prepareFleetLaunch,
	takesNoStoredLogin,
} from "./fleet-config.ts";
import { EGRESS_RELAY, hostScriptText } from "./host-script.ts";
import { launchSandbox } from "./launch-sandbox.ts";
import { attestSandbox } from "./probe-run.ts";
import { ProfileRejectedError, type SandboxProfile } from "./profile.ts";
import {
	buildReadOnlyAgentProfile,
	isReadOnlyAgentRole,
	READ_ONLY_AGENT_ROLES,
} from "./role-profiles.ts";
import { RUN_CONTROL_DIR, runDirLayout } from "./run-dir.ts";

const AbsolutePath = z.string().startsWith("/").max(4096);

/** Written by the agent host into its private control directory. Holds no secret. */
export const AgentLaunchRequestSchema = z.strictObject({
	version: z.literal(1),
	runId: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
	role: z.enum(["task", "repair", ...READ_ONLY_AGENT_ROLES]),
	approvalMode: z.enum(["autonomous", "interactive"]),
	cli: z.enum(["claude", "codex"]),
	tree: AbsolutePath,
	runDir: AbsolutePath,
	projectRoot: AbsolutePath,
	stateDir: AbsolutePath,
	mfwHome: AbsolutePath,
	env: z.record(z.string(), z.string()),
	/** Names read from the launcher's own environment; values never touch a file. */
	secretNames: z.array(z.string()),
	egressSocketDir: AbsolutePath.optional(),
	/** Brain role: the directory holding this turn's socket and token. */
	brainSocketDir: AbsolutePath.optional(),
	/** A host-started one-shot: the WIP helper alone, with no agent, secret or network. */
	purpose: z.literal("wip-snapshot").optional(),
	/** The approved dev environment, by fingerprint; the launcher loads and re-checks it. */
	devEnv: z
		.strictObject({ fingerprint: z.string().regex(/^[0-9a-f]{64}$/) })
		.optional(),
});

export type AgentLaunchRequest = z.infer<typeof AgentLaunchRequestSchema>;

export type AgentLaunchRefusalCode =
	| "autonomy_flag_refused"
	| "workspace_not_clone"
	| "profile_rejected"
	| "secret_in_launch"
	| "compile_refused"
	| "bind_parent_writable"
	| "probe_refused"
	| "probe_failed"
	| "not_authorized"
	| "dev_env_missing"
	| FleetConfigCode;

export interface AgentLaunchRefusal {
	ok: false;
	code: AgentLaunchRefusalCode;
	reason: string;
	fix: string;
}

export interface AgentLaunchDeps {
	/** The host facts for this launch, with the toolchain resolved for `binaries`. */
	compileHost(
		req: AgentLaunchRequest,
		binaries: readonly string[],
		allowedRoots: readonly string[],
	): Promise<CompileHost>;
	db: ProjectDb;
	secretValue(name: string): string | undefined;
	attest: typeof attestSandbox;
	authorize: typeof authorizeAutonomousLaunch;
	launch: typeof launchSandbox;
	warn(message: string): void;
}

/** The host-side steps of a launch; only the tests' caged launcher swaps them. */
export type LauncherSteps = Pick<
	AgentLaunchDeps,
	"compileHost" | "attest" | "authorize" | "launch"
>;

export const realLaunchSteps = {
	attest: attestSandbox,
	authorize: authorizeAutonomousLaunch,
	launch: launchSandbox,
} as const;

const refuse = (
	code: AgentLaunchRefusalCode,
	reason: string,
	fix: string,
): AgentLaunchRefusal => ({ ok: false, code, reason, fix });

/** Everything the probe must find absent, beyond the home and `$MFW_HOME`. */
export function protectedPaths(
	req: Pick<AgentLaunchRequest, "projectRoot" | "stateDir">,
	home: string,
): string[] {
	return [
		req.projectRoot,
		req.stateDir,
		join(home, ".claude"),
		join(home, ".claude.json"),
		join(home, ".codex"),
		join(home, ".config"),
		join(home, ".ssh"),
	];
}

/** Where a run may bind from: its clone, its run dir, the agent area, its proxy. */
export function launchRoots(req: AgentLaunchRequest): string[] {
	return [
		dirname(req.tree),
		req.runDir,
		// Only single template entries and login files: the compiler holds this.
		fleetAreaDir(req.mfwHome),
		...(req.egressSocketDir ? [dirname(req.egressSocketDir)] : []),
		...(req.brainSocketDir ? [dirname(req.brainSocketDir)] : []),
	];
}

export type AgentLaunchResult =
	| {
			ok: true;
			child: ReturnType<typeof launchSandbox>;
			attestationId: string;
			/**
			 * Call once the child has exited: reports what the CLI wrote outside its
			 * layout and deletes the launch's private config dir.
			 */
			finish(): string[];
	  }
	| AgentLaunchRefusal;

const RELAY_FILE = "egress-relay.ts";

/**
 * The agent command behind the in-sandbox relay. The relay is copied into the
 * run's control directory, which the sandbox sees read-only, because the source
 * tree is not bound. Bun reads no config or `.env` from the agent's workspace.
 */
export function withEgressRelay(
	req: Pick<AgentLaunchRequest, "runDir">,
	bun: string,
	argv: readonly string[],
): string[] {
	const copy = join(req.runDir, RUN_CONTROL_DIR, RELAY_FILE);
	rmSync(copy, { force: true });
	writeFileSync(copy, hostScriptText(import.meta.url, EGRESS_RELAY), {
		mode: 0o444,
		flag: "wx",
	});
	chmodSync(copy, 0o444);
	return [
		bun,
		...HOST_BUN_FLAGS,
		"run",
		`${SANDBOX_PATHS.runControl}/${RELAY_FILE}`,
		"--socket",
		`${SANDBOX_PATHS.egress}/${EGRESS_SOCKET_NAME}`,
		"--",
		...argv,
	];
}

/** Run the whole path for one launch. Each launch needs its own passing probe. */
export async function launchAgentSandbox(
	req: AgentLaunchRequest,
	requestedArgv: readonly string[],
	deps: AgentLaunchDeps,
): Promise<AgentLaunchResult> {
	const made: { fleet?: FleetLaunch } = {};
	let started = false;
	try {
		const result = await launchWithFleet(req, requestedArgv, deps, made);
		started = result.ok;
		return result;
	} finally {
		// A refused launch wrote nothing worth reporting.
		if (!started && made.fleet) discardFleetLaunch(made.fleet);
		// Nor will it take the login the run claimed on its way here. Only a
		// launch that would have taken it had one: a run id alone gives up nothing.
		if (
			!started &&
			req.purpose !== "wip-snapshot" &&
			req.cli === "codex" &&
			!takesNoStoredLogin(
				req.cli,
				[...Object.keys(req.env), ...req.secretNames],
				requestedArgv,
			)
		) {
			releaseCodexClaim(req.mfwHome, req.runId);
		}
	}
}

async function launchWithFleet(
	req: AgentLaunchRequest,
	requestedArgv: readonly string[],
	deps: AgentLaunchDeps,
	made: { fleet?: FleetLaunch },
): Promise<AgentLaunchResult> {
	// A snapshot launch runs only the helper, whatever argv the caller passed.
	const snapshot = req.purpose === "wip-snapshot";
	const readOnly = isReadOnlyAgentRole(req.role);
	if (readOnly && snapshot) {
		return refuse(
			"profile_rejected",
			`a ${req.role} run has no work to snapshot`,
			"request a snapshot only for task and repair runs",
		);
	}
	if (req.brainSocketDir && req.role !== "brain") {
		return refuse(
			"profile_rejected",
			`a ${req.role} run cannot hold the brain socket`,
			"pass the socket only to a brain turn",
		);
	}
	const argv = snapshot ? ["bun"] : requestedArgv;
	const command = argv[0];
	if (!command) {
		return refuse("profile_rejected", "no agent command", "pass an agent argv");
	}
	if (req.approvalMode !== "autonomous" && autonomyFlags(argv).length > 0) {
		return refuse(
			"autonomy_flag_refused",
			`an ${req.approvalMode} launch carries ${autonomyFlags(argv).join(", ")}`,
			"autonomous flags are applied only to an authorized autonomous launch",
		);
	}
	if (req.approvalMode !== "autonomous" && !snapshot) {
		const problem = launchArgvProblem(
			builtinHarnessRegistry().byFleetCli(req.cli),
			argv,
			req.role,
		);
		if (problem) {
			return refuse(
				"autonomy_flag_refused",
				`an ${req.approvalMode} launch may carry only what mfw generates: ${problem}`,
				"remove the extra argument, or run this project autonomously in the sandbox",
			);
		}
	}

	const secrets: Record<string, string> = {};
	for (const name of req.secretNames) {
		const value = deps.secretValue(name);
		if (value === undefined) {
			return refuse(
				"profile_rejected",
				`the granted secret ${name} did not reach the launcher`,
				"check the run's workload grants",
			);
		}
		secrets[name] = value;
	}

	// A read-only role has no WIP helper. Its bun is only the egress relay's and
	// the brain's MCP server's; the probe brings its own.
	const needsBun =
		!readOnly || req.egressSocketDir !== undefined || req.role === "brain";
	const required = [...(needsBun ? ["bun"] : []), "git", "sh", command];
	// Only a role that builds or checks the project gets its dev environment.
	let devEnv: DevEnvCapture | null = null;
	if (req.devEnv && !readOnly && !snapshot) {
		devEnv = await loadDevEnv(
			req.mfwHome,
			req.projectRoot,
			req.devEnv.fingerprint,
		);
		if (!devEnv) {
			return refuse(
				"dev_env_missing",
				"the approved dev environment of this project is not in the cache",
				"run `mfw env build <project>`, then retry",
			);
		}
	}
	let host: CompileHost;
	let profile: SandboxProfile;
	try {
		cloneLayout(req.tree);
		if (!snapshot) {
			made.fleet = await prepareFleetLaunch({
				mfwHome: req.mfwHome,
				cli: req.cli,
				runState: fleetRunState(req.tree, req.cli, req.runId),
				apiKeyAuth: takesNoStoredLogin(
					req.cli,
					[...Object.keys(req.env), ...req.secretNames],
					argv,
				),
				runId: req.runId,
			});
		}
		const looked = await deps.compileHost(req, agentToolCandidates(required), [
			...launchRoots(req),
			...(devEnv ? [devEnvBindRoot(req.mfwHome, devEnv)] : []),
		]);
		const binaries = declaredAgentBinaries(required, looked.toolchain.resolved);
		host = {
			...looked,
			toolchain: {
				...looked.toolchain,
				resolved: looked.toolchain.resolved.filter((b) =>
					binaries.includes(b.name),
				),
			},
		};
		const env = {
			...req.env,
			// Over the run's own env: what a launch needs of its CLI is the host's.
			...(snapshot ? {} : harnessFleetEnv(req.cli)),
			// A brain turn keeps its session's name, or `--resume` finds nothing.
			...(req.cli === "claude" && !snapshot && req.role !== "brain"
				? { CLAUDE_CODE_PROJECT_DIR_NAME: `mfw-run-${req.runId}` }
				: {}),
			...secrets,
		};
		const common = {
			tree: req.tree,
			runDir: req.runDir,
			cli: req.cli,
			binaries,
			env,
		};
		profile = isReadOnlyAgentRole(req.role)
			? buildReadOnlyAgentProfile({
					...common,
					role: req.role,
					fleet: (made.fleet as FleetLaunch).mounts,
					...(req.egressSocketDir
						? { egressSocketDir: req.egressSocketDir }
						: {}),
					...(req.brainSocketDir ? { brainSocketDir: req.brainSocketDir } : {}),
				})
			: buildRunProfile({
					...common,
					role: req.role,
					...(req.egressSocketDir && !snapshot
						? { egressSocketDir: req.egressSocketDir }
						: {}),
					...(snapshot ? { snapshotOnly: true } : {}),
					...(made.fleet ? { fleet: made.fleet.mounts } : {}),
					...(devEnv ? { devEnv: devEnvSection(req.mfwHome, devEnv) } : {}),
				});
	} catch (err) {
		if (err instanceof FleetConfigError) {
			return refuse(err.code, err.message, err.fix);
		}
		if (err instanceof AgentProfileError) {
			return refuse("workspace_not_clone", err.message, err.fix);
		}
		if (err instanceof ProfileRejectedError) {
			return refuse(
				"profile_rejected",
				err.message,
				"remove the rejected setting from the run's launch environment",
			);
		}
		throw err;
	}

	const resolved = host.toolchain.resolved.find((b) => b.name === command);
	// Toolchain binds keep their host paths, so a CLI installed in a home
	// toolchain root shows that path (and the username in it) in `/proc/1/cmdline`,
	// `PATH` and the mount table. Accepted: hiding it from one of the three would
	// change nothing. Credentials are checked for below.
	const finalArgv = [resolved?.path ?? command, ...argv.slice(1)];
	const forbidden = [
		...new Set(
			[host.home, host.mfwHome, req.projectRoot, req.stateDir].flatMap((p) => [
				p,
				host.realpath(p) ?? p,
			]),
		),
	];
	const leak = findLaunchSecret({
		argv: finalArgv,
		env: req.env,
		secretValues: Object.values(secrets),
		forbiddenPaths: forbidden,
		...(resolved ? { allowedArgv0: resolved.path } : {}),
	});
	if (leak) {
		return refuse(
			"secret_in_launch",
			`the agent's command line or env is unsafe: ${leak}`,
			"pass secrets through a workload grant and use sandbox paths",
		);
	}

	// The helper starts beside the agent, in the same sandbox. The egress relay
	// is what the entry shell becomes, and it runs the agent; a snapshot launch
	// has no agent and no network, so it never gets one.
	const toolPath = (name: string) =>
		host.toolchain.resolved.find((b) => b.name === name)?.path;
	const bunPath = toolPath("bun");
	const shPath = toolPath("sh");
	if (!shPath || (needsBun && !bunPath)) {
		return refuse(
			"compile_refused",
			"bun or sh is not in the sandbox toolchain, so the WIP helper and egress relay cannot run",
			"install them in a known toolchain root",
		);
	}
	const relayed = () =>
		req.egressSocketDir
			? withEgressRelay(req, bunPath as string, finalArgv)
			: finalArgv;
	let sandboxArgv: string[];
	if (readOnly) {
		sandboxArgv = relayed();
	} else {
		installWipHelper(runDirLayout(req.runDir).control);
		sandboxArgv = snapshot
			? wipSnapshotArgv(shPath, bunPath as string, req.runId)
			: wipSupervisorArgv(shPath, bunPath as string, req.runId, relayed());
	}
	const compiled = compileBwrap(profile, sandboxArgv, host);
	if (!compiled.ok) {
		return refuse(
			"compile_refused",
			`${compiled.code}: ${compiled.reason}`,
			compiled.fix,
		);
	}
	const parent = findWritableBindParent(compiled.pinnedBinds);
	if (parent) {
		return refuse(
			"bind_parent_writable",
			`${parent.parent.label} is writable and holds ${parent.child.label}`,
			"keep every bind source's parent out of the sandbox's writable binds",
		);
	}
	const attested = await deps.attest({
		db: deps.db,
		runId: req.runId,
		profile,
		host,
		targets: {
			home: host.home,
			mfwHome: host.mfwHome,
			protectedPaths: protectedPaths(req, host.home),
			fleetExecBaseline: [],
		},
	});
	if (!attested.ok) {
		return refuse("probe_refused", attested.reason, attested.fix);
	}
	if (attested.outcome !== "pass") {
		// Names the offending path: the detail is the host's own rendering.
		const failed = attested.items
			.filter((i) => i.status !== "pass")
			.map((i) => `${i.id} (${i.detail.slice(0, 400)})`);
		return refuse(
			"probe_failed",
			`the sandbox probe failed: ${failed.join(", ").slice(0, 2000)}`,
			"run `mfw doctor`, fix the failing items, then retry",
		);
	}

	const gate = await deps.authorize(deps.db, {
		runId: req.runId,
		approvalMode: req.approvalMode,
		profile,
		compiled,
		bwrapVersion: host.caps.bwrap.value.version ?? "unknown",
	});
	if (!gate.ok) return refuse("not_authorized", gate.reason, gate.fix);

	// Last: only a launch that passed everything else is lent a login.
	if (made.fleet) {
		try {
			const lines = lendFleetLogin(made.fleet, {
				what: loginHolder(req.role),
				runId: req.runId,
			});
			for (const line of lines) deps.warn(line);
		} catch (err) {
			if (!(err instanceof FleetConfigError)) throw err;
			return refuse(err.code, err.message, err.fix);
		}
	}

	const child =
		gate.authorization === null
			? deps.launch(compiled, {
					approvalMode: "interactive",
					expectPins: attested.pins,
				})
			: deps.launch(compiled, {
					approvalMode: "autonomous",
					authorization: gate.authorization,
				});
	const fleet = made.fleet;
	return {
		ok: true,
		child,
		attestationId: attested.attestationId,
		finish: () => (fleet ? finishFleetLaunch(req.mfwHome, req.cli, fleet) : []),
	};
}

const loginHolder = (role: AgentLaunchRequest["role"]) =>
	role === "task" ||
	role === "repair" ||
	role === "brain" ||
	role === "reviewer"
		? role
		: "agent";

/** The real home, for the live launcher. */
export const realHome = (): string => homedir();
