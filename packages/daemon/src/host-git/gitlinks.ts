/**
 * Where git may go from a repository into one inside its work tree. `status`, a
 * `diff` of the work tree, `add` and `commit` look into the repository at each
 * gitlink, and theirs in turn, and that repository's own config then says what
 * runs. Git takes those gitlinks from the index it uses, and from `HEAD` for a
 * commit of named paths. It went into no repository it had not recorded. Some
 * commands also go into one they have only just recorded, which is not read
 * here: the runner's lists (`git.ts`) say which do not (git 2.54.0 and 2.56.0).
 */
import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	exactText,
	type FoundRepository,
	gitReportedError,
	NO_TRANSPORT_ENV,
	oddPath,
	RefusedPathError,
	unlessAbsent,
	unlooked,
} from "@mfw/board-core";
import { runProc, runProcRecords } from "../proc.ts";
import { requireHostTool } from "../sandbox.ts";
import { HOST_GIT_OVERRIDES } from "./environment.ts";

/**
 * What a file was when read: a later read finding the same is the same file.
 * "absent" only where it is proven to be; throws where mfw cannot tell.
 */
export function stampOf(path: string): string {
	const st = unlessAbsent(path, () => lstatSync(path, { bigint: true }));
	return st === null
		? "absent"
		: `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}`;
}

type Gitlinks = { paths: string[] } | { refusal: RefusedPathError };

/** Why a gitlink of the repository at `root` is not used, and the way out. */
export const oddRecorded = (root: string, path: Uint8Array): RefusedPathError =>
	oddPath(Buffer.concat([Buffer.from(`${root}/`), path]), "git-recorded");

const MAX_ENTRIES = 5_000_000;
const MAX_ENTRY_BYTES = 64 * 1024;
const MAX_CACHED = 256;

const byIndex = new Map<string, { stamp: string; paths: string[] }>();
/** By tree id, which names its content for good. */
const byTree = new Map<string, string[]>();

const unlisted = (root: string, said: string): Gitlinks => ({
	refusal: new RefusedPathError("git-unlisted", "git-repository", {
		root,
		said: said.slice(0, 600),
	}),
});

/** The gitlinks a listing of entries names: `160000 <rest>\t<path>`. */
async function listed(
	args: string[],
	root: string,
	env: Record<string, string>,
): Promise<Gitlinks> {
	const paths: string[] = [];
	let odd: RefusedPathError | null = null;
	const r = await runProcRecords(
		[requireHostTool("git"), ...HOST_GIT_OVERRIDES, ...args],
		{
			cwd: root,
			env,
			maxRecords: MAX_ENTRIES,
			maxRecordBytes: MAX_ENTRY_BYTES,
		},
		(record, bytes) => {
			if (!record.startsWith("160000 ")) return;
			// The path as git holds it: one a string would read as another is
			// refused, never looked for under that other name.
			const path = bytes.subarray(bytes.indexOf(9) + 1);
			const text = exactText(path);
			if (text !== null) paths.push(text);
			else odd ??= oddRecorded(root, path);
		},
	);
	if (r.overflow) return unlisted(root, "the listing is past mfw's bound");
	if (r.exitCode !== 0 || gitReportedError(r.stderr)) {
		return unlisted(root, r.stderr.trim() || `git ended with ${r.exitCode}`);
	}
	return odd ? { refusal: odd } : { paths };
}

function keep<T>(cache: Map<string, T>, key: string, value: T): void {
	if (cache.size >= MAX_CACHED) cache.clear();
	cache.set(key, value);
}

/**
 * Every gitlink of the index a command run with `env` would use, and of `HEAD`.
 * `pinned` names the repository, where the command's own run names it.
 */
export async function gitlinksOf(
	repository: FoundRepository & { workTree: string },
	env: Record<string, string>,
): Promise<Gitlinks> {
	const root = repository.workTree;
	const named = env.GIT_DIR
		? []
		: [`--git-dir=${repository.gitDir}`, `--work-tree=${root}`];
	// Reading only: no transport, whatever the command's own call allows.
	const quiet = { ...env, ...NO_TRANSPORT_ENV, GIT_OPTIONAL_LOCKS: "0" };

	const index = env.GIT_INDEX_FILE ?? join(repository.gitDir, "index");
	// A relative one is read from the folder git runs in, which is not known
	// here: looked for anywhere else, it would show no gitlinks.
	if (!isAbsolute(index)) {
		return unlisted(root, "GIT_INDEX_FILE is not an absolute path");
	}
	let stamp: string;
	try {
		stamp = stampOf(index);
	} catch (e) {
		return { refusal: unlooked(index, e) };
	}
	let staged = byIndex.get(index);
	if (staged?.stamp !== stamp) {
		const read: Gitlinks =
			stamp === "absent"
				? { paths: [] }
				: await listed([...named, "ls-files", "--stage", "-z"], root, quiet);
		if ("refusal" in read) return read;
		staged = { stamp, paths: read.paths };
		// A file that changed during the read is read again next time.
		if (stampOf(index) === stamp) keep(byIndex, index, staged);
	}

	const asked = await runProc(
		[
			requireHostTool("git"),
			...HOST_GIT_OVERRIDES,
			...named,
			"rev-parse",
			"-q",
			"--verify",
			"HEAD^{tree}",
		],
		{ cwd: root, env: quiet },
	);
	const tree = asked.stdout.trim();
	// Quietly nothing: a branch with no commit yet.
	if (asked.exitCode === 1 && !asked.stderr.trim()) {
		return { paths: staged.paths };
	}
	if (asked.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) {
		return unlisted(root, asked.stderr.trim() || "HEAD cannot be read");
	}
	let committed = byTree.get(tree);
	if (!committed) {
		const read = await listed(
			[...named, "ls-tree", "-r", "-z", "--full-tree", tree],
			root,
			quiet,
		);
		if ("refusal" in read) return read;
		committed = read.paths;
		keep(byTree, tree, committed);
	}
	return { paths: [...new Set([...staged.paths, ...committed])] };
}
