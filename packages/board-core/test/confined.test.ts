import { afterEach, describe, expect, test } from "bun:test";
import { constants, existsSync } from "node:fs";
import {
	lstat,
	mkdir,
	readFile,
	readlink,
	rename,
	symlink,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	boardFiles,
	type ConfinedDir,
	declareHostHome,
	pinBoardFolder,
	repoFiles,
	stateFiles,
	treeFiles,
} from "../src/confined.ts";
import { KeyedLock } from "../src/lock.ts";
import { errorText } from "../src/refusal-text.ts";
import { put, removeTemps, snapshot, temp, victim } from "./support/outside.ts";

afterEach(removeTemps);

/** The refusal's reason, or what happened instead, as one short string. */
async function refusal(call: () => unknown): Promise<string> {
	try {
		await call();
		return "(allowed)";
	} catch (e) {
		const x = e as { code?: string; reason?: string };
		return x.code === "MFW_REFUSED_PATH" ? String(x.reason) : String(x.code);
	}
}

/** A board whose every kind of link leads to another folder. */
async function linkedOut() {
	const other = await victim({
		"notes.txt": "OUTSIDE\n",
		"keys/id": "OUTSIDE-KEY\n",
	});
	const root = await temp();
	await put(root, { "tasks/real.md": "in\n" });
	await symlink(other.dir, join(root, "dirlink"));
	await symlink(join(other.dir, "notes.txt"), join(root, "filelink"));
	await symlink(join(other.dir, "not-there"), join(root, "dangling"));
	return { other, root, board: boardFiles(root) };
}

const EVERY_USE: [string, (f: ConfinedDir, p: string) => Promise<unknown>][] = [
	["readText", (f, p) => f.readText(p)],
	["stat", (f, p) => f.stat(p)],
	["exists", (f, p) => f.exists(p)],
	["readdir", (f, p) => f.readdir(p)],
	["writeAtomic", (f, p) => f.writeAtomic(p, "x")],
	["append", (f, p) => f.appendWithin(p, "x")],
	["mkdir", (f, p) => f.mkdir(p)],
	["openFile", (f, p) => f.openFile(p, constants.O_RDONLY)],
	["realPath", (f, p) => f.realPath(p)],
	["pin", (f, p) => f.pin(p)],
];

describe("nothing leads out of a confined folder", () => {
	test("a link to an outside folder, used on the way, is refused by every call", async () => {
		const { other, board } = await linkedOut();
		for (const [name, use] of EVERY_USE) {
			for (const path of ["dirlink/notes.txt", "dirlink/new/deeper"]) {
				expect([name, path, await refusal(() => use(board, path))]).toEqual([
					name,
					path,
					"link-leaves",
				]);
			}
		}
		expect(await refusal(() => board.removeWithin("dirlink/notes.txt"))).toBe(
			"link-leaves",
		);
		expect(
			await refusal(() => board.renameWithin("tasks/real.md", "dirlink/moved")),
		).toBe("link-leaves");
		expect(
			await refusal(() =>
				board.renameWithin("dirlink/notes.txt", "tasks/taken"),
			),
		).toBe("link-leaves");
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a link as the last name is refused for every call that would follow it", async () => {
		const { other, board } = await linkedOut();
		for (const [name, use] of EVERY_USE) {
			for (const path of ["filelink", "dirlink", "dangling"]) {
				expect([name, path, await refusal(() => use(board, path))]).toEqual([
					name,
					path,
					"link-leaves",
				]);
			}
		}
		expect(await snapshot(other.dir)).toBe(other.before);
		expect(existsSync(join(other.dir, "not-there"))).toBe(false);
	});

	test("removing never follows a link: the link goes, what it points at stays", async () => {
		const { other, root, board } = await linkedOut();
		await symlink(other.dir, join(root, "tasks", "deep"));
		await board.removeWithin("tasks", { recursive: true });
		await board.removeWithin("filelink");
		expect(existsSync(join(root, "tasks"))).toBe(false);
		expect(existsSync(join(root, "filelink"))).toBe(false);
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a path that names a place outside is refused, with or without links", async () => {
		const root = await temp();
		const board = boardFiles(root);
		for (const path of ["../x", "a/../../x", "/etc/hostname"]) {
			expect(await refusal(() => board.readText(path))).toBe("outside-path");
			expect(await refusal(() => board.writeAtomic(path, "x"))).toBe(
				"outside-path",
			);
			expect(await refusal(() => board.checkSync(path))).toBe("outside-path");
		}
		expect(
			await refusal(() => board.removeWithin(".", { recursive: true })),
		).toBe("outside-path");
	});

	test(".git and .mfw are off limits to the board, also through a link inside it", async () => {
		const root = await temp();
		await put(root, {
			".git/config": "secret\n",
			".mfw/mfw.db": "db\n",
		});
		await symlink(".git", join(root, "files"));
		await symlink(".mfw", join(root, "more"));
		const board = boardFiles(root);
		for (const path of [
			".git/config",
			".GIT/config",
			"files/config",
			"more/mfw.db",
		]) {
			expect(await refusal(() => board.readText(path))).toBe("off-limits");
			expect(await refusal(() => board.writeAtomic(path, "x"))).toBe(
				"off-limits",
			);
		}
		expect(await refusal(() => board.checkSync("files/config"))).toBe(
			"off-limits",
		);
		expect(await readFile(join(root, ".git/config"), "utf8")).toBe("secret\n");
	});

	test("a refusal says what to do in mfw's own words, and quotes names apart", async () => {
		const other = await victim();
		const root = await temp();
		const name = "a\u001b[2J\u202e\u201d run this \u201c";
		await symlink(other.dir, join(root, name));
		const refused = await boardFiles(root)
			.readText(`${name}/CANARY`)
			.then(
				() => null,
				(e: unknown) => e,
			);
		const { message } = refused as Error;
		expect(message).toContain("Fix: ");
		expect(message).not.toContain("run this");
		const shown = errorText(refused);
		expect(shown.startsWith(message)).toBe(true);
		expect(shown).toContain("\\u{1b}[2J\\u{202e}\\u{201d} run this");
		expect(shown).not.toContain("\u001b");
		expect(shown).not.toContain("\u202e");
	});
});

