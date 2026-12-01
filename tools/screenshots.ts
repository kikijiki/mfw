#!/usr/bin/env bun
/**
 * `bun run screenshots`: spin up a throwaway mfw under /tmp, give it three dummy
 * projects with a believable week of history, and photograph every main
 * section of the web app in headless Firefox. See apps/start/src/README.md.
 *
 *   bun run screenshots [--out DIR] [--sizes 1440x900] [--scale 2]
 *       [--theme dark|light|both] [--only a,b] [--publish-dir DIR]
 *       [--dry-run] [--firefox PATH | --chrome PATH]
 *
 * The run (own MFW_HOME, dev-server port, tmux socket, dummy git repositories)
 * lives in /tmp/mfw-screenshots-<timestamp>/; the PNGs and index.json land
 * in docs/screenshots/ unless --out says otherwise.
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { windowBounds } from "@mfw/daemon/budgets";
import { openProjectDb } from "@mfw/db/client";
import { ulid } from "@mfw/db/ids";
import {
	brainSessions,
	engineKv,
	events,
	runs,
	spendLedger,
} from "@mfw/db/schema";
import { and, desc, eq, gte, isNull, lt, lte, sql } from "drizzle-orm";
import { BUN_NO_AUTOLOAD } from "../packages/core/src/bun-start.ts";
import {
	buildScaleBoard,
	writeScaleBoard,
} from "../packages/daemon/test/fixtures/scale-board.ts";
import {
	Browser,
	freezeClockScript,
	steerClockScript,
	storageScript,
} from "./screenshots/browser.ts";
import { chatActions } from "./screenshots/chatActions.ts";
import { ChromeBrowser } from "./screenshots/chrome.ts";
import { runHoldChecks } from "./screenshots/holdChecks.ts";
import {
	buildManifest,
	DEFAULT_OUT,
	fileName,
	type IdMaps,
	MAX_FULL_CSS_PX,
	type ManifestEntry,
	type Options,
	parseAgo,
	parseArgs,
	resolvePath,
	SECTIONS,
	type Section,
	type SeedProject,
	type SkippedEntry,
	selectSections,
	shuffled,
	sizeName,
	sizesFor,
	USAGE,
	UsageError,
	validateSections,
	validateSeedPlan,
	yesterdayAt,
} from "./screenshots/plan.ts";
import { planActions } from "./screenshots/planActions.ts";
import { pointingActions } from "./screenshots/pointingActions.ts";
import {
	CHAT_SECTIONS,
	seedChatThread,
	withChatSeed,
} from "./screenshots/seedChat.ts";
import { DESK_SECTIONS, withDeskProjects } from "./screenshots/seedDesk.ts";
import { seedHistory } from "./screenshots/seedHistory.ts";
import { SEED_PLAN as BASE_SEED_PLAN } from "./screenshots/seedPlan.ts";
import { sinceActions } from "./screenshots/sinceActions.ts";
import { seedBulkLedger, spendActions } from "./screenshots/spendActions.ts";
import { spendConfirms } from "./screenshots/spendConfirms.ts";
import { taskActions } from "./screenshots/taskActions.ts";

/** `MFW_SHOTS_DESK=1` photographs the plan screen's own desks and sections (`seedDesk.ts`) instead of the usual ones; the default run is unchanged. */
const CHAT_MODE = process.env.MFW_SHOTS_CHAT === "1";
/** `MFW_SHOTS_CHAT=1` photographs the conversation on the same desks, with the scripted fake chat model (`fake-brain.ts`) in this run's throwaway home only. */
const DESK_MODE = process.env.MFW_SHOTS_DESK === "1" || CHAT_MODE;
const SEED_PLAN = CHAT_MODE
	? withChatSeed(withDeskProjects(BASE_SEED_PLAN))
	: DESK_MODE
		? withDeskProjects(BASE_SEED_PLAN)
		: BASE_SEED_PLAN;
const ALL_SECTIONS = CHAT_MODE
	? CHAT_SECTIONS
	: DESK_MODE
		? DESK_SECTIONS
		: SECTIONS;

import { type BuiltRepo, buildRepo, git } from "./screenshots/seedRepos.ts";
import {
	browserSignInScript,
	type DevServer,
	freePort,
	killTmuxServer,
	startDevServer,
	trpc,
} from "./screenshots/server.ts";
import {
	checkTabStops,
	type FocusedThing,
	type LineFacts,
} from "./screenshots/tabStops.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const APP_DIR = join(REPO_ROOT, "apps", "start");
const BOARD_CLI = join(REPO_ROOT, "packages", "board", "src", "cli.ts");

const LIVE_PROJECT = "harbor-api";
const SONNET_MODEL = "claude-sonnet-4-5";
const WATCHDOG_OFF = { idleMs: 0, wallMs: 0, maxTurns: 0 };

/** The page clock sits this far after the seed instant, so nothing seeded is "in the future". */
const CLOCK_LAG_MIN = 8;

const log = (msg: string) => console.log(msg);

// ---- cleanup --------------------------------------------------------------

const cleanups: Array<() => Promise<void> | void> = [];
let cleaning: Promise<void> | null = null;

function cleanup(): Promise<void> {
	cleaning ??= (async () => {
		for (const fn of cleanups.reverse()) {
			try {
				await fn();
			} catch {
				// best effort: keep tearing down
			}
		}
	})();
	return cleaning;
}

function installSignalHandlers(): void {
	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
		process.on(sig, () => {
			console.error(`\n${sig}: tearing down`);
			void cleanup().finally(() => process.exit(130));
		});
	}
}

// ---- helpers --------------------------------------------------------------

function gitSha(): string {
	const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	});
	return r.status === 0 ? r.stdout.trim() : "unknown";
}

async function cli(
	boardYaml: string,
	args: string[],
): Promise<{ code: number; out: string; err: string }> {
	const argv = ["bun", ...BUN_NO_AUTOLOAD, BOARD_CLI];
	const p = Bun.spawn([...argv, "--config", boardYaml, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, MFW_BOARD: "" },
	});
	const [out, err, code] = await Promise.all([
		new Response(p.stdout).text(),
		new Response(p.stderr).text(),
		p.exited,
	]);
	return { code, out: out.trim(), err: err.trim() };
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

// ---- dry run --------------------------------------------------------------

