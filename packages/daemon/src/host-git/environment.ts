/**
 * The `-c` settings and the environment of host git in a repository the daemon
 * did not create.
 */
import {
	NO_IMPLICIT_BARE,
	NO_TRANSPORT_ENV,
	REPOSITORY_REDIRECTS,
} from "@mfw/board-core";

export const HOST_GIT_OVERRIDES: readonly string[] = [
	...NO_IMPLICIT_BARE,
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.alternateRefsCommand=",
	"-c",
	"protocol.ext.allow=never",
	// A setting of the owner's own would else take `show`, `log -p` and a diff
	// of two commits into a submodule, to describe what changed in it: commands
	// the runner otherwise starts without looking inside (`git.ts`).
	"-c",
	"diff.submodule=short",
	// Settings of the owner's own that take git into a repository a command
	// has only just recorded, after the audit has looked: an autostash puts the
	// changes back and reports with a `status`, and recursion brings the work
	// tree inside up to date.
	"-c",
	"merge.autoStash=false",
	"-c",
	"rebase.autoStash=false",
	"-c",
	"submodule.recurse=false",
];

/**
 * The runner's environment: nothing it runs talks to a remote or fetches, and
 * nothing the server itself was started with points git at another repository.
 * `extra` is the caller's own word.
 */
export function hostGitEnv(
	extra?: Record<string, string>,
): Record<string, string> {
	const own = { ...(process.env as Record<string, string>) };
	for (const name of REPOSITORY_REDIRECTS) delete own[name];
	return {
		...own,
		GIT_NO_REPLACE_OBJECTS: "1",
		...NO_TRANSPORT_ENV,
		...extra,
	};
}
