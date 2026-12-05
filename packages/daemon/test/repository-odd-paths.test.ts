/**
 * A path that decides what mfw audits is taken as the bytes git or the file
 * system gives, and used only where text names the very same thing
 * (`board-core/src/repository-path.ts`). A looser reading of such bytes names
 * something else, which may exist beside it: mfw would check that one while git
 * used the other. Each attack is first shown to work with plain git, in a
 * throwaway of its own whose only effect outside is a canary file. A planted
 * filter only appends a word to it.
 *
 * An ordinary file with such a name is no such path, and a project that holds
 * some attaches and commits.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errorText, judgeBoardLinks } from "@mfw/board-core";
import { commitFile, commitTarget } from "../../board/src/git.ts";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import {
	plainGit,
	repository,
} from "../../board-core/test/support/partial-clone.ts";
import { boot } from "../src/boot.ts";
import { git } from "../src/git.ts";
import { repoConfigRefusal } from "../src/host-git/repo-config.ts";
import { HostGit } from "../src/host-git/runner.ts";
import { planSubmoduleSeeds } from "../src/host-git/submodules.ts";
import { silentLogger } from "../src/log.ts";
import type { Orchestrator } from "../src/services.ts";

setDefaultTimeout(60_000);

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await removeTemps();
});

/**
 * A script run in `cwd` with `args`, for names no string can hold: `$L` is the
 * byte of a Latin-1 "é" and `$R` the character a loose reading puts for it.
 */
