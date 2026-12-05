import {
	errorText,
	type FoundRepository,
	gitReportedError,
	initRefusal,
} from "@mfw/board-core";
import { HOST_GIT_OVERRIDES, hostGitEnv } from "./host-git/environment.ts";
import { auditRepository } from "./host-git/repo-config.ts";
import { findRepository } from "./host-git/repository.ts";
import {
	sealListing,
	seeSubmodules,
	subcommandAt,
} from "./host-git/seal-listing.ts";
import { runProc } from "./proc.ts";
import { requireHostTool } from "./sandbox.ts";

export { HOST_GIT_OVERRIDES, hostGitEnv };

/*
 * The hardened runner for host git in a repository the daemon did not create.
 * Each call asks which repository git would take, refuses one mfw will not use
 * or whose config is outside the allowlist, then names that repository to git,
 * so the command runs on what was audited. A command git may take further, into
 * a repository inside the work tree, has those audited too: the ones recorded
 * there, or for a command it has not been tried with, every one. It pins the
 * keys in `HOST_GIT_OVERRIDES` and ignores `refs/replace`, so a planted
 * replacement cannot forge what a commit contains. A command that compares
 * trees is told to show a moved submodule (`seeSubmodules`).
 */

/** These open no repository of the folder's: nothing to audit. */
const UNAUDITED = new Set(["clone", "version"]);

/**
 * These read or write the config itself, or create a repository: its keys are
 * what they are about, so only which repository git would take is checked.
 */
const ABOUT_CONFIG = new Set(["config", "init"]);

/**
 * Subcommands that read objects, refs, config or lists of names and never go
 * into a repository inside the work tree, with `HOST_GIT_OVERRIDES` in front.
 * `worktree` removes none that holds one without `--force`, and with it looks
 * into none. Held, as `GOES_IN` is, by `nested-repository.test.ts`.
 */
const STAYS_OUT: ReadonlySet<string> = new Set([
	"cat-file",
	"check-ignore",
	"commit-tree",
	"count-objects",
	"diff-tree",
	"for-each-ref",
	"hash-object",
	"log",
	"ls-files",
	"ls-tree",
	"merge-base",
	"merge-tree",
	"remote",
	"rev-list",
	"rev-parse",
	"show",
	"show-ref",
	"symbolic-ref",
	"update-ref",
	"worktree",
	"write-tree",
]);

/**
 * Subcommands that, with the same in front, go only into what the index or
 * `HEAD` records as they start, so those repositories are audited first. Not
 * every command is like this: `checkout` without `-q` and `stash apply` also go
 * into what they have just recorded. So for a name in neither list, every
 * repository anywhere in the work tree is audited.
 */
const GOES_IN: ReadonlySet<string> = new Set([
	"add",
	"commit",
	"diff",
	"merge",
	"rebase",
	"status",
]);

/**
 * Options that have a command go into what only a commit it names records, or
 * what it has only just recorded.
 */
const TAKES_FURTHER = /^--(?:submodule|autostash)(?:=|$)/;

/**
 * Which repositories inside the work tree a command is audited for first:
 * none, the `recorded` ones or every one `present`. `unseen` for what can give
 * a repository stored under `.git/modules` a work tree where there is none yet,
 * and so run what its config names where no audit of the tree would look.
 */
function reach(
	args: readonly string[],
	at: number,
): "none" | "recorded" | "present" | "unseen" {
	const command = args[at] ?? "";
	// What follows `--` is a path, whatever it looks like.
	const end = args.indexOf("--", at);
	const options = args.slice(at + 1, end < 0 ? args.length : end);
	if (
		command === "submodule" ||
		options.some((a) => /^--recurse-submodules(?:=|$)/.test(a))
	) {
		return "unseen";
	}
	if (options.some((a) => TAKES_FURTHER.test(a))) return "present";
	if (STAYS_OUT.has(command)) return "none";
	return GOES_IN.has(command) ? "recorded" : "present";
}