function dryRun(opts: Options): void {
	const problems = [
		...validateSeedPlan(SEED_PLAN),
		...validateSections(ALL_SECTIONS, SEED_PLAN),
	];
	const sections = selectSections(opts.only, ALL_SECTIONS);
	log(`sections (${sections.length}):`);
	for (const s of sections) {
		const sizes = sizesFor(s, opts.sizes).map(sizeName).join(",");
		log(
			`  ${s.name.padEnd(20)} ${s.optional ? "(optional) " : ""}${sizes.padEnd(10)} ${s.path}`,
		);
	}
	log("\nseed plan:");
	for (const p of SEED_PLAN.projects) {
		log(
			`  ${p.name}: ${p.template}${p.separateBoard ? " (separate board folder)" : ""}, ${p.tasks.length} tasks, ${p.runs.length} runs, ${(p.groups ?? []).length} groups, ${p.brain?.turns.length ?? 0} brain turns`,
		);
	}
	log(
		`\nfiles per run: ${sections.length} sections x ${opts.themes.length} theme(s), at ${opts.sizes.map(sizeName).join(", ")} @${opts.scale}x`,
	);
	if (problems.length > 0) {
		console.error(`\n${problems.length} problem(s):`);
		for (const p of problems) console.error(`  - ${p}`);
		process.exit(1);
	}
	log(
		"\ndry run ok: section list and seed plan are valid; nothing was launched",
	);
}

// ---- seeding --------------------------------------------------------------

interface SeededProject {
	project: SeedProject;
	built: BuiltRepo;
	name: string;
	taskIds: Map<string, string>;
	runIds: Map<string, string>;
	groupIds: Map<string, string>;
	seenSeq: number;
}

const STUB_AGENT = `#!/bin/sh
echo "mfw screenshots: no real agents are available in this run" >&2
exit 1
`;

