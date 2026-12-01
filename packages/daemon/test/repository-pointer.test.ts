/**
 * A `.git` that leads elsewhere, or a part of one that does, is content a copy
 * of a project can bring. mfw runs no git through such a pointer unless the
 * repository it leads to records that very folder as its own. Each attack here
 * is first shown to work with plain git, in a throwaway of its own.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import {
	mkdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { errorText } from "@mfw/board-core";
import { scanRoot } from "../../board-core/src/scan.ts";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import {
	plainGit,
	repository,
} from "../../board-core/test/support/partial-clone.ts";
import { git } from "../src/git.ts";
import { repoConfigRefusal } from "../src/host-git/repo-config.ts";
import { HostGit } from "../src/host-git/runner.ts";
import { seedWorkspace } from "../src/run-workspace/seed.ts";

setDefaultTimeout(60_000);

afterEach(async () => {
	await removeTemps();
});

const SECRET = "the other repository's secret\n";

function must(cwd: string, ...args: string[]): string {
	const r = plainGit(cwd, "-c", "protocol.file.allow=always", ...args);
	if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
	return r.out;
}

/**
 * Every entry below `dir` with a hash of what it holds: one string. Not git's
 * lock files: the maintenance plain git starts after a commit takes one and
 * drops it again, whenever it gets to it.
 */
function fingerprint(dir: string): string {
	const out: string[] = [];
	const walk = (at: string) => {
		for (const e of readdirSync(at, { withFileTypes: true })) {
			const path = join(at, e.name);
			if (e.name.endsWith(".lock")) continue;
			if (e.isDirectory()) walk(path);
			else if (e.isSymbolicLink()) out.push(`${path} -> ${readlinkSync(path)}`);
			else out.push(`${path} ${Bun.hash(readFileSync(path))}`);
		}
	};
	walk(dir);
	return out.sort().join("\n");
}

interface Pair {
	base: string;
	/** Somebody's repository, which nothing in `copy` may reach. */
	other: string;
	/** The copied project, as it arrives. */
	copy: string;
	/** The blob only `other` has. */
	secret: string;
	/** A file outside both, for a link to lead to. */
	outside: string;
}

async function pair(): Promise<Pair> {
	const base = await temp("mfw-pointer-");
	const other = await repository(join(base, "other"), { "secret.txt": SECRET });
	const copy = await repository(join(base, "copy"), { "copy.txt": "copy\n" });
	const outside = join(base, "outside.txt");
	await writeFile(outside, "outside\n");
	const secret = must(other, "rev-parse", "HEAD:secret.txt");
	return { base, other, copy, secret, outside };
}

/** `.git` of `folder` replaced by a file that names `to`. */
async function gitFile(folder: string, to: string): Promise<void> {
	await rm(join(folder, ".git"), { recursive: true, force: true });
	await writeFile(join(folder, ".git"), `gitdir: ${to}\n`);
}

/** The part `name` of the copy's `.git` replaced by a link to `to`. */
async function linkPart(p: Pair, name: string, to: string): Promise<void> {
	await rm(join(p.copy, ".git", name), { recursive: true, force: true });
	await mkdir(join(p.copy, ".git", name, ".."), { recursive: true });
	await symlink(to, join(p.copy, ".git", name));
}

const theirs = (p: Pair, name: string) => join(p.other, ".git", name);

/** What plain git does through the pointer: writes the other, or reads it. */
type Effect = "writes" | "reads";

interface Attack {
	name: string;
	reason: string;
	effect: Effect;
	/** Arranges the pointer; answers what it leads to, where that is not `other`. */
	plant: (p: Pair) => Promise<unknown>;
}

const targetOf = (planted: unknown, p: Pair): string =>
	typeof planted === "string" ? planted : p.other;