/** Options that choose a repository or a work tree: the runner's to give. */
const CHOOSES_REPOSITORY = /^(?:-C$|--git-dir(?:=|$)|--work-tree(?:=|$))/;

/**
 * The audited repository by name. Not for a command run inside a git
 * directory, where git would take the folder it is in for the work tree, nor
 * over a caller's own `GIT_DIR`, which the audit was asked with.
 */
function named(
	repository: FoundRepository | null,
	extra: Record<string, string> | undefined,
): string[] {
	if (!repository?.workTree || extra?.GIT_DIR) return [];
	return [
		`--git-dir=${repository.gitDir}`,
		...(extra?.GIT_WORK_TREE ? [] : [`--work-tree=${repository.workTree}`]),
	];
}

/** The command line and environment of one audited call, or why there is none. */
async function prepared(
	args: readonly string[],
	cwd: string,
	extra: Record<string, string> | undefined,
): Promise<
	{ refused: string } | { argv: string[]; env: Record<string, string> }
> {
	const env = hostGitEnv(extra);
	const base = [requireHostTool("git"), ...HOST_GIT_OVERRIDES];
	const at = subcommandAt(args);
	if (args.slice(0, at).some((a) => CHOOSES_REPOSITORY.test(a))) {
		return {
			refused:
				"refusing to run git: the caller may not choose the repository itself",
		};
	}
	const command = args[at] ?? "";
	if (UNAUDITED.has(command)) return { argv: [...base, ...args], env };
	if (ABOUT_CONFIG.has(command)) {
		const found = await findRepository(cwd, env);
		if ("refusal" in found) return { refused: errorText(found.refusal) };
		// `git init` writes through links of a copy's that other commands do not.
		const outside =
			command === "init" ? initRefusal(cwd, found.repository) : null;
		return outside
			? { refused: errorText(outside) }
			: { argv: [...base, ...args], env };
	}
	const inside = reach(args, at);
	if (inside === "unseen") {
		return {
			refused:
				"refusing to run git: mfw runs no such git command in a project, since it can reach repositories mfw has not checked",
		};
	}
	const audit = await auditRepository(cwd, env, { inside });
	if ("refusal" in audit) return { refused: audit.refusal.message };
	// Added after `reach`: it is the runner's, not an option of the caller's.
	const argv = [...base, ...named(audit.repository, extra)];
	return { argv: [...argv, ...seeSubmodules(args)], env };
}

/** Thin git helper: run a git command in a cwd, capture stdout/exit. */
export async function git(
	args: string[],
	cwd: string,
	opts: { env?: Record<string, string> } = {},
): Promise<{
	exitCode: number;
	stdout: string;
	stderr: string;
	/** mfw did not run git: `stderr` is why, in mfw's words, not git's. */
	notRun?: true;
}> {
	const call = await prepared(args, cwd, opts.env);
	if ("refused" in call) {
		// Set on the sealed result, never copied: reading a refused listing's
		// `stdout` throws.
		return Object.assign(
			sealListing(
				{ exitCode: 128, stdout: "", stderr: call.refused },
				args,
				{ exitCode: 128, cut: false },
				false,
			),
			{ notRun: true as const },
		);
	}
	// Git is fast and bounded; a hung invocation must not wedge a finalize
	// step, so it inherits runProc's mandatory timeout.
	const r = await runProc(call.argv, { cwd, env: call.env });
	return sealListing(
		{
			exitCode: r.exitCode ?? -1,
			stdout: r.stdout.trim(),
			stderr: r.stderr.trim(),
		},
		args,
		{
			exitCode: r.timedOut ? null : r.exitCode,
			cut: r.truncated === true,
		},
		false,
	);
}

export async function gitOk(
	args: string[],
	cwd: string,
	opts: { env?: Record<string, string> } = {},
): Promise<string> {
	const r = await git(args, cwd, opts);
	if (r.exitCode !== 0) {
		throw new Error(
			`git ${args.join(" ")} failed (${r.exitCode}): ${r.stderr || r.stdout}`,
		);
	}
	return r.stdout;
}

