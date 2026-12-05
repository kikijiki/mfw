/**
 * Only a proven absence is nothing there. git reaches places by shorter ways
 * than mfw, from inside a folder and a link at a time, so a lookup of mfw's
 * that fails for any other reason leaves open what git would find, and is
 * refused. Everything is a throwaway repository, and the only effect outside
 * one is a canary file that git or its filter writes to.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
	boardFiles,
	errorText,
	judgeBoardLinks,
	RefusedPathError,
} from "@mfw/board-core";
import pino from "pino";
import {
	longWay,
	removeLongWays,
} from "../../board-core/test/support/long-way.ts";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import { boot } from "../src/boot.ts";
import { git } from "../src/git.ts";
import { gitlinksOf } from "../src/host-git/gitlinks.ts";
import { isRunWorkspacePath } from "../src/host-git/legacy-guard.ts";
import { resolveReal } from "../src/host-git/paths.ts";
import { repoConfigRefusal } from "../src/host-git/repo-config.ts";
import { findRepository } from "../src/host-git/repository.ts";
import { silentLogger } from "../src/log.ts";
import { isOwnRunPath } from "../src/ownership.ts";
import type { Orchestrator } from "../src/services.ts";

setDefaultTimeout(60_000);

const running: Orchestrator[] = [];
const locked: string[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
	removeLongWays();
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

const CANARY = "# canary\n";

interface Laid {
	base: string;
	project: string;
	canary: string;
}

async function laid(): Promise<Laid> {
	const base = await temp("mfw-look-");
	const project = await repository(join(base, "project"), { "p.txt": "p\n" });
	const canary = join(base, "CANARY");
	await writeFile(canary, CANARY);
	expect(await readFile(canary, "utf8")).toBe(CANARY);
	return { base, project, canary };
}

const untouched = async (p: Laid) =>
	(await readFile(p.canary, "utf8")) === CANARY;

const audit = async (folder: string) => {
	const r = await repoConfigRefusal(folder, { stores: true });
	return r ? (r.error?.reason ?? "keys") : "taken";
};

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

const refusalOf = (call: () => unknown): Promise<string> =>
	Promise.resolve()
		.then(call)
		.then(
			() => "allowed",
			(e) => (e instanceof RefusedPathError ? e.reason : `${e}`),
		);

/** A recorded repository `sub`, whose filter appends to the canary. */
async function nested(): Promise<Laid & { sub: string }> {
	const p = await laid();
	sh(
		p.project,
		`mkdir sub
(cd sub && git init -q -b main && echo a > a.txt && git add a.txt && git commit -qm inner)
git add sub
git commit -qm gitlink
git --git-dir=sub/.git config filter.mark.clean "sh -c 'echo ran >> $1; cat'"
echo '* filter=mark' > sub/.git/info/attributes
touch -d '2001-01-01' sub/a.txt`,
		p.canary,
	);
	return { ...p, sub: join(p.project, "sub") };
}

describe("a nested repository behind a way longer than the system takes", () => {
	async function deep() {
		const p = await nested();
		longWay(p.sub, ".git", "g", 'mv "$top/.git" g');
		return p;
	}

	test("is refused, and nothing its config names runs", async () => {
		const control = await deep();
		sh(control.project, "git status --porcelain >/dev/null 2>&1");
		expect(await untouched(control)).toBe(false);

		const p = await deep();
		expect(await audit(p.project)).toBe("git-part-unread");
		const r = await git(["status", "--porcelain"], p.project);
		expect(r.exitCode).toBe(128);
		expect(r.stderr).toContain("ENAMETOOLONG");
		expect(await attaching(p.project)).toContain("could not read something");
		expect(await untouched(p)).toBe(true);
	});
});

