import type { Standing, Withdrawal } from "./claims-approval-validity.ts";
import { git, gitComplete } from "./git.ts";
import { quarantineRef } from "./host-git/fetch.ts";

/**
 * What only the repository can say about an approval that the database still
 * holds good: that the work under review is still the approved commit, and that
 * landed work has not been taken out again. There is no revert operation in the
 * host, so a revert is read from git: the landed commit is gone from the target
 * branch, a later commit says it reverts it (`git revert`'s own message), or
 * every file the merge changed is back to what it was before. A partial or
 * reworded revert that leaves one of those files different is not seen.
 *
 * Anything git cannot answer counts as withdrawn.
 */
export async function repoWithdrawal(
	root: string | null,
	s: Standing,
): Promise<Withdrawal | null> {
	const { commit, runId } = s.record;
	const resolve = async (ref: string) => {
		const r = await git(
			["rev-parse", "--verify", "-q", `${ref}^{commit}`],
			root as string,
		);
		return r.exitCode === 0 ? r.stdout.trim() : null;
	};
	if (!s.landed) {
		// Without a repository the queue's own pin is all there is, and it held.
		if (!root) return null;
		const tip =
			(await resolve(quarantineRef(runId))) ?? (await resolve(s.job.branch));
		// Work that cannot be found has not been shown to be the approved commit.
		if (tip === null) return "unchecked";
		return tip !== commit ? "tip_moved" : null;
	}
	// Landed work can have been reverted, and only the repository knows.
	if (!root) return "unchecked";
	const { sha, target } = s.landed;
	const tip = await resolve(`refs/heads/${target}`);
	if (!tip) return "unchecked";
	const contains = async (ancestor: string, of: string) =>
		(await git(["merge-base", "--is-ancestor", ancestor, of], root))
			.exitCode === 0;
	if (!(await contains(sha, tip))) return "reverted";
	if (!(await contains(commit, sha))) return "other_commit";
	const said = await git(
		[
			"log",
			"--format=%H",
			"--fixed-strings",
			`--grep=This reverts commit ${sha}`,
			`--grep=This reverts commit ${commit}`,
			`${sha}..${tip}`,
		],
		root,
	);
	if (said.exitCode !== 0) return "unchecked";
	if (said.stdout.trim() !== "") return "reverted";
	// The whole list or none: a cut one would compare only some of the files.
	const changed = await gitComplete(
		[
			"diff",
			"--name-only",
			"-z",
			"--no-renames",
			"--no-ext-diff",
			`${sha}^1`,
			sha,
		],
		root,
	).catch(() => null);
	if (changed === null) return "unchecked";
	const paths = changed.split("\0").filter(Boolean);
	if (paths.length === 0) return null;
	const same = await git(
		[
			"--literal-pathspecs",
			"diff",
			"--quiet",
			"--no-renames",
			"--no-ext-diff",
			"--no-textconv",
			`${sha}^1`,
			tip,
			"--",
			...paths,
		],
		root,
	);
	if (same.exitCode === 0) return "reverted";
	return same.exitCode === 1 ? null : "unchecked";
}
