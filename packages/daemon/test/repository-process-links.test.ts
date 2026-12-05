/**
 * A path through `/proc` or `/dev/fd` means what the process that follows it
 * holds: mfw would check one place and git use another. Any link or pointer
 * that reaches such a place is refused, however it gets there, and a pointer is
 * followed as git follows it. Everything is a throwaway repository, and the
 * only effect outside one is a canary file that git appends to.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { errorText } from "@mfw/board-core";
import { commitTarget } from "../../board/src/git.ts";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import { boot } from "../src/boot.ts";
import { git } from "../src/git.ts";
import { repoConfigRefusal } from "../src/host-git/repo-config.ts";
import { silentLogger } from "../src/log.ts";
import type { Orchestrator } from "../src/services.ts";
import { liveGate } from "./support/live-gate.ts";

setDefaultTimeout(60_000);

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await removeTemps();
});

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

interface Laid {
	base: string;
	project: string;
	git: string;
	/** A file outside the project that nothing may change. */
	canary: string;
}

/** A canary that reads as an empty git config, so that git can write into it. */
const CANARY = "# canary\n";

async function laid(): Promise<Laid> {
	const base = await temp("mfw-proc-");
	const project = await repository(join(base, "project"), { "p.txt": "p\n" });
	const canary = join(base, "CANARY");
	await writeFile(canary, CANARY);
	expect(await readFile(canary, "utf8")).toBe(CANARY);
	return { base, project, git: join(project, ".git"), canary };
}

const untouched = async (p: Laid) =>
	(await readFile(p.canary, "utf8")) === CANARY;

const audit = async (folder: string, stores = false) =>
	(await repoConfigRefusal(folder, { stores }))?.error?.reason ?? "taken";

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

/**
 * Ways to reach `to` through a place that is each process's own. Each lands on
 * `to` for mfw itself, so a check that follows the link as its own takes it.
 */
const SPELLINGS: readonly [string, (p: Laid, to: string) => string][] = [
	["/proc/self", (_, to) => `/proc/self/root${to}`],
	["/proc/thread-self", (_, to) => `/proc/thread-self/root${to}`],
	["mfw's own process by number", (_, to) => `/proc/${process.pid}/root${to}`],
	["a relative path", (_, to) => `${"../".repeat(40)}proc/self/root${to}`],
	["/dev/fd", (_, to) => `/dev/fd/../root${to}`],
	[
		"a link inside the git directory to such a link",
		(p, to) => {
			symlinkSync(`/proc/self/root${to}`, join(p.git, "hop"));
			return "../hop";
		},
	],
	[
		"links outside that go on to it",
		(p, to) => {
			symlinkSync(`/proc/self/root${to}`, join(p.base, "two"));
			symlinkSync("two", join(p.base, "one"));
			return join(p.base, "one");
		},
	],
	[
		"a link to /proc itself",
		(p, to) => {
			symlinkSync("/proc", join(p.base, "p"));
			return join(p.base, "p", "self", "root", to);
		},
	],
];

