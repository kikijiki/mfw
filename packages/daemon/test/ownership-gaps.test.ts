/**
 * Ownership checks a verifier could remove without any test noticing. Each
 * test here fails when its check is taken out.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { dispatchAdmissions, engineKv, runs } from "@mfw/db/schema";
import { eq, sql } from "drizzle-orm";
import { runAdoptCommand } from "../src/adopt-cli.ts";
import { boot } from "../src/boot.ts";
import {
	applyAdoption,
	openBoundDatabase,
	planAdoption,
} from "../src/database-binding.ts";
import { linuxProcSource, stopProcesses } from "../src/leftover-processes.ts";
import { silentLogger } from "../src/log.ts";
import {
	claimedByAnother,
	isSameFolder,
	leaseCostFor,
	moveRunClones,
} from "../src/ownership.ts";
import { projectBinding, projectRef } from "../src/project-binding.ts";
import { openResourceStore } from "../src/resources/store.ts";
import { RunRegistry } from "../src/run-registry.ts";
import type { Orchestrator } from "../src/services.ts";
import { cleanDirs, repo, seedLegacy, temp } from "./support/legacy-upgrade.ts";

const running: Orchestrator[] = [];
const sessions: string[] = [];
const stores: { close(): void }[] = [];
const SOCKET = process.env.MFW_TMUX_SOCKET as string;
const tmux = (...args: string[]) =>
	Bun.spawnSync(["tmux", "-L", SOCKET, ...args]);

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const name of sessions.splice(0)) tmux("kill-session", "-t", `=${name}`);
	for (const s of stores.splice(0)) s.close();
	await cleanDirs();
});

const BINDING_ID = "11111111-1111-4111-8111-111111111111";

async function host() {
	const store = await openResourceStore(await temp("mfw-up-home-"), {
		processBootId: "t",
		kernelBootId: null,
	});
	stores.push(store);
	return store;
}

async function opened(
	store: Awaited<ReturnType<typeof host>>,
	root: string,
	preBinding = false,
) {
	const done = await openBoundDatabase({
		mfwDir: join(root, ".mfw"),
		binding: projectBinding(BINDING_ID, root),
		preBinding,
		records: store,
	});
	const keys = (await done.handle.db.select().from(engineKv)).map((r) => r.key);
	done.handle.close();
	return { setAside: done.setAside, keys };
}

async function put(
	root: string,
	key: string,
	value: Record<string, unknown>,
): Promise<void> {
	const db = await openProjectDb(join(root, ".mfw"));
	await db.db
		.insert(engineKv)
		.values({ key, value, updatedAt: new Date() })
		.onConflictDoUpdate({ target: engineKv.key, set: { value } });
	db.close();
}

/** All of the project database's write-ahead log, written into its file. */
async function logWritten(root: string): Promise<void> {
	const db = await openProjectDb(join(root, ".mfw"));
	await db.db.run(sql`PRAGMA wal_checkpoint(TRUNCATE)`);
	db.close();
}

describe("which bindings a desk counts as its own history", () => {
	test("the ones its database had been through by then, not the ones it was taken to since", async () => {
		const store = await host();
		const places = await temp("mfw-up-clones-");
		const binding = async (id: string) => {
			const root = await temp(`mfw-up-${id}-`);
			return { ref: projectRef(projectBinding(id, root)), projectId: id, root };
		};
		const [first, second] = [await binding("first"), await binding("second")];
		const adopted = async (to: typeof first, from?: typeof first) => {
			await store.putDatabaseRecord(
				{ ...to, databaseId: "db", state: "ours", setAside: null },
				from?.ref,
			);
			// Later than the one before on any clock.
			await Bun.sleep(5);
		};
		/** Who else `me` finds a run given to, when `holder` has the host's lease of it. */
		const asked = (me: typeof first, holder: typeof first) =>
			claimedByAnother(
				"R1",
				{
					leasesNaming: async () => [{ projectId: holder.ref }],
					lineage: () => store.databaseLineage("db", me.ref),
					rootOf: (id) => store.bindingRoot(id),
				},
				me,
				{ root: me.root, workspaceRoot: places },
			);

		await adopted(first);
		await adopted(second, first);

		// The project where it is now counts where it was.
		expect(await asked(second, first)).toBeNull();
		// A folder left behind does not count where the project went.
		expect(await asked(first, second)).toEqual({ root: second.root });

		// Taken back, so that is behind it again.
		await adopted(first, second);
		expect(await asked(first, second)).toBeNull();
	});
});