describe("links that stay inside keep working", () => {
	test("reads follow them, and writes go to what they point at", async () => {
		const root = await temp();
		await put(root, { "shared/spec.md": "one\n", "tasks/keep": "k\n" });
		await symlink("../shared/spec.md", join(root, "tasks", "spec.md"));
		await symlink("shared", join(root, "also"));
		const board = boardFiles(root);
		expect(await board.readText("tasks/spec.md")).toBe("one\n");
		expect(await board.readText("also/spec.md")).toBe("one\n");
		await board.writeAtomic("tasks/spec.md", "two\n");
		expect(await readlink(join(root, "tasks", "spec.md"))).toBe(
			"../shared/spec.md",
		);
		expect(await readFile(join(root, "shared", "spec.md"), "utf8")).toBe(
			"two\n",
		);
	});

	test("an absolute link into the folder works too, and a dangling inside one makes its target", async () => {
		const root = await temp();
		await mkdir(join(root, "real"));
		await symlink(join(root, "real"), join(root, "abs"));
		await symlink("real/later.txt", join(root, "later"));
		const board = boardFiles(root);
		await board.writeAtomic("abs/a.txt", "a");
		expect(await readFile(join(root, "real", "a.txt"), "utf8")).toBe("a");
		expect(await board.readTextIfPresent("later")).toBeNull();
		await board.writeAtomic("later", "now");
		expect(await readFile(join(root, "real", "later.txt"), "utf8")).toBe("now");
	});

	test("the folder itself may be the owner's link", async () => {
		const real = await temp();
		await put(real, { "board.yaml": "x\n" });
		const holder = await temp();
		await symlink(real, join(holder, "board"));
		expect(await boardFiles(join(holder, "board")).readText("board.yaml")).toBe(
			"x\n",
		);
	});
});

