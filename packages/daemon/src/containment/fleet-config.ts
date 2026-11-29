/**
 * What an agent CLI's config dir is made of (docs/agent-config.md).
 *
 * The invariant: nothing one run writes may change what a later run executes or
 * is instructed by. mfw's agent area, `$MFW_HOME/agents/<cli>`, holds:
 *
 * - `template/`: the owner's settings, instructions, skills and plugins. No run
 *   writes it. A launch takes single entries from it, read-only, with an empty
 *   stand-in for any it lacks, plus a copy of a few caches; for Claude,
 *   `.claude.json` is generated here from allow-listed keys.
 * - `login/`: the login, and all that passes from one run to the next. Every
 *   config dir is private to its launch, so a name a run creates there reaches
 *   no other run, known to mfw or not. Claude keeps its login in a directory of
 *   its own, so `login/` is mounted for it. Codex cannot: one run at a time is
 *   lent `auth.json`, moved into its config dir and back (`codex-checkout.ts`).
 *   A stored Codex API key never changes, so every run mounts it read-only.
 * - `refresh/`: the template update's own sign-in. No run ever mounts it.
 *
 * A run can still replace the login with another account's, so the account is
 * pinned in a read-only managed policy (`fleet-pin.ts`).
 *
 * The host audits `login/` before and after each launch, by metadata only,
 * against exact names and types: anything else blocks new launches until the
 * owner clears it. Running agents are left alone.
 *
 * Login files are checked by their metadata only: this code never opens one.
 * Every host access to something a run can write goes through `pinned-fs.ts`.
 */

import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	fchmodSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	rmSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { HarnessManifest } from "@mfw/plugin-api/harness";
import {
	builtinHarnessRegistry,
	FLEET_RULES,
	fleetLayoutVersion,
	fleetPatternMatches,
} from "@mfw/plugin-api/harness-registry";
import { sanitizeData } from "../lead/quote-data.ts";
import {
	acquireCodexLogin,
	type CodexHolderKind,
	CodexLaneError,
	CodexLoginBusyError,
	type CodexTicket,
	claimCodexLogin,
	clearCodexNotice,
	codexHeld,
	codexRecordBusy,
	codexRecordProblem,
	lendCodexLogin,
	readCodexHold,
	recoverCodexCheckout,
	releaseCodexLogin,
	removeLentDir,
} from "./codex-checkout.ts";
import {
	addQuarantine,
	codexCheckoutDir,
	codexTurnRule,
	entryOrNull,
	type FleetAuditProblem,
	type FleetCli,
	fleetAreaDir,
	fleetLoginDir,
	fleetTemplateDir,
	lstatOrNull,
	MAX_PROBLEMS,
	quarantineFile,
	readCodexLoginKind,
	readJson,
	readQuarantine,
	resolvedPath,
	stateFile,
	writeState,
} from "./fleet-paths.ts";
import { managedPolicyFiles, readAccountPin } from "./fleet-pin.ts";
import {
	at,
	listNames,
	lstatAt,
	nameText,
	openDir,
	removeSpentTree,
	reopenDir,
	restoreMode,
	withDir,
} from "./pinned-fs.ts";
import { readRegularFile } from "./safe-file.ts";

export {
	FLEET_CLIS,
	type FleetCli,
	fleetAreaDir,
	fleetLoginDir,
	fleetRefreshDir,
	fleetTemplateDir,
	readCodexLoginKind,
	readQuarantine,
	writeCodexLoginKind,
} from "./fleet-paths.ts";

const manifestOf = (cli: FleetCli): HarnessManifest =>
	builtinHarnessRegistry().byFleetCli(cli);

export const fleetLayout = (cli: FleetCli): HarnessManifest["fleet"] =>
	manifestOf(cli).fleet;

/** Whether a CLI's login file moves into one run at a time. */
const lendsLogin = (cli: FleetCli): boolean =>
	FLEET_RULES.get(cli)?.login.mode === "lent-file";

const agentsClearCommand = (cli: FleetCli): string => `mfw agents clear ${cli}`;

/** One run's own fleet state, beside its clone. Another run never gets this path. */
export function fleetRunState(
	tree: string,
	cli: FleetCli,
	runId: string,
): string {
	if (!/^[A-Za-z0-9_.-]{1,128}$/.test(runId) || /^\.+$/.test(runId)) {
		throw new Error(`invalid run id ${runId}`);
	}
	return join(dirname(tree), "fleet-state", cli, runId);
}

const agentsLoginCommand = (cli: FleetCli): string => `mfw agents login ${cli}`;

/** Whether the launch environment carries an API key this CLI would use. */
export function launchUsesApiKey(
	cli: FleetCli,
	envNames: readonly string[],
): boolean {
	const { auth } = manifestOf(cli);
	const keys = [
		...(auth.apiKeyEnv ? [auth.apiKeyEnv] : []),
		...auth.methods.flatMap((m) =>
			m.kind === "api-key" ? (m.envVars ?? []) : [],
		),
	];
	return keys.some((k) => envNames.includes(k));
}

/** The start of the override mfw writes to put Codex on an owner's endpoint (`codexEndpointArgs`). */
const CODEX_ENDPOINT_OVERRIDE = 'model_provider="mfw-';

/**
 * Whether a launch is given no stored login: it carries its CLI's API key, or
 * its Codex talks to an endpoint of the owner's, which has its own key or none
 * and no use for the account. Such a run takes no turn on the Codex lane.
 */
