import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import {
	builtinHarnessRegistry,
	type HarnessDetectionSpec,
} from "@mfw/plugin-api/harness-registry";
import { runProc } from "../proc.ts";
import {
	checkIdentity,
	harnessBinaryIdentity,
	resolvedPath,
} from "./agent-identity.ts";
import type {
	ProviderAuthKind,
	ProviderAuthMethod,
	ProviderEntry,
} from "./catalogue.ts";

/**
 * Detect whether each catalogue CLI is installed (and its version), so the
 * picker does not offer tools that would die with `command not found`.
 * PATH lookup is in-process (no `which` fork per render); the version is
 * read from `<bin> --version`, never hard-coded.
 */

export interface ProviderDetection {
	id: string;
	installed: boolean;
	/** Absolute path the PATH scan matched, or null. */
	path: string | null;
	/** First line of `<bin> --version`, or null when it could not be asked. */
	version: string | null;
	/** Why the version is null despite the binary existing. */
	versionError?: string;
	/** Why a binary that was found on PATH is not the CLI mfw means (`installed` is false then). */
	identityError?: string;
}

export interface ProviderAuthStatus {
	kind: ProviderAuthKind;
	credentialId?: string;
	/** A login file with the expected marker exists, or a key is present. */
	configured: boolean;
	/** What proved it: the login file, the credential store, or an env var. */
	via: string | null;
	hint: string;
}

const VERSION_TIMEOUT_MS = 5_000;

/** `exec.LookPath` equivalent. Returns null (not found) rather than throwing. */
export async function whichBin(
	bin: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
	// An explicit path in the entry (or an operator override) is used as-is.
	if (bin.includes("/")) {
		return (await isExecutable(bin)) ? bin : null;
	}
	const path = env.PATH;
	if (!path) return null;
	for (const dir of path.split(delimiter)) {
		if (!dir || !isAbsolute(dir)) continue;
		const candidate = join(dir, bin);
		if (await isExecutable(candidate)) return candidate;
	}
	return null;
}