const ATTACKS: readonly Attack[] = [
	{
		name: "a .git that is a link to another repository's .git",
		reason: "git-linked",
		effect: "writes",
		plant: async (p) => {
			await rm(join(p.copy, ".git"), { recursive: true });
			await symlink(theirs(p, ""), join(p.copy, ".git"));
		},
	},
	{
		// Git then answers with no work tree.
		name: "a .git that is a link to another bare repository",
		reason: "git-linked",
		effect: "reads",
		plant: async (p) => {
			must(p.base, "clone", "-q", "--bare", p.other, join(p.base, "bare.git"));
			await rm(join(p.copy, ".git"), { recursive: true });
			await symlink(join(p.base, "bare.git"), join(p.copy, ".git"));
		},
	},
	{
		name: "a .git file naming another repository's .git",
		reason: "git-unproven",
		effect: "writes",
		plant: (p) => gitFile(p.copy, "../other/.git"),
	},
	{
		name: "a .git file naming another repository's linked worktree",
		reason: "git-other-folder",
		effect: "writes",
		plant: async (p) => {
			must(
				p.other,
				"worktree",
				"add",
				"-q",
				"-b",
				"side",
				join(p.base, "side"),
			);
			await gitFile(p.copy, "../other/.git/worktrees/side");
		},
	},
	{
		// A record of a worktree that its repository never made: an archive can
		// bring it beside the project, naming the project back.
		name: "a worktree record the other repository does not hold",
		reason: "git-unproven",
		effect: "writes",
		plant: async (p) => {
			const record = join(p.base, "record");
			await mkdir(record);
			await writeFile(join(record, "commondir"), `${theirs(p, "")}\n`);
			await writeFile(join(record, "gitdir"), `${join(p.copy, ".git")}\n`);
			await writeFile(join(record, "HEAD"), "ref: refs/heads/main\n");
			await gitFile(p.copy, "../record");
		},
	},
	{
		name: "a .git file naming another bare repository",
		reason: "git-unproven",
		effect: "reads",
		plant: async (p) => {
			must(p.base, "clone", "-q", "--bare", p.other, join(p.base, "bare.git"));
			await gitFile(p.copy, "../bare.git");
		},
	},
	{
		name: "a .git file naming another repository's separate git directory",
		reason: "git-unproven",
		effect: "writes",
		plant: async (p) => {
			const theirsTree = join(p.base, "their-tree");
			must(
				p.base,
				"clone",
				"-q",
				`--separate-git-dir=${join(p.base, "their-store")}`,
				p.other,
				theirsTree,
			);
			await gitFile(p.copy, "../their-store");
			return join(p.base, "their-store");
		},
	},
	{
		name: "a .git file naming a submodule's git directory",
		reason: "git-other-folder",
		effect: "writes",
		plant: async (p) => {
			const up = await repository(join(p.base, "up"), { "u.txt": "u\n" });
			must(p.other, "submodule", "--quiet", "add", up, "sub");
			must(p.other, "commit", "-qm", "sub");
			await gitFile(p.copy, "../other/.git/modules/sub");
		},
	},
	{
		name: "a commondir file naming another repository",
		reason: "git-commondir",
		effect: "writes",
		plant: (p) =>
			writeFile(join(p.copy, ".git", "commondir"), `${theirs(p, "")}\n`),
	},
	{
		name: "an objects folder linked into another repository",
		reason: "git-part-linked",
		effect: "writes",
		plant: (p) => linkPart(p, "objects", theirs(p, "objects")),
	},
	{
		name: "an index linked into another repository",
		reason: "git-part-linked",
		effect: "writes",
		plant: (p) => linkPart(p, "index", theirs(p, "index")),
	},
	{
		name: "a logs folder linked into another repository",
		reason: "git-part-linked",
		effect: "writes",
		plant: (p) => linkPart(p, "logs", theirs(p, "logs")),
	},
	{
		name: "refs and objects linked into another repository",
		reason: "git-part-linked",
		effect: "writes",
		plant: async (p) => {
			await linkPart(p, "refs", theirs(p, "refs"));
			await linkPart(p, "objects", theirs(p, "objects"));
		},
	},
	{
		name: "a reflog that is a link to a file not there yet",
		reason: "git-part-linked",
		effect: "writes",
		plant: (p) =>
			linkPart(p, "logs/refs/heads/main", join(p.other, "created-by-git")),
	},
	{
		name: "a message file that is a link to another file",
		reason: "git-part-linked",
		effect: "writes",
		plant: (p) => linkPart(p, "COMMIT_EDITMSG", theirs(p, "description")),
	},
	{
		name: "borrowed objects (alternates)",
		reason: "git-borrowed-objects",
		effect: "reads",
		plant: async (p) => {
			await mkdir(join(p.copy, ".git", "objects", "info"), { recursive: true });
			await writeFile(
				join(p.copy, ".git", "objects", "info", "alternates"),
				`${theirs(p, "objects")}\n`,
			);
		},
	},
];

const refusalOf = async (folder: string) => {
	const refused = await repoConfigRefusal(folder);
	return refused ? (refused.error?.reason ?? refused.message) : null;
};

