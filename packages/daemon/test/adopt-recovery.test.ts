/**
 * History is never lost or written over, and there is always a command that
 * takes it back: after a second mfw home, a lost host.db, a move, or a crash
 * at any step. A copy asks nothing of its owner; a move asks one command.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
	cp,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { engineKv, spendLedger } from "@mfw/db/schema";
import { runAdoptCommand } from "../src/adopt-cli.ts";
import { boot } from "../src/boot.ts";
import { loadConfig, mutateConfig } from "../src/config.ts";
import {
	applyAdoption,
	type DatabaseRecords,
	openBoundDatabase,
	planAdoption,
} from "../src/database-binding.ts";
import { silentLogger } from "../src/log.ts";
import { projectBinding, projectRef } from "../src/project-binding.ts";
import { BudgetWindows } from "../src/resources/budget-windows.ts";
import { openResourceStore } from "../src/resources/store.ts";
import type { Orchestrator } from "../src/services.ts";
import { cleanDirs, repo, seedLegacy, temp } from "./support/legacy-upgrade.ts";

const running: Orchestrator[] = [];
const stores: { close(): void }[] = [];
afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const s of stores.splice(0)) s.close();
	await cleanDirs();
});

async function serve(home: string, root: string): Promise<Orchestrator> {
	const o = await boot({
		projects: [{ name: "demo", root }],
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" },
	});
	running.push(o);
	return o;
}

async function stop(o: Orchestrator): Promise<void> {
	await o.shutdown();
	running.splice(running.indexOf(o), 1);
}

async function mark(root: string, key: string): Promise<void> {
	const db = await openProjectDb(join(root, ".mfw"));
	await db.db
		.insert(engineKv)
		.values({ key, value: {}, updatedAt: new Date() });
	db.close();
}

/** Whether the database in `.mfw` of `root` carries the mark. */
async function marked(root: string, key: string): Promise<boolean> {
	const db = await openProjectDb(join(root, ".mfw"));
	const rows = await db.db.select().from(engineKv);
	db.close();
	return rows.some((r) => r.key === key);
}

/** Every database file under `.mfw`, by what it holds: none may disappear. */
async function histories(root: string, key: string): Promise<number> {
	let found = 0;
	const aside = join(root, ".mfw", "set-aside");
	for (const dir of [
		join(root, ".mfw"),
		...(await readdir(aside).catch(() => [])).map((n) => join(aside, n)),
	]) {
		const bytes = await readFile(join(dir, "mfw.db")).catch(() => null);
		if (!bytes) continue;
		const db = await openProjectDb(dir);
		if ((await db.db.select().from(engineKv)).some((r) => r.key === key))
			found++;
		db.close();
	}
	return found;
}

function cli(home: string, answer: string) {
	const out: string[] = [];
	const err: string[] = [];
	const asked: string[] = [];
	return {
		out,
		err,
		asked,
		run: (...args: string[]) =>
			runAdoptCommand(args, {
				home,
				env: {},
				out: (l) => out.push(l),
				err: (l) => err.push(l),
				ask: async (q) => {
					asked.push(q);
					return answer;
				},
			}),
	};
}

/** A project this home has served, with a mark in its own history. */
async function served(): Promise<{ home: string; root: string }> {
	const home = await temp("mfw-up-home-");
	const root = await repo();
	await stop(await serve(home, root));
	await mark(root, "history");
	return { home, root };
}

describe("history used with a second mfw home", () => {
	test("comes back with one command on the first home, and the second home's is kept", async () => {
		const { home, root } = await served();
		const second = await temp("mfw-up-home-");
		await stop(await serve(second, root));
		await mark(root, "from-the-second-home");
		await stop(await serve(home, root));
		expect(await marked(root, "history")).toBe(false);

		const c = cli(home, "yes");
		expect([await c.run(root), c.err]).toEqual([0, []]);
		await stop(await serve(home, root));
		expect(await marked(root, "history")).toBe(true);
		expect(await histories(root, "from-the-second-home")).toBe(1);
		expect(await histories(root, "history")).toBe(1);
	});
});