export function takesNoStoredLogin(
	cli: FleetCli,
	envNames: readonly string[],
	argv: readonly string[],
): boolean {
	return (
		launchUsesApiKey(cli, envNames) ||
		(cli === "codex" &&
			argv.some(
				(arg, i) =>
					argv[i - 1] === "-c" && arg.startsWith(CODEX_ENDPOINT_OVERRIDE),
			))
	);
}

/** No login file is anywhere near this size. */
export const MAX_LOGIN_BYTES = 64 * 1024;

type FleetLoginState =
	/** `inUse`: what keeps the login now, as a clause: "a review has it". */
	| { state: "ready"; inUse?: string }
	| {
			state: "absent" | "partial" | "unsafe";
			detail: string;
			fix: string;
	  };

/** Why a shared file may not be bound, from its metadata, or null. */
function sharedFileProblem(st: Stats, uid: number): string | null {
	if (!st.isFile()) return "is not a regular file";
	if (st.uid !== uid) return "belongs to another user";
	if ((st.mode & 0o077) !== 0) return "can be read or changed by other users";
	if ((st.mode & 0o111) !== 0) return "is executable";
	if (st.nlink !== 1) return "has another name (a hard link)";
	if (st.size > MAX_LOGIN_BYTES) return "is far too large to be a login file";
	return null;
}

/** A login left where an earlier mfw kept it, which `agents migrate` moves. */
export function oldLayoutLogin(mfwHome: string, cli: FleetCli): string | null {
	for (const entry of fleetLayout(cli).shared) {
		if (!entry.required) continue;
		const path = join(fleetAreaDir(mfwHome), cli, entry.path);
		if (lstatOrNull(path)) return path;
	}
	return null;
}

/** Existence, type, owner, mode, links and size of the login. Never its content. */
export function checkFleetLogin(
	mfwHome: string,
	cli: FleetCli,
	uid: number = process.getuid?.() ?? -1,
): FleetLoginState {
	const dir = fleetLoginDir(mfwHome, cli);
	// First: while the lane cannot be worked, no other fix here would work.
	const blocked = lendsLogin(cli) ? codexRecordProblem(mfwHome) : null;
	if (blocked) {
		return {
			state: "unsafe",
			detail: `the ${cli} login cannot be given out: ${blocked.says}`,
			fix: blocked.fix,
		};
	}
	const old = oldLayoutLogin(mfwHome, cli);
	const login = old
		? `run \`mfw agents migrate ${cli}\` to move the login at ${old}, or run \`${agentsLoginCommand(cli)}\``
		: `run \`${agentsLoginCommand(cli)}\``;
	const top = lstatOrNull(dir);
	if (!top) {
		return {
			state: "absent",
			detail: `mfw's ${cli} agents are not logged in: ${dir} does not exist`,
			fix: login,
		};
	}
	if (!top.isDirectory() || top.uid !== uid || (top.mode & 0o022) !== 0) {
		return {
			state: "unsafe",
			detail: `${dir} must be a real directory of yours that nobody else can write`,
			fix: `replace it with a private directory (chmod 700), then ${login}`,
		};
	}
	const hold = lendsLogin(cli) ? readCodexHold(mfwHome) : null;
	for (const entry of fleetLayout(cli).shared) {
		const path = join(dir, entry.path);
		const st = lstatOrNull(path);
		if (!st) {
			if (!entry.required) continue;
			// Lent to a run: it is there, and comes back.
			if (hold) {
				return {
					state: "ready",
					inUse:
						codexHeld(mfwHome)?.says ??
						`${hold.words} is just letting go of it`,
				};
			}
			const started = readdirSync(dir).length > 0;
			return {
				state: started ? "partial" : "absent",
				detail: `mfw's ${cli} agents are not logged in: ${path} is missing`,
				fix: login,
			};
		}
		const problem = sharedFileProblem(st, uid);
		if (problem) {
			return {
				state: "unsafe",
				detail: `the ${cli} login file ${path} ${problem}`,
				fix: `check the file; \`chmod 600 ${path}\`, or delete it and ${login}`,
			};
		}
		if (entry.required && st.size === 0) {
			return {
				state: "partial",
				detail: `the ${cli} login file ${path} is empty`,
				fix: login,
			};
		}
	}
	// Without it, a run could choose the account, and so the managed hooks and
	// env, of every run after it.
	if (cli === "claude" && readAccountPin(mfwHome, cli) === null) {
		return {
			state: "partial",
			detail:
				"mfw does not know which account the claude login belongs to, so it cannot stop a run from swapping it for another",
			fix: `run \`${agentsLoginCommand(cli)}\`, or \`mfw agents pin claude <organisation id>\``,
		};
	}
	return { state: "ready" };
}

/**
 * The two lock files an earlier layout kept beside the Codex login, which mfw
 * made itself and Codex now makes in its own config dir. Removed only while
 * they are what mfw made: empty plain files of the owner's with one name.
 */
function dropOldLockFiles(mfwHome: string, cli: FleetCli, uid: number): void {
	if (!lendsLogin(cli)) return;
	try {
		withDir(fleetLoginDir(mfwHome, cli), (fd) => {
			for (const name of ["auth.json.lock", "auth.lock"]) {
				const st = lstatAt(fd, name);
				if (st?.isFile() && st.uid === uid && st.nlink === 1 && st.size === 0) {
					rmSync(at(fd, name), { force: true });
				}
			}
		});
	} catch {
		// No login dir yet.
	}
}

/**
 * Put back the modes of the login and its directory. A run that can write them
 * can also change their modes, which would refuse every later launch. Only a
 * plain, singly named file or a real directory of the owner's is touched;
 * anything else is left for the audit to report.
 */