describe("a nested repository whose .git cannot be looked up", () => {
	for (const [name, to, reason] of [
		["a loop of links", "again", "link-loop"],
		["a name longer than the system takes", "n".repeat(300), "git-part-unread"],
		["a folder that may not be searched", "locked/x", "git-part-unread"],
	] as const) {
		test(`is refused, never taken for none: ${name}`, async () => {
			const p = await nested();
			sh(p.sub, 'mv .git .kept && ln -s "$1" .git', to);
			if (to === "again") symlinkSync(".git", join(p.sub, "again"));
			if (to.startsWith("locked")) {
				mkdirSync(join(p.sub, "locked"));
				chmodSync(join(p.sub, "locked"), 0);
				locked.push(join(p.sub, "locked"));
			}
			expect(await audit(p.project)).toBe(reason);
			const r = await git(["status", "--porcelain"], p.project);
			expect(r.exitCode).toBe(128);
			expect(r.stderr).toStartWith("mfw will not use git on this project");
			expect(r.stderr).toContain(`in: “${p.sub}”`);
			expect(r.stderr).toContain("git rm --cached");
		});
	}

	test("is nothing there where that is proven, as git has it", async () => {
		const p = await nested();
		sh(p.sub, "mv .git .kept && ln -s nowhere .git");
		expect(await audit(p.project)).toBe("taken");
		sh(p.sub, "ln -sfn a.txt/x .git");
		expect(await audit(p.project)).toBe("taken");
		rmSync(p.sub, { recursive: true });
		expect(await audit(p.project)).toBe("taken");
		writeFileSync(p.sub, "a file where the repository was\n");
		expect(await audit(p.project)).toBe("taken");
	});
});

/** A project that records a repository it never filled, as after a plain clone. */
async function cloned(): Promise<Laid> {
	const p = await laid();
	sh(
		p.project,
		`git update-index --add --cacheinfo 160000,1111111111111111111111111111111111111111,vendor/lib
git commit -qm gitlink
mkdir -p vendor/lib`,
	);
	return p;
}

describe("a recorded repository with a plain file in the way, which proves nothing is there", () => {
	for (const [name, change] of [
		["its parent is a file", "rm -r vendor && echo f > vendor"],
		[
			"so, and staged",
			"git rm -q --cached vendor/lib && rm -r vendor && echo f > vendor && git add vendor",
		],
		[
			"so, after git rm",
			"git rm -q vendor/lib && rm -rf vendor && echo f > vendor",
		],
		["its parent is a link to a file", "rm -r vendor && ln -s p.txt vendor"],
		["a fifo stands at its path", "rmdir vendor/lib && mkfifo vendor/lib"],
	] as const) {
		test(`is taken, as git takes it: ${name}`, async () => {
			const p = await cloned();
			sh(p.project, change);
			sh(p.project, "git status --porcelain >/dev/null");
			expect(await audit(p.project)).toBe("taken");
			const r = await git(["status", "--porcelain"], p.project);
			expect([r.exitCode, r.stderr]).toEqual([0, ""]);
		});
	}

	test("a link to a file at its path is left for git to say", async () => {
		const p = await cloned();
		sh(p.project, "rmdir vendor/lib && ln -s ../p.txt vendor/lib");
		expect(await audit(p.project)).toBe("taken");
	});
});

describe("a recorded repository below a way that is barred", () => {
	const forget = "git rm -q --cached vendor/lib && git commit -qm gone";
	for (const [state, bar, said, mends] of [
		[
			"a link that goes round",
			"rm -r vendor && ln -s vendor vendor",
			"go round in a loop",
			["rm vendor", forget],
		],
		[
			"a folder that may not be searched",
			"chmod 0 vendor",
			"could not read something",
			["chmod 700 vendor", `${forget} && chmod 700 vendor`],
		],
	] as const) {
		for (const [i, mend] of mends.entries()) {
			const way = i === 0 ? "mending the way" : "no longer recording it";
			test(`is refused, and ${way} works: ${state}`, async () => {
				const p = await cloned();
				sh(p.project, bar);
				if (bar.startsWith("chmod")) locked.push(join(p.project, "vendor"));
				const r = await git(["status", "--porcelain"], p.project);
				expect(r.exitCode).toBe(128);
				expect(r.stderr).toStartWith("mfw will not use git on this project");
				expect(r.stderr).toContain(said);
				expect(r.stderr).toContain(`in: “${join(p.project, "vendor", "lib")}”`);
				sh(p.project, mend);
				const after = await git(["status", "--porcelain"], p.project);
				expect([after.exitCode, after.stderr]).toEqual([0, ""]);
			});
		}
	}
});

describe("a recorded repository below a parent that leads through /proc", () => {
	// As git follows it, from the work tree, there is something; as mfw's own
	// process would, nothing.
	for (const target of ["/proc/self/cwd/hidden", "/proc/self/cwd/p.txt"]) {
		test(`is refused before anything is looked up there: ${target.slice(15)}`, async () => {
			const p = await cloned();
			sh(
				p.project,
				'rm -r vendor && mkdir -p hidden/lib && ln -s "$1" vendor',
				target,
			);
			expect(await audit(p.project)).toBe("link-process");
		});
	}
});

