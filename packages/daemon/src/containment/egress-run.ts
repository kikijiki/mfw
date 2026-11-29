/**
 * The per-run egress lifecycle (design "Egress"): one proxy process and one
 * socket directory per sandboxed run.
 *
 * The proxy is a host-side child of the run's `run.sh`, so it lives in the
 * run's tmux session and survives a daemon restart exactly as the run does. It
 * holds the read end of a pipe from `run.sh` and exits when that closes, which
 * happens however the script ends, SIGKILL included.
 *
 * Three locations, none readable from another run's sandbox:
 *
 * - `<socket root>/s/<hash>/e.sock`: the socket directory, the only part bound
 *   into the sandbox (read-only, pinned). It holds nothing else. It is outside
 *   `$MFW_HOME` and short (socket-root.ts), because a unix socket path is
 *   limited to 107 bytes;
 * - `<runDir>/egress/`: config and counters, in the host-only run root;
 * - `$MFW_HOME/run/e/<hash>.json`: the index recovery uses to find a proxy whose
 *   run is gone.
 */

import { dlopen, FFIType } from "bun:ffi";
import { createHash } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
	DEFAULT_UPLOAD_BUDGET,
	egressSocketPath,
	type UploadBudget,
} from "./egress-proxy.ts";
import {
	ensurePrivateDir,
	ensureSocketRoot,
	socketHomeName,
	socketRoot,
} from "./socket-root.ts";

export const EGRESS_SOCKET_NAME = "e.sock";

const AllowEntrySchema = z.strictObject({
	host: z.string().min(1).max(253),
	port: z.number().int().min(1).max(65535),
});

const RunEgressConfigSchema = z.strictObject({
	version: z.literal(1),
	runId: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
	socketPath: z.string().startsWith("/"),
	statsPath: z.string().startsWith("/"),
	indexPath: z.string().startsWith("/"),
	allow: z.array(AllowEntrySchema).max(256),
	uploadBudget: z.strictObject({
		perDestinationBytes: z.number().int().positive(),
		totalBytes: z.number().int().positive(),
	}),
});

export type RunEgressConfig = z.infer<typeof RunEgressConfigSchema>;

/** The proxy writes over and deletes what its config names. */
class EgressPathError extends Error {
	constructor(what: string) {
		super(
			`the egress proxy's config names ${what} in a path that is not the shape mfw writes, so nothing there is written or deleted`,
		);
		this.name = "EgressPathError";
	}
}

/**
 * The two paths a proxy deletes, in the shape {@link runEgressPaths} gives them:
 * `<home>/run/e/<run hash>.json` and `<base>/<home hash>/s/<run hash>/e.sock`.
 * The base is the daemon's own choice from its environment, which the proxy
 * does not have, so everything below it is checked instead.
 */
function assertEndpoints(
	config: Pick<RunEgressConfig, "runId" | "socketPath" | "indexPath">,
): void {
	const id = shortId(config.runId);
	const { indexPath, socketPath } = config;
	const entries = dirname(indexPath);
	const runs = dirname(entries);
	if (
		resolve(indexPath) !== indexPath ||
		basename(indexPath) !== `${id}.json` ||
		basename(entries) !== "e" ||
		basename(runs) !== "run"
	) {
		throw new EgressPathError("its index");
	}
	const own = dirname(socketPath);
	const sockets = dirname(own);
	if (
		resolve(socketPath) !== socketPath ||
		basename(socketPath) !== EGRESS_SOCKET_NAME ||
		basename(own) !== id ||
		basename(sockets) !== "s" ||
		basename(dirname(sockets)) !== socketHomeName(dirname(runs))
	) {
		throw new EgressPathError("its socket");
	}
}

/** A proxy's config, as its process reads it from `configPath`. */
export function parseRunEgressConfig(
	configPath: string,
	text: string,
): RunEgressConfig {
	const config = RunEgressConfigSchema.parse(JSON.parse(text));
	assertEndpoints(config);
	if (config.statsPath !== join(dirname(configPath), "stats.json")) {
		throw new EgressPathError("its counters");
	}
	return config;
}

const IndexSchema = z.strictObject({
	runId: z.string(),
	socketDir: z.string().startsWith("/"),
	pid: z.number().int().positive().optional(),
	startTicks: z.string().optional(),
});

/**
 * Proxied runs on this machine. Each proxy is its own process, so the
 * per-process connection cap does not bound the machine; this does, at 64
 * connections and one Bun process per run.
 */
export const MAX_PROXIED_RUNS = 32;

/** The proxy's descriptor limit: its 64 connections, two sockets each, and room. */
export const PROXY_MAX_OPEN_FILES = 512;