describe("a link under .git that goes through a place each process has its own", () => {
	for (const [name, spelled] of SPELLINGS) {
		test(`is refused: ${name}`, async () => {
			const p = await laid();
			const kept = join(p.git, "kept");
			writeFileSync(kept, "");
			await symlink(spelled(p, kept), join(p.git, "logs", "extra"));
			expect(await audit(p.project)).toBe("link-process");
			expect(await boardAsks(p.project)).toBe("link-process");
			const said = await refusedByServer(p.project);
			expect(said).toContain("/proc or /dev/fd");
			expect(await attaching(p.project)).toContain("/proc or /dev/fd");
		});
	}

	/**
	 * The folder mfw runs in and the one git runs in differ: `self/cwd/..` is
	 * the project from a subfolder and the folder above it from the top.
	 */
	async function split(): Promise<Laid & { tasks: string }> {
		const base = await temp("mfw-proc-");
		const outer = join(base, "outer");
		const project = await repository(join(outer, "project"), {
			"tasks/a.md": "a\n",
		});
		await mkdir(join(outer, ".git"));
		const canary = join(outer, ".git", "CANARY");
		await writeFile(canary, CANARY);
		expect(await readFile(canary, "utf8")).toBe(CANARY);
		sh(
			project,
			`touch .git/CANARY
rm -f .git/logs/HEAD
ln -s /proc/self/cwd/../.git/CANARY .git/logs/HEAD
echo b > tasks/b.md`,
		);
		const tasks = join(project, "tasks");
		return { base, project, git: join(project, ".git"), canary, tasks };
	}

	test("the board tool run in a subfolder commits nothing, and git appends nothing outside", async () => {
		const control = await split();
		sh(control.tasks, "git add b.md && git commit -qm two");
		expect(await untouched(control)).toBe(false);

		const p = await split();
		const script = join(p.base, "ask.ts");
		await writeFile(
			script,
			`import { commitFile, commitTarget } from ${JSON.stringify(resolve(import.meta.dir, "../../board/src/git.ts"))};
const said = await commitTarget(process.cwd(), ${JSON.stringify(p.project)}).then(
	async () => (await commitFile("b.md", "board: two", process.cwd()), "committed"),
	(e) => (e as { reason?: string }).reason ?? String(e),
);
console.log(said);
`,
		);
		const r = Bun.spawnSync([process.execPath, script], {
			cwd: p.tasks,
			env: ENV,
		});
		expect(r.stdout.toString().trim()).toBe("link-process");
		expect(await untouched(p)).toBe(true);
	});

	test("in a large-file store it is refused where the stores are looked through", async () => {
		const p = await laid();
		const kept = join(p.git, "kept");
		writeFileSync(kept, "");
		for (const store of ["lfs", "annex"]) {
			mkdirSync(join(p.git, store, "objects"), { recursive: true });
			const link = join(p.git, store, "objects", "l");
			symlinkSync(`/proc/self/root${kept}`, link);
			expect(await audit(p.project, true)).toBe("link-process");
			expect(await boardAsks(p.project)).toBe("link-process");
			expect(await attaching(p.project)).toContain("/proc or /dev/fd");
			rmSync(link);
		}
		expect(await audit(p.project, true)).toBe("taken");
	});

	for (const name of ["hooks", "info/exclude"]) {
		test(`is refused for ${name}, which may otherwise lead out`, async () => {
			const p = await laid();
			const link = join(p.git, name);
			const there = join(p.base, "mine");
			if (name === "hooks") mkdirSync(there);
			else writeFileSync(there, "");
			const lead = (to: string) => {
				rmSync(link, { recursive: true, force: true });
				symlinkSync(to, link);
			};
			lead(there);
			expect(await audit(p.project)).toBe("taken");
			lead("/dev/null");
			expect(await audit(p.project)).toBe("taken");
			lead(`/proc/self/cwd/${name}`);
			expect(await audit(p.project)).toBe("link-process");
			// Past a name that text cannot hold, too.
			sh(
				p.base,
				`ln -s /proc/self/cwd/x "$1/$(printf 'caf\\351')"
ln -s "$(printf 'caf\\351')" "$1/via"`,
				p.base,
			);
			lead(join(p.base, "via"));
			expect(await audit(p.project)).toBe("link-process");
			// Where nothing is there yet.
			lead(`${p.base}/none/../../../../../../../../proc/self/cwd`);
			expect(await audit(p.project)).toBe("link-process");
		});
	}
});

describe("ordinary names beyond ASCII, which no such place is", () => {
	test("are followed to the same files, in a git directory and in its links", async () => {
		const base = await temp("mfw-proc-");
		const project = await repository(join(base, "caf\u00e9 \u65e5\u672c"), {
			"a.txt": "a\n",
		});
		const git = join(project, ".git");
		writeFileSync(join(git, "gard\u00e9"), "");
		symlinkSync("../gard\u00e9", join(git, "logs", "li\u00e9"));
		mkdirSync(join(base, "pro\u00e7"));
		rmSync(join(git, "hooks"), { recursive: true, force: true });
		symlinkSync(join(base, "pro\u00e7"), join(git, "hooks"));
		sh(project, 'git worktree add -q -b side "$1/c\u00f4t\u00e9"', base);
		expect(await audit(project, true)).toBe("taken");
		expect(await audit(join(base, "c\u00f4t\u00e9"))).toBe("taken");
		expect(await attaching(project)).toBe("attached");
	});
});

