/**
 * Every file name the real CLIs were seen to make beside a login (2.1.332 and
 * codex, in the owner's audited sign-in run), spelled as seen, in every state
 * an audit of mfw's can meet it. A made-up temp name once passed here while
 * the real one blocked every new agent, so nothing in this file is invented.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	auditLoginDir,
	checkFleetLogin,
	clearQuarantine,
	type FleetCli,
	finishFleetLaunch,
	fleetLoginDir,
	fleetRunState,
	lendFleetLogin,
	prepareFleetLaunch,
	readFleetSightings,
	readQuarantine,
	sweepLoginLeftovers,
} from "../src/containment/fleet-config.ts";
import { fakeLoginPath, seedFleetLogin } from "./support/fleet-login.ts";

/** The two temp files the real `claude` made while it signed in. */
const CLAUDE_TEMPS = [
	".credentials.json.tmp.051e6861",
	".credentials.json.tmp.3a2f503b",
] as const;
/** The other spelling its binary matches: `.tmp.<pid>.<12 hex>`. */
const CLAUDE_PID_TEMP = ".credentials.json.tmp.4711.0123456789ab";
const CLAUDE_WRITE_LOCK = ".storage-write.lock";
/** What the real `codex` made beside the login it saved. */
const CODEX_FILES = [".auth-ZR5iDQ", "auth.json.lock", "auth.lock"] as const;
const CODEX_DIRS = ["log", "tmp"] as const;

const SIX_MINUTES = 6 * 60_000;
const later = () => Date.now() + SIX_MINUTES;

let base: string;
let home: string;

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "mfw-names-")));
	home = join(base, "mfw");
	mkdirSync(home, { mode: 0o700 });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const at = (name: string, cli: FleetCli = "claude") =>
	join(fleetLoginDir(home, cli), name);
const file = (path: string, text = "x", mode = 0o600) =>
	writeFileSync(path, text, { mode });
const prepare = (runId = "r1", cli: FleetCli = "claude", apiKeyAuth = false) =>
	prepareFleetLaunch({
		mfwHome: home,
		cli,
		runState: fleetRunState(join(base, `clone-${runId}/tree`), cli, runId),
		apiKeyAuth,
	});
const blocked = (cli: FleetCli = "claude") =>
	auditLoginDir(home, cli).map((p) => p.name);

