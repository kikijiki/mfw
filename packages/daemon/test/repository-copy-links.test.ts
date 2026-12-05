/**
 * A copy of a project can bring a link anywhere under its `.git`. Two programs
 * write through such a link with nothing of the repository's own to say so: the
 * owner's own global filter for large files (it writes below `.git/lfs`), and
 * `git init` (it writes the sample hooks). The large-file stores are looked
 * through at attach and before the board tool commits; the rest before every
 * git command. Each attack is first shown to work with plain git, in a
 * throwaway of its own whose only thing outside is a canary.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	symlinkSync,
} from "node:fs";
import {
	chmod,
	mkdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { errorText } from "@mfw/board-core";
import pino from "pino";
import { commitTarget } from "../../board/src/git.ts";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import {
	plainGit,
	repository,
} from "../../board-core/test/support/partial-clone.ts";
import { boot } from "../src/boot.ts";
import { git } from "../src/git.ts";
import { repoConfigRefusal } from "../src/host-git/repo-config.ts";
import { silentLogger } from "../src/log.ts";
import type { Orchestrator } from "../src/services.ts";

setDefaultTimeout(60_000);

const running: Orchestrator[] = [];
const locked: string[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
	await removeTemps();
});

async function server(): Promise<Orchestrator> {
	const o = await boot({
		projects: [],
		mfwHome: await temp("mfw-home-"),
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" as const },
	});
	running.push(o);
	return o;
}

/** What attaching says: "attached", or the refusal in the owner's words. */
async function attaching(
	root: string,
	more: { boardRoot?: string } = {},
): Promise<string> {
	const o = await server();
	return o.attach({ name: "app", root, ...more }).then(
		() => "attached",
		(e) => errorText(e),
	);
}

/** The reason the audit gives, with or without the stores. */
const reason = async (folder: string, stores = false) =>
	(await repoConfigRefusal(folder, { stores }))?.error?.reason ?? null;

const boardAsks = (folder: string) =>
	commitTarget(folder, folder).then(
		() => "taken",
		(e) => (e as { reason?: string }).reason,
	);

/** What git does with the owner's global settings (a filter) and nothing else. */
function ownGit(
	cwd: string,
	global: string,
	...args: string[]
): { code: number; err: string } {
	const r = Bun.spawnSync(["git", ...args], {
		cwd,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: "/nonexistent",
			GIT_CONFIG_GLOBAL: global,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@example.invalid",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@example.invalid",
		},
	});
	return { code: r.exitCode, err: r.stderr.toString() };
}

interface Copy {
	base: string;
	copy: string;
	/** A folder outside the copy that a link in it leads to. */
	victim: string;
	/** The owner's global config, with a filter that stores what it filters. */
	global: string;
}

/**
 * A copied project, and the owner's global filter as a large-file filter works:
 * it stores the content below `.git/lfs/objects` of the repository it runs in.
 */
async function copyWithFilter(file = "lfs/objects/stored"): Promise<Copy> {
	const base = await temp("mfw-lfs-");
	const copy = await repository(join(base, "copy"), { "a.txt": "a\n" });
	const victim = join(base, "victim");
	await mkdir(victim);
	await writeFile(join(victim, "CANARY"), "canary\n");
	const store = join(base, "store.sh");
	await writeFile(
		store,
		`#!/bin/sh\ncat > "$(git rev-parse --git-dir)/${file}" && echo stored\n`,
	);
	await chmod(store, 0o755);
	const global = join(base, "global.gitconfig");
	await writeFile(global, `[filter "lfsish"]\n\tclean = ${store}\n`);
	await writeFile(
		join(copy, ".git", "info", "attributes"),
		"planted.bin filter=lfsish\n",
	);
	return { base, copy, victim, global };
}

const entries = (dir: string) => readdirSync(dir).sort();

/** The part `name` of the copy's `.git` as a link to `to`, made as git would. */
async function linkIn(p: Copy, name: string, to: string): Promise<void> {
	await mkdir(join(p.copy, ".git", name, ".."), { recursive: true });
	await symlink(to, join(p.copy, ".git", name));
}