export function restoreLoginModes(
	mfwHome: string,
	cli: FleetCli,
	uid: number = process.getuid?.() ?? -1,
): string[] {
	const dir = fleetLoginDir(mfwHome, cli);
	const lines: string[] = [];
	const restored = (what: string) =>
		lines.push(
			`${cli}: something had changed the permissions of ${what}; mfw put them back`,
		);
	const top = lstatOrNull(dir);
	if (!top?.isDirectory() || top.uid !== uid) return lines;
	// No run can rename `login/` itself: its parent is never mounted.
	if ((top.mode & 0o7777) !== 0o700) {
		chmodSync(dir, 0o700);
		restored("the login dir");
	}
	try {
		withDir(dir, (fd) => {
			for (const entry of fleetLayout(cli).shared) {
				if (restoreMode(fd, entry.path, uid)) restored(entry.path);
			}
		});
	} catch {
		// The login check says what is wrong.
	}
	return lines;
}

const NAME_MAX = 120;
/** A lock holder's note is a few short fields. */
const MAX_NOTE_BYTES = 4096;
/** A held lock is touched every few seconds. */
const HELD_LOCK_MS = 15_000;
/**
 * How long a leftover must have been unchanged before mfw removes it. A save
 * takes moments, and 2.1.332 itself waits this long before it deletes the temp
 * files of its own staged writes. Removing one that is still being written would
 * fail that save, and a refreshed login with it, so mfw does not hurry.
 */
const LEFTOVER_STALE_MS = 5 * 60_000;
/** A CLI's saves take turns behind its write lock: more at once are not saves. */
const MAX_LEFTOVERS = 8;
/**
 * The two ways 2.1.332 names the file it writes and renames into place:
 * `<name>.tmp.<8 hex>` (the one seen from the real CLI while it signed in) and
 * `<name>.tmp.<pid>.<12 hex>`.
 */
const REWRITE_SUFFIX = /\.tmp\.(?:[0-9a-f]{8}|[0-9]{1,10}\.[0-9a-f]{12})$/;

const plainProblem = (st: Stats, maxBytes: number): string | null => {
	if (!st.isFile()) return "is not a plain file";
	if (st.nlink !== 1) return "has another name (a hard link)";
	if ((st.mode & 0o111) !== 0) return "is executable";
	return st.size > maxBytes ? "is too large for what its name says" : null;
};

/**
 * One entry of an open login dir, from its metadata: what is wrong with it,
 * that it is a leftover, or null. The allow-list is exact: a name and the one
 * type it may have.
 *
 * A **leftover** is what a save in progress, or one a killed run never
 * finished, leaves: a temp file under a rewrite's exact name, or the note of a
 * lock nobody holds. It never blocks: no code found in 2.1.332 reads a temp
 * file back, and it can hold no more than the shared login beside it, which any
 * run can write. mfw removes it later ({@link sweepLoginLeftovers}).
 */
function entryState(
	cli: FleetCli,
	dirFd: number,
	name: string,
	uid: number,
	now: number,
): { problem: string } | "leftover" | null {
	const layout = fleetLayout(cli);
	const st = lstatAt(dirFd, name);
	// Gone since the listing: a CLI's own temp file or lock.
	if (!st) return null;
	const bad = (problem: string) => ({ problem });
	if (st.isSymbolicLink()) return bad("is a link");
	if (st.uid !== uid) return bad("belongs to another user");

	const shared = layout.shared.find((e) => e.path === name);
	if (shared) {
		const problem = sharedFileProblem(st, uid);
		return problem ? bad(problem) : null;
	}
	const lock = layout.locks.find((e) => e.path === name);
	if (lock?.kind === "empty-dir") {
		if (!st.isDirectory()) return bad("is a lock that is not a directory");
		try {
			const fd = openDir(at(dirFd, name));
			try {
				return listNames(fd).length === 0
					? null
					: bad("is a lock directory with something in it");
			} finally {
				closeSync(fd);
			}
		} catch (err) {
			return (err as NodeJS.ErrnoException).code === "ENOENT"
				? null
				: bad("cannot be listed");
		}
	}
	if (lock?.kind === "note") {
		const problem = plainProblem(st, MAX_NOTE_BYTES);
		if (problem) return bad(problem);
		// Beside a lock that is held now, it is that holder's.
		const held = lstatAt(dirFd, name.replace(/\.owner$/, ""));
		return held?.isDirectory() && now - held.mtimeMs < HELD_LOCK_MS
			? null
			: "leftover";
	}
	const suffix = REWRITE_SUFFIX.exec(name);
	if (
		suffix &&
		FLEET_RULES.get(cli)?.rewritten.includes(name.slice(0, suffix.index))
	) {
		const problem = plainProblem(st, MAX_LOGIN_BYTES);
		return problem ? bad(problem) : "leftover";
	}
	return bad("is not part of this CLI's agent layout");
}

/** Whether a leftover has been unchanged long enough to be nobody's save. */
const isStale = (st: Stats, now: number): boolean =>
	// A run can set any modification time, but not this one.
	now - st.ctimeMs >= LEFTOVER_STALE_MS;

const auditName = (raw: Buffer, name: string | null): string =>
	name === null
		? `bytes ${raw.toString("hex").slice(0, NAME_MAX)}`
		: sanitizeData(name, NAME_MAX);

/**
 * Everything in the login dir that should not be there. Names and metadata
 * only: no file is opened.
 */
