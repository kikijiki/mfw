import { constants, realpathSync } from "node:fs";
import {
	access,
	appendFile,
	type FileHandle,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { stateFiles } from "@mfw/board-core";
import { writeFileAtomic } from "@mfw/core/fsatomic";
import { withoutLaunchFlags } from "@mfw/plugin-api/harness-launch";
import { builtinHarnessRegistry } from "@mfw/plugin-api/harness-registry";
import type { AgentLaunchRequest } from "./containment/agent-launch.ts";
import {
	AGENT_BRIDGED_ENV,
	AGENT_LAUNCH_ENV,
} from "./containment/agent-launch-argv.ts";
import {
	declaresDevEnv,
	NO_DEV_ENV_RESOLVER,
} from "./containment/agent-preflight.ts";
import {
	AgentProfileError,
	autonomyFlags,
	cloneLayout,
	type FleetCli,
} from "./containment/agent-profile.ts";
import {
	BrainLaunchError,
	type BrainSandbox,
	prepareBrainSandbox,
} from "./containment/brain-launch.ts";
import { restoreBrainTranscript } from "./containment/brain-transcript.ts";
import {
	CodexLoginBusyError,
	codexHeld,
	reserveCodexLogin,
} from "./containment/codex-checkout.ts";
import { SANDBOX_PATHS } from "./containment/compile-bwrap.ts";
import {
	harnessAllowlist,
	harnessEgressEnv,
	usesApiKeyAuth,
} from "./containment/egress-allowlists.ts";
import {
	EgressCapacityError,
	PROXY_MAX_OPEN_FILES,
	prepareRunEgress,
} from "./containment/egress-run.ts";
import {
	assertLoginFree,
	assertLoginUsable,
	FleetConfigError,
	fleetRunState,
	takesNoStoredLogin,
} from "./containment/fleet-config.ts";
import { codexTurnRule } from "./containment/fleet-paths.ts";
import {
	BRAIN_TRANSCRIPT,
	EGRESS_PROXY,
	hostArgv,
	hostCommand,
	hostEntry,
} from "./containment/host-script.ts";
import {
	forbiddenHostEnvName,
	hostSpawnEnvShell,
} from "./containment/host-spawn-env.ts";
import {
	isReadOnlyAgentRole,
	sandboxRoleOfKind,
} from "./containment/role-profiles.ts";
import {
	driverRunPaths,
	ensureRunDirLayout,
	HOST_BRIDGE_MARKER,
	runHostFilesDir,
} from "./containment/run-dir.ts";
import { readSmallRegularFile } from "./containment/safe-file.ts";
import {
	assertDisjointEnvironmentNames,
	SecretEnvironment,
} from "./execution-environment.ts";
import { git } from "./git.ts";
import type { Logger } from "./log.ts";
import { RUN_OWNER_ENV, runOwnerToken } from "./ownership.ts";
import { runProc } from "./proc.ts";
import type { ExitEvidence, ExitSource } from "./run-exit-evidence.ts";
import { recordCloneUntaken } from "./run-workspace/clone-record.ts";
import { removeTree } from "./run-workspace/remove-tree.ts";
import { createRoleClone } from "./run-workspace/role-clone.ts";
import { writeWipLaunchRequest } from "./run-workspace/wip-snapshot.ts";
import {
	type BwrapIsolation,
	bwrapAvailable,
	controlRootPath,
	pinnedTool,
	requireHostTool,
	SandboxUnavailableError,
	safeHostPath,
} from "./sandbox.ts";
import { type LaunchPermit, redeemLaunchPermit } from "./spend-gate.ts";

/**
 * AgentHost v2: tmux mechanics only, no domain logic. Rows/state live in
 * RunRegistry; completion handling in the Supervisor. Run dir contract:
 *
 *   meta.json             written once by RunRegistry, never mutated
 *   raw.log               the host driver's output
 *   control/              host-written, read-only in the sandbox
 *     exit                "exit:<code>" (run.sh) | "killed:<reason>" (kill, compare-and-skip)
 *     steer.jsonl         daemon appends (O_APPEND), driver reads
 *     control.jsonl       daemon appends typed controls, app-server driver reads
 *     driver.json         invocation config for the driver
 *   outbox/               the only run path the sandbox can write: agent claims
 *     events.jsonl        normalized AgentEvents, written by the driver
 *
 * Every launch is sandboxed and split. A run launched before the split keeps
 * these files flat in the run dir.
 * `run.sh` (the session wrapper) lives in the host-only control root.
 *
 * Task and repair runs use the host bridge (design "Bridge on the host"): the
 * driver and bridge stay on the host, outside the workspace, and start the
 * agent through `containment/agent-launch.ts`. Their `events.jsonl` and
 * `raw.log` stay in the host-only run root, and no agent byte reaches the tmux
 * pane. Every other isolated launch is bridged the same way or refused; none
 * keeps a separate sandbox around the driver.
 */

/** POSIX single-quote for safe embedding in a generated shell script. */
function q(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Dedicated socket keeps agent runs out of the user's tmux server and cgroup. Tests set MFW_TMUX_SOCKET=mfw-test. */
const TMUX_SOCKET = process.env.MFW_TMUX_SOCKET || "mfw";

/**
 * Environment names the tmux server may be started with. The server's global
 * environment is inherited by every pane, so it must hold nothing secret (the
 * sandbox experiment E1: a canary in the daemon's env reached every run).
 * `TMUX_TMPDIR` only locates the socket.
 */
const TMUX_ENV_NAMES = [
	"PATH",
	"HOME",
	"LANG",
	"LC_ALL",
	"TZ",
	"TERM",
	"SHELL",
	"USER",
	"LOGNAME",
	"TMPDIR",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_CONFIG_HOME",
	"NIX_PATH",
	"NIX_PROFILES",
	"NIX_SSL_CERT_FILE",
	"SSL_CERT_FILE",
	"TMUX_TMPDIR",
];

/** The mfw tmux server is driven under `env -i`; per-run public values travel by `-e`. */
function tmuxEnv(source: NodeJS.ProcessEnv = process.env): string[] {
	return TMUX_ENV_NAMES.flatMap((n) => {
		// The pane command goes through `$SHELL -c`, which would read the user's
		// rc files (agent-writable): pin it to a plain sh (security review G3).
		const v =
			n === "PATH"
				? safeHostPath()
				: n === "SHELL"
					? (pinnedTool("sh") ?? "/bin/sh")
					: source[n];
		return typeof v === "string" ? [`${n}=${v}`] : [];
	});
}

async function tmux(args: string[]) {
	// Absolute, pinned paths (security review G4): never a `PATH` lookup an agent can steer.
	const env = pinnedTool("env");
	const tmuxBin = pinnedTool("tmux");
	if (!env || !tmuxBin) {
		throw new SandboxUnavailableError("env or tmux is not on a trusted PATH");
	}
	return runProc(
		// `-f /dev/null`: never read `~/.tmux.conf`, which an agent can write (`run-shell`).
		[
			env,
			"-i",
			...tmuxEnv(),
			tmuxBin,
			"-f",
			"/dev/null",
			"-L",
			TMUX_SOCKET,
			...args,
		],
		{ timeoutMs: 10_000 },
	);
}

export type AgentTmuxRunner = typeof tmux;
export type AgentSecretHandoffWriter = (
	handle: FileHandle,
	content: string,
) => Promise<void>;

const SECRET_HANDOFF_SENTINEL = "MFW_DRIVER_SECRET_HANDOFF_COMPLETE";

/**
 * Timing defaults for the per-run driver, persisted into driver.json. A test
 * seam: `tools/test-preload.ts` shortens the steer grace, which is a fixed
 * 1.5 s wait after every turn that a scripted agent never needs. Nothing in
 * production writes to it.
 */
export const driverTimings: { steerGraceMs?: number } = {};

export interface AgentHostOptions {
	tmuxRunner?: AgentTmuxRunner;
	/** Test seam for a host without bwrap (Bun module mocks are process-global). */
	sandbox?: { bwrapAvailable: typeof bwrapAvailable };
	/** Where secret FIFOs are made; defaults to the host-only control directory. Must be private and is masked inside every sandbox. */
	secretCarrierRoot?: string;
	/** The host-only control directory. Defaults to the per-user one; tests use a private one. */
	controlRoot?: string;
	/** The project binding (`projectRef`). Without it no brain turn is launched. */
	projectRef?: string;
	/** Bound for run.sh to open and acknowledge the FIFO reader. */
	secretHandoffTimeoutMs?: number;
	/** Injectable only so failure tests can model EOF and truncated pipe writes. */
	secretHandoffWriter?: AgentSecretHandoffWriter;
}

interface SecretHandoff {
	directory: string;
	fifoPath: string;
	ackPath: string;
	handle: FileHandle;
	content: string;
}

export type RunExit =
	| { kind: "running" }
	| { kind: "exit"; code: number }
	| { kind: "killed"; reason: string };

export interface LaunchSpec {
	/** The chokepoint's leave to start this run (`spend-gate.ts`), used up here. */
	permit: LaunchPermit;
	runId: string;
	runDir: string;
	cwd: string; // the run's workspace
	projectRoot: string; // primary checkout (for the .envrc trust check)
	driverScript: string; // absolute path; every run goes through a driver
	agentArgv: string[];
	bridgeArgv?: string[];
	providerArgv?: string[];
	/** Public launch values only; this object is persisted in driver.json. */
	env?: Record<string, string>;
	/** Never persisted in driver.json, tmux argv, or the generated run script. */
	secretEnvironment?: SecretEnvironment;
	model?: string;
	reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
	initialMessage?: string;
	steer: boolean; // declared capability; driver verifies via `hello`
	approvalMode?: "autonomous" | "interactive";
	/** The sandbox every launch runs in. Fail closed: without `bwrap` on `PATH` the launch throws `SandboxUnavailableError`. */
	isolation: BwrapIsolation;
	/** Selects the sandbox role (`ROLE_OF_KIND`). */
	runKind?: string;
	/** Names the fleet config of a host-bridged run. */
	providerId?: string;
}

/** What differs in a run whose driver stays on the host. */
interface HostBridge {
	/** The run's proxy, started by `run.sh` before the driver. */
	egress: { configPath: string; socketPath: string };
	requestPath: string;
	cwd: string;
	agentArgv: string[];
	bridgeArgv: string[];
	providerArgv: string[];
	env: Record<string, string>;
	/** A read-only role's private clone, removed when the run ends. */
	roleCloneRoot?: string;
	/** A brain turn's transcript, kept once its sandbox has exited. */
	brainTranscript?: {
		turnState: string;
		store: string;
		cli: "claude" | "codex";
	};
}

/** 0.05 s each: how long `run.sh` waits for the proxy socket. */
const EGRESS_START_POLLS = 400;
/** 0.05 s each: past the proxy's hard exit deadline. */
const EGRESS_STOP_POLLS = 80;

const FLEET_CLI: ReadonlyMap<string, FleetCli> = new Map(
	builtinHarnessRegistry()
		.list()
		.flatMap((m) =>
			m.fleet.cli ? [[m.id, m.fleet.cli as FleetCli] as const] : [],
		),
);

/** A harness's fleet dir. Without one it has no sandboxed launch. */
export const fleetCliOf = (id: string): FleetCli | undefined =>
	FLEET_CLI.get(id);

/**
 * A run's files are written by name, long after its folder was first named,
 * and a pull can put a link where `.mfw/` or `.mfw/runs` was: asked before
 * each such use. (A check and then a use: see `ConfinedDir.checkSync`.)
 */
function checkRunPath(path: string): void {
	stateFiles(path).checkSync(path);
}

const exists = (path: string) =>
	lstat(path).then(
		() => true,
		() => false,
	);

/** A machine at its proxy cap refuses the launch like any missing sandbox. */
function refuseOverEgressCapacity<T>(prepare: () => T): T {
	try {
		return prepare();
	} catch (err) {
		if (err instanceof EgressCapacityError) {
			throw new SandboxUnavailableError(err.message);
		}
		throw err;
	}
}

/** True for a run clone this role can mount as it is. */
async function isPrivateClone(
	cwd: string,
	role: AgentLaunchRequest["role"],
): Promise<boolean> {
	if (role === "brain") return false;
	try {
		cloneLayout(await realpath(cwd));
		return true;
	} catch (err) {
		if (err instanceof AgentProfileError) return false;
		throw err;
	}
}

/** The commit a host-created workspace was checked out at. */
async function workspaceHead(
	cwd: string,
	projectRoot: string,
): Promise<string> {
	const head = await git(["rev-parse", "HEAD"], cwd);
	if (head.exitCode === 0 && head.stdout.trim()) return head.stdout.trim();
	const primary = await git(["rev-parse", "HEAD"], projectRoot);
	if (primary.exitCode !== 0) {
		throw new SandboxUnavailableError(
			"cannot find a commit to seed the run from",
		);
	}
	return primary.stdout.trim();
}

/**
 * Whether the launch script kept for `runId` is the one for `runDir`: it names
 * that folder's output file. "other" for any other script, or one that cannot
 * be read.
 */
async function launchScriptOf(
	control: string,
	runDir: string,
	runId: string,
): Promise<"own" | "other" | "none"> {
	try {
		const script = await readFile(join(control, `run-${runId}.sh`), "utf8");
		return script.includes(q(join(runDir, "raw.log"))) ? "own" : "other";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? "none"
			: "other";
	}
}

/**
 * The name of a host record that is one run folder's alone: what a kill files
 * when the shared `exit-<runId>` is not provably this folder's.
 */
function folderExitRecord(runDir: string, runId: string): string {
	return `exit-${runId}.${runOwnerToken(runDir)}`;
}

/** The host's record that a launch of `runId` was made from this folder. */
const launchRecord = (runDir: string, runId: string): string =>
	`ran-${runId}.${runOwnerToken(runDir)}`;

/** Whether the host recorded a launch of `runId` from this folder, or another. */
async function launchedFrom(
	control: string,
	runDir: string,
	runId: string,
): Promise<{ here: boolean; elsewhere: boolean }> {
	const prefix = `ran-${runId}.`;
	const mine = launchRecord(runDir, runId);
	const records = (await readdir(control)).filter((n) => n.startsWith(prefix));
	return {
		here: records.includes(mine),
		elsewhere: records.some((n) => n !== mine),
	};
}

/** Whether two spellings name one folder; a folder that is gone keeps its own. */
function samePath(a: string, b: string): boolean {
	const real = (path: string) => {
		try {
			return realpathSync(path);
		} catch {
			return resolve(path);
		}
	};
	return real(a) === real(b);
}

export class AgentHost {
	private readonly runTmux: AgentTmuxRunner;
	private readonly carrierRootOverride: string | null;
	private readonly controlRootOverride: string | null;
	private readonly projectRef: string;
	private readonly secretHandoffTimeoutMs: number;
	private readonly secretHandoffWriter: AgentSecretHandoffWriter;
	private readonly sandbox: NonNullable<AgentHostOptions["sandbox"]>;

	constructor(_log?: Logger, opts: AgentHostOptions = {}) {
		this.runTmux = opts.tmuxRunner ?? tmux;
		this.sandbox = opts.sandbox ?? { bwrapAvailable };
		this.carrierRootOverride = opts.secretCarrierRoot ?? null;
		this.controlRootOverride = opts.controlRoot ?? null;
		this.projectRef = opts.projectRef ?? "";
		this.secretHandoffTimeoutMs = opts.secretHandoffTimeoutMs ?? 5_000;
		this.secretHandoffWriter =
			opts.secretHandoffWriter ??
			((handle, content) => handle.writeFile(content));
		if (
			!Number.isFinite(this.secretHandoffTimeoutMs) ||
			this.secretHandoffTimeoutMs <= 0
		) {
			throw new RangeError(
				"secretHandoffTimeoutMs must be positive and finite",
			);
		}
	}

	/**
	 * The host-only control directory: `run.sh` and the secret FIFOs live here,
	 * never in the run dir (which the agent can write) and never where another
	 * run can see them (security review G1/G2). It is masked inside every
	 * sandbox. Created 0700 and verified: owned by us, not a symlink.
	 */
	private async controlRoot(): Promise<string> {
		const uid = process.getuid?.() ?? 0;
		const root = this.controlRootOverride ?? controlRootPath(uid);
		await mkdir(root, { recursive: true, mode: 0o700 });
		const st = await lstat(root);
		if (
			st.isSymbolicLink() ||
			!st.isDirectory() ||
			st.uid !== uid ||
			(st.mode & 0o077) !== 0
		) {
			throw new Error(`control directory ${root} is not private to this user`);
		}
		return root;
	}

	session(runId: string): string {
		return `mfw_${runId}`;
	}

	/** Launch the driver in a fresh detached tmux session. The run dir (and meta.json) must already exist (RunRegistry.create). */
	async launch(spec: LaunchSpec): Promise<void> {
		// First, before anything is written: every local run's process starts here.
		redeemLaunchPermit(spec.permit, spec.runId);
		const made: { roleClone?: string } = {};
		try {
			await this.launchRun(spec, made);
		} catch (err) {
			// Nothing started, or its session was killed: no script will clean up.
			if (made.roleClone) await removeTree(made.roleClone).catch(() => []);
			throw err;
		}
	}

	private async launchRun(
		asked: LaunchSpec,
		made: { roleClone?: string },
	): Promise<void> {
		// Every process of the run says which folder started it.
		const spec: LaunchSpec = {
			...asked,
			env: { ...asked.env, [RUN_OWNER_ENV]: runOwnerToken(asked.runDir) },
		};
		// The single choke point (security review G5): every launch path, task or
		// not, lands here, and every one is sandboxed.
		if (!spec.isolation) {
			throw new SandboxUnavailableError("every run needs a bwrap sandbox");
		}
		if (!(await this.sandbox.bwrapAvailable())) {
			throw new SandboxUnavailableError(
				"isolation requested but `bwrap` is not on PATH",
			);
		}
		if (!sandboxRoleOfKind(spec.runKind)) {
			throw new SandboxUnavailableError(
				`${spec.runKind ?? "unnamed"} runs have no sandbox profile`,
			);
		}
		const dir = spec.runDir;
		// Asked again here: what follows writes below it and binds it into the sandbox.
		checkRunPath(dir);
		const hostFiles = ensureRunDirLayout(dir).control;
		const control = await this.controlRoot();
		const scriptPath = join(control, `run-${spec.runId}.sh`);
		const rawLog = join(dir, "raw.log");
		const exitPath = join(hostFiles, "exit");
		// The authoritative exit record: host-only, never the agent-writable run dir (security review X9).
		const exitRecord = join(control, `exit-${spec.runId}`);
		await this.pruneControl(control);
		// Likewise a `control/exit` left in a run dir that was flat, and writable, before.
		await rm(exitPath, { force: true });

		const publicEnvironment = spec.env ?? {};
		const secretEnvironment =
			spec.secretEnvironment ?? new SecretEnvironment({});
		assertDisjointEnvironmentNames(publicEnvironment, secretEnvironment);
		if (
			SECRET_HANDOFF_SENTINEL in publicEnvironment ||
			secretEnvironment.names().includes(SECRET_HANDOFF_SENTINEL) ||
			[AGENT_LAUNCH_ENV, AGENT_BRIDGED_ENV].some(
				(name) =>
					name in publicEnvironment || secretEnvironment.names().includes(name),
			)
		) {
			throw new Error("launch environment uses a reserved internal name");
		}
		// Loader and runtime-option names would run code in the host's own
		// driver, bridge and launcher (security review REL-1 M1).
		const loader = [
			...Object.keys(publicEnvironment),
			...secretEnvironment.names(),
		].find(forbiddenHostEnvName);
		if (loader) {
			throw new Error(
				`launch environment sets ${loader}, which would load code into the host's mfw processes. Fix: remove it from the provider's env`,
			);
		}
		const bridge = await this.prepareHostBridge(
			spec,
			control,
			secretEnvironment,
			made,
		);

		// A stale record from an earlier run that reused this id must not read as this run's exit.
		await rm(exitRecord, { force: true });
		await rm(join(control, folderExitRecord(dir, spec.runId)), {
			force: true,
		});
		await writeFile(join(control, launchRecord(dir, spec.runId)), "");

		await writeFileAtomic(
			join(hostFiles, "driver.json"),
			JSON.stringify(
				{
					argv: bridge.agentArgv,
					bridgeArgv: bridge.bridgeArgv,
					providerArgv: bridge.providerArgv,
					cwd: bridge.cwd,
					env: bridge.env,
					model: spec.model,
					reasoningEffort: spec.reasoningEffort ?? "medium",
					initialMessage: spec.initialMessage ?? "",
					steer: spec.steer,
					approvalMode: spec.approvalMode ?? "autonomous",
					...(driverTimings.steerGraceMs !== undefined
						? { steerGraceMs: driverTimings.steerGraceMs }
						: {}),
				},
				null,
				2,
			),
		);
		await writeFile(join(hostFiles, "steer.jsonl"), "", { flag: "a" });
		await writeFile(join(hostFiles, "control.jsonl"), "", { flag: "a" });
		await writeFile(rawLog, "", { flag: "a" });
		await writeFile(join(hostFiles, HOST_BRIDGE_MARKER), "1\n", {
			mode: 0o600,
		});

		// The driver is host code next to agent-written files: bun must not read
		// any config or `.env` from around it. Its output goes to the log file and
		// never to the pane, so no agent byte reaches a terminal. The host never
		// evaluates a project's `.envrc`.
		const bunBin = pinnedTool("bun") ?? "bun";
		// The driver is `mfw __host` or bun, which cannot defend itself against
		// its environment (`BUN_OPTIONS` preloads code, `LD_PRELOAD` loads a
		// library): it starts under `env -i` with only the allowlist of
		// `host-spawn-env.ts` and this launch's declared names. The `unset` is
		// defence in depth for the shell lines before it.
		const driverArgv = [...hostCommand(spec.driverScript, bunBin), dir];
		const driverEnv = hostSpawnEnvShell([
			...Object.keys(publicEnvironment),
			...secretEnvironment.names(),
		]);
		const driverExec = `${q(requireHostTool("env"))} -i "\${mfw_env[@]}" ${driverArgv.map(q).join(" ")}`;
		const driverCmd = [
			"unset BUN_OPTIONS BUN_BE_BUN",
			`export ${AGENT_BRIDGED_ENV}=1 ${AGENT_LAUNCH_ENV}=${q(bridge.requestPath)}`,
			...driverEnv,
			`${driverExec} >> ${q(rawLog)} 2>&1`,
		].join("\n");

		// Secrets never touch a regular file: write through a 0600 FIFO once run.sh
		// acknowledges its reader, then unlink. A crash leaves at worst an empty FIFO for the session trap.
		const secretHandoff = secretEnvironment.isEmpty()
			? null
			: await this.prepareSecretHandoff(
					secretEnvironment,
					this.carrierRootOverride ?? control,
				);
		const secretGate = secretHandoff
			? [
					"secret_handoff_failed() {",
					"  exec 9<&- 2>/dev/null",
					`  rm -rf ${q(secretHandoff.directory)}`,
					"  mfw_record_exit 'exit:78'",
					"}",
					"trap secret_handoff_failed EXIT HUP INT TERM",
					`exec 9< ${q(secretHandoff.fifoPath)} || exit 1`,
					`: > ${q(secretHandoff.ackPath)} || exit 1`,
					`unset ${SECRET_HANDOFF_SENTINEL}`,
					"set -a",
					". /dev/fd/9",
					"secret_source_rc=$?",
					"set +a",
					"exec 9<&-",
					`if [ "$secret_source_rc" -ne 0 ] || [ "\${${SECRET_HANDOFF_SENTINEL}:-}" != 1 ]; then`,
					"  secret_handoff_failed",
					"  trap - EXIT HUP INT TERM",
					"  exit 78",
					"fi",
					`unset ${SECRET_HANDOFF_SENTINEL} secret_source_rc`,
					`rm -rf ${q(secretHandoff.directory)}`,
					"trap - EXIT HUP INT TERM",
					"unset -f secret_handoff_failed",
				]
			: [];
		const egressStart = this.egressStartLines(bridge.egress, bunBin);
		const script = [
			"#!/usr/bin/env bash",
			// One brace group: bash parses it whole before running anything, so text
			// appended to this file later is never executed (security review G1).
			"{",
			"set +e",
			// compare-and-skip: noclobber makes the open O_EXCL, so an exit that is already
			// recorded (the kill path's) wins and a link planted at the path is never followed.
			// The control-dir record is the authoritative one; the run-dir copy is for readers there.
			"mfw_record_exit() {",
			`  ( set -C; printf '%s' "$1" > ${q(exitRecord)} ) 2>/dev/null`,
			`  ( set -C; printf '%s' "$1" > ${q(exitPath)} ) 2>/dev/null`,
			"  return 0",
			"}",
			// The tmux server runs under `env -i`, so the pane's login shell rebuilds PATH from
			// system defaults (on NixOS, dropping the daemon's toolchain). PATH is public: restore it.
			// The shell itself keeps only trusted PATH entries (an agent can plant
			// binaries in $HOME) and the full PATH goes to the sandbox (security review G4).
			`MFW_SANDBOX_PATH=${q(process.env.PATH ?? "/usr/bin:/bin")}`,
			`export PATH=${q(safeHostPath())}`,
			"IFS= read -r _ 2>/dev/null  # wait for go signal",
			`cd ${q(dir)} || { mfw_record_exit 'exit:1'; exit 1; }`,
			// Before the secret gate, so the proxy never inherits a secret.
			...egressStart,
			...secretGate,
			`${driverCmd} 8>&-`,
			"rc=$?",
			// Closing the pipe stops the proxy, and its final counters land before the
			// exit does. Bounded: a stuck proxy must never hold up the run's exit record.
			// Nothing is signalled here. The proxy has its own hard deadline, and the
			// recovery sweep removes one that outlives it.
			"exec 8>&-",
			"mfw_egress_wait=0",
			`while [ -n "$mfw_egress_ticks" ] && [ "$(mfw_proc_ticks "$mfw_egress_pid")" = "$mfw_egress_ticks" ] && [ "$mfw_egress_wait" -lt ${EGRESS_STOP_POLLS} ]; do`,
			"  mfw_egress_wait=$((mfw_egress_wait + 1))",
			"  sleep 0.05",
			"done",
			...(bridge.brainTranscript
				? [
						[
							requireHostTool("env"),
							"-i",
							...hostCommand(
								hostEntry(import.meta.url, BRAIN_TRANSCRIPT),
								bunBin,
							),
							bridge.brainTranscript.turnState,
							bridge.brainTranscript.store,
							bridge.brainTranscript.cli,
						]
							.map(q)
							.join(" ")
							.concat(" >/dev/null 2>&1"),
					]
				: []),
			...(bridge.roleCloneRoot
				? [`rm -rf -- ${q(bridge.roleCloneRoot)} 2>/dev/null`]
				: []),
			'mfw_record_exit "exit:$rc"',
			'exit "$rc"',
			"}",
			"",
		].join("\n");
		await writeFileAtomic(scriptPath, script);

		const name = this.session(spec.runId);
		const args = [
			"new-session",
			"-d",
			"-s",
			name,
			"-x",
			"220",
			"-y",
			"50",
			"-c",
			dir,
			"-e",
			"TERM=dumb",
		];
		for (const [k, v] of Object.entries(spec.env ?? {})) {
			if (v !== undefined && v !== null) args.push("-e", `${k}=${v}`);
		}
		const bashBin = pinnedTool("bash");
		if (!bashBin) {
			throw new SandboxUnavailableError("bash is not on a trusted PATH");
		}
		args.push(`${q(bashBin)} ${q(scriptPath)}`);

		// The tmux server exits with its last session; a dispatch in that window fails transiently. Retry briefly.
		let r = await this.runTmux(args);
		for (let attempt = 0; attempt < 3 && r.exitCode !== 0; attempt++) {
			const transient =
				/server exited|no server running|failed to connect/i.test(
					r.stderr || r.stdout,
				);
			if (!transient) break;
			await Bun.sleep(100 * (attempt + 1));
			r = await this.runTmux(args);
		}
		if (r.exitCode !== 0) {
			await this.disposeSecretHandoff(secretHandoff);
			throw new Error(`tmux new-session failed: ${r.stderr || r.stdout}`);
		}

		const go = await this.runTmux(["send-keys", "-t", name, "", "Enter"]);
		if (go.exitCode !== 0) {
			await this.abortLaunch(name, secretHandoff);
			throw new Error(`tmux send-keys failed: ${go.stderr || go.stdout}`);
		}

		if (secretHandoff) {
			try {
				await this.waitForSecretReader(secretHandoff.ackPath);
				// Both endpoints hold fds; unlink the path before any secret byte is written.
				await rm(secretHandoff.directory, { recursive: true, force: true });
				await this.secretHandoffWriter(
					secretHandoff.handle,
					secretHandoff.content,
				);
				await this.disposeSecretHandoff(secretHandoff);
			} catch {
				await this.abortLaunch(name, secretHandoff);
				throw new Error("driver secret handoff failed before consumption");
			}
		}
	}

	/**
	 * Start the run's proxy on a pipe from this script, and wait for its socket.
	 * The proxy gets an empty environment. If it never listens the run ends with
	 * the sandbox's refusal status and no agent starts.
	 */
	private egressStartLines(
		egress: HostBridge["egress"],
		bunBin: string,
	): string[] {
		const env = pinnedTool("env");
		if (!env) {
			throw new SandboxUnavailableError("env is not on a trusted PATH");
		}
		const proxy = [
			env,
			"-i",
			...hostCommand(hostEntry(import.meta.url, EGRESS_PROXY), bunBin),
			egress.configPath,
		]
			.map(q)
			.join(" ");
		return [
			// Field 22 of /proc/<pid>/stat, empty for a zombie or a missing process.
			// With the pid it identifies one process, so a reused pid never matches.
			"mfw_proc_ticks() {",
			"  local line fields",
			'  { IFS= read -r line < "/proc/$1/stat"; } 2>/dev/null || return 1',
			`  fields=$\{line##*) }`,
			"  set -f",
			"  set -- $fields",
			"  set +f",
			'  [ "$1" != Z ] || return 1',
			`  printf '%s' "$\{20}"`,
			"}",
			// No memory or task limit: `ulimit -v` breaks bun, and a host without a
			// user manager has no scope to give it. See docs/egress.md.
			`exec 8> >(ulimit -n ${PROXY_MAX_OPEN_FILES}; exec ${proxy} >/dev/null 2>&1)`,
			"mfw_egress_pid=$!",
			'mfw_egress_ticks=$(mfw_proc_ticks "$mfw_egress_pid")',
			"mfw_egress_wait=0",
			`until [ -S ${q(egress.socketPath)} ]; do`,
			"  mfw_egress_wait=$((mfw_egress_wait + 1))",
			`  if [ "$mfw_egress_wait" -gt ${EGRESS_START_POLLS} ] || [ -z "$mfw_egress_ticks" ] || [ "$(mfw_proc_ticks "$mfw_egress_pid")" != "$mfw_egress_ticks" ]; then`,
			"    exec 8>&-",
			"    mfw_record_exit 'exit:78'",
			"    exit 78",
			"  fi",
			"  sleep 0.05",
			"done",
		];
	}

	/**
	 * The launch request and driver settings of a host-bridged run. Everything
	 * the agent sees uses sandbox paths, and an interactive run never carries an
	 * autonomous flag. Refuses rather than falling back to an unbridged launch.
	 */
	private async prepareHostBridge(
		spec: LaunchSpec,
		control: string,
		secretEnvironment: SecretEnvironment,
		made: { roleClone?: string },
	): Promise<HostBridge> {
		const mfwHome = spec.isolation.mfwHome;
		const cli = fleetCliOf(spec.providerId ?? "");
		if (!mfwHome || !cli) {
			throw new SandboxUnavailableError(
				`provider ${spec.providerId ?? "(none)"} has no sandbox profile yet: sandboxed runs support claude-cli and codex-cli`,
			);
		}
		const runDir = await realpath(spec.runDir);
		const stateDir = dirname(dirname(runDir));
		if (basename(dirname(runDir)) !== "runs") {
			throw new SandboxUnavailableError(
				`run dir ${runDir} is not in a project's runs directory`,
			);
		}
		const role = sandboxRoleOfKind(spec.runKind);
		if (!role) {
			throw new SandboxUnavailableError(
				`${spec.runKind ?? "unnamed"} runs have no sandbox profile`,
			);
		}
		const readOnly = isReadOnlyAgentRole(role);
		// Only a role that builds gets the dev environment, and only the approved,
		// already evaluated one: nothing here evaluates anything.
		let devEnvFingerprint: string | undefined;
		if (!readOnly) {
			const resolve = spec.isolation?.devEnv;
			if (!resolve) {
				if (declaresDevEnv(spec.projectRoot) || declaresDevEnv(spec.cwd)) {
					throw new SandboxUnavailableError(NO_DEV_ENV_RESOLVER);
				}
			} else {
				const env = await resolve();
				if (env.kind === "refused") {
					throw new SandboxUnavailableError(`${env.reason}. Fix: ${env.fix}`);
				}
				if (env.kind === "ready") devEnvFingerprint = env.fingerprint;
			}
		}
		if (!(await exists(join(stateDir, "mfw.db")))) {
			throw new SandboxUnavailableError(
				`no project database in ${stateDir}, so the launch cannot be attested`,
			);
		}
		const approvalMode = spec.approvalMode ?? "autonomous";
		// Only the manifest's own autonomy arguments come off. Anything else that
		// reads as one refuses the launch: rewriting an argv can shift its options.
		const manifest = builtinHarnessRegistry().byFleetCli(cli);
		const forMode = (argv: string[]) => {
			if (approvalMode === "autonomous") return argv;
			const kept = withoutLaunchFlags(manifest, argv);
			const left = autonomyFlags(kept);
			if (left.length > 0) {
				throw new SandboxUnavailableError(
					`refusing an ${approvalMode} launch: its command line carries ${left.join(", ")}`,
				);
			}
			return kept;
		};
		let agentArgv = forMode(spec.agentArgv);
		let providerArgv = forMode(spec.providerArgv ?? spec.agentArgv);
		const realHome = await realpath(mfwHome);
		let brain: BrainSandbox | null = null;
		if (role === "brain") {
			try {
				brain = await prepareBrainSandbox({
					runDir,
					mfwHome: realHome,
					owner: this.projectRef,
					cli,
					agentArgv,
					providerArgv,
				});
			} catch (err) {
				if (!(err instanceof BrainLaunchError)) throw err;
				throw new SandboxUnavailableError(err.message);
			}
			agentArgv = brain.agentArgv;
			providerArgv = brain.providerArgv;
		}
		// Refused here too, before a clone, a proxy or a tmux session is made.
		if (
			!takesNoStoredLogin(
				cli,
				[...Object.keys(spec.env ?? {}), ...secretEnvironment.names()],
				providerArgv,
			)
		) {
			// What this look tidies is gone for the launcher's own, so it is said
			// here, in the run's log, whether or not the launch goes on.
			const tidied: string[] = [];
			try {
				assertLoginUsable(realHome, cli, tidied);
				assertLoginFree(realHome, cli, spec.runId);
			} catch (err) {
				if (!(err instanceof FleetConfigError)) throw err;
				if (err.code === "codex_login_busy") {
					// Not a fault of the run: the same start works later, and new
					// tasks wait for it so that it gets its turn.
					const what = role === "brain" ? "brain" : "agent";
					reserveCodexLogin(realHome, what);
					throw new CodexLoginBusyError(
						codexHeld(realHome) ?? {
							holder: "agent",
							says: "another Codex agent has it",
							runId: null,
							pids: [],
						},
						codexTurnRule(realHome),
					);
				}
				throw new SandboxUnavailableError(`${err.message}. Fix: ${err.fix}`);
			} finally {
				if (tidied.length > 0) {
					// The run folder is under the repository's `.mfw/`, and a clone
					// and more came since it was last asked about.
					await stateFiles(runDir).appendWithin(
						join(runDir, "raw.log"),
						tidied.map((line) => `mfw sandbox: ${line}\n`).join(""),
					);
				}
			}
		}
		const egressOptions = {
			telemetry: spec.isolation.egressTelemetry === true,
		};
		const env = {
			...(spec.env ?? {}),
			...harnessEgressEnv(cli, egressOptions),
		};
		if ("MFW_REPORT_PATH" in env) {
			// A read-only role cannot write its workspace: it reports to the outbox.
			env.MFW_REPORT_PATH = `${readOnly ? SANDBOX_PATHS.runOutbox : SANDBOX_PATHS.workspace}/MFW_REPORT.json`;
		}
		const egressHome = await realpath(mfwHome);
		// What follows is filed under the run id on this machine: the proxy now,
		// then the host's records of the launch. Another folder's running session
		// under the id means they are its. Asked after every refusal above, so a
		// launch that is refused anyway never reaches tmux.
		if (await this.sessionElsewhere(spec.runDir, spec.runId))
			throw new Error(
				`a session for run ${spec.runId} was started in another folder, so nothing is launched`,
			);
		const egress = refuseOverEgressCapacity(() =>
			prepareRunEgress({
				mfwHome: egressHome,
				runDir,
				runId: spec.runId,
				allow: harnessAllowlist(cli, {
					...egressOptions,
					apiKeyAuth: usesApiKeyAuth(cli, [
						...Object.keys(spec.env ?? {}),
						...secretEnvironment.names(),
					]),
				}),
				...(spec.isolation.egressUploadBudget
					? { uploadBudget: spec.isolation.egressUploadBudget }
					: {}),
			}),
		);
		// A brain's cwd is its scratch directory and a workspace's gitdir is in the
		// primary, so neither can be mounted: those get a private clone.
		let tree: string;
		let roleCloneRoot: string | undefined;
		if (readOnly && !(await isPrivateClone(spec.cwd, role))) {
			const rev =
				role === "brain"
					? "HEAD"
					: await workspaceHead(spec.cwd, spec.projectRoot);
			const clone = await createRoleClone(spec.projectRoot, spec.runId, rev);
			tree = clone.tree;
			roleCloneRoot = clone.root;
			made.roleClone = clone.root;
		} else {
			tree = await realpath(spec.cwd);
		}
		const request: AgentLaunchRequest = {
			version: 1,
			runId: spec.runId,
			role,
			approvalMode,
			cli,
			tree,
			runDir,
			projectRoot: await realpath(spec.projectRoot),
			stateDir,
			mfwHome: await realpath(mfwHome),
			env,
			secretNames: secretEnvironment.names(),
			egressSocketDir: egress.socketDir,
			...(brain ? { brainSocketDir: brain.brainSocketDir } : {}),
			...(devEnvFingerprint
				? { devEnv: { fingerprint: devEnvFingerprint } }
				: {}),
		};
		// Only a transcript whose hash still matches is carried in. Otherwise
		// `--resume` fails and the runtime starts a fresh generation.
		const brainTranscript = brain
			? {
					turnState: fleetRunState(tree, cli, spec.runId),
					store: brain.transcriptStore,
					cli,
				}
			: undefined;
		if (brainTranscript) {
			await restoreBrainTranscript(
				brainTranscript.store,
				brainTranscript.turnState,
			);
		}
		if (!readOnly) {
			// From here the agent can leave work in the clone that is nowhere else.
			recordCloneUntaken(tree);
			writeWipLaunchRequest(request);
		}
		const requestPath = join(control, `agent-launch-${spec.runId}.json`);
		await rm(requestPath, { force: true });
		await writeFile(requestPath, JSON.stringify(request), {
			mode: 0o600,
			flag: "wx",
		});
		const bun = pinnedTool("bun") ?? process.execPath;
		const bridgeArgv = spec.bridgeArgv ?? agentArgv;
		return {
			egress: { configPath: egress.configPath, socketPath: egress.socketPath },
			requestPath,
			cwd: SANDBOX_PATHS.workspace,
			agentArgv,
			bridgeArgv: hostArgv(bridgeArgv, bun),
			providerArgv,
			env,
			...(roleCloneRoot ? { roleCloneRoot } : {}),
			...(brainTranscript ? { brainTranscript } : {}),
		};
	}

	private async prepareSecretHandoff(
		secretEnvironment: SecretEnvironment,
		controlRoot: string,
	): Promise<SecretHandoff> {
		const directory = await mkdtemp(join(controlRoot, "mfw-driver-secret-"));
		const fifoPath = join(directory, "environment.fifo");
		const ackPath = join(directory, "reader-ready");
		try {
			const made = await runProc(
				[requireHostTool("mkfifo"), "-m", "600", fifoPath],
				{
					timeoutMs: 5_000,
				},
			);
			if (made.exitCode !== 0) {
				throw new Error("could not create driver secret FIFO");
			}
			const handle = await open(fifoPath, constants.O_RDWR);
			const assignments = Object.entries(
				secretEnvironment.materializeForLaunch(),
			)
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([name, value]) => `${name}=${q(value)}`)
				.join("\n");
			const content = `${assignments}\n${SECRET_HANDOFF_SENTINEL}=1\n`;
			return { directory, fifoPath, ackPath, handle, content };
		} catch (error) {
			await rm(directory, { recursive: true, force: true });
			throw error;
		}
	}

	private async waitForSecretReader(ackPath: string): Promise<void> {
		const deadline = Date.now() + this.secretHandoffTimeoutMs;
		while (Date.now() < deadline) {
			try {
				await access(ackPath);
				return;
			} catch {
				await Bun.sleep(10);
			}
		}
		throw new Error("driver secret reader acknowledgement timed out");
	}

	private async disposeSecretHandoff(
		handoff: SecretHandoff | null,
	): Promise<void> {
		if (!handoff) return;
		await handoff.handle.close().catch(() => {});
		await rm(handoff.directory, { recursive: true, force: true });
	}

	private async abortLaunch(
		sessionName: string,
		handoff: SecretHandoff | null,
	): Promise<void> {
		await this.disposeSecretHandoff(handoff);
		await this.runTmux(["kill-session", "-t", sessionName]).catch(() => {});
	}

	async isAlive(runId: string): Promise<boolean> {
		return (await this.sessionLiveness(runId)) === true;
	}

	/** Read-only tri-state liveness. Tool/permission failures are "unknown", never proof capacity is free. */
	async sessionLiveness(runId: string): Promise<boolean | null> {
		const r = await this.runTmux(["has-session", "-t", this.session(runId)]);
		if (r.exitCode === 0) return true;
		if (
			/no server running|can't find session|no sessions/i.test(
				`${r.stderr}\n${r.stdout}`,
			)
		) {
			return false;
		}
		return null;
	}

	/**
	 * Whether the session named after `runId` was started in `runDir`. The tmux
	 * socket is the machine's and a run id comes from a project's database, so a
	 * session started for another repository's run is never this one's. With no
	 * session there is nothing to own, and a folder that cannot be asked for
	 * (tmux failed) is not proof of ownership.
	 */
	async ownsSession(runDir: string, runId: string): Promise<boolean> {
		const found = await this.sessionPath(runId);
		if (found === undefined)
			return (await this.sessionLiveness(runId)) === false;
		return found === null || samePath(found, runDir);
	}

	/**
	 * Whether a live session under this id was seen to have been started in
	 * another folder than `runDir`.
	 */
	async sessionElsewhere(runDir: string, runId: string): Promise<boolean> {
		const found = await this.sessionPath(runId);
		return typeof found === "string" && !samePath(found, runDir);
	}

	/** Where the session of `runId` was started: null with none, undefined when tmux did not say. */
	private async sessionPath(runId: string): Promise<string | null | undefined> {
		const r = await this.runTmux([
			"list-sessions",
			"-F",
			"#{session_name}\t#{session_path}",
		]);
		if (r.exitCode !== 0) return undefined;
		const line = r.stdout
			.split("\n")
			.find((l) => l.split("\t")[0] === this.session(runId));
		return line === undefined ? null : line.slice(line.indexOf("\t") + 1);
	}

	/**
	 * Which processes carrying this run id are this folder's to signal: those
	 * marked with its token, and, for a launch from before processes were
	 * marked, unmarked ones only where this host's own records say this folder,
	 * and no other, launched the id.
	 */
	async processOwner(
		runDir: string,
		runId: string,
	): Promise<{ token: string; unmarked: boolean }> {
		const control = await this.controlRoot();
		const script = await launchScriptOf(control, runDir, runId);
		const records = await launchedFrom(control, runDir, runId);
		return {
			token: runOwnerToken(runDir),
			unmarked:
				!records.elsewhere &&
				(script === "own" || (script === "none" && records.here)),
		};
	}

	/** Kill the whole session (process tree). Writes the reason to `exit` only if none is recorded, preserving a clean exit code. */
	async kill(runDir: string, runId: string, reason: string): Promise<void> {
		if (await this.ownsSession(runDir, runId))
			await this.runTmux(["kill-session", "-t", this.session(runId)]);
		const content = `killed:${reason}`;
		// Exclusive creates: an exit that already exists is kept, and a link or
		// FIFO planted at the path is never followed or read (security review X9).
		const create = async (path: string) => {
			try {
				const fh = await open(
					path,
					constants.O_WRONLY |
						constants.O_CREAT |
						constants.O_EXCL |
						constants.O_NOFOLLOW |
						constants.O_NONBLOCK,
					0o600,
				);
				try {
					await fh.writeFile(content);
				} finally {
					await fh.close();
				}
			} catch {
				// exists already, or best-effort: reconcile classifies a missing exit as interrupted
			}
		};
		// The control directory is the machine's, and run ids come from project
		// databases: the record under the id alone is written only beside the
		// launch script of this very run folder. Any other kill (never launched, a
		// pruned or lost script) is filed under the folder, so the host keeps its
		// own word even where the run dir copy cannot be written.
		const control = await this.controlRoot();
		const own = (await launchScriptOf(control, runDir, runId)) === "own";
		await create(
			join(control, own ? `exit-${runId}` : folderExitRecord(runDir, runId)),
		);
		const copy = join(runHostFilesDir(runDir), "exit");
		checkRunPath(copy);
		await create(copy);
	}

	/** Append one steering message (O_APPEND, no read-modify-write races). */
	async appendSteer(runDir: string, message: string): Promise<void> {
		const path = driverRunPaths(runDir).steer;
		checkRunPath(path);
		await appendFile(path, `${JSON.stringify(message)}\n`);
	}

	/** Append one typed control for the shared app-server driver. */
	async appendControl(
		runDir: string,
		control:
			| { type: "steer"; message: string }
			| { type: "interrupt" }
			| { type: "hold" }
			| { type: "release" }
			| {
					type: "approval";
					requestId: string;
					decision: "accept" | "acceptForSession" | "decline" | "cancel";
			  },
	): Promise<void> {
		const path = driverRunPaths(runDir).controls;
		checkRunPath(path);
		await appendFile(path, `${JSON.stringify(control)}\n`);
	}

	/**
	 * The recorded exit. For a run this host launched only the host-only record
	 * counts: the run dir copy is agent-writable, so a forged `exit:0` there must
	 * not read as completion while the session lives (security review X9). A run
	 * the control dir knows nothing about (an older launch, after a reboot) falls
	 * back to the run dir, read without following links or blocking.
	 */
	async readExit(runDir: string): Promise<RunExit> {
		return (await this.readExitEvidence(runDir)).exit;
	}

	/** The recorded exit and which record it came from (`run-exit-evidence.ts`). */
	async readExitEvidence(runDir: string): Promise<ExitEvidence> {
		const runId = basename(runDir);
		const control = await this.controlRoot();
		const script = await launchScriptOf(control, runDir, runId);
		// Another folder's launch script, or its launch record: the shared record
		// under this id is that run's, and neither it nor its files are this one's
		// to read or clear.
		const others =
			script === "other" ||
			(script === "none" &&
				(await launchedFrom(control, runDir, runId)).elsewhere);
		const authoritative =
			(others
				? null
				: await readSmallRegularFile(join(control, `exit-${runId}`))) ??
			(await readSmallRegularFile(
				join(control, folderExitRecord(runDir, runId)),
			));
		let s: string | null;
		let source: ExitSource;
		if (authoritative !== null) {
			s = authoritative;
			source = "host-exit-record";
			// The run script (host-only, no secrets) is done with. What it said,
			// that this folder launched the run, is kept.
			if (script === "own")
				await writeFile(join(control, launchRecord(runDir, runId)), "");
			if (!others) {
				await rm(join(control, `run-${runId}.sh`), { force: true }).catch(
					() => {},
				);
				await rm(join(control, `agent-launch-${runId}.json`), {
					force: true,
				}).catch(() => {});
			}
		} else if (script === "own") {
			return { exit: { kind: "running" }, source: null };
		} else {
			// A split run's copy is host-written; the flat path of an older or remote
			// run is all there is for it. `exitProvenance` decides what each is worth.
			const hostFiles = runHostFilesDir(runDir);
			source = hostFiles === runDir ? "flat-exit" : "control-exit";
			s = await readSmallRegularFile(join(hostFiles, "exit"));
		}
		if (s === null) return { exit: { kind: "running" }, source: null }; // no exit recorded (yet)
		s = s.trim();
		const exit = /^exit:(\d+)$/.exec(s);
		if (exit) return { exit: { kind: "exit", code: Number(exit[1]) }, source };
		const killed = /^killed:(.+)$/.exec(s);
		if (killed) {
			return { exit: { kind: "killed", reason: killed[1] as string }, source };
		}
		return { exit: { kind: "running" }, source: null };
	}

	/** Old run scripts and exit records of long-finished runs; the control dir is not a log. */
	private async pruneControl(control: string): Promise<void> {
		const cutoff = Date.now() - 3 * 24 * 3600_000;
		try {
			for (const name of await readdir(control)) {
				if (!/^(run-.*\.sh|exit-.*|ran-.*|agent-launch-.*\.json)$/.test(name))
					continue;
				const p = join(control, name);
				const st = await lstat(p).catch(() => null);
				if (st && st.mtimeMs < cutoff) await rm(p, { force: true });
			}
		} catch {}
	}

	/** mfw_* sessions on our socket (reconcile input). */
	async listSessions(): Promise<string[]> {
		const r = await this.runTmux(["list-sessions", "-F", "#{session_name}"]);
		if (r.exitCode !== 0) return []; // no server running = no sessions
		return r.stdout
			.split("\n")
			.filter((s) => s.startsWith("mfw_"))
			.map((s) => s.trim());
	}
}