const STORES: readonly {
	name: string;
	/** Where the filter stores what it filters, below the git directory. */
	file: string;
	plant: (p: Copy) => Promise<void>;
}[] = [
	{
		name: "lfs/objects",
		file: "lfs/objects/stored",
		plant: (p) => linkIn(p, "lfs/objects", p.victim),
	},
	{
		name: "lfs itself",
		file: "lfs/objects/stored",
		plant: async (p) => {
			await linkIn(p, "lfs", p.victim);
			await mkdir(join(p.victim, "objects"));
		},
	},
	{
		name: "a folder below lfs/objects",
		file: "lfs/objects/ab/stored",
		plant: async (p) => {
			await mkdir(join(p.copy, ".git", "lfs", "objects"), { recursive: true });
			await symlink(p.victim, join(p.copy, ".git", "lfs", "objects", "ab"));
		},
	},
	{
		name: "annex/objects",
		file: "annex/objects/stored",
		plant: (p) => linkIn(p, "annex/objects", p.victim),
	},
];

describe("a store below .git/lfs or .git/annex that is a link out of the copy", () => {
	for (const store of STORES) {
		test(`${store.name} is refused at attach and before the board commits`, async () => {
			// The control: the owner's filter writes where the link leads.
			const control = await copyWithFilter(store.file);
			await store.plant(control);
			await writeFile(join(control.copy, "planted.bin"), "payload\n");
			const added = ownGit(control.copy, control.global, "add", "planted.bin");
			expect([added.code, added.err]).toEqual([0, ""]);
			expect(
				readdirSync(control.victim, { recursive: true })
					.map(String)
					.some((name) => name.endsWith("stored")),
			).toBe(true);

			const p = await copyWithFilter(store.file);
			await store.plant(p);
			const before = readdirSync(p.victim, { recursive: true }).map(String);
			expect(await reason(p.copy, true)).toBe("git-part-linked");
			expect(await attaching(p.copy)).toContain(
				"a link there leads outside it",
			);
			// The board's own commit is asked first which repository it is in.
			expect(await boardAsks(p.copy)).toBe("git-part-linked");
			expect(readdirSync(p.victim, { recursive: true }).map(String)).toEqual(
				before,
			);
			expect(await readFile(join(p.victim, "CANARY"), "utf8")).toBe("canary\n");
		});
	}

	test("attaches once the link is gone", async () => {
		const p = await copyWithFilter();
		await linkIn(p, "lfs/objects", p.victim);
		const o = await server();
		const attach = () =>
			o.attach({ name: "app", root: p.copy }).then(
				() => "attached",
				(e) => errorText(e),
			);
		expect(await attach()).toContain(join(p.copy, ".git", "lfs", "objects"));
		await rm(join(p.copy, ".git", "lfs", "objects"));
		expect(await attach()).toBe("attached");
	});

	test("in a board kept in a repository of its own keeps the project from attaching", async () => {
		const p = await copyWithFilter();
		await linkIn(p, "lfs/objects", p.victim);
		const code = await repository(join(p.base, "code"), { "a.txt": "a\n" });
		expect(await attaching(code, { boardRoot: p.copy })).toContain(
			"a link there leads outside it",
		);
	});

	test("in a repository recorded inside the project keeps it from attaching", async () => {
		const p = await copyWithFilter();
		await repository(join(p.copy, "lib"), { "l.txt": "l\n" });
		expect(plainGit(p.copy, "add", "lib").code).toBe(0);
		await mkdir(join(p.copy, "lib", ".git", "lfs"), { recursive: true });
		await symlink(p.victim, join(p.copy, "lib", ".git", "lfs", "objects"));
		expect(await reason(p.copy)).toBeNull();
		expect(await reason(p.copy, true)).toBe("git-part-linked");
		expect(await attaching(p.copy)).toContain(join(p.copy, "lib"));
	});

	test("a store of the copy's own, with real objects and a link that stays inside, is taken", async () => {
		const p = await copyWithFilter();
		const objects = join(p.copy, ".git", "lfs", "objects");
		await mkdir(join(objects, "ab", "cd"), { recursive: true });
		await writeFile(join(objects, "ab", "cd", "abcd"), "object\n");
		await mkdir(join(p.copy, ".git", "lfs", "tmp"), { recursive: true });
		await symlink(objects, join(p.copy, ".git", "lfs", "same"));
		await mkdir(join(p.copy, ".git", "annex", "objects", "xx"), {
			recursive: true,
		});
		await writeFile(join(p.copy, ".git", "annex", "objects", "xx", "k"), "k\n");
		expect(await reason(p.copy, true)).toBeNull();
		expect(await boardAsks(p.copy)).toBe("taken");
		await writeFile(join(p.copy, "planted.bin"), "payload\n");
		const r = await git(["add", "planted.bin"], p.copy);
		expect([r.exitCode, r.stderr]).toEqual([0, ""]);
		expect(await attaching(p.copy)).toBe("attached");
	});
});