function sh(cwd: string, script: string, ...args: string[]): string {
	const r = Bun.spawnSync(
		[
			"sh",
			"-c",
			`set -e\nL=$(printf '\\351')\nR=$(printf '\\357\\277\\275')\n${script}`,
			"sh",
			...args,
		],
		{
			cwd,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: "/nonexistent",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_AUTHOR_NAME: "t",
				GIT_AUTHOR_EMAIL: "t@example.invalid",
				GIT_COMMITTER_NAME: "t",
				GIT_COMMITTER_EMAIL: "t@example.invalid",
				GIT_ALLOW_PROTOCOL: "file",
			},
		},
	);
	if (r.exitCode !== 0) throw new Error(`${script}\n${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

interface Laid {
	base: string;
	project: string;
	canary: string;
}

async function laid(): Promise<Laid> {
	const base = await temp("mfw-odd-");
	const project = await repository(join(base, "project"), { "p.txt": "p\n" });
	const canary = join(base, "CANARY");
	await writeFile(canary, "canary\n");
	return { base, project, canary };
}

const marked = async (p: Laid) =>
	(await readFile(p.canary, "utf8")) !== "canary\n";

/** In the repository whose git directory is `$D`, a filter that marks `$1`. */
const PLANT_FILTER = `git --git-dir="$D" config filter.mark.clean "sh -c 'echo ran >> $1; cat'"
mkdir -p "$D/info"
echo '* filter=mark' > "$D/info/attributes"`;

const audit = async (folder: string) =>
	(await repoConfigRefusal(folder, { stores: true }))?.error?.reason ?? "taken";

const boardAsks = (folder: string, board = folder) =>
	commitTarget(folder, board).then(
		() => "taken",
		(e) => (e as { reason?: string }).reason ?? errorText(e),
	);

async function attaching(root: string): Promise<string> {
	const o = await boot({
		projects: [],
		mfwHome: await temp("mfw-home-"),
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" as const },
	});
	running.push(o);
	return o.attach({ name: "app", root }).then(
		() => "attached",
		(e) => errorText(e),
	);
}

/** The server's refusal of `folder`: git did not run, and the words are mfw's. */
async function refusedByServer(folder: string, ...args: string[]) {
	const r = await git(args.length ? args : ["status", "--porcelain"], folder);
	expect([r.exitCode, r.stderr.slice(0, 16)]).toEqual([
		128,
		"mfw will not use",
	]);
	return r.stderr;
}

describe("a git directory that is not UTF-8, beside the folder its looser reading names", () => {
	/**
	 * A submodule whose git directory is named in Latin-1, a clean copy of it
	 * under the name a string reading shows, and no `submodule.*` key left in
	 * the project's config.
	 */
	async function decoyed(): Promise<Laid & { docs: string }> {
		const p = await laid();
		const up = await repository(join(p.base, "up"), { "a.txt": "a\n" });
		sh(
			p.project,
			`git -c protocol.file.allow=always submodule --quiet add "$1" docs
git commit -qm sub
git config --remove-section submodule.docs
cp -r .git/modules/docs ".git/modules/s$R"
mv .git/modules/docs ".git/modules/s$L"
printf 'gitdir: ../.git/modules/s\\351\\n' > docs/.git`,
			up,
		);
		return { ...p, docs: join(p.project, "docs") };
	}

	const filtered = async () => {
		const p = await decoyed();
		sh(
			p.project,
			`D=".git/modules/s$L"\n${PLANT_FILTER}\ntouch -d '2001-01-01' docs/a.txt`,
			p.canary,
		);
		return p;
	};

	test("is refused by the server, and nothing its config names runs", async () => {
		const control = await filtered();
		sh(control.project, "git status --porcelain >/dev/null");
		expect(await marked(control)).toBe(true);

		const p = await filtered();
		expect(await audit(p.project)).toBe("git-odd-path");
		const said = await refusedByServer(p.project);
		expect(said).toContain("rename what holds it");
		// Named safely: the byte that is no text, never a stand-in for it.
		expect(said).toContain("s%E9");
		expect(said).not.toContain("\\u{fffd}");
		expect(await attaching(p.project)).toContain("s%E9");
		expect(await marked(p)).toBe(false);
	});

	test("is refused by the board tool, and its commit writes nothing outside", async () => {
		const linked = async () => {
			const p = await decoyed();
			sh(
				p.project,
				`D=".git/modules/s$L"
rm -f "$D/logs/HEAD"
mkdir -p "$D/logs"
ln -s "$1" "$D/logs/HEAD"
echo b > docs/b.md`,
				p.canary,
			);
			return p;
		};
		const control = await linked();
		sh(control.docs, "git add b.md && git commit -qm two");
		expect(await marked(control)).toBe(true);

		const p = await linked();
		expect(await boardAsks(p.docs, p.project)).toBe("git-odd-path");
		await commitFile("b.md", "board: two", p.docs).catch(() => {});
		await refusedByServer(p.docs, "add", "b.md");
	});
});

describe("a repository recorded in a folder whose name is not UTF-8", () => {
	/** A nested repository in `li<é>`, recorded as `record` says, with a filter. */
	async function nested(
		record: "committed" | "staged" | "in HEAD alone",
		folder = "li$L",
	): Promise<Laid> {
		const p = await laid();
		sh(
			p.project,
			`n="${folder}"
mkdir "$n"
(cd "$n" && git init -q -b main && echo a > a.txt && git add a.txt && git commit -qm inner)
git add "$n"
case "${record}" in
committed) git commit -qm gitlink ;;
"in HEAD alone") git commit -qm gitlink && git rm -q --cached "$n" ;;
esac
D="$n/.git"
${PLANT_FILTER}
touch -d '2001-01-01' "$n/a.txt"`,
			p.canary,
		);
		return p;
	}

	test("is refused: by the audit, by the server's git and at attach", async () => {
		const control = await nested("committed");
		sh(control.project, "git status --porcelain >/dev/null");
		expect(await marked(control)).toBe(true);

		const p = await nested("committed");
		expect(await audit(p.project)).toBe("git-odd-path");
		expect(await refusedByServer(p.project)).toContain("li%E9");
		expect(await attaching(p.project)).toContain("li%E9");
		expect(await marked(p)).toBe(false);
	});

	for (const record of ["staged", "in HEAD alone"] as const) {
		test(`is refused where it is ${record}`, async () => {
			const p = await nested(record);
			expect(await audit(p.project)).toBe("git-odd-path");
		});
	}

	test("is refused where its name holds a backslash, beside a folder a slash spells", async () => {
		const p = await nested("committed", "a\\\\b");
		sh(p.project, "mkdir -p a/b");
		expect(await audit(p.project)).toBe("git-odd-path");
		await refusedByServer(p.project);
		expect(await marked(p)).toBe(false);
	});

	test("is refused where nothing records it, for a command that looks for every repository", async () => {
		const p = await laid();
		sh(
			p.project,
			`mkdir "li$L" "li$R"
(cd "li$L" && git init -q -b main)
D="li$L/.git"
${PLANT_FILTER}`,
			p.canary,
		);
		expect(await refusedByServer(p.project, "switch", "-c", "next")).toContain(
			"li%E9",
		);
		expect(await marked(p)).toBe(false);
	});

	test("is not planned as a submodule of a run, under any reading of its name", async () => {
		const p = await nested("committed");
		const bare = join(p.base, "bare.git");
		sh(p.project, 'git clone -q --bare . "$1"', bare);
		const host = new HostGit({
			workspaceRoot: join(p.base, "ws"),
			ownedRoots: [p.base],
		});
		const said = await planSubmoduleSeeds({
			host,
			primaryRepo: bare,
			baseSha: sh(p.project, "git rev-parse HEAD"),
			allowlist: [],
		}).then(
			() => "planned",
			(e) => errorText(e),
		);
		expect(said).toContain("li%E9");
	});

	test("nor one whose `.gitmodules` names its path in such bytes", async () => {
		const p = await laid();
		sh(
			p.project,
			`printf '[submodule "lib"]\\n\\tpath = li\\351\\n\\turl = https://example.invalid/a.git\\n' > .gitmodules
