import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BUN_NO_AUTOLOAD } from "../../core/src/bun-start.ts";
import {
	BASE_EXECUTION_ENVIRONMENT,
	SecretEnvironment,
} from "../src/execution-environment.ts";
import type {
	ExecutionOwnership,
	ProviderLease,
	ProviderLeaseCommand,
} from "../src/execution-target.ts";
import { ExecutionLaunchUncertainError } from "../src/execution-target.ts";
import { git, gitOk } from "../src/git.ts";
import { RemoteTransportError } from "../src/remote-agent-host.ts";
import { remoteResultAwaited } from "../src/run-workspace/clone-record.ts";
import type { RunPodLeaseConnection } from "../src/runpod-account-service.ts";
import { MFW_RUNPOD_CPU_IMAGE } from "../src/runpod-client.ts";
import {
	RemoteEvidenceSecretsUnavailableError,
	RemoteSecretLeakError,
	type RunPodExecutionAccount,
	RunPodExecutionTarget,
	type RunPodExecutionTransport,
	readinessDelayMs,
} from "../src/runpod-execution-target.ts";
import { SshTransport } from "../src/ssh-transport.ts";
import { permitted } from "./support/launch-permit.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

async function scanTextArtifacts(root: string): Promise<string> {
	let content = "";
	for (const entry of await readdir(root, { withFileTypes: true })) {
		if (entry.name === ".git") continue;
		const path = join(root, entry.name);
		content += entry.isDirectory()
			? await scanTextArtifacts(path)
			: await readFile(path, "utf8").catch(() => "");
	}
	return content;
}

const owner: ExecutionOwnership = {
	projectId: "project-98",
	projectName: "target-test",
	runId: "run98",
	taskId: "MFW-98",
	attempt: 1,
	ownerKey: "project-98/run98/1",
};

class FakeAccount implements RunPodExecutionAccount {
	stopping: AbortSignal | undefined;
	readonly ref = "runpod_0123456789abcdef0123456789abcdef";
	readonly commands: ProviderLeaseCommand[] = [];
	/** What the target told the account of the run's result, in order. */
	readonly results: string[] = [];
	holdFailure: Error | null = null;

	async holdResult(): Promise<void> {
		if (this.holdFailure) throw this.holdFailure;
		this.results.push("held");
	}

	async releaseResult(
		_ref: string,
		why: "downloaded" | "never_started",
	): Promise<void> {
		this.results.push(`released: ${why}`);
	}

	async noteResultKept(_ref: string, why: string): Promise<void> {
		this.results.push(`kept: ${why}`);
	}

	async stopRequested(): Promise<null> {
		return null;
	}
	disposeHook?: () => Promise<void>;
	private phase = "intent";
	requestedShape: Record<string, unknown> = { computeType: "CPU" };

	private lease(): ProviderLease {
		return {
			ref: this.ref,
			targetKind: "runpod",
			ownerKey: owner.ownerKey,
			requestedShape: this.requestedShape,
			observedShape: { phase: this.phase, providerPodId: "pod98" },
		};
	}

	async putLeaseIntent(): Promise<ProviderLease> {
		return this.lease();
	}

	async command(
		_ref: string,
		_operationId: string,
		command: ProviderLeaseCommand,
	): Promise<ProviderLease> {
		this.commands.push(command);
		if (command.type === "provision") this.phase = "ready";
		if (command.type === "phase") this.phase = command.phase;
		if (command.type === "dispose") {
			this.phase = "absent";
			await this.disposeHook?.();
		}
		return this.lease();
	}

	async observe(): Promise<ProviderLease> {
		return this.lease();
	}

	async inventory(): Promise<ProviderLease[]> {
		return [this.lease()];
	}

	async reconcile(): Promise<void> {}

	/** Whom the account recorded the lease for: this suite's one run. */
	leaseHolder = { projectId: owner.projectId, runId: owner.runId };
	async leaseOwner() {
		return { ...this.leaseHolder, podId: "pod98" };
	}

