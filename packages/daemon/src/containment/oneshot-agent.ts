/**
 * A headless agent call that is not a board run: the reviewer. It takes the same
 * single path as every other launch (profile, compile, probe, attestation,
 * single-use gate), with its own run directory and egress proxy, which last
 * exactly as long as the call. The prompt travels on stdin, so it is never in
 * an argv and is not mistaken for a leaked path or credential.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stateFiles } from "@mfw/board-core";
import type { ProjectDb } from "@mfw/db/client";
import { ingestRunEgress } from "../egress-ledger.ts";
import type { ProcResult } from "../proc.ts";
import { requireHostTool, SandboxUnavailableError } from "../sandbox.ts";
import {
	type AgentLaunchRequest,
	type LauncherSteps,
	launchAgentSandbox,
	realLaunchSteps,
} from "./agent-launch.ts";
import { liveCompileHost } from "./agent-launch-host.ts";
import type { FleetCli } from "./agent-profile.ts";
import { drainTail } from "./check-runner.ts";
import { releaseCodexClaim, reserveCodexLogin } from "./codex-checkout.ts";
import { harnessAllowlist, harnessEgressEnv } from "./egress-allowlists.ts";
import { prepareRunEgress } from "./egress-run.ts";
import {
	claimFleetLogin,
	FleetConfigError,
	takesNoStoredLogin,
} from "./fleet-config.ts";
import { EGRESS_PROXY_BESIDE, hostCommand, hostEntry } from "./host-script.ts";
import { ensureRunDirLayout } from "./run-dir.ts";

const PROXY_START_MS = 20_000;

export interface OneShotAgentRequest {
	role: "reviewer";
	cli: FleetCli;
	/** The name a claim on the Codex login was made under, when one was. */
	runId?: string;
	/** A private clone's tree, mounted read-only. */
	tree: string;
	projectRoot: string;
	stateDir: string;
	mfwHome: string;
	/**
	 * The project's open database. A second handle on the same file would not
	 * take turns with this one's transactions: its writes, or theirs, would fail
	 * as SQLITE_BUSY.
	 */
	db: ProjectDb;
	argv: readonly string[];
	prompt: string;
	timeoutMs: number;
	maxOutputBytes: number;
	signal?: AbortSignal;
	steps?: LauncherSteps;
	/** Stands in for the real proxy. Its result stops it and waits for its exit. */
	startProxy?: (
		configPath: string,
		socketPath: string,
	) => Promise<() => Promise<void>>;
}

const LOGIN_POLL_MS = 1_000;

/**
 * Wait for the Codex login, for as long as the call itself may take, keeping
 * new tasks from taking it first. Found free, it is claimed for this call, so
 * that nothing takes it before the launch does.
 */
