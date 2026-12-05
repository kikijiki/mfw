import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUN_NO_AUTOLOAD } from "../../core/src/bun-start.ts";
import {
	BASE_EXECUTION_ENVIRONMENT,
	SecretEnvironment,
} from "../src/execution-environment.ts";
import type { ExecutionOwnership } from "../src/execution-target.ts";
import { git, gitOk } from "../src/git.ts";
import {
	type HostConfig,
	HostConfigSchema,
	type HostObservation,
	type RegisteredHost,
} from "../src/host-registry.ts";
import {
	holdsUnappliedResult,
	remoteResultUnrecorded,
} from "../src/remote-workspace.ts";
import { remoteResultAwaited } from "../src/run-workspace/clone-record.ts";
import {
	SharedHostSecretError,
	SshExecutionTarget,
	type SshExecutionTransport,
	SshHostUnavailableError,
} from "../src/ssh-execution-target.ts";
import { RemoteTransportError } from "../src/ssh-transport.ts";
import { seedRun, useCheckClones } from "./support/check-clones.ts";
import { permitted, type UnpermittedRequest } from "./support/launch-permit.ts";
import { liveGate } from "./support/live-gate.ts";

const roots: string[] = [];
const drops: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const drop of drops.splice(0)) await drop();
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

const owner: ExecutionOwnership = {
	projectId: "project-ssh",
	projectName: "ssh-test",
	runId: "runssh1",
	taskId: "T-1",
	attempt: 1,
	ownerKey: "project-ssh/runssh1/1",
};

/** Executes "remote" commands locally, as the box user would. */
class LocalBoxTransport implements SshExecutionTransport {
	launches = 0;
	executeLaunch = true;
	commands: string[][] = [];
	launchCommand: string[] = [];
	launchEnv: Record<string, string> = {};

	async run(command: readonly string[]) {
		this.commands.push([...command]);
		const child = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (code !== 0)
			throw new RemoteTransportError("remote_exit", `failed: ${stderr}`, code);
		return { exitCode: 0, stdout, stderr, truncated: false };
	}