async function main(): Promise<number> {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.help) {
		console.log(USAGE);
		return 0;
	}
	if (opts.dryRun) {
		dryRun(opts);
		return 0;
	}
	const problems = [
		...validateSeedPlan(SEED_PLAN),
		...validateSections(ALL_SECTIONS, SEED_PLAN),
	];
	if (problems.length > 0) {
		for (const p of problems) console.error(`  - ${p}`);
		throw new Error("the seed plan or the section list is invalid");
	}
	const sections = selectSections(opts.only, ALL_SECTIONS);
	installSignalHandlers();

	const t0 = Date.now();
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = join("/tmp", `mfw-screenshots-${stamp}`);
	const mfwHome = join(runDir, "mfw-home");
	const reposDir = join(runDir, "repos");
	const binDir = join(runDir, "bin");
	const outDir = resolve(opts.out ?? join(REPO_ROOT, DEFAULT_OUT));
	await mkdir(mfwHome, { recursive: true });
	await mkdir(reposDir, { recursive: true });
	await mkdir(binDir, { recursive: true });
	await mkdir(outDir, { recursive: true });
	for (const name of ["claude", "codex"]) {
		await writeFile(join(binDir, name), STUB_AGENT);
		await chmod(join(binDir, name), 0o755);
	}
	const tmuxSocket = `mfw-shots-${process.pid}`;
	cleanups.push(() => killTmuxServer(tmuxSocket));
	const timings: Record<string, number> = {};
	const lap = (name: string, from: number) => {
		timings[name] = Math.round((Date.now() - from) / 100) / 10;
	};
	log(`run directory: ${runDir}`);

	const seedNow = Date.now() + CLOCK_LAG_MIN * 60_000;
	const at = (ago: string) => seedNow - parseAgo(ago) * 60_000;

	// 1. repositories -------------------------------------------------------
	let t = Date.now();
	const seeded: SeededProject[] = [];
	for (const project of SEED_PLAN.projects) {
		const runIds = new Map<string, string>();
		for (const r of project.runs) runIds.set(r.alias, ulid(at(r.start)));
		const groupIds = new Map<string, string>();
		for (const g of project.groups ?? [])
			groupIds.set(g.alias, ulid(at(g.start)));
		const taskTitles = new Map(
			project.tasks.map((x) => [x.alias, x.title] as const),
		);
		const built = await buildRepo({
			project,
			reposDir,
			seedNow,
			runIds,
			taskTitles,
		});
		seeded.push({
			project,
			built,
			name: project.name,
			taskIds: new Map(),
			runIds,
			groupIds,
			seenSeq: 0,
		});
		log(`  repository ${project.name}`);
	}
	// A repository nothing is attached to, so the Add project dialog has one to pick.
	const spare = join(reposDir, "inventory-sync");
	await mkdir(spare, { recursive: true });
	await git(["init", "-q", "-b", "main"], spare);
	await writeFile(
		join(spare, "README.md"),
		"# inventory-sync\n\nNightly stock reconciliation.\n",
	);
	await git(["add", "-A"], spare);
	await git(
		[
			"-c",
			"user.name=Mara Lindqvist",
			"-c",
			"user.email=mara@example.com",
			"commit",
			"-q",
			"-m",
			"chore: initial commit",
		],
		spare,
	);
	lap("repositories", t);

	// 2. attach the projects through the real API ------------------------------
	t = Date.now();
	// The built app is a production launch: the fake model also wants this run's own nonce, in the variable and in the marker.
	const fakeNonce = randomBytes(24).toString("hex");
	const fakeEnv = {
		MFW_HOME: mfwHome,
		MFW_TMUX_SOCKET: tmuxSocket,
		HOME: reposDir,
		CLAUDE_CONFIG_DIR: join(runDir, "claude-config"),
		CODEX_HOME: join(runDir, "codex-home"),
		PATH: `${binDir}:${process.env.PATH ?? ""}`,
		TZ: "UTC",
		LANG: "en_US.UTF-8",
		MFW_USAGE_CLAUDE_OAUTH: "0",
		// The scripted chat model: the variable here AND the marker file in this throwaway home (fake-brain.ts). Neither exists outside this tool.
		...(CHAT_MODE
			? {
					MFW_FAKE_BRAIN: "1",
					MFW_FAKE_BRAIN_NONCE: fakeNonce,
					MFW_FAKE_BRAIN_CALLS: join(runDir, "fake-brain-calls.txt"),
				}
			: {}),
	};
	if (CHAT_MODE) {
		writeFileSync(join(mfwHome, ".fake-brain-ok"), fakeNonce);
		// The checks count the fake model's calls, and need the old pages' scaffold routes to test the keys on them.
		process.env.MFW_FAKE_BRAIN_CALLS = join(runDir, "fake-brain-calls.txt");
		process.env.MFW_UI_SCAFFOLD ??= "1";
	}
	const attach = await startServer(fakeEnv, runDir, "attach");
	for (const s of seeded) {
		const input: Record<string, unknown> = {
			name: s.project.name,
			root: s.built.root,
			integrationBranch: "main",
			template: s.project.template,
			schedulerAutostart: false,
			maxConcurrent: 2,
		};
		if (s.project.separateBoard) {
			input.boardRoot = s.built.boardRoot;
			input.createBoardFolder = true;
		}
		await trpc(attach.base, "system.addProject", input);
		log(`  attached ${s.project.name} (${s.project.template})`);
	}
	await attach.stop();
	lap("attach", t);

	// 3. the board: tasks and ADRs through mfw board --------------------------------
	t = Date.now();
	for (const s of seeded) {
		const boardYaml = join(s.built.boardRoot, "board.yaml");
		if (!existsSync(boardYaml))
			throw new Error(`no board.yaml at ${boardYaml}`);
		if (s.project.bulk) {
			// Generated cards are written as the board's own files; the board's id key is whatever the attach resolved.
			const key =
				/own-sequence, key: ([A-Z][A-Z0-9]*)/.exec(
					readFileSync(boardYaml, "utf8"),
				)?.[1] ?? "MFW";
			await writeScaleBoard(
				s.built.boardRoot,
				buildScaleBoard({ cards: s.project.bulk.cards, key }),
			);
		}
		for (const task of s.project.tasks) {
			const args = [
				"create",
				"--body",
				task.body ?? "",
				`title=${task.title}`,
				`status=${task.status}`,
				`type=${task.type ?? "implementation"}`,
				`priority=${task.priority ?? "medium"}`,
				`created=${iso(at(task.created))}`,
			];
			if (task.size) args.push(`size=${task.size}`);
			if (task.labels?.length) args.push(`labels=${task.labels.join(",")}`);
			if (task.owns?.length) args.push(`owns=${task.owns.join(",")}`);
			if (task.parent) args.push(`parent=${s.taskIds.get(task.parent)}`);
			if (task.dependsOn?.length)
				args.push(
					`depends_on=${task.dependsOn.map((d) => s.taskIds.get(d)).join(",")}`,
				);
			if (task.blockedReason) args.push(`blocked_reason=${task.blockedReason}`);
			if (task.criteria?.length)
				args.push(
					`acceptance=${JSON.stringify(
						task.criteria.map((text, i) => ({
							id: `c${i + 1}`,
							text,
							done: task.status === "done",
						})),
					)}`,
				);
			const r = await cli(boardYaml, args);
			const id = /^task ([A-Z][A-Z0-9]*-\d+)/m.exec(r.out)?.[1];
			if (r.code !== 0 || !id)
				throw new Error(
					`mfw board create failed for '${task.title}': ${r.err || r.out}`,
				);
			s.taskIds.set(task.alias, id);
		}
		for (const adr of s.project.adrs ?? []) {
			const r = await cli(boardYaml, [
				"create",
				"--type",
				"adr",
				"--body",
				adr.body,
				`title=${adr.title}`,
				`status=${adr.status}`,
				`date=${adr.date}`,
			]);
			if (r.code !== 0)
				throw new Error(`mfw board create adr failed: ${r.err || r.out}`);
		}
		log(`  board ${s.project.name}: ${s.taskIds.size} tasks`);
	}
	lap("board", t);

	// 4. history ---------------------------------------------------------------
	t = Date.now();
	for (const s of seeded) {
		const res = await seedHistory({
			project: s.project,
			root: s.built.root,
			seedNow,
			taskIds: s.taskIds,
			runIds: s.runIds,
			groupIds: s.groupIds,
			runGit: s.built.runs,
			hostname: hostname(),
		});
		s.seenSeq = res.seenSeq;
		log(`  history ${s.project.name}: ${res.eventCount} events`);
	}
	lap("history", t);

	// 5. configuration the API cannot set: brain, watchdog, budgets, usage -------
	await configure(mfwHome, seeded, runDir, seedNow);

	// Live runs: claim their tasks and give them a tmux session to be live in.
	for (const s of seeded) {
		const boardYaml = join(s.built.boardRoot, "board.yaml");
		for (const r of s.project.runs.filter((x) => x.end === "live")) {
			const runId = s.runIds.get(r.alias) as string;
			const taskId = s.taskIds.get(r.task) as string;
			const wt = s.built.runs.get(r.alias)?.worktree ?? s.built.root;
			const c = await cli(boardYaml, [
				"claim",
				taskId,
				"--run",
				runId,
				"--worktree",
				wt,
				"--lease-ms",
				String(7 * 24 * 3600 * 1000),
				"--from",
				"in_progress",
			]);
			if (c.code !== 0) log(`  note: could not claim ${taskId}: ${c.err}`);
		}
	}

	// When each task last changed status (the "review ready 2h ago" on Home reads this sidecar).
	for (const s of seeded) {
		const dir = join(s.built.root, ".mfw", "state", "tasks");
		await mkdir(dir, { recursive: true });
		for (const task of s.project.tasks) {
			const id = s.taskIds.get(task.alias) as string;
			const last = task.moves?.at(-1)?.ago ?? task.created;
			const file = join(dir, `${id}.json`);
			let lease: Record<string, unknown> = {
				claimedByGroupId: null,
				leadRunId: null,
				claimedAt: null,
				leaseExpiresAt: null,
				worktree: null,
			};
			if (existsSync(file)) lease = JSON.parse(readFileSync(file, "utf8"));
			lease.statusChangedAt = at(last);
			writeFileSync(file, `${JSON.stringify(lease, null, 2)}\n`);
		}
	}

	// 6. the server the screenshots are taken from -----------------------------
	t = Date.now();
	const world = await seededWorld({
		runDir,
		keep: [mfwHome, reposDir],
		tmuxSocket,
		boot: () =>
			bootCapture({
				env: {
					...fakeEnv,
					MFW_USAGE_FIXTURE: join(runDir, "usage-fixture.json"),
				},
				runDir,
				port: opts.port,
				tmuxSocket,
				seeded,
			}),
		...(CHAT_MODE ? { forget: [join(runDir, "fake-brain-calls.txt")] } : {}),
	});
	lap("server", t);

	// Ids the section paths use.
	const ids: IdMaps = { projects: {}, tasks: {}, runs: {}, groups: {} };
	for (const s of seeded) {
		ids.projects[s.project.key] = s.name;
		ids.tasks[s.project.key] = Object.fromEntries(s.taskIds);
		for (const [alias, id] of s.runIds) ids.runs[alias] = id;
		for (const [alias, id] of s.groupIds) ids.groups[alias] = id;
	}
	writeFileSync(
		join(runDir, "seed-info.json"),
		JSON.stringify(
			{
				seedNow,
				ids,
				seen: Object.fromEntries(seeded.map((s) => [s.name, s.seenSeq])),
			},
			null,
			2,
		),
	);

	// 7. capture -----------------------------------------------------------------
	t = Date.now();
	const seen: Record<string, string> = {};
	for (const s of seeded)
		seen[`mfw:v2:history:seen:${s.name}`] = String(s.seenSeq);
	const ordered =
		opts.shuffle === null ? sections : shuffled(sections, opts.shuffle);
	log(
		`order (${opts.shuffle === null ? "listed" : `shuffle ${opts.shuffle}`}): ${ordered.map((x) => x.name).join(",")}`,
	);
	const result = await capture({
		world,
		sections: ordered,
		opts,
		ids,
		outDir,
		reposDir,
		clockMs: seedNow,
		storage: seen,
	});
	lap("capture", t);

	// 8. manifest, publish -------------------------------------------------------
	const manifest = buildManifest({
		generatedAt: new Date().toISOString(),
		commit: gitSha(),
		scale: opts.scale,
		themes: opts.themes,
		screenshots: result.entries,
		skipped: result.skipped,
	});
	writeFileSync(
		join(outDir, "index.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
	);
	if (opts.publishDir) {
		const dest = resolve(opts.publishDir);
		mkdirSync(dest, { recursive: true });
		for (const e of manifest.screenshots)
			copyFileSync(join(outDir, e.file), join(dest, e.file));
		copyFileSync(join(outDir, "index.json"), join(dest, "index.json"));
		log(`published ${manifest.screenshots.length} images to ${dest}`);
	}

	// ---- report ----
	log(`\nscreenshots: ${outDir}`);
	log(
		`captured ${manifest.screenshots.length}, skipped ${manifest.skipped.length}`,
	);
	for (const s of manifest.skipped) log(`  skipped ${s.name}: ${s.reason}`);
	log(
		`timings (s): ${Object.entries(timings)
			.map(([k, v]) => `${k} ${v}`)
			.join(", ")}, total ${Math.round((Date.now() - t0) / 100) / 10}`,
	);
	if (result.problems.length > 0) {
		console.error(`\n${result.problems.length} problem(s) while capturing:`);
		for (const p of result.problems) console.error(`  - ${p}`);
		return 1;
	}
	log("no console errors, failed requests or exceptions");
	return 0;
}

