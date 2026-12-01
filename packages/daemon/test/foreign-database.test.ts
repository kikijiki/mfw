import { afterEach, describe, expect, test } from "bun:test";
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
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { dispatchAdmissions, engineKv, runs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { BUN_NO_AUTOLOAD } from "../../core/src/bun-start.ts";
import { runAdoptCommand } from "../src/adopt-cli.ts";
import { boot } from "../src/boot.ts";
import {
	openBoundDatabase,
	readDatabaseIdentity,
} from "../src/database-binding.ts";
import { executionOwnerKey } from "../src/execution-target.ts";
import { silentLogger } from "../src/log.ts";
import {
	projectBinding,
	projectRef,
	readProjectBinding,
} from "../src/project-binding.ts";
import { projectClaim } from "../src/resources/claims.ts";
import { openResourceStore } from "../src/resources/store.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import { sshRunRef } from "../src/ssh-execution-target.ts";
import {
	cleanDirs,
	copyKnownBefore,
	repo,
	seedLegacy,
	temp,
} from "./support/legacy-upgrade.ts";

/**
 * A project database belongs to one binding. A repository that is copied or
 * moved brings its database along: this host never uses one it did not record
 * for that binding, and, where an older version let a copy's database through,
 * no id in it reaches another project's host records.
 */

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await cleanDirs();
});

const askedRemote: string[][] = [];

async function serve(
	home: string,
	projects: { name: string; root: string }[],
): Promise<Orchestrator> {
	const o = await boot({
		projects,
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" },
		sshTransport: () => ({
			run: async (argv: readonly string[]) => {
				askedRemote.push([...argv]);
				return {
					stdout: '{"state":"running"}',
					stderr: "",
					exitCode: 0,
					truncated: false,
				};
			},
			runWithSecrets: async () => ({
				stdout: "",
				stderr: "",
				exitCode: 0,
				truncated: false,
			}),
			upload: async () => {},
			download: async () => new Uint8Array(),
		}),
	});
	running.push(o);
	for (const svc of o.list()) await svc.supervisor.reconcile();
	return o;
}

async function stop(o: Orchestrator): Promise<void> {
	await o.shutdown();
	running.splice(running.indexOf(o), 1);
}

/** The original, with one live run holding its max-1 semaphore. */
async function original(home: string, target: "local" | "ssh") {
	const root = await repo();
	const leaseId = (await seedLegacy(home, root, async (legacy) => {
		const ref = sshRunRef("box", executionOwnerKey(legacy.id, "R1", 1));
		const seeded = await legacy.run({
			runId: "R1",
			semaphores: ["serial"],
			target,
			workspacePath: null,
			...(target === "ssh"
				? {
						targetLeaseRef: ref,
						targetExecutionPath: `/home/agent/.mfw-runs/${ref.slice(-32)}/workspace`,
					}
				: {}),
		});
		return seeded.leaseId;
	})) as string;
	return { root, leaseId };
}

async function freshCopy(from: string): Promise<string> {
	const copy = join(await temp("mfw-up-copy-"), "repo");
	await cp(from, copy, { recursive: true });
	await rm(join(copy, ".mfw", "state", "project.json"));
	return copy;
}

async function setState(root: string, state: string): Promise<void> {
	const db = await openProjectDb(join(root, ".mfw"));
	await db.db.update(runs).set({ state: state as never });
	db.close();
}

async function originalUntouched(
	o: Orchestrator,
	leaseId: string,
): Promise<void> {
	const first = o.get("original");
	const lease = await o.hostResources.coordinator.store.lease(leaseId);
	expect(lease?.state).not.toBe("released");
	expect(lease?.projectId).toBe(first.projectRef);
	await first.resources.register({ id: "serial", maxConcurrent: 1 });
	const second = await o.hostResources.coordinator.canAdmit({
		projectId: first.projectRef,
		claims: [projectClaim(first.projectRef, "serial")],
	});
	expect(second.status).toBe("blocked");
}

