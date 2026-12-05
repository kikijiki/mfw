/**
 * Every place that takes a path from git's output, a pointer file or a
 * directory listing to decide what mfw audits takes it as bytes, through
 * `board-core/src/repository-path.ts`. A string reading of such bytes can name
 * another folder, which mfw then checks while git uses the real one.
 *
 * This reads the source: each file below may decode, follow or list only as
 * often as is listed here, with the reason each of those is not such a loose
 * reading. A new one fails until it goes through the boundary or is listed with
 * its reason. A file that starts to name git's repository or gitlink answers
 * must be listed too.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeOf, sourceFiles } from "./support/source-scan.ts";

/** What reads bytes as text, follows a link, or lists a folder. */
const LOOSE: Readonly<Record<string, RegExp>> = {
	realpath: /\brealpath(Sync)?\s*\(/g,
	readlink: /\breadlink(Sync)?\s*\(/g,
	"readlink as bytes": /\breadlink(Sync)?\s*\([^;]*?encoding: "buffer"/g,
	'"utf8"': /"utf-?8"/g,
	".toString(": /\.toString\(/g,
	"String(": /\bString\(/g,
	TextDecoder: /new TextDecoder\(/g,
	".text()": /\.text\(\)/g,
	".stdout": /\.stdout\b/g,
	readdir: /\breaddir(Sync)?\s*\(/g,
};

interface Audited {
	/** The paths it takes that decide an audit. */
	takes: string;
	uses: Readonly<Partial<Record<string, number>>>;
	why: string;
}

const AUDITED: Readonly<Record<string, Audited>> = {
	"board-core/repository-path.ts": {
		takes: "every one of them: this is the boundary",
		uses: { ".toString(": 1 },
		why: "bytes are taken as text only by the follower's strict decoder; the one text read is a round trip that finds half a character",
	},
	"board-core/link-walk.ts": {
		takes: "every link that is followed on an audit's behalf",
		uses: {
			readlink: 1,
			"readlink as bytes": 1,
			'"utf8"': 1,
			".toString(": 4,
			TextDecoder: 1,
		},
		why: "names are held byte for byte (latin1, one to one) and link targets read as bytes; the one strict decoder (it fails, and puts nothing in place of what is no text); a hex number for a message; `textOf` is asked only for names that passed a strict reading, or to show one",
	},
	"board-core/repository.ts": {
		takes: "git's answer: git directory, common directory, work tree",
		uses: {
			readlink: 1,
			"readlink as bytes": 1,
			".toString(": 2,
			".stdout": 2,
		},
		why: "stdout is handed on as bytes and judged by line; the text reads are git's stderr and its `true` or `false`; the link target is shown only",
	},
	"board-core/repository-pointer.ts": {
		takes: "a `.git` file, a worktree's record, `core.worktree`",
		uses: {
			readlink: 1,
			"readlink as bytes": 1,
			".toString(": 1,
			".stdout": 2,
		},
		why: "each goes through `pathText` as bytes; `alternates` lines are read byte for byte (latin1) since any of them refuses, and are only shown",
	},
	"board-core/repository-links.ts": {
		takes: "listings of a git directory and the links in it",
		uses: {
			readlink: 1,
			"readlink as bytes": 1,
			".toString(": 7,
			readdir: 6,
		},
		why: "folders are walked by their bytes: a string listing is used only where it read every name as it is, and the string forms are keys (latin1, one to one), the store names and a check that a path survives the round trip; a link goes through `exactText` and `follow`",
	},
	"board-core/board-folder.ts": {
		takes: "the links on the way to a board folder, and git's link entries",
		uses: {
			realpath: 2,
			readlink: 1,
			"readlink as bytes": 1,
			".text()": 1,
			".stdout": 1,
		},
		why: "`realpath` only where `follow` found nothing there, to say what is wrong; targets go through `pathText`; git's listing is compared as bytes; the text read is stderr",
	},
	"board/git.ts": {
		takes: "git's answer, for `--commit` and `--push`",
		uses: { '"utf8"': 1, "String(": 2, ".stdout": 1 },
		why: "the question is asked for bytes; the text reads are the person's own git commands and stderr",
	},
	"daemon/host-git/repository.ts": {
		takes: "git's answer, for the server",
		uses: {},
		why: "asks for the bytes and hands them on",
	},
	"daemon/host-git/repo-config.ts": {
		takes: "repositories recorded inside, and folders of a work tree",
		uses: { ".stdout": 1 },
		why: "recorded paths come from `gitlinks.ts` and listed folders as bytes, through `pathText`; the string read is of config key names",
	},
	"daemon/host-git/gitlinks.ts": {
		takes: "the gitlinks of the index and of `HEAD`",
		uses: { ".stdout": 1 },
		why: "each path goes through `exactText` as bytes; the string read is a tree id",
	},
	"daemon/host-git/submodules.ts": {
		takes: "the gitlinks of a base commit, and its `.gitmodules`",
		uses: { ".toString(": 3, "String(": 1 },
		why: "paths and lines go through `exactText`, but a `branch` line, which decides nothing, is read byte for byte (latin1); the string reads are a listing's mode and id, a random folder name and an error's message",
	},
	"daemon/host-git/runner.ts": {
		takes: "a host repository's `commondir` and `alternates`",
		uses: { ".toString(": 1, "String(": 2, ".stdout": 3 },
		why: "both files go through `pathText` as bytes; the string reads are whether a line is blank, numbers for limits and a command's output",
	},
	"daemon/host-git/landing.ts": {
		takes: "the project's common directory",
		uses: { ".stdout": 7 },
		why: "the directory is the audit's, followed by `realPath`; stdout there is of the merge's own commands",
	},
};

/** What names git's answers or gitlinks, which only an audited file may take. */
const TAKES_PATHS =
	/judgeRepository|REPOSITORY_QUESTION|judgePointer|borrowedPart|storeRefusal|linkedOut|walkLinks|namedCommonDir|commonDirText|gitlinksOf|160000|core\.worktree|gitdir: /;

/** Files that name one of those and take no path for an audit from it. */
const NO_AUDIT: Readonly<Record<string, string>> = {
	"board-core/checkout.ts":
		"tells another checkout of one repository, from records it reads through the pointer rule",
	"board-core/confined.ts":
		"follows the links below a guarded folder, taking a target only as strict text; no audit reads through it",
	"board-core/index.ts": "exports",
	"board-core/presence.ts":
		"asks only whether a way that failed with a file in it is one for every process",
	"board-core/refusal-text.ts": "mfw's own sentences",
	"daemon/commit-links.ts":
		"follows the links of a commit's tree, every name byte for byte, to say what a merge or an approval covers",
	"daemon/containment/dev-env-sources.ts":
		"names the mode of a submodule reached by a link of the commit; opens no repository by a path it reads",
	"daemon/containment/exec-pin.ts":
		"follows the paths a command names, to refuse those mfw cannot take; opens no repository by them",
	"daemon/containment/git-config-scan.ts": "a list of config key names",
	"daemon/desk-notices.ts": "words of a notice",
	"daemon/merge-gate.ts":
		"names the folders of a tree to protect, from a `commondir` blob read through `commonDirText`",
	"daemon/host-git/inspect.ts":
		"compares a run's returned tree with its base; opens no repository by a path it reads",
	"daemon/repo-view.ts":
		"lists worktrees for a viewer; git run in one is audited as the folder it is run in",
	"daemon/run-change.ts": "a mode, for showing a run's change",
	"daemon/run-workspace/clone-impl.ts":
		"a run's own clone, which the host made",
};

const PACKAGES = join(import.meta.dir, "..", "..");

const codeIn = (file: string): string => {
	const [pkg, ...rest] = file.split("/");
	return codeOf(
		readFileSync(join(PACKAGES, pkg as string, "src", ...rest), "utf8"),
	);
};

describe("paths that decide an audit", () => {
	test("are read no more loosely than listed, each with a reason", () => {
		const wrong: string[] = [];
		for (const [file, { uses }] of Object.entries(AUDITED)) {
			const code = codeIn(file);
			for (const [name, pattern] of Object.entries(LOOSE)) {
				const [is, may] = [code.match(pattern)?.length ?? 0, uses[name] ?? 0];
				if (is !== may) {
					wrong.push(`${file}: ${name} appears ${is} times, listed ${may}`);
				}
			}
		}
		expect(wrong).toEqual([]);
	});

	test("every link is read as bytes where an audit reads one", () => {
		for (const [file, { uses }] of Object.entries(AUDITED)) {
			expect([file, uses.readlink ?? 0]).toEqual([
				file,
				uses["readlink as bytes"] ?? 0,
			]);
		}
	});

	test("are taken only by a file listed here", () => {
		const files = [
			...sourceFiles(),
			// The board tool is not among the server's sources.
			["board/git.ts", codeIn("board/git.ts")] as [string, string],
		];
		const unlisted = files
			.filter(([, code]) => TAKES_PATHS.test(code))
			.map(([file]) => file)
			.filter((file) => !(file in AUDITED) && !(file in NO_AUDIT));
		expect(unlisted).toEqual([]);
	});

	test("the strict decoder fails on what is no text", () => {
		const code = codeIn("board-core/link-walk.ts");
		expect(code).toContain(
			'new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })',
		);
	});
});