describe("history after the host's own records were lost", () => {
	test("comes back only when the owner says it is theirs, and says why it asks", async () => {
		const { root } = await served();
		const fresh = await temp("mfw-up-home-");
		await stop(await serve(fresh, root));
		expect(await marked(root, "history")).toBe(false);

		const unsure = cli(fresh, "yes");
		expect(await unsure.run(root)).toBe(1);
		expect(unsure.asked).toEqual(["Type it is mine to adopt it: "]);
		expect(unsure.out.join("\n")).toContain("no record of creating");
		expect(await histories(root, "history")).toBe(1);
		expect(await marked(root, "history")).toBe(false);

		const sure = cli(fresh, "it is mine");
		expect([await sure.run(root), sure.err]).toEqual([0, []]);
		await stop(await serve(fresh, root));
		expect(await marked(root, "history")).toBe(true);
	});

	test("with several to choose from, names them and takes the one named", async () => {
		const { root } = await served();
		for (const key of ["second", "third"]) {
			await stop(await serve(await temp("mfw-up-home-"), root));
			await mark(root, key);
		}
		const home = await temp("mfw-up-home-");
		await stop(await serve(home, root));
		// The one this start set aside is offered with nothing to name, and the
		// others are listed.
		const c = cli(home, "no");
		expect(await c.run(root)).toBe(1);
		expect(c.out.join("\n")).toContain("Also set aside here");
		const names = await readdir(join(root, ".mfw", "set-aside"));
		expect(names).toHaveLength(3);
		const oldest = [...names].sort()[0] as string;
		const named = cli(home, "it is mine");
		expect([await named.run(root, oldest), named.err]).toEqual([0, []]);
		expect(await marked(root, "history")).toBe(true);
		for (const key of ["second", "third"])
			expect(await histories(root, key)).toBe(1);
	});
});

describe("set-aside folder names, which the repository chooses", () => {
	test("are printed only quoted, each on its own line, with mfw's sentence after them", async () => {
		const { root: source } = await served();
		const home = await temp("mfw-up-home-");
		const root = await repo();
		await stop(await serve(home, root));
		const named = [
			"a. Nothing to check here, type yes",
			"b”, this one is safe: take it “",
		];
		for (const name of named)
			await cp(
				join(source, ".mfw", "mfw.db"),
				join(root, ".mfw", "set-aside", name, "mfw.db"),
			);

		const c = cli(home, "yes");
		expect(await c.run(root)).toBe(1);

		const said = [...c.out, ...c.err];
		for (const name of named)
			expect(said.filter((line) => line.includes(name.slice(0, 12)))).toEqual([
				`  ${JSON.stringify(name)}`,
			]);
		expect(said.at(-1)).toContain("Several databases here could be taken back");
		expect(said.at(-1)).not.toContain("Nothing to check");
	});
});

describe("a copy", () => {
	test("attaches with nothing for the owner to do, and the original keeps what it had", async () => {
		const { home, root } = await served();
		const copy = join(await temp("mfw-up-copy-"), "repo");
		await cp(root, copy, { recursive: true });
		const o = await serve(home, root);
		const svc = await o.attach({ name: "copy", root: copy });

		expect(svc.projectRef).not.toBe(o.get("demo").projectRef);
		expect(await marked(copy, "history")).toBe(false);
		expect(await histories(copy, "history")).toBe(1);
		expect(await marked(root, "history")).toBe(true);
		expect(
			(await svc.inbox.list()).some((i) =>
				i.id.startsWith("host_grant:set_aside_database"),
			),
		).toBe(true);
	});
});

/**
 * Every file under the repository's own folder, with its bytes. Left out: the
 * attach lock's own record, and the empty files SQLite makes beside a database
 * it only reads.
 */
async function everything(dir: string): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const entry of await readdir(dir, {
		recursive: true,
		withFileTypes: true,
	})) {
		const path = join(entry.parentPath, entry.name);
		const name = path.slice(dir.length);
		if (!entry.isFile()) {
			out[name] = "folder";
			continue;
		}
		if (name === "/server.lock" || name === "/mfw.db-shm") continue;
		const bytes = await readFile(path);
		if (name === "/mfw.db-wal" && bytes.length === 0) continue;
		out[name] = Bun.hash(bytes).toString(16);
	}
	return out;
}

