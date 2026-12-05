/**
 * What the owner reads before approving an environment (`mfw env allow`, the
 * card). File hashes alone do not say what runs: `flake.nix` imports
 * `nix/devshell.nix`, an `.envrc` sources a script. So the plan shows:
 *
 * - after an earlier approval: `git diff --stat` of the whole tree since that
 *   commit, and the diffs of the environment's files inline;
 * - for a first approval: the environment's files, plus every `*.nix`,
 *   `.config/mise/**` and `.envrc*` file in the tree, and every tracked path a
 *   root environment file names (a sourced script, an imported module).
 *
 * Read from the primary's objects with host git; nothing is evaluated.
 */

import { quoted, textOf } from "@mfw/board-core";
import {
	canBeNamed,
	heldBytes,
	linkOnTheWay,
	sandboxFollower,
	treeOf,
} from "../commit-links.ts";
import { gitComplete } from "../git.ts";
import { DEV_ENV_WORKSPACE } from "./dev-env-rules.ts";
import {
	ENV_FILE_PATHS,
	EnvSourceError,
	readCommitBlob,
} from "./dev-env-sources.ts";

const MAX_STAT_BYTES = 16 * 1024;
const MAX_DIFF_BYTES = 64 * 1024;
const MAX_LISTED = 400;

export interface ApprovalPlan {
	commit: string;
	/** The approved commit the diff is from, or null for a first approval. */
	previous: string | null;
	/** `git diff --stat previous..commit` of the whole tree, capped. */
	stat: string | null;
	/** The environment files' diff since `previous`, capped. */
	diff: string | null;
	/** First approval: the files that shape the environment beyond the root ones. */
	referenced: string[];
	truncated: boolean;
}

/** Whether a tracked path is one the environment could read, wherever it is. */
export function isEnvShapedPath(path: string): boolean {
	const base = path.split("/").at(-1) ?? "";
	return (
		path.endsWith(".nix") ||
		path.startsWith(".config/mise/") ||
		base.startsWith(".envrc") ||
		ENV_FILE_PATHS.includes(path)
	);
}

const cap = (text: string, max: number): { text: string; cut: boolean } =>
	text.length > max
		? { text: `${text.slice(0, max)}\n[… cut at ${max} bytes]`, cut: true }
		: { text, cut: false };

/** Without the slashes at its end, in one pass however many there are. */
function trimmed(word: string): string {
	let end = word.length;
	while (end > 0 && word[end - 1] === "/") end--;
	return word.slice(0, end);
}