async function isExecutable(path: string): Promise<boolean> {
	try {
		await access(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export interface DetectorDeps {
	env?: NodeJS.ProcessEnv;
	home?: string;
	/** Test seam + cache clock. */
	now?: () => number;
	/** How long a detection result is reused. */
	ttlMs?: number;
	/** Test seam: run a version probe without spawning. */
	probeVersion?: (
		path: string,
		args: readonly string[],
	) => Promise<{ ok: boolean; text: string }>;
	/** Test seam: run an identity help probe (`<path> <identity.args>`); text is stdout + stderr. */
	probeIdentity?: (
		path: string,
		args: readonly string[],
	) => Promise<{ ok: boolean; text: string }>;
}

/** What detection needs to know about a harness. */
export type DetectableHarness = Pick<
	ProviderEntry,
	"id" | "bin" | "versionArgs" | "identity"
>;

/** The manifests' detection facts, in the form the detector takes. */
export function harnessDetectionTargets(
	specs: readonly HarnessDetectionSpec[] = builtinHarnessRegistry().detectionSpecs(),
): DetectableHarness[] {
	return specs.map((spec) => {
		const identity = harnessBinaryIdentity(spec.id);
		return {
			id: spec.id,
			bin: spec.bin,
			versionArgs: spec.versionArgs,
			...(identity ? { identity } : {}),
		};
	});
}

/** Which harnesses this machine has, for the doctor and anything else that asks. */
export function detectInstalledHarnesses(
	detector: ProviderDetector = new ProviderDetector(),
): Promise<Map<string, ProviderDetection>> {
	return detector.detectAll(harnessDetectionTargets());
}

/** Caches per entry id so a polling settings panel does not spawn `--version` on every render. */
export class ProviderDetector {
	private readonly cache = new Map<
		string,
		{ at: number; value: ProviderDetection }
	>();
	private readonly env: NodeJS.ProcessEnv;
	private readonly ttlMs: number;
	private readonly now: () => number;

	constructor(private readonly deps: DetectorDeps = {}) {
		this.env = deps.env ?? process.env;
		this.ttlMs = deps.ttlMs ?? 60_000;
		this.now = deps.now ?? Date.now;
	}

	clear(): void {
		this.cache.clear();
	}

	async detect(entry: DetectableHarness): Promise<ProviderDetection> {
		const hit = this.cache.get(entry.id);
		if (hit && this.now() - hit.at < this.ttlMs) return hit.value;
		const value = await this.probe(entry);
		this.cache.set(entry.id, { at: this.now(), value });
		return value;
	}

	async detectAll(
		entries: readonly DetectableHarness[],
	): Promise<Map<string, ProviderDetection>> {
		const found = await Promise.all(entries.map((e) => this.detect(e)));
		return new Map(found.map((d) => [d.id, d]));
	}

	/** The reason `path` is not the CLI the entry means, or null when it is (or needs no check). */
	private async identityFailure(
		entry: DetectableHarness,
		path: string,
	): Promise<string | null> {
		const identity = entry.identity;
		if (!identity) return null;
		if (identity.kind === "symlink-target") {
			const v = checkIdentity(identity, entry.bin, {
				resolvedPath: resolvedPath(path),
			});
			return v.ok ? null : v.reason;
		}
		const run =
			this.deps.probeIdentity ??
			(async (p: string, args: readonly string[]) => {
				const r = await runProc([p, ...args], {
					timeoutMs: VERSION_TIMEOUT_MS,
					env: this.env,
				});
				return {
					ok: r.exitCode === 0,
					text: `${r.stdout}\n${r.stderr}`,
				};
			});
		let text = "";
		try {
			text = (await run(path, identity.args)).text;
		} catch {
			// An unrunnable probe leaves the text empty, so the check fails closed.
		}
		const v = checkIdentity(identity, entry.bin, { helpText: text });
		return v.ok ? null : v.reason;
	}

	private async probe(entry: DetectableHarness): Promise<ProviderDetection> {
		const path = await whichBin(entry.bin, this.env);
		if (!path) {
			return { id: entry.id, installed: false, path: null, version: null };
		}
		const identityError = await this.identityFailure(entry, path);
		if (identityError) {
			return {
				id: entry.id,
				installed: false,
				path,
				version: null,
				identityError,
			};
		}
		const probe =
			this.deps.probeVersion ??
			(async (p: string, args: readonly string[]) => {
				const r = await runProc([p, ...args], {
					timeoutMs: VERSION_TIMEOUT_MS,
					env: this.env,
				});
				return {
					ok: r.exitCode === 0,
					text: r.stdout.trim() || r.stderr.trim(),
				};
			});
		try {
			const { ok, text } = await probe(path, entry.versionArgs);
			// A failing --version still means installed.
			if (!ok || !text) {
				return {
					id: entry.id,
					installed: true,
					path,
					version: null,
					versionError: text || `\`${entry.bin} --version\` failed`,
				};
			}
			return {
				id: entry.id,
				installed: true,
				path,
				version: firstLine(text),
			};
		} catch (e) {
			return {
				id: entry.id,
				installed: true,
				path,
				version: null,
				versionError: e instanceof Error ? e.message : String(e),
			};
		}
	}
}

function firstLine(text: string): string {
	const line = text.split("\n", 1)[0] ?? "";
	return line.trim().slice(0, 200);
}

export interface AuthProbeDeps {
	home?: string;
	env?: NodeJS.ProcessEnv;
	/** Presence-only view of the machine credential store. */
	hasCredential?: (id: string) => Promise<boolean>;
}

/** Probe each auth method (subscription login file, stored credential, env var) for a provider. */
export async function probeAuth(
	entry: ProviderEntry,
	deps: AuthProbeDeps = {},
): Promise<ProviderAuthStatus[]> {
	const home = deps.home ?? homedir();
	const env = deps.env ?? process.env;
	const out: ProviderAuthStatus[] = [];
	for (const method of entry.auth) {
		out.push(await probeMethod(method, home, env, deps.hasCredential));
	}
	return out;
}

async function probeMethod(
	method: ProviderAuthMethod,
	home: string,
	env: NodeJS.ProcessEnv,
	hasCredential?: (id: string) => Promise<boolean>,
): Promise<ProviderAuthStatus> {
	const base = {
		kind: method.kind,
		...(method.credentialId ? { credentialId: method.credentialId } : {}),
		hint: method.hint,
	};
	for (const rel of method.loginFiles ?? []) {
		const abs = join(home, rel);
		const ok = await loginFilePresent(abs);
		if (ok) return { ...base, configured: true, via: abs };
	}
	if (method.credentialId && hasCredential) {
		if (await hasCredential(method.credentialId)) {
			return {
				...base,
				configured: true,
				via: `credentials.json:${method.credentialId}`,
			};
		}
	}
	for (const name of method.envVars ?? []) {
		if (env[name]) return { ...base, configured: true, via: `$${name}` };
	}
	return { ...base, configured: false, via: null };
}

/**
 * A login file counts when it exists and is not empty. Presence only: mfw never
 * opens, reads or parses a credential file (its contents are the vendor's).
 */
async function loginFilePresent(abs: string): Promise<boolean> {
	try {
		const st = await stat(abs);
		return st.isFile() && st.size > 0;
	} catch {
		return false;
	}
}

/**
 * What `<cli> --version` says, or null. No home: a version flag has no reason
 * to find a login, and the binary must come from a directory agents cannot
 * write.
 */
export async function readCliVersion(
	path: string,
	args: readonly string[] = ["--version"],
	timeoutMs = 5_000,
): Promise<string | null> {
	try {
		const res = await runProc([path, ...args], {
			cwd: "/",
			timeoutMs,
			maxOutputBytes: 4096,
			env: {
				PATH: dirname(path),
				HOME: "/nonexistent",
				NO_COLOR: "1",
				LC_ALL: "C",
			},
		});
		if (res.timedOut || res.exitCode !== 0) return null;
		return /\d+\.\d+(?:\.\d+)?[a-z]?/.exec(res.stdout)?.[0] ?? null;
	} catch {
		return null;
	}
}