describe("which database is opened as a binding's own", () => {
	test("never through a link, even one to the very database this host made", async () => {
		const store = await host();
		const root = await repo();
		await opened(store, root);
		await put(root, "mine", {});
		// `close()` leaves a connection open until it is collected, and its last
		// close writes the log into the file it holds. That file is about to move,
		// and SQLite, finding it again through the link, would take it for unmoved.
		// With the log written now, a late close has nothing left to write.
		await logWritten(root);
		const outside = join(await temp("mfw-outside-"), "mfw.db");
		await rename(join(root, ".mfw", "mfw.db"), outside);
		await symlink(outside, join(root, ".mfw", "mfw.db"));
		const before = await readFile(outside);

		const out = await opened(store, root);

		expect(out.keys).toEqual(["database_identity"]);
		expect(
			(await lstat(join(out.setAside as string, "mfw.db"))).isSymbolicLink(),
		).toBe(true);
		expect(await readFile(outside)).toEqual(before);
	});

	test("not one that states this binding with another database's id", async () => {
		const store = await host();
		const root = await repo();
		await opened(store, root);
		await put(root, "theirs", {});
		await put(root, "database_identity", {
			databaseId: "some-other-database",
			ref: projectRef(projectBinding(BINDING_ID, root)),
		});

		const out = await opened(store, root);

		expect(out.setAside).not.toBeNull();
		expect(out.keys).toEqual(["database_identity"]);
	});
});

describe("whose a set-aside database is", () => {
	test("an id this host made, stated with another binding, is nobody this host knows", async () => {
		const store = await host();
		const [made, other] = [await repo(), await repo()];
		await opened(store, made);
		const record = await store.databaseRecord(
			projectRef(projectBinding(BINDING_ID, made)),
		);
		await put(other, "database_identity", {
			databaseId: record?.databaseId,
			ref: "f".repeat(64),
		});
		await opened(store, other);

		const plan = await planAdoption({
			binding: projectBinding(BINDING_ID, other),
			records: store,
			identityAt: async () => null,
		});

		// So nothing filed for the binding that did get that id would move,
		expect(plan.from).toBeNull();
		// and taking it takes no id another binding holds.
		expect(plan.databaseId).not.toBe(record?.databaseId as string);
	});
});

describe("a row that names another project's waiter", () => {
	/** The first project has a queued run; with `slotTaken` another holds its only slot. */
	async function queuedElsewhere(slotTaken = true) {
		const home = await temp("mfw-up-home-");
		const [first, second] = [await repo(), await repo()];
		let waiterId = "";
		await seedLegacy(home, first, async (legacy) => {
			if (slotTaken) await legacy.run({ runId: "R1", semaphores: ["serial"] });
			waiterId = (
				await legacy.run({
					runId: "R2",
					semaphores: ["serial"],
					queued: true,
				})
			).waiterId;
		});
		await seedLegacy(home, second, (legacy) =>
			legacy.run({ runId: "R9", semaphores: ["other"] }),
		);
		const o = await boot({
			projects: [
				{ name: "first", root: first },
				{ name: "second", root: second },
			],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
			hostLiveness: { inspect: async () => "live" },
		});
		running.push(o);
		const waiting = () =>
			o.hostResources.coordinator
				.readModel()
				.waiters.find((w) => w.id === waiterId);
		const victim = waiting();
		if (!victim) throw new Error("nothing is queued");
		expect(victim.state).toBe("waiting");
		return { o, waiterId, waiting, victim };
	}

	test("cancels nothing of it", async () => {
		const { o, waiterId, waiting, victim } = await queuedElsewhere();
		const svc = o.get("second");
		await svc.handle.db
			.update(dispatchAdmissions)
			.set({
				state: "waiting_host",
				hostLeaseId: null,
				hostFence: null,
				waiterId,
				requestKey: victim.requestKey,
			})
			.where(eq(dispatchAdmissions.runId, "R9"));
		await svc.admission.releaseRun("R9");
		await svc.admission.reconcile();

		expect(waiting()?.state).toBe("waiting");
	});

	test("never takes it for its own by the request key, so it is not granted to this project", async () => {
		// With the slot free: taking the request would grant it at once.
		const { o, waiting, victim } = await queuedElsewhere(false);
		const svc = o.get("second");
		// A row that has not linked a waiter yet looks one up by its request key.
		await svc.handle.db
			.update(dispatchAdmissions)
			.set({
				state: "waiting_host",
				hostLeaseId: null,
				hostFence: null,
				waiterId: null,
				requestKey: victim.requestKey,
			})
			.where(eq(dispatchAdmissions.runId, "R9"));
		const [row] = await svc.handle.db
			.select()
			.from(dispatchAdmissions)
			.where(eq(dispatchAdmissions.runId, "R9"));
		const admission = svc.admission as unknown as {
			ensureGrant(row: unknown, claims: unknown): Promise<unknown>;
		};

		await expect(admission.ensureGrant(row, victim.claims)).rejects.toThrow();

		expect(waiting()?.state).toBe("waiting");
		expect(
			o.hostResources.coordinator
				.readModel()
				.leases.some((l) => l.waiterId === victim.id),
		).toBe(false);
	});
});