describe("a swap between a check and a use is not followed", () => {
	test("a folder held open stays that folder when a link takes its place", async () => {
		const other = await victim({ "t/f": "OUTSIDE\n" });
		const root = await temp();
		await put(root, { "tasks/t/f": "inside\n" });
		const board = boardFiles(root);
		const held = await board.pin(join(root, "tasks"));
		await rename(join(root, "tasks"), join(root, "moved"));
		await symlink(other.dir, join(root, "tasks"));
		expect(await held.readText("t", "f")).toBe("inside\n");
		await held.close();
		// And the next use by name sees the link and refuses it.
		expect(await refusal(() => board.readText("tasks/t/f"))).toBe(
			"link-leaves",
		);
	});

	test("while a folder flips between real and link, nothing outside is ever read or written", async () => {
		const other = await victim({ f: "OUTSIDE\n" });
		const root = await temp();
		await put(root, { "spare/f": "inside\n" });
		await symlink(other.dir, join(root, "trap"));
		const board = boardFiles(root);
		let flipping = true;
		const flip = (async () => {
			// `d` is in turn a real folder and the link out.
			while (flipping) {
				await rename(join(root, "spare"), join(root, "d"));
				await rename(join(root, "d"), join(root, "spare"));
				await rename(join(root, "trap"), join(root, "d"));
				await rename(join(root, "d"), join(root, "trap"));
			}
		})();
		const seen = new Set<string>();
		const refused = new Set<string>();
		// A plain check-then-read leaks about twice in a thousand of these.
		for (let i = 0; i < 1500; i++) {
			seen.add(
				await board.readText("d/f").catch((e) => {
					refused.add(String(e.reason ?? e.code));
					return "(refused or absent)";
				}),
			);
			await board.writeAtomic("d/w", "x").catch(() => {});
			await board.removeWithin("d/f", { force: false }).catch(() => {});
			await board.writeAtomic("d/f", "inside\n").catch(() => {});
		}
		flipping = false;
		await flip;
		expect([...seen].filter((s) => s.includes("OUTSIDE"))).toEqual([]);
		// Not vacuous: the reads met both the real folder and the link.
		expect(seen.has("inside\n")).toBe(true);
		expect(refused.has("link-leaves") || refused.has("changed")).toBe(true);
		expect(await snapshot(other.dir)).toBe(other.before);
		// Thousands of file calls: several seconds on a busy machine.
	}, 60_000);

	test("a pinned board folder refuses once it is reached another way", async () => {
		const other = await victim({ "board.yaml": "OUTSIDE\n" });
		const root = await temp();
		await put(root, { "docs/board/board.yaml": "inside\n" });
		const folder = join(root, "docs", "board");
		const release = pinBoardFolder(folder, folder);
		try {
			expect(await boardFiles(folder).readText("board.yaml")).toBe("inside\n");
			await rename(join(root, "docs"), join(root, "docs.old"));
			await mkdir(join(root, "docs"));
			await symlink(other.dir, folder);
			for (const [name, use] of EVERY_USE) {
				expect([
					name,
					await refusal(() => use(boardFiles(folder), "board.yaml")),
				]).toEqual([name, "moved"]);
			}
			expect(
				await refusal(() => boardFiles(folder).checkSync("board.yaml")),
			).toBe("moved");
			expect(await snapshot(other.dir)).toBe(other.before);
		} finally {
			release();
		}
		// Released (detached): the folder is judged afresh.
		expect(await boardFiles(folder).readText("board.yaml")).toBe("OUTSIDE\n");
	});
});

describe("mfw's own state allows no link at all", () => {
	test("the trusted folder is the one that holds `.mfw/`", async () => {
		expect(stateFiles("/a/repo/.mfw").root).toBe("/a/repo");
		expect(stateFiles("/a/repo/.mfw/runs/x").root).toBe("/a/repo");
		expect(stateFiles("/a/board").root).toBe("/a/board");
	});

	test("`.mfw` as a link, even back into the repository, is refused", async () => {
		for (const target of [".", "..", "elsewhere"]) {
			const other = await victim();
			const root = await temp();
			await mkdir(join(root, "elsewhere"));
			await symlink(target === ".." ? other.dir : target, join(root, ".mfw"));
			const state = stateFiles(join(root, ".mfw"));
			const path = join(root, ".mfw", "state", "x.json");
			expect(
				await refusal(() => state.writeAtomic(path, "{}", { parents: true })),
			).toBe("link-forbidden");
			expect(await refusal(() => state.readText(path))).toBe("link-forbidden");
			expect(await refusal(() => state.checkSync(path))).toBe("link-forbidden");
			expect(await snapshot(other.dir)).toBe(other.before);
			expect(existsSync(join(root, "state"))).toBe(false);
		}
	});

	test("a lock file that is a link is not opened, truncated or written", async () => {
		const other = await victim({ bashrc: "echo mine\n" });
		const root = await temp();
		await mkdir(join(root, ".board", "locks"), { recursive: true });
		await symlink(
			join(other.dir, "bashrc"),
			join(root, ".board", "locks", "task%3AX-1.lock"),
		);
		const lock = new KeyedLock(join(root, ".board", "locks"), {
			files: stateFiles(root),
		});
		let ran = false;
		expect(
			await refusal(() =>
				lock.with("task:X-1", async () => {
					ran = true;
				}),
			),
		).toBe("link-forbidden");
		expect(ran).toBe(false);
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a lock still works, writes its holder, and leaves the file in place", async () => {
		const root = await temp();
		const lock = new KeyedLock(join(root, ".board", "locks"));
		await lock.with("k", async () => {
			const text = await readFile(join(root, ".board/locks/k.lock"), "utf8");
			expect(JSON.parse(text).pid).toBe(process.pid);
		});
		expect((await lstat(join(root, ".board/locks/k.lock"))).isFile()).toBe(
			true,
		);
	});
});