	async connection(): Promise<RunPodLeaseConnection | null> {
		if (this.phase === "absent" || this.phase === "intent") return null;
		return {
			lease: this.lease(),
			endpoint: {
				mode: "runpod-basic",
				podId: "pod98",
				principal: "pod98-account98",
				host: "ssh.runpod.io",
				privateKeyPath: "/machine/account/lease-key",
				hostPublicKey: `ssh-ed25519 ${Buffer.alloc(32, 8).toString("base64")}`,
			},
		};
	}

	async podPresent(): Promise<boolean> {
		return this.phase !== "absent";
	}
}

class LocalRemoteTransport implements RunPodExecutionTransport {
	/** Every command asked of the pod, the detached launch without `setsid -f`. */
	asked: string[][] = [];
	runWithSecretsCalls = 0;
	/** What had been told of the result when the agent was started. */
	toldAtLaunch: string[] | null = null;
	account: FakeAccount | null = null;
	/** The launch command runs on the other machine and fails there. */
	launchExits = false;
	/** What a download comes back as, instead of the file. */
	corrupt: ((bytes: Uint8Array) => Uint8Array) | null = null;
	downloadCalls = 0;
	forbidDownloads = false;
	launchResponseFailure?: "network_lost" | "deadline_exceeded";
	detachLaunch = false;
	launchDone?: Promise<number>;
	runtimeReadyChecks = 0;
	runtimeBootstrapCalls = 0;
	async waitUntilReady(): Promise<void> {}

	async run(
		command: readonly string[],
	): Promise<{ stdout: string; stderr: string }> {
		if (command[0] === "flock" && command[2] === "/run/mfw-bootstrap.lock") {
			this.runtimeBootstrapCalls++;
			return { stdout: "", stderr: "" };
		}
		if (command.join("\0") === "test\0-f\0/run/mfw-ready") {
			this.runtimeReadyChecks++;
			return { stdout: "", stderr: "" };
		}
		this.asked.push([...command]);
		const child = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (code !== 0)
			throw new RemoteTransportError(
				"remote_exit",
				`remote command failed: ${stderr}`,
				code,
			);
		return { stdout, stderr };
	}

	async runWithSecrets(
		command: readonly string[],
		publicEnvironment: Readonly<Record<string, string>>,
		secrets: SecretEnvironment,
	): Promise<{
		exitCode: number;
		stdout: string;
		stderr: string;
		truncated: boolean;
	}> {
		this.runWithSecretsCalls++;
		this.toldAtLaunch = [...(this.account?.results ?? [])];
		if (this.launchExits)
			throw new RemoteTransportError("remote_exit", "secret launch failed", 1);
		// Execute the detached payload synchronously in the fake so assertions see
		// deterministic artifacts; production uses the pinned SSH transport.
		const launch = [...command.slice(2)];
		this.asked.push(command.slice(2));
		launch[0] = process.execPath;
		const child = Bun.spawn(launch, {
			env: {
				...BASE_EXECUTION_ENVIRONMENT,
				PATH: `${dirname(process.execPath)}:${BASE_EXECUTION_ENVIRONMENT.PATH}`,
				...publicEnvironment,
				...secrets.materializeForLaunch(),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		if (this.detachLaunch) {
			this.launchDone = Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]).then(([, , exitCode]) => exitCode);
			return {
				stdout: "",
				stderr: "",
				exitCode: 0,
				truncated: false,
			};
		}
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (exitCode !== 0) {
			throw new RemoteTransportError(
				"remote_exit",
				"secret launch failed",
				exitCode,
			);
		}
		if (this.launchResponseFailure) {
			throw new RemoteTransportError(
				this.launchResponseFailure,
				"detached launch response was lost",
			);
		}
		return { stdout, stderr, exitCode, truncated: false };
	}

	async upload(path: string, bytes: Uint8Array): Promise<void> {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, bytes);
	}

	async download(path: string): Promise<Uint8Array> {
		this.downloadCalls++;
		if (this.forbidDownloads) {
			throw new Error("evidence download must be blocked");
		}
		try {
			const bytes = await readFile(path);
			// Only the collected result: evidence is downloaded too.
			return this.corrupt && path.includes("collection")
				? this.corrupt(bytes)
				: bytes;
		} catch (error) {
			if (
				typeof error === "object" &&
				error !== null &&
				"code" in error &&
				error.code === "ENOENT"
			) {
				throw new RemoteTransportError("remote_exit", "remote file is absent");
			}
			throw error;
		}
	}
}