describe("one folder reached by two paths", () => {
	test("is told apart from two folders by the folder itself, not by its name", async () => {
		const [one, two] = [await temp("mfw-f-"), await temp("mfw-f-")];
		expect(await isSameFolder(one, `${one}/.`)).toBe(true);
		expect(await isSameFolder(one, two)).toBe(false);
		expect(await isSameFolder(one, join(two, "missing"))).toBe(false);
	});
});

describe("another project's .mfw that is this very folder", () => {
	test("is not given another identity here: it would be rewritten under the other project", async () => {
		const o = await boot({
			projects: [],
			mfwHome: await temp("mfw-up-home-"),
			log: silentLogger(),
			autostart: false,
		});
		running.push(o);
		const first = await repo();
		await o.attach({ name: "first", root: first });
		await o.detach("first");
		// `.mfw` moved into a second repository, the first left a link to it: both
		// paths are real, and the folder is one.
		const second = await repo();
		await rename(join(first, ".mfw"), join(second, ".mfw"));
		await symlink(join(second, ".mfw"), join(first, ".mfw"));
		const identity = () =>
			readFile(join(second, ".mfw", "state", "project.json"), "utf8");
		const before = await identity();

		await expect(o.attach({ name: "second", root: second })).rejects.toThrow(
			"cannot tell which folder is that project",
		);

		expect(await identity()).toBe(before);
	});
});

describe("a RunPod lease a run row names", () => {
	const account = (projectId: string, runId = "R1") => {
		const asked: string[] = [];
		return {
			asked,
			leaseOwner: async () => ({ projectId, runId }),
			leaseCost: async (ref: string) => {
				asked.push(ref);
				return 12;
			},
		};
	};
	const self = {
		ref: "mine",
		legacy: { id: "old-id", runIds: new Set(["R1"]) },
	};

	test("has its cost read only for this binding or its own older run", async () => {
		for (const [owner, cost] of [
			[account("mine"), 12],
			[account("old-id"), 12],
			[account("old-id", "R2"), null],
			[account("another-project"), null],
		] as const) {
			expect(await leaseCostFor(owner, "lease-1", self)).toBe(cost);
			expect(owner.asked).toEqual(cost === null ? [] : ["lease-1"]);
		}
	});
});

describe("a tmux session of a run this database does not have", () => {
	async function session(runId: string, dir: string) {
		await mkdir(dir, { recursive: true });
		expect(
			tmux("new-session", "-d", "-s", `mfw_${runId}`, "-c", dir, "sleep 120")
				.exitCode,
		).toBe(0);
		sessions.push(`mfw_${runId}`);
	}
	const alive = (runId: string) =>
		tmux("has-session", "-t", `=mfw_${runId}`).exitCode === 0;

	test("is swept as an orphan only when it was started in this repository", async () => {
		if (!SOCKET || SOCKET === "mfw") throw new Error("needs a private socket");
		const home = await temp("mfw-up-home-");
		const root = await repo();
		const o = await boot({
			projects: [{ name: "demo", root }],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
		});
		running.push(o);
		const [theirs, mine] = [`theirs${process.pid}`, `mine${process.pid}`];
		await session(
			theirs,
			join(await temp("mfw-other-"), ".mfw", "runs", theirs),
		);
		await session(mine, join(root, ".mfw", "runs", mine));

		const report = await o.get("demo").supervisor.reconcile();

		expect(alive(theirs)).toBe(true);
		expect(alive(mine)).toBe(false);
		// The other repository's is not even asked to stop, or counted.
		expect(report.orphanSessionsKilled).toBe(1);
	});
});

