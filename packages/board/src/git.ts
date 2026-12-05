import { execFile } from "node:child_process";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import {
	type FoundRepository,
	judgeRepository,
	NO_IMPLICIT_BARE,
	QUIET_GIT,
	quietGitEnv,
	REPOSITORY_QUESTION,
	REPOSITORY_REDIRECTS,
	RefusedPathError,
	storeRefusal,
} from "@mfw/board-core";

const execFileP = promisify(execFile);

/** A failed git invocation; `stderr` is git's own message, verbatim. */
export class GitError extends Error {
	constructor(
		readonly args: readonly string[],
		readonly stderr: string,
		readonly code: number | string | undefined,
	) {
		super(`git ${args.join(" ")} failed: ${stderr || `exit ${code}`}`);
		this.name = "GitError";
	}
}

/** git's message when another process holds `.git/index.lock` (or any ref lock). */
const LOCK_HELD_RE = /\.lock'?: File exists|Unable to create '[^']*\.lock'/;
const LOCK_RETRIES = 6;

export interface GitOptions {
	/** Backoff wait between lock retries; tests inject one to drive the clock. */
	sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
	new Promise((r) => setTimeout(r, ms));

/**
 * The person's own environment, for the git they asked for, without the
 * variables that point git at another repository than the folder's: a hook of
 * theirs sets them for its own.
 */
function ownEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const name of REPOSITORY_REDIRECTS) delete env[name];
	return env;
}

/**
 * Run `git <args>` in `cwd`; returns trimmed stdout, throws `GitError`. A held
 * `.lock` file (another git process, an editor integration) is transient, so
 * those failures are retried with a short backoff before giving up.
 *
 * This is the person's own git, for the `--commit` and `--push` they ask for:
 * their config applies, their hooks run, and a hook may fetch. So it is not
 * made quiet, and what their config and their repository's own config name can
 * run here. It takes no folder that ordinary files make a repository
 * (`NO_IMPLICIT_BARE`). `commitTarget` says which folders it may be run in.
 */
export async function git(
	args: string[],
	cwd: string,
	opts: GitOptions = {},
): Promise<string> {
	const sleep = opts.sleep ?? defaultSleep;
	for (let attempt = 0; ; attempt++) {
		try {
			const { stdout } = await execFileP(
				"git",
				[...NO_IMPLICIT_BARE, ...args],
				{ cwd, encoding: "utf8", env: ownEnv() },
			);
			return stdout.trim();
		} catch (e) {
			const err = e as { stderr?: string; code?: number | string };
			const stderr = (err.stderr ?? "").trim();
			if (attempt < LOCK_RETRIES && LOCK_HELD_RE.test(stderr)) {
				await sleep(100 * 2 ** attempt);
				continue;
			}
			throw new GitError(args, stderr, err.code);
		}
	}
}

/**
 * The repository git would take in `dir`, asked so that nothing runs. Null in
 * none, or without git; throws why mfw will not use the one it would take.
 */
async function repositoryOf(dir: string): Promise<FoundRepository | null> {
	const answer = await execFileP(
		"git",
		[...QUIET_GIT, ...REPOSITORY_QUESTION],
		{ cwd: dir, encoding: "buffer", env: quietGitEnv() as NodeJS.ProcessEnv },
	).then(
		({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr: String(stderr) }),
		(e: { code?: number | string; stdout?: Buffer; stderr?: Buffer }) =>
			e.code === "ENOENT"
				? null
				: {
						exitCode: typeof e.code === "number" ? e.code : null,
						stdout: e.stdout ?? Buffer.alloc(0),
						stderr: String(e.stderr ?? ""),
					},
	);
	if (!answer) return null;
	const found = judgeRepository(dir, answer);
	if ("refusal" in found) throw found.refusal;
	return found.repository;
}

/** Whether `dir` is inside a git work tree (false also when git is missing). */
export async function isInsideWorkTree(dir: string): Promise<boolean> {
	return repositoryOf(dir).then(
		(repository) => repository?.workTree != null,
		() => false,
	);
}

/**
 * Whether a file in `folder` can be committed: false where the folder is in no
 * work tree. Throws a `RefusedPathError` where the repository git would take
 * there is not the one the board at `boardRoot` is in (a submodule of that one
 * is its own), or is one mfw will not use, also for a link in its large-file or
 * annex store.
 */
