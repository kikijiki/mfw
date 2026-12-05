/**
 * Launch the probe and judge what comes back over its pipes. Records nothing.
 *
 * {@link judgeProbe} takes the child and the reading of its limits as
 * arguments, so whoever calls it can invent a passing probe. Two files may:
 * `probe-collect.ts`, which passes the host's own, and the tests'
 * `probe-collect.test-only.ts` (`probe-seams.test.ts` holds that).
 *
 * Cgroup limits are read from the host, while the child is alive, because the
 * sandbox has no `/sys`. That path needs a real user manager and is not
 * exercised by the caged test suite.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { sanitizeBlock, stripInvisible } from "../lead/quote-data.ts";
import type { CompiledSandbox } from "./compile-bwrap.ts";
import type { launchSandbox } from "./launch-sandbox.ts";
import type { PinIdentity } from "./pinned-binds.ts";
import { PROBE_READY, PROBE_RESULT } from "./probe-child.ts";
import {
	type CgroupObservation,
	evaluateProbe,
	failAll,
	type ProbeItemResult,
	ProbeObservationsSchema,
} from "./probe-evaluate.ts";
import type { ProbePlan } from "./probe-run.ts";
import type { SealedProbeRuntime } from "./probe-runtime.ts";

const MAX_OUTPUT = 8 * 1024 * 1024;
/** How much of a dead probe's stderr reaches the log. */
const LOG_STDERR_CHARS = 3000;

/** A variable that by its name holds a credential, as CI systems name them. */
const CREDENTIAL_NAME = /_(?:TOKEN|KEY|SECRET|PASSWORD)$/i;
/** Shorter values of such variables are flags and numbers, and would eat the log. */
const MIN_ENV_SECRET = 6;
/** `NAME_TOKEN=value`, `"NAME_KEY": "value"`: hidden by the name, whoever set it. */
const NAMED_VALUE =
	/([A-Za-z0-9_]*_(?:TOKEN|KEY|SECRET|PASSWORD))(["']?\s*[=:]\s*["']?)(?!\(redacted\))[^\s"',;}]+/gi;
/** A secret in hex has no name or prefix to know it by. Commit ids go too. */
const LONG_HEX = /(?:0x)?[0-9a-f]{32,}/gi;
const GITHUB_TOKEN = /(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}/g;
const ANSI =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
	/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g;