git add .gitmodules
git update-index --add --cacheinfo 160000,$(git rev-parse HEAD),lib
git commit -qm mods`,
		);
		const bare = join(p.base, "bare.git");
		sh(p.project, 'git clone -q --bare . "$1"', bare);
		const host = new HostGit({
			workspaceRoot: join(p.base, "ws"),
			ownedRoots: [p.base],
		});
		const said = await planSubmoduleSeeds({
			host,
			primaryRepo: bare,
			baseSha: sh(p.project, "git rev-parse HEAD"),
			allowlist: [],
		}).then(
			(plan) => `planned ${plan.refusals.map((r) => r.code).join(",")}`,
			(e) => errorText(e),
		);
		expect(said).toContain("li%E9");
	});
});

describe("a pointer whose bytes are not UTF-8, read as the folder it is not", () => {
	/**
	 * `x<é>` has a linked worktree, whose record names it. A copy beside it is
	 * named as a string reading of that record shows, and its `.git` names the
	 * same part of the repository.
	 */
	async function copied(): Promise<Laid & { copy: string; theirs: string }> {
		const p = await laid();
		const theirs = join(p.base, "theirs");
		sh(
			p.project,
			`git worktree add -q -b side "$1/side"
mv "$1/side" "$1/x$L"
git -C "$1/x$L" worktree repair >/dev/null 2>&1 || git worktree repair "$1/x$L" >/dev/null
cp -r "$1/x$L" "$1/x$R"
ln -s "x$L" "$1/theirs"`,
			p.base,
		);
		return { ...p, copy: join(p.base, "x\ufffd"), theirs };
	}

	test("a worktree's record, so spelled, does not make the copy its own", async () => {
		const control = await copied();
		sh(
			control.copy,
			"echo stray > stray.txt && git add stray.txt && git status --porcelain",
		);
		// The control: plain git writes the original's index from the copy.
		expect(
			sh(
				control.project,
				'git -C "$1/x$L" diff --cached --name-only',
				control.base,
			),
		).toContain("stray.txt");

		const p = await copied();
		await writeFile(join(p.copy, "stray.txt"), "stray\n");
		expect(await audit(p.copy)).toBe("git-odd-path");
		await refusedByServer(p.copy, "add", "stray.txt");
		expect(
			sh(p.project, 'git -C "$1/x$L" diff --cached --name-only', p.base),
		).toBe("");
	});

	test("a work tree recorded in a config, so spelled, does not either", async () => {
		const p = await laid();
		sh(
			p.base,
			`git clone -q --separate-git-dir="$1/store" project "$1/x$L"
git --git-dir="$1/store" config core.worktree "$1/x$L"
mkdir "$1/x$R"
printf 'gitdir: %s\\n' "$1/store" > "$1/x$R/.git"`,
			p.base,
		);
		const copy = join(p.base, "x\ufffd");
		expect(await audit(copy)).toBe("git-odd-path");
	});

	test("a board folder reached through such a link is not judged under another name", async () => {
		const p = await laid();
		sh(
			p.base,
			`mkdir "b$L" "b$R"
ln -s "b$L" board`,
		);
		const said = await judgeBoardLinks(join(p.base, "board")).then(
			(at) => `taken as ${at}`,
			(e) => errorText(e),
		);
		expect(said).toStartWith("mfw will not use");
		expect(said).toContain("b%E9");
	});
});

describe("ordinary files and folders with such names", () => {
	/** A project that tracks files, folders and a symlink with odd names. */
	async function project(): Promise<Laid> {
		const p = await laid();
		sh(
			p.project,
			`echo a > "caf$L.txt"