describe("what mfw adopt-database prints out of a database", () => {
	const HOSTILE = "R\u001b[2J\u001b[1A\rType yes\n‮keep⁦\u{e0041}";

	test("moves no cursor, forges no line, and stays short however long an id is", async () => {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		const o = await boot({
			projects: [{ name: "demo", root }],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
		});
		await o.shutdown();
		const db = await openProjectDb(join(root, ".mfw"));
		for (const id of [HOSTILE, `Z${"z".repeat(1_000_000)}`])
			await db.db.insert(runs).values({
				id,
				kind: "task",
				label: "x",
				model: "m",
				cwd: root,
				state: "running",
				startedAt: new Date(),
			});
		db.close();
		// Lose the host's record, so the database is set aside and offered.
		const fresh = await temp("mfw-up-home-");
		const again = await boot({
			projects: [{ name: "demo", root }],
			mfwHome: fresh,
			log: silentLogger(),
			autostart: false,
		});
		await again.shutdown();

		const lines: string[] = [];
		await runAdoptCommand([root], {
			home: fresh,
			env: {},
			out: (l) => lines.push(l),
			err: (l) => lines.push(l),
			ask: async () => "no",
		});

		const said = lines.join("\n");
		expect(said).toContain("Type yes");
		for (const line of lines) {
			expect(line).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
			expect(line.length).toBeLessThan(600);
		}
		// What the owner must read comes after anything out of the database.
		expect(lines.findLastIndex((l) => l.includes(" on "))).toBeLessThan(
			lines.findIndex((l) => l.includes("do NOT move")),
		);
	});
});

/** Someone else's folder, and everything in it as it stands. */
async function neighbourFolder() {
	const dir = await temp("mfw-gap-neigh-");
	await mkdir(join(dir, "runs", "R-OLD"), { recursive: true });
	await writeFile(join(dir, "runs", "R-OLD", "events.jsonl"), "theirs\n");
	await writeFile(join(dir, "mfw.db"), "their database");
	const held = async () => {
		const out: Record<string, string> = {};
		for (const name of (await readdir(dir, { recursive: true })).sort())
			out[name] = await readFile(join(dir, name), "latin1").catch(
				() => "(dir)",
			);
		return out;
	};
	return { dir, held, before: await held() };
}

/** Put a link to `target` where `path` is, as a pull does. */
async function swapForLink(path: string, target: string): Promise<void> {
	await rename(path, `${path}.before`).catch(() => {});
	await mkdir(join(path, ".."), { recursive: true });
	await symlink(target, path);
}

describe("a link put into .mfw after the first check", () => {
	test("pruning old run folders deletes nothing through it", async () => {
		const root = await repo();
		const o = await boot({
			projects: [{ name: "demo", root }],
			mfwHome: await temp("mfw-up-home-"),
			log: silentLogger(),
			autostart: false,
		});
		running.push(o);
		const svc = o.get("demo");
		await svc.registry.create({
			id: "R-OLD",
			kind: "task",
			label: "long done",
			model: "sonnet",
			cwd: root,
		});
		await svc.registry.finish("R-OLD", "completed");
		await svc.registry.recordTranscriptSummary("R-OLD", {});
		const theirs = await neighbourFolder();
		await swapForLink(join(root, ".mfw", "runs"), join(theirs.dir, "runs"));

		await expect(
			svc.maintenance.gc({ keepRuns: 0, retentionDays: -1 }),
		).rejects.toThrow("is a link");

		expect(await theirs.held()).toEqual(theirs.before);
	}, 60_000);

	test("a set-aside move, once started, goes through no link that appears under it", async () => {
		const store = await host();
		const root = await repo();
		// A database this host knows nothing of, so it is to be set aside.
		(await openProjectDb(join(root, ".mfw"))).close();
		const theirs = await neighbourFolder();
		const records = {
			databaseRecord: store.databaseRecord.bind(store),
			databaseHolder: store.databaseHolder.bind(store),
			databaseMade: store.databaseMade.bind(store),
			// Written just before the move: the link arrives in between.
			putDatabaseRecord: async (
				...args: Parameters<typeof store.putDatabaseRecord>
			) => {
				await store.putDatabaseRecord(...args);
				if (args[0].state === "moving")
					await swapForLink(join(root, ".mfw", "set-aside"), theirs.dir);
			},
		};

		await expect(
			openBoundDatabase({
				mfwDir: join(root, ".mfw"),
				binding: projectBinding(BINDING_ID, root),
				preBinding: false,
				records,
			}),
		).rejects.toThrow("is a link");

		expect(await theirs.held()).toEqual(theirs.before);
	});

	test("adoption moves nothing of the host's before it has looked", async () => {
		const store = await host();
		const root = await repo();
		const mfwDir = join(root, ".mfw");
		const folder = join(mfwDir, "set-aside", "earlier");
		(await openProjectDb(folder)).close();
		const theirs = await neighbourFolder();
		await swapForLink(join(mfwDir, "state"), theirs.dir);
		let took = 0;

		await expect(
			applyAdoption({
				mfwDir,
				binding: projectBinding(BINDING_ID, root),
				plan: {
					folder,
					databaseId: "00000000-0000-4000-8000-000000000000",
					from: { ref: "old-binding", root: "/old", projectId: "old" },
					filedUnder: [],
					runs: 0,
					openRuns: [],
					openRunCount: 0,
					openAdmissions: 0,
					pendingMerges: 0,
					others: [],
				},
				records: store,
				takeOver: async () => {
					took++;
					return 0;
				},
			}),
		).rejects.toThrow("is a link");

		expect(took).toBe(0);
		expect(await theirs.held()).toEqual(theirs.before);
	});
});