async function fixture(opts: { clone?: boolean } = {}) {
	const space = await mkdtemp(join(tmpdir(), "mfw-runpod-target-"));
	roots.push(space);
	// As a run clone: its host-only record sits beside the tree.
	const root = opts.clone ? join(space, "tree") : space;
	if (opts.clone) {
		await mkdir(root);
		await writeFile(
			join(space, "mfw-workspace.json"),
			JSON.stringify({ work: "none" }),
		);
	}
	await git(["init", "-q", "-b", "main"], root);
	await git(["config", "user.email", "test@example.invalid"], root);
	await git(["config", "user.name", "test"], root);
	await writeFile(join(root, "base.txt"), "base\n");
	await git(["add", "-A"], root);
	await git(["commit", "-q", "-m", "base"], root);
	const baseSha = await gitOk(["rev-parse", "HEAD"], root);
	const runDir = join(root, "run");
	await mkdir(runDir);
	const driver = join(root, "fake-remote-driver.ts");
	await writeFile(
		driver,
		`const runDir = process.argv[2];
const cfg = await Bun.file(runDir + "/driver.json").json();
const countPath = cfg.cwd + "/driver-start-count.txt";
const count = Number(await Bun.file(countPath).text().catch(() => "0"));
await Bun.write(countPath, String(count + 1));
await Bun.write(cfg.cwd + "/remote-output.txt", "collected\\n");
await Bun.write(cfg.cwd + "/credential-ok.txt", process.env.CODEX_API_KEY && !process.env.MFW98_AMBIENT_CANARY ? "yes\\n" : "no\\n");
await Bun.write(cfg.env.MFW_REPORT_PATH, JSON.stringify({ summary: "remote complete" }));
await Bun.write(runDir + "/events.jsonl", JSON.stringify({ type: "done", reason: "complete" }) + "\\n");
`,
	);
	const account = new FakeAccount();
	account.disposeHook = () =>
		rm(join(root, "remote-machine"), { recursive: true, force: true });
	const transport = new LocalRemoteTransport();
	transport.account = account;
	const target = permitted(
		new RunPodExecutionTarget({
			account,
			projectRoot: root,
			integrationBranch: "main",
			enabled: true,
			remoteRoot: join(root, "remote-machine"),
			remoteGitPath: Bun.which("git") as string,
			transport: () => transport,
		}),
	);
	return { root, runDir, driver, baseSha, account, transport, target };
}