export function auditLoginDir(
	mfwHome: string,
	cli: FleetCli,
	uid: number = process.getuid?.() ?? -1,
): FleetAuditProblem[] {
	const dir = fleetLoginDir(mfwHome, cli);
	const top = lstatOrNull(dir);
	if (!top) return [];
	if (!top.isDirectory() || top.uid !== uid || (top.mode & 0o022) !== 0) {
		return [{ name: ".", problem: "is not a private directory of yours" }];
	}
	try {
		return withDir(dir, (fd) => {
			const out: FleetAuditProblem[] = [];
			const young: string[] = [];
			const now = Date.now();
			for (const raw of listNames(fd)) {
				const name = nameText(raw);
				const found =
					name === null
						? { problem: "has a name that is not valid text" }
						: entryState(cli, fd, name, uid, now);
				if (found === "leftover") {
					const st = lstatAt(fd, raw);
					if (st && !isStale(st, now)) young.push(auditName(raw, name));
				} else if (found) {
					out.push({ name: auditName(raw, name), ...found });
				}
				if (out.length >= MAX_PROBLEMS) break;
			}
			if (young.length > MAX_LEFTOVERS) {
				out.push(
					...young.map((name) => ({
						name,
						problem:
							"is one of more temporary files than saves in progress could leave",
					})),
				);
			}
			return out.slice(0, MAX_PROBLEMS);
		});
	} catch {
		return [{ name: ".", problem: "cannot be listed" }];
	}
}

/**
 * Remove the leftovers nothing can still be writing, by name inside the open
 * login dir. Nothing else is touched. Returns the line that says what went.
 */
export function sweepLoginLeftovers(
	mfwHome: string,
	cli: FleetCli,
	now: number = Date.now(),
	uid: number = process.getuid?.() ?? -1,
): string[] {
	const removed: string[] = [];
	try {
		withDir(fleetLoginDir(mfwHome, cli), (fd) => {
			for (const raw of listNames(fd)) {
				const name = nameText(raw);
				if (name === null) continue;
				if (entryState(cli, fd, name, uid, now) !== "leftover") continue;
				const st = lstatAt(fd, raw);
				if (!st || !isStale(st, now)) continue;
				rmSync(at(fd, raw), { force: true });
				removed.push(JSON.stringify(sanitizeData(name, NAME_MAX)));
			}
		});
	} catch {
		// No login dir, or one the audit reports.
	}
	return removed.length === 0
		? []
		: [
				`${cli}: mfw removed ${removed.join(", ")} from the login dir: named like what a save leaves behind, and unchanged for ${LEFTOVER_STALE_MS / 60_000} minutes. If ${cli} agents then ask for a sign-in, run \`${agentsLoginCommand(cli)}\``,
			];
}

/** Audit, and remember what was found so removing it does not unblock. */
export function auditAndQuarantine(
	mfwHome: string,
	cli: FleetCli,
): FleetAuditProblem[] {
	dropOldLockFiles(mfwHome, cli, process.getuid?.() ?? -1);
	const found = auditLoginDir(mfwHome, cli);
	return found.length === 0
		? (readQuarantine(mfwHome, cli) ?? [])
		: addQuarantine(mfwHome, cli, found);
}

export function quarantineText(
	mfwHome: string,
	cli: FleetCli,
	problems: readonly FleetAuditProblem[],
): string {
	const dir = fleetLoginDir(mfwHome, cli);
	const listed = problems
		.map((p) => `${JSON.stringify(p.name)} ${p.problem}`)
		.join("; ");
	return `new ${cli} agents are blocked: in the shared login dir ${dir}, ${listed || "an earlier problem was recorded"}`;
}

const quarantineFix = (cli: FleetCli) =>
	`once no ${cli} agent is running, remove those entries, check the login, and run \`${agentsClearCommand(cli)}\``;

/** `status` and the doctor audit through this: what an upgrade left is tidied. */
export const tidyOldLayout = (mfwHome: string, cli: FleetCli): void =>
	dropOldLockFiles(mfwHome, cli, process.getuid?.() ?? -1);

/** The owner's "nothing is running, and I looked": returns what still blocks. */
export function clearQuarantine(
	mfwHome: string,
	cli: FleetCli,
): FleetAuditProblem[] {
	const remaining = auditLoginDir(mfwHome, cli);
	if (remaining.length > 0) return remaining;
	rmSync(quarantineFile(mfwHome, cli), { force: true });
	if (cli === "codex") clearCodexNotice(mfwHome);
	clearFleetSightings(mfwHome, cli);
	return [];
}

export type FleetConfigCode =
	| "fleet_login_missing"
	| "fleet_template_unsafe"
	| "fleet_quarantined"
	| "codex_login_busy"
	/** The login could not be taken, and no wait would show why: a failure. */
	| "codex_lane_failed";

export class FleetConfigError extends Error {
	readonly code: FleetConfigCode;
	readonly fix: string;
	constructor(code: FleetConfigCode, message: string, fix: string) {
		super(message);
		this.name = "FleetConfigError";
		this.code = code;
		this.fix = fix;
	}
}

interface FleetMount {
	/** The path inside the config dir. */
	rel: string;
	source: string;
	kind: "file" | "dir";
}

/** What the sandbox profile mounts for one launch. */
export interface FleetMounts {
	cli: FleetCli;
	/** The CLI's config dir: this launch's own. */
	root: string;
	/** A separate shared login dir, for a CLI that can keep one. */
	loginDir?: string;
	/** A stored API key, mounted alone and read-only into the config dir. */
	loginFiles?: { rel: string; source: string }[];
	/** The login file is moved into `root` before the launch and back after. */
	lent?: true;
	/** The CLI's system policy dir: the account pin, read-only. */
	policyDir?: string;
	/** From the template, or a stand-in made for this launch. */
	readOnly: FleetMount[];
	/** Writable and private to this launch or run. */
	private: FleetMount[];
}