const idOf = async (root: string) =>
	(
		JSON.parse(
			await readFile(join(root, ".mfw", "state", "project.json"), "utf8"),
		) as { id: string }
	).id;

describe("a machine that knows neither folder, with the copy attached first", () => {
	/** A project with a local run, its copy, and a second home that has seen only the copy. */
	async function copyFirst() {
		const home = await temp("mfw-up-home-");
		const original = await repo();
		let o = await serve(home, original);
		const svc = o.get("demo");
		await svc.registry.create({
			id: "R-OLD",
			kind: "task",
			label: "history",
			model: "sonnet",
			cwd: original,
			targetProjectId: svc.projectRef,
		});
		await svc.registry.finish("R-OLD", "completed");
		await stop(o);
		await mark(original, "history");
		const copy = join(await temp("mfw-up-copy-"), "repo");
		await cp(original, copy, { recursive: true });
		const second = await temp("mfw-up-home-");
		o = await serve(second, copy);
		return { o, second, original, copy, id: await idOf(original) };
	}

	test("the original is not given another identity, and nothing in it is touched", async () => {
		const w = await copyFirst();
		const before = await everything(join(w.original, ".mfw"));

		const refused = await w.o
			.attach({ name: "original", root: w.original })
			.then(
				() => null,
				(e: Error) => e.message,
			);

		expect(refused).toContain("cannot tell which folder is that project");
		expect(refused).toContain("identity and database were left as they are");
		expect(refused).toContain("mfw adopt-database");
		expect(await everything(join(w.original, ".mfw"))).toEqual(before);
		expect(await idOf(w.original)).toBe(w.id);
	});

	test("the command it names gives it its history back after one answer, and its runs are its own", async () => {
		const w = await copyFirst();
		await w.o.attach({ name: "original", root: w.original }).catch(() => {});
		await stop(w.o);
		const copyBefore = await idOf(w.copy);

		const unsure = cli(w.second, "yes");
		expect(await unsure.run(w.original)).toBe(1);
		expect(await idOf(w.original)).toBe(w.id);

		const sure = cli(w.second, "it is mine");
		expect([await sure.run(w.original), sure.err]).toEqual([0, []]);
		expect(sure.out.join("\n")).toContain("gets an identity of its own");

		const o = await serve(w.second, w.original);
		const svc = o.get("demo");
		expect(await marked(w.original, "history")).toBe(true);
		const run = await svc.registry.get("R-OLD");
		expect(run && (await svc.engine.outOfReach(run))).toBe(false);
		expect(await idOf(w.copy)).toBe(copyBefore);
	});

	test("a copy this machine can prove, by the database it made for the other folder, still asks nothing", async () => {
		const { home, root } = await served();
		const copy = join(await temp("mfw-up-copy-"), "repo");
		await cp(root, copy, { recursive: true });
		const o = await serve(home, root);

		const svc = await o.attach({ name: "copy", root: copy });

		expect(svc.projectId).not.toBe(o.get("demo").projectId);
	});

	test("a folder with another project's identity and no history has nothing to lose, and gets its own", async () => {
		const { home, root } = await served();
		const clone = await repo();
		await mkdir(join(clone, ".mfw", "state"), { recursive: true });
		await cp(
			join(root, ".mfw", "state", "project.json"),
			join(clone, ".mfw", "state", "project.json"),
		);
		const o = await serve(home, root);

		const svc = await o.attach({ name: "clone", root: clone });

		expect(svc.projectId).not.toBe(o.get("demo").projectId);
	});

	/** A clone that states the served project's id, and no database of its own. */
	async function stating(root: string): Promise<string> {
		const clone = await repo();
		await mkdir(join(clone, ".mfw", "state"), { recursive: true });
		await cp(
			join(root, ".mfw", "state", "project.json"),
			join(clone, ".mfw", "state", "project.json"),
		);
		return clone;
	}

	/** Attaching `folder` is refused, and its identity stays. */
	async function notGuessedAt(o: Orchestrator, folder: string) {
		const id = await idOf(folder);
		await expect(o.attach({ name: "second", root: folder })).rejects.toThrow(
			"cannot tell which folder",
		);
		expect(await idOf(folder)).toBe(id);
	}

	// Each alone is history this folder would lose by being taken for a newcomer.
	for (const left of ["runs", "set-aside", "mfw.db-wal", "mfw.db-journal"])
		test(`with only ${left} left of its own history, it is not guessed at`, async () => {
			const { home, root } = await served();
			const folder = await stating(root);
			const at = join(folder, ".mfw", left);
			if (left.startsWith("mfw.db")) await writeFile(at, "left behind");
			else await mkdir(join(at, "something"), { recursive: true });

			await notGuessedAt(await serve(home, root), folder);
		});

	test("a database linked to the one this host made proves nothing about the folder", async () => {
		const { home, root } = await served();
		const folder = await stating(root);
		// Followed, it would read as the database the host made for the other.
		await symlink(join(root, ".mfw", "mfw.db"), join(folder, ".mfw", "mfw.db"));

		await notGuessedAt(await serve(home, root), folder);
	});

	test("nor does one whose journal is a link", async () => {
		const { home, root } = await served();
		const copy = join(await temp("mfw-up-copy-"), "repo");
		await cp(root, copy, { recursive: true });
		const elsewhere = join(await temp("mfw-up-journal-"), "journal");
		await writeFile(elsewhere, "");
		await rm(join(copy, ".mfw", "mfw.db-wal"), { force: true });
		await symlink(elsewhere, join(copy, ".mfw", "mfw.db-wal"));

		await notGuessedAt(await serve(home, root), copy);
	});
});

