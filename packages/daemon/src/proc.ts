/**
 * Hardened subprocess runner v2.
 *
 * Every invocation has a timeout; there is no unbounded default. Output is
 * capped per stream and tail-kept (errors live at the end). On timeout the
 * whole process group gets SIGTERM, then SIGKILL 5 s later.
 */

import { assertLegacyGitAllowed } from "./host-git/legacy-guard.ts";

export interface ProcOpts {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	input?: string;
	/** DEFAULT 60_000. 0/Infinity are rejected: pass an explicit finite budget. */
	timeoutMs?: number;
	/** DEFAULT 4 MiB per stream, tail-kept (head dropped, marker inserted). */
	maxOutputBytes?: number;
	signal?: AbortSignal;
	/**
	 * This git command already runs under HostGit's ownership checks, config and
	 * env. Everything else is refused in a run workspace (`legacy-guard.ts`).
	 */
	hostGitChecked?: true;
	/** Also give stdout as the bytes written (`stdoutBytes`). */
	rawStdout?: true;
}

export interface ProcResult {
	/** null when the process died from a signal (timeout/abort kill). */
	exitCode: number | null;
	stdout: string;
	/** With `rawStdout`: the bytes of stdout, where none of it was dropped. */
	stdoutBytes?: Uint8Array;
	stderr: string;
	timedOut: boolean;
	truncated: boolean;
	/** Set when the process died from a signal, whether or not we sent it (timeout/abort, SIGSEGV, OOM-kill). null when it ran to an exit code. `timedOut` says if it was deliberate. */
	signalCode: NodeJS.Signals | null;
}

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const TRUNCATION_MARKER = "[…truncated…]\n";

const SIGKILL_GRACE_MS = 5_000;

/**
 * Where a command runs when its caller names no folder. Never the server's own:
 * that may be a checkout somebody's merge can change, and a program can read
 * settings from the folder it starts in (a bun-built one reads `.env` and
 * `bunfig.toml`).
 */
const NO_FOLDER = "/";

/** Rolling tail buffer: keeps at most `cap` bytes, dropping from the head. */
class TailBuffer {
	private chunks: Uint8Array[] = [];
	private total = 0;
	truncated = false;

	constructor(private readonly cap: number) {}

	push(chunk: Uint8Array): void {
		this.chunks.push(chunk);
		this.total += chunk.byteLength;
		while (this.total > this.cap) {
			const head = this.chunks[0] as Uint8Array;
			const excess = this.total - this.cap;
			if (head.byteLength <= excess) {
				this.chunks.shift();
				this.total -= head.byteLength;
			} else {
				this.chunks[0] = head.subarray(excess);
				this.total -= excess;
			}
			this.truncated = true;
		}
	}

	bytes(): Uint8Array {
		const joined = new Uint8Array(this.total);
		let off = 0;
		for (const c of this.chunks) {
			joined.set(c, off);
			off += c.byteLength;
		}
		return joined;
	}

	toString(): string {
		const text = new TextDecoder().decode(this.bytes());
		return this.truncated ? TRUNCATION_MARKER + text : text;
	}
}

async function drain(
	stream: ReadableStream<Uint8Array>,
	into: TailBuffer,
): Promise<void> {
	// A reader loop rather than `for await`: ReadableStream is only async-
	// iterable under Node/Bun libs, and this module is also typechecked in the
	// app build where the DOM lib's ReadableStream has no asyncIterator.
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) into.push(value);
		}
	} catch {
		// stream torn down by a group kill: the tail we have is the result
	} finally {
		reader.releaseLock();
	}
}