const TEMPLATE_FIX = (cli: FleetCli) =>
	`fix or remove it in the template, or run \`mfw agents refresh ${cli}\``;

function templateUnsafe(
	cli: FleetCli,
	path: string,
	what: string,
): FleetConfigError {
	return new FleetConfigError(
		"fleet_template_unsafe",
		`the ${cli} template entry ${path} ${what}`,
		TEMPLATE_FIX(cli),
	);
}

const MAX_COPY_ENTRIES = 5_000;
const MAX_COPY_BYTES = 64 * 1024 * 1024;

/**
 * Copy real files and directories only, never a link or anything executable.
 * Stops at its bounds: these are caches, and a short one is refetched.
 */
function copyPlain(
	from: string,
	to: string,
	budget: { entries: number; bytes: number },
): void {
	const st = lstatOrNull(from);
	if (!st || ++budget.entries > MAX_COPY_ENTRIES) return;
	if (st.isDirectory()) {
		mkdirSync(to, { recursive: true, mode: 0o700 });
		for (const name of readdirSync(from)) {
			copyPlain(join(from, name), join(to, name), budget);
		}
		return;
	}
	if (!st.isFile()) return;
	budget.bytes += st.size;
	if (budget.bytes > MAX_COPY_BYTES) return;
	copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
	chmodSync(to, 0o600);
}

const MAX_TRANSCRIPT_ENTRIES = 20_000;
const MAX_TRANSCRIPT_DEPTH = 8;

/**
 * Leave only transcripts in a run's kept directory before a launch mounts it
 * again. A CLI also keeps instructions there (Claude's `memory/`), and an
 * earlier launch could have left a link. Too much to check means all of it goes.
 * Every name is handled inside its open directory, and a mode is changed on the
 * open descriptor, so nothing here follows a link.
 */
export function keepOnlyTranscripts(dir: string): void {
	let seen = 0;
	const tighten = (path: Buffer, mode: number) => {
		const fd = openSync(
			path,
			fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
		);
		try {
			fchmodSync(fd, mode);
			return fstatSync(fd);
		} finally {
			closeSync(fd);
		}
	};
	const walk = (dirFd: number, depth: number): boolean => {
		for (const raw of listNames(dirFd)) {
			if (++seen > MAX_TRANSCRIPT_ENTRIES) return false;
			const name = nameText(raw);
			const st = lstatAt(dirFd, raw);
			if (!st) continue;
			const child = at(dirFd, raw);
			if (
				name !== null &&
				st.isDirectory() &&
				name !== "memory" &&
				depth < MAX_TRANSCRIPT_DEPTH
			) {
				// A mode the sandbox removed would stop the walk.
				chmodSync(child, 0o700);
				const fd = openDir(child);
				try {
					if (!walk(fd, depth + 1)) return false;
				} finally {
					closeSync(fd);
				}
			} else if (!st.isFile() || !name?.endsWith(".jsonl") || st.nlink !== 1) {
				rmSync(child, { recursive: true, force: true });
			} else {
				if ((st.mode & 0o400) === 0) chmodSync(child, 0o600);
				tighten(child, 0o600);
			}
		}
		return true;
	};
	let ok = false;
	try {
		ok = withDir(dir, (fd) => walk(fd, 0));
	} catch {
		ok = false;
	}
	if (!ok) {
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir, { mode: 0o700 });
	}
}

/**
 * The only keys of the template's `.claude.json` a run gets, each a boolean or
 * a short identifier with no space in it, so none can carry an instruction.
 * Everything else is left out: MCP servers, per-project trust and history,
 * approved tools, API keys.
 */
const CLAUDE_JSON_ALLOW = {
	booleans: ["hasCompletedOnboarding"],
	identifiers: [
		"anonymousId",
		"installMethod",
		"lastOnboardingVersion",
		"userID",
	],
	/** Under `oauthAccount`: which account the login belongs to. */
	account: ["accountUuid", "organizationUuid"],
} as const;

const IDENTIFIER = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_CLAUDE_JSON_BYTES = 8 * 1024 * 1024;

const record = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {};

/**
 * A new `.claude.json` from the template's text. A parse error is dropped
 * without its message, which can quote the file.
 */
export function rebuildClaudeJson(templateText: string | null): string {
	let source: Record<string, unknown> = {};
	try {
		source = record(templateText === null ? null : JSON.parse(templateText));
	} catch {
		source = {};
	}
	const out: Record<string, unknown> = {};
	for (const key of CLAUDE_JSON_ALLOW.booleans) {
		if (typeof source[key] === "boolean") out[key] = source[key];
	}
	for (const key of CLAUDE_JSON_ALLOW.identifiers) {
		const value = source[key];
		if (typeof value === "string" && IDENTIFIER.test(value)) out[key] = value;
	}
	const account: Record<string, string> = {};
	for (const key of CLAUDE_JSON_ALLOW.account) {
		const value = record(source.oauthAccount)[key];
		if (typeof value === "string" && IDENTIFIER.test(value)) {
			account[key] = value;
		}
	}
	if (Object.keys(account).length > 0) out.oauthAccount = account;
	// Host decisions: no first-run dialog, and no self-update inside a run.
	out.hasCompletedOnboarding = true;
	out.autoUpdates = false;
	return `${JSON.stringify(out, null, 2)}\n`;
}

async function rebuild(template: string, rel: string): Promise<string> {
	const read = await readRegularFile(
		join(template, rel),
		MAX_CLAUDE_JSON_BYTES,
	);
	return rebuildClaudeJson(
		read && read.size <= MAX_CLAUDE_JSON_BYTES
			? read.buffer.toString("utf8")
			: null,
	);
}