describe("a pointer that goes through such a place", () => {
	test("a commondir file is refused, though git reads the repository itself there", async () => {
		const p = await laid();
		writeFileSync(join(p.git, "commondir"), `/proc/self/root${p.git}\n`);
		expect(
			sh(p.project, "git rev-parse --path-format=absolute --git-common-dir"),
		).toBe(p.git);
		expect(await audit(p.project)).toBe("link-process");
		await refusedByServer(p.project);
	});

	test("so is a .git file, a config's work tree and a worktree's record", async () => {
		const p = await laid();
		const kept = join(p.base, "kept");
		sh(
			p.base,
			`git clone -q --separate-git-dir="$1/store" project kept
git --git-dir="$1/store" config core.worktree "$1/kept"`,
			p.base,
		);
		expect(await audit(kept)).toBe("taken");
		writeFileSync(
			join(kept, ".git"),
			`gitdir: /proc/self/root${p.base}/store\n`,
		);
		expect(await audit(kept)).toBe("link-process");
		writeFileSync(join(kept, ".git"), `gitdir: ${p.base}/store\n`);
		sh(
			kept,
			'git --git-dir="$1/store" config core.worktree "/proc/self/root$1/kept"',
			p.base,
		);
		expect(await audit(kept)).toBe("link-process");

		sh(p.project, 'git worktree add -q -b side "$1/side"', p.base);
		const side = join(p.base, "side");
		expect(await audit(side)).toBe("taken");
		writeFileSync(
			join(p.git, "worktrees", "side", "gitdir"),
			`/proc/self/root${side}/.git\n`,
		);
		expect(await audit(side)).toBe("link-process");
	});

	test("a git directory in a work tree is seen where that tree's .git goes through /proc", async () => {
		const base = await temp("mfw-proc-");
		await repository(join(base, "source"), { "a.txt": "a\n" });
		mkdirSync(join(base, "holder"));
		sh(
			base,
			`git clone -q --separate-git-dir="$1/holder/store" source kept
git --git-dir="$1/holder/store" config core.worktree "$1/kept"
ln -s /proc/self/cwd/no-such-folder holder/.git`,
			base,
		);
		expect(await audit(join(base, "kept"))).toBe("link-process");
	});

	test("a .git file is followed as git follows it, a link before the `..` after it", async () => {
		const base = await temp("mfw-proc-");
		await repository(join(base, "source"), { "a.txt": "a\n" });
		mkdirSync(join(base, "deep", "inner"), { recursive: true });
		sh(
			base,
			`git clone -q --separate-git-dir="$1/deep/store" source kept
git --git-dir="$1/deep/store" config core.worktree "$1/kept"
ln -s deep/inner hop
printf 'gitdir: ../hop/../store\\n' > kept/.git
git -C kept rev-parse --git-dir >/dev/null`,
			base,
		);
		expect(await audit(join(base, "kept"))).toBe("taken");
	});
});

describe("a nested repository whose .git leads through /proc", () => {
	/**
	 * `sub` is a recorded repository whose `.git` is a link that means nothing
	 * in mfw's own folder. Git looks at it from the top of the work tree, where
	 * a harmless copy is, and then from inside `sub`, where the other one is.
	 */
	async function nested(spelled: string): Promise<Laid> {
		const p = await laid();
		sh(
			p.project,
			`mkdir sub
(cd sub && git init -q -b main && echo a > a.txt && git add a.txt && git commit -qm inner)
git add sub
git commit -qm gitlink
mv sub/.git sub/.hidden
cp -r sub/.hidden .hidden
git --git-dir=sub/.hidden config filter.mark.clean "sh -c 'echo ran >> $1; cat'"
echo '* filter=mark' > sub/.hidden/info/attributes
touch -d '2001-01-01' sub/a.txt
ln -s "$2" sub/.git`,
			p.canary,
			spelled,
		);
		return p;
	}

	for (const spelled of [
		"/proc/self/cwd/.hidden",
		`${"../".repeat(40)}proc/self/cwd/.hidden`,
	]) {
		test(`is refused, and nothing its config names runs: ${spelled.slice(0, 12)}`, async () => {
			const control = await nested(spelled);
			sh(control.project, "git status --porcelain >/dev/null");
			expect(await untouched(control)).toBe(false);

			const p = await nested(spelled);
			expect(await audit(p.project)).toBe("link-process");
			await refusedByServer(p.project);
			expect(await attaching(p.project)).toContain("/proc or /dev/fd");
			expect(await untouched(p)).toBe(true);
		});
	}
});