export async function commitTarget(
	folder: string,
	boardRoot: string,
): Promise<boolean> {
	const there = await repositoryOf(folder);
	if (!there?.workTree) return false;
	const board = await repositoryOf(boardRoot);
	// Git keeps a submodule's directory in `modules/` of the repository's, or in
	// a linked worktree of that worktree's own part of it.
	const submodule = [board?.gitDir, board?.commonDir].some(
		(dir) => dir && there.gitDir.startsWith(join(dir, "modules") + sep),
	);
	if (there.gitDir !== board?.gitDir && !submodule) {
		throw new RefusedPathError("git-not-the-boards", "git-nested", {
			path: there.workTree,
			root: boardRoot,
		});
	}
	// Your own large-file filter stores below `lfs` as the file is added.
	const store = await storeRefusal(there.gitDir, there.commonDir);
	if (store) throw store;
	return true;
}

/** `<prefix>: <id>: <text or verb, first 60 chars>` (whitespace collapsed). */
export function commitMessage(
	prefix: string,
	id: string,
	verb: string,
	text?: string,
): string {
	const summary = (text ?? verb).replace(/\s+/g, " ").trim().slice(0, 60);
	return `${prefix}: ${id}: ${summary}`;
}

/** Whether what is staged of `file` differs from what `HEAD` has. */
async function stagedChange(file: string, cwd: string): Promise<boolean> {
	const compare = ["diff", "--cached", "--quiet", "--no-ext-diff"];
	return git([...compare, "--no-textconv", "--", file], cwd).then(
		() => false,
		(e) => {
			if (e instanceof GitError && e.code === 1) return true;
			throw e;
		},
	);
}

/**
 * Commit ONLY `file` (pathspec-limited, so other staged or unstaged changes in
 * the same checkout stay out), with `cwd` = the file's directory. False, with
 * no commit made, where git has no change to it.
 *
 * Git says there is nothing to commit with a `status`, which goes into the
 * repositories inside this one and runs what their config and hooks name. So it
 * is not asked to commit where nothing changed, and with `--allow-empty` it
 * does not come to say so.
 */
export async function commitFile(
	file: string,
	message: string,
	cwd: string,
): Promise<boolean> {
	await git(["add", "--", file], cwd);
	if (!(await stagedChange(file, cwd))) return false;
	await git(["commit", "--allow-empty", "-m", message, "--", file], cwd);
	return true;
}

const NO_SUBMODULE_PUSH =
	"mfw-board pushes no submodule, since that runs what the submodule's own config and hooks name. Push it with your own git in its folder, then run `git push` here.";

/**
 * What the person's settings ask of a push about submodules, read as git does:
 * of the two settings, the one read last holds.
 */
async function submodulesAsked(cwd: string): Promise<"none" | "some" | "only"> {
	const names = "^(push\\.recursesubmodules|submodule\\.recurse)$";
	const listed = await git(["config", "-z", "--get-regexp", names], cwd).catch(
		(e) => {
			// Neither is set.
			if (e instanceof GitError && e.code === 1) return "";
			throw e;
		},
	);
	const last = listed.split("\0").filter(Boolean).at(-1);
	if (last === undefined) return "none";
	// `key\nvalue`; a key written with no value is a yes.
	const at = last.indexOf("\n");
	const value = at < 0 ? "true" : last.slice(at + 1).toLowerCase();
	if (["", "no", "false", "off", "0"].includes(value)) return "none";
	return value === "only" ? "only" : "some";
}

/**
 * `git push`, pushing no submodule: a push of one runs what its own config and
 * hooks name, which a copy of the folder can bring. Where the person's settings
 * would have submodules pushed, git only checks that they are, which runs
 * nothing there. Where they would have nothing else pushed, nothing is.
 */
export async function push(cwd: string): Promise<void> {
	const asked = await submodulesAsked(cwd);
	if (asked === "only") {
		throw new Error(
			`nothing was pushed: your setting push.recurseSubmodules=only has git push only submodules, and ${NO_SUBMODULE_PUSH}`,
		);
	}
	const submodules = asked === "some" ? "check" : "no";
	await git(["push", `--recurse-submodules=${submodules}`], cwd).catch((e) => {
		if (asked !== "some" || !(e instanceof GitError)) throw e;
		throw new GitError(e.args, `${e.stderr}\n${NO_SUBMODULE_PUSH}`, e.code);
	});
}
