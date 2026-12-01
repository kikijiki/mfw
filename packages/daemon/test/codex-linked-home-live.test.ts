/**
 * One mfw home, spelled three ways an owner's can be: through a link, through
 * a linked parent folder, and relative. A launcher writes the home resolved,
 * the server resolves no link and the CLI takes the setting as it is, so the
 * login's record must read the same to all of them. Through the two real
 * launch paths: while a run holds the login nobody calls anything damaged, and
 * when the process that holds it dies, mfw takes it back by itself.
 *
 * No path here is resolved before mfw is given it: that is what is tested.
 *
 * The same for the host's own folder of records (`agents-state`, or the
 * `fleet` folder in it) when it is a link the owner made earlier, with the home
 * plain or linked: a run gives the login back, and the next one gets it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { BUN_NO_AUTOLOAD } from "../../core/src/bun-start.ts";
import { CodexLane } from "../src/codex-lane.ts";
import { AGENT_BASE_TOOLS } from "../src/containment/agent-profile.ts";
import {
	codexHeld,
	codexRecordProblem,
	recoverCodexCheckout,
} from "../src/containment/codex-checkout.ts";
import { checkFleetLogin } from "../src/containment/fleet-config.ts";
import { ensureRunDirLayout } from "../src/containment/run-dir.ts";
import { installWipHelper } from "../src/run-workspace/wip-helper-install.ts";
import type { CageConfig } from "./support/caged-launch.ts";
import { noSandbox } from "./support/codex-leftover.ts";
import { fakeLoginPath, seedFleetLogin } from "./support/fleet-login.ts";
import { PermittedAgentHost } from "./support/launch-permit.ts";
import { liveGate } from "./support/live-gate.ts";
import { runShTmux } from "./support/run-sh-tmux.ts";

const skip = liveGate("codex-linked-home-live", noSandbox());

const REPO = resolve(import.meta.dir, "../../..");
// Not under /tmp: the sandbox has its own.
const FIXTURES = join(REPO, ".work/live-sandbox");
const SUPPORT = join(import.meta.dir, "support");
const CLI = join(REPO, "packages/cli/src/main.ts");
const GIT = Bun.which("git") as string;

type Spelling =
	| "a plain home"
	| "a linked home"
	| "a linked parent"
	| "a relative path";
const SPELLINGS: Spelling[] = [
	"a linked home",
	"a linked parent",
	"a relative path",
];

interface World {
	base: string;
	/** Where the home really is. */
	real: string;
	/** What the owner set MFW_HOME to. */
	spelled: string;
	cage: CageConfig;
	cageFile: string;
	bin: string;
	project: string;
	stateDir: string;
	handle: ProjectDbHandle;
}

let w: World;
const children: Bun.Subprocess[] = [];

function toolDirs(): string[] {
	return AGENT_BASE_TOOLS.flatMap((tool) => {
		const found = Bun.which(tool);
		return found ? [dirname(realpathSync(found))] : [];
	});
}

/** A folder of the lane's records that the owner moved and left a link at. */
type LinkedFolder = "agents-state" | "agents-state/fleet";

async function makeWorld(
	spelling: Spelling,
	linked?: LinkedFolder,
): Promise<World> {
	mkdirSync(FIXTURES, { recursive: true });
	// The fixtures' own folder is real; the links are the ones made here.
	const base = realpathSync(mkdtempSync(join(FIXTURES, "link-")));
	const real = join(base, "real/mfw");
	mkdirSync(real, { recursive: true, mode: 0o700 });
	if (linked) {
		const moved = join(base, "moved", linked);
		mkdirSync(moved, { recursive: true, mode: 0o700 });
		mkdirSync(dirname(join(real, linked)), { recursive: true, mode: 0o700 });
		symlinkSync(moved, join(real, linked));
	}
	let spelled: string;
	if (spelling === "a plain home") {
		spelled = real;
	} else if (spelling === "a linked home") {
		spelled = join(base, "mfw-link");
		symlinkSync(real, spelled);
	} else if (spelling === "a linked parent") {
		symlinkSync(join(base, "real"), join(base, "linked"));
		spelled = join(base, "linked/mfw");
	} else {
		spelled = relative(process.cwd(), real);
	}
	seedFleetLogin(spelled, "codex");
	writeFileSync(join(spelled, "credentials.json"), "{}\n");
	const home = join(base, "home");
	const bin = join(home, ".local/bin");
	mkdirSync(bin, { recursive: true });
	const shim = join(base, "systemd-run-shim");
	writeFileSync(
		shim,
		'#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
	);
	chmodSync(shim, 0o755);
	const cage: CageConfig = {
		home,
		path: [
			bin,
			dirname(realpathSync(process.execPath)),
			dirname(realpathSync(GIT)),
			...toolDirs(),
		].join(":"),
		shim,
	};
	const cageFile = join(base, "cage.json");
	writeFileSync(cageFile, JSON.stringify(cage));
	const project = join(base, "project");
	const stateDir = join(project, ".mfw");
	mkdirSync(stateDir, { recursive: true });
	return {
		base,
		real,
		spelled,
		cage,
		cageFile,
		bin,
		project,
		stateDir,
		handle: await openProjectDb(stateDir),
	};
}