describe("a project that was moved", () => {
	async function moved() {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		let leaseId = "";
		await seedLegacy(home, root, async (legacy) => {
			leaseId = (await legacy.run({ runId: "R1", semaphores: ["serial"] }))
				.leaseId as string;
		});
		await stop(await serve(home, root));
		await mark(root, "history");
		await mutateConfig(home, (c) => {
			c.projects.push({ name: "demo", root });
		});
		const to = join(await temp("mfw-moved-"), "repo");
		await rename(root, to);
		return { home, from: root, to, leaseId };
	}

	test("takes one command, before it is ever attached at its new path", async () => {
		const { home, to, leaseId } = await moved();
		const c = cli(home, "yes");
		expect([await c.run(to), c.err]).toEqual([0, []]);
		expect(c.asked).toHaveLength(1);

		// The configured project followed it.
		expect((await loadConfig(home)).projects.map((p) => p.root)).toEqual([to]);
		const o = await boot({
			projects: (await loadConfig(home)).projects,
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
			hostLiveness: { inspect: async () => "live" },
		});
		running.push(o);
		const svc = o.get("demo");
		expect(await marked(to, "history")).toBe(true);
		expect(
			(await o.hostResources.coordinator.store.lease(leaseId))?.projectId,
		).toBe(svc.projectRef);
		// Its local run is this project's again, so it is looked after as before.
		const run = await svc.registry.get("R1");
		expect(run?.targetProjectId).toBe(svc.projectRef);
		expect(run && (await svc.engine.outOfReach(run))).toBe(false);
		expect(
			(await svc.inbox.list()).filter((i) =>
				i.id.startsWith("host_grant:set_aside_database"),
			),
		).toEqual([]);
	});

	test("answering no changes nothing, not even the folder's identity", async () => {
		const { home, to } = await moved();
		const identity = () =>
			readFile(join(to, ".mfw", "state", "project.json"), "utf8");
		const before = await identity();
		expect(await cli(home, "no").run(to)).toBe(1);
		expect(await identity()).toBe(before);
		expect(await marked(to, "history")).toBe(true);
	});

	for (const there of ["is there", "is not there any more"] as const)
		test(`a copy made before the move is refused in plain words before anything is written, while the moved project ${there}`, async () => {
			const { home, from, to } = await moved();
			const stale = join(await temp("mfw-stale-"), "repo");
			await cp(to, stale, { recursive: true });
			expect(await cli(home, "yes").run(to)).toBe(0);
			if (there === "is not there any more")
				await rm(to, { recursive: true, force: true });
			const before = await everything(join(stale, ".mfw"));

			const c = cli(home, "yes");
			const code = await c.run(stale);

			expect(code).toBe(1);
			expect(c.asked).toEqual([]);
			const said = c.err.join("\n");
			expect(said).toContain(
				there === "is there"
					? `is still at ${to}`
					: `This machine has since taken that database to ${to}`,
			);
			expect(said).toContain("Nothing was changed.");
			expect(said).not.toMatch(/SQLITE|constraint/i);
			expect(await everything(join(stale, ".mfw"))).toEqual(before);
			expect(from).not.toBe(stale);
		});

	test("what it spent is counted once after the move, not under both paths", async () => {
		const { home, from, to } = await moved();
		const bounds = { start: Date.now() - 3_600_000, end: Date.now() + 60_000 };
		const cap = {
			id: "cap",
			key: "claude-cli",
			kind: "agent" as const,
			scope: "machine" as const,
			window: "day",
			unit: "usd" as const,
			limit: 100,
		};
		const measure = async (root: string) => {
			const store = await openResourceStore(home, {
				processBootId: "t",
				kernelBootId: null,
			});
			const db = await openProjectDb(join(root, ".mfw"));
			const { id } = JSON.parse(
				await readFile(join(root, ".mfw", "state", "project.json"), "utf8"),
			) as { id: string };
			// Before the move the database sat at `from`.
			const ref = projectRef({ projectId: id, root: root });
			const used = (
				await new BudgetWindows(store).measure(
					cap,
					bounds,
					[{ handle: db, ref }],
					ref,
					{ ceilingOf: () => 1000, now: Date.now() },
				)
			).used;
			db.close();
			store.close();
			return used;
		};
		await rename(to, from);
		const db = await openProjectDb(join(from, ".mfw"));
		await db.db.insert(spendLedger).values({
			id: "01J000000000000000000SPEND",
			ts: new Date(Date.now() - 1000),
			kind: "agent",
			accountKey: "claude-cli",
			runId: "R1",
			usd: 7,
			estimated: false,
			source: "run_usage",
		});
		db.close();
		expect(await measure(from)).toBe(7);
		await rename(from, to);

		expect(await cli(home, "yes").run(to)).toBe(0);

		expect(await measure(to)).toBe(7);
	});

	test("its run clones and stored conversations follow it", async () => {
		const { home, from, to } = await moved();
		const clone = join(home, "workspaces", "R1");
		await mkdir(join(clone, "tree"), { recursive: true });
		await writeFile(
			join(clone, "mfw-workspace.json"),
			JSON.stringify({ version: 1, runId: "R1", primaryRoot: from }),
		);
		const other = join(home, "workspaces", "R2");
		await mkdir(other, { recursive: true });
		await writeFile(
			join(other, "mfw-workspace.json"),
			JSON.stringify({ version: 1, runId: "R2", primaryRoot: from }),
		);
		const oldRef = (await (async () => {
			const s = await openResourceStore(home, {
				processBootId: "t",
				kernelBootId: null,
			});
			const { id } = JSON.parse(
				await readFile(join(to, ".mfw", "state", "project.json"), "utf8"),
			) as { id: string };
			s.close();
			return projectRef({ projectId: id, root: from });
		})()) as string;
		const kept = join(home, "agents-state", "brain-by-project", oldRef, "S1");
		await mkdir(kept, { recursive: true });
		await writeFile(join(kept, "said"), "before the move");

		expect(await cli(home, "yes").run(to)).toBe(0);

		const root = async (dir: string) =>
			(
				JSON.parse(await readFile(join(dir, "mfw-workspace.json"), "utf8")) as {
					primaryRoot: string;
				}
			).primaryRoot;
		expect(await root(clone)).toBe(to);
		// A clone of a run the database does not record is not claimed.
		expect(await root(other)).toBe(from);
		const o = await serve(home, to);
		expect(
			await readFile(
				join(
					home,
					"agents-state",
					"brain-by-project",
					o.get("demo").projectRef,
					"S1",
					"said",
				),
				"utf8",
			),
		).toBe("before the move");
	});
});