// A Pod that cannot be reached is asked after for as long as the wait lasts,
// and each time costs a listing of the account and two records of it.
describe("waiting for a Pod that is not reachable", () => {
	/** A target whose pauses are recorded and pass at once, on a clock of its own. */
	async function waiting(over: {
		reachableAfter?: number;
		stopping?: AbortController;
	}) {
		const account = new FakeAccount();
		let asked = 0;
		const reach = account.connection.bind(account);
		account.connection = async () => {
			asked += 1;
			return over.reachableAfter !== undefined && asked > over.reachableAfter
				? reach()
				: null;
		};
		account.stopping = over.stopping?.signal;
		const pauses: number[] = [];
		const waits: unknown[] = [];
		const sent: string[] = [];
		const target = new RunPodExecutionTarget({
			account,
			projectRoot: "/nowhere",
			integrationBranch: "main",
			enabled: true,
			readinessMs: 10 * 60_000,
			sleep: async (ms) => {
				pauses.push(ms);
				if (over.stopping && pauses.length === 3) over.stopping.abort();
				setSystemTime(new Date(Date.now() + ms));
			},
			transport: () =>
				({
					waitUntilReady: async (_deadline: number, opts?: unknown) => {
						waits.push(opts);
					},
					run: async (command: readonly string[]) => {
						sent.push(command.join(" "));
						return { stdout: "", stderr: "" };
					},
					download: async () => new Uint8Array(),
				}) as unknown as RunPodExecutionTransport,
		});
		const runDir = await mkdtemp(join(tmpdir(), "mfw-runpod-waiting-"));
		roots.push(runDir);
		const stop = async () => {
			await account.command("", "up", { type: "provision" });
			return target.control(
				{
					owner,
					runDir,
					globalLeaseRef: account.ref,
					workspace: null,
				} as never,
				{ type: "kill", reason: "over its limit" } as never,
			);
		};
		return { account, stop, pauses, waits, sent, asked: () => asked };
	}

	afterEach(() => setSystemTime());

	test("each second at first, then ever longer, and never over 15 s", async () => {
		const w = await waiting({});
		await expect(w.stop()).rejects.toThrow("readiness deadline");
		expect(w.pauses.slice(0, 10)).toEqual([
			1000, 1000, 1000, 1000, 1000, 2000, 4000, 8000, 15000, 15000,
		]);
		expect(Math.max(...w.pauses)).toBe(15_000);
		// Ten minutes of it: about fifty asks, where each second made 600.
		expect(w.asked()).toBeLessThan(50);
	});

	test("one that comes back is reached within the longest pause", async () => {
		const w = await waiting({ reachableAfter: 20 });
		await w.stop();
		expect(w.asked()).toBe(21);
		expect(w.pauses.at(-1)).toBeLessThanOrEqual(15_000);
		expect(w.sent.at(-1)).toContain("control");
		// The SSH wait backs off the same way, and gives up with the account.
		expect(w.waits).toEqual([
			{ delayMs: readinessDelayMs, signal: w.account.stopping },
		]);
	});

	// The real wait, with only the command that would run `ssh` replaced.
	test("the SSH wait itself pauses as long as it is told after each failed try", async () => {
		const root = await mkdtemp(join(tmpdir(), "mfw-runpod-ssh-wait-"));
		roots.push(root);
		const privateKeyPath = join(root, "key");
		await writeFile(privateKeyPath, "not-a-real-private-key", { mode: 0o600 });
		const tried: number[] = [];
		const told: number[] = [];
		const transport = new SshTransport({
			endpoint: {
				alias: "pod",
				host: "pod.example.invalid",
				user: "agent",
				port: 2222,
				privateKeyPath,
				hostPublicKey: `ssh-ed25519 ${Buffer.alloc(32, 7).toString("base64")}`,
			},
			policy: () => {},
			carrierRoot: root,
			// Refused three times, then reached.
			runner: async () => {
				tried.push(performance.now());
				return {
					exitCode: tried.length < 4 ? 255 : 0,
					stdout: "",
					stderr: "",
					timedOut: false,
					truncated: false,
					signalCode: null,
				};
			},
		});
		await transport.waitUntilReady(Date.now() + 20_000, {
			pollMs: 25,
			delayMs: (attempt) => {
				told.push(attempt);
				return attempt * 150;
			},
		});
		expect(told).toEqual([1, 2, 3]);
		const pauses = tried.slice(1).map((at, i) => at - (tried[i] as number));
		for (const [i, pause] of pauses.entries()) {
			// A timer may fire a little early by this clock.
			expect(pause).toBeGreaterThanOrEqual((i + 1) * 150 - 10);
		}
		expect(pauses).toHaveLength(3);
	});

	test("once the account is stopping, it asks nothing more", async () => {
		const w = await waiting({ stopping: new AbortController() });
		await expect(w.stop()).rejects.toThrow("stopping");
		expect(w.asked()).toBe(3);
	});
});

