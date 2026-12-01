/**
 * Ordinary files that make a folder a repository to git. A clone, a pull or a
 * merged run can bring every one of them: none is named `.git`. The config
 * among them names a program, which only writes a marker file.
 */

/**
 * Files that go into the folder `at`, which then is a repository whose config
 * runs `program` as a filter over every file git stages there.
 */
export function lookalikeFiles(
	at: string,
	program: string,
): Record<string, string> {
	const under = (name: string) => (at ? `${at}/${name}` : name);
	return {
		[under("HEAD")]: "ref: refs/heads/main\n",
		[under("commondir")]: "gitdata\n",
		[under("config.worktree")]: "[core]\n\tbare = false\n\tworktree = .\n",
		[under("gitdata/config")]:
			`[core]\n\trepositoryformatversion = 0\n[extensions]\n\tworktreeConfig = true\n[filter "x"]\n\tclean = ${program}\n`,
		[under("gitdata/info/attributes")]: "* filter=x\n",
		[under("gitdata/objects/info/keep")]: "",
		[under("gitdata/refs/heads/keep")]: "",
	};
}
