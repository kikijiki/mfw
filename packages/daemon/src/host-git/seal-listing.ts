/**
 * What both host git runners do to an answer that must not be believed. A
 * leaf module: `git.ts` and `host-git/runner.ts` each import it.
 */

/**
 * Where the git subcommand is in `args`, past global options and `-c`/`-C`
 * values: their number where there is none.
 */
export function subcommandAt(args: readonly string[]): number {
	for (let i = 0; i < args.length; i++) {
		const a = args[i] as string;
		if (a === "-c" || a === "-C") i++;
		else if (!a.startsWith("-")) return i;
	}
	return args.length;
}

/** The git subcommand in `args`. */
function subcommand(args: readonly string[]): string | undefined {
	return args[subcommandAt(args)];
}

/** Subcommands that compare trees, and so can leave a submodule out. */
const COMPARES: ReadonlySet<string> = new Set([
	"diff",
	"diff-index",
	"diff-tree",
	"log",
	"show",
]);

/**
 * `args` as both runners pass them to git. A checked-out `.gitmodules` may say
 * `ignore = all`, and every diff, the plumbing's too, then leaves a moved
 * submodule out: an empty answer where there is a change. No config setting
 * overrides it; this flag does.
 */
export function seeSubmodules(args: readonly string[]): string[] {
	const at = subcommandAt(args);
	if (!COMPARES.has(args[at] ?? "")) return [...args];
	return [
		...args.slice(0, at + 1),
		"--ignore-submodules=none",
		...args.slice(at + 1),
	];
}

/**
 * Subcommands whose output is a listing, a diff or an object's bytes. Nothing,
 * or part of it, is a believable answer from any of them, so a failure or a cut
 * must never look like one.
 */
const LISTINGS: ReadonlySet<string> = new Set([
	"cat-file",
	"diff",
	"diff-index",
	"diff-tree",
	"for-each-ref",
	"log",
	"ls-files",
	"ls-tree",
	"rev-list",
	"show",
	"status",
]);

/** `stdout` was read from a listing that failed or was cut. */
class UnreadableGitOutputError extends Error {
	constructor(command: string, why: string) {
		super(
			`the output of git ${command} could not be read: ${why.slice(0, 300)}`,
		);
		this.name = "UnreadableGitOutputError";
	}
}

/**
 * Take the output away from a listing result that must not be believed: reading
 * `stdout` throws. The exit code, `stderr` and every flag stay as they were, so
 * a caller that checks them first behaves as before, and one that does not
 * fails instead of carrying on with nothing.
 */
export function sealListing<T extends { stdout: string; stderr: string }>(
	result: T,
	args: readonly string[],
	run: { exitCode: number | null; cut: boolean },
	partial: boolean,
): T {
	const command = subcommand(args) ?? "";
	if (!LISTINGS.has(command)) return result;
	// These two say "there is a difference" with exit 1.
	const asks = args.includes("--quiet") || args.includes("--exit-code");
	const failed =
		run.exitCode !== 0 &&
		!(command.startsWith("diff") && asks && run.exitCode === 1);
	if (!failed && !(run.cut && !partial)) return result;
	const why = failed
		? `exit ${run.exitCode ?? "signal"}: ${result.stderr.trim()}`
		: "it was cut at the output cap";
	return Object.defineProperty(result, "stdout", {
		enumerable: true,
		get(): string {
			throw new UnreadableGitOutputError(command, why);
		},
	});
}