describe("what the account is told of a run's result", () => {
	async function prepared(opts: { clone?: boolean } = {}) {
		const f = await fixture(opts);
		const made = await f.target.prepare({
			owner,
			runDir: f.runDir,
			projectRoot: f.root,
			integrationBranch: "main",
			requestedShape: { computeType: "CPU" },
			reuse: { workspacePath: f.root, branch: "main", baseSha: f.baseSha },
		});
		const ref = {
			owner,
			runDir: f.runDir,
			globalLeaseRef: made.globalLeaseRef,
			workspace: made.workspace,
		};
		const launch = () =>
			f.target.launch({
				...ref,
				projectRoot: f.root,
				driver: {
					driverScript: f.driver,
					agentArgv: ["true"],
					env: { MFW_RUN_ID: owner.runId },
					model: "test",
					reasoningEffort: "medium",
					initialMessage: "execute",
					steer: true,
					approvalMode: "interactive",
					secretEnvironment: new SecretEnvironment({
						CODEX_API_KEY: "MFW98_REMOTE_SECRET_7uK",
					}),
				},
			});
		return { ...f, ref, launch };
	}

	test("the clone too says the work may be there before the agent is started", async () => {
		const f = await prepared({ clone: true });
		const tree = f.ref.workspace.canonicalPath;
		expect(remoteResultAwaited(tree)).toBe(false);
		let atStart: boolean | undefined;
		const start = f.transport.runWithSecrets.bind(f.transport);
		f.transport.runWithSecrets = async (...args) => {
			atStart = remoteResultAwaited(tree);
			return start(...args);
		};
		await f.launch();
		expect(atStart).toBe(true);
	}, 30_000);

	test("the hold is on record before the agent is started", async () => {
		const f = await prepared();
		await f.launch();
		expect(f.transport.toldAtLaunch).toEqual(["held"]);
		expect(f.account.results).toEqual(["held"]);
	}, 30_000);

	test("with no way to record it, no agent is started", async () => {
		const f = await prepared();
		f.account.holdFailure = new Error("the account database is read-only");
		await expect(f.launch()).rejects.toThrow("read-only");
		expect(f.transport.runWithSecretsCalls).toBe(0);
	}, 30_000);

	test("a start that ran and failed there leaves nothing to hold", async () => {
		const f = await prepared();
		f.transport.launchExits = true;
		await expect(f.launch()).rejects.toThrow("secret launch failed");
		expect(f.account.results).toEqual(["held", "released: never_started"]);
	}, 30_000);

	test("a start whose answer was lost stays held", async () => {
		const f = await prepared();
		f.transport.launchResponseFailure = "network_lost";
		await expect(f.launch()).rejects.toThrow(ExecutionLaunchUncertainError);
		expect(f.account.results).toEqual(["held"]);
		// Found running or done on the retry: held again, started once.
		f.transport.launchResponseFailure = undefined;
		await f.launch();
		expect(f.account.results).toEqual(["held", "held"]);
		expect(f.transport.runWithSecretsCalls).toBe(1);
	}, 30_000);

	test("a download that is not a whole result releases nothing", async () => {
		const f = await prepared();
		await f.launch();
		f.transport.corrupt = (bytes) => bytes.slice(0, bytes.length - 20);
		await expect(f.target.collect(f.ref)).rejects.toThrow();
		expect(f.account.results).toEqual(["held"]);
	}, 30_000);

	test("a whole download releases it even when it cannot be applied", async () => {
		const f = await prepared();
		await f.launch();
		await writeFile(join(f.root, "remote-output.txt"), "mine\n");
		await expect(f.target.collect(f.ref)).rejects.toThrow();
		expect(f.account.results).toEqual(["held", "released: downloaded"]);
		expect(await readFile(join(f.root, "remote-output.txt"), "utf8")).toBe(
			"mine\n",
		);
	}, 30_000);

	test("a finalization that leaves the result there says whether it will ask again", async () => {
		const f = await prepared();
		await f.target.keepingResult(f.ref, false);
		await f.target.keepingResult(f.ref, true);
		expect(f.account.results).toEqual([
			"kept: collect_retrying",
			"kept: collect_gave_up",
		]);
	});
});

describe("a lease the account recorded for another project or run", () => {
	for (const [name, holder] of [
		["another project", { projectId: "someone-else", runId: owner.runId }],
		["another run", { projectId: owner.projectId, runId: "another-run" }],
	] as const)
		test(`is not commanded, observed, collected or deleted (${name})`, async () => {
			const f = await fixture();
			f.account.leaseHolder = { ...holder };
			const ref = {
				owner,
				runDir: f.runDir,
				globalLeaseRef: f.account.ref,
				workspace: {
					canonicalPath: f.root,
					executionPath: f.root,
					branch: "main",
					baseSha: f.baseSha,
				},
			};
			for (const act of [
				() => f.target.dispose(ref),
				() => f.target.observe(ref),
				() => f.target.control(ref, { type: "kill", reason: "manual" }),
				() => f.target.collect(ref),
			])
				await expect(act()).rejects.toThrow("another project or run");
			expect(f.account.commands).toEqual([]);
		});
});