// ---- the capture server, and the way back to the seed -------------------------

/**
 * The server a section is photographed against. Live runs get a tmux session
 * each, then their project is attached so its reconcile adopts them.
 */
async function bootCapture(input: {
	env: Record<string, string>;
	runDir: string;
	port: number | null;
	tmuxSocket: string;
	seeded: SeededProject[];
}): Promise<DevServer> {
	const { seeded, tmuxSocket } = input;
	const shots = await startServer(
		input.env,
		input.runDir,
		"capture",
		input.port,
	);
	const live = seeded.find((x) => x.name === LIVE_PROJECT);
	if (live) {
		for (const r of live.project.runs.filter((x) => x.end === "live")) {
			const runId = live.runIds.get(r.alias) as string;
			const wt = live.built.runs.get(r.alias)?.worktree ?? live.built.root;
			const tm = spawnSync("tmux", [
				"-L",
				tmuxSocket,
				"new-session",
				"-d",
				"-s",
				`mfw_${runId}`,
				"-c",
				wt,
				"sleep 86400",
			]);
			if (tm.status !== 0)
				throw new Error(`tmux new-session failed: ${tm.stderr}`);
		}
		await trpc(shots.base, "system.addProject", {
			name: live.project.name,
			root: live.built.root,
			integrationBranch: "main",
			template: live.project.template,
			schedulerAutostart: false,
			maxConcurrent: 2,
		});
		const brain = live.project.brain;
		await trpc(shots.base, "settings.update", {
			project: live.project.name,
			patch: {
				watchdog: WATCHDOG_OFF,
				...(brain
					? {
							brain: {
								routes: [
									{
										provider: "claude-cli",
										model: brain.model,
										effort: "high",
									},
								],
								heartbeatMin: 60 * 24 * 30,
							},
						}
					: {}),
			},
		});
	}
	// Every desk gets a lead through the same procedure, so no desk in the demo reads "no lead is set up".
	for (const s of seeded) {
		if (live && s.name === live.project.name) continue;
		await trpc(shots.base, "settings.update", {
			project: s.name,
			patch: {
				brain: {
					routes: [
						{ provider: "claude-cli", model: SONNET_MODEL, effort: "high" },
					],
					heartbeatMin: 60 * 24 * 30,
				},
			},
		});
	}
	await Bun.sleep(4_000); // let the supervisor's first pass settle
	return shots;
}

/** The seeded throwaway mfw: its running server, and `fresh()`, which puts the seed back. */
interface World {
	server(): DevServer;
	/** Stop the server, put every kept folder back as it was seeded, and start again. */
	fresh(): Promise<void>;
}

async function seededWorld(input: {
	runDir: string;
	/** The folders a section can change: the daemon's home and the repositories. */
	keep: string[];
	tmuxSocket: string;
	boot: () => Promise<DevServer>;
	/** Files a run adds beside them, removed on the way back. */
	forget?: string[];
}): Promise<World> {
	const saved = input.keep.map((dir) => ({
		dir,
		copy: join(input.runDir, "seed", basename(dir)),
	}));
	const copy = (from: string, to: string) =>
		cpSync(from, to, {
			recursive: true,
			verbatimSymlinks: true,
			preserveTimestamps: true,
		});
	// Taken before the first capture server has touched anything.
	for (const s of saved) copy(s.dir, s.copy);
	let server = await input.boot();
	return {
		server: () => server,
		async fresh() {
			await server.stop();
			await killTmuxServer(input.tmuxSocket);
			for (const s of saved) {
				rmSync(s.dir, { recursive: true, force: true });
				copy(s.copy, s.dir);
			}
			for (const f of input.forget ?? []) rmSync(f, { force: true });
			server = await input.boot();
		},
	};
}

// ---- configuration -----------------------------------------------------------

/**
 * "You left here, yesterday 18:40": the owner's seen cursor, written the way
 * the app keeps it (`engine_kv` `owner_seen_seq` = `{ seq }`, the row's
 * `updatedAt` being when they looked). The cursor is the last event recorded
 * at or before that instant, so what is "since you left" is true of the seed.
 * With no cursor the marker line is absent by design; this is the demo path
 * that shows it.
 */
async function seedOwnerSeen(
	db: Awaited<ReturnType<typeof openProjectDb>>["db"],
	seedNow: number,
): Promise<void> {
	const looked = yesterdayAt(seedNow, 18, 40);
	const [last] = await db
		.select({ seq: events.seq })
		.from(events)
		.where(lte(events.ts, new Date(looked)))
		.orderBy(desc(events.seq))
		.limit(1);
	if (!last) return;
	const row = {
		key: "owner_seen_seq",
		value: { seq: last.seq },
		updatedAt: new Date(looked),
	};
	await db
		.insert(engineKv)
		.values(row)
		.onConflictDoUpdate({ target: engineKv.key, set: row });
}

/**
 * The project with live runs is attached after boot (see `main`): at boot each
 * project's reconcile kills tmux sessions it does not own, so a live run only
 * survives in the project attached last, after its session exists.
 */