/** A stub codex that does nothing for `seconds`, then ends well. */
function stubCodex(seconds: number): void {
	const script = join(w.bin, "codex");
	writeFileSync(script, `#!/bin/sh\nsleep ${seconds}\necho reviewed\n`);
	chmodSync(script, 0o755);
}

/** A run's clone under the home, reached the way the owner spells it. */
function clone(name: string): string {
	const dir = join(w.spelled, "workspaces", name);
	mkdirSync(join(dir, "tree"), { recursive: true });
	mkdirSync(join(dir, "git"), { recursive: true });
	writeFileSync(join(dir, "mfw-workspace.json"), "{}");
	Bun.spawnSync([
		GIT,
		"--git-dir",
		join(dir, "git"),
		"init",
		"-q",
		"--template=",
	]);
	return join(dir, "tree");
}

interface Lent {
	root: string;
	holder: { pid: number; what: string };
}

/** The record once the login has moved. */
async function lent(ended: () => boolean, log: () => string): Promise<Lent> {
	const record = join(w.real, "agents-state/fleet/codex.checkout.json");
	for (let i = 0; i < 800 && !ended(); i++) {
		await Bun.sleep(50);
		try {
			const r = JSON.parse(readFileSync(record, "utf8")) as Lent;
			if (r.root && existsSync(join(r.root, "auth.json"))) return r;
		} catch {
			// Not there yet.
		}
	}
	throw new Error(`the login was never lent: ${log()}`);
}

/** The reviewer's path: the process that launches is the one that holds. */
async function launchReview() {
	const input = join(w.base, "review.json");
	writeFileSync(
		input,
		JSON.stringify({
			mfwHome: w.spelled,
			tree: clone(`ro-${randomUUID().slice(0, 8)}`),
			projectRoot: w.project,
			stateDir: w.stateDir,
			cage: w.cage,
		}),
	);
	const out = join(w.base, "review.log");
	const child = Bun.spawn(
		[process.execPath, join(SUPPORT, "review-launch.ts"), input],
		{ stdout: Bun.file(out), stderr: Bun.file(`${out}.err`) },
	);
	children.push(child);
	const log = () =>
		[out, `${out}.err`]
			.map((f) => (existsSync(f) ? readFileSync(f, "utf8") : ""))
			.join("\n")
			.slice(-3000);
	return {
		holds: "reviewer" as const,
		loan: await lent(() => child.exitCode !== null, log),
		ended: child.exited,
		output: log,
	};
}

/** A task's path: the agent host's `run.sh`, its bridge, then the launcher. */
async function launchTask() {
	const runId = `conf-${randomUUID().slice(0, 12)}`;
	const runDir = join(w.stateDir, "runs", runId);
	ensureRunDirLayout(runDir);
	installWipHelper(join(runDir, "control"));
	writeFileSync(join(runDir, "control/steer.jsonl"), "");
	writeFileSync(join(runDir, "meta.json"), "{}\n");
	const { runner, procs } = runShTmux(
		{},
		{ MFW_CAGE_CONFIG: readFileSync(w.cageFile, "utf8") },
	);
	const host = new PermittedAgentHost(undefined, {
		tmuxRunner: runner,
		controlRoot: join(w.base, "control"),
	});
	const preload = join(SUPPORT, "caged-launcher-preload.ts");
	const agents = resolve(import.meta.dir, "../src/agents");
	await host.launch({
		runId,
		runDir,
		cwd: clone(runId),
		projectRoot: w.project,
		driverScript: join(agents, "drivers/app-server-driver.ts"),
		agentArgv: ["codex", "app-server"],
		bridgeArgv: [
			"bun",
			"run",
			`--preload=${preload}`,
			join(agents, "bridges/codex-app-server-bridge.ts"),
		],
		providerArgv: ["codex", "app-server"],
		env: { MFW_RUN_ID: runId },
		model: "fake",
		reasoningEffort: "high",
		initialMessage: "hello",
		steer: false,
		approvalMode: "autonomous",
		isolation: { mode: "bwrap", hidePaths: [w.real], mfwHome: w.spelled },
		runKind: "task",
		providerId: "codex-cli",
	});
	const session = procs.get(`mfw_${runId}`) as Bun.Subprocess;
	children.push(session);
	const log = () => {
		const raw = join(runDir, "raw.log");
		return existsSync(raw) ? readFileSync(raw, "utf8").slice(-3000) : "";
	};
	return {
		holds: "task" as const,
		loan: await lent(() => session.exitCode !== null, log),
		ended: session.exited,
		output: log,
	};
}