describe("a run clone made for a third repository", () => {
	test("keeps its marker when another project's move is adopted", async () => {
		const workspaces = await temp("mfw-gap-workspaces-");
		const marker = async (id: string, primaryRoot: string) => {
			await mkdir(join(workspaces, id), { recursive: true });
			await writeFile(
				join(workspaces, id, "mfw-workspace.json"),
				JSON.stringify({ primaryRoot }),
			);
		};
		const rootOf = async (id: string) =>
			JSON.parse(
				await readFile(join(workspaces, id, "mfw-workspace.json"), "utf8"),
			).primaryRoot as string;
		await marker("R-MOVED", "/from");
		await marker("R-THIRD", "/third");

		// The database being adopted names both ids.
		await moveRunClones(workspaces, ["R-MOVED", "R-THIRD"], "/from", "/to");

		expect(await rootOf("R-MOVED")).toBe("/to");
		expect(await rootOf("R-THIRD")).toBe("/third");
	});
});

describe("a run id out of a project's database", () => {
	test("never names a folder outside the runs folder", async () => {
		const mfwDir = join(await temp("mfw-gap-reg-"), ".mfw");
		const handle = await openProjectDb(mfwDir);
		stores.push(handle);
		const registry = new RunRegistry({
			handle,
			bus: new EventBus(),
			runsDir: join(mfwDir, "runs"),
		});
		expect(registry.runDir("R1")).toBe(join(mfwDir, "runs", "R1"));
		for (const id of ["../outside", "..", ".", "", "a/b", "/etc", "R1/.."])
			expect(() => registry.runDir(id), id).toThrow("not a usable run id");
	});
});

describe("a process that no longer carries this run folder's token", () => {
	test("is not signalled, though its id, boot and start time still match what was found", async () => {
		const id = `GAP-${process.pid}-${Date.now()}`;
		const child = Bun.spawn(["sleep", "30"], {
			env: { ...process.env, MFW_RUN_ID: id, MFW_RUN_OWNER: "theirs" },
		});
		try {
			// `Bun.spawn` returns before the child's environment can be read.
			const deadline = Date.now() + 5_000;
			for (;;) {
				const env = await linuxProcSource.environ(child.pid);
				if (env?.split("\0").includes(`MFW_RUN_ID=${id}`)) break;
				if (Date.now() > deadline) throw new Error("the child never showed");
				await Bun.sleep(5);
			}
			const now = await linuxProcSource.inspect(child.pid);
			if (now.status !== "live") throw new Error("the child is not live");

			// Found as this folder's; it carries another's by the time of the signal.
			const result = await stopProcesses(
				[
					{
						pid: child.pid,
						command: "sleep 30",
						cwd: null,
						runId: id,
						owner: "mine",
						bootId: now.bootId,
						startTimeTicks: now.startTimeTicks,
					},
				],
				{ graceMs: 200 },
			);

			expect(result.stopped).toEqual([]);
			expect(result.killed).toEqual([]);
			expect((await linuxProcSource.inspect(child.pid)).status).toBe("live");
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	});
});