describe("git init", () => {
	/** A folder whose `.git` is not a repository yet, with a link as `config`. */
	async function half(to: (canary: string) => string): Promise<Laid> {
		const base = await temp("mfw-proc-");
		const project = join(base, "project");
		mkdirSync(join(project, ".git"), { recursive: true });
		const canary = join(base, "CANARY");
		await writeFile(canary, CANARY);
		expect(await readFile(canary, "utf8")).toBe(CANARY);
		symlinkSync(to(canary), join(project, ".git", "config"));
		return { base, project, git: join(project, ".git"), canary };
	}

	for (const [name, to, reason] of [
		["out of it", (canary: string) => canary, "outside"],
		[
			"through /proc",
			(canary: string) => `/proc/self/root${canary}`,
			"/proc or /dev/fd",
		],
	] as const) {
		test(`does not write through a link ${name} in a .git that is no repository yet`, async () => {
			const control = await half(to);
			sh(control.project, "git init -q");
			expect(await untouched(control)).toBe(false);

			const p = await half(to);
			const r = await git(["init", "-q"], p.project);
			expect([r.exitCode, await untouched(p)]).toEqual([128, true]);
			expect(r.stderr).toContain(reason);
		});
	}

	test("does not run where `hooks` leads through /proc", async () => {
		const p = await laid();
		rmSync(join(p.git, "hooks"), { recursive: true, force: true });
		mkdirSync(join(p.git, "mine"));
		symlinkSync(`/proc/self/root${p.git}/mine`, join(p.git, "hooks"));
		const r = await git(["init", "-q"], p.project);
		expect(r.exitCode).toBe(128);
		expect(r.stderr).toContain("/proc or /dev/fd");
	});
});

const BWRAP = Bun.which("bwrap");

/** A procfs mounted at `at`, for a program of its own. */
const withProcAt = (at: string, argv: string[]) => [
	BWRAP as string,
	"--unshare-user",
	"--unshare-pid",
	"--dev-bind",
	"/",
	"/",
	"--proc",
	at,
	"--",
	...argv,
];

function mountSkipReason(): string | null {
	if (!BWRAP) return "no bwrap";
	const r = Bun.spawnSync(withProcAt("/proc", ["true"]));
	return r.exitCode === 0 ? null : `bwrap cannot run: ${r.stderr.toString()}`;
}

const skip = liveGate("repository-process-links", mountSkipReason());

describe.skipIf(skip !== null)("a procfs mounted somewhere else", () => {
	test("is refused too: its links are each process's own wherever it is", async () => {
		const p = await laid();
		const kept = join(p.git, "kept");
		writeFileSync(kept, "");
		const proc = join(p.base, "proc-here");
		mkdirSync(proc);
		symlinkSync(join(proc, "self", "root", kept), join(p.git, "logs", "extra"));
		const script = join(p.base, "ask.ts");
		await writeFile(
			script,
			`import { borrowedPart } from ${JSON.stringify(resolve(import.meta.dir, "../../board-core/src/repository-pointer.ts"))};
console.log(borrowedPart(${JSON.stringify(p.git)}, ${JSON.stringify(p.git)})?.reason ?? "taken");
`,
		);
		const r = Bun.spawnSync(withProcAt(proc, [process.execPath, script]), {
			env: ENV,
		});
		expect([r.stdout.toString().trim(), r.stderr.toString()]).toEqual([
			"link-process",
			"",
		]);
	});
});