/**
 * `gitOk` for an answer that backs a decision: the output is tail-kept, so a
 * listing past the cap has lost its first entries and is an error here. So is
 * one git reported an error about: git can end well with part of a listing.
 */
export async function gitComplete(
	args: string[],
	cwd: string,
	opts: { env?: Record<string, string> } = {},
): Promise<string> {
	return (await complete(args, cwd, opts.env)).stdout.trim();
}

/** `gitComplete` for output taken as the bytes git wrote, such as a blob. */
export async function gitBytes(
	args: string[],
	cwd: string,
): Promise<Uint8Array> {
	const r = await complete(args, cwd, undefined, { rawStdout: true });
	return r.stdoutBytes ?? new Uint8Array();
}

async function complete(
	args: string[],
	cwd: string,
	env?: Record<string, string>,
	more: { rawStdout?: true } = {},
) {
	const call = await prepared(args, cwd, env);
	if ("refused" in call) throw new Error(call.refused);
	const r = await runProc(call.argv, { cwd, env: call.env, ...more });
	if (r.exitCode !== 0 || gitReportedError(r.stderr)) {
		throw new Error(
			`git ${args[0]} failed (${r.exitCode ?? r.signalCode}): ${r.stderr.trim() || r.stdout.trim()}`,
		);
	}
	if (r.truncated) {
		throw new Error(`git ${args[0]} produced more output than the cap`);
	}
	return r;
}

export interface GitRawResult {
	ok: boolean;
	exitCode: number | null;
	/** Untrimmed: porcelain and `-z` output keep their leading bytes. */
	stdout: string;
	stderr: string;
	truncated: boolean;
	timedOut: boolean;
}

/** The hardened argv and env, for a caller that must spawn git itself, in `cwd`. Throws on a refusal. */
export async function hostGitCommand(
	args: string[],
	cwd: string,
	env?: Record<string, string>,
): Promise<{ argv: string[]; env: Record<string, string> }> {
	const call = await prepared(args, cwd, env);
	if ("refused" in call) throw new Error(call.refused);
	return call;
}

/**
 * Hardened git whose output is not trimmed. A refusal is a failed result, and
 * so is an answer git reported an error about: it may be part of one.
 */
export async function gitRaw(
	args: string[],
	cwd: string,
	opts: {
		env?: Record<string, string>;
		timeoutMs?: number;
		maxOutputBytes?: number;
		input?: string;
		/** The caller reads `truncated` and wants a cut answer anyway. */
		partial?: boolean;
	} = {},
): Promise<GitRawResult> {
	const call = await prepared(args, cwd, opts.env);
	if ("refused" in call) {
		return sealListing(
			{
				ok: false,
				exitCode: 128,
				stdout: "",
				stderr: call.refused,
				truncated: false,
				timedOut: false,
			},
			args,
			{ exitCode: 128, cut: false },
			false,
		);
	}
	const r = await runProc(call.argv, {
		cwd,
		env: call.env,
		...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
		...(opts.maxOutputBytes !== undefined
			? { maxOutputBytes: opts.maxOutputBytes }
			: {}),
		...(opts.input !== undefined ? { input: opts.input } : {}),
	});
	return sealListing(
		{
			ok: r.exitCode === 0 && !r.timedOut && !gitReportedError(r.stderr),
			exitCode: r.exitCode,
			stdout: r.stdout,
			stderr: r.stderr,
			truncated: r.truncated === true,
			timedOut: r.timedOut === true,
		},
		args,
		{
			exitCode: r.timedOut ? null : r.exitCode,
			cut: r.truncated === true,
		},
		opts.partial === true,
	);
}

export async function isGitRepo(cwd: string): Promise<boolean> {
	const r = await git(["rev-parse", "--is-inside-work-tree"], cwd);
	return r.exitCode === 0 && r.stdout === "true";
}

/** Current HEAD commit SHA. */
export async function headSha(cwd: string): Promise<string> {
	return gitOk(["rev-parse", "HEAD"], cwd);
}