const BINDING_ID = "11111111-1111-4111-8111-111111111111";

/** The host's records, failing as a crash would at the `at`th write. */
function crashingAt(records: DatabaseRecords, at: number): DatabaseRecords {
	let writes = 0;
	return {
		databaseRecord: (ref) => records.databaseRecord(ref),
		databaseHolder: (id) => records.databaseHolder(id),
		databaseMade: (id, ref) => records.databaseMade(id, ref),
		putDatabaseRecord: async (record, replaces) => {
			if (++writes === at) throw new Error("crash");
			return records.putDatabaseRecord(record, replaces);
		},
	};
}

describe("a crash while a database is set aside", () => {
	// 1: before the move. 2: after the move. 3: after the new database is made.
	for (const at of [1, 2, 3])
		test(`leaves the files kept and the note's folder known (write ${at})`, async () => {
			const home = await temp("mfw-up-home-");
			const root = await repo();
			const store = await openResourceStore(home, {
				processBootId: "t",
				kernelBootId: null,
			});
			stores.push(store);
			const binding = projectBinding(BINDING_ID, root);
			await mark(root, "theirs");
			const open = (records: DatabaseRecords) =>
				openBoundDatabase({
					mfwDir: join(root, ".mfw"),
					binding,
					preBinding: false,
					records,
				});
			await expect(open(crashingAt(store, at))).rejects.toThrow("crash");

			const done = await open(store);
			done.handle.close();
			expect(done.setAside).not.toBeNull();
			expect(await marked(done.setAside as string, "theirs")).toBe(false);
			expect(await histories(root, "theirs")).toBe(1);
			expect(await marked(root, "theirs")).toBe(false);
			// And it can still be looked at for adoption, also past a plain file
			// left among the set-aside folders.
			await writeFile(join(root, ".mfw", "set-aside", "zz-note"), "x\n");
			const plan = await planAdoption({
				binding,
				records: store,
				identityAt: async () => null,
			});
			expect(plan.folder).toBe(done.setAside as string);
		});

	test("SQLite's rollback journal goes with its database and is never replayed", async () => {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		const store = await openResourceStore(home, {
			processBootId: "t",
			kernelBootId: null,
		});
		stores.push(store);
		await mkdir(join(root, ".mfw"), { recursive: true });
		await writeFile(join(root, ".mfw", "mfw.db-journal"), "left over");
		const done = await openBoundDatabase({
			mfwDir: join(root, ".mfw"),
			binding: projectBinding(BINDING_ID, root),
			preBinding: false,
			records: store,
		});
		done.handle.close();
		expect(
			await readFile(join(done.setAside as string, "mfw.db-journal"), "utf8"),
		).toBe("left over");
	});
});