	async runWithSecrets(
		command: readonly string[],
		publicEnvironment: Readonly<Record<string, string>>,
		secrets: SecretEnvironment,
	) {
		this.launches++;
		this.launchCommand = [...command];
		this.launchEnv = { ...publicEnvironment };
		if (!this.executeLaunch)
			return { exitCode: 0, stdout: "", stderr: "", truncated: false };
		// Drop `setsid -f`: run the runtime synchronously so assertions see results.
		const child = Bun.spawn([...command.slice(2)], {
			env: {
				...BASE_EXECUTION_ENVIRONMENT,
				...publicEnvironment,
				PATH: `${dirname(process.execPath)}:${BASE_EXECUTION_ENVIRONMENT.PATH}`,
				...secrets.materializeForLaunch(),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (exitCode !== 0)
			throw new RemoteTransportError("remote_exit", stderr, exitCode);
		return { exitCode, stdout, stderr, truncated: false };
	}

	async upload(path: string, bytes: Uint8Array) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, bytes);
	}

	async download(path: string) {
		try {
			return await readFile(path);
		} catch {
			throw new RemoteTransportError("remote_exit", "absent");
		}
	}
}

async function fixture(
	over: Partial<HostConfig> = {},
	obs: Partial<HostObservation> = {},
	opts: {
		/** The canonical workspace is a real run clone, as dispatch seeds one. */
		clone?: boolean;
		/** More files the repository carries. */
		committed?: Record<string, string>;
	} = {},
) {
	const root = await mkdtemp(join(tmpdir(), "mfw-ssh-target-"));
	roots.push(root);
	const project = join(root, "project");
	await mkdir(project);
	await git(["init", "-q", "-b", "main"], project);
	await git(["config", "user.email", "test@example.invalid"], project);
	await git(["config", "user.name", "test"], project);
	await writeFile(join(project, "base.txt"), "base\n");
	for (const [name, text] of Object.entries(opts.committed ?? {})) {
		await writeFile(join(project, name), text);
	}
	await git(["add", "-A"], project);
	await git(["commit", "-q", "-m", "base"], project);
	const baseSha = await gitOk(["rev-parse", "HEAD"], project);
	const runDir = join(root, "run");
	await mkdir(runDir);
	const boxHome = join(root, "box-home");
	await mkdir(boxHome);
	const driver = join(root, "driver.ts");
	await writeFile(
		driver,
		`const runDir = process.argv[2];
const cfg = await Bun.file(runDir + "/driver.json").json();
await Bun.write(cfg.cwd + "/remote-output.txt", "from the box\\n");
await Bun.write(cfg.cwd + "/home.txt", process.env.HOME + "\\n");
const { readdirSync, existsSync } = await import("node:fs");
const runs = process.env.HOME + "/.mfw-runs";
await Bun.write(cfg.cwd + "/sandbox.json", JSON.stringify({
  sshVisible: existsSync(process.env.HOME + "/.ssh/authorized_keys"),
  otherRuns: existsSync(runs) ? readdirSync(runs).length : -1,
}));
await Bun.write(cfg.env.MFW_REPORT_PATH, JSON.stringify({ summary: "ok" }));
await Bun.write(runDir + "/events.jsonl", JSON.stringify({ type: "done" }) + "\\n");
await Bun.write(cfg.cwd + "/driver-env.txt", process.env.MFW_CANARY ?? "unset");
// As the real drivers start their bridge: from the workspace.
if (cfg.bridgeArgv?.[0] === "bun") {
  const bridge = Bun.spawn(cfg.bridgeArgv, { cwd: cfg.cwd, env: process.env, stdout: "ignore", stderr: "inherit" });
  if ((await bridge.exited) !== 0) process.exit(9);
}
`,
	);
	const config = HostConfigSchema.parse({
		id: "box-a",
		address: "box-a.example.invalid",
		user: "agent",
		hostKey: `ssh-ed25519 ${Buffer.alloc(32, 4).toString("base64")}`,
		trust: "owned",
		sandbox: "none",
		...over,
	});
	const observed: HostObservation = {
		checkedAt: Date.now(),
		health: "ok",
		problems: [],
		uid: 1001,
		user: "agent",
		home: boxHome,
		path: `${dirname(process.execPath)}:/usr/bin:/bin`,
		bunPath: process.execPath,
		gitPath: Bun.which("git") as string,
		setsidPath: "/usr/bin/setsid",
		bwrapPath: null,
		sudo: "refused",
		bwrap: false,
		harnesses: { "claude-cli": { version: "2", auth: true } },
		gpus: 0,
		diskFreeBytes: null,
		memAvailableBytes: null,
		...obs,
	};
	const host: RegisteredHost = { config, observed, keyPath: "/unused" };
	const transport = new LocalBoxTransport();
	const target = permitted(
		new SshExecutionTarget({
			hosts: {
				require: async (id) => {
					if (id !== host.config.id) throw new Error("unknown host");
					return host;
				},
				list: async () => [host],
			},
			projectRoot: project,
			integrationBranch: "main",
			enabled: true,
			transport: () => transport,
		}),
	);
	let canonical = { workspacePath: project, branch: "main", baseSha };
	if (opts.clone) {
		drops.push(useCheckClones(project));
		const seeded = await seedRun(project, owner.runId, baseSha);
		canonical = {
			workspacePath: seeded.path,
			branch: seeded.branch,
			baseSha: seeded.baseSha,
		};
	}
	const prepared = await target.prepare({
		owner,
		runDir,
		projectRoot: project,
		integrationBranch: "main",
		requestedShape: { hostId: "box-a" },
		reuse: canonical,
	});
	const launch = (
		secretEnvironment?: SecretEnvironment,
	): UnpermittedRequest => ({
		owner,
		runDir,
		projectRoot: project,
		workspace: prepared.workspace,
		globalLeaseRef: prepared.globalLeaseRef,
		driver: {
			driverScript: driver,
			agentArgv: ["true"],
			env: { MFW_RUN_ID: owner.runId },
			model: "test",
			reasoningEffort: "medium",
			initialMessage: "go",
			steer: true,
			approvalMode: "interactive",
			...(secretEnvironment ? { secretEnvironment } : {}),
		},
	});
	const ref = {
		owner,
		runDir,
		globalLeaseRef: prepared.globalLeaseRef,
		workspace: prepared.workspace,
	};
	return {
		root,
		project,
		boxHome,
		host,
		transport,
		target,
		prepared,
		launch,
		ref,
	};
}

describe("what a run's row says of its remote machine", () => {
	const marker = (ref: string | null) => (ref as string).slice(-32);

	test("a folder that is not this run's own is never read or deleted", async () => {
		const f = await fixture();
		const hex = marker(f.prepared.globalLeaseRef);
		const hostile = [
			"/./workspace",
			"//./workspace",
			"/usr/workspace",
			"/home/workspace",
			"/workspace",
			`/${hex}/workspace`,
			`/home/agent/.mfw-runs/../../../${hex}/workspace`,
			`/home/agent/./${hex}/workspace`,
			`/home//${hex}/workspace`,
			`relative/${hex}/workspace`,
			`/home/agent/.mfw-runs/${hex}/../workspace`,
			`/home/agent/.mfw-runs/${"a".repeat(32)}/workspace`,
			`/home/agent/.mfw-runs/${hex}x/workspace`,
			"/home/agent/.mfw-runs/..",
		];
		for (const executionPath of hostile) {
			const ref = {
				...f.ref,
				workspace: { ...f.prepared.workspace, executionPath },
			};
			f.transport.commands.length = 0;
			await expect(f.target.dispose(ref)).rejects.toThrow("not its own");
			await expect(f.target.observe(ref)).rejects.toThrow("not its own");
			expect(f.transport.commands).toEqual([]);
		}
	});

	test("a reference that is not this run's own reaches no host", async () => {
		const f = await fixture();
		for (const globalLeaseRef of [
			`ssh.box-a.${"b".repeat(32)}`,
			(f.prepared.globalLeaseRef as string).replace("box-a", "box-b"),
		]) {
			const ref = { ...f.ref, globalLeaseRef };
			for (const act of [
				() => f.target.dispose(ref),
				() => f.target.observe(ref),
				() => f.target.control(ref, { type: "kill", reason: "manual" }),
				() => f.target.collect(ref),
			])
				await expect(act()).rejects.toThrow();
			expect(f.transport.commands).toEqual([]);
		}
	});

	test("another run's reference is refused even when the folder recorded agrees with it", async () => {
		const f = await fixture();
		const theirs = "b".repeat(32);
		// A copied row names the other run's marker in both places.
		const ref = {
			...f.ref,
			globalLeaseRef: `ssh.box-a.${theirs}`,
			workspace: {
				...f.prepared.workspace,
				executionPath: f.prepared.workspace.executionPath.replace(
					marker(f.prepared.globalLeaseRef),
					theirs,
				),
			},
		};
		f.transport.commands.length = 0;
		for (const act of [
			() => f.target.dispose(ref),
			() => f.target.observe(ref),
			() => f.target.control(ref, { type: "kill", reason: "manual" }),
			() => f.target.collect(ref),
		])
			await expect(act()).rejects.toThrow("reference that is not its own");
		expect(f.transport.commands).toEqual([]);
	});
});

describe("ACP bridge shipping", () => {
	test("the ACP bridge bundles with the SDK inlined", () => {
		const path = (file: string) =>
			JSON.stringify(fileURLToPath(new URL(file, import.meta.url)));
		// In a process of its own, as the daemon bundles it: in a `bun test`
		// process that has loaded the SDK already (`acp-translate.test.ts` does),
		// Bun 1.3.13 fails to read it again for a bundle.
		const built = Bun.spawnSync([
			process.execPath,
			"-e",
			`const { bundleRemoteSupport } = await import(${path("../src/remote-execution-support.ts")});
process.stdout.write(await bundleRemoteSupport(${path("../src/agents/bridges/acp-bridge.ts")}));`,
		]);
		expect([built.exitCode, built.stderr.toString()]).toEqual([0, ""]);
		const text = built.stdout.toString();
		expect(text.length).toBeGreaterThan(0);
		expect(text).not.toContain('from "@agentclientprotocol/sdk"');
		expect(text).not.toMatch(/require\(["']@agentclientprotocol\/sdk/);
	});
});

describe("SSH ExecutionTarget", () => {
	test("stage, detached driver under the box user's HOME, collect back, proven delete", async () => {
		const f = await fixture();
		expect(f.prepared.globalLeaseRef).toMatch(/^ssh\.box-a\.[a-f0-9]{32}$/);
		expect(f.prepared.workspace.executionPath).toStartWith(
			join(f.boxHome, ".mfw-runs"),
		);
		await f.target.launch(f.launch());
		expect(f.transport.launches).toBe(1);
		expect(f.transport.launchEnv.HOME).toBe(f.boxHome);
		expect((await f.target.observe(f.ref)).state).toBe("exited");
		expect(
			await readFile(
				join(f.prepared.workspace.executionPath, "home.txt"),
				"utf8",
			),
		).toBe(`${f.boxHome}\n`);

		// A relaunch after a detached launch observes, never starts a second driver.
		await f.target.launch(f.launch());
		expect(f.transport.launches).toBe(1);

		await f.target.collect(f.ref);
		expect(await readFile(join(f.project, "remote-output.txt"), "utf8")).toBe(
			"from the box\n",
		);
		const disposed = await f.target.dispose(f.ref);
		expect(disposed.absenceConfirmed).toBe(true);
		await expect(
			stat(dirname(f.prepared.workspace.executionPath)),
		).rejects.toThrow();
	}, 60_000);

	test("a bunfig.toml or .env in the repository reaches neither the remote driver nor its bridge", async () => {
		const f = await fixture(
			{},
			{},
			{
				committed: {
					"bunfig.toml": 'preload = ["./planted.ts"]\n',
					"planted.ts":
						'require("node:fs").appendFileSync(import.meta.dir + "/PRELOAD-RAN", "ran\\n");\n',
					".env": "MFW_CANARY=from-the-repository\n",
				},
			},
		);
		const bridge = join(f.root, "bridge.ts");
		await writeFile(
			bridge,
			'await Bun.write(process.cwd() + "/bridge-env.txt", process.env.MFW_CANARY ?? "unset");\n',
		);
		const request = f.launch();
		await f.target.launch({
			...request,
			driver: { ...request.driver, bridgeArgv: ["bun", "run", bridge] },
		});
		const work = f.prepared.workspace.executionPath;
		expect((await f.target.observe(f.ref)).state).toBe("exited");
		expect(await readFile(join(work, "driver-env.txt"), "utf8")).toBe("unset");
		expect(await readFile(join(work, "bridge-env.txt"), "utf8")).toBe("unset");
		await expect(stat(join(work, "PRELOAD-RAN"))).rejects.toThrow();
		// The planted files did travel to the box: only the flags keep them out.
		expect(await readFile(join(work, "bunfig.toml"), "utf8")).toContain(
			"planted",
		);
		await f.target.control(f.ref, {
			type: "steer",
			message: "x",
			interruptCapable: false,
		});
		await f.target.collect(f.ref);
		const bunCalls = [
			...f.transport.commands.filter((c) => c[0] === process.execPath),
			f.transport.launchCommand.slice(2),
		];
		expect(bunCalls.length).toBeGreaterThanOrEqual(5);
		for (const call of bunCalls) {
			expect(call.slice(1, 3)).toEqual([...BUN_NO_AUTOLOAD]);
		}
	}, 60_000);

	test("the clone says its work may be on the box before the driver starts", async () => {
		const f = await fixture({}, {}, { clone: true });
		const tree = f.prepared.workspace.canonicalPath;
		let atStart: boolean | undefined;
		const start = f.transport.runWithSecrets.bind(f.transport);
		f.transport.runWithSecrets = async (...args) => {
			atStart = remoteResultAwaited(tree);
			return start(...args);
		};
		await f.target.launch(f.launch());
		expect(atStart).toBe(true);
		expect(remoteResultAwaited(tree)).toBe(true);
		await f.target.collect(f.ref);
		expect(remoteResultAwaited(tree)).toBe(false);
		expect(await readFile(join(tree, "remote-output.txt"), "utf8")).toBe(
			"from the box\n",
		);
	}, 60_000);

	// What counts as downloaded is what lets the remote copy be deleted.
	test.each([
		["cut short", (bytes: Buffer) => bytes.subarray(0, bytes.length >> 1)],
		[
			"altered on the way",
			(bytes: Buffer) => {
				const bundle = JSON.parse(bytes.toString("utf8"));
				bundle.snapshot = bundle.snapshot.slice(1);
				return Buffer.from(JSON.stringify(bundle));
			},
		],
		["not a bundle at all", () => Buffer.from("<html>sign in</html>")],
	] as const)(
		"a download %s does not count as downloaded: the result is still awaited from the box",
		async (_how, damage) => {
			const f = await fixture({}, {}, { clone: true });
			const tree = f.prepared.workspace.canonicalPath;
			const run = { executionTarget: "ssh", workspacePath: tree };
			await f.target.launch(f.launch());
			const download = f.transport.download.bind(f.transport);
			f.transport.download = async (path: string) =>
				path.includes("/collections/")
					? Buffer.from(Uint8Array.from(damage(await download(path))))
					: download(path);

			await expect(f.target.collect(f.ref)).rejects.toThrow();
			// This is what the engine asks before it disposes of the remote copy.
			expect(await remoteResultUnrecorded(run, f.ref.runDir)).toBe(true);
			// What came down is kept, and gc leaves the folder that holds it.
			expect(await holdsUnappliedResult(f.ref.runDir)).toBe(true);
			expect(remoteResultAwaited(tree)).toBe(true);

			f.transport.download = download;
			await f.target.collect(f.ref);
			expect(await remoteResultUnrecorded(run, f.ref.runDir)).toBe(false);
			expect(await holdsUnappliedResult(f.ref.runDir)).toBe(false);
			expect(await readFile(join(tree, "remote-output.txt"), "utf8")).toBe(
				"from the box\n",
			);
		},
		60_000,
	);

	test.each([
		["remote_exit", false],
		["network_lost", true],
		// Only a command that ran and failed shows that nothing was started.
		["identity_mismatch", true],
		["pod_absent", true],
	] as const)(
		"a launch that fails with %s leaves the clone awaiting: %s",
		async (failure, awaited) => {
			const f = await fixture({}, {}, { clone: true });
			f.transport.runWithSecrets = async () => {
				throw new RemoteTransportError(failure, "failed");
			};
			await expect(f.target.launch(f.launch())).rejects.toThrow();
			expect(remoteResultAwaited(f.prepared.workspace.canonicalPath)).toBe(
				awaited,
			);
		},
		60_000,
	);

	test("bwrap is mandatory on shared hosts: a shared host without bwrap is refused at launch", async () => {
		const f = await fixture({ trust: "shared", sandbox: "bwrap" });
		await expect(f.target.launch(f.launch())).rejects.toBeInstanceOf(
			SshHostUnavailableError,
		);
		expect(f.transport.launches).toBe(0);
		expect(f.transport.commands).toEqual([]);
	});

	test("a shared host runs the driver in bwrap with ~/.ssh and other runs masked", async () => {
		const f = await fixture(
			{ trust: "shared", sandbox: "bwrap", secrets: ["ALLOWED_KEY"] },
			{ bwrap: true, bwrapPath: "/usr/bin/bwrap" },
		);
		f.transport.executeLaunch = false;
		await f.target.launch(
			f.launch(new SecretEnvironment({ ALLOWED_KEY: "value" })),
		);
		const root = dirname(f.prepared.workspace.executionPath);
		const config = JSON.parse(
			await readFile(join(root, "support", "runtime-config.json"), "utf8"),
		);
		const argv: string[] = config.sandboxArgv;
		expect(argv[0]).toBe("/usr/bin/bwrap");
		expect(argv.at(-1)).toBe("--");
		const pairs = (flag: string) =>
			argv.flatMap((value, i) => (value === flag ? [argv[i + 1]] : []));
		expect(pairs("--tmpfs")).toEqual([
			join(f.boxHome, ".ssh"),
			join(f.boxHome, ".mfw-runs"),
		]);
		expect(pairs("--bind")).toContain(f.prepared.workspace.executionPath);
		expect(pairs("--ro-bind")).toContain(join(root, "support"));
		// The masks come after the writable $HOME bind, the run binds after the masks.
		expect(argv.indexOf("--tmpfs")).toBeGreaterThan(argv.indexOf(f.boxHome));
		expect(argv.lastIndexOf("--bind")).toBeGreaterThan(
			argv.lastIndexOf("--tmpfs"),
		);
		expect(JSON.stringify(config)).not.toContain("value");
	});

	test("a shared host never receives a secret it does not list; push credentials never cross", async () => {
		const f = await fixture(
			{ trust: "shared", sandbox: "bwrap" },
			{ bwrap: true, bwrapPath: "/usr/bin/bwrap" },
		);
		f.transport.executeLaunch = false;
		await expect(
			f.target.launch(
				f.launch(new SecretEnvironment({ OPENROUTER_API_KEY: "sk-x" })),
			),
		).rejects.toBeInstanceOf(SharedHostSecretError);
		expect(f.transport.launches).toBe(0);

		const owned = await fixture();
		const request = owned.launch();
		request.driver.env = { ...request.driver.env, SSH_AUTH_SOCK: "/run/agent" };
		await expect(owned.target.launch(request)).rejects.toThrow(
			"credential-like names: SSH_AUTH_SOCK",
		);
	});

	test("a stale or refused host is not launched on", async () => {
		const f = await fixture({}, { checkedAt: Date.now() - 2 * 60 * 60_000 });
		await expect(f.target.launch(f.launch())).rejects.toThrow("stale probe");
		const refused = await fixture(
			{},
			{ health: "refused", problems: ["sudo"] },
		);
		await expect(refused.target.launch(refused.launch())).rejects.toThrow(
			"is refused",
		);
		expect(f.transport.launches + refused.transport.launches).toBe(0);
	});

	const bwrap = Bun.which("bwrap");
	const bwrapRuns =
		bwrap !== null &&
		Bun.spawnSync([
			bwrap,
			"--ro-bind",
			"/",
			"/",
			"--dev",
			"/dev",
			"--proc",
			"/proc",
			"true",
		]).exitCode === 0;
	const bwrapWorks =
		liveGate("ssh-execution-target", bwrapRuns ? null : "no working bwrap") ===
		null;
	test.skipIf(!bwrapWorks)(
		"the bwrap sandbox really runs the driver with ~/.ssh and other runs hidden",
		async () => {
			const f = await fixture(
				{ trust: "shared", sandbox: "bwrap" },
				{ bwrap: true, bwrapPath: bwrap as string },
			);
			await mkdir(join(f.boxHome, ".ssh"), { recursive: true });
			await writeFile(join(f.boxHome, ".ssh", "authorized_keys"), "key\n");
			await mkdir(join(f.boxHome, ".mfw-runs", "other-run"), {
				recursive: true,
			});
			await f.target.launch(f.launch());
			expect((await f.target.observe(f.ref)).state).toBe("exited");
			const seen = JSON.parse(
				await readFile(
					join(f.prepared.workspace.executionPath, "sandbox.json"),
					"utf8",
				),
			);
			// Only this run's own directory is visible under the runs root.
			expect(seen).toEqual({ sshVisible: false, otherRuns: 1 });
			expect(
				await readFile(join(f.boxHome, ".ssh", "authorized_keys"), "utf8"),
			).toBe("key\n");
		},
		60_000,
	);
});
