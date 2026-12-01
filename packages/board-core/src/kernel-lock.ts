import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { FileSink } from "bun";
import { type ConfinedDir, isRefusedPath, stateFiles } from "./confined.ts";

export class KernelLockError extends Error {
	constructor(
		readonly lockPath: string,
		message: string,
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
	/** Bounds acquisition only. An omitted timeout permits an ordinary queue. */
	timeoutMs?: number;
	/** Diagnostic bytes only. The live kernel lock is the ownership proof. */
	metadata?: unknown;
	/** Human-facing description used when a fail-fast acquisition is refused. */
	busyMessage?: string;
	/** Guards the lock file; default: no link below its folder (or `.mfw/`). */
	files?: ConfinedDir;
}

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
	// Opened here, through the guard: `flock` and the metadata write both
	// create and write what a path names, and a repository can commit a link at
	// a lock's name. The helper is handed this open file, never the path.
	const files = options.files ?? stateFiles(dirname(lockPath));
	let file: FileHandle;
	try {
		file = await files.openFile(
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
				"flock",
				"--exclusive",
				...(options.wait ? [] : ["--nonblock"]),
				`/proc/${process.pid}/fd/${file.fd}`,
				"sh",
				"-c",
				'printf "%s\\n" "$1"; cat >/dev/null',
				"mfw-lock-holder",
				marker,
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
	} catch (error) {
		throw new KernelLockError(
			lockPath,
			`cannot start the lock helper for ${lockPath}: ${String(error)}`,
		);
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const acquired = firstLine(proc.stdout as ReadableStream<Uint8Array>);
		const output =
			options.timeoutMs === undefined
				? await acquired
				: await Promise.race([
						acquired,
						new Promise<never>((_, reject) => {
							timer = setTimeout(
								() => reject(new Error("lock acquisition timed out")),
								options.timeoutMs,
							);
						}),
					]);
		if (output !== marker) {
			const stderr = await new Response(
				proc.stderr as ReadableStream<Uint8Array>,
			).text();
			throw new Error(
				options.busyMessage ?? (stderr.trim() || "the lock is already held"),
			);
		}
	} catch (error) {
		(proc.stdin as FileSink).end();
		proc.kill();
		await proc.exited.catch(() => -1);
		throw new KernelLockError(
			lockPath,
			`cannot acquire ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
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