/** What the server and the owner's terminal see while the run holds it. */
async function expectHealthy(
	loan: Lent,
	holds: "reviewer" | "task",
): Promise<void> {
	// The server's own spelling: `resolve`, which follows no link.
	const server = resolve(w.spelled);
	expect(codexRecordProblem(server)).toBeNull();
	expect(codexHeld(server)?.holder).toBe(holds);
	const lane = new CodexLane({ mfwHome: server, ledger: undefined as never });
	expect(
		lane.waitReason({ type: "codex-cli", endpoint: false }, "task"),
	).toEndWith("has it");
	expect(recoverCodexCheckout(server, Date.now() + 60_000)).toEqual([]);
	expect(existsSync(join(loan.root, "auth.json"))).toBe(true);
	// The terminal takes MFW_HOME as it is set.
	const status = Bun.spawnSync(
		[process.execPath, ...BUN_NO_AUTOLOAD, CLI, "agents", "status", "codex"],
		{ env: { ...process.env, MFW_HOME: w.spelled, HOME: w.cage.home } },
	);
	const said = `${status.stdout}${status.stderr}`;
	expect(said).not.toContain("cannot read its record");
	expect(said).toContain("login: taken");
}

/** The login is back where it is stored, with nothing for the owner to do. */
function expectBack(): void {
	const server = resolve(w.spelled);
	expect(existsSync(fakeLoginPath(w.real, "codex"))).toBe(true);
	expect(codexRecordProblem(server)).toBeNull();
	expect(codexHeld(server)).toBeNull();
	expect(checkFleetLogin(server, "codex")).toEqual({ state: "ready" });
	// Nothing of the loan is left on record, for the next one to read.
	expect(
		existsSync(join(w.real, "agents-state/fleet/codex.checkout.json")),
	).toBe(false);
}

/** After each: every launcher this file started is ended with its world. */
async function dropWorld(): Promise<void> {
	for (const child of children.splice(0)) {
		child.kill("SIGKILL");
		await child.exited;
	}
	w.handle.close();
	rmSync(w.base, { recursive: true, force: true });
}

const LAUNCHES = [
	["a review", launchReview],
	["a task", launchTask],
] as const;

async function launcherDies(launch: (typeof LAUNCHES)[number][1]) {
	stubCodex(60);
	const run = await launch();
	await expectHealthy(run.loan, run.holds);

	const { pid } = run.loan.holder;
	// Only ever the launcher this test started.
	expect(pid).not.toBe(process.pid);
	expect(readFileSync(`/proc/${pid}/cmdline`, "utf8")).toMatch(
		/review-launch\.ts|caged-launcher\.ts/,
	);
	process.kill(pid, "SIGKILL");
	const server = resolve(w.spelled);
	const record = join(w.real, "agents-state/fleet/codex.checkout.json");
	for (let i = 0; i < 100 && existsSync(record); i++) {
		// What every look of the server does; the grace passes by the clock.
		recoverCodexCheckout(server);
		recoverCodexCheckout(server, Date.now() + 31_000);
		await Bun.sleep(100);
	}
	expectBack();
}

describe.skipIf(skip !== null).each(SPELLINGS)("MFW_HOME as %s", (spelling) => {
	beforeEach(async () => {
		w = await makeWorld(spelling);
	});
	afterEach(dropWorld);

	test.each(LAUNCHES)(
		"%s whose launcher dies: healthy while it holds, and taken back with nothing to do",
		(_, launch) => launcherDies(launch),
		120_000,
	);

	test("a review that ends well gives the login back itself", async () => {
		stubCodex(5);
		const run = await launchReview();
		await expectHealthy(run.loan, run.holds);
		await run.ended;
		expect(run.output()).toContain('{"exitCode":0}');
		expectBack();
	}, 120_000);
});

describe.skipIf(skip !== null).each([
	["agents-state", "a plain home"],
	["agents-state", "a linked home"],
	["agents-state/fleet", "a plain home"],
	["agents-state/fleet", "a linked home"],
] as const)(
	"%s as a link that was already there, with %s",
	(linked, spelling) => {
		beforeEach(async () => {
			w = await makeWorld(spelling, linked);
		});
		afterEach(dropWorld);

		const record = () => join(w.real, "agents-state/fleet/codex.checkout.json");

		test.each(LAUNCHES)(
			"%s ends well and gives the login back, and so does the one after it",
			async (_, launch) => {
				stubCodex(5);
				for (const turn of ["the first", "the second"]) {
					const run = await launch();
					await expectHealthy(run.loan, run.holds);
					await run.ended;
					const said = run.output();
					expect(said, turn).not.toContain("cannot read its record");
					expect(said, turn).not.toContain("stays where this run had it");
					expect(existsSync(record()), `${turn}: ${said}`).toBe(false);
					expectBack();
				}
			},
			120_000,
		);

		test.each(LAUNCHES)(
			"%s whose launcher dies: healthy while it holds, and taken back with nothing to do",
			(_, launch) => launcherDies(launch),
			120_000,
		);
	},
);