describe("the question of which repository git takes", () => {
	// `config` and `init` ask only this, with no search beside it.
	test("is refused for a folder that cannot be looked up, not answered with none", async () => {
		const p = await laid();
		symlinkSync("round", join(p.base, "round"));
		const r = await git(["config", "--list"], join(p.base, "round"));
		expect(r.exitCode).toBe(128);
		expect(r.stderr).toStartWith("mfw will not use git in that folder");
		const found = await findRepository(join(p.base, "round"), ENV);
		expect("refusal" in found && found.refusal.reason).toBe("git-part-unread");
		expect(await findRepository(join(p.project, "p.txt", "x"), ENV)).toEqual({
			repository: null,
		});
	});
});

describe("a link that may lead out of a git directory", () => {
	for (const name of ["hooks", "info/exclude"]) {
		for (const [what, to] of [
			["goes round", basename(name)],
			["passes through a file", name === "hooks" ? "HEAD/x" : "../HEAD/x"],
		] as const) {
			test(`is taken where it ${what}, reaching nothing: ${name}`, async () => {
				const p = await laid();
				const link = join(p.project, ".git", name);
				rmSync(link, { recursive: true, force: true });
				symlinkSync(to, link);
				expect(await audit(p.project)).toBe("taken");
			});
		}
	}
});

describe("other lookups an audit rests on", () => {
	test("an index that cannot be looked at is not one that records nothing", async () => {
		const p = await nested();
		const found = {
			gitDir: join(p.project, ".git"),
			commonDir: join(p.project, ".git"),
			workTree: p.project,
		};
		const links = await gitlinksOf(found, {
			...ENV,
			GIT_INDEX_FILE: join(p.base, "n".repeat(300)),
		});
		expect("refusal" in links && links.refusal.reason).toBe("git-part-unread");
	});

	test("a .git that goes round, in a folder of the project, is not passed over", async () => {
		const p = await laid();
		mkdirSync(join(p.project, "docs"));
		symlinkSync(".git", join(p.project, "docs", ".git"));
		const refused = await repoConfigRefusal(join(p.project, "docs"));
		expect(refused?.error?.reason).toBe("git-part-unread");
		expect(refused?.message).toStartWith("mfw will not use git in that folder");
	});

	test("a .git that goes through /proc and to nothing is still seen", async () => {
		const p = await laid();
		mkdirSync(join(p.project, "docs"));
		symlinkSync("/proc/self/cwd/no-such", join(p.project, "docs", ".git"));
		expect(await audit(join(p.project, "docs"))).toBe("link-process");
	});

	test("a path git could reach is not placed outside the run workspaces by guess", async () => {
		const p = await laid();
		const long = join(p.base, "n".repeat(300));
		expect(await refusalOf(() => resolveReal(long))).toBe("git-part-unread");
		const held = process.env.MFW_HOME;
		process.env.MFW_HOME = p.base;
		try {
			expect(await refusalOf(() => isRunWorkspacePath(long))).toBe(
				"git-part-unread",
			);
		} finally {
			if (held === undefined) delete process.env.MFW_HOME;
			else process.env.MFW_HOME = held;
		}
		for (const gone of [
			join(p.base, "not", "there"),
			join(p.canary, "below", "a", "file"),
		]) {
			expect(resolveReal(gone)).toBe(gone);
		}
	});

	test("a run's path that cannot be followed is not taken for the repository's own", async () => {
		const p = await laid();
		const places = { root: p.project, workspaceRoot: join(p.base, "ws") };
		expect(isOwnRunPath(join(p.project, "gone"), places)).toBe(true);
		expect(isOwnRunPath(join(p.project, "n".repeat(300)), places)).toBe(false);
	});
});