/** The words of environment files that may name a path. */
const wordsOf = (texts: readonly string[]): string[] =>
	texts.flatMap((t) =>
		t
			.split(/[\s"'`=(){}[\];,:<>|&$]+/)
			.map((raw) => trimmed(raw.replace(/^\.\//, "")))
			.filter((word) => word !== ""),
	);

/** Time slice in ms before yielding back to the event loop. */
const SLICE_MS = 8;
const turn = () => new Promise<void>((done) => setImmediate(done));

/** The environment files name a path that may lead back and cannot be followed. */
function mayReturn(word: string, link: string | null): EnvSourceError {
	const by = link === null ? "" : `, through the link ${quoted(link, 120)}`;
	return new EnvSourceError(
		`the project's environment files name ${quoted(word, 120)}${by}, which mfw cannot follow: it leaves the repository's tree and may come back into it (a ".." after leaving, or through /proc or /dev/fd), so no approval could cover what is read there`,
		'name the file by a path from the repository\'s folder that stays in it (no ".." after leaving, nothing through /proc or /dev/fd), or replace the link, and commit that',
	);
}

/** Tracked paths a root environment file names: words that are paths in the tree. */
export function namedPaths(
	texts: readonly string[],
	tracked: ReadonlySet<string>,
): string[] {
	return [...new Set(wordsOf(texts).filter((w) => tracked.has(w)))].sort();
}

/**
 * `namedPaths`, and the tracked files those words lead to (normalized and
 * followed through links of the commit, as in the sandbox that evaluates it).
 * Never skipped when a commit has no symlinks: words like `/work/real/x.sh` or
 * `./real/./x.sh` still normalize to tracked paths. Refused where a word may
 * lead back into the tree by a way that cannot be told.
 */
async function pathsReached(
	root: string,
	commit: string,
	texts: readonly string[],
	tracked: ReadonlyMap<string, string>,
): Promise<string[]> {
	const out = new Set(namedPaths(texts, new Set(tracked.keys())));
	const words = [...new Set(wordsOf(texts))].filter(
		(word) => word.includes("/") || tracked.has(word),
	);
	if (words.length === 0) return [...out].sort();
	const tree = await treeOf(root, commit);
	const reach = sandboxFollower(root, tree, DEV_ENV_WORKSPACE);
	let slice = performance.now();
	for (const word of words) {
		if (performance.now() - slice >= SLICE_MS) {
			await turn();
			slice = performance.now();
		}
		const held = heldBytes(word);
		if (!canBeNamed(held)) continue;
		const to = await reach(held);
		if (typeof to === "object") {
			const path = to.there && to.at ? textOf(to.at) : "";
			if (tracked.has(path)) out.add(path);
			continue;
		}
		const link = linkOnTheWay(tree, held, DEV_ENV_WORKSPACE);
		if (to === "may-return") {
			throw mayReturn(word, link === null ? null : textOf(link));
		}
		// Where it leads cannot be told: the link on the way is protected,
		// which the merge gate then cannot follow either.
		if (link !== null) out.add(textOf(link));
	}
	return [...out].sort();
}

const read = new Map<string, Promise<string[]>>();
const KEPT_READINGS = 32;

/**
 * Tracked paths the root environment files at `commit` name: a sourced script,
 * an imported module. Asked at every dispatch of the commit an approval names,
 * and a commit never changes, so each is read once.
 */
export function rootNamedPaths(
	root: string,
	commit: string,
): Promise<string[]> {
	const key = `${root}\0${commit}`;
	let found = read.get(key);
	if (!found) {
		if (read.size >= KEPT_READINGS) read.clear();
		found = readNamedPaths(root, commit);
		read.set(key, found);
		// A refusal or a failure is asked again: what stood in the way may be gone.
		found.catch(() => read.delete(key));
	}
	return found;
}

async function readNamedPaths(root: string, commit: string): Promise<string[]> {
	const listing = await gitComplete(
		["ls-tree", "-r", "-z", "--full-tree", commit],
		root,
	);
	const tracked = new Map<string, string>();
	for (const rec of listing.split("\0")) {
		const tab = rec.indexOf("\t");
		if (tab < 0) continue;
		const [, type, oid] = rec.slice(0, tab).split(" ");
		if (type === "blob" && oid) tracked.set(rec.slice(tab + 1), oid);
	}
	const texts: string[] = [];
	for (const p of ENV_FILE_PATHS) {
		const oid = tracked.get(p);
		if (oid) texts.push((await readCommitBlob(root, oid)).toString("utf8"));
	}
	return (await pathsReached(root, commit, texts, tracked)).filter(
		(p) => !ENV_FILE_PATHS.includes(p),
	);
}

export async function approvalPlan(
	root: string,
	commit: string,
	previous: string | null,
): Promise<ApprovalPlan> {
	if (previous && previous !== commit) {
		const stat = cap(
			await gitComplete(
				["diff", "--stat=200", "--no-renames", previous, commit, "--"],
				root,
			),
			MAX_STAT_BYTES,
		);
		const names = (
			await gitComplete(
				["diff", "--name-only", "--no-renames", previous, commit, "--"],
				root,
			)
		)
			.split("\n")
			.filter((p) => p && isEnvShapedPath(p));
		const diff =
			names.length > 0
				? cap(
						await gitComplete(
							[
								"diff",
								"--no-renames",
								"--no-ext-diff",
								"--no-textconv",
								previous,
								commit,
								"--",
								...names,
							],
							root,
						),
						MAX_DIFF_BYTES,
					)
				: { text: "", cut: false };
		return {
			commit,
			previous,
			stat: stat.text,
			diff: diff.text,
			referenced: [],
			truncated: stat.cut || diff.cut,
		};
	}
	const listing = await gitComplete(
		["ls-tree", "-r", "-z", "--full-tree", commit],
		root,
	);
	const tracked = new Map<string, string>();
	for (const rec of listing.split("\0")) {
		const tab = rec.indexOf("\t");
		if (tab < 0) continue;
		const [, type, oid] = rec.slice(0, tab).split(" ");
		if (type === "blob" && oid) tracked.set(rec.slice(tab + 1), oid);
	}
	const rootTexts: string[] = [];
	for (const p of ENV_FILE_PATHS) {
		const oid = tracked.get(p);
		if (oid) rootTexts.push((await readCommitBlob(root, oid)).toString("utf8"));
	}
	const all = new Set([
		...[...tracked.keys()].filter(isEnvShapedPath),
		...(await pathsReached(root, commit, rootTexts, tracked)),
	]);
	const referenced = [...all].sort();
	return {
		commit,
		previous: null,
		stat: null,
		diff: null,
		referenced: referenced.slice(0, MAX_LISTED),
		truncated: referenced.length > MAX_LISTED,
	};
}

/** The plan as lines for the CLI and the card. */
export function planLines(plan: ApprovalPlan): string[] {
	if (plan.previous) {
		return [
			`changes since the approved commit ${plan.previous.slice(0, 12)} (whole tree):`,
			...(plan.stat
				? plan.stat.split("\n").map((l) => `  ${l}`)
				: ["  (none)"]),
			...(plan.diff
				? [
						"the environment files' changes:",
						...plan.diff.split("\n").map((l) => `  ${l}`),
					]
				: ["the environment files did not change"]),
		];
	}
	return [
		"files that shape this environment (read them before approving):",
		...plan.referenced.map((p) => `  ${p}`),
		...(plan.truncated ? ["  [… more not listed]"] : []),
	];
}