const rowsOf = async (svc: ProjectServices) =>
	(await svc.registry.list({})).map((r) => r.id);

/** Everything the copy does by itself, and everything its owner can press. */
async function actOn(copy: ProjectServices): Promise<void> {
	for (let pass = 0; pass < 3; pass++) {
		await copy.admission.reconcile();
		await copy.supervisor.reconcile();
		await copy.supervisor.pass();
	}
	await copy.engine.stop("R1").catch(() => {});
	await copy.engine.confirmRemoteGone("R1").catch(() => {});
	await copy.supervisor.pass();
	await copy.supervisor.pass();
	await copy.admission.releaseRun("R1").catch(() => {});
	await copy.admission.reconcile();
}

describe("a copied repository that keeps its database", () => {
	for (const target of ["local", "ssh"] as const)
		for (const state of ["running", "completed"] as const)
			test(`gets a fresh one: the original's ${target} run (${state} in the copy) keeps what it holds`, async () => {
				const home = await temp("mfw-up-home-");
				const { root, leaseId } = await original(home, target);
				const copy = await freshCopy(root);
				if (state === "completed") await setState(copy, state);
				const o = await serve(home, [{ name: "original", root }]);
				askedRemote.length = 0;
				const svc = await o.attach({ name: "copy", root: copy });

				expect(await rowsOf(svc)).toEqual([]);
				expect(await svc.handle.db.select().from(dispatchAdmissions)).toEqual(
					[],
				);
				await actOn(svc);
				await originalUntouched(o, leaseId);
				expect(askedRemote.filter((a) => !a.includes("observe"))).toEqual([]);
			});

	test("keeps the database whole, set aside, and says so in one plain note", async () => {
		const home = await temp("mfw-up-home-");
		const { root } = await original(home, "local");
		await serve(home, [{ name: "original", root }]).then(stop);
		const copy = await freshCopy(root);
		const before = await readDatabaseIdentity(join(copy, ".mfw", "mfw.db"));
		const o = await serve(home, [{ name: "copy", root: copy }]);

		const folders = await readdir(join(copy, ".mfw", "set-aside"));
		expect(folders).toHaveLength(1);
		const kept = join(copy, ".mfw", "set-aside", folders[0] as string);
		expect(await readDatabaseIdentity(join(kept, "mfw.db"))).toEqual(
			before as never,
		);
		const db = await openProjectDb(kept);
		expect((await db.db.select().from(runs)).map((r) => r.id)).toEqual(["R1"]);
		db.close();
		const notes = (await o.get("copy").inbox.list()).filter((i) =>
			i.id.startsWith("host_grant:set_aside_database"),
		);
		expect(notes).toHaveLength(1);
		expect(notes[0]?.detail).toContain("mfw adopt-database");
		expect(notes[0]?.detail).toContain(kept);

		// A restart keeps the fresh one: nothing more is set aside, the note stays.
		await stop(o);
		const again = await serve(home, [{ name: "copy", root: copy }]);
		expect(await readdir(join(copy, ".mfw", "set-aside"))).toHaveLength(1);
		expect(
			(await again.get("copy").inbox.list()).filter((i) =>
				i.id.startsWith("host_grant:set_aside_database"),
			),
		).toHaveLength(1);
	});
});