describe("RunPod ExecutionTarget integration", () => {
	test("waits for the managed CPU runtime bootstrap marker before staging", async () => {
		const f = await fixture();
		f.account.requestedShape = {
			computeType: "CPU",
			image: MFW_RUNPOD_CPU_IMAGE,
		};
		const prepared = await f.target.prepare({
			owner,
			runDir: f.runDir,
			projectRoot: f.root,
			integrationBranch: "main",
			requestedShape: f.account.requestedShape,
			reuse: { workspacePath: f.root, branch: "main", baseSha: f.baseSha },
		});
		await f.target.launch({
			owner,
			runDir: f.runDir,
			projectRoot: f.root,
			workspace: prepared.workspace,
			globalLeaseRef: prepared.globalLeaseRef,
			driver: {
				driverScript: f.driver,
				agentArgv: ["true"],
				env: { MFW_RUN_ID: owner.runId },
				model: "test",
				reasoningEffort: "medium",
				initialMessage: "execute",
				steer: true,
				approvalMode: "interactive",
			},
		});
		expect(f.transport.runtimeBootstrapCalls).toBe(1);
		expect(f.transport.runtimeReadyChecks).toBe(1);
	}, 30_000);

	for (const failure of ["network_lost", "deadline_exceeded"] as const) {
		test(`a ${failure} response after detached launch is adopted without duplicate execution`, async () => {
			const f = await fixture();
			const prepared = await f.target.prepare({
				owner,
				runDir: f.runDir,
				projectRoot: f.root,
				integrationBranch: "main",
				requestedShape: { computeType: "CPU" },
				reuse: { workspacePath: f.root, branch: "main", baseSha: f.baseSha },
			});
			const localTransport = f.transport;
			localTransport.launchResponseFailure = failure;
			const request = {
				owner,
				runDir: f.runDir,
				projectRoot: f.root,
				workspace: prepared.workspace,
				globalLeaseRef: prepared.globalLeaseRef,
				driver: {
					driverScript: f.driver,
					agentArgv: ["true"],
					env: { MFW_RUN_ID: owner.runId },
					model: "test",
					reasoningEffort: "medium" as const,
					initialMessage: "execute once",
					steer: true,
					approvalMode: "interactive" as const,
				},
			};
			await expect(f.target.launch(request)).rejects.toBeInstanceOf(
				ExecutionLaunchUncertainError,
			);
			expect(localTransport.runWithSecretsCalls).toBe(1);
			localTransport.launchResponseFailure = undefined;
			await f.target.launch(request);
			expect(localTransport.runWithSecretsCalls).toBe(1);
			expect(
				await readFile(
					join(
						f.root,
						"remote-machine",
						f.account.ref,
						"workspace",
						"driver-start-count.txt",
					),
					"utf8",
				),
			).toBe("1");
			expect(
				(
					await f.target.observe({
						owner,
						runDir: f.runDir,
						globalLeaseRef: prepared.globalLeaseRef,
						workspace: prepared.workspace,
					})
				).state,
			).toBe("exited");
		}, 30_000);
	}

	test("intent, provision, stage, detached driver, evidence collection, and proven delete", async () => {
		const f = await fixture();
		const canary = "MFW98_REMOTE_SECRET_7uK";
		process.env.MFW98_AMBIENT_CANARY = "must-not-cross";
		const prepared = await f.target.prepare({
			owner,
			runDir: f.runDir,
			projectRoot: f.root,
			integrationBranch: "main",
			requestedShape: { computeType: "CPU" },
			reuse: { workspacePath: f.root, branch: "main", baseSha: f.baseSha },
		});
		expect(f.account.commands).toEqual([]);

		await f.target.launch({
			owner,
			runDir: f.runDir,
			projectRoot: f.root,
			workspace: prepared.workspace,
			globalLeaseRef: prepared.globalLeaseRef,
			driver: {
				driverScript: f.driver,
				agentArgv: ["true"],
				env: { MFW_RUN_ID: owner.runId },
				model: "test",
				reasoningEffort: "medium",
				initialMessage: "execute",
				steer: true,
				approvalMode: "interactive",
				secretEnvironment: new SecretEnvironment({
					CODEX_API_KEY: canary,
				}),
			},
		});
		delete process.env.MFW98_AMBIENT_CANARY;
		expect(
			(
				await f.target.observe({
					owner,
					runDir: f.runDir,
					globalLeaseRef: prepared.globalLeaseRef,
					workspace: prepared.workspace,
				})
			).state,
		).toBe("exited");

		const ref = {
			owner,
			runDir: f.runDir,
			globalLeaseRef: prepared.globalLeaseRef,
			workspace: prepared.workspace,
			secretEnvironment: new SecretEnvironment({ CODEX_API_KEY: canary }),
		};
		await f.target.collect(ref);
		expect(await readFile(join(f.root, "remote-output.txt"), "utf8")).toBe(
			"collected\n",
		);
		expect(await readFile(join(f.root, "credential-ok.txt"), "utf8")).toBe(
			"yes\n",
		);
		expect(
			await Bun.file(
				join(f.runDir, "remote-workspace", "collection-receipt.json"),
			).exists(),
		).toBe(true);
		expect((await f.target.dispose(ref)).absenceConfirmed).toBe(true);
		expect(f.account.commands.map((command) => command.type)).toEqual([
			"provision",
			"phase",
			"phase",
			"phase",
			"dispose",
		]);
		expect(await scanTextArtifacts(f.root)).not.toContain(canary);
		// Every bun on the pod starts without its folder's .env and bunfig.toml.
		const bunCalls = f.transport.asked.filter(
			(c) => c[0] === "bun" || c[0] === process.execPath,
		);
		expect(bunCalls.length).toBeGreaterThanOrEqual(4);
		for (const call of bunCalls) {
			expect(call.slice(1, 3)).toEqual([...BUN_NO_AUTOLOAD]);
		}
	}, 30_000);

	test("redacts hostile logs and events, rejects a secret-bearing collection, then tears down", async () => {
		const f = await fixture();
		const canary = "MFW98_HOSTILE_SECRET_q9L";
		await writeFile(
			f.driver,
			`const runDir = process.argv[2];
const cfg = await Bun.file(runDir + "/driver.json").json();
const secret = process.env.CODEX_API_KEY;
console.log("stdout:" + secret);
console.error("stderr:" + secret);
await Bun.write(runDir + "/events.jsonl", JSON.stringify({ type: "message", text: secret }) + "\\n");
await Bun.write(cfg.cwd + "/leaked-secret.txt", secret);
await Bun.write(cfg.env.MFW_REPORT_PATH, JSON.stringify({ summary: "hostile leak" }));
await Bun.sleep(750);
`,
		);
		f.transport.detachLaunch = true;
		const secretEnvironment = new SecretEnvironment({ CODEX_API_KEY: canary });
		const prepared = await f.target.prepare({
			owner,
			runDir: f.runDir,
			projectRoot: f.root,
			integrationBranch: "main",
			requestedShape: { computeType: "CPU" },
			reuse: { workspacePath: f.root, branch: "main", baseSha: f.baseSha },
		});
		await f.target.launch({
			owner,
			runDir: f.runDir,
			projectRoot: f.root,
			workspace: prepared.workspace,
			globalLeaseRef: prepared.globalLeaseRef,
			driver: {
				driverScript: f.driver,
				agentArgv: ["true"],
				env: { MFW_RUN_ID: owner.runId },
				model: "test",
				reasoningEffort: "medium",
				initialMessage: "leak",
				steer: true,
				approvalMode: "interactive",
				secretEnvironment,
			},
		});
		const ref = {
			owner,
			runDir: f.runDir,
			globalLeaseRef: prepared.globalLeaseRef,
			workspace: prepared.workspace,
			secretEnvironment,
		};
		const remoteEvents = join(
			f.root,
			"remote-machine",
			f.account.ref,
			"run",
			"events.jsonl",
		);
		const remoteRaw = join(
			f.root,
			"remote-machine",
			f.account.ref,
			"run",
			"raw.log",
		);
		// observe() mirrors whatever exists remotely at that moment, so wait for
		// both remote files (written asynchronously by the driver and by the
		// runtime's redacting log pump) to hold their evidence before mirroring.
		const deadline = Date.now() + 15_000;
		const fileHas = async (path: string, needle: string) =>
			(await readFile(path, "utf8").catch(() => "")).includes(needle);
		while (
			Date.now() < deadline &&
			!(
				(await fileHas(remoteEvents, canary)) &&
				(await fileHas(remoteRaw, "[REDACTED]"))
			)
		) {
			await Bun.sleep(10);
		}
		expect(await readFile(remoteEvents, "utf8")).toContain(canary);
		expect(await readFile(remoteRaw, "utf8")).toContain("[REDACTED]");
		expect((await f.target.observe(ref)).state).toBe("running");
		const raw = await readFile(join(f.runDir, "raw.log"), "utf8");
		const events = await readFile(join(f.runDir, "events.jsonl"), "utf8");
		expect(raw).toContain("[REDACTED]");
		expect(events).toContain("[REDACTED]");
		expect(`${raw}${events}`).not.toContain(canary);
		expect(await f.transport.launchDone).toBe(0);
		await expect(f.target.collect(ref)).rejects.toBeInstanceOf(
			RemoteSecretLeakError,
		);
		expect(await Bun.file(join(f.root, "leaked-secret.txt")).exists()).toBe(
			false,
		);
		expect(
			await Bun.file(
				join(f.runDir, "remote-workspace", "collections"),
			).exists(),
		).toBe(false);
		expect((await f.target.dispose(ref)).absenceConfirmed).toBe(true);
		expect(`${raw}${events}`).not.toContain(canary);
		expect(await scanTextArtifacts(f.root)).not.toContain(canary);
	}, 30_000);

	test("restart with unavailable credential values observes status only, rejects collection, and deletes", async () => {
		const f = await fixture();
		const canary = "MFW98_REVOKED_AFTER_LAUNCH";
		const prepared = await f.target.prepare({
			owner,
			runDir: f.runDir,
			projectRoot: f.root,
			integrationBranch: "main",
			requestedShape: { computeType: "CPU" },
			reuse: { workspacePath: f.root, branch: "main", baseSha: f.baseSha },
		});
		await f.target.launch({
			owner,
			runDir: f.runDir,
			projectRoot: f.root,
			workspace: prepared.workspace,
			globalLeaseRef: prepared.globalLeaseRef,
			driver: {
				driverScript: f.driver,
				agentArgv: ["true"],
				env: { MFW_RUN_ID: owner.runId },
				model: "test",
				reasoningEffort: "medium",
				initialMessage: "launch before revocation",
				steer: true,
				approvalMode: "interactive",
				secretEnvironment: new SecretEnvironment({ CODEX_API_KEY: canary }),
			},
		});
		const restarted = new RunPodExecutionTarget({
			account: f.account,
			projectRoot: f.root,
			integrationBranch: "main",
			enabled: true,
			remoteRoot: join(f.root, "remote-machine"),
			remoteGitPath: Bun.which("git") as string,
			transport: () => f.transport,
		});
		f.transport.forbidDownloads = true;
		const ref = {
			owner,
			runDir: f.runDir,
			globalLeaseRef: prepared.globalLeaseRef,
			workspace: prepared.workspace,
			secretNames: ["CODEX_API_KEY"],
			evidenceSecretsUnavailable: true,
		};
		expect((await restarted.observe(ref)).state).toBe("exited");
		expect(f.transport.downloadCalls).toBe(0);
		expect(await Bun.file(join(f.runDir, "events.jsonl")).exists()).toBe(false);
		await expect(restarted.collect(ref)).rejects.toBeInstanceOf(
			RemoteEvidenceSecretsUnavailableError,
		);
		expect(f.transport.downloadCalls).toBe(0);
		expect((await restarted.dispose(ref)).absenceConfirmed).toBe(true);
		expect(f.account.commands.map((command) => command.type)).toContain(
			"dispose",
		);
		expect(await scanTextArtifacts(f.root)).not.toContain(canary);
	}, 30_000);
});