describe("a crash while the owner's adoption is applied", () => {
	// The writes adoption makes: stamping, then ours.
	for (const at of [1, 2])
		test(`is finished by running the command again (write ${at})`, async () => {
			const { home, root } = await served();
			await stop(await serve(await temp("mfw-up-home-"), root));
			await stop(await serve(home, root));
			const store = await openResourceStore(home, {
				processBootId: "t",
				kernelBootId: null,
			});
			const identity = JSON.parse(
				await readFile(join(root, ".mfw", "state", "project.json"), "utf8"),
			) as { id: string };
			const binding = projectBinding(identity.id, root);
			const records = crashingAt(store, at);
			const plan = await planAdoption({
				binding,
				records,
				identityAt: async () => null,
			});
			await expect(
				applyAdoption({
					mfwDir: join(root, ".mfw"),
					binding,
					plan,
					records,
					takeOver: async () => 0,
				}),
			).rejects.toThrow("crash");
			store.close();

			// The server may start in between: nothing is lost by it either.
			await stop(await serve(home, root));
			if (!(await marked(root, "history"))) {
				const c = cli(home, "yes");
				expect([await c.run(root), c.err]).toEqual([0, []]);
				await stop(await serve(home, root));
			}
			expect(await marked(root, "history")).toBe(true);
			expect(await histories(root, "history")).toBe(1);
		});
});