/** Plain text with nothing unseen left in it, so a value cut by a hidden character is whole again. */
function plain(text: string): string {
	const joined = stripInvisible(
		text.replace(ANSI, "").replace(/(?![\n\t\r])\p{Cc}/gu, ""),
	);
	return sanitizeBlock(joined, joined.length);
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The part of a value's base64 that stays the same wherever the value stands in
 * the encoded bytes: one for each of the three alignments, in both alphabets.
 */
function base64Cores(secret: string): string[] {
	const bytes = Buffer.from(secret);
	return [0, 1, 2].flatMap((shift) => {
		const encoded = Buffer.concat([Buffer.alloc(shift), bytes]).toString(
			"base64",
		);
		const core = encoded.slice(
			Math.ceil((shift * 8) / 6),
			Math.floor(((shift + bytes.length) * 8) / 6),
		);
		return core.length < 8
			? []
			: [core, core.replaceAll("+", "-").replaceAll("/", "_")];
	});
}

function redact(
	text: string,
	secrets: readonly string[],
	envs: readonly Record<string, string | undefined>[],
): string {
	const named = envs.flatMap((env) =>
		Object.entries(env).flatMap(([name, value]) =>
			CREDENTIAL_NAME.test(name) && (value?.length ?? 0) >= MIN_ENV_SECRET
				? [value as string]
				: [],
		),
	);
	// Longest first, so a value that holds another goes whole.
	const known = [...new Set([...secrets, ...named].map(plain))]
		.filter(Boolean)
		.sort((a, b) => b.length - a.length);
	let out = text;
	for (const secret of known) {
		out = out.replaceAll(secret, "(redacted)");
		for (const core of base64Cores(secret))
			out = out.replace(
				new RegExp(
					`[A-Za-z0-9+/_-]*${escapeRegex(core)}[A-Za-z0-9+/_-]*={0,2}`,
					"g",
				),
				"(redacted)",
			);
	}
	out = out
		.replace(LONG_HEX, "(redacted)")
		.replace(GITHUB_TOKEN, "(redacted)")
		.replace(NAMED_VALUE, "$1$2(redacted)");
	for (const home of [homedir(), ...envs.map((env) => env.HOME ?? "")])
		if (home.length > 1) out = out.replaceAll(home.replace(/\/+$/, ""), "~");
	return out
		.replace(/\/(?:home|Users)\/[^/\s'":,;)]+/g, "~")
		.replace(/\/root(?=$|[/\s'":,;)])/gm, "~");
}

/**
 * What a probe that did not exit 0 wrote to stderr, fit for the host's log: the
 * line that names a crash, then the end of it. It comes out of a sandbox, so it
 * is made plain FIRST (a key split by a hidden character is whole again), then
 * redacted: every secret the sandbox held, whatever a CI-style variable of
 * `envs` holds, each also in base64, anything written beside such a name, GitHub
 * tokens and home paths. Then it is cut. It is for diagnosis only: no judgement
 * reads it.
 */
export function probeStderrReport(
	bytes: Uint8Array,
	secrets: readonly string[],
	envs: readonly Record<string, string | undefined>[] = [process.env],
): string {
	const text = redact(
		plain(new TextDecoder().decode(bytes)),
		secrets,
		envs,
	).trim();
	if (!text) return "(nothing on stderr)";
	if (text.length <= LOG_STDERR_CHARS) return text;
	const crash = /^.*(?:panic|Segmentation fault|error:).*$/im.exec(text)?.[0];
	const tail = text.slice(-LOG_STDERR_CHARS);
	return [crash && !tail.includes(crash) ? crash.slice(0, 300) : "", "…", tail]
		.filter(Boolean)
		.join("\n");
}
const DEFAULT_TIMEOUT_MS = 60_000;

/** The scope's limits, read from the host's cgroup tree. */
export function readHostCgroup(pid: number): CgroupObservation | null {
	try {
		const line = readFileSync(`/proc/${pid}/cgroup`, "utf8").trim();
		if (!line.startsWith("0::/")) return null;
		const path = line.slice(3);
		const read = (name: string) => {
			try {
				return readFileSync(`/sys/fs/cgroup${path}/${name}`, "utf8").trim();
			} catch {
				return null;
			}
		};
		return {
			path,
			memoryMax: read("memory.max"),
			pidsMax: read("pids.max"),
			swapMax: read("memory.swap.max"),
		};
	} catch {
		return null;
	}
}

export interface CollectOptions {
	scope: "systemd" | "none";
	timeoutMs?: number;
	tmpDir?: string;
	observePins?: (pins: PinIdentity[]) => void;
	/** The sealed runtime the probe command starts from. */
	sealed?: Pick<SealedProbeRuntime, "fds" | "release">;
}

/** Where the judgement gets its child and its reading of the limits. */
export interface ProbeSeams {
	launch: typeof launchSandbox;
	readCgroup: (pid: number) => CgroupObservation | null;
}

/** Launch, speak the protocol, and judge. Never throws for a bad child. */
export async function judgeProbe(
	seams: ProbeSeams,
	compiled: CompiledSandbox,
	plan: ProbePlan,
	opts: CollectOptions,
): Promise<ProbeItemResult[]> {
	let child: ReturnType<typeof launchSandbox>;
	try {
		child = seams.launch(compiled, {
			// The probe is host code. It grants nothing, and it is what an
			// autonomous launch needs first.
			approvalMode: "interactive",
			scope: opts.scope,
			tmpDir: opts.tmpDir,
			observePins: opts.observePins,
			...(opts.sealed ? { sealedProbeFds: opts.sealed.fds } : {}),
		});
	} catch (err) {
		return failAll(`the probe did not launch: ${(err as Error).message}`);
	}
	try {
		opts.sealed?.release();
	} catch (err) {
		child.kill("SIGKILL");
		await child.exited;
		return failAll(
			`the probe's runtime was not released: ${(err as Error).message}`,
		);
	}
	const stdin = child.stdin as unknown as {
		write(s: string): unknown;
		end(): unknown;
	};
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
		// bwrap killed in its first milliseconds leaves what it had started
		// alive on these pipes, waiting for the spec: with its input closed it
		// ends, and so do they.
		stdin.end();
	}, timeoutMs);
	// Kept drained so a chatty child cannot block on a full pipe.
	const stderr = new Response(
		child.stderr as unknown as ReadableStream,
	).arrayBuffer();

	let cgroup: CgroupObservation | null = null;
	let text = "";
	let oversized = false;
	let answered = false;
	const decoder = new TextDecoder();
	try {
		for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
			text += decoder.decode(chunk, { stream: true });
			if (text.length > MAX_OUTPUT) {
				oversized = true;
				child.kill("SIGKILL");
				break;
			}
			if (!answered && text.includes("\n")) {
				answered = true;
				if (text.startsWith(`${PROBE_READY}\n`)) {
					cgroup = seams.readCgroup(child.pid);
					stdin.write(JSON.stringify(plan.spec));
				}
				stdin.end();
			}
		}
		if (!answered) stdin.end();
	} catch {
		child.kill("SIGKILL");
	}
	const code = await child.exited;
	clearTimeout(timer);
	const said = await stderr.catch(() => new ArrayBuffer(0));

	if (code !== 0 || timedOut || oversized) {
		console.warn(
			`[mfw] the sandbox probe ${timedOut ? "timed out" : `exited with ${code}`}; its stderr:\n${probeStderrReport(
				new Uint8Array(said),
				plan.expectation.secrets.map((s) => s.value),
				[process.env, compiled.env],
			)}`,
		);
	}

	if (timedOut) return failAll(`the probe timed out after ${timeoutMs} ms`);
	if (oversized) return failAll("the probe's output exceeded the limit");
	if (code !== 0) return failAll(`the probe exited with ${code}`);
	const lines = text.split("\n");
	if (
		lines.length !== 3 ||
		lines[0] !== PROBE_READY ||
		lines[2] !== "" ||
		!lines[1]?.startsWith(`${PROBE_RESULT} `)
	) {
		return failAll("the probe's output is not one ready and one result line");
	}
	let json: unknown;
	try {
		json = JSON.parse((lines[1] as string).slice(PROBE_RESULT.length + 1));
	} catch {
		return failAll("the probe's result is not JSON");
	}
	const parsed = ProbeObservationsSchema.safeParse(json);
	if (!parsed.success) return failAll("the probe's result has the wrong shape");
	return evaluateProbe(parsed.data, plan.expectation, cgroup);
}