describe("a copy the older version already ran as its own", () => {
	for (const target of ["local", "ssh"] as const)
		for (const state of ["running", "completed"] as const)
			test(`its database is adopted, and the original's ${target} lease is refused to it (${state})`, async () => {
				const home = await temp("mfw-up-home-");
				const { root, leaseId } = await original(home, target);
				const copy = await copyKnownBefore(home, root);
				if (state === "completed") await setState(copy, state);
				const o = await serve(home, [
					{ name: "original", root },
					{ name: "copy", root: copy },
				]);
				askedRemote.length = 0;
				const svc = o.get("copy");
				expect(await rowsOf(svc)).toEqual(["R1"]);
				await actOn(svc);
				await originalUntouched(o, leaseId);
				// Nothing is left retrying for ever.
				expect((await svc.supervisor.pass()).errors).toBe(0);
				const notes = (await svc.inbox.list()).filter((i) =>
					i.id.startsWith("host_grant:remote_run"),
				);
				for (const note of notes) {
					expect(note.detail).not.toContain("pkill");
					expect(note.detail).not.toContain("runpodctl");
				}
				expect(askedRemote).toEqual([]);
			});

	test("a row pointed at another project's lease after attach releases nothing", async () => {
		const home = await temp("mfw-up-home-");
		const { root, leaseId } = await original(home, "local");
		const other = await repo();
		await seedLegacy(home, other, (legacy) =>
			legacy.run({ runId: "R9", semaphores: ["other"] }),
		);
		const o = await serve(home, [
			{ name: "original", root },
			{ name: "other", root: other },
		]);
		const victim = await o.hostResources.coordinator.store.lease(leaseId);
		const svc = o.get("other");
		await svc.handle.db
			.update(dispatchAdmissions)
			.set({ hostLeaseId: leaseId, waiterId: victim?.waiterId as string });
		await svc.admission.releaseRun("R9");
		await svc.admission.reconcile();
		await originalUntouched(o, leaseId);
	});
});