export async function runProc(
	argv: string[],
	opts: ProcOpts = {},
): Promise<ProcResult> {
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError(
			`runProc: timeoutMs must be a positive finite number, got ${timeoutMs}`,
		);
	}
	const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
	if (!Number.isFinite(maxOutputBytes) || maxOutputBytes <= 0) {
		throw new RangeError(
			`runProc: maxOutputBytes must be a positive finite number, got ${maxOutputBytes}`,
		);
	}
	if (argv.length === 0) throw new Error("runProc: empty argv");
	const cwd = opts.cwd ?? NO_FOLDER;
	if (!opts.hostGitChecked) assertLegacyGitAllowed(argv, cwd, opts.env);

	// detached ⇒ the child setsid()s and leads its own process group, so a
	// negative-pid kill reaps everything it spawned.
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(argv, {
			cwd,
			env: opts.env as Record<string, string | undefined> | undefined,
			detached: true,
			stdin:
				opts.input != null ? new TextEncoder().encode(opts.input) : "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch (e) {
		// Bun.spawn throws for a missing binary or cwd, but callers expect a
		// ProcResult (and probe paths that may not exist). Report like a shell: exit 127, message on stderr.
		return {
			exitCode: 127,
			stdout: "",
			stderr: e instanceof Error ? e.message : String(e),
			timedOut: false,
			truncated: false,
			signalCode: null,
		};
	}

	let timedOut = false;
	const timers: ReturnType<typeof setTimeout>[] = [];

	const killGroup = (sig: NodeJS.Signals) => {
		try {
			process.kill(-proc.pid, sig);
		} catch {
			try {
				proc.kill(sig);
			} catch {
				// already gone
			}
		}
	};
	const terminate = (isTimeout: boolean) => {
		if (isTimeout) timedOut = true;
		killGroup("SIGTERM");
		timers.push(setTimeout(() => killGroup("SIGKILL"), SIGKILL_GRACE_MS));
	};

	timers.push(setTimeout(() => terminate(true), timeoutMs));

	const onAbort = () => terminate(false);
	if (opts.signal?.aborted) onAbort();
	else opts.signal?.addEventListener("abort", onAbort, { once: true });

	const out = new TailBuffer(maxOutputBytes);
	const err = new TailBuffer(maxOutputBytes);
	try {
		// Both are pipes by construction above; the cast is only needed because
		// wrapping the spawn in a try/catch widens Bun's inferred stdio types.
		await Promise.all([
			drain(proc.stdout as ReadableStream<Uint8Array>, out),
			drain(proc.stderr as ReadableStream<Uint8Array>, err),
			proc.exited,
		]);
	} finally {
		for (const t of timers) clearTimeout(t);
		opts.signal?.removeEventListener("abort", onAbort);
	}

	return {
		exitCode: proc.exitCode,
		stdout: out.toString(),
		...(opts.rawStdout && !out.truncated ? { stdoutBytes: out.bytes() } : {}),
		stderr: err.toString(),
		timedOut,
		truncated: out.truncated || err.truncated,
		signalCode: proc.signalCode,
	};
}

export interface ProcRecordsOpts {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	/** See `ProcOpts.hostGitChecked`. */
	hostGitChecked?: true;
	/** Stop and report `overflow` past this many NUL-terminated records. */
	maxRecords: number;
	/** Stop and report `overflow` on a longer record. */
	maxRecordBytes: number;
}

export interface ProcRecordsResult {
	exitCode: number | null;
	signalCode: NodeJS.Signals | null;
	timedOut: boolean;
	/** A limit was hit: the listing is incomplete and must not back a decision. */
	overflow: boolean;
	stderr: string;
}

/**
 * Read a command's NUL-separated output record by record. Unlike `runProc` it
 * never keeps a tail: memory is bounded by one record, and a listing that does
 * not fit is reported as `overflow` with the process killed.
 */
export async function runProcRecords(
	argv: string[],
	opts: ProcRecordsOpts,
	/** `bytes` are the record as written, for a caller that takes a path from it. */
	onRecord: (record: string, bytes: Uint8Array) => void,
): Promise<ProcRecordsResult> {
	const cwd = opts.cwd ?? NO_FOLDER;
	if (!opts.hostGitChecked) assertLegacyGitAllowed(argv, cwd, opts.env);
	const proc = Bun.spawn(argv, {
		cwd,
		env: opts.env as Record<string, string | undefined> | undefined,
		detached: true,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const killGroup = () => {
		try {
			process.kill(-proc.pid, "SIGKILL");
		} catch {
			// already gone
		}
	};
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		killGroup();
	}, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	const err = new TailBuffer(64 * 1024);
	const decoder = new TextDecoder();
	let overflow = false;
	let count = 0;
	let pending: Uint8Array[] = [];
	let pendingBytes = 0;
	const reader = proc.stdout.getReader();
	try {
		const stderrDone = drain(proc.stderr, err);
		reading: for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			let start = 0;
			while (start < value.length) {
				const end = value.indexOf(0, start);
				const stop = end === -1 ? value.length : end;
				pendingBytes += stop - start;
				if (pendingBytes > opts.maxRecordBytes) {
					overflow = true;
					break reading;
				}
				pending.push(value.slice(start, stop));
				if (end === -1) break;
				if (++count > opts.maxRecords) {
					overflow = true;
					break reading;
				}
				const joined = new Uint8Array(pendingBytes);
				let at = 0;
				for (const part of pending) {
					joined.set(part, at);
					at += part.length;
				}
				pending = [];
				pendingBytes = 0;
				onRecord(decoder.decode(joined), joined);
				start = end + 1;
			}
		}
		if (overflow) killGroup();
		await Promise.all([stderrDone, proc.exited]);
	} catch (e) {
		killGroup();
		await proc.exited;
		throw e;
	} finally {
		clearTimeout(timer);
		reader.releaseLock();
	}
	// Output that ended without a terminator is a cut listing.
	if (pendingBytes > 0) overflow = true;
	return {
		exitCode: proc.exitCode,
		signalCode: proc.signalCode,
		timedOut,
		overflow,
		stderr: err.toString(),
	};
}