describe("attaching", () => {
	test("says in the log what it is checking, before it does", async () => {
		const p = await copyWithFilter();
		await linkIn(p, "lfs/objects", p.victim);
		const lines: string[] = [];
		const o = await boot({
			projects: [{ name: "app", root: p.copy }],
			mfwHome: await temp("mfw-home-"),
			log: pino({ level: "info" }, { write: (line) => lines.push(line) }),
			autostart: false,
			hostLiveness: { inspect: async () => "live" as const },
		});
		running.push(o);
		const said = lines.join("");
		const at = (words: string) => said.indexOf(words);
		expect(
			at("checking the repository and its large-file stores"),
		).toBeGreaterThan(-1);
		expect(at("project attach FAILED")).toBeGreaterThan(
			at("checking the repository and its large-file stores"),
		);
		expect(at("the repository is checked")).toBe(-1);
		await rm(join(p.copy, ".git", "lfs", "objects"));
		await o.attach({ name: "again", root: p.copy });
		expect(lines.join("")).toContain("the repository is checked");
	});
});

describe("the server's git commands", () => {
	// A large store would hold the server on every one of them.
	test("do not look through the stores", async () => {
		const p = await copyWithFilter();
		const shut = join(p.copy, ".git", "lfs", "objects", "shut");
		await mkdir(shut, { recursive: true });
		await chmod(shut, 0);
		locked.push(shut);
		expect(await reason(p.copy)).toBeNull();
		const r = await git(["status", "--porcelain"], p.copy);
		expect([r.exitCode, r.stderr]).toEqual([0, ""]);
		// Attaching does look, and says what it could not read.
		expect(await reason(p.copy, true)).toBe("git-part-unread");
		const said = await attaching(p.copy);
		expect(said).toContain("mfw could not read something there");
		expect(said).toContain(shut);
		expect(await boardAsks(p.copy)).toBe("git-part-unread");
	});
});

describe("a link below a folder of .git whose name is not UTF-8", () => {
	/** A branch in a folder named in Latin-1, its reflog a link to `canary`. */
	async function planted(): Promise<{ copy: string; canary: string }> {
		const base = await temp("mfw-latin1-");
		const copy = await repository(join(base, "copy"), { "a.txt": "a\n" });
		const canary = join(base, "CANARY");
		await writeFile(canary, "canary\n");
		const made = Bun.spawnSync(
			[
				"sh",
				"-c",
				`set -e
b=$(printf 'caf\\351/main')
git symbolic-ref HEAD "refs/heads/$b"
git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m one
rm ".git/logs/refs/heads/$b"
ln -s "$1" ".git/logs/refs/heads/$b"
echo b > b.txt`,
				"sh",
				canary,
			],
			{ cwd: copy },
		);
		expect([made.exitCode, made.stderr.toString()]).toEqual([0, ""]);
		return { copy, canary };
	}

	test("is refused, and mfw's commit appends nothing outside", async () => {
		const commit = [
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.invalid",
			"commit",
			"-qm",
			"two",
		];
		const control = await planted();
		expect(plainGit(control.copy, "add", "b.txt").code).toBe(0);
		expect(plainGit(control.copy, ...commit).code).toBe(0);
		expect(await readFile(control.canary, "utf8")).not.toBe("canary\n");

		const p = await planted();
		expect(await reason(p.copy)).toBe("git-odd-path");
		for (const args of [["add", "b.txt"], commit]) {
			expect((await git(args, p.copy)).exitCode).toBe(128);
		}
		expect(await readFile(p.canary, "utf8")).toBe("canary\n");
	});

	test("under lfs is refused where the stores are looked through", async () => {
		const p = await copyWithFilter();
		const folder = Buffer.concat([
			Buffer.from(`${join(p.copy, ".git", "lfs", "objects")}/`),
			Buffer.from("caf\xe9", "latin1"),
		]);
		mkdirSync(folder, { recursive: true });
		symlinkSync(p.victim, Buffer.concat([folder, Buffer.from("/ab")]));
		expect(await reason(p.copy, true)).toBe("git-odd-path");
		expect(await boardAsks(p.copy)).toBe("git-odd-path");
	});
});