async function configure(
	mfwHome: string,
	seeded: SeededProject[],
	runDir: string,
	seedNow: number,
): Promise<void> {
	const configPath = join(mfwHome, "config.json");
	const config = JSON.parse(readFileSync(configPath, "utf8")) as {
		projects: Array<Record<string, unknown>>;
		budgets?: Record<string, unknown>;
	};
	for (const entry of config.projects) {
		const s = seeded.find((x) => x.name === entry.name);
		if (!s) continue;
		// No watchdog: the live runs are fixtures, not processes producing output.
		entry.watchdog = WATCHDOG_OFF;
	}
	// The project with live runs is attached after boot.
	config.projects = config.projects.filter((p) => p.name !== LIVE_PROJECT);

	// Budgets: sized from the seeded spend so the meters show real fractions.
	const week = windowBounds("7d", Date.now());
	let weekSpend = 0;
	for (const s of seeded) {
		const handle = await openProjectDb(join(s.built.root, ".mfw"));
		const sum = async (from: number, to: number) => {
			const [r] = await handle.db
				.select({ usd: sql<number>`coalesce(sum(${spendLedger.usd}), 0)` })
				.from(spendLedger)
				.where(
					and(
						eq(spendLedger.accountKey, "claude-cli"),
						eq(spendLedger.kind, "agent"),
						gte(spendLedger.ts, new Date(from)),
						lt(spendLedger.ts, new Date(to)),
					),
				);
			return Number(r?.usd ?? 0);
		};
		weekSpend += await sum(week.start, week.end);
		// A cap counts what live runs report too: size it with them, or the seeded
		// desks open already over their cap, paused, with the account held.
		const [live] = await handle.db
			.select({
				usd: sql<number>`coalesce(sum(json_extract(${runs.usageLive}, '$.costUsd')), 0)`,
			})
			.from(runs)
			.where(and(eq(runs.providerId, "claude-cli"), isNull(runs.finishedAt)));
		weekSpend += Number(live?.usd ?? 0);
		// `MFW_SHOTS_SPEND_OVER=1`: leave running spend out, so every desk opens
		// paused at its cap (to check that a paused desk's screens still fit).
		if (process.env.MFW_SHOTS_SPEND_OVER === "1")
			weekSpend -= Number(live?.usd ?? 0);
		// `MFW_SHOTS_SPEND_BULK=1`: 100,000 more ledger rows on the `ledger` desk (an account key the budgets do not match), for the spend timing check.
		if (process.env.MFW_SHOTS_SPEND_BULK === "1" && s.project.key === "ledger")
			await seedBulkLedger(handle.db, Date.now());

		// The brain's wake cursor sits at the end of history: nothing is pending.
		await handle.db.update(brainSessions).set({ cursor: 1_000_000_000 });
		await seedOwnerSeen(handle.db, seedNow);
		if (s.project.chat)
			await seedChatThread(handle.db, s.project.chat.exchanges, seedNow);
		handle.close();
	}
	const round5 = (n: number) => Math.max(5, Math.ceil(n / 5) * 5);
	config.budgets = {
		agents: {
			"claude-cli": {
				window: "7d",
				limitUsd: round5(weekSpend / 0.58),
				warnAt: 0.8,
			},
		},
		brain: { window: "1d", limitUsd: 5, warnAt: 0.8 },
	};
	writeFileSync(configPath, `${JSON.stringify(config, null, "\t")}\n`);

	// The usage meters: a fixed snapshot, absolute reset instants.
	const fixture = {
		subscriptions: SEED_PLAN.usage.subscriptions.map((sub) => ({
			provider: sub.provider,
			name: sub.name,
			accountLabel: sub.accountLabel,
			windows: sub.windows.map((w) => ({
				label: w.label,
				usedPercent: w.usedPercent,
				resetsAt: seedNow + w.resetsInMinutes * 60_000,
				windowMinutes: w.windowMinutes,
			})),
		})),
	};
	writeFileSync(
		join(runDir, "usage-fixture.json"),
		JSON.stringify(fixture, null, 2),
	);
}

async function startServer(
	env: Record<string, string>,
	runDir: string,
	label: string,
	port?: number | null,
): Promise<DevServer> {
	const chosen = port ?? (await freePort());
	const server = await startDevServer({
		appDir: APP_DIR,
		port: chosen,
		env,
		logFile: join(runDir, `server-${label}.log`),
		// MFW_SHOTS_BUILT=1: photograph the built app (`MFW_BASE_PATH=/ bun run build` first).
		built: process.env.MFW_SHOTS_BUILT === "1",
	});
	cleanups.push(() => server.stop());
	log(`  dev server (${label}) on ${server.base}`);
	return server;
}

// ---- capture ---------------------------------------------------------------------

/** After the clock passes the app's 30 s: how long the DOM gets to show the offline banner. */
const OFFLINE_WAIT_MS = 10_000;

interface CaptureInput {
	world: World;
	sections: Section[];
	opts: Options;
	ids: IdMaps;
	outDir: string;
	/** Where the seeded repositories are, one folder per desk. */
	reposDir: string;
	clockMs: number;
	storage: Record<string, string>;
}

type ActionResult = { skip?: string } | undefined;

async function countTabStops(
	b: Browser | ChromeBrowser,
): Promise<ActionResult> {
	await b.waitFor(".dk-narr");
	const line = await b.eval<LineFacts>(`(() => {
		const n = document.querySelector('.dk-narr');
		return {
			declared: n ? n.querySelectorAll('[tabindex="0"]').length : 0,
			claims: n ? n.querySelectorAll('[data-claim]').length : 0,
			labels: n ? n.querySelectorAll('.dk-narr__label').length : 0,
		};
	})()`);
	await b.eval(
		`(() => { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); window.scrollTo(0, 0); return 1; })()`,
	);
	const trail: FocusedThing[] = [];
	let entered = false;
	let firstTip = line.declared === 0;
	for (let i = 0; i < 80; i++) {
		await b.key(["Tab"]);
		const f = await b.eval<FocusedThing>(`(() => {
			const e = document.activeElement;
			if (!e) return { inLine: false, tag: '', text: '', claim: null, label: false };
			return {
				inLine: !!e.closest('.dk-narr'),
				tag: e.tagName.toLowerCase(),
				text: (() => { const c = e.cloneNode(true); c.querySelectorAll('.dk-sr').forEach((x) => x.remove()); return c.textContent || ''; })(),
				claim: e.getAttribute('data-claim'),
				label: e.classList.contains('dk-narr__label'),
			};
		})()`);
		if (f.inLine) {
			entered = true;
			trail.push(f);
			if (!firstTip) {
				firstTip = await b.waitFor(".dk-tip", 4_000);
				if (!firstTip)
					return { skip: "focusing the first claim did not open its tooltip" };
			}
		} else if (entered) break;
	}
	const report = checkTabStops(trail, line);
	log(
		`  tab stops: ${report.stops.length} of ${line.claims} claim phrase(s), ${line.labels} name(s) with no stop${report.problems.length > 0 ? `, ${report.problems.length} problem(s)` : ""}`,
	);
	if (report.problems.length > 0)
		return { skip: `Tab stops: ${report.problems.join("; ")}` };
	return undefined;
}
type Action = (
	b: Browser | ChromeBrowser,
	ctx: ActionContext,
) => Promise<ActionResult>;

/** What an action may need beyond the page: the server, and the project the section looks at. */
interface ActionContext {
	base: string;
	/** Stop the server being photographed (the last thing a section may do). */
	stopServer: () => Promise<void>;
	project: string | null;
	/** That project's repository, for an action that adds a record the seed has none of. */
	repo: string | null;
	route: string;
	/** The Chrome binary of this run (null with Firefox), for a check that needs a second browser. */
	chrome: string | null;
}

