import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";

const TEST_HOME_PREFIX = "mfw-test-";
const WORKTREE_IGNORE = "**/worktrees/**";

/**
 * The suite owns exactly one direct child of the system temp directory. Keep
 * this check next to cleanup so a future refactor cannot turn a missing or
 * ambient MFW_HOME into a recursive-delete target.
 */
export function validateTestHome(path: string, tempRoot = tmpdir()): string {
	const home = resolve(path);
	const root = resolve(tempRoot);
	if (
		root === parse(root).root ||
		dirname(home) !== root ||
		!basename(home).startsWith(TEST_HOME_PREFIX) ||
		basename(home).length === TEST_HOME_PREFIX.length
	) {
		throw new Error(`refusing to clean unvalidated test home: ${path}`);
	}
	return home;
}

/**
 * Test files per `bun test` process; see `testShards`. Small enough that one
 * shard ends within a single time-limited call. The API's tests boot a whole
 * daemon each, so fewer of them go into one.
 */
export const SHARD_FILES = 20;
export const API_SHARD_FILES = 4;

export function testArgs(
	repoRoot: string,
	files?: readonly string[],
): string[] {
	return [
		"test",
		"--path-ignore-patterns",
		WORKTREE_IGNORE,
		...(files ?? [join(repoRoot, "packages"), join(repoRoot, "apps")]),
	];
}

const dealt = (files: readonly string[], size: number): string[][] => {
	const count = Math.ceil(files.length / size);
	return Array.from({ length: count }, (_, shard) =>
		files.filter((_, i) => i % count === shard),
	);
};

/**
 * Splits the suite into several `bun test` processes. One process running
 * everything (~3500 tests, minutes) has segfaulted in Bun 1.3.13 on CI late in
 * the run, after every test passed; short-lived processes do not accumulate
 * whatever it trips over. Files are sorted so shards are stable, and dealt out
 * in turn: slow files of one kind sit side by side by name.
 *
 * Three groups never share a process: the web app's, because after one of them
 * Bun 1.3.13 fails to resolve an import when the daemon bundles its MCP server;
 * the API's, which are slower and so fewer to a process; and the rest.
 */
export function testShards(
	files: readonly string[],
	size = SHARD_FILES,
	apiSize = API_SHARD_FILES,
): string[][] {
	const web: string[] = [];
	const api: string[] = [];
	const rest: string[] = [];
	for (const file of [...files].sort()) {
		if (/\/apps\/start\/src\//.test(file)) web.push(file);
		else if (file.includes("/packages/api/test/")) api.push(file);
		else rest.push(file);
	}
	return [...dealt(web, size), ...dealt(api, apiSize), ...dealt(rest, size)];
}

/** The shards a run was asked for: all of them, or the one `--shard N` names. */
export function chosenShards(argv: readonly string[], count: number): number[] {
	if (argv.length === 0) return Array.from({ length: count }, (_, i) => i);
	const [flag, value, ...rest] = argv;
	const n = Number(value);
	if (
		flag !== "--shard" ||
		rest.length > 0 ||
		!/^[1-9][0-9]*$/.test(value ?? "")
	)
		throw new Error("usage: bun run test [--shard N]");
	if (n > count)
		throw new Error(`there is no shard ${n}: the suite has ${count}`);
	return [n - 1];
}

export async function discoverTests(repoRoot: string): Promise<string[]> {
	const found: string[] = [];
	for (const tree of ["packages", "apps"]) {
		const glob = new Bun.Glob("**/*.test.{ts,tsx}");
		for await (const rel of glob.scan({ cwd: join(repoRoot, tree) })) {
			if (/(^|\/)(node_modules|worktrees)\//.test(rel)) continue;
			found.push(join(repoRoot, tree, rel));
		}
	}
	return found;
}

export function testEnvironment(
	home: string,
	socket: string,
	ambient: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	return {
		...ambient,
		MFW_HOME: home,
		MFW_TMUX_SOCKET: socket,
	};
}

function stopProcessGroup(pid: number, signal: NodeJS.Signals) {
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

async function stopTmux(socket: string) {
	try {
		const proc = Bun.spawn(["tmux", "-L", socket, "kill-server"], {
			stdout: "ignore",
			stderr: "ignore",
		});
		await proc.exited;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

export async function main(
	argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
	const repoRoot = resolve(import.meta.dir, "..");
	const shards = testShards(await discoverTests(repoRoot));
	// Before anything is made: an argument that names nothing runs nothing.
	const chosen = chosenShards(argv, shards.length);
	const explicitHome = validateTestHome(
		await mkdtemp(join(tmpdir(), TEST_HOME_PREFIX)),
	);
	const socket = `mfw-test-${process.pid}-${randomUUID().slice(0, 12)}`;
	let child: ReturnType<typeof Bun.spawn> | undefined;
	const forward = (signal: NodeJS.Signals) => {
		if (child) stopProcessGroup(child.pid, signal);
	};
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	const signalHandlers = signals.map((signal) => ({
		signal,
		handle: () => forward(signal),
	}));
	for (const { signal, handle } of signalHandlers) process.on(signal, handle);

	try {
		let exitCode = 0;
		for (const i of chosen) {
			const shard = shards[i] as string[];
			console.log(`\n== test shard ${i + 1}/${shards.length} ==`);
			child = Bun.spawn([process.execPath, ...testArgs(repoRoot, shard)], {
				cwd: repoRoot,
				env: testEnvironment(explicitHome, socket),
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
				// All ordinary descendants stay in this private process group. The
				// finally block can therefore reap stragglers without touching
				// another test invocation or the operator's processes.
				detached: true,
			});
			const code = await child.exited;
			stopProcessGroup(child.pid, "SIGKILL");
			if (code !== 0 && exitCode === 0) exitCode = code;
		}
		return exitCode;
	} finally {
		for (const { signal, handle } of signalHandlers)
			process.off(signal, handle);
		if (child) {
			stopProcessGroup(child.pid, "SIGTERM");
			await Bun.sleep(50);
			stopProcessGroup(child.pid, "SIGKILL");
		}
		await stopTmux(socket);
		await rm(validateTestHome(explicitHome), {
			recursive: true,
			force: true,
		});
	}
}

if (import.meta.main) process.exitCode = await main();
