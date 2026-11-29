/**
 * Where the agent config lives, and the host's own small records about it.
 * Everything under `agents-state/` is host-only: no sandbox mounts it.
 */

import {
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	renameSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/** The fleet dirs the sandbox profile knows (`profile.ts` holds the same closed list). */
export type FleetCli = "claude" | "codex";

export const FLEET_CLIS: readonly FleetCli[] = ["claude", "codex"];

/** The directory shared by every fleet CLI: no run writes into it except a login. */
export const fleetAreaDir = (mfwHome: string): string =>
	join(mfwHome, "agents");

/** The kernel's own limit on links met on one way. */
const MAX_LINKS = 40;

/**
 * Where `path` leads, a name at a time as the kernel would walk it: every link
 * is followed, one to something not made yet too, and what is not made yet
 * stays as written. Links that go round keep the path as it was given.
 */
function resolved(path: string): string {
	const whole = isAbsolute(path) ? path : `${process.cwd()}/${path}`;
	const left = whole.split("/");
	let at = "/";
	let links = 0;
	while (left.length > 0) {
		const name = left.shift() as string;
		if (name === "" || name === ".") continue;
		if (name === "..") {
			at = dirname(at);
			continue;
		}
		const next = join(at, name);
		let target: string;
		try {
			if (!lstatSync(next).isSymbolicLink()) {
				at = next;
				continue;
			}
			target = readlinkSync(next);
		} catch {
			// Nothing there, or nothing this user can look at.
			at = next;
			continue;
		}
		links += 1;
		if (links > MAX_LINKS) return resolve(path);
		if (isAbsolute(target)) at = "/";
		left.unshift(...target.split("/"));
	}
	return at;
}

/**
 * The one form the login lane takes a path in: every link on the way followed,
 * a relative path made whole. A launcher writes the home so; the server and the
 * CLI may be given any other spelling of it (a link, a linked parent, a
 * relative path), so nothing is compared or acted on before it is in this form.
 * Also how a path in it is shown to still have no link on the way: it is itself.
 */
export const resolvedPath = (path: string): string => resolved(path);

/**
 * Why the server may not start with its own codex home, or null. The usage
 * meter runs codex as the owner, outside the lane, with the server's
 * environment: pointed into the agent area it would use the login there.
 */
export function serverCodexHomeProblem(
	mfwHome: string,
	env: Record<string, string | undefined>,
	home: string,
): string | null {
	const area = fleetAreaDir(mfwHome);
	const chosen = env.CODEX_HOME || join(home, ".codex");
	const into = relative(resolved(area), resolved(chosen));
	if (into === ".." || into.startsWith("../")) return null;
	const what = env.CODEX_HOME ? `CODEX_HOME ${chosen}` : `~/.codex (${chosen})`;
	return `${what} is inside mfw's agent area ${area}, so mfw's own codex usage meter would use the agents' login outside the lock that keeps it to one holder. Fix: unset CODEX_HOME or point it at a directory of your own, outside ${area}, then start mfw again`;
}

/** Host-owned, read-only to every run, entry by entry. */
export const fleetTemplateDir = (mfwHome: string, cli: FleetCli): string =>
	join(fleetAreaDir(mfwHome), cli, "template");

/** Where the stored login is while no run holds it. */
export const fleetLoginDir = (mfwHome: string, cli: FleetCli): string =>
	join(fleetAreaDir(mfwHome), cli, "login");

/** What the template update signs in with. No sandbox may mount any of it. */
export const fleetRefreshDir = (mfwHome: string, cli: FleetCli): string =>
	join(fleetAreaDir(mfwHome), cli, "refresh");

/**
 * Where a run that is lent the Codex login has its config dir. Outside every
 * run's workspace, so no workspace cleanup can delete a login with it, and on
 * the same filesystem as `login/`, so the login only ever moves by name.
 */
export const codexCheckoutDir = (mfwHome: string): string =>
	join(fleetAreaDir(mfwHome), "codex", "checkout");

/** The host's own folder of records about the agent config. */
export const fleetStateDir = (mfwHome: string): string =>
	join(mfwHome, "agents-state", "fleet");

export const stateFile = (mfwHome: string, name: string): string =>
	join(fleetStateDir(mfwHome), name);

export const lstatOrNull = (path: string): Stats | null => {
	try {
		return lstatSync(path);
	} catch {
		return null;
	}
};

/** Null only when nothing is there. "Cannot look" is never "gone". */
export function entryOrNull(path: string): Stats | null {
	try {
		return lstatSync(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

export const readJson = (path: string): unknown => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
};

/** Make a directory's entries durable: a rename is not, until this returns. */
export function syncDir(path: string): void {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/** Replace a host record whole: a reader sees the old one or the new one. */
export function writeState(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
	writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`, {
		mode: 0o600,
		flag: "wx",
	});
	const fd = openSync(tmp, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, path);
	syncDir(dirname(path));
}

export interface FleetAuditProblem {
	/** The entry's name, sanitised: a run chose it. */
	name: string;
	problem: string;
}

export const MAX_PROBLEMS = 20;

export const quarantineFile = (mfwHome: string, cli: FleetCli): string =>
	stateFile(mfwHome, `${cli}.quarantine.json`);

/** What blocked this CLI's logins, kept until the owner clears it. */
export function readQuarantine(
	mfwHome: string,
	cli: FleetCli,
): FleetAuditProblem[] | null {
	const path = quarantineFile(mfwHome, cli);
	if (!lstatOrNull(path)) return null;
	const parsed = readJson(path);
	// An unreadable record still blocks.
	return Array.isArray(parsed)
		? parsed.filter(
				(p): p is FleetAuditProblem =>
					typeof p?.name === "string" && typeof p.problem === "string",
			)
		: [];
}

/** Block new launches of `cli`, keeping what blocked it before. */
export function addQuarantine(
	mfwHome: string,
	cli: FleetCli,
	found: readonly FleetAuditProblem[],
): FleetAuditProblem[] {
	const earlier = readQuarantine(mfwHome, cli);
	const all = [
		...found,
		...(earlier ?? []).filter((e) => !found.some((f) => f.name === e.name)),
	].slice(0, MAX_PROBLEMS);
	writeState(quarantineFile(mfwHome, cli), all);
	return all;
}

type CodexLoginKind = "chatgpt" | "api-key" | "none" | "unknown";

const loginKindFile = (mfwHome: string) =>
	stateFile(mfwHome, "codex.login-mode.json");

/** Which file the stored Codex login is, from its metadata; null when none. */
function codexLoginIdentity(mfwHome: string): string | null {
	const st = lstatOrNull(join(fleetLoginDir(mfwHome, "codex"), "auth.json"));
	return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : null;
}

/**
 * What kind of login the owner last made for Codex, as `agents login` saw it on
 * the fresh login, before any run could touch it. The host asks no CLI about a
 * file a run can write.
 *
 * `api-key` is the one answer that lifts the one-run limit, so it is believed
 * only for the very file it was said of. Runs mount that file read-only, so it
 * does not change. Any other file there (moved in, put there by hand, left by a
 * sign-in that was killed) is of unknown kind.
 */
export function readCodexLoginKind(mfwHome: string): CodexLoginKind {
	const record = readJson(loginKindFile(mfwHome)) as
		| { mode?: unknown; file?: unknown }
		| undefined;
	const mode = record?.mode;
	if (mode === "api-key") {
		const file = codexLoginIdentity(mfwHome);
		return file !== null && file === record?.file ? mode : "unknown";
	}
	return mode === "chatgpt" || mode === "none" ? mode : "unknown";
}

/** Record the kind of the login that is stored now. */
export function writeCodexLoginKind(
	mfwHome: string,
	mode: CodexLoginKind,
): void {
	writeState(loginKindFile(mfwHome), {
		mode,
		file: codexLoginIdentity(mfwHome),
	});
}

/**
 * Why a stored login serves one Codex at a time, as far as mfw knows, and what
 * would change that. A login mfw did not see signed in (moved, put there by
 * hand) may be an API key, so it is never called a ChatGPT one.
 */
export function codexTurnRule(mfwHome: string): { why: string; fix: string } {
	return readCodexLoginKind(mfwHome) === "chatgpt"
		? {
				why: "a ChatGPT login serves one Codex at a time",
				fix: "to run Codex agents side by side, use an API key",
			}
		: {
				why: "mfw does not know what kind of login this is (it did not see it signed in), so one Codex uses it at a time",
				fix: "if it is an API key, sign in again with `mfw agents login codex` and Codex agents run side by side",
			};
}