describe("a link in a board folder", () => {
	/** A board folder, in which `via` leads past a very long way to `/proc`. */
	async function boarded() {
		const root = await temp("mfw-look-board-");
		mkdirSync(join(root, "tasks"));
		writeFileSync(join(root, "tasks", "a.md"), "in\n");
		longWay(root, "via", "p", "ln -s /proc/self/cwd p");
		return root;
	}

	test("is not read through where it cannot be asked about", async () => {
		const root = await boarded();
		const board = boardFiles(root);
		const held = process.cwd();
		// mfw's own folder is inside the board, so its view of the link stays in.
		process.chdir(join(root, "tasks"));
		try {
			expect(await refusalOf(() => board.readText("via/a.md"))).toBe(
				"git-part-unread",
			);
			expect(await refusalOf(() => board.checkSync("via/a.md"))).toBe(
				"git-part-unread",
			);
		} finally {
			process.chdir(held);
		}
	});

	test("that leads a name longer than the system takes is refused, not read as nothing", async () => {
		const root = await temp("mfw-look-board-");
		symlinkSync("n".repeat(300), join(root, "via"));
		const board = boardFiles(root);
		expect(await refusalOf(() => board.readTextIfPresent("via"))).toBe(
			"git-part-unread",
		);
		expect(await refusalOf(() => board.checkSync("via"))).toBe(
			"git-part-unread",
		);
	});

	test("a path through a plain file reads as missing, by a link or without", async () => {
		const root = await temp("mfw-look-board-");
		writeFileSync(join(root, "a.md"), "in\n");
		symlinkSync("a.md/x", join(root, "via"));
		const board = boardFiles(root);
		for (const path of ["a.md/x", "via", "via/y", "none/x"]) {
			expect([path, await board.readTextIfPresent(path)]).toEqual([path, null]);
			expect([path, await board.statIfPresent(path)]).toEqual([path, null]);
			board.checkSync(path);
		}
		symlinkSync("later", join(root, "dangling"));
		expect(await board.readTextIfPresent("dangling")).toBeNull();
		board.checkSync("dangling");
	});

	test("on the way to a board folder is judged where a .git above it cannot be read", async () => {
		const base = await temp("mfw-look-board-");
		mkdirSync(join(base, "x"));
		mkdirSync(join(base, "elsewhere"));
		symlinkSync(".git", join(base, "x", ".git"));
		symlinkSync(join(base, "elsewhere"), join(base, "x", "board"));
		expect(
			await refusalOf(() => judgeBoardLinks(join(base, "x", "board"))),
		).toBe("board-link-unknown");
	});
});

describe("a refusal for a pointer through /proc", () => {
	test("says which file holds it", async () => {
		const p = await laid();
		const dot = join(p.project, ".git");
		writeFileSync(join(dot, "commondir"), `/proc/self/root${dot}\n`);
		const said = async (folder: string) =>
			(await repoConfigRefusal(folder))?.message ?? "taken";
		expect(await said(p.project)).toContain(`in: “${join(dot, "commondir")}”`);

		const kept = join(p.base, "kept");
		sh(
			p.base,
			`git clone -q --separate-git-dir="$1/store" project kept
git --git-dir="$1/store" config core.worktree "/proc/self/root$1/kept"`,
			p.base,
		);
		expect(await said(kept)).toContain(
			`in: “${join(p.base, "store", "config")}”`,
		);
		writeFileSync(
			join(kept, ".git"),
			`gitdir: /proc/self/root${p.base}/store\n`,
		);
		expect(await said(kept)).toContain(`in: “${join(kept, ".git")}”`);

		rmSync(join(dot, "commondir"));
		sh(p.project, 'git worktree add -q -b side "$1/side"', p.base);
		const record = join(dot, "worktrees", "side", "gitdir");
		writeFileSync(record, `/proc/self/root${p.base}/side/.git\n`);
		expect(await said(join(p.base, "side"))).toContain(`in: “${record}”`);
	});
});

describe("an attach that waits for another look through large-file stores", () => {
	test("says so in the server's log", async () => {
		const said: string[] = [];
		const o = await boot({
			projects: [],
			mfwHome: await temp("mfw-home-"),
			log: pino({ level: "info" }, { write: (line) => void said.push(line) }),
			autostart: false,
			hostLiveness: { inspect: async () => "live" as const },
		});
		running.push(o);
		const roots: string[] = [];
		for (const name of ["one", "two"]) {
			const root = await repository(join(await temp("mfw-look-queue-"), name), {
				"a.txt": "a\n",
			});
			for (let i = 0; i < 1500; i++) {
				mkdirSync(join(root, ".git", "lfs", "objects", `${i}`), {
					recursive: true,
				});
			}
			roots.push(root);
		}
		await Promise.all(
			roots.map((root, i) => o.attach({ name: `p${i}`, root })),
		);
		expect(
			said.filter((line) => line.includes("waiting for another look")).length,
		).toBeGreaterThan(0);
	});
});