export class EgressCapacityError extends Error {
	constructor(max: number) {
		super(
			`this machine already runs ${max} proxied agent runs, the most it allows`,
		);
		this.name = "EgressCapacityError";
	}
}

export interface RunEgressPaths {
	socketDir: string;
	socketPath: string;
	stateDir: string;
	configPath: string;
	statsPath: string;
	indexPath: string;
}

const shortId = (runId: string): string =>
	createHash("sha256").update(runId).digest("hex").slice(0, 12);

const indexRoot = (mfwHome: string): string => join(mfwHome, "run", "e");

export function runEgressPaths(
	mfwHome: string,
	runDir: string,
	runId: string,
): RunEgressPaths {
	const socketPath = egressSocketPath(mfwHome, runId);
	const stateDir = join(runDir, "egress");
	return {
		socketDir: dirname(socketPath),
		socketPath,
		stateDir,
		configPath: join(stateDir, "config.json"),
		statsPath: join(stateDir, "stats.json"),
		indexPath: join(indexRoot(mfwHome), `${shortId(runId)}.json`),
	};
}

/**
 * Create the run's directories and proxy config, replacing what an earlier
 * launch of the same run left. Counters are kept, so a relaunch adds to them.
 */
export function prepareRunEgress(input: {
	mfwHome: string;
	runDir: string;
	runId: string;
	allow: readonly { host: string; port: number }[];
	/** Either limit left out takes its default. */
	uploadBudget?: Partial<UploadBudget>;
	maxRuns?: number;
}): RunEgressPaths {
	const paths = runEgressPaths(input.mfwHome, input.runDir, input.runId);
	ensureSocketRoot(input.mfwHome);
	for (const dir of [dirname(paths.socketDir), indexRoot(input.mfwHome)]) {
		ensurePrivateDir(dir);
	}
	const max = input.maxRuns ?? MAX_PROXIED_RUNS;
	if (countProxiedRuns(input.mfwHome, input.runId) >= max) {
		throw new EgressCapacityError(max);
	}
	rmSync(paths.socketDir, { recursive: true, force: true });
	ensurePrivateDir(paths.socketDir);
	ensurePrivateDir(paths.stateDir);
	const config: RunEgressConfig = {
		version: 1,
		runId: input.runId,
		socketPath: paths.socketPath,
		statsPath: paths.statsPath,
		indexPath: paths.indexPath,
		allow: input.allow.map((a) => ({ host: a.host, port: a.port })),
		uploadBudget: { ...DEFAULT_UPLOAD_BUDGET, ...input.uploadBudget },
	};
	writePrivate(paths.configPath, JSON.stringify(config));
	writePrivate(
		paths.indexPath,
		JSON.stringify({ runId: input.runId, socketDir: paths.socketDir }),
	);
	return paths;
}

/**
 * Runs holding a proxy, other than `except`: a process that still matches its
 * start time, or an entry from a launch still inside its grace period.
 */
function countProxiedRuns(mfwHome: string, except: string): number {
	const root = indexRoot(mfwHome);
	const now = Date.now();
	let count = 0;
	for (const name of readdirSync(root)) {
		if (!/^[0-9a-f]{12}\.json$/.test(name)) continue;
		const path = join(root, name);
		try {
			const entry = IndexSchema.parse(JSON.parse(readFileSync(path, "utf8")));
			if (entry.runId === except) continue;
			const live =
				entry.pid && entry.startTicks
					? processStartTicks(entry.pid) === entry.startTicks
					: now - lstatSync(path).mtimeMs < EGRESS_SWEEP_GRACE_MS;
			if (live) count++;
		} catch {
			// Damaged or just removed: the sweep's to deal with.
		}
	}
	return count;
}

function writePrivate(path: string, content: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, content, { mode: 0o600, flag: "w" });
	chmodSync(tmp, 0o600);
	renameSync(tmp, path);
}

/** Field 22 of `/proc/<pid>/stat`: with the pid, it identifies one process. */
export function processStartTicks(pid: number): string | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
		// The command name may hold spaces and parentheses; fields resume after the last `)`.
		const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return rest[19] ?? null;
	} catch {
		return null;
	}
}

/**
 * Have the kernel end this process in `seconds`, whatever its event loop is
 * doing: `alarm(2)` with SIGALRM left at its default action. Timers cannot do
 * this, because a stuck loop never runs them.
 */
export function armProxyHardExit(seconds: number): void {
	const libc = dlopen("libc.so.6", {
		alarm: { args: [FFIType.u32], returns: FFIType.u32 },
	});
	libc.symbols.alarm(seconds);
}