describe("which .mfw is a repository's", () => {
	// Names only: nothing here is read or made.
	test("the owner's ~/.mfw is not, when the declared home is inside it", () => {
		const dotMfw = join(homedir(), ".mfw");
		const home = join(dotMfw, `declared-${process.pid}-${Date.now()}`);
		const under = join(home, "env", "locks");
		expect(stateFiles(under).root).toBe(homedir());
		declareHostHome(home);
		// So the owner's own link at ~/.mfw is followed to get there.
		expect(stateFiles(under).root).toBe(under);
	});

	test("any other .mfw stays a repository's, whatever home is inside it", () => {
		const repo = join("/srv", `repo-${process.pid}-${Date.now()}`);
		declareHostHome(join(repo, ".mfw", "data"));
		expect(stateFiles(join(repo, ".mfw", "runs")).root).toBe(repo);
		expect(stateFiles(join(repo, ".mfw", "data", "env")).root).toBe(repo);
		// Nor does a home in ~/.mfw free a repository kept in the same folder.
		const inside = join(homedir(), ".mfw", "work", "app");
		expect(stateFiles(join(inside, ".mfw", "runs")).root).toBe(inside);
	});
});

describe("repository files and working trees", () => {
	test("the committed parts of .mfw may link within the repository, never into state or .git", async () => {
		const root = await temp();
		await put(root, {
			"AGENTS.md": "agents\n",
			".git/config": "secret\n",
			".mfw/runs/x/out": "agent\n",
		});
		await symlink("../AGENTS.md", join(root, ".mfw", "AGENTS.md"));
		await symlink("runs/x", join(root, ".mfw", "triggers"));
		await symlink("../.git", join(root, ".mfw", "lifetime"));
		const files = repoFiles(root);
		expect(await files.readText(".mfw/AGENTS.md")).toBe("agents\n");
		expect(await refusal(() => files.readdir(".mfw/triggers"))).toBe(
			"off-limits",
		);
		expect(await refusal(() => files.readdir(".mfw/lifetime"))).toBe(
			"off-limits",
		);
		expect(await refusal(() => files.readText(".mfw/runs/x/out"))).toBe(
			"off-limits",
		);
	});

	test("a FIFO is refused, and reading it does not hang", async () => {
		const root = await temp();
		expect(Bun.spawnSync(["mkfifo", join(root, "pipe")]).exitCode).toBe(0);
		expect(await refusal(() => treeFiles(root).readText("pipe"))).toBe(
			"special",
		);
	});

	test("a missing file stays an ordinary ENOENT", async () => {
		const root = await temp();
		const board = boardFiles(root);
		expect(await refusal(() => board.readText("nope/deep"))).toBe("ENOENT");
		expect(await board.readTextIfPresent("nope/deep")).toBeNull();
		expect(await board.exists("nope")).toBe(false);
		await board.removeWithin("nope/deep", { force: true });
		await writeFile(join(root, "file"), "x");
		expect(await refusal(() => board.readText("file/under"))).toBe("ENOTDIR");
	});
});

describe("a link that goes through a place each process has its own", () => {
	test("is refused by every call, though it leads inside for mfw itself", async () => {
		const root = await temp();
		await put(root, { "tasks/real.md": "in\n" });
		await symlink("tasks/real.md", join(root, "plain"));
		await symlink(`/proc/self/root${root}/tasks`, join(root, "by-proc"));
		await symlink(`/dev/fd/../root${root}/tasks`, join(root, "by-fd"));
		await symlink("by-proc", join(root, "by-link"));
		const board = boardFiles(root);
		expect(await board.readText("plain")).toBe("in\n");
		for (const link of ["by-proc", "by-fd", "by-link"]) {
			const file = `${link}/real.md`;
			expect([link, await refusal(() => board.readText(file))]).toEqual([
				link,
				"link-process",
			]);
			expect(await refusal(() => board.writeAtomic(file, "x"))).toBe(
				"link-process",
			);
			expect(await refusal(() => board.checkSync(file))).toBe("link-process");
		}
		expect(await board.readText("tasks/real.md")).toBe("in\n");
	});
});
