import { chmodSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { boot, type ProjectConfig } from "@mfw/daemon/boot";
import { git, gitOk } from "@mfw/daemon/git";
import type { ProjectChecks } from "@mfw/daemon/landing-checks";
import { silentLogger } from "@mfw/daemon/log";
import {
	configureRunWorkspace,
	createRunWorkspace,
	runWorkspaceOptions,
} from "@mfw/daemon/run-workspace/factory";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { engineKv, events, mergeJobs, runs } from "@mfw/db/schema";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { asc, eq } from "drizzle-orm";
import superjson from "superjson";
import { BUN_NO_AUTOLOAD } from "../../core/src/bun-start.ts";
import { mutateConfig } from "../../daemon/src/config.ts";
import { createCheckSandbox } from "../../daemon/src/containment/check-sandbox.ts";
import { STUB_BRAIN } from "../../daemon/test/support/brain-spawn.ts";
import { cagedSteps } from "../../daemon/test/support/caged-launch.ts";
import { useHostSnapshots } from "../../daemon/test/support/host-snapshot.ts";
import { appRouter } from "../src/root.ts";
import type { Context } from "../src/trpc.ts";

/**
 * The real composition root on a real git project: TaskService, ReviewService,
 * the merge queue, the lifecycle service and the board as `boot` wires them,
 * and the real router served over HTTP. A run is a real private clone with a
 * real commit, imported by the host's own fetch; only the agent that would
 * have written the commit is absent.
 */

export type Principal = NonNullable<Context["principal"]>;

export interface SeededRun {
	runId: string;
	taskId: string;
	tip: string;
	file: string;
}

interface ApiReply {
	status: number;
	code: string | null;
	message: string | null;
	data: unknown;
}

/** A project's entry, its checks included. */
export type ProjectEntry = Partial<ProjectConfig> & Partial<ProjectChecks>;

export interface DaemonOptions {
	/** Run the supervisor's own loop at this interval, as a serving daemon
	 *  does. Absent: nothing runs unless the test calls it. */
	supervisorIntervalMs?: number;
	maintenanceEveryNPasses?: number;
	/** The project's entry as the next boot reads it, over the usual one. */
	project?: ProjectEntry;
	/**
	 * By default the fixture's project is one its owner added, so its checks
	 * are accepted from the first boot. True: as found after an upgrade, with
	 * nobody having accepted them.
	 */
	projectNeverAccepted?: boolean;
	/**
	 * Run `run` checks for real: bwrap, probe, gate and launch, with only the
	 * systemd layer a stand-in (`cagedSteps`). Without it the production sandbox
	 * refuses on a host with no systemd user manager.
	 */
	liveChecks?: boolean;
}

/** Where live-sandbox fixtures live: a check's tree cannot be under tmpfs scratch. */
const LIVE_FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");

function useCagedChecks(
	svc: ProjectServices,
	root: string,
	home: string,
): void {
	const shim = join(home, "systemd-run-shim");
	writeFileSync(
		shim,
		'#!/bin/sh\nwhile [ "$#" -gt 0 ]; do a="$1"; shift; [ "$a" = "--" ] && break; done\nexec "$@"\n',
	);
	chmodSync(shim, 0o755);
	const workspaces = runWorkspaceOptions(root);
	if (!workspaces) throw new Error("project is not attached");
	configureRunWorkspace(root, {
		...workspaces,
		checkRunner: createCheckSandbox({
			db: svc.handle.db,
			mfwHome: realpathSync(home),
			projectRoot: root,
			stateDir: join(root, ".mfw"),
			steps: cagedSteps({
				home: join(home, "fake-user-home"),
				path: process.env.PATH ?? "",
				shim,
			}),
		}),
	});
}

/** One daemon on the project, as production starts it. */
export async function bootDaemon(
	root: string,
	home: string,
	options: DaemonOptions = {},
): Promise<Orchestrator> {
	const loop = options.supervisorIntervalMs;
	const daemon: Orchestrator = await boot({
		projects: [
			{
				name: "demo",
				root,
				integrationBranch: "main",
				approvalMode: "interactive",
				assistance: { changeReview: "human" },
				brain: STUB_BRAIN,
				...(loop === undefined ? {} : { schedulerAutostart: false }),
				...options.project,
			},
		],
		mfwHome: home,
		sandboxPreflight: async () => null,
		autostart: loop !== undefined,
		...(loop === undefined ? {} : { supervisorIntervalMs: loop }),
		...(options.maintenanceEveryNPasses === undefined
			? {}
			: { maintenanceEveryNPasses: options.maintenanceEveryNPasses }),
		log: silentLogger(),
	});
	useHostSnapshots(root);
	// No agent was ever launched, so there is no session to prove dead.
	const workspaces = runWorkspaceOptions(root);
	if (!workspaces) throw new Error("project is not attached");
	configureRunWorkspace(root, {
		...workspaces,
		assertProcessesDead: async () => {},
	});
	if (options.liveChecks) useCagedChecks(daemon.get("demo"), root, home);
	return daemon;
}

export async function lifecycleFixture(options: DaemonOptions = {}) {
	if (options.liveChecks) await mkdir(LIVE_FIXTURES, { recursive: true });
	const dir = realpathSync(
		await mkdtemp(
			join(options.liveChecks ? LIVE_FIXTURES : tmpdir(), "mfw-lifecycle-"),
		),
	);
	const root = join(dir, "project");
	const home = join(dir, "home");
	await mkdir(join(root, ".mfw"), { recursive: true });
	await mkdir(home, { recursive: true });
	await git(["init", "-q", "-b", "main"], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "README.md"), "# lifecycle\n");
	await writeFile(join(root, ".mfw/AGENTS.md"), "rules\n");
	await git(["add", "-A"], root);
	await git(["commit", "-q", "-m", "init"], root);

	// As in production, where what a daemon boots with is what its config file
	// says: project checks the test sets are written there first.
	const { mergeChecks, checkPrefix } = options.project ?? {};
	if (mergeChecks !== undefined || checkPrefix !== undefined)
		await mutateConfig(home, (config) => {
			config.projects = [
				{
					name: "demo",
					root,
					mergeChecks,
					checkPrefix: checkPrefix ?? undefined,
				},
			];
		});

	let booted = options;
	const start = () => bootDaemon(root, home, booted);
	let orchestrator = await start();
	let svc: ProjectServices = orchestrator.get("demo");
	// What adding a project through the app does, once: never on a restart.
	if (!options.projectNeverAccepted)
		await (
			svc.mergeQueue as { ownerAcceptsProjectChecks?: () => Promise<void> }
		).ownerAcceptsProjectChecks?.();

	/**
	 * Stop the daemon and start another on the same project. A tick left hanging
	 * on the old one never resumes: to the new daemon that is a killed process.
	 * `project` is what its config says from then on.
	 */
	const restart = async (
		whileDown?: () => Promise<void> | void,
		project?: ProjectEntry,
	) => {
		await orchestrator.shutdown();
		await whileDown?.();
		if (project) booted = { ...booted, project };
		orchestrator = await start();
		svc = orchestrator.get("demo");
	};

	/** An edit of the board made by the real CLI, outside the daemon. */
	const mfwb = (...args: string[]) => {
		const cli = join(import.meta.dir, "../../board/src/cli.ts");
		const r = Bun.spawnSync(
			[
				process.execPath,
				...BUN_NO_AUTOLOAD,
				cli,
				"--config",
				join(root, "board.yaml"),
				...args,
			],
			{ cwd: root },
		);
		if (r.exitCode !== 0)
			throw new Error(`mfwb ${args.join(" ")}: ${r.stderr}${r.stdout}`);
		return r.stdout.toString();
	};

	let principal: Principal = { kind: "owner", id: "o1", sessionId: "s1" };
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req) =>
			fetchRequestHandler({
				endpoint: "/trpc",
				req,
				router: appRouter,
				createContext: () =>
					({
						orchestrator,
						principal,
						tokenAudit: {
							begin: async () => 1,
							finish: async () => {},
							refuse: async () => {},
						},
					}) as Context,
			}),
	});

	/**
	 * What the review screen sends with an approval: the commit it shows and the
	 * checks. A change it cannot show has no commit, so one that is nowhere goes
	 * instead. What the caller writes is sent as written: a commit of its own
	 * (with the files it names), or `checksHash: undefined`, an approval that
	 * names no checks.
	 */
	const asShown = async (path: string, input: object): Promise<object> => {
		if (path !== "tasks.approve") return input;
		const { id } = input as { id: string };
		const shown = await svc.review.bundle(id).catch(() => null);
		const change = shown?.change;
		return {
			...(shown?.checkPlan ? { checksHash: shown.checkPlan.hash } : {}),
			...("commit" in input
				? {}
				: {
						commit: change?.state === "read" ? change.commit : "0".repeat(40),
						// The files the screen cannot show, each acknowledged.
						unshown:
							shown?.files.filter((x) => x.unshown).map((x) => x.key) ?? [],
					}),
			...input,
		};
	};

	/** One mutation over HTTP, as the web client sends it. */
	const api = async (path: string, input: object): Promise<ApiReply> => {
		const sent = await asShown(path, input);
		const res = await fetch(`http://127.0.0.1:${server.port}/trpc/${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(superjson.serialize({ project: "demo", ...sent })),
		});
		const body = (await res.json()) as {
			result?: { data: { json: unknown } };
			error?: { json: { message: string; data: { code: string } } };
		};
		return {
			status: res.status,
			code: body.error?.json.data.code ?? null,
			message: body.error?.json.message ?? null,
			data: body.result?.data.json ?? null,
		};
	};

	/** One query over HTTP, as the web client reads it. */
	const query = async (path: string, input: object): Promise<unknown> => {
		const sent = encodeURIComponent(
			JSON.stringify(superjson.serialize({ project: "demo", ...input })),
		);
		const res = await fetch(
			`http://127.0.0.1:${server.port}/trpc/${path}?input=${sent}`,
		);
		const body = (await res.json()) as {
			result?: { data: { json: unknown } };
			error?: { json: { message: string } };
		};
		if (!body.result)
			throw new Error(`${path}: ${res.status} ${body.error?.json.message}`);
		return body.result.data.json;
	};

	const ok = async (path: string, input: object): Promise<unknown> => {
		const reply = await api(path, input);
		if (reply.status !== 200)
			throw new Error(`${path}: ${reply.status} ${reply.message}`);
		return reply.data;
	};

	/** Approve as the review screen does (`asShown`). */
	const approveReply = (id: string): Promise<ApiReply> =>
		api("tasks.approve", { id });

	const approve = async (id: string): Promise<unknown> => {
		const reply = await approveReply(id);
		if (reply.status !== 200)
			throw new Error(`tasks.approve: ${reply.status} ${reply.message}`);
		return reply.data;
	};

	let seeded = 0;
	/** A finished, imported task run on `taskId`: its commit adds one file. */
	const seedRun = async (
		taskId: string,
		over: {
			file?: string;
			content?: string;
			state?: "completed";
			/** What else the agent does in its tree before committing. */
			prepare?: (tree: string) => Promise<void>;
		} = {},
	): Promise<SeededRun> => {
		const n = ++seeded;
		const file = over.file ?? `work-${n}.txt`;
		const run = await svc.registry.create({
			kind: "task",
			taskId,
			label: `work ${n}`,
			model: "sonnet",
			cwd: root,
		});
		const workspace = createRunWorkspace(root);
		const handle = await workspace.seed(run.id);
		await writeFile(join(handle.path, file), over.content ?? `work ${n}\n`);
		await over.prepare?.(handle.path);
		// The agent's own git, outside the host runner (which refuses a run tree).
		const agentGit = (...args: string[]) => {
			const r = Bun.spawnSync(
				[
					"git",
					"-c",
					"user.email=a@a",
					"-c",
					"user.name=agent",
					// No detached housekeeping: nothing of the "agent" outlives its call.
					"-c",
					"maintenance.auto=false",
					"-c",
					"gc.auto=0",
					...args,
				],
				{
					cwd: handle.path,
					env: {
						...process.env,
						GIT_DIR: join(handle.path, "..", "git"),
						GIT_WORK_TREE: handle.path,
					},
				},
			);
			if (r.exitCode !== 0) throw new Error(r.stderr.toString());
		};
		agentGit("add", "-A");
		agentGit("commit", "-q", "-m", `work ${n}`);
		const imported = await workspace.fetchResult(handle);
		if (!imported.sha) throw new Error(`import failed: ${imported.failure}`);
		await svc.handle.db
			.update(runs)
			.set({
				branch: handle.branch,
				baseSha: handle.baseSha,
				workspacePath: handle.path,
				integrationBranch: "main",
				verifiedSha: imported.sha,
				// Distinct start times: "newest run" is decided by them.
				startedAt: new Date(),
			})
			.where(eq(runs.id, run.id));
		await svc.registry.finish(run.id, over.state ?? "completed");
		return { runId: run.id, taskId, tip: imported.sha, file };
	};

	/** A task waiting in review with one finished run. */
	const seedReview = async (
		title = "do the work",
		over: {
			file?: string;
			content?: string;
			prepare?: (tree: string) => Promise<void>;
		} = {},
	): Promise<SeededRun> => {
		// The owner's own task.
		const task = await svc.tasks.create(
			{ title, status: "review", readyMode: "manual" },
			{ by: "owner" },
		);
		return seedRun(task.id, over);
	};

	/**
	 * A task in review whose run's work the host holds, with no run workspace
	 * behind it: a discard finds nothing to remove.
	 */
	const seedBranchRun = async (): Promise<SeededRun> => {
		const n = ++seeded;
		const branch = `mfw/bare-${n}`;
		const file = `bare-${n}.txt`;
		const tree = join(dir, `bare-${n}`);
		await gitOk(["worktree", "add", "-q", "-b", branch, tree, "main"], root);
		await writeFile(join(tree, file), "bare\n");
		await gitOk(["add", "-A"], tree);
		await gitOk(["commit", "-q", "-m", `bare ${n}`], tree);
		const tip = await gitOk(["rev-parse", "HEAD"], tree);
		await gitOk(["worktree", "remove", "--force", tree], root);
		const task = await svc.tasks.create(
			{ title: "bare", status: "review", readyMode: "manual" },
			{ by: "owner" },
		);
		const run = await svc.registry.create({
			kind: "task",
			taskId: task.id,
			label: `bare ${n}`,
			model: "sonnet",
			cwd: root,
		});
		await gitOk(["update-ref", `refs/mfw/quarantine/${run.id}`, tip], root);
		await svc.handle.db
			.update(runs)
			.set({
				branch,
				baseSha: await gitOk(["rev-parse", "refs/heads/main"], root),
				integrationBranch: "main",
				verifiedSha: tip,
				startedAt: new Date(),
			})
			.where(eq(runs.id, run.id));
		await svc.registry.finish(run.id, "completed");
		return { runId: run.id, taskId: task.id, tip, file };
	};

	/** A run as one started before its checks were recorded with it. */
	const forgetRunChecks = (runId: string) =>
		svc.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, `run_checks:${runId}`)),
		);

	const mainHead = () => gitOk(["rev-parse", "refs/heads/main"], root);

	/** Whether the run's commit is on main. */
	const onMain = async (tip: string): Promise<boolean> =>
		(await git(["merge-base", "--is-ancestor", tip, "refs/heads/main"], root))
			.exitCode === 0;

	const job = async (runId: string) => {
		const [row] = await svc.handle.db
			.select()
			.from(mergeJobs)
			.where(eq(mergeJobs.runId, runId));
		return row ?? null;
	};

	/** Let the queue worker do everything it will do. */
	const drain = async (): Promise<string[]> => {
		const out: string[] = [];
		for (let i = 0; i < 20; i++) {
			const r = await svc.mergeQueue.tick();
			out.push(r);
			if (r === "idle" || r === "paused" || r === "deferred") break;
		}
		return out;
	};

	const setMainRed = async (red: boolean) => {
		// Through the database's one writer, like the daemon's own writes.
		await svc.handle.withTx((tx) =>
			tx
				.insert(engineKv)
				.values({ key: "main_red", value: { red }, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value: { red }, updatedAt: new Date() },
				}),
		);
	};

	/**
	 * Commit directly on main, as the owner would: used to make a conflict.
	 * That file only, whatever mfw has staged beside it. Returns the commit.
	 */
	const commitOnMain = async (file: string, content: string) => {
		await writeFile(join(root, file), content);
		await gitOk(["add", "--", file], root);
		await gitOk(["commit", "-q", "-m", `owner: ${file}`, "--", file], root);
		return gitOk(["log", "--format=%H", "-1", "--", file], root);
	};
	/** Take one commit back. By its id, never "the last one": a serving daemon
	 *  commits its board on main at any moment, and reverting that would take
	 *  cards away. */
	const revertOnMain = (commit: string) =>
		gitOk(["revert", "--no-edit", commit], root);

	const eventsOfType = async (type: string) =>
		(
			await svc.handle.db
				.select()
				.from(events)
				.where(eq(events.type, type))
				.orderBy(asc(events.seq))
		).map((e) => ({
			taskId: e.taskId,
			runId: e.runId,
			payload: e.payload as Record<string, unknown>,
		}));

	const status = async (taskId: string) =>
		(await svc.tasks.get(taskId))?.status ?? null;

	return {
		root,
		home,
		get orchestrator() {
			return orchestrator;
		},
		get svc() {
			return svc;
		},
		restart,
		mfwb,
		api,
		query,
		ok,
		approve,
		approveReply,
		as: (p: Principal) => {
			principal = p;
		},
		seedRun,
		seedReview,
		seedBranchRun,
		forgetRunChecks,
		mainHead,
		onMain,
		job,
		drain,
		setMainRed,
		commitOnMain,
		revertOnMain,
		eventsOfType,
		status,
		cleanup: async () => {
			server.stop(true);
			await orchestrator.shutdown();
			await rm(dir, { recursive: true, force: true });
		},
	};
}

export type LifecycleFixture = Awaited<ReturnType<typeof lifecycleFixture>>;
