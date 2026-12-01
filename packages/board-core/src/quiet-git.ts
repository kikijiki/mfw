/**
 * Asking git about a folder somebody else may have written: a board folder, or
 * a check root that is an agent's clone. A repository's own config names
 * programs git runs while it answers: a plain `ls-files` runs `core.fsmonitor`,
 * and one that claims a partial clone makes git fetch a missing object, which
 * runs the program that config names for the fetch. `QUIET_GIT` and
 * `quietGitEnv` turn those off. That is proved for the commands and settings
 * the tests name (`test/quiet-git.test.ts`, `scan-git.test.ts`), with one git
 * version: it is no sandbox, and a setting nobody listed could still run.
 */

/**
 * No transport and no lazy fetch, for any git mfw starts that has nothing to
 * talk to. In the environment, which wins over every config file: `none` is no
 * protocol, so none is allowed, a local path's `file` included. A call that
 * does talk replaces `GIT_ALLOW_PROTOCOL` with the one scheme it needs.
 */
export const NO_TRANSPORT_ENV = {
	GIT_NO_LAZY_FETCH: "1",
	GIT_ALLOW_PROTOCOL: "none",
} as const;

/**
 * For every git mfw starts. Ordinary files (a `HEAD` beside a `commondir`, or
 * beside `objects` and `refs`) make any folder a repository to git, and they
 * arrive in a clone or a merge with a config that names programs. With this,
 * git takes no such folder when it looks for its repository: it takes one
 * under a name `.git`, which git never tracks, or one it is handed by name. A
 * `.git` that a copy or an archive brought is not covered by it.
 */
export const NO_IMPLICIT_BARE = ["-c", "safe.bareRepository=explicit"] as const;

/** Before the command: settings of the repository's own that are overridden. */
export const QUIET_GIT = [
	...NO_IMPLICIT_BARE,
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.alternateRefsCommand=",
	"-c",
	"protocol.ext.allow=never",
	"--literal-pathspecs",
] as const;

/** Variables that would point git at another repository than the one asked about. */
export const REPOSITORY_REDIRECTS: readonly string[] = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_NAMESPACE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

/**
 * Whether git said something went wrong. It can end well all the same, with a
 * listing that lacks what it could not read, so an answer that decides
 * something is not taken where this is true.
 */
export const gitReportedError = (stderr: string): boolean =>
	/^(?:error|fatal):/m.test(stderr);

/**
 * This process's environment without them, with nothing written on the way and
 * nothing fetched.
 */
export function quietGitEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {
		...process.env,
		GIT_OPTIONAL_LOCKS: "0",
		...NO_TRANSPORT_ENV,
	};
	for (const name of REPOSITORY_REDIRECTS) delete env[name];
	return env;
}