describe("a pointer that nothing shows to be this folder's", () => {
	for (const attack of ATTACKS) {
		test(`${attack.name} is not used`, async () => {
			// The control: plain git goes through the pointer.
			const control = await pair();
			const reached = targetOf(await attack.plant(control), control);
			const before = fingerprint(reached);
			await writeFile(join(control.copy, "planted.txt"), "from the copy\n");
			if (attack.effect === "writes") {
				plainGit(control.copy, "add", "-A");
				plainGit(control.copy, "commit", "-qm", "from the copy");
				expect(fingerprint(reached)).not.toBe(before);
			} else {
				expect(
					plainGit(control.copy, "cat-file", "-p", control.secret).out,
				).toBe(SECRET.trim());
			}

			const p = await pair();
			const target = targetOf(await attack.plant(p), p);
			const theirsBefore = fingerprint(target);
			await writeFile(join(p.copy, "planted.txt"), "from the copy\n");
			expect(await refusalOf(p.copy)).toBe(attack.reason);
			for (const args of [
				["add", "-A"],
				["commit", "-qm", "from the copy"],
				["cat-file", "-p", p.secret],
				["log", "--oneline", "-3"],
			]) {
				// The output of a call that failed cannot be read at all.
				const r = await git(args, p.copy);
				expect([args[0], r.exitCode]).toEqual([args[0], 128]);
				expect(r.stderr).toStartWith("mfw will not use");
			}
			expect(fingerprint(target)).toBe(theirsBefore);
			expect(await readFile(p.outside, "utf8")).toBe("outside\n");
		});
	}

	test("a plain .git folder may still not set core.worktree, even to its own", async () => {
		const p = await pair();
		must(p.copy, "config", "core.worktree", "..");
		const refused = await repoConfigRefusal(p.copy);
		expect(refused?.keys).toEqual(["core.worktree"]);
	});

	test("neither config nor init is run through such a pointer", async () => {
		const p = await pair();
		await gitFile(p.copy, "../other/.git");
		const before = fingerprint(p.other);
		for (const args of [
			["config", "user.name", "written through the copy"],
			["config", "--get", "core.bare"],
			["init", "-q"],
		]) {
			const r = await git(args, p.copy);
			expect([args[0], r.exitCode]).toEqual([args[0], 128]);
			expect(r.stderr).toStartWith("mfw will not use");
		}
		expect(fingerprint(p.other)).toBe(before);
		// A repository whose keys are not on the list is still one to repair.
		const own = await repository(join(p.base, "own"), { "a.txt": "a\n" });
		must(own, "config", "alias.x", "status");
		expect((await git(["config", "--unset", "alias.x"], own)).exitCode).toBe(0);
		const fresh = join(p.base, "fresh");
		await mkdir(fresh);
		expect((await git(["init", "-q"], fresh)).exitCode).toBe(0);
	});

	test("a folder inside the project whose .git names the project's own is not gone into", async () => {
		const p = await pair();
		await mkdir(join(p.copy, "lib"));
		await writeFile(join(p.copy, "lib", ".git"), "gitdir: ../.git\n");
		// `switch` goes into every folder with a `.git`.
		const r = await git(["switch", "-c", "next"], p.copy);
		expect(r.exitCode).toBe(128);
		expect(r.stderr).toStartWith("mfw will not use");
		expect(r.stderr).toContain(join(p.copy, "lib"));
		expect(must(p.copy, "branch", "--show-current")).toBe("main");
	});

	test("a folder inside the project whose .git names another repository is not gone into", async () => {
		const p = await pair();
		await mkdir(join(p.copy, "lib"));
		await writeFile(join(p.copy, "lib", ".git"), `gitdir: ${theirs(p, "")}\n`);
		const before = fingerprint(p.other);
		const r = await git(["switch", "-c", "next"], p.copy);
		expect(r.exitCode).not.toBe(0);
		expect(fingerprint(p.other)).toBe(before);
	});

	test("the hardened runner takes no repository that borrows another's", async () => {
		for (const name of [
			"a commondir file naming another repository",
			"an objects folder linked into another repository",
			"borrowed objects (alternates)",
		]) {
			const p = await pair();
			await ATTACKS.find((a) => a.name === name)?.plant(p);
			const workspaces = join(p.base, "workspaces");
			await mkdir(workspaces);
			const host = new HostGit({
				workspaceRoot: workspaces,
				ownedRoots: [p.copy],
			});
			const ran = await host
				.run(["for-each-ref"], { cwd: p.copy, repo: p.copy })
				.then(
					(r) => `ran: ${r.exitCode}`,
					(e) => `refused: ${(e as { code?: string }).code}`,
				);
			expect([name, ran]).toEqual([name, "refused: foreign_repository"]);
		}
	});

	test("a run is not seeded from a project that borrows another repository", async () => {
		for (const attack of ATTACKS) {
			const p = await pair();
			await attack.plant(p);
			const sha = must(p.other, "rev-parse", "HEAD");
			const workspaces = join(p.base, "workspaces");
			await mkdir(workspaces);
			const seeded = await seedWorkspace({
				primaryRoot: p.copy,
				workspaceRoot: workspaces,
				runId: "r1",
				baseSha: sha,
			}).then(
				() => "seeded",
				(e) => errorText(e),
			);
			// For the pointer itself, before any commit is looked for there.
			expect([attack.name, seeded.slice(0, 16)]).toEqual([
				attack.name,
				"mfw will not use",
			]);
			expect(existsSync(join(workspaces, "r1"))).toBe(false);
		}
	});

	test("a check root is not listed through such a pointer", async () => {
		const p = await pair();
		await gitFile(p.copy, "../other/.git");
		const said = await scanRoot(p.copy, ["**/*.txt"], {
			maxBytes: 1 << 16,
		}).then(
			(r) => `listed ${r.files.length}`,
			(e) => errorText(e),
		);
		expect(said).toStartWith("mfw will not use");
	});
});