describe("which database is a binding's own", () => {
	const open = async (home: string, root: string, preBinding = false) => {
		const store = await openResourceStore(home, {
			processBootId: "t",
			kernelBootId: null,
		});
		const binding = projectBinding(
			"11111111-1111-4111-8111-111111111111",
			root,
		);
		const bound = await openBoundDatabase({
			mfwDir: join(root, ".mfw"),
			binding,
			preBinding,
			records: store,
		});
		const kv = await bound.handle.db.select().from(engineKv);
		bound.handle.close();
		const record = await store.databaseRecord(projectRef(binding));
		store.close();
		return {
			setAside: bound.setAside,
			keys: kv.map((r) => r.key).sort(),
			record,
		};
	};
	const marker = async (root: string, key: string) => {
		const db = await openProjectDb(join(root, ".mfw"));
		await db.db
			.insert(engineKv)
			.values({ key, value: {}, updatedAt: new Date() });
		db.close();
	};

	test("a new one is made, recorded, and kept", async () => {
		const [home, root] = [await temp("mfw-h-"), await repo()];
		const first = await open(home, root);
		expect(first.setAside).toBeNull();
		expect(first.record?.state).toBe("ours");
		await marker(root, "mine");
		const second = await open(home, root);
		expect(second.setAside).toBeNull();
		expect(second.keys).toEqual(["database_identity", "mine"]);
	});

	test("one the host never made is set aside, whatever it carries", async () => {
		const [home, root] = [await temp("mfw-h-"), await repo()];
		await marker(root, "theirs");
		const out = await open(home, root);
		expect(out.setAside).not.toBeNull();
		expect(out.keys).toEqual(["database_identity"]);
	});

	test("an older one at a known path is adopted once, never a second", async () => {
		const [home, root] = [await temp("mfw-h-"), await repo()];
		await marker(root, "older");
		const first = await open(home, root, true);
		expect(first.setAside).toBeNull();
		expect(first.keys).toEqual(["database_identity", "older"]);
		// Swapped for another with no identity: the path is still "known".
		await rm(join(root, ".mfw", "mfw.db"));
		await marker(root, "swapped");
		const second = await open(home, root, true);
		expect(second.setAside).not.toBeNull();
		expect(second.keys).toEqual(["database_identity"]);
	});

	test("another binding's database dropped into the repository is set aside", async () => {
		const home = await temp("mfw-h-");
		const [a, b] = [await repo(), await repo()];
		await open(home, a);
		await open(home, b);
		await marker(a, "a-rows");
		// A whole copy under a new file, as `cp -r` would leave one.
		const whole = join(await temp("mfw-whole-"), "mfw.db");
		const source = await openProjectDb(join(a, ".mfw"));
		await source.client.execute(`VACUUM INTO '${whole}'`);
		source.close();
		for (const name of ["mfw.db", "mfw.db-wal", "mfw.db-shm"])
			await rm(join(b, ".mfw", name), { force: true });
		await rename(whole, join(b, ".mfw", "mfw.db"));
		const out = await open(home, b);
		expect(out.setAside).not.toBeNull();
		expect(out.keys).toEqual(["database_identity"]);
	});

	test("a link to another database is moved aside, its target not opened or moved", async () => {
		const home = await temp("mfw-h-");
		const [a, b] = [await repo(), await repo()];
		await open(home, a);
		await open(home, b);
		await rm(join(b, ".mfw", "mfw.db"));
		await symlink(join(a, ".mfw", "mfw.db"), join(b, ".mfw", "mfw.db"));
		const before = await readDatabaseIdentity(join(a, ".mfw", "mfw.db"));
		const out = await open(home, b, true);
		expect(out.setAside).not.toBeNull();
		expect(out.keys).toEqual(["database_identity"]);
		// The link itself was moved: the other project's file is where and what it was.
		expect((await lstat(join(a, ".mfw", "mfw.db"))).isFile()).toBe(true);
		expect(await readDatabaseIdentity(join(a, ".mfw", "mfw.db"))).toEqual(
			before as never,
		);
		expect(
			(await lstat(join(out.setAside as string, "mfw.db"))).isSymbolicLink(),
		).toBe(true);
	});

	// Asked before the identity is read, which opens the database: SQLite
	// itself would then refuse the link, and the attach with it.
	// The database is made and marked by another process. `close()` leaves a
	// SQLite connection open until it is collected, and the last one to close
	// deletes the journals by name: in this process, that could take away the
	// link a test had just planted.
	const madeElsewhere = async (home: string, root: string) => {
		const child = Bun.spawn(
			[
				process.execPath,
				...BUN_NO_AUTOLOAD,
				join(import.meta.dir, "support/bound-database.ts"),
				home,
				root,
				"11111111-1111-4111-8111-111111111111",
				"mine",
			],
			{ stdout: "ignore", stderr: "pipe" },
		);
		const [code, said] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
		]);
		expect([code, said]).toEqual([0, ""]);
	};

	for (const journal of ["mfw.db-wal", "mfw.db-shm", "mfw.db-journal"]) {
		test(`its own database with a linked ${journal} is set aside unopened`, async () => {
			const [home, root] = [await temp("mfw-h-"), await repo()];
			await madeElsewhere(home, root);
			const target = join(await temp("mfw-elsewhere-"), "notes");
			await writeFile(target, "keep\n");
			await rm(join(root, ".mfw", journal), { force: true });
			await symlink(target, join(root, ".mfw", journal));
			const out = await open(home, root);
			expect(out.setAside).not.toBeNull();
			expect(out.keys).toEqual(["database_identity"]);
			expect(await readFile(target, "utf8")).toBe("keep\n");
		});
	}

	test("a link where the set-aside folder goes refuses rather than moving through it", async () => {
		const [home, root] = [await temp("mfw-h-"), await repo()];
		await marker(root, "theirs");
		const elsewhere = await temp("mfw-elsewhere-");
		await symlink(elsewhere, join(root, ".mfw", "set-aside"));
		await expect(open(home, root)).rejects.toThrow("not a plain folder");
		expect(await readdir(elsewhere)).toEqual([]);
		expect(await readdir(join(root, ".mfw"))).toContain("mfw.db");
	});

	test("a crash between recording and writing the identity finishes next time", async () => {
		const [home, root] = [await temp("mfw-h-"), await repo()];
		await marker(root, "mine");
		const binding = projectBinding(
			"11111111-1111-4111-8111-111111111111",
			root,
		);
		const store = await openResourceStore(home, {
			processBootId: "t",
			kernelBootId: null,
		});
		await store.putDatabaseRecord({
			ref: projectRef(binding),
			databaseId: "half-done",
			projectId: binding.projectId,
			root: binding.root,
			state: "stamping",
			setAside: null,
		});
		store.close();
		const out = await open(home, root);
		expect(out.setAside).toBeNull();
		expect(out.record?.databaseId).toBe("half-done");
		expect(out.record?.state).toBe("ours");
	});

	test("a database of its own that cannot be read refuses the attach and is left", async () => {
		const [home, root] = [await temp("mfw-h-"), await repo()];
		const binding = projectBinding(
			"11111111-1111-4111-8111-111111111111",
			root,
		);
		const store = await openResourceStore(home, {
			processBootId: "t",
			kernelBootId: null,
		});
		await store.putDatabaseRecord({
			ref: projectRef(binding),
			databaseId: "recorded",
			projectId: binding.projectId,
			root: binding.root,
			state: "ours",
			setAside: null,
		});
		store.close();
		// Never opened here, so nothing can write over it later.
		await mkdir(join(root, ".mfw"), { recursive: true });
		await writeFile(join(root, ".mfw", "mfw.db"), "not a database".repeat(100));
		await expect(open(home, root)).rejects.toThrow();
		expect(await readFile(join(root, ".mfw", "mfw.db"), "utf8")).toStartWith(
			"not a database",
		);
	});
});