async function waitForCodexLogin(
	mfwHome: string,
	runId: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<void> {
	const until = Date.now() + timeoutMs;
	for (;;) {
		try {
			claimFleetLogin(mfwHome, "codex", { what: "reviewer", runId });
			return;
		} catch (err) {
			if (!(err instanceof FleetConfigError)) throw err;
			if (signal?.aborted || Date.now() >= until) {
				throw new SandboxUnavailableError(`${err.message}. Fix: ${err.fix}`);
			}
		}
		reserveCodexLogin(mfwHome, "reviewer");
		await Bun.sleep(LOGIN_POLL_MS);
	}
}

/** Past the proxy's own hard exit deadline. */
const PROXY_STOP_MS = 4_000;

/** Start a one-call proxy process; the result stops it and waits for its exit. */
export async function startRealProxy(
	configPath: string,
	socketPath: string,
	who = "the reviewer's",
): Promise<() => Promise<void>> {
	const proxy = Bun.spawn(
		[
			requireHostTool("env"),
			"-i",
			...hostCommand(
				hostEntry(import.meta.url, EGRESS_PROXY_BESIDE),
				process.execPath,
			),
			configPath,
		],
		{ stdin: "pipe", stdout: "ignore", stderr: "ignore" },
	);
	// Closing the pipe is how the proxy learns the call is over. It writes its
	// final counters as it exits, so the caller waits for that.
	const stop = async () => {
		try {
			(proxy.stdin as unknown as { end(): void }).end();
		} catch {}
		const exited = await Promise.race([
			proxy.exited.then(() => true),
			Bun.sleep(PROXY_STOP_MS).then(() => false),
		]);
		if (!exited) {
			proxy.kill("SIGKILL");
			await proxy.exited;
		}
	};
	const deadline = Date.now() + PROXY_START_MS;
	while (!existsSync(socketPath)) {
		if (proxy.exitCode !== null || Date.now() > deadline) {
			await stop();
			throw new SandboxUnavailableError(`${who} egress proxy did not start`);
		}
		await Bun.sleep(25);
	}
	return stop;
}

export async function runOneShotAgent(
	req: OneShotAgentRequest,
): Promise<ProcResult> {
	const runId = req.runId ?? `review-${randomUUID()}`;
	const steps: LauncherSteps = req.steps ?? {
		...realLaunchSteps,
		compileHost: liveCompileHost,
	};
	const mfwHome = realpathSync(req.mfwHome);
	if (req.cli === "codex" && !takesNoStoredLogin(req.cli, [], req.argv)) {
		await waitForCodexLogin(mfwHome, runId, req.timeoutMs, req.signal);
	}
	try {
		return await runClaimedAgent(req, runId, steps, mfwHome);
	} finally {
		// The launch took the claim over; a call that never got there drops it.
		releaseCodexClaim(mfwHome, runId);
	}
}

async function runClaimedAgent(
	req: OneShotAgentRequest,
	runId: string,
	steps: LauncherSteps,
	mfwHome: string,
): Promise<ProcResult> {
	// Before it is resolved: resolving would follow a linked `.mfw` or `runs`,
	// and the run folder below is bound into the sandbox. Asked here, after any
	// wait for the login, since a pull can come during it.
	stateFiles(req.stateDir).checkSync(join(req.stateDir, "runs"));
	const stateDir = realpathSync(req.stateDir);
	mkdirSync(join(stateDir, "runs"), { recursive: true, mode: 0o700 });
	const runDir = join(stateDir, "runs", runId);
	ensureRunDirLayout(runDir);
	let stopProxy: (() => Promise<void>) | null = null;
	try {
		const egress = prepareRunEgress({
			mfwHome,
			runDir,
			runId,
			allow: harnessAllowlist(req.cli, { telemetry: false, apiKeyAuth: false }),
		});
		stopProxy = await (req.startProxy ?? startRealProxy)(
			egress.configPath,
			egress.socketPath,
		);
		const request: AgentLaunchRequest = {
			version: 1,
			runId,
			role: req.role,
			approvalMode: "autonomous",
			cli: req.cli,
			tree: realpathSync(req.tree),
			runDir,
			projectRoot: realpathSync(req.projectRoot),
			stateDir,
			mfwHome,
			env: harnessEgressEnv(req.cli, { telemetry: false }),
			secretNames: [],
			egressSocketDir: egress.socketDir,
		};
		const launched = await launchAgentSandbox(request, req.argv, {
			...steps,
			db: req.db,
			secretValue: () => undefined,
			warn: (line) => console.warn(`mfw sandbox: ${line}`),
		});
		if (!launched.ok) {
			throw new SandboxUnavailableError(
				`the reviewer sandbox was refused (${launched.code}): ${launched.reason}. Fix: ${launched.fix}`,
			);
		}
		const { child } = launched;
		const stdin = child.stdin as unknown as {
			write(s: string): unknown;
			end(): unknown;
		};
		try {
			stdin.write(req.prompt);
			stdin.end();
		} catch {
			// The agent already exited; its status says why.
		}
		let timedOut = false;
		const kill = () => child.kill("SIGKILL");
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, req.timeoutMs);
		req.signal?.addEventListener("abort", kill, { once: true });
		try {
			const [out, err, exitCode] = await Promise.all([
				drainTail(child.stdout as never, req.maxOutputBytes),
				drainTail(child.stderr as never, req.maxOutputBytes),
				child.exited,
			]);
			const signalCode = (child.signalCode ?? null) as NodeJS.Signals | null;
			return {
				exitCode: signalCode ? null : exitCode,
				stdout: out.text,
				stderr: err.text,
				timedOut,
				truncated: out.truncated || err.truncated,
				signalCode,
			};
		} finally {
			clearTimeout(timer);
			req.signal?.removeEventListener("abort", kill);
			// Recorded for `mfw agents status`; a one-shot has no run log.
			await launched.child.exited;
			for (const line of launched.finish())
				console.warn(`mfw sandbox: ${line}`);
		}
	} finally {
		// Stop, wait, record, and only then delete: the counters are host-observed
		// evidence of what this role sent. If they cannot be recorded the
		// directory is kept, because it is then the only copy.
		let recorded = stopProxy === null;
		try {
			await stopProxy?.();
			if (stopProxy) {
				await ingestRunEgress(req.db, runId, runDir, new Date());
				recorded = true;
			}
		} catch {
			recorded = false;
		}
		if (recorded) rmSync(runDir, { recursive: true, force: true });
	}
}