/** `folder` is taken, and what mfw commits there lands in its own branch. */
async function works(folder: string): Promise<void> {
	expect(await refusalOf(folder)).toBeNull();
	await writeFile(join(folder, "added-by-mfw.txt"), `${folder}\n`);
	for (const args of [
		["add", "added-by-mfw.txt"],
		["-c", "user.name=t", "-c", "user.email=t@example.invalid"].concat([
			"commit",
			"-qm",
			"by mfw",
		]),
	]) {
		const r = await git(args, folder);
		expect([args, r.exitCode, r.stderr]).toEqual([args, 0, ""]);
	}
	expect(must(folder, "log", "-1", "--format=%s")).toBe("by mfw");
	const status = await git(["status", "--porcelain"], folder);
	expect([status.exitCode, status.stderr]).toEqual([0, ""]);
}

describe("a pointer the repository records as this folder's", () => {
	async function main(): Promise<{ base: string; root: string }> {
		const base = await temp("mfw-layout-");
		const root = await repository(join(base, "main"), { "a.txt": "a\n" });
		await mkdir(join(root, "src"));
		return { base, root };
	}

	test("a plain repository, and a folder in it", async () => {
		const { root } = await main();
		await works(root);
		expect(await refusalOf(join(root, "src"))).toBeNull();
	});

	test("a linked worktree, with absolute and with relative links", async () => {
		const { base, root } = await main();
		must(root, "worktree", "add", "-q", "-b", "side", join(base, "side"));
		await works(join(base, "side"));
		must(
			root,
			"-c",
			"worktree.useRelativePaths=true",
			"worktree",
			"add",
			"-q",
			"-b",
			"rel",
			join(base, "rel"),
		);
		await works(join(base, "rel"));
		await works(root);
	});

	test("a worktree of a bare repository", async () => {
		const { base, root } = await main();
		const bare = join(base, "bare.git");
		must(base, "clone", "-q", "--bare", root, bare);
		must(
			bare,
			"--git-dir=.",
			"worktree",
			"add",
			"-q",
			join(base, "of-bare"),
			"main",
		);
		await works(join(base, "of-bare"));
	});

	test("a submodule, and a worktree of it", async () => {
		const { base, root } = await main();
		const up = await repository(join(base, "up"), { "u.txt": "u\n" });
		must(root, "submodule", "--quiet", "add", up, "deps/sub");
		must(root, "commit", "-qm", "sub");
		await works(join(root, "deps", "sub"));
		must(
			join(root, "deps", "sub"),
			"worktree",
			"add",
			"-q",
			"-b",
			"side",
			join(base, "sub-side"),
		);
		await works(join(base, "sub-side"));
		// The project that holds it is refused for the `submodule.*` keys git
		// writes in its own config, as it was before; not for a pointer.
		expect((await repoConfigRefusal(root))?.keys).toContain(
			"submodule.deps/sub.url",
		);
	});

	test("an absorbed submodule is gone into from the project that records it", async () => {
		const { root } = await main();
		await repository(join(root, "inner"), { "i.txt": "i\n" });
		must(root, "add", "inner");
		must(root, "commit", "-qm", "a gitlink with no submodule setting");
		await mkdir(join(root, ".git", "modules"), { recursive: true });
		const store = join(root, ".git", "modules", "inner");
		await rename(join(root, "inner", ".git"), store);
		await writeFile(
			join(root, "inner", ".git"),
			"gitdir: ../.git/modules/inner\n",
		);
		// As `git submodule absorbgitdirs` leaves it.
		must(
			root,
			`--git-dir=${store}`,
			"config",
			"core.worktree",
			"../../../inner",
		);
		await works(join(root, "inner"));
		const status = await git(["status", "--porcelain"], root);
		expect([status.exitCode, status.stderr]).toEqual([0, ""]);
	});

	test("a copy of the whole project keeps its submodule", async () => {
		const { base, root } = await main();
		const up = await repository(join(base, "up"), { "u.txt": "u\n" });
		must(root, "submodule", "--quiet", "add", up, "sub");
		must(root, "commit", "-qm", "sub");
		const copied = join(base, "copied");
		expect(Bun.spawnSync(["cp", "-a", root, copied]).exitCode).toBe(0);
		await works(join(copied, "sub"));
	});

	test("a separate git directory, once it records the folder", async () => {
		const { base } = await main();
		const folder = join(base, "kept-apart");
		const store = join(base, "store");
		await mkdir(folder);
		must(
			folder,
			"init",
			"-q",
			"-b",
			"main",
			`--separate-git-dir=${store}`,
			".",
		);
		await writeFile(join(folder, "a.txt"), "a\n");
		must(folder, "add", "-A");
		must(folder, "commit", "-qm", "init");
		const refused = await repoConfigRefusal(folder);
		expect(refused?.error?.reason).toBe("git-unproven");
		expect(refused?.message).toContain("config core.worktree");
		// The way out the message names.
		must(base, `--git-dir=${store}`, "config", "core.worktree", folder);
		await works(folder);
		expect(must(folder, "status", "--porcelain")).toBe("");
		// And only for that folder.
		const claimant = join(base, "claimant");
		await mkdir(claimant);
		await writeFile(join(claimant, ".git"), `gitdir: ${store}\n`);
		expect(await refusalOf(claimant)).toBe("git-other-folder");
	});

	test("a moved linked worktree, once git has repaired its record", async () => {
		const { base, root } = await main();
		must(root, "worktree", "add", "-q", "-b", "side", join(base, "side"));
		const moved = join(base, "moved");
		await rename(join(base, "side"), moved);
		const refused = await repoConfigRefusal(moved);
		expect(refused?.error?.reason).toBe("git-other-folder");
		expect(refused?.message).toContain("git worktree repair");
		must(moved, "worktree", "repair");
		await works(moved);
	});

	test("borrowed objects, once they are copied in", async () => {
		const { base, root } = await main();
		const shared = join(base, "shared");
		must(base, "clone", "-q", "--shared", root, shared);
		const refused = await repoConfigRefusal(shared);
		expect(refused?.error?.reason).toBe("git-borrowed-objects");
		expect(refused?.message).toContain("git repack -a -d");
		must(shared, "repack", "-a", "-d");
		await rm(join(shared, ".git", "objects", "info", "alternates"));
		await works(shared);
		must(shared, "fsck", "--connectivity-only");
	});

	test("links that stay inside the git directory, hooks and a shared exclude file", async () => {
		const { base, root } = await main();
		await rename(join(root, ".git", "logs"), join(root, ".git", "logs-kept"));
		await symlink("logs-kept", join(root, ".git", "logs"));
		await mkdir(join(root, "tools", "hooks"), { recursive: true });
		await rm(join(root, ".git", "hooks"), { recursive: true, force: true });
		await symlink(join(root, "tools", "hooks"), join(root, ".git", "hooks"));
		await writeFile(join(base, "exclude"), "ignored\n");
		await mkdir(join(root, ".git", "info"), { recursive: true });
		await rm(join(root, ".git", "info", "exclude"), { force: true });
		await symlink(join(base, "exclude"), join(root, ".git", "info", "exclude"));
		await works(root);
	});
});
