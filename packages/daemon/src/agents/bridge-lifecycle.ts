/**
 * When a bridge ends. A bridge lives between the driver (its parent, on its
 * stdin and stdout) and a provider process, and must outlive neither:
 *
 * - its input keeps being read while a request is waiting for the provider, so
 *   a closed input is always seen. (A bridge that stopped reading until its
 *   handler answered used a whole core for ever once the provider was gone.)
 * - a closed input, a dead parent or a closed output ends it;
 * - a provider that cannot start, closes its input or exits is reported once.
 *
 * Bundled into the bridges: node builtins only.
 */

import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";

const PARENT_POLL_MS = 250;
/** How long a handler may still take once the input has closed. */
const DRAIN_MS = 300;
/**
 * How long a provider may take after SIGTERM. The sandbox launcher audits and
 * cleans up after its CLI, so it gets a real chance before SIGKILL.
 */
const TERM_GRACE_MS = 2500;
/** How long the provider's last output may take after it exited. */
const LAST_OUTPUT_MS = 300;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const hasExited = (child: ChildProcess) =>
	child.exitCode !== null ||
	child.signalCode !== null ||
	child.pid === undefined;

/** Ask the provider to stop, then make it. */
export async function stopProvider(
	child: ChildProcess | undefined,
): Promise<void> {
	if (!child || hasExited(child)) return;
	const exited = new Promise<void>((r) => child.once("exit", () => r()));
	child.kill("SIGTERM");
	await Promise.race([exited, sleep(TERM_GRACE_MS)]);
	if (!hasExited(child)) child.kill("SIGKILL");
}

/**
 * Call `gone` once, with a plain sentence, when the provider can no longer be
 * used. `lastOutput` resolves when its output has been read to the end.
 */
export function watchProvider(
	child: ChildProcess,
	label: string,
	lastOutput: Promise<unknown>,
	gone: (message: string) => void,
): void {
	let told = false;
	const tell = (message: string) => {
		if (told) return;
		told = true;
		gone(message);
	};
	const afterOutput = (message: string) =>
		void Promise.race([lastOutput, sleep(LAST_OUTPUT_MS)])
			.catch(() => {})
			.then(() => tell(message));
	let exit: string | undefined;
	child.once("exit", (code, signal) => {
		exit = `${label} exited (${signal ?? `code ${code}`})`;
		afterOutput(exit);
	});
	child.on("error", (e) => {
		afterOutput(
			`${label} failed to start (${(e as NodeJS.ErrnoException).code ?? "error"})`,
		);
	});
	// Writing to a provider that is gone must never throw, and never loop.
	child.stdin?.on("error", () => {
		// Its exit, which says more, is usually a moment away.
		void sleep(LAST_OUTPUT_MS).then(() =>
			tell(exit ?? `${label} closed its input`),
		);
	});
}

function parentPid(): number {
	try {
		const stat = readFileSync("/proc/self/stat", "utf8");
		return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
	} catch {
		return process.ppid;
	}
}

let ending: Promise<never> | undefined;

/** End the bridge once: run `cleanup`, flush what was written, exit. */
export function endBridge(
	code: number,
	cleanup: () => Promise<unknown>,
): Promise<never> {
	ending ??= (async () => {
		try {
			await Promise.race([cleanup(), sleep(TERM_GRACE_MS + 1500)]);
		} catch {
			// The exit below happens whatever the cleanup did.
		}
		// A driver that no longer reads must not hold the bridge open.
		await Promise.race([
			new Promise<void>((r) => {
				if (!process.stdout.write("", () => r())) r();
			}),
			sleep(200),
		]);
		return process.exit(code);
	})();
	return ending;
}

/**
 * Read the driver's lines until its side is gone, then end the bridge.
 * `response` lines are handled at once; requests run one at a time, in order,
 * without ever stopping the reader.
 */
export async function serveDriver(options: {
	isRequest(line: string): boolean;
	handle(line: string): void | Promise<void>;
	cleanup(): Promise<unknown>;
}): Promise<never> {
	const finish = () => endBridge(0, options.cleanup);
	process.stdout.on("error", () => void finish());
	const parent = parentPid();
	setInterval(() => {
		if (parentPid() !== parent) void finish();
	}, PARENT_POLL_MS);

	let queue: Promise<unknown> = Promise.resolve();
	const dispatch = (line: string) => {
		const run = async () => {
			try {
				await options.handle(line);
			} catch (e) {
				process.stderr.write(
					`bridge: ${e instanceof Error ? e.message : "request failed"}\n`,
				);
			}
		};
		if (options.isRequest(line)) queue = queue.then(run);
		else void run();
	};
	try {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const bytes of Bun.stdin.stream()) {
			buffer += decoder.decode(bytes, { stream: true });
			let at = buffer.indexOf("\n");
			while (at >= 0) {
				const line = buffer.slice(0, at).trim();
				buffer = buffer.slice(at + 1);
				if (line) dispatch(line);
				at = buffer.indexOf("\n");
			}
		}
	} catch {
		// A broken input is a closed input.
	}
	await Promise.race([queue, sleep(DRAIN_MS)]);
	return finish();
}