export interface FleetLaunch {
	mounts: FleetMounts;
	/** Everything made for this one launch, except a lent config dir. */
	dir: string;
	mfwHome: string;
	/** Set while this launch has the lane. */
	ticket?: CodexTicket;
	/** What was tidied before it, for the lines at its end. */
	tidied?: string[];
}

interface FleetLaunchInput {
	/** The real path of the mfw home. */
	mfwHome: string;
	cli: FleetCli;
	/** From {@link fleetRunState}. */
	runState: string;
	/** An API key run gets no login dir at all. */
	apiKeyAuth: boolean;
	/** The run, whose own claim on the login does not stand in its way. */
	runId?: string;
}

/**
 * Refuse unless the login is present and nothing blocks it. Returns the lines
 * about what it tidied on the way, and adds them to `lines` as it goes, so that
 * a caller still has them when this refuses.
 */
export function assertLoginUsable(
	mfwHome: string,
	cli: FleetCli,
	lines: string[] = [],
): string[] {
	if (lendsLogin(cli)) {
		lines.push(...recoverCodexCheckout(mfwHome));
		// Work waits for this like for a holder: it goes on once it is fixed.
		const blocked = codexRecordProblem(mfwHome);
		if (blocked) throw busy(codexRecordBusy(blocked));
	}
	lines.push(...sweepLoginLeftovers(mfwHome, cli));
	dropOldLockFiles(mfwHome, cli, process.getuid?.() ?? -1);
	lines.push(...restoreLoginModes(mfwHome, cli));
	const login = checkFleetLogin(mfwHome, cli);
	if (login.state !== "ready") {
		throw new FleetConfigError("fleet_login_missing", login.detail, login.fix);
	}
	const problems = auditAndQuarantine(mfwHome, cli);
	if (problems.length > 0 || readQuarantine(mfwHome, cli)) {
		throw new FleetConfigError(
			"fleet_quarantined",
			quarantineText(mfwHome, cli, problems),
			quarantineFix(cli),
		);
	}
	return lines;
}

/** Whether a run of this CLI that uses the stored login must be lent it. */
const needsLoan = (mfwHome: string, cli: FleetCli): boolean =>
	lendsLogin(cli) && readCodexLoginKind(mfwHome) !== "api-key";

const busy = (err: CodexLoginBusyError) =>
	new FleetConfigError("codex_login_busy", err.message, err.fix);

/**
 * The refusal of a launch that could not take or move the login, or null for a
 * failure that is not the lane's. It is printed in the run's log, so what the
 * owner's folders are called is cleaned in it.
 */
function laneRefusal(err: unknown): FleetConfigError | null {
	const code =
		err instanceof CodexLoginBusyError
			? "codex_login_busy"
			: err instanceof CodexLaneError
				? "codex_lane_failed"
				: null;
	if (!code) return null;
	const { message, fix } = err as CodexLoginBusyError | CodexLaneError;
	return new FleetConfigError(
		code,
		sanitizeData(message, 900),
		sanitizeData(fix, 900),
	);
}

/**
 * Refuse now when another holder has the login this launch would need. A claim
 * made for `runId` is that run's own.
 */
export function assertLoginFree(
	mfwHome: string,
	cli: FleetCli,
	runId?: string,
): void {
	if (!needsLoan(mfwHome, cli)) return;
	recoverCodexCheckout(mfwHome);
	const blocked = codexRecordProblem(mfwHome);
	if (blocked) throw busy(codexRecordBusy(blocked));
	const hold = readCodexHold(mfwHome);
	if (hold?.claimed && hold.runId === runId) return;
	const wait = codexHeld(mfwHome);
	if (wait) {
		throw busy(new CodexLoginBusyError(wait, codexTurnRule(mfwHome)));
	}
}

/** {@link assertLoginFree}, keeping the login for `holder` until it launches. */
export function claimFleetLogin(
	mfwHome: string,
	cli: FleetCli,
	holder: { what: CodexHolderKind; runId: string },
): void {
	if (!needsLoan(mfwHome, cli)) return;
	try {
		claimCodexLogin(mfwHome, holder);
	} catch (err) {
		if (err instanceof CodexLoginBusyError) throw busy(err);
		throw err;
	}
}

/**
 * Take the lane and move the login into the launch's config dir. Called last,
 * right before the sandbox starts, so a refused launch never touches it.
 */
export function lendFleetLogin(
	launch: FleetLaunch,
	holder: { what: CodexHolderKind; runId?: string },
): string[] {
	if (!launch.mounts.lent) return [];
	let ticket: ReturnType<typeof acquireCodexLogin>;
	try {
		ticket = acquireCodexLogin(launch.mfwHome, holder);
	} catch (err) {
		throw laneRefusal(err) ?? err;
	}
	launch.ticket = { id: ticket.id };
	try {
		lendCodexLogin(launch.mfwHome, launch.ticket, launch.mounts.root);
	} catch (err) {
		const refusal = laneRefusal(err);
		if (refusal) throw refusal;
		throw new FleetConfigError(
			"fleet_login_missing",
			sanitizeData((err as Error).message, 600),
			`run \`${agentsLoginCommand(launch.mounts.cli)}\``,
		);
	}
	return ticket.lines;
}

