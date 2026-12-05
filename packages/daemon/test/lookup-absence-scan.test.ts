/**
 * Where mfw audits and follows, "nothing there" is only what is proven: the
 * error that means an entry does not exist (`board-core/src/presence.ts`).
 * Anything else a lookup fails with leaves open what git, which reaches places
 * by shorter ways, would find. A nested repository behind a very long link was
 * once passed over as missing, and git ran its filter.
 *
 * This reads the source. Each file below may catch, name an error code, ask
 * whether an error is an absence or follow with `realPath` (whose null covers
 * more than absence) only as often as is listed here, with what each is for. A
 * new one fails until it keeps the rule and is listed. A file that starts to
 * look things up in one of these folders must be listed too. It reads text: a
 * lookup under another name is not seen.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { codeOf } from "./support/source-scan.ts";

/** What can turn a failed lookup into "fine", or answers no to every failure. */
const WATCHED: Readonly<Record<string, RegExp>> = {
	"existsSync or access": /\bexistsSync\s*\(|\baccess(Sync)?\s*\(/g,
	throwIfNoEntry: /\bthrowIfNoEntry\b/g,
	catch: /\bcatch\b/g,
	"an error code": /["'](ENOENT|ENOTDIR|ELOOP|ENAMETOOLONG|EACCES|EPERM)["']/g,
	"asks for absence":
		/\b(isAbsence|unlessAbsent|unlessAbsentLater)\b(?=\s*[(<])/g,
	realPath: /\brealPath\s*\(/g,
};

interface Held {
	uses: Readonly<Partial<Record<string, number>>>;
	why: string;
}

const HELD: Readonly<Record<string, Held>> = {
	"board-core/presence.ts": {
		uses: {
			throwIfNoEntry: 2,
			catch: 4,
			"an error code": 2,
			"asks for absence": 6,
		},
		why: "the one rule: the two codes that can prove absence, the second only where the walk shows the way is one for every process; a walk that fails proves nothing; of the catches, two pass only a proof and one answers that something may be there",
	},
	"board-core/link-walk.ts": {
		uses: { throwIfNoEntry: 1, catch: 1 },
		why: "the walk itself, which `presence.ts` asks: a name that is missing, and every other failure thrown to `follow`; the catch is the strict decoder's, of what is no text",
	},
	"board-core/repository-path.ts": {
		uses: { catch: 4, realPath: 1 },
		why: "the strict decoder's null (what is no text, which is refused); the three that make a refusal of what was thrown, or say more about one",
	},
	"board-core/repository-pointer.ts": {
		uses: { catch: 1, "asks for absence": 1, realPath: 11 },
		why: "`initRefusal` returns what was thrown as a refusal; a small file gone between two looks is absent; a null of `realPath` is refused or never equal everywhere here, and where nothing would let something pass `whereThere` is asked",
	},
	"board-core/repository.ts": {
		uses: { catch: 2, "an error code": 1, realPath: 2 },
		why: "both catches make or pass on a refusal; the code is a spawn that found no git or no folder; each `realPath` keeps git's own spelling, which is then judged",
	},
	"board-core/repository-links.ts": {
		uses: { catch: 7, "an error code": 2, throwIfNoEntry: 3 },
		why: "each catch makes a refusal; the codes are a listed folder gone or turned into a file, passed over only once its own entry shows that; the three plain lookups are of names a listing just gave, where a file above is refused",
	},
	"board-core/board-folder.ts": {
		uses: { catch: 2, "asks for absence": 1, realPath: 2 },
		why: "git that cannot say counts as unknown, which refuses; a lookup that fails is refused; a null of `realPath` goes to the native one, which throws",
	},
	"board-core/checkout.ts": {
		uses: { catch: 2, "an error code": 1, realPath: 3 },
		why: "a record that cannot be read, or leads nowhere, is no checkout; a folder the owner named that cannot be resolved keeps its own spelling, which is then only equal to itself",
	},
	"board-core/checks.ts": {
		uses: { catch: 7 },
		why: "a root the board declares that is refused is kept and thrown unless `--root` or a record stands in for it; the rest are of checks, tables and files read through the guard, each reported",
	},
	"board-core/confined.ts": {
		uses: {
			catch: 26,
			"an error code": 13,
			realPath: 2,
		},
		why: "walks by held folders, following a link only as `ledBy` says it leads, which refuses a walk that fails: a code is a race, a link or a folder to be made, each followed up by looking or refused, or what a program gets past a missing name or a file; a name that is missing, or a file in the way, reads as nothing",
	},
	"daemon/host-git/paths.ts": {
		uses: { catch: 1, "asks for absence": 1 },
		why: "only a missing name is spelled out below its nearest folder; the rest is refused",
	},
	"daemon/host-git/repository.ts": {
		uses: { catch: 1 },
		why: "a folder that cannot be looked at is a refusal",
	},
	"daemon/host-git/repo-config.ts": {
		uses: { catch: 4, realPath: 2 },
		why: "refusals passed on; a config that cannot be looked at is unreadable, never empty; a null of `realPath` for a repository inside is refused",
	},
	"daemon/host-git/gitlinks.ts": {
		uses: { catch: 1, "asks for absence": 1 },
		why: "an index is absent only where proven; otherwise a refusal",
	},
	"daemon/host-git/runner.ts": {
		uses: { catch: 2, "asks for absence": 1 },
		why: "both catches make the runner's own refusal; a small file is absent only where proven",
	},
	"daemon/host-git/landing.ts": {
		uses: { catch: 1, realPath: 2 },
		why: "the catch is of a merge that is put back; both nulls are refused",
	},
	"daemon/host-git/fetch.ts": {
		uses: { catch: 7 },
		why: "of a bundle's import in mfw's own scratch folders: each fails the import",
	},
	"daemon/project-boundaries.ts": {
		uses: {},
		why: "throws whatever its lookups throw",
	},
	"daemon/commit-links.ts": {
		uses: { catch: 1 },
		why: "the catch reads a link's target that was not read yet; any other failure leaves the path unfollowed, which the gate holds and an environment refuses",
	},
	"daemon/merge-gate.ts": {
		uses: { catch: 4, realPath: 1 },
		why: "changes that cannot be listed are put to nobody, a manifest that cannot be read counts as changed, and a `commondir` path mfw does not use holds every file, as does a tree with more links than are followed; a project root that leads nowhere keeps its own spelling",
	},
	"daemon/containment/exec-pin.ts": {
		uses: { catch: 15, "an error code": 2, "asks for absence": 1 },
		why: "a look that fails passes only through `provenAbsent`: a proof, or a name longer than any folder holds; every other catch refuses the pin or passes a refusal on; the codes are that name and a link met on opening",
	},
	"daemon/containment/dev-env-sources.ts": {
		uses: { catch: 2 },
		why: "of git failing, each worded as why the environment cannot be read",
	},
	"daemon/workspace.ts": {
		uses: { catch: 8, "asks for absence": 1, realPath: 2 },
		why: "a path is called missing only on proof, and any other failure of it is said as a refusal; the rest are of a run's folder that is gone, an entry that vanished from a listing, git and the guard",
	},
	"daemon/ownership.ts": {
		uses: { catch: 7, "an error code": 2, "asks for absence": 1 },
		why: "a link that cannot be resolved does not stay inside, a run path that cannot be followed is not this repository's, a clone marker that cannot be read is nobody's, a path that cannot be looked at is not shown to be another folder; the codes pass only a missing entry",
	},
	"daemon/database-binding.ts": {
		uses: { catch: 11, "an error code": 2 },
		why: "a candidate or a database that cannot be read is not offered or counted ours; the codes pass only a missing database; a journal lookup that fails differs from the database's only by a longer name, where SQLite opens nothing",
	},
};

/** Files in the two folders that look things up and decide nothing of an audit. */
const ELSEWHERE: Readonly<Record<string, string>> = {
	"board-core/scan.ts":
		"lists a check root's files; every read goes through the guard",
	"board-core/store.ts": "board documents, read and written through the guard",
};

const LOOKS =
	/\b(existsSync|lstatSync|statSync|realpathSync|readlinkSync|lstat|stat|realpath|readlink|readdir|readdirSync|entryAt|targetAt|follow|realPath)\s*\(/;

const PACKAGES = join(import.meta.dir, "..", "..");

const codeIn = (file: string): string => {
	const [pkg, ...rest] = file.split("/");
	return codeOf(
		readFileSync(join(PACKAGES, pkg as string, "src", ...rest), "utf8"),
	);
};

describe("a lookup that decides an audit", () => {
	test("takes nothing for absent but what is listed, each with a reason", () => {
		const wrong: string[] = [];
		for (const [file, { uses }] of Object.entries(HELD)) {
			const code = codeIn(file);
			for (const [name, pattern] of Object.entries(WATCHED)) {
				const [is, may] = [code.match(pattern)?.length ?? 0, uses[name] ?? 0];
				if (is !== may) {
					wrong.push(`${file}: ${name} appears ${is} times, listed ${may}`);
				}
			}
		}
		expect(wrong).toEqual([]);
	});

	test("asks `existsSync` nowhere, which answers no to every failure", () => {
		for (const [file, { uses }] of Object.entries(HELD)) {
			expect([file, uses["existsSync or access"] ?? 0]).toEqual([file, 0]);
		}
	});

	test("is in a file listed here", () => {
		const unlisted = ["board-core", "daemon/host-git"]
			.flatMap((folder) => {
				const [pkg, ...rest] = folder.split("/");
				return readdirSync(join(PACKAGES, pkg as string, "src", ...rest))
					.filter((name) => name.endsWith(".ts"))
					.map((name) => `${folder}/${name}`);
			})
			.filter((file) => LOOKS.test(codeIn(file)))
			.filter((file) => !(file in HELD) && !(file in ELSEWHERE));
		expect(unlisted).toEqual([]);
	});
});