describe("claude: a temp file of a save, by its real name", () => {
	test.each([
		...CLAUDE_TEMPS,
		CLAUDE_PID_TEMP,
	])("%s never blocks: during another run's save, at its end, or left by a killed one", async (name) => {
		seedFleetLogin(home);
		const running = await prepare("running");
		file(at(name));
		// Another run's audit meets it mid-save.
		expect(blocked()).toEqual([]);
		expect(checkFleetLogin(home, "claude").state).toBe("ready");
		await prepare("meanwhile");
		// The audit at the end of the run that was killed during the save.
		expect(finishFleetLaunch(home, "claude", running)).toEqual([]);
		expect(readQuarantine(home, "claude")).toBeNull();
		await prepare("after");
		expect(clearQuarantine(home, "claude")).toEqual([]);
		// A young one may be a save in progress: nobody removes it.
		expect(sweepLoginLeftovers(home, "claude")).toEqual([]);
		expect(existsSync(at(name))).toBe(true);
	});

	test("one that is gone a moment later leaves no trace", async () => {
		seedFleetLogin(home);
		file(at(CLAUDE_TEMPS[0]));
		await prepare("a");
		rmSync(at(CLAUDE_TEMPS[0]));
		await prepare("b");
		expect(readQuarantine(home, "claude")).toBeNull();
	});

	test("mfw removes it once nothing can still be writing it, and says so", async () => {
		seedFleetLogin(home);
		const launch = await prepare("a");
		for (const name of [...CLAUDE_TEMPS, CLAUDE_PID_TEMP]) file(at(name));
		const lines = finishFleetLaunch(home, "claude", launch, new Date(later()));
		expect(readdirSync(fleetLoginDir(home, "claude"))).toEqual([
			".credentials.json",
		]);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("removed");
		expect(lines[0]).toContain(JSON.stringify(CLAUDE_TEMPS[0]));
		expect(readQuarantine(home, "claude")).toBeNull();
	});

	test("a temp file whose modification time was set back is no older for it", () => {
		seedFleetLogin(home);
		file(at(CLAUDE_TEMPS[0]));
		// What any run can do to a file it writes: only the change time moves on
		// with the clock whatever it sets.
		const anHourAgo = new Date(Date.now() - 60 * 60_000);
		utimesSync(at(CLAUDE_TEMPS[0]), anHourAgo, anHourAgo);
		expect(sweepLoginLeftovers(home, "claude")).toEqual([]);
		expect(existsSync(at(CLAUDE_TEMPS[0]))).toBe(true);
		expect(sweepLoginLeftovers(home, "claude", later())).toHaveLength(1);
	});

	test("the login itself is never what gets removed", () => {
		seedFleetLogin(home);
		const ino = lstatSync(fakeLoginPath(home, "claude")).ino;
		expect(sweepLoginLeftovers(home, "claude", later())).toEqual([]);
		expect(lstatSync(fakeLoginPath(home, "claude")).ino).toBe(ino);
	});

	test.each([
		["a directory", (p: string) => mkdirSync(p)],
		["a link", (p: string) => symlinkSync("/etc/hostname", p)],
		[
			"a second name of a file",
			(p: string) => {
				file(join(base, "outside"));
				linkSync(join(base, "outside"), p);
			},
		],
		["executable", (p: string) => file(p, "#!/bin/sh\n", 0o700)],
		["too large", (p: string) => file(p, "x".repeat(65 * 1024))],
	] as const)("under the real name, %s still blocks, however old", (_what, make) => {
		seedFleetLogin(home);
		make(at(CLAUDE_TEMPS[0]));
		expect(blocked()).toEqual([CLAUDE_TEMPS[0]]);
		expect(sweepLoginLeftovers(home, "claude", later())).toEqual([]);
		expect(lstatSync(at(CLAUDE_TEMPS[0]))).toBeDefined();
		expect(blocked()).toEqual([CLAUDE_TEMPS[0]]);
	});

	test.each([
		".credentials.json.tmp.051e686",
		".credentials.json.tmp.051e68610",
		".credentials.json.tmp.051E6861",
		".credentials.json.tmp.051e686g",
		".credentials.json.tmp.051e6861.x",
		"settings.json.tmp.051e6861",
	])("a name that only looks like one blocks: %s", (name) => {
		seedFleetLogin(home);
		file(at(name));
		expect(blocked()).toEqual([name]);
	});

	test("more at once than saves could leave blocks", () => {
		seedFleetLogin(home);
		for (let i = 0; i < 8; i++) file(at(`.credentials.json.tmp.0000000${i}`));
		expect(blocked()).toEqual([]);
		file(at(".credentials.json.tmp.00000008"));
		expect(blocked()).toHaveLength(9);
	});
});

describe("claude: its locks, as a killed run leaves them", () => {
	const old = (path: string) => {
		const then = new Date(Date.now() - 120_000);
		utimesSync(path, then, then);
	};

	test("everything the real sign-in made, left at once, blocks nothing", async () => {
		seedFleetLogin(home);
		for (const name of CLAUDE_TEMPS) file(at(name));
		mkdirSync(at(CLAUDE_WRITE_LOCK));
		old(at(CLAUDE_WRITE_LOCK));
		await prepare();
		expect(readQuarantine(home, "claude")).toBeNull();
		// The lock is the CLI's to break (it calls one stale after 15 s).
		expect(sweepLoginLeftovers(home, "claude", later())).toHaveLength(1);
		expect(readdirSync(fleetLoginDir(home, "claude")).sort()).toEqual([
			".credentials.json",
			CLAUDE_WRITE_LOCK,
		]);
	});

	/** A run killed during a token refresh: the lock, its note, a note's temp. */
	test.each([
		[
			"beside a lock nobody renews",
			() => {
				mkdirSync(at(".oauth_refresh.lock"));
				file(at(".oauth_refresh.lock.owner"), '{"pid":1}');
				old(at(".oauth_refresh.lock"));
			},
		],
		[
			"with its lock gone",
			() => file(at(".oauth_refresh.lock.owner"), '{"pid":1}'),
		],
		[
			"half written",
			() => file(at(".oauth_refresh.lock.owner.tmp.051e6861"), "{"),
		],
	] as const)("the refresh lock's note %s blocks nothing, and goes later", async (_what, leave) => {
		seedFleetLogin(home);
		leave();
		await prepare();
		expect(readQuarantine(home, "claude")).toBeNull();
		sweepLoginLeftovers(home, "claude", later());
		expect(
			readdirSync(fleetLoginDir(home, "claude")).filter((n) =>
				n.startsWith(".oauth_refresh.lock.owner"),
			),
		).toEqual([]);
	});

	test("the note of a lock that is held now stays, whatever its age", () => {
		seedFleetLogin(home);
		file(at(".oauth_refresh.lock.owner"), '{"pid":1}');
		mkdirSync(at(".oauth_refresh.lock"));
		const renewed = new Date(later());
		utimesSync(at(".oauth_refresh.lock"), renewed, renewed);
		expect(sweepLoginLeftovers(home, "claude", later())).toEqual([]);
		expect(existsSync(at(".oauth_refresh.lock.owner"))).toBe(true);
	});
});

