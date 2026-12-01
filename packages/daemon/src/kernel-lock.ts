import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isRefusedPath, stateFiles } from "@mfw/board-core";
import type { FileSink } from "bun";
import { requireHostTool, safeHostPath } from "./sandbox.ts";

export class KernelLockError extends Error {
	constructor(
		readonly lockPath: string,
		message: string,
		/** True only when another holder really has the lock. */
		readonly busy: boolean = false,
	) {
		super(message);
		this.name = "KernelLockError";
	}
}

export interface KernelLock {
	path: string;
	release(): Promise<void>;
}

export interface KernelLockOptions {
	/** Wait for the current owner, or fail immediately. */
	wait?: boolean;
	/** With `wait`: how long flock itself waits for the owner. Only then does it
	 *  say the lock is held, so a helper slow to start is never called that. */
	waitMs?: number;
	/** Bounds acquisition only. An omitted timeout permits an ordinary queue. */
	timeoutMs?: number;
	/** Diagnostic bytes only. The live kernel lock is the ownership proof. */
	metadata?: unknown;
	/** Human-facing description used when a fail-fast acquisition is refused. */
	busyMessage?: string;
}

/** `flock` exits with this only on a real conflict. */
const CONFLICT_EXIT = 75;

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		for (;;) {
			const part = await reader.read();
			if (part.done) return text;
			text += decoder.decode(part.value, { stream: true });
			const newline = text.indexOf("\n");
			if (newline >= 0) return text.slice(0, newline);
		}
	} finally {
		reader.releaseLock();
	}
}

/**
 * Hold an advisory flock by keeping a helper's stdin pipe open. If this
 * process exits, the pipe closes, the helper exits, and the kernel releases
 * the lock. The lock file is deliberately persistent: unlinking it can let
 * contenders lock different inodes at the same pathname.
 */
export async function acquireKernelLock(
	rawPath: string,
	options: KernelLockOptions = {},
): Promise<KernelLock> {
	const lockPath = resolve(rawPath);
	// Opened here, through the guard: a project's lock lives under its `.mfw/`,
	// and `flock` and the metadata write both create and write what a path
	// names. The helper is handed this open file, never the path.
	let file: FileHandle;
	try {
		file = await stateFiles(dirname(lockPath)).openFile(
			lockPath,
			constants.O_RDWR | constants.O_CREAT,
			{ parents: true },
		);
	} catch (error) {
		if (isRefusedPath(error)) throw error;
		throw new KernelLockError(
			lockPath,
			`cannot open the lock file ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	try {
		return await lockOpenFile(file, lockPath, options);
	} finally {
		await file.close().catch(() => {});
	}
}

async function lockOpenFile(
	file: FileHandle,
	lockPath: string,
	options: KernelLockOptions,
): Promise<KernelLock> {
	const marker = `MFW_LOCKED_${crypto.randomUUID()}`;
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(
			[
				requireHostTool("flock"),
				"--exclusive",
				"--conflict-exit-code",
				String(CONFLICT_EXIT),
				...(options.wait ? [] : ["--nonblock"]),
				...(options.wait && options.waitMs !== undefined
					? ["--timeout", String(options.waitMs / 1_000)]
					: []),
				`/proc/${process.pid}/fd/${file.fd}`,
				requireHostTool("sh"),
				"-c",
				'printf "%s\\n" "$1"; cat >/dev/null',
				"mfw-lock-holder",
				marker,
			],
			{
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				// The helper shell runs `cat`, which must not come from a planted PATH entry.
				env: { ...process.env, PATH: safeHostPath() },
			},
		);
	} catch (error) {
		throw new KernelLockError(
			lockPath,
			`cannot start the lock helper for ${lockPath}: ${String(error)}`,
		);
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	let busy = false;
	try {
		const acquired = firstLine(proc.stdout as ReadableStream<Uint8Array>);
		const output =
			options.timeoutMs === undefined
				? await acquired
				: await Promise.race([
						acquired,
						new Promise<never>((_, reject) => {
							timer = setTimeout(() => {
								// A helper waiting without limit is known to be queued
								// behind a holder; with its own limit, it says so itself.
								busy = options.wait === true && options.waitMs === undefined;
								reject(new Error("lock acquisition timed out"));
							}, options.timeoutMs);
						}),
					]);
		if (output !== marker) {
			const stderr = await new Response(
				proc.stderr as ReadableStream<Uint8Array>,
			).text();
			const exit = await proc.exited;
			if (exit === CONFLICT_EXIT) {
				busy = true;
				throw new Error(options.busyMessage ?? "the lock is already held");
			}
			throw new Error(
				`the lock helper failed (exit ${exit}): ${stderr.trim() || "no output"}`,
			);
		}
	} catch (error) {
		(proc.stdin as FileSink).end();
		proc.kill();
		await proc.exited.catch(() => -1);
		throw new KernelLockError(
			lockPath,
			`cannot acquire ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
			busy,
		);
	} finally {
		if (timer) clearTimeout(timer);
	}

	if (options.metadata !== undefined) {
		try {
			await file.truncate(0);
			await file.write(`${JSON.stringify(options.metadata)}\n`, 0);
		} catch (error) {
			(proc.stdin as FileSink).end();
			proc.kill();
			await proc.exited.catch(() => -1);
			throw new KernelLockError(
				lockPath,
				`acquired ${lockPath} but could not publish lock metadata: ${String(error)}`,
			);
		}
	}

	let released = false;
	return {
		path: lockPath,
		async release() {
			if (released) return;
			released = true;
			(proc.stdin as FileSink).end();
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					proc.exited,
					new Promise<void>((resolve) => {
						killTimer = setTimeout(() => {
							proc.kill();
							resolve();
						}, 1_000);
					}),
				]);
				await proc.exited.catch(() => -1);
			} finally {
				if (killTimer) clearTimeout(killTimer);
			}
		},
	};
}