/** Bring one of the desk's notes to the front through the Notes sheet (the owner's own path). */
async function promoteNote(b: Browser | ChromeBrowser, words: string) {
	if (!(await b.clickText("more can wait", "button")))
		return { skip: "no folded notes on this desk" };
	if (!(await b.waitFor(".dk-sheet", 5_000))) return { skip: "no sheet" };
	const ok = await b.eval<boolean>(`(() => {
		const btn = [...document.querySelectorAll('.dk-sheet button[aria-label^="Open:"]')]
			.find((x) => (x.getAttribute('aria-label') || '').includes(${JSON.stringify(words)}));
		if (!btn) return false;
		btn.click();
		return true;
	})()`);
	if (!ok) return { skip: `no note matching '${words}' in the sheet` };
	await b.settle(500, 4_000);
	return undefined;
}

const pointer = (type: string) =>
	`(() => { const e = document.querySelector('.dk-hold__btn'); if (!e) return false; e.dispatchEvent(new PointerEvent('${type}', { bubbles: true, button: 0, pointerType: 'touch' })); return true; })()`;

const ACTIONS: Record<string, Action> = {
	...planActions(),
	...sinceActions(),
	...chatActions(),
	...taskActions(),
	...spendActions(),
	...spendConfirms(),
	...pointingActions(),
	/** The spending screen's period menu, with the real pointer: week -> 14 days -> 30 days, bars follow. */
	async spendPeriod(b) {
		if (!(b instanceof ChromeBrowser)) return { skip: "needs headless Chrome" };
		const realClick = async (selector: string, text: string) => {
			const at = await b.eval<{ x: number; y: number } | null>(`(() => {
				const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => {
					const r = e.getBoundingClientRect();
					return r.width > 0 && r.height > 0 && (e.textContent || '').includes(${JSON.stringify(text)});
				});
				if (!el) return null;
				const r = el.getBoundingClientRect();
				return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
			})()`);
			if (!at) return false;
			await b.mouse("mouseMoved", at.x - 3, at.y);
			await b.mouse("mouseMoved", at.x, at.y);
			await b.mouse("mousePressed", at.x, at.y);
			await b.mouse("mouseReleased", at.x, at.y);
			await b.settle(500, 4_000);
			return true;
		};
		for (const [item, kicker, days] of [
			["The last 14 days", "Spending in 14 days", 14],
			["The last 30 days", "Spending in 30 days", 30],
		] as const) {
			if (!(await realClick(".dk-spend__kicker", "Spending")))
				return { skip: "no period menu" };
			if (!(await realClick("[role=menuitem]", item)))
				return { skip: `no menu item ${item}` };
			await b.settle(600, 4_000);
			const head = await b.eval<string>(
				`document.querySelector('.dk-spend__kicker')?.textContent ?? ''`,
			);
			if (!head.includes(kicker))
				return { skip: `head says '${head}', not '${kicker}'` };
			const rows = await b.eval<number>(
				`document.querySelectorAll('.dk-spend__chart tbody tr').length`,
			);
			if (rows < days || rows > days + 1)
				return { skip: `${rows} table rows for ${days} days` };
		}
		return undefined;
	},
	async openNotes(b) {
		if (!(await b.clickText("more can wait", "button")))
			return { skip: "no folded notes" };
		if (!(await b.waitFor(".dk-sheet", 5_000))) return { skip: "no sheet" };
		await b.settle(400, 4_000);
		return undefined;
	},
	async noteBudget(b) {
		return promoteNote(b, "spending limit");
	},
	async noteEnv(b) {
		return promoteNote(b, "environment");
	},
	async noteReceipt(b) {
		const s = await promoteNote(b, "spending limit");
		if (s) return s;
		if (!(await b.clickText("not this time", "button")))
			return { skip: "no Not this time button" };
		if (!(await b.waitFor(".dk-receipt", 8_000)))
			return { skip: "no receipt appeared" };
		await b.settle(400, 4_000);
		return undefined;
	},
	/** A hold in progress: pointer down, a third of the way, ring part filled. */
	async noteHolding(b) {
		const s = await promoteNote(b, "environment");
		if (s) return s;
		// The shot is taken some time after this returns, so slow the hold down (this page only):
		// the timer and the ring both take 3 s, and the picture shows it part way.
		await b.eval(`(() => {
			const st = window.setTimeout.bind(window);
			window.setTimeout = (fn, ms, ...a) => st(fn, ms === 700 ? 3000 : ms, ...a);
			const css = document.createElement('style');
			css.textContent = '.dk-hold__arc{transition-duration:3s !important}';
			document.head.append(css);
		})()`);
		if (!(await b.eval<boolean>(pointer("pointerdown"))))
			return { skip: "no hold button (not a phone?)" };
		await Bun.sleep(700);
		return undefined;
	},
	/** The hold completes: the answer goes through and a receipt appears. */
	async noteHoldDone(b) {
		const s = await promoteNote(b, "spending limit");
		if (s) return s;
		if (!(await b.eval<boolean>(pointer("pointerdown"))))
			return { skip: "no hold button (not a phone?)" };
		const got = await b.waitFor(".dk-receipt", 6_000);
		log(`  hold to approve: receipt ${got ? "appeared" : "did NOT appear"}`);
		if (!got) return { skip: "the hold did not complete" };
		await b.settle(400, 4_000);
		return undefined;
	},
	/**
	 * Hold to approve, driven through the browser's input pipeline (`holdChecks.ts`).
	 * Throws when any sequence misbehaves or the button moves.
	 */
	async noteHoldChecks(b) {
		if (!(b instanceof ChromeBrowser))
			return { skip: "needs Chrome input events" };
		const s = await promoteNote(b, "environment");
		if (s) return s;
		await runHoldChecks(b, log);
		return undefined;
	},
	/**
	 * The same on a 1440 wide page. The desk draws hold-to-approve on the phone
	 * layout only, so the layout store is told the window is 390 wide (the CSS stays
	 * the desktop CSS): this measures the component in the wide note.
	 */
	async noteHoldChecksWide(b) {
		if (!(b instanceof ChromeBrowser))
			return { skip: "needs Chrome input events" };
		await b.eval(
			`(() => { Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => 390 }); window.dispatchEvent(new Event('resize')); return 1; })()`,
		);
		const s = await promoteNote(b, "environment");
		if (s) return s;
		await runHoldChecks(b, log);
		return undefined;
	},
	/** Two clicks at once on the same answer: the server must see one call. */
	async noteDoubleClick(b) {
		const s = await promoteNote(b, "environment");
		if (s) return s;
		const n = await b.eval<number>(`(async () => {
			const before = performance.getEntriesByType('resource').filter((r) => r.name.includes('brain.resolveDecision')).length;
			// The yes, which this note's daemon refuses: the note stays for the sections after this one. A no would clear it.
			const btn = [...document.querySelectorAll('.dk-note button')].find((x) => x.textContent === 'Allow this environment');
			if (!btn) return -1;
			btn.click(); btn.click();
			await new Promise((r) => setTimeout(r, 2500));
			return performance.getEntriesByType('resource').filter((r) => r.name.includes('brain.resolveDecision')).length - before;
		})()`);
		log(`  double click: ${n} resolveDecision request(s)`);
		if (n !== 1) return { skip: `double click sent ${n} requests` };
		return undefined;
	},
	async waitBoard(b) {
		await b.waitFor("main");
		return undefined;
	},
	async waitFlow(b) {
		if (!(await b.waitFor('[role="treegrid"]', 15_000)))
			return { skip: "the Flow tree did not render" };
		return undefined;
	},
	async boardColumns(b) {
		const clicked =
			(await b.clickText("columns", "button,[role=tab],[role=radio]")) ||
			(await b.clickText("column layout", "button,[role=tab],[role=radio]"));
		return clicked
			? undefined
			: { skip: "not available in this build (no board layout switch)" };
	},
	/**
	 * Keyboard focus lands on the first claim phrase and its tooltip opens, as on hover. The page is
	 * focused (focus emulation), so a focus-opened tip is real here. Fails the run when it is not.
	 */
	async focusClaim(b) {
		const stops = await b.eval<number>(
			`document.querySelectorAll('.dk-narr [tabindex="0"]').length`,
		);
		const before = await b.eval<boolean>("document.hasFocus()");
		await b.eval(
			`(() => { document.querySelector('.dk-narr .dk-claim')?.focus(); return 1; })()`,
		);
		const open = await b.waitFor(".dk-tip", 4_000);
		if (!before)
			log(
				"  (page was not focused before; focus emulation is what makes this real)",
			);
		if (stops === 0) return { skip: "no focusable claim on this desk" };
		if (!open) return { skip: "focusing a claim did not open its tooltip" };
		log(`  focus: ${stops} Tab stop(s) in the line, tooltip open on focus`);
		return undefined;
	},
	/**
	 * The real Tab stops of the lead's line, in headless Chrome with focus emulation: Tab is pressed
	 * from the top of the page until the line has been walked, and what held focus is checked
	 * (`tabStops.ts`): one stop per claim phrase that opens something, none for plain words,
	 * punctuation or names. The first stop's tip must open on focus. A failure fails the run.
	 */
	async tabStops(b) {
		return countTabStops(b);
	},
	/** The same count on a desk whose lead is on hold. */
	async pausedTabStops(b, ctx) {
		const r = await ACTIONS.paused?.(b, ctx);
		if (r) return r;
		return countTabStops(b);
	},
	async openSheet(b) {
		if (!(await b.clickText("show the screen", "button")))
			return { skip: "no strip to open the screen from" };
		await b.settle(400, 4_000);
		return undefined;
	},
	/**
	 * The desk loads and connects, then the daemon goes away. The app calls itself offline after
	 * 30 s without contact; the capture moves the page's steered clock past that instead of waiting
	 * for it, and then waits on the DOM, bounded, for the banner. When it does not appear the
	 * section is skipped with what the banner said instead. The daemon is gone afterwards; the
	 * next section gets a new one, as after any section with an action.
	 */
	async offline(b, ctx) {
		await b.settle();
		await ctx.stopServer();
		await b.eval("window.__shotsAdvance(31000)");
		const banner = '.dk-banner[data-status="offline"]';
		if (await b.waitFor(banner, OFFLINE_WAIT_MS)) return undefined;
		const seen = await b.eval<string | null>(
			`(() => { const n = document.querySelector('.dk-banner'); return n ? n.dataset.status + ': ' + n.textContent.trim().slice(0, 80) : null; })()`,
		);
		return {
			skip: `the app did not say it was offline within ${OFFLINE_WAIT_MS / 1000} s of the clock passing 30 s (${seen ? `its banner said "${seen}"` : "no banner at all"})`,
		};
	},
	/** The desk's lead is put on hold through the app's own procedure, then the page is read again. */
	async paused(b, ctx) {
		if (!ctx.project) return { skip: "no desk" };
		await trpc(ctx.base, "brain.setPaused", {
			project: ctx.project,
			paused: true,
		});
		await b.goto(`${ctx.base}${ctx.route}`);
		await b.settle();
		return undefined;
	},
	async palette(b) {
		await b.key(["Control", "k"]);
		if (!(await b.waitFor("[cmdk-root], [role=dialog]", 5_000)))
			return { skip: "the command palette did not open" };
		return undefined;
	},
	async addProjectStep1(b) {
		if (!(await b.clickText("new desk")))
			return { skip: "no 'New desk' control found" };
		if (!(await b.waitFor("[role=dialog]", 5_000)))
			return { skip: "the Add project dialog did not open" };
		return undefined;
	},
	async addProjectStep2(b) {
		if (!(await b.clickText("new desk")))
			return { skip: "no 'New desk' control found" };
		if (!(await b.waitFor("[role=dialog]", 5_000)))
			return { skip: "the Add project dialog did not open" };
		await b.settle(500, 8_000);
		// Pick the repository nothing is attached to.
		const picked = await b.eval<boolean>(`(() => {
			const rows = [...document.querySelectorAll('[role=dialog] li, [role=dialog] [role=option], [role=dialog] button')];
			const row = rows.find((r) => /inventory-sync/.test(r.textContent || ''));
			if (!row) return false;
			const btn = row.matches('button') ? row : row.querySelector('button');
			(btn || row).click();
			return true;
		})()`);
		if (!picked) return { skip: "the spare repository was not offered" };
		await b.settle(400, 5_000);
		if (!(await b.clickText("next: board", "[role=dialog] button")))
			await b.clickText("next", "[role=dialog] button");
		await b.settle(500, 8_000);
		return undefined;
	},
};