describe("claude: the same names in a run's own config dir", () => {
	// An API key run has no login dir, so the CLI keeps these with its config.
	test("are known, so no update of mfw is asked for", async () => {
		seedFleetLogin(home);
		const launch = await prepare("key", "claude", true);
		for (const name of CLAUDE_TEMPS) file(join(launch.mounts.root, name));
		mkdirSync(join(launch.mounts.root, CLAUDE_WRITE_LOCK));
		expect(finishFleetLaunch(home, "claude", launch)).toEqual([]);
		expect(readFleetSightings(home, "claude")).toEqual([]);
	});
});

describe("codex: its real names", () => {
	const leave = (dir: string) => {
		for (const name of CODEX_FILES) file(join(dir, name));
		for (const name of CODEX_DIRS) mkdirSync(join(dir, name));
	};

	test("in the config dir it is lent the login in: known, and gone with it", async () => {
		seedFleetLogin(home, "codex");
		const ino = lstatSync(fakeLoginPath(home, "codex")).ino;
		const launch = await prepare("a", "codex");
		lendFleetLogin(launch, { what: "task", runId: "a" });
		leave(launch.mounts.root);
		const lines = finishFleetLaunch(home, "codex", launch);
		expect(lines).toEqual([]);
		expect(existsSync(launch.mounts.root)).toBe(false);
		expect(lstatSync(fakeLoginPath(home, "codex")).ino).toBe(ino);
		expect(readdirSync(fleetLoginDir(home, "codex"))).toEqual(["auth.json"]);
		expect(readQuarantine(home, "codex")).toBeNull();
	});

	test("in the config dir of a run that never came back for them", async () => {
		seedFleetLogin(home, "codex");
		const launch = await prepare("a", "codex");
		// Lent by another process, which dies at once, as a killed launcher does.
		const child = Bun.spawnSync([
			process.execPath,
			"-e",
			`const m = await import(${JSON.stringify(join(import.meta.dir, "../src/containment/codex-checkout.ts"))});
const t = m.acquireCodexLogin(${JSON.stringify(home)}, { what: "task" });
m.lendCodexLogin(${JSON.stringify(home)}, t, ${JSON.stringify(launch.mounts.root)});`,
		]);
		expect(child.exitCode).toBe(0);
		leave(launch.mounts.root);
		// The next launch of any codex brings the login home first.
		await prepare("b", "codex");
		expect(readdirSync(fleetLoginDir(home, "codex"))).toEqual(["auth.json"]);
		expect(existsSync(launch.mounts.root)).toBe(false);
		expect(readQuarantine(home, "codex")).toBeNull();
	});

	test("with a stored API key, in a run's own config dir: known", async () => {
		seedFleetLogin(home, "codex");
		const launch = await prepare("a", "codex", true);
		leave(launch.mounts.root);
		expect(finishFleetLaunch(home, "codex", launch)).toEqual([]);
		expect(readFleetSightings(home, "codex")).toEqual([]);
	});

	// No codex mfw starts has its config dir here, so these were put there.
	test.each([
		".auth-ZR5iDQ",
		...CODEX_DIRS,
	])("in the login dir, %s blocks", (name) => {
		seedFleetLogin(home, "codex");
		if (name.startsWith(".")) file(at(name, "codex"));
		else mkdirSync(at(name, "codex"));
		expect(blocked("codex")).toEqual([name]);
		expect(sweepLoginLeftovers(home, "codex", later())).toEqual([]);
		expect(blocked("codex")).toEqual([name]);
	});

	test.each([
		"auth.json.lock",
		"auth.lock",
	])("in the login dir, an empty %s of the earlier layout goes; anything in it blocks", async (name) => {
		seedFleetLogin(home, "codex");
		file(at(name, "codex"), "");
		await prepare("a", "codex");
		expect(existsSync(at(name, "codex"))).toBe(false);
		file(at(name, "codex"), "smuggled");
		await expect(prepare("b", "codex")).rejects.toThrow(name);
	});
});