/** Called by the proxy once it listens, so recovery can identify it. */
export function recordProxyProcess(config: RunEgressConfig): void {
	assertEndpoints(config);
	const startTicks = processStartTicks(process.pid);
	if (!startTicks) return;
	writePrivate(
		config.indexPath,
		JSON.stringify({
			runId: config.runId,
			socketDir: dirname(config.socketPath),
			pid: process.pid,
			startTicks,
		}),
	);
}

/**
 * Whether the index still names this very process. A relaunch of the run
 * replaces the socket and the index, and those are then the new proxy's.
 */
export function ownsRunEgressEndpoints(config: RunEgressConfig): boolean {
	try {
		const entry = IndexSchema.parse(
			JSON.parse(readFileSync(config.indexPath, "utf8")),
		);
		return (
			entry.pid === process.pid &&
			entry.startTicks !== undefined &&
			entry.startTicks === processStartTicks(process.pid)
		);
	} catch {
		return false;
	}
}

/** The proxy's own cleanup on a normal exit. */
export function removeRunEgressEndpoints(config: RunEgressConfig): void {
	try {
		assertEndpoints(config);
	} catch {
		return;
	}
	if (!ownsRunEgressEndpoints(config)) return;
	rmSync(dirname(config.socketPath), { recursive: true, force: true });
	rmSync(config.indexPath, { force: true });
}

/**
 * Wait for a run's proxy to be gone. True if it is, false if it was still
 * there at the deadline. A pid is compared with its start time, so a reused
 * pid never counts as the proxy.
 */
export async function waitForRunProxyExit(
	mfwHome: string,
	runId: string,
	timeoutMs: number,
): Promise<boolean> {
	const indexPath = join(indexRoot(mfwHome), `${shortId(runId)}.json`);
	const end = Date.now() + timeoutMs;
	for (;;) {
		let entry: z.infer<typeof IndexSchema>;
		try {
			entry = IndexSchema.parse(JSON.parse(readFileSync(indexPath, "utf8")));
		} catch {
			return true;
		}
		if (
			!entry.pid ||
			!entry.startTicks ||
			processStartTicks(entry.pid) !== entry.startTicks
		) {
			return true;
		}
		if (Date.now() >= end) return false;
		await Bun.sleep(25);
	}
}

export interface EgressSweepReport {
	killed: number;
	removed: number;
	kept: number;
}

/** A launch writes its index entry just before its tmux session exists. */
export const EGRESS_SWEEP_GRACE_MS = 60_000;

/**
 * Remove what a dead run left: kill its proxy and delete its socket directory.
 * `isLive` answers null when it cannot tell, and such a run is kept: losing a
 * live run's network is worse than a leftover until the next sweep. A pid is
 * signalled only if its start time still matches, so a reused pid is never
 * killed. An unreadable index entry is removed with nothing signalled.
 */
export async function sweepRunEgress(
	mfwHome: string,
	isLive: (runId: string) => Promise<boolean | null>,
	opts: { graceMs?: number; now?: number } = {},
): Promise<EgressSweepReport> {
	const graceMs = opts.graceMs ?? EGRESS_SWEEP_GRACE_MS;
	const now = opts.now ?? Date.now();
	const report: EgressSweepReport = { killed: 0, removed: 0, kept: 0 };
	const root = indexRoot(mfwHome);
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return report;
	}
	const socketsRoot = join(socketRoot(mfwHome), "s");
	for (const name of names) {
		if (!/^[0-9a-f]{12}\.json$/.test(name)) continue;
		const path = join(root, name);
		let entry: z.infer<typeof IndexSchema> | null = null;
		try {
			entry = IndexSchema.parse(JSON.parse(readFileSync(path, "utf8")));
		} catch {
			// Written atomically, so this is damage. Its socket dir has the same hash.
		}
		let young = false;
		try {
			young = graceMs > 0 && now - lstatSync(path).mtimeMs < graceMs;
		} catch {
			continue; // Its proxy removed it just now.
		}
		if (young || (entry && (await isLive(entry.runId)) !== false)) {
			report.kept++;
			continue;
		}
		// No proxy is the system's first process, or this one.
		if (
			entry?.pid &&
			entry.pid > 1 &&
			entry.pid !== process.pid &&
			entry.startTicks
		) {
			if (processStartTicks(entry.pid) === entry.startTicks) {
				try {
					process.kill(entry.pid, "SIGKILL");
					report.killed++;
				} catch {
					// Already gone.
				}
			}
		}
		// Derived from the index file's name, never from its contents.
		rmSync(join(socketsRoot, name.slice(0, 12)), {
			recursive: true,
			force: true,
		});
		rmSync(path, { force: true });
		report.removed++;
	}
	return report;
}