async function capture(input: CaptureInput): Promise<{
	entries: ManifestEntry[];
	skipped: SkippedEntry[];
	problems: string[];
}> {
	const { opts } = input;
	const entries: ManifestEntry[] = [];
	const skipped: SkippedEntry[] = [];
	const problems: string[] = [];
	const skippedNames = new Set<string>();
	let knownWarnings = 0;
	let open: Browser | ChromeBrowser | null = null;
	const closeBrowser = async () => {
		const b = open;
		open = null;
		knownWarnings += b?.knownWarnings ?? 0;
		await b?.close();
	};
	cleanups.push(closeBrowser);
	/** A browser nothing has been in: its own profile, signed in to the server as it is now. */
	const newBrowser = async (base: string) => {
		const b: Browser | ChromeBrowser = opts.chrome
			? new ChromeBrowser()
			: new Browser();
		open = b;
		await b.launch({
			binary: opts.chrome ?? opts.firefox,
			env: { TZ: "UTC", LANG: "en_US.UTF-8" },
		});
		await b.goto(`${base}/login`);
		const signedIn = await b.eval<number>(browserSignInScript(base));
		if (signedIn !== 200)
			throw new Error(`the browser could not sign in: HTTP ${signedIn}`);
		return b;
	};

	// Every capture is independent of what ran before it: a new browser each time, and, after any capture that did something (any action), the seed put back and the server restarted.
	let changed = false;
	for (const section of input.sections) {
		for (const theme of opts.themes) {
			for (const size of sizesFor(section, opts.sizes)) {
				if (skippedNames.has(section.name)) continue;
				try {
					await closeBrowser();
					if (changed) {
						await input.world.fresh();
						changed = false;
					}
					const base = input.world.server().base;
					const browser = await newBrowser(base);
					let stoppedOnPurpose = false;
					changed = section.action !== undefined;
					const route = resolvePath(section.path, input.ids);
					const storage: Record<string, string> = {
						...input.storage,
						// `--theme dark|light` picks Lamp or Daylight.
						"mfw:v3:light": theme === "dark" ? "lamp" : "day",
						"mfw:v2:density": "comfortable",
						"mfw:v2:sidebar": "expanded",
						...section.storage,
					};
					await browser.setViewport(size.w, size.h, opts.scale);
					await browser.setPreload(
						`${section.steeredClock ? steerClockScript() : process.env.MFW_SHOTS_NOFREEZE || section.realClock ? "" : freezeClockScript(input.clockMs)}\n${storageScript(storage)}`,
					);
					browser.takeIssues();

					const status = await browser.goto(`${base}${route}`);
					await browser.settle();
					const missing = await browser.eval<boolean>(
						`/\\b(page not found|not found)\\b/i.test(document.body.innerText) && document.body.innerText.length < 400`,
					);
					if (status === 404 || missing) {
						if (section.optional) {
							const reason =
								"not available in this build (the route is not found)";
							skipped.push({
								name: section.name,
								title: section.title,
								reason,
							});
							skippedNames.add(section.name);
							log(`  - ${section.name}: ${reason}`);
							continue;
						}
						problems.push(`${section.name}: ${route} is not found`);
					}
					if (section.action) {
						const action = ACTIONS[section.action];
						if (!action) throw new Error(`unknown action '${section.action}'`);
						const r = await action(browser, {
							base,
							stopServer: () => {
								stoppedOnPurpose = true;
								return input.world.server().stop();
							},
							project: section.project
								? (input.ids.projects[section.project] ?? null)
								: null,
							repo: section.project
								? join(
										input.reposDir,
										input.ids.projects[section.project] ?? "",
									)
								: null,
							route,
							chrome: opts.chrome ?? null,
						});
						await browser.settle(500, 10_000);
						if (r?.skip) {
							if (section.optional) {
								skipped.push({
									name: section.name,
									title: section.title,
									reason: r.skip,
								});
								skippedNames.add(section.name);
								log(`  - ${section.name}: ${r.skip}`);
								continue;
							}
							problems.push(`${section.name}: ${r.skip}`);
						}
					}
					if (section.waitFor && !(await browser.waitFor(section.waitFor))) {
						problems.push(
							`${section.name}: '${section.waitFor}' never appeared`,
						);
					}
					const wholePage =
						section.full &&
						(section.fullPage || opts.fullPage) &&
						browser instanceof ChromeBrowser;
					if (section.full && !wholePage) {
						const height = await browser.eval<number>(
							"Math.max(document.documentElement.scrollHeight, ...[...document.querySelectorAll('main, [data-scroll], .overflow-auto, .overflow-y-auto')].map((e) => e.scrollHeight))",
						);
						if (height > MAX_FULL_CSS_PX)
							log(
								`  (${section.name}: ${height} css px is taller than the ${MAX_FULL_CSS_PX} cap; --chrome with --full-page photographs it whole)`,
							);
						await browser.setViewport(
							size.w,
							Math.min(Math.max(height, size.h), MAX_FULL_CSS_PX),
							opts.scale,
						);
						await browser.settle(500, 8_000);
					}
					// MFW_SHOTS_HOVER="<css selector>": hover that element before the shot
					// (to look at a tooltip); the file name gains a `-hover` suffix.
					const hoverSel = process.env.MFW_SHOTS_HOVER;
					if (hoverSel && !(await browser.hover(hoverSel))) {
						log(`  (hover: nothing matches ${hoverSel} on ${section.name})`);
					}
					await Bun.sleep(250);
					const file = fileName(section.name, theme, size);
					const files =
						wholePage && browser instanceof ChromeBrowser
							? (
									await browser.screenshotFullPage(join(input.outDir, file))
								).map((f) => basename(f))
							: [file];
					if (!(wholePage && browser instanceof ChromeBrowser))
						await browser.screenshot(join(input.outDir, file));
					let expectedDrops = 0;
					for (const issue of browser.takeIssues()) {
						// The daemon was stopped on purpose: its open streams ending is the state being photographed.
						if (
							stoppedOnPurpose &&
							issue.kind === "fetch" &&
							/ERR_(INCOMPLETE_CHUNKED_ENCODING|CONNECTION_(REFUSED|RESET|CLOSED)|EMPTY_RESPONSE)/.test(
								issue.text,
							)
						) {
							expectedDrops++;
							continue;
						}
						if (
							section.refuses &&
							((issue.kind === "http" &&
								issue.text.startsWith(
									`HTTP ${section.refusesStatus ?? 400}: `,
								) &&
								issue.text.includes(`/api/trpc/${section.refuses}?`)) ||
								(section.refusesStatus !== undefined &&
									issue.kind === "console" &&
									issue.text.includes(section.refuses)))
						) {
							log(`  (expected refusal: ${issue.text.slice(0, 120)})`);
							continue;
						}
						problems.push(
							`${section.name} (${theme}, ${sizeName(size)}): ${issue.kind}: ${issue.text}`,
						);
					}
					if (expectedDrops > 0)
						log(
							`  (${expectedDrops} stream(s) dropped with the daemon, expected)`,
						);
					for (const f of files) {
						entries.push({
							name: section.name,
							title: section.title,
							path: f,
							file: f,
							viewport: size,
							scale: opts.scale,
							theme,
							route,
						});
						log(`  ${f}`);
					}
				} catch (e) {
					// One section failing is reported and the batch goes on.
					problems.push(
						`${section.name} (${theme}, ${sizeName(size)}): ${e instanceof Error ? e.message : String(e)}`,
					);
					log(
						`  ! ${section.name}: ${e instanceof Error ? e.message : String(e)}`,
					);
				}
			}
		}
	}
	await closeBrowser();
	if (knownWarnings > 0)
		log(
			`  (ignored ${knownWarnings} known React hydration warning(s): saved theme applied before hydration)`,
		);
	return { entries, skipped, problems };
}

// ---- entry ---------------------------------------------------------------------

let exitCode = 1;
try {
	exitCode = await main();
} catch (e) {
	if (e instanceof UsageError) {
		console.error(`${e.message}\n\n${USAGE}`);
		exitCode = 2;
	} else {
		console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
		exitCode = 1;
	}
} finally {
	await cleanup();
}
process.exit(exitCode);
