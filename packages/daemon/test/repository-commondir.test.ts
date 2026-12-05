/**
 * The `commondir` file of a host repository, read as git reads it: git takes
 * only the line ends off its end. Each name is first shown with plain git to
 * lead to another folder. Everything is a throwaway repository.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { commonDirText, errorText } from "@mfw/board-core";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import { HostGit } from "../src/host-git/runner.ts";

setDefaultTimeout(60_000);

afterEach(removeTemps);

const ENV = {
	PATH: process.env.PATH ?? "",
	HOME: "/nonexistent",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.invalid",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.invalid",
};

/** A script run in `cwd` with `args`: plain git, none of mfw's settings. */
function sh(cwd: string, script: string, ...args: string[]): string {
	const r = Bun.spawnSync(["sh", "-c", `set -e\n${script}`, "sh", ...args], {
		cwd,
		env: ENV,
	});
	if (r.exitCode !== 0) throw new Error(`${script}\n${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

describe("a host repository's commondir", () => {
	/**
	 * A bare repository, and in it the folder git takes for the common one where
	 * the `commondir` file holds `.` and then `tail`: only that folder has `main`.
	 */
	async function bare(tail: string) {
		const base = await temp("mfw-common-");
		const repo = join(base, "repo");
		const work = await repository(join(base, "work"), { "a.txt": "a\n" });
		sh(base, "git init -q --bare -b main repo");
		const other = join(repo, `.${tail}`);
		mkdirSync(other);
		sh(repo, 'cp -r objects refs config "$1"', other);
		sh(work, 'git push -q "$1" main', repo);
		sh(repo, 'cp -r objects/. "$1/objects" && cp -r refs/. "$1/refs"', other);
		rmSync(join(repo, "refs", "heads", "main"));
		writeFileSync(join(repo, "commondir"), `.${tail}\n`);
		return { base, repo };
	}

	const asked = ({ base, repo }: { base: string; repo: string }) =>
		new HostGit({
			workspaceRoot: join(base, "ws"),
			ownedRoots: [base],
		})
			.run(["rev-parse", "--verify", "-q", "refs/heads/main"], {
				cwd: base,
				repo,
			})
			.then(
				(r) => `ran ${r.exitCode}`,
				(e) => (e as { code?: string }).code ?? errorText(e),
			);

	/** What plain git finds there: whether `main` is read, from the other folder. */
	const plainFindsMain = (repo: string) =>
		/^[0-9a-f]{40}$/.test(
			sh(repo, "git --git-dir=. rev-parse --verify -q refs/heads/main"),
		);

	for (const [name, tail] of [
		["a space", " "],
		["a tab", "\t"],
		["a no-break space", " "],
		["a byte order mark", "﻿"],
	] as const) {
		test(`is read as git reads it: ${name} at the end is part of the name`, async () => {
			const p = await bare(tail);
			expect(plainFindsMain(p.repo)).toBe(true);
			expect(await asked(p)).toBe("foreign_repository");
		});
	}

	test("is refused where it is longer than mfw reads, not read in part", async () => {
		const p = await bare(" ");
		writeFileSync(join(p.repo, "commondir"), `${"./".repeat(40_000)}. \n`);
		expect(plainFindsMain(p.repo)).toBe(true);
		expect(await asked(p)).toBe("foreign_repository");
	});

	test("is followed as git follows it, a link before the `..` after it", async () => {
		const p = await bare(" ");
		const other = join(p.repo, "sub");
		mkdirSync(join(other, "inner"), { recursive: true });
		sh(p.repo, 'cp -r ". /objects" ". /refs" ". /config" sub');
		symlinkSync("sub/inner", join(p.repo, "x"));
		writeFileSync(join(p.repo, "commondir"), "x/..\n");
		expect(plainFindsMain(p.repo)).toBe(true);
		expect(await asked(p)).toBe("foreign_repository");
	});

	test("the host runner reads nothing else where a NUL follows a line end", async () => {
		for (const [tail, folder] of [
			["\n\u0000", "\n"],
			["\r\u0000x", "\r"],
		] as const) {
			const p = await bare(folder);
			writeFileSync(join(p.repo, "commondir"), `.${tail}`);
			expect([tail, await asked(p)]).toEqual([tail, "foreign_repository"]);
		}
	});

	test("names itself with line ends of either kind, and up to a NUL", async () => {
		for (const held of [".\n", ".\r\n", ".\n\r\n", ".\u0000other\n"]) {
			const base = await temp("mfw-common-");
			sh(base, "git init -q --bare -b main repo");
			writeFileSync(join(base, "repo", "commondir"), held);
			expect([held, await asked({ base, repo: join(base, "repo") })]).toEqual([
				held,
				"ran 1",
			]);
		}
	});
});

describe("what a commondir file names", () => {
	/** Every way an end can be made of line ends, a NUL and what follows it. */
	const TAILS = [
		"",
		"\n",
		"\r\n",
		"\n\r\r\n",
		"\u0000",
		"\n\u0000",
		"\r\u0000x",
		"\u0000junk\n",
		"\r\n\u0000\r\n",
		" \n",
		"\t\r\n",
		"\n \n",
		"\n\u0000\n",
	];

	test("is what git takes it to name, whatever the file ends in", async () => {
		const base = await temp("mfw-common-");
		const differs: string[] = [];
		for (const [i, tail] of TAILS.entries()) {
			const repo = join(base, `r${i}`);
			sh(base, `git init -q --bare -b main r${i}`);
			const named = commonDirText(Buffer.from(`.${tail}`));
			// git takes a folder only as a common directory that is one.
			const other = join(repo, named);
			if (resolve(other) !== repo) {
				mkdirSync(other);
				sh(repo, 'cp -r objects refs config "$1"', other);
			}
			writeFileSync(join(repo, "commondir"), `.${tail}`);
			const git = sh(
				repo,
				"git --git-dir=. rev-parse --path-format=absolute --git-common-dir; echo .",
			).slice(0, -2);
			const mine = resolve(repo) === resolve(other) ? repo : `${repo}/${named}`;
			if (git !== mine)
				differs.push(`${JSON.stringify(tail)}: ${JSON.stringify(git)}`);
		}
		expect(differs).toEqual([]);
	});
});
