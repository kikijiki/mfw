/**
 * What mfw says about a repository git takes where the path holds a line break,
 * and where git answers with a work tree that is not the folder asked about.
 * Each is first shown with plain git, in a throwaway of its own.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sameFolder } from "../src/checkout.ts";
import { RefusedPathError } from "../src/confined.ts";
import { judgeRepository, readRefusal } from "../src/repository.ts";
import { removeTemps, temp } from "./support/outside.ts";
import { plainGit, repository } from "./support/partial-clone.ts";

afterEach(removeTemps);

describe("a path with a line break", () => {
	test("is refused with mfw's sentence, not thrown on", async () => {
		const base = await temp("mfw-judge-");
		const folder = await repository(join(base, "re\npo"), { "a.txt": "a\n" });
		// The control: git itself takes the folder and answers with its path.
		expect(plainGit(folder, "status", "--porcelain").code).toBe(0);
		expect(plainGit(folder, "rev-parse", "--show-toplevel").out).toBe(folder);

		const refusal = readRefusal(folder);
		expect(refusal).toBeInstanceOf(RefusedPathError);
		expect(refusal?.reason).toBe("git-odd-path");
		expect(refusal?.message).toStartWith("mfw will not use git in that folder");
		expect(refusal?.message).toContain("line break");
	});

	test("is refused where only the folder above holds it, and for a folder inside", async () => {
		const base = await temp("mfw-judge-");
		const folder = await repository(join(base, "up\nper"), { "a.txt": "a\n" });
		await Bun.write(join(folder, "src", "b.txt"), "b\n");
		expect(readRefusal(join(folder, "src"))?.reason).toBe("git-odd-path");
	});

	test("a name with a tab, an escape or a carriage return is an ordinary path", async () => {
		const base = await temp("mfw-judge-");
		for (const name of ["a\tb", "a\x1bb", "a\rb", "a b "]) {
			const folder = await repository(join(base, name), { "a.txt": "a\n" });
			expect([name, readRefusal(folder)]).toEqual([name, null]);
		}
	});

	test("a folder inside the git directory, where git names no work tree, is still taken", async () => {
		const base = await temp("mfw-judge-");
		const folder = await repository(join(base, "plain"), { "a.txt": "a\n" });
		expect(readRefusal(join(folder, ".git"))).toBeNull();
		expect(readRefusal(folder)).toBeNull();
	});
});

describe("a line break in only one of git's answers", () => {
	test("in the work tree alone, with all four given", async () => {
		const base = await temp("mfw-judge-");
		const source = await repository(join(base, "source"), { "a.txt": "a\n" });
		const store = join(base, "store");
		const tree = join(base, "wo\nrk");
		expect(
			plainGit(base, "clone", "-q", `--separate-git-dir=${store}`, source, tree)
				.code,
		).toBe(0);
		const answers = plainGit(tree, "rev-parse", "--git-common-dir").out;
		expect(answers).toBe(store);
		expect(readRefusal(tree)?.reason).toBe("git-odd-path");
	});

	test("in the git directory alone, where git names no work tree", async () => {
		const base = await temp("mfw-judge-");
		const main = await repository(join(base, "main"), { "a.txt": "a\n" });
		const side = join(base, "side");
		expect(
			plainGit(main, "worktree", "add", "-q", "-b", "side", side).code,
		).toBe(0);
		// Git's name for the worktree's part, as a copy may bring it.
		const part = join(main, ".git", "worktrees", "si\nde");
		renameSync(join(main, ".git", "worktrees", "side"), part);
		const asked = plainGit(
			part,
			"rev-parse",
			"--path-format=absolute",
			"--git-dir",
			"--git-common-dir",
		);
		expect(asked.out).toBe(`${part}\n${join(main, ".git")}`);
		expect(readRefusal(part)?.reason).toBe("git-odd-path");
	});
});

describe("a path mfw cannot read back", () => {
	test("with a backslash is refused, and so is a folder so named inside a repository", async () => {
		const base = await temp("mfw-judge-");
		const whole = await repository(join(base, "a\\b"), { "a.txt": "a\n" });
		const plain = await repository(join(base, "plain"), { "c\\d/e": "e\n" });
		for (const folder of [whole, join(plain, "c\\d")]) {
			expect(readRefusal(folder)?.reason).toBe("git-odd-path");
		}
		expect(readRefusal(plain)).toBeNull();
	});

	test("in bytes that are not UTF-8 is refused, not thrown on", async () => {
		const base = await temp("mfw-judge-");
		const source = await repository(join(base, "source"), { "a.txt": "a\n" });
		const folder = join(base, "tree");
		const made = Bun.spawnSync(
			[
				"sh",
				"-c",
				`set -e
store="$1/$(printf 'st\\351')"
git clone -q --separate-git-dir="$store" "$1/source" "$2"
git --git-dir="$store" config core.worktree "$2"`,
				"sh",
				base,
				folder,
			],
			{ cwd: source },
		);
		expect([made.exitCode, made.stderr.toString()]).toEqual([0, ""]);
		expect(plainGit(folder, "status", "--porcelain").code).toBe(0);
		expect(readRefusal(folder)?.reason).toBe("git-odd-path");
	});

	test("that holds the replacement character as itself is an ordinary path", async () => {
		const base = await temp("mfw-judge-");
		const folder = await repository(join(base, "a\ufffdb"), { "a.txt": "a\n" });
		expect(readRefusal(folder)).toBeNull();
	});
});

describe("git's answer for a repository the caller named", () => {
	// No pointer in a folder is read for one, so the answer itself is where its
	// paths are held to the rule.
	const answerFor = (...paths: (string | Buffer)[]) => ({
		exitCode: 0,
		stdout: Buffer.concat(
			["true", ...paths].flatMap((p) => [Buffer.from(p), Buffer.from("\n")]),
		),
		stderr: "",
	});

	test("is refused in bytes that are not UTF-8 in any one of its paths, though their looser reading is there", async () => {
		const base = await temp("mfw-judge-");
		const decoy = await repository(join(base, "s\ufffd"), { "a.txt": "a\n" });
		const plain = [join(decoy, ".git"), join(decoy, ".git"), decoy];
		const odd = (tail: string) =>
			Buffer.concat([
				Buffer.from(`${base}/s`),
				Buffer.from([0xe9]),
				Buffer.from(tail),
			]);
		for (const [at, tail] of ["/.git", "/.git", ""].entries()) {
			const paths: (string | Buffer)[] = [...plain];
			paths[at] = odd(tail);
			const found = judgeRepository(base, answerFor(...paths), { named: true });
			expect([at, "refusal" in found && found.refusal.facts.path]).toEqual([
				at,
				`${base}/s%E9${tail}`,
			]);
		}
		const taken = judgeRepository(base, answerFor(...plain), { named: true });
		expect("repository" in taken && taken.repository?.workTree).toBe(decoy);
	});

	test("is refused for a folder to run in that mfw cannot hold", async () => {
		const base = await temp("mfw-judge-");
		const repo = await repository(join(base, "repo"), { "a.txt": "a\n" });
		const answer = answerFor(join(repo, ".git"), join(repo, ".git"), repo);
		// Half a character, made at run time and joined by hand: a literal one is
		// rewritten, and so is one given to `join`.
		const half = `${repo}/half${String.fromCharCode(0xd800)}`;
		for (const cwd of [join(repo, "a\\b"), half]) {
			const found = judgeRepository(cwd, answer, { named: true });
			expect("refusal" in found && found.refusal.reason).toBe("git-odd-path");
		}
	});
});

describe("a work tree that git names and the folder is not", () => {
	test("a plain .git whose config puts the work tree elsewhere is not taken", async () => {
		const base = await temp("mfw-judge-");
		const copy = await repository(join(base, "copy"), { "a.txt": "a\n" });
		// A work tree above the copy: git then names it, with the copy inside it.
		const elsewhere = base;
		expect(plainGit(copy, "config", "core.worktree", elsewhere).code).toBe(0);
		// The control: git answers with the other folder as the copy's work tree.
		expect(plainGit(copy, "rev-parse", "--show-toplevel").out).toBe(elsewhere);

		const refusal = readRefusal(copy);
		expect(refusal?.reason).toBe("git-other-folder");
		expect(refusal?.facts.path).toBe(elsewhere);
	});

	test("the folder's own work tree, by config, is taken", async () => {
		const base = await temp("mfw-judge-");
		const copy = await repository(join(base, "copy"), { "a.txt": "a\n" });
		expect(plainGit(copy, "config", "core.worktree", copy).code).toBe(0);
		expect(readRefusal(copy)).toBeNull();
	});
});

describe("whether a linked worktree's folder is the repository's own", () => {
	test("is read from its record as git reads it: a space is part of a name", async () => {
		const base = await temp("mfw-judge-");
		const main = await repository(join(base, "main"), { "a.txt": "a\n" });
		const side = join(base, "side");
		expect(plainGit(main, "worktree", "add", "-q", "-b", "s", side).code).toBe(
			0,
		);
		expect(sameFolder(main, side)).toBe(true);
		const record = join(main, ".git", "worktrees", "side", "commondir");
		const held = readFileSync(record, "utf8");
		writeFileSync(record, held.replace("\n", " \n"));
		expect(sameFolder(main, side)).toBe(false);
		writeFileSync(record, held.replace("\n", "\r\n"));
		expect(sameFolder(main, side)).toBe(true);
	});
});