describe("mfw adopt-database", () => {
	function cli(home: string, answer: string | null = "yes") {
		const out: string[] = [];
		const err: string[] = [];
		const asked: string[] = [];
		return {
			out,
			err,
			asked,
			run: (root: string, env: Record<string, string> = {}) =>
				runAdoptCommand([root], {
					home,
					env,
					out: (l) => out.push(l),
					err: (l) => err.push(l),
					ask: async (q) => {
						asked.push(q);
						return answer;
					},
				}),
		};
	}

	/** A project with a live run, moved, given a new identity and attached once. */
	async function moved() {
		const home = await temp("mfw-up-home-");
		const { root, leaseId } = await original(home, "local");
		await serve(home, [{ name: "original", root }]).then(stop);
		const to = join(await temp("mfw-moved-"), "repo");
		await rename(root, to);
		await rm(join(to, ".mfw", "state", "project.json"));
		await serve(home, [{ name: "original", root: to }]).then(stop);
		return { home, from: root, to, leaseId };
	}

	test("shows what it would take, asks, and gives a moved project its history back", async () => {
		const { home, from, to, leaseId } = await moved();
		const c = cli(home);
		expect(await c.run(to)).toBe(0);
		const said = c.out.join("\n");
		expect(said).toContain(from);
		expect(said).toContain("runs not over     1");
		expect(said).toContain('"R1" "ended" on "local"');
		expect(said).toContain("tokens and remote machines do NOT move");
		expect(c.asked).toHaveLength(1);

		const o = await boot({
			projects: [{ name: "original", root: to }],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
			hostLiveness: { inspect: async () => "live" },
		});
		running.push(o);
		const svc = o.get("original");
		expect(await rowsOf(svc)).toEqual(["R1"]);
		const lease = await o.hostResources.coordinator.store.lease(leaseId);
		expect(lease?.projectId).toBe(svc.projectRef);
		// The fresh one it replaced is kept too.
		expect(await readdir(join(to, ".mfw", "set-aside"))).not.toHaveLength(0);
		expect(
			(await svc.inbox.list()).filter((i) =>
				i.id.startsWith("host_grant:set_aside_database"),
			),
		).toEqual([]);
	});

	for (const [name, answer, env] of [
		["a no", "no", {}],
		["no terminal", null, {}],
		["a run asking", "yes", { MFW_RUN_ID: "R1" }],
	] as const)
		test(`changes nothing on ${name}`, async () => {
			const { home, to } = await moved();
			const before = await readDatabaseIdentity(join(to, ".mfw", "mfw.db"));
			expect(await cli(home, answer).run(to, env)).toBe(1);
			expect(await readDatabaseIdentity(join(to, ".mfw", "mfw.db"))).toEqual(
				before as never,
			);
		});

	test("refuses while the server runs", async () => {
		const { home, to } = await moved();
		await serve(home, [{ name: "original", root: to }]);
		const c = cli(home);
		expect(await c.run(to)).toBe(1);
		expect(c.err.join()).toContain("stop the mfw server first");
		expect(c.asked).toEqual([]);
	});

	test("refuses a copy whose original is still there", async () => {
		const home = await temp("mfw-up-home-");
		const { root } = await original(home, "local");
		await serve(home, [{ name: "original", root }]).then(stop);
		const copy = await freshCopy(root);
		await serve(home, [{ name: "copy", root: copy }]).then(stop);
		const c = cli(home);
		expect(await c.run(copy)).toBe(1);
		expect(c.err.join()).toContain("is still at");
		expect(c.asked).toEqual([]);
	});

	test("refuses a database this machine never recorded", async () => {
		const first = await temp("mfw-up-home-");
		const { root } = await original(first, "local");
		await serve(first, [{ name: "original", root }]).then(stop);
		const home = await temp("mfw-up-home-");
		await serve(home, [{ name: "original", root }]).then(stop);
		const c = cli(home);
		expect(await c.run(root)).toBe(1);
		expect(c.err.join()).toContain("no record of creating that database");
	});

	// The id stamped in a database is the repository's word. Where the host
	// cannot say where the database came from, no earlier history of that id may
	// become the new binding's: the lineage decides which merges are held.
	test("a database of unknown origin brings no history this machine filed under the id it states", async () => {
		const home = await temp("mfw-up-home-");
		const { root } = await original(home, "local");
		await serve(home, [{ name: "original", root }]).then(stop);
		const mine = await readDatabaseIdentity(join(root, ".mfw", "mfw.db"));
		const copy = join(await temp("mfw-up-copy-"), "repo");
		await cp(root, copy, { recursive: true });
		// Stamped as made for a binding this machine never had, under the id of
		// the original's database, which the original has since given up.
		const forged = await openProjectDb(join(copy, ".mfw"));
		await forged.db
			.update(engineKv)
			.set({ value: { databaseId: mine?.databaseId, ref: "0".repeat(64) } })
			.where(eq(engineKv.key, "database_identity"));
		forged.close();
		await rm(join(root, ".mfw", "mfw.db"), { force: true });
		await serve(home, [{ name: "original", root }]).then(stop);

		const c = cli(home, "it is mine");
		expect(await c.run(copy)).toBe(0);
		const said = c.out.join("\n");
		expect(said).toContain("no record of creating this database");
		// And what that costs, said before the question.
		expect(said).toContain(
			"No id or path it was filed under before is taken as this project's: finished work waiting to merge from it is held, with a note, where this machine's records give its run to one of them.",
		);

		const stated = await readProjectBinding(copy);
		const ref = projectRef(stated as NonNullable<typeof stated>);
		const store = await openResourceStore(home, {
			processBootId: "test",
			kernelBootId: null,
		});
		try {
			const record = await store.databaseRecord(ref);
			expect(record?.databaseId).not.toBe(mine?.databaseId);
			expect(
				(await store.databaseLineage(record?.databaseId ?? "", ref)).map(
					(b) => b.root,
				),
			).toEqual([stated?.root as string]);
		} finally {
			store.close();
		}
	});

	test("has nothing to do where nothing was set aside", async () => {
		const home = await temp("mfw-up-home-");
		const { root } = await original(home, "local");
		await serve(home, [{ name: "original", root }]).then(stop);
		const c = cli(home);
		expect(await c.run(root)).toBe(1);
		expect(c.err.join()).toContain("nothing to adopt");
	});
});