echo b > 'back\\slash.txt'
echo c > "$(printf 'line\\nbreak')"
echo d > "repl$R"
mkdir "dir$L" 'dir\\two'
echo e > "dir$L/caf$L"
echo f > 'dir\\two/g'
ln -s "caf$L.txt" "link$L"
git add -A
git commit -qm odd
git branch "caf$L"
git switch -q "caf$L"
git commit -q --allow-empty -m on-odd-branch
git switch -q main`,
		);
		return p;
	}

	test("attach, and the server commits among them", async () => {
		const p = await project();
		expect(await audit(p.project)).toBe("taken");
		expect(await attaching(p.project)).toBe("attached");
		await writeFile(join(p.project, "back\\slash.txt"), "changed\n");
		sh(p.project, 'echo more >> "caf$L.txt"');
		for (const args of [
			["add", "-A"],
			["-c", "user.name=t", "-c", "user.email=t@example.invalid"].concat([
				"commit",
				"-qm",
				"by mfw",
			]),
			["status", "--porcelain"],
			["switch", "-q", "-c", "next"],
		]) {
			const r = await git(args, p.project);
			expect([args, r.exitCode, r.stderr]).toEqual([args, 0, ""]);
		}
		expect(plainGit(p.project, "log", "-1", "--format=%s").out).toBe("by mfw");
	});

	test("the board tool commits there, a file named with a backslash too", async () => {
		const p = await project();
		sh(
			p.project,
			"git config user.name t && git config user.email t@example.invalid",
		);
		expect(await boardAsks(p.project)).toBe("taken");
		await writeFile(join(p.project, "back\\slash.txt"), "changed\n");
		expect(await commitFile("back\\slash.txt", "board: b", p.project)).toBe(
			true,
		);
		expect(plainGit(p.project, "log", "-1", "--format=%s").out).toBe(
			"board: b",
		);
	});
});

describe("the way out for a repository recorded in a folder with such a name", () => {
	/** A submodule that is not checked out, recorded in `folder`. */
	async function recorded(folder: string): Promise<Laid> {
		const p = await laid();
		sh(
			p.project,
			`n="${folder}"
mkdir "$n"
printf '[submodule "lib"]\\n\\tpath = %s\\n\\turl = https://example.invalid/a.git\\n' "$(printf %s "$n" | sed 's/\\\\/\\\\\\\\/g')" > .gitmodules
git add .gitmodules
git update-index --add --cacheinfo 160000,$(git rev-parse HEAD),"$n"
git commit -qm mods`,
		);
		return p;
	}

	for (const [name, folder] of [
		["Latin-1", "li$L"],
		["backslash", "a\\\\b"],
	] as const) {
		test(`works as the message says: ${name}`, async () => {
			const p = await recorded(folder);
			const said = await attaching(p.project);
			expect(said).toContain("`git mv` and commit the rename");

			// Renamed and not committed, `HEAD` still names the old folder.
			sh(p.project, `git mv "${folder}" lib`);
			expect(await attaching(p.project)).toContain("commit the rename");

			sh(p.project, "git commit -qm renamed");
			expect(await attaching(p.project)).toBe("attached");
		});
	}
});

describe("a `.gitmodules` whose branch is not UTF-8", () => {
	/** What planning the seeds says for a `.gitmodules` with `lines` after its url. */
	async function planned(lines: string): Promise<string> {
		const p = await laid();
		sh(
			p.project,
			`printf '[submodule "lib"]\\n\\tpath = lib\\n\\turl = https://example.invalid/a.git\\n${lines}' > .gitmodules
git add .gitmodules
git update-index --add --cacheinfo 160000,$(git rev-parse HEAD),lib
git commit -qm mods`,
		);
		const bare = join(p.base, "bare.git");
		sh(p.project, 'git clone -q --bare . "$1"', bare);
		const host = new HostGit({
			workspaceRoot: join(p.base, "ws"),
			ownedRoots: [p.base],
		});
		return planSubmoduleSeeds({
			host,
			primaryRepo: bare,
			baseSha: sh(p.project, "git rev-parse HEAD"),
			allowlist: [],
		}).then(
			(plan) => `planned ${plan.refusals.map((r) => r.code).join(",")}`,
			(e) => errorText(e),
		);
	}

	test("is planned: a branch is no path", async () => {
		expect(await planned("\\tbranch = rel\\342che\\n")).toBe(
			"planned not_allowlisted",
		);
		expect(await planned("  Branch=rel\\342che\\n")).toBe(
			"planned not_allowlisted",
		);
	});

	test("is still refused where it goes on into the next line, or is another key", async () => {
		expect(
			await planned("\\tbranch = rel\\342che\\\\\\n\\tpath = other\\n"),
		).toBe("planned bad_gitmodules");
		expect(await planned("\\tbranches = rel\\342che\\n")).toContain(
			"rel%E2che",
		);
	});
});

describe("a folder in a work tree that cannot be read", () => {
	test("is named with its bytes shown, never a stand-in for them", async () => {
		const p = await laid();
		const locked = Buffer.concat([
			Buffer.from(`${p.project}/caf`),
			Buffer.from([0xe9]),
		]);
		mkdirSync(locked);
		chmodSync(locked, 0o000);
		try {
			const said = await refusedByServer(p.project, "switch", "-c", "next");
			expect(said).toContain("EACCES");
			expect(said).toContain("caf%E9");
			expect(said).not.toContain("\\u{fffd}");
		} finally {
			chmodSync(locked, 0o700);
		}
	});
});