function makeDir(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** Make one launch's config dir. Throws {@link FleetConfigError} to refuse. */
export async function prepareFleetLaunch(
	input: FleetLaunchInput,
): Promise<FleetLaunch> {
	const { cli, mfwHome } = input;
	const layout = fleetLayout(cli);
	const template = fleetTemplateDir(mfwHome, cli);
	const tidied = input.apiKeyAuth ? [] : assertLoginUsable(mfwHome, cli);
	makeDir(template);
	if (!lstatSync(template).isDirectory()) {
		throw templateUnsafe(cli, template, "is not a real directory");
	}

	makeDir(input.runState);
	const dir = mkdtempSync(join(input.runState, "launch-"));
	const standIns = join(dir, "stand-in");
	const privateDirs = join(dir, "private");
	const lent = !input.apiKeyAuth && needsLoan(mfwHome, cli);
	// A lent config dir lives where no workspace cleanup can reach the login.
	// In the lane's own spelling of the home, so that what is checked, mounted
	// and later deleted is one path.
	const root = lent
		? join(codexCheckoutDir(resolvedPath(mfwHome)), randomUUID(), "root")
		: join(dir, "root");
	for (const made of [standIns, privateDirs, root]) makeDir(made);
	const mounts: FleetMounts = {
		cli,
		root,
		...(!input.apiKeyAuth && !lendsLogin(cli)
			? { loginDir: fleetLoginDir(mfwHome, cli) }
			: {}),
		...(lent ? { lent: true } : {}),
		readOnly: [],
		private: [],
	};
	try {
		if (!input.apiKeyAuth) {
			assertLoginFree(mfwHome, cli, input.runId);
			const policy = managedPolicyFiles(cli, readAccountPin(mfwHome, cli));
			if (policy && (!lendsLogin(cli) || lent)) {
				const policyDir = join(dir, "policy");
				mkdirSync(policyDir, { mode: 0o755 });
				for (const [name, content] of Object.entries(policy)) {
					writeFileSync(join(policyDir, name), content, { mode: 0o444 });
				}
				mounts.policyDir = policyDir;
			}
		}
		/** The empty entry a nested mount lands on. */
		const mountPoint = (rel: string, kind: "file" | "dir") => {
			const made = join(root, rel);
			if (kind === "dir") mkdirSync(made, { mode: 0o700 });
			else writeFileSync(made, "", { mode: 0o600, flag: "wx" });
		};

		if (!input.apiKeyAuth && lendsLogin(cli) && !lent) {
			mounts.loginFiles = layout.shared.map((entry) => {
				mountPoint(entry.path, "file");
				return {
					rel: entry.path,
					source: join(fleetLoginDir(mfwHome, cli), entry.path),
				};
			});
		}

		for (const entry of layout.readOnly) {
			const found = lstatOrNull(join(template, entry.path));
			let source = join(template, entry.path);
			if (!found) {
				source = join(standIns, entry.path);
				if (entry.kind === "dir") mkdirSync(source, { mode: 0o700 });
				else {
					writeFileSync(source, entry.placeholder ?? "", { mode: 0o600 });
				}
			} else if (
				entry.kind === "dir" ? !found.isDirectory() : !found.isFile()
			) {
				throw templateUnsafe(
					cli,
					entry.path,
					`must be a real ${entry.kind === "dir" ? "directory" : "file"}, not a link`,
				);
			}
			mounts.readOnly.push({ rel: entry.path, source, kind: entry.kind });
			mountPoint(entry.path, entry.kind);
		}

		const budget = { entries: 0, bytes: 0 };
		/** A template copy at `to`, when the template has this entry. */
		const seed = (rel: string, kind: "file" | "dir", to: string) => {
			const found = lstatOrNull(join(template, rel));
			if (!found) return;
			if (kind === "dir" ? found.isDirectory() : found.isFile()) {
				copyPlain(join(template, rel), to, budget);
			}
		};
		for (const entry of layout.perRun) {
			const [parent, child] = entry.path.split("/") as [string, string?];
			if (child !== undefined) {
				// A writable copy below a read-only entry: its mount point must
				// exist in that entry already, because the sandbox cannot make it.
				const holder = mounts.readOnly.find((m) => m.rel === parent);
				if (!holder) {
					throw templateUnsafe(cli, entry.path, "has no parent entry");
				}
				const point = join(holder.source, child);
				if (!lstatOrNull(point)) mkdirSync(point, { mode: 0o700 });
				if (!lstatSync(point).isDirectory()) {
					throw templateUnsafe(cli, entry.path, "must be a real directory");
				}
				const copy = join(privateDirs, `${parent}-${child}`);
				mkdirSync(copy, { mode: 0o700 });
				seed(entry.path, "dir", copy);
				mounts.private.push({ rel: entry.path, source: copy, kind: "dir" });
				continue;
			}
			if (entry.from === "rebuild") {
				writeFileSync(
					join(root, entry.path),
					await rebuild(template, entry.path),
					{ mode: 0o600, flag: "wx" },
				);
			} else if (entry.from === "template") {
				seed(entry.path, entry.kind, join(root, entry.path));
			}
		}

		// One run's own, kept across its launches: transcripts, and what resume
		// needs beside them.
		const kept = [
			...layout.keep,
			...(layout.transcriptDir ? [layout.transcriptDir] : []),
		];
		for (const name of kept) {
			const own = join(input.runState, name);
			const found = lstatOrNull(own);
			if (found && !found.isDirectory()) rmSync(own, { force: true });
			makeDir(own);
			if (name === layout.transcriptDir) keepOnlyTranscripts(own);
			mounts.private.push({ rel: name, source: own, kind: "dir" });
			mountPoint(name, "dir");
		}
	} catch (err) {
		discardFleetLaunch({ mounts, dir, mfwHome });
		throw err;
	}
	return { mounts, dir, mfwHome, tidied };
}

const MAX_REPORTED = 20;

/**
 * Names the CLI wrote into its private config dir that the layout does not
 * know. The directory is the run's own to write, so only names are taken.
 */
function inspectFleetLaunch(cli: FleetCli, root: string): string[] {
	const layout = fleetLayout(cli);
	const exact = new Set([
		...layout.readOnly.map((e) => e.path),
		...(lendsLogin(cli) ? layout.shared.map((e) => e.path) : []),
		...layout.keep,
		...(layout.transcriptDir ? [layout.transcriptDir] : []),
	]);
	const patterns = layout.perRun.map((e) => e.path.split("/")[0] as string);
	const unknown: string[] = [];
	let names: Buffer[] = [];
	try {
		names = withDir(root, listNames);
	} catch {
		return unknown;
	}
	for (const raw of names) {
		const name = nameText(raw);
		if (name !== null) {
			if (exact.has(name)) continue;
			if (patterns.some((p) => fleetPatternMatches(p, name))) continue;
		}
		unknown.push(
			name === null
				? `bytes ${raw.toString("hex").slice(0, NAME_MAX)}`
				: sanitizeData(name, NAME_MAX),
		);
		if (unknown.length >= MAX_REPORTED) break;
	}
	return unknown;
}

/** The line a launcher prints, and the run's log keeps. Names are quoted data. */
function unknownPathsLine(cli: FleetCli, unknown: readonly string[]): string {
	const quoted = unknown.map((n) => JSON.stringify(n)).join(", ");
	return `${cli} wrote paths that agent layout ${fleetLayoutVersion(fleetLayout(cli))} does not know: ${quoted}. They were discarded with this launch and no other run sees them. See \`mfw agents status\`.`;
}

interface FleetSighting {
	name: string;
	layoutVersion: string;
	lastSeen: string;
}

const sightingsFile = (mfwHome: string, cli: FleetCli) =>
	stateFile(mfwHome, `${cli}.unknown.json`);

/** Host-only record for `mfw agents status` and the doctor. */
export function readFleetSightings(
	mfwHome: string,
	cli: FleetCli,
): FleetSighting[] {
	const parsed = readJson(sightingsFile(mfwHome, cli));
	return Array.isArray(parsed)
		? parsed.filter(
				(s): s is FleetSighting =>
					typeof s?.name === "string" &&
					typeof s.layoutVersion === "string" &&
					typeof s.lastSeen === "string",
			)
		: [];
}

const MAX_SIGHTINGS = 50;

function recordFleetSightings(
	mfwHome: string,
	cli: FleetCli,
	unknown: readonly string[],
	now: Date,
): void {
	if (unknown.length === 0) return;
	const layoutVersion = fleetLayoutVersion(fleetLayout(cli));
	const fresh = unknown.map((name) => ({
		name,
		layoutVersion,
		lastSeen: now.toISOString(),
	}));
	writeState(
		sightingsFile(mfwHome, cli),
		[
			...fresh,
			...readFleetSightings(mfwHome, cli).filter(
				(s) => !unknown.includes(s.name),
			),
		].slice(0, MAX_SIGHTINGS),
	);
}

/** Forget what was seen, once the owner has refreshed or updated mfw. */
export function clearFleetSightings(mfwHome: string, cli: FleetCli): void {
	rmSync(sightingsFile(mfwHome, cli), { force: true });
}

/**
 * The end of a launch, after its sandbox has exited: report what it wrote,
 * audit the login dir it could write, and delete its private files. Never
 * throws: it must not change a run's outcome.
 */
export function finishFleetLaunch(
	mfwHome: string,
	cli: FleetCli,
	launch: FleetLaunch,
	now: Date = new Date(),
): string[] {
	const lines: string[] = [...(launch.tidied ?? [])];
	try {
		const { mounts } = launch;
		// A run owns its config dir, and may have made it unreadable.
		reopenDir(mounts.root);
		const unknown = inspectFleetLaunch(cli, mounts.root);
		if (unknown.length > 0) {
			lines.push(unknownPathsLine(cli, unknown));
			recordFleetSightings(mfwHome, cli, unknown, now);
		}
		if (launch.ticket) {
			lines.push(...releaseCodexLogin(mfwHome, launch.ticket));
			delete launch.ticket;
		}
		if (mounts.loginFiles || mounts.loginDir || mounts.lent) {
			lines.push(...restoreLoginModes(mfwHome, cli));
			lines.push(...sweepLoginLeftovers(mfwHome, cli, now.getTime()));
			const problems = auditAndQuarantine(mfwHome, cli);
			if (problems.length > 0) {
				lines.push(
					`${quarantineText(mfwHome, cli, problems)}. Fix: ${quarantineFix(cli)}`,
				);
			}
		}
	} catch (err) {
		lines.push(
			`could not check what ${cli} wrote: ${(err as NodeJS.ErrnoException).code ?? "unexpected error"}`,
		);
	}
	discardFleetLaunch(launch);
	return lines;
}

/**
 * Delete a launch's files. A lent config dir goes only once the login is out of
 * it: while it may still be in there, the checkout record keeps pointing at it.
 */
export function discardFleetLaunch(launch: FleetLaunch): void {
	try {
		if (launch.ticket) {
			releaseCodexLogin(launch.mfwHome, launch.ticket);
			delete launch.ticket;
		}
		const { mounts } = launch;
		if (mounts.lent) {
			reopenDir(mounts.root);
			if (
				fleetLayout(mounts.cli).shared.every(
					(e) => !entryOrNull(join(mounts.root, e.path)),
				)
			) {
				removeLentDir(launch.mfwHome, mounts.root);
			}
		}
		removeSpentTree(launch.dir);
	} catch {
		// What cannot be looked at or deleted stays, and a login with it. The
		// checkout record or the clone's discard comes back to it.
	}
}