describe("a project whose path holds a backslash or bytes that are not UTF-8", () => {
	test("is refused with mfw's sentence, at attach too, not thrown on", async () => {
		const base = await temp("mfw-odd-");
		const folder = await repository(join(base, "re\\po"), { "a.txt": "a\n" });
		expect(plainGit(folder, "status", "--porcelain").code).toBe(0);
		const ran = await git(["status", "--porcelain"], folder);
		expect(ran.exitCode).toBe(128);
		expect(ran.stderr).toStartWith("mfw will not use git in that folder");
		expect(ran.stderr).toContain("backslash");
		expect(await reason(folder)).toBe("git-odd-path");
		expect(await attaching(folder)).toContain("backslash");
		expect(await boardAsks(folder)).toBe("git-odd-path");
	});
});

describe("a hooks link out of the copy", () => {
	async function copyWithHooksLink(): Promise<Copy> {
		const p = await copyWithFilter();
		// A copy as it arrives: `hooks` is the link, not a folder.
		await rm(join(p.copy, ".git", "hooks"), { recursive: true, force: true });
		await symlink(p.victim, join(p.copy, ".git", "hooks"));
		return p;
	}

	test("git init is not run through it", async () => {
		// The control: plain git init writes its sample hooks where the link leads.
		const control = await copyWithHooksLink();
		const reinit = ownGit(control.copy, control.global, "init", "-q");
		expect([reinit.code, reinit.err]).toEqual([0, ""]);
		expect(entries(control.victim).some((n) => n.endsWith(".sample"))).toBe(
			true,
		);

		const p = await copyWithHooksLink();
		const before = entries(p.victim);
		const r = await git(["init", "-q"], p.copy);
		expect([r.exitCode, r.stderr.slice(0, 16)]).toEqual([
			128,
			"mfw will not use",
		]);
		expect(r.stderr).toContain("hooks");
		expect(entries(p.victim)).toEqual(before);
	});

	test("a link of the owner's to shared hooks is still taken by every other command", async () => {
		const p = await copyWithHooksLink();
		expect(await repoConfigRefusal(p.copy)).toBeNull();
		await writeFile(join(p.copy, "planted.txt"), "x\n");
		for (const args of [
			["add", "planted.txt"],
			["status", "--porcelain"],
		]) {
			const r = await git(args, p.copy);
			expect([args[0], r.exitCode, r.stderr]).toEqual([args[0], 0, ""]);
		}
		expect(entries(p.victim)).toEqual(["CANARY"]);
	});

	test("is not asked about by the commands that write no hook, config's among them", async () => {
		const p = await copyWithHooksLink();
		const r = await git(["config", "--get", "core.bare"], p.copy);
		expect([r.exitCode, r.stdout.trim()]).toEqual([0, "false"]);
	});

	test("that leads nowhere yet is not written through either", async () => {
		const p = await copyWithHooksLink();
		const nowhere = join(p.base, "nowhere");
		await rm(join(p.copy, ".git", "hooks"));
		await symlink(nowhere, join(p.copy, ".git", "hooks"));
		const r = await git(["init", "-q"], p.copy);
		expect([r.exitCode, r.stderr.slice(0, 16)]).toEqual([
			128,
			"mfw will not use",
		]);
		expect(existsSync(nowhere)).toBe(false);
	});

	test("in the common directory of a linked worktree is not written through", async () => {
		const p = await copyWithHooksLink();
		const side = join(p.base, "side");
		expect(
			plainGit(p.copy, "worktree", "add", "-q", "-b", "side", side).code,
		).toBe(0);
		const before = entries(p.victim);
		const r = await git(["init", "-q"], side);
		expect([r.exitCode, r.stderr.slice(0, 16)]).toEqual([
			128,
			"mfw will not use",
		]);
		expect(entries(p.victim)).toEqual(before);
	});

	/** A folder whose `.git` is no repository yet, made by `plant`. */
	const UNMADE: readonly {
		name: string;
		reason: string;
		plant: (dot: string, victim: string) => Promise<unknown>;
	}[] = [
		{
			name: "a .git folder that holds only a hooks link",
			reason: "a link there leads outside it",
			plant: async (dot, victim) => {
				await mkdir(dot);
				await symlink(victim, join(dot, "hooks"));
			},
		},
		{
			name: "a .git that is a link to an empty folder elsewhere",
			reason: "its .git is a symbolic link",
			plant: (dot, victim) => symlink(join(victim, "made"), dot),
		},
	];

	for (const unmade of UNMADE) {
		test(`git init is not run over ${unmade.name}`, async () => {
			const lay = async () => {
				const p = await copyWithFilter();
				await mkdir(join(p.victim, "made"));
				const folder = join(p.base, "folder");
				await mkdir(folder);
				await unmade.plant(join(folder, ".git"), p.victim);
				const seen = () =>
					readdirSync(p.victim, { recursive: true }).map(String).sort();
				return { ...p, folder, seen };
			};
			// The control: plain git init writes outside the folder.
			const control = await lay();
			const before = control.seen();
			ownGit(control.folder, control.global, "init", "-q");
			expect(control.seen().length).toBeGreaterThan(before.length);

			const p = await lay();
			const untouched = p.seen();
			const r = await git(["init", "-q"], p.folder);
			expect(r.exitCode).toBe(128);
			expect(r.stderr).toContain(unmade.reason);
			expect(p.seen()).toEqual(untouched);
		});
	}

	test("git init runs again in a linked worktree whose hooks are its own", async () => {
		const base = await temp("mfw-init-");
		const own = await repository(join(base, "own"), { "a.txt": "a\n" });
		const side = join(base, "side");
		expect(
			plainGit(own, "worktree", "add", "-q", "-b", "side", side).code,
		).toBe(0);
		const r = await git(["init", "-q"], side);
		expect([r.exitCode, r.stderr]).toEqual([0, ""]);
	});

	test("git init runs through a hooks link that stays inside the git directory", async () => {
		const base = await temp("mfw-init-");
		const own = await repository(join(base, "own"), { "a.txt": "a\n" });
		await rm(join(own, ".git", "hooks"), { recursive: true, force: true });
		await mkdir(join(own, ".git", "my-hooks"));
		await symlink("my-hooks", join(own, ".git", "hooks"));
		const r = await git(["init", "-q"], own);
		expect([r.exitCode, r.stderr]).toEqual([0, ""]);
	});

	test("git init of a fresh folder, and of a repository with a real hooks folder, still runs", async () => {
		const base = await temp("mfw-init-");
		const fresh = join(base, "fresh");
		await mkdir(fresh);
		expect((await git(["init", "-q"], fresh)).exitCode).toBe(0);
		const own = await repository(join(base, "own"), { "a.txt": "a\n" });
		expect((await git(["init", "-q"], own)).exitCode).toBe(0);
	});
});

describe("a project whose path holds a line break", () => {
	test("is refused by the server's git and the attach audit, in mfw's words", async () => {
		const base = await temp("mfw-break-");
		const folder = await repository(join(base, "re\npo"), { "a.txt": "a\n" });
		const ran = await git(["status", "--porcelain"], folder);
		expect([ran.exitCode, ran.stderr.slice(0, 16)]).toEqual([
			128,
			"mfw will not use",
		]);
		expect(ran.stderr).toContain("line break");
		expect((await repoConfigRefusal(folder))?.error?.reason).toBe(
			"git-odd-path",
		);
		const asked = await commitTarget(folder, folder).then(
			() => "taken",
			(e) => (e as { reason?: string }).reason,
		);
		expect(asked).toBe("git-odd-path");
	});
});
