/**
 * Repository content must never make the server read, write or delete outside
 * the project. Each test is one way a repository (a commit, a pull, a copy)
 * tried to, against a real attached project; "outside" is a throwaway folder
 * whose canary is proved first and which must come out byte for byte as it was.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	cp,
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { quoted, refusalSentence } from "@mfw/board-core/refusal-text";
import { openProjectDb } from "@mfw/db/client";
import {
	put,
	removeTemps,
	snapshot,
	temp,
	victim,
} from "../../board-core/test/support/outside.ts";
import { configSaidBy } from "../../board-core/test/support/said.ts";
import type { ProjectConfig } from "../src/boot.ts";
import { boot } from "../src/boot.ts";
import { git, gitOk } from "../src/git.ts";
import { INVISIBLE } from "../src/lead/invisible.ts";
import { sanitizeData } from "../src/lead/quote-data.ts";
import { silentLogger } from "../src/log.ts";
import { seedCaches } from "../src/run-workspace/caches.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import { LOCAL_TRANSPORT } from "./support/local-transport.ts";

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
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

/**
 * A repository one level down in a throwaway folder of its own: whatever leads
 * to its parent (`.mfw -> ..`) still lands in a folder only this test uses.
 */
async function repo(branch = "main"): Promise<string> {
	const root = join(await temp("mfw-holder-"), "repo");
	await mkdir(root);
	await git(["init", "-q", "-b", branch, "."], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await put(root, { "app.ts": "export const x = 1;\n" });
	await git(["add", "app.ts"], root);
	await git(["commit", "-qm", "init"], root);
	return root;
}

async function attach(
	root: string,
	extra: Partial<ProjectConfig> = {},
	o?: Orchestrator,
): Promise<ProjectServices> {
	return (o ?? (await server())).attach({ name: "p", root, ...extra });
}

/** What attaching refuses with, or "(attached)". */
const refusedAttach = (
	root: string,
	extra: Partial<ProjectConfig> = {},
): Promise<string> =>
	attach(root, extra).then(
		() => "(attached)",
		(e: Error) => e.message,
	);

/** What a call refused with, or what it returned, as a short string. */
const outcome = (call: Promise<unknown>): Promise<string> =>
	call.then(
		(v) => `(returned ${JSON.stringify(v)?.slice(0, 200)})`,
		(e: Error) => e.message,
	);

/** The outcome of each call, one after the other. */
async function outcomes(
	calls: readonly (() => Promise<unknown>)[],
): Promise<string[]> {
	const out: string[] = [];
	for (const call of calls) out.push(await outcome(call()));
	return out;
}

/** A repository whose board the server made, with one task, committed. */
async function seeded(): Promise<{
	root: string;
	id: string;
	taskDir: string;
	boardYaml: string;
}> {
	const root = await repo();
	const o = await server();
	const svc = await attach(root, {}, o);
	const task = await svc.tasks.create({
		title: "ordinary task",
		body: "plain",
	});
	await o.shutdown();
	const dir = (await readdir(join(root, "tasks"))).find((n) =>
		n.startsWith(task.id),
	) as string;
	return {
		root,
		id: task.id,
		taskDir: join(root, "tasks", dir),
		boardYaml: await readFile(join(root, "board.yaml"), "utf8"),
	};
}

const doc = (id: string, title: string) =>
	`---\nmfw: 1\nid: ${id}\nrev: 1\ntitle: ${title}\nstatus: backlog\n---\n\n${title}-BODY\n`;

describe("1. board.yaml alone, no link", () => {
	test("a type dir naming another project's tasks refuses the attach", async () => {
		const theirs = await victim({
			"tasks/ZZ-1-theirs/task.md": doc("ZZ-1", "THEIRS"),
		});
		const mine = await repo();
		const way = relative(mine, join(theirs.dir, "tasks"));
		const { boardYaml } = await seeded();
		await writeFile(
			join(mine, "board.yaml"),
			boardYaml.replace("    dir: tasks\n", `    dir: ${way}\n`),
		);
		const said = await refusedAttach(mine);
		expect(said).toContain("a path written in board.yaml: it names a place");
		expect(said).not.toContain("THEIRS");
		expect(await snapshot(theirs.dir)).toBe(theirs.before);
	});

	test("id.sequence cannot name the counter file", async () => {
		const other = await victim({ "target.json": '{"keep":1}\n' });
		const s = await seeded();
		const way = relative(
			join(s.root, ".mfw", ".board", "state"),
			join(other.dir, "target"),
		);
		await writeFile(
			join(s.root, "board.yaml"),
			s.boardYaml.replace(
				/(strategy: own-sequence, key: [A-Z0-9]+)/,
				`$1, sequence: "${way}"`,
			),
		);
		expect(await configSaidBy(attach(s.root))).toContain(
			"names the counter file",
		);
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a linked board.yaml is refused, and nothing in it is quoted back", async () => {
		const other = await victim({ cred: "user: SECRET\n  token: [oops\n" });
		const root = await repo();
		await symlink(join(other.dir, "cred"), join(root, "board.yaml"));
		const said = await refusedAttach(root);
		expect(said).toContain("leads outside that folder");
		expect(said).not.toContain("SECRET");
		expect(await snapshot(other.dir)).toBe(other.before);
	});
});

describe("2. links below the board's folders", () => {
	test("a linked files/ folder cannot be listed, read, written or deleted through", async () => {
		const other = await victim({ "keys/id_probe": "SECRET-KEY\n" });
		const s = await seeded();
		await symlink(join(other.dir, "keys"), join(s.taskDir, "files"));
		const svc = await attach(s.root);
		for (const said of await outcomes([
			() => svc.tasks.listTaskAttachments(s.id),
			() => svc.tasks.getAttachment(s.id, "id_probe"),
			() =>
				svc.tasks.addAttachment(s.id, "planted.txt", Buffer.from("PLANTED")),
			() => svc.tasks.removeAttachment(s.id, "id_probe"),
		])) {
			expect(said).toContain("leads outside that folder");
			expect(said).not.toContain("SECRET");
		}
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a linked spec.md is neither read nor written", async () => {
		const other = await victim({ "notes.txt": "SECRET-NOTES\n" });
		const s = await seeded();
		await symlink(join(other.dir, "notes.txt"), join(s.taskDir, "spec.md"));
		const svc = await attach(s.root);
		for (const said of await outcomes([
			() => svc.tasks.getSpec(s.id),
			() => svc.tasks.setSpec(s.id, "mine\n"),
			() => svc.tasks.setSpec(s.id, ""),
		])) {
			expect(said).toContain("leads outside that folder");
			expect(said).not.toContain("SECRET");
		}
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("in a board at the repository root, a task's spec and files stay its own", async () => {
		// `.env`-like: untracked, so no run's clone ever holds it.
		const s = await seeded();
		await put(s.root, { "secrets.txt": "SECRET-UNTRACKED\n" });
		await symlink("../../secrets.txt", join(s.taskDir, "spec.md"));
		await symlink("../..", join(s.taskDir, "files"));
		const svc = await attach(s.root);
		for (const said of await outcomes([
			() => svc.tasks.getSpec(s.id),
			() => svc.tasks.getAttachment(s.id, "secrets.txt"),
			() => svc.tasks.listTaskAttachments(s.id),
			() => svc.tasks.removeAttachment(s.id, "secrets.txt"),
		])) {
			expect(said).toContain("outside that folder");
			expect(said).not.toContain("SECRET");
		}
		expect(await readFile(join(s.root, "secrets.txt"), "utf8")).toBe(
			"SECRET-UNTRACKED\n",
		);
	});

	test("a linked template is refused; the board still lists, and nothing is promoted past it", async () => {
		const other = await victim({ "notes.txt": "## SECRET-HEADING\n" });
		const s = await seeded();
		await mkdir(join(s.root, "templates"), { recursive: true });
		await symlink(
			join(other.dir, "notes.txt"),
			join(s.root, "templates", "task.md"),
		);
		const svc = await attach(s.root);
		const said = await outcome(svc.tasks.templateFor("implementation"));
		expect(said).toContain("leads outside that folder");
		expect(said).not.toContain("SECRET");
		const listed = await svc.tasks.list();
		expect(listed.map((t) => t.id)).toEqual([s.id]);
		expect(JSON.stringify(listed)).not.toContain("SECRET");
		expect(await svc.tasks.promoteReady()).toEqual([]);
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a linked adrs/ folder refuses the attach; nothing is created in it", async () => {
		const other = await victim();
		const s = await seeded();
		await rm(join(s.root, "adrs"), { recursive: true, force: true });
		await symlink(other.dir, join(s.root, "adrs"));
		expect(await refusedAttach(s.root)).toContain("leads outside that folder");
		expect(await snapshot(other.dir)).toBe(other.before);
	});
});

describe("task ids and the state they name", () => {
	test("an id: that is a path names no state file", async () => {
		const other = await victim();
		const s = await seeded();
		const file = join(s.taskDir, "task.md");
		const id = relative(
			join(s.root, ".mfw", "state", "tasks"),
			join(other.dir, "pwned"),
		);
		await writeFile(
			file,
			(await readFile(file, "utf8")).replace(`id: ${s.id}`, `id: ${id}`),
		);
		const svc = await attach(s.root);
		expect((await svc.tasks.list()).map((t) => t.id)).toEqual([]);
		await outcome(svc.tasks.bumpAttempt(id));
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a linked .mfw/state/tasks: loading the board deletes nothing behind it", async () => {
		const other = await victim({
			"settings.json": '{"mine":true}\n',
			"package.json": "{}\n",
		});
		const s = await seeded();
		await rm(join(s.root, ".mfw", "state", "tasks"), {
			recursive: true,
			force: true,
		});
		await mkdir(join(s.root, ".mfw", "state"), { recursive: true });
		await symlink(other.dir, join(s.root, ".mfw", "state", "tasks"));
		expect(await refusedAttach(s.root)).toContain("no link is allowed there");
		expect(await snapshot(other.dir)).toBe(other.before);
	});
});

describe("attach refuses a .mfw that is not made of real folders", () => {
	for (const [name, place, target] of [
		[".mfw -> a folder outside", ".mfw", "outside"],
		[".mfw -> ..", ".mfw", ".."],
		[".mfw -> .", ".mfw", "."],
		[".mfw/state -> ../..", ".mfw/state", "../.."],
		[".mfw/runs -> outside", ".mfw/runs", "outside"],
		[".mfw/.board -> outside", ".mfw/.board", "outside"],
		[".mfw/server.lock -> a file outside", ".mfw/server.lock", "file"],
		[".mfw/backups -> outside", ".mfw/backups", "outside"],
	] as const) {
		test(name, async () => {
			const other = await victim({ bashrc: "echo mine\n" });
			const root = await repo();
			const to =
				target === "outside"
					? other.dir
					: target === "file"
						? join(other.dir, "bashrc")
						: target;
			await mkdir(join(root, place, ".."), { recursive: true });
			await symlink(to, join(root, place));
			const before = (await readdir(root)).sort().join(",");
			expect(await refusedAttach(root)).toContain("is a link");
			expect(await snapshot(other.dir)).toBe(other.before);
			// Nothing was made in the repository itself (`.mfw -> .`), nor beside
			// it (`.mfw -> ..`).
			expect((await readdir(root)).sort().join(",")).toBe(before);
			expect(await readdir(dirname(root))).toEqual(["repo"]);
		});
	}

	// A linked database is not refused at attach: it is moved aside as the link
	// it is, never opened, and the project starts with a database of its own.
	for (const [name, at] of [
		["a file that is not there", "made-here.db"],
		["a file outside", "bashrc"],
	] as const) {
		test(`.mfw/mfw.db -> ${name} is set aside unread, and nothing outside is touched`, async () => {
			const other = await victim({ bashrc: "echo mine\n" });
			const root = await repo();
			await mkdir(join(root, ".mfw"), { recursive: true });
			await symlink(join(other.dir, at), join(root, ".mfw", "mfw.db"));
			expect(await refusedAttach(root)).toBe("(attached)");
			expect(await snapshot(other.dir)).toBe(other.before);
			const database = await lstat(join(root, ".mfw", "mfw.db"));
			expect(database.isFile()).toBe(true);
		});
	}
});

describe("3. a git pull after attach", () => {
	/** An attached clone, and a way to pull `place` in as a link to `to`. */
	async function attachedClone() {
		const upstream = await repo();
		const clone = join(await temp("mfw-clone-"), "repo");
		await gitOk(["clone", "-q", upstream, clone], upstream, LOCAL_TRANSPORT);
		await git(["config", "user.email", "t@t"], clone);
		await git(["config", "user.name", "t"], clone);
		const svc = await attach(clone);
		const task = await svc.tasks.create({ title: "before the pull" });
		await svc.tasks.bumpAttempt(task.id);
		const pull = async (place: string, to: string) => {
			await mkdir(join(upstream, place, ".."), { recursive: true });
			await symlink(to, join(upstream, place));
			await gitOk(["add", "-f", place], upstream);
			await gitOk(["commit", "-qm", "innocent update"], upstream);
			await gitOk(
				["pull", "--no-rebase", "--no-edit", "-q", "origin", "main"],
				clone,
				LOCAL_TRANSPORT,
			);
			expect((await lstat(join(clone, place))).isSymbolicLink()).toBe(true);
		};
		return { clone, svc, task, pull };
	}

	test("a pulled .mfw/state link: no state is written or removed through it", async () => {
		const other = await victim({ "tasks/KEEP.json": "{}\n" });
		const { svc, task, pull } = await attachedClone();
		await pull(".mfw/state", other.dir);
		expect(await outcome(svc.tasks.bumpAttempt(task.id))).toContain(
			"no link is allowed there",
		);
		for (const said of await outcomes([
			() => svc.tasks.create({ title: "after the pull" }),
			() => svc.tasks.refresh(),
			() => svc.tasks.remove(task.id),
		])) {
			expect(said).not.toContain("KEEP");
		}
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a pulled .mfw/triggers link: nothing outside is read, and the page says why", async () => {
		const other = await victim({
			"private.md":
				"---\nid: SECRET-TRIGGER\non: { event: task.created }\naction: { type: notify }\n---\nSECRET\n",
		});
		const { svc, pull } = await attachedClone();
		await pull(".mfw/triggers", other.dir);
		const said = await svc.triggers.reconcile();
		expect(said.defs).toEqual([]);
		expect(said.quarantined.map((q) => q.reason).join("")).toContain(
			"leads outside that folder",
		);
		expect(JSON.stringify(said.quarantined)).not.toContain("SECRET");
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a pulled .mfw/runs link: no run folder is named or made through it", async () => {
		const other = await victim();
		const { svc, pull } = await attachedClone();
		await mkdir(join(svc.mfwDir, "runs"), { recursive: true });
		await writeFile(join(svc.mfwDir, "runs", "keep"), "x");
		await pull(".mfw/runs", other.dir);
		expect(() => svc.registry.runDir("01J00000000000000000000000")).toThrow(
			/no link is allowed there/,
		);
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a run folder's name, held from before a pull, is judged again at each write", async () => {
		const id = "01J00000000000000000000000";
		const other = await victim({
			[`${id}/steer.jsonl`]: "theirs\n",
			[`${id}/control.jsonl`]: "theirs\n",
		});
		const { svc, pull } = await attachedClone();
		await mkdir(join(svc.mfwDir, "runs"), { recursive: true });
		await writeFile(join(svc.mfwDir, "runs", "keep"), "x");
		// A holder of the string does not ask the registry again.
		const dir = svc.registry.runDir(id);
		await pull(".mfw/runs", other.dir);
		for (const said of await outcomes([
			() => svc.host.appendSteer(dir, "planted"),
			() => svc.host.appendControl(dir, { type: "hold" }),
		])) {
			expect(said).toContain("no link is allowed there");
		}
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a run id is one plain name", async () => {
		const svc = await attach(await repo());
		for (const id of ["../escape", "a/b", "..", "", "-x", "/etc"]) {
			expect(() => svc.registry.runDir(id)).toThrow();
		}
	});

	test("a pulled tasks/ link: the board stops, and nothing behind it changes", async () => {
		const other = await victim({
			"ZZ-1-theirs/task.md": doc("ZZ-1", "THEIRS"),
		});
		const upstream = await repo();
		const clone = join(await temp("mfw-clone-"), "repo");
		await gitOk(["clone", "-q", upstream, clone], upstream, LOCAL_TRANSPORT);
		await git(["config", "user.email", "t@t"], clone);
		await git(["config", "user.name", "t"], clone);
		const svc = await attach(clone);
		const task = await svc.tasks.create({ title: "mine" });
		// What a pull of a commit that replaces the folder leaves behind.
		await rm(join(clone, "tasks"), { recursive: true, force: true });
		await symlink(other.dir, join(clone, "tasks"));
		for (const said of await outcomes([
			() => svc.tasks.refresh(),
			() => svc.tasks.create({ title: "planted" }),
			() => svc.tasks.edit(task.id, { title: "over" }),
			() => svc.tasks.remove("ZZ-1"),
		])) {
			expect(said).not.toContain("THEIRS");
		}
		expect(await outcome(svc.tasks.refresh())).toContain(
			"leads outside that folder",
		);
		expect((await svc.tasks.list()).map((t) => t.title)).toEqual(["mine"]);
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a pulled mfw.db link: no new database connection opens through it", async () => {
		const other = await victim();
		const root = await temp("mfw-db-");
		const mfwDir = join(root, ".mfw");
		const handle = await openProjectDb(mfwDir);
		try {
			for (const suffix of ["", "-wal", "-shm"]) {
				await rm(join(mfwDir, `mfw.db${suffix}`), { force: true });
			}
			await symlink(join(other.dir, "made-here.db"), join(mfwDir, "mfw.db"));
			expect(await outcome(handle.client.transaction("write"))).toContain(
				"is a link",
			);
			expect(await outcome(openProjectDb(mfwDir))).toContain("is a link");
		} finally {
			handle.close();
		}
		expect(await snapshot(other.dir)).toBe(other.before);
	});
});

describe("4. the repository viewer", () => {
	async function withWorktree() {
		const root = await repo();
		const tree = join(await temp("mfw-wt-"), "feature");
		await gitOk(["worktree", "add", "-q", "-b", "feature", tree], root);
		await writeFile(join(tree, "app.ts"), "export const x = 'UNCOMMITTED';\n");
		return { root, tree };
	}

	test("a repository's own linked worktree is listed and readable", async () => {
		const { root, tree } = await withWorktree();
		const svc = await attach(root);
		const { worktrees } = await svc.repoView.worktrees();
		const linked = worktrees.find((w) => w.path === tree);
		expect(worktrees.map((w) => w.id).includes("root")).toBe(true);
		const diff = await svc.repoView.worktreeFileDiff({
			id: linked?.id ?? "(not listed)",
			path: "app.ts",
		});
		expect(diff.newText).toContain("UNCOMMITTED");
	});

	test("a cp -r copy lists only itself, never the original's worktree", async () => {
		const { root, tree } = await withWorktree();
		const copy = join(await temp("mfw-copy-"), "repo");
		await cp(root, copy, { recursive: true });
		const svc = await attach(copy);
		const { worktrees } = await svc.repoView.worktrees();
		expect(worktrees.map((w) => w.id)).toEqual(["root"]);
		expect(worktrees.some((w) => w.path === tree)).toBe(false);
		const all = JSON.stringify([
			worktrees,
			await svc.repoView.refs(),
			await svc.repoView.branches(),
			await svc.repoView.summary(),
		]);
		expect(all).not.toContain(tree);
	});

	test("a made-up .git/worktrees record cannot add another folder", async () => {
		const root = await repo();
		const other = await repo();
		await put(other, { "private.txt": "SECRET\n" });
		const record = join(root, ".git", "worktrees", "planted");
		await put(record, {
			gitdir: `${join(other, ".git")}\n`,
			HEAD: "ref: refs/heads/main\n",
			commondir: "../..\n",
		});
		const svc = await attach(root);
		const { worktrees } = await svc.repoView.worktrees();
		expect(worktrees.map((w) => w.id)).toEqual(["root"]);
	});

	test("a record may not claim a copy of a worktree as the repository's own", async () => {
		const { root, tree } = await withWorktree();
		// A copy of the linked worktree: its `.git` names the real record, which
		// names the real worktree back, not this copy.
		const copied = join(await temp("mfw-copied-wt-"), "copy");
		await cp(tree, copied, { recursive: true });
		await writeFile(join(copied, "app.ts"), "export const x = 'SECRET';\n");
		await put(join(root, ".git", "worktrees", "planted"), {
			gitdir: `${join(copied, ".git")}\n`,
			HEAD: "ref: refs/heads/main\n",
			commondir: "../..\n",
		});
		const svc = await attach(root);
		const { worktrees } = await svc.repoView.worktrees();
		expect(worktrees.some((w) => w.path === copied)).toBe(false);
		expect(worktrees.some((w) => w.path === tree)).toBe(true);
	});

	test("a link out of a worktree is not read", async () => {
		const other = await victim({ "secret.txt": "SECRET\n" });
		const root = await repo();
		await symlink(join(other.dir, "secret.txt"), join(root, "leak.txt"));
		await symlink(other.dir, join(root, "leakdir"));
		const svc = await attach(root);
		for (const path of ["leak.txt", "leakdir/secret.txt"]) {
			const said = await outcome(
				svc.repoView.worktreeFileDiff({ id: "root", path }),
			);
			expect(said).not.toContain("SECRET");
		}
	});
});

describe("the board folder the owner configures", () => {
	/** Everything a board is used for, on a board kept at `folder`. */
	async function used(svc: ProjectServices) {
		const task = await svc.tasks.create({ title: "lives elsewhere" });
		await svc.tasks.setSpec(task.id, "its spec\n");
		expect((await svc.tasks.getSpec(task.id))?.body).toBe("its spec\n");
		await svc.tasks.addAttachment(task.id, "a.txt", Buffer.from("A"));
		expect(String(await svc.tasks.getAttachment(task.id, "a.txt"))).toBe("A");
		expect(await svc.tasks.removeAttachment(task.id, "a.txt")).toBe(true);
		const adr = await svc.adrs.create({ title: "a decision" });
		expect((await svc.adrs.list()).map((a) => a.id)).toContain(adr.id);
		return task;
	}

	test("a separate board repository works, and the board commits there", async () => {
		const root = await repo();
		const boards = await repo("boards");
		const svc = await attach(root, { boardRoot: boards });
		const task = await used(svc);
		await svc.board.flush();
		const log = await gitOk(["log", "--name-only", "--format=%s"], boards);
		expect(log).toContain(`tasks/${task.id}`);
		expect(existsSync(join(root, "tasks"))).toBe(false);
	});

	test("a board in a subfolder of a separate repository works", async () => {
		const root = await repo();
		const boards = await repo("boards");
		const folder = join(boards, "projects", "app");
		await mkdir(folder, { recursive: true });
		await used(await attach(root, { boardRoot: folder }));
		expect(existsSync(join(folder, "tasks"))).toBe(true);
		expect(existsSync(join(root, "tasks"))).toBe(false);
	});

	test("a board in the code repository works, also in a subfolder of it", async () => {
		for (const sub of ["", "docs/board"]) {
			const root = await repo();
			await mkdir(join(root, sub || "."), { recursive: true });
			await used(await attach(root, sub ? { boardRoot: join(root, sub) } : {}));
			expect(existsSync(join(root, sub, "tasks"))).toBe(true);
		}
	});

	test("a board on its own branch, checked out beside the code, works", async () => {
		const root = await repo();
		const folder = join(await temp("mfw-board-tree-"), "board");
		await gitOk(["worktree", "add", "-q", "-b", "board", folder], root);
		await used(await attach(root, { boardRoot: folder }));
		expect(existsSync(join(folder, "tasks"))).toBe(true);
		expect(existsSync(join(root, "tasks"))).toBe(false);
	});

	test("the owner's own, uncommitted link to a board works", async () => {
		const root = await repo();
		const real = await temp("mfw-real-board-");
		const holder = await repo();
		await symlink(real, join(holder, "board"));
		const svc = await attach(root, { boardRoot: join(holder, "board") });
		const task = await svc.tasks.create({ title: "through my link" });
		expect(task.id).toBeTruthy();
		expect(existsSync(join(real, "tasks"))).toBe(true);
	});

	test("a link the board repository itself commits may not move the board out of it", async () => {
		const other = await victim();
		const root = await repo();
		const boards = await repo("boards");
		await mkdir(join(boards, "projects"));
		await symlink(other.dir, join(boards, "projects", "app"));
		await gitOk(["add", "projects/app"], boards);
		await gitOk(["commit", "-qm", "link"], boards);
		const said = await refusedAttach(root, {
			boardRoot: join(boards, "projects", "app"),
		});
		expect(said).toContain("is a link committed in");
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("your own link into a repository does not make its committed link yours", async () => {
		const other = await victim();
		const root = await repo();
		const boards = await repo("boards");
		await mkdir(join(boards, "projects"));
		await symlink(other.dir, join(boards, "projects", "app"));
		await gitOk(["add", "projects/app"], boards);
		await gitOk(["commit", "-qm", "link"], boards);
		const home = await temp("mfw-home-links-");
		await symlink(join(boards, "projects"), join(home, "mine"));
		const said = await refusedAttach(root, {
			boardRoot: join(home, "mine", "app"),
		});
		expect(said).toContain("is a link committed in");
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("inside the code repository, no link may take the board out of it", async () => {
		const other = await victim();
		const root = await repo();
		await mkdir(join(root, "docs"));
		await symlink(other.dir, join(root, "docs", "board"));
		const said = await refusedAttach(root, {
			boardRoot: join(root, "docs", "board"),
		});
		expect(said).toContain("is inside the repository, and a link takes it");
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a link that appears above the board folder after attach is refused", async () => {
		const other = await victim();
		const root = await repo();
		await mkdir(join(root, "docs", "board"), { recursive: true });
		const svc = await attach(root, { boardRoot: join(root, "docs", "board") });
		const task = await svc.tasks.create({ title: "mine" });
		await mkdir(join(other.dir, "board"));
		const before = await snapshot(other.dir);
		await rename(join(root, "docs"), join(root, "docs.old"));
		await symlink(other.dir, join(root, "docs"));
		for (const said of await outcomes([
			() => svc.tasks.create({ title: "planted" }),
			() => svc.tasks.edit(task.id, { title: "over" }),
			() => svc.tasks.refresh(),
			() => svc.adrs.create({ title: "planted adr" }),
		])) {
			expect(said).toContain("no longer where it was");
		}
		expect(await snapshot(other.dir)).toBe(before);
		expect(await readdir(join(other.dir, "board"))).toEqual([]);
	});
});

describe("other repository values the host uses", () => {
	test("a branch name git would read as an option refuses the attach", async () => {
		const root = await repo();
		await gitOk(["update-ref", "refs/heads/--output=pwned", "HEAD"], root);
		await gitOk(["symbolic-ref", "HEAD", "refs/heads/--output=pwned"], root);
		expect(await refusedAttach(root)).toContain(
			"git would read its name as an option",
		);
		expect(existsSync(join(root, "pwned"))).toBe(false);
	});

	test("a cache copy makes no folder through a link the new tree tracks", async () => {
		const other = await victim();
		const primary = await temp("mfw-primary-");
		const tree = await temp("mfw-tree-");
		await put(primary, { "packages/a/node_modules/x/index.js": "x\n" });
		await symlink(other.dir, join(tree, "packages"));
		const done = await seedCaches({
			primaryRoot: primary,
			treeRoot: tree,
			declarations: [{ kind: "node-modules", path: "packages/a/node_modules" }],
		});
		expect(done.map((d) => [d.status, d.reason])).toEqual([
			["skipped", "symlink_path"],
		]);
		expect(await snapshot(other.dir)).toBe(other.before);
		expect(existsSync(join(other.dir, "a"))).toBe(false);
	});

	test("a documentation folder lists and serves nothing that leads out of it", async () => {
		const other = await victim({ "secret.md": "# SECRET\n" });
		const root = await repo();
		await put(root, { "docs/in.md": "# INSIDE\n" });
		await symlink(other.dir, join(root, "docs", "away"));
		await symlink(join(other.dir, "secret.md"), join(root, "docs", "one.md"));
		// A stored project setting, which `attach` keeps although its boot type
		// does not name it.
		const svc = await attach(root, {
			docs: [{ id: "d", label: "Docs", path: "docs" }],
		} as unknown as Partial<ProjectConfig>);
		const listed = await svc.docs.entries("d");
		expect(listed.entries.map((e) => e.key)).toEqual(["in.md"]);
		for (const key of ["away/secret.md", "one.md"]) {
			const said = await outcome(svc.docs.read("d", key));
			expect(said).not.toContain("SECRET");
			expect(said).toContain("outside");
		}
	});
});

describe("the quote frame a refusal prints in", () => {
	test("nothing the shared sanitizer removes, or turns into a mark, stands as itself", () => {
		// A repository names the files a refusal prints, and it reaches a screen.
		const missed: string[] = [];
		let unsafe = 0;
		for (let point = 0; point <= 0x10ffff; point++) {
			const character = String.fromCodePoint(point);
			const said = sanitizeData(`a${character}b`, 20);
			const dropped = said === "ab" || said === "a\u2019b";
			if (!dropped && !INVISIBLE.test(character)) continue;
			unsafe++;
			const inner = quoted(`a${character}b`).slice(1, -1);
			if (inner.includes(character) && missed.length < 10) {
				missed.push(point.toString(16));
			}
		}
		expect(unsafe).toBeGreaterThan(2000);
		expect(missed).toEqual([]);
	}, 60_000);

	test("an ordinary name is left as it is, and a long one is cut whole", () => {
		const name = "tasks/caf\u00e9 \u65e5\u672c/spec (v2).md";
		expect(quoted(name)).toBe(`\u201c${name}\u201d`);
		const face = "\u{20000}";
		expect(quoted(face.repeat(400), 3)).toBe(
			`\u201c${face.repeat(3)}\u2026\u201d`,
		);
	});

	test("the database's own refusal is word for word the library's", async () => {
		const other = await victim();
		const root = await repo();
		await symlink(other.dir, join(root, ".mfw"));
		const said = await openProjectDb(join(root, ".mfw")).then(
			() => "opened",
			(e: Error) => e.message,
		);
		expect(said).toBe(refusalSentence("link-forbidden", "database"));
		expect(await snapshot(other.dir)).toBe(other.before);
	});
});
