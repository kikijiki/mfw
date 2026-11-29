import { afterEach, describe, expect, test } from "bun:test";
import { cp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ulid } from "@mfw/db/ids";
import { boot } from "../src/boot.ts";
import { mutateConfig } from "../src/config.ts";
import { readDatabaseIdentity } from "../src/database-binding.ts";
import { silentLogger } from "../src/log.ts";
import { openResourceStore } from "../src/resources/store.ts";
import type { Orchestrator } from "../src/services.ts";
import { cleanDirs, repo, seedLegacy, temp } from "./support/legacy-upgrade.ts";

/**
 * The version before bindings attached two folders that stated one identity,
 * and kept nothing that says which of them is the project. These boot the real
 * daemon over what it left behind: the original must never lose on a guess.
 */

const running: Orchestrator[] = [];
afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await cleanDirs();
});

type Name = "original" | "copy";

interface Upgrade {
	home: string;
	id: string;
	runId: string;
	leaseId: string;
	root: Record<Name, string>;
}

/** A run and its lease in the original, then a plain copy of the folder. `last` is the one the older version registered last. */
async function upgrade(last: Name): Promise<Upgrade> {
	const home = await temp("mfw-shared-home-");
	const original = await repo();
	const runId = ulid();
	let id = "";
	let leaseId = "";
	await seedLegacy(home, original, async (legacy) => {
		id = legacy.id;
		leaseId = (await legacy.run({ runId, semaphores: ["slot"] }))
			.leaseId as string;
	});
	const copy = join(await temp("mfw-shared-copy-"), "repo");
	await cp(original, copy, { recursive: true });
	const root = { original, copy };
	const store = await openResourceStore(home, {
		processBootId: "before-upgrade",
		kernelBootId: null,
	});
	await store.registerProject({
		id,
		createdAt: 1,
		root: root[last],
		displayName: last,
		metadata: { integrationBranch: "main" },
	});
	store.close();
	return { home, id, runId, leaseId, root };
}

async function serve(u: Upgrade, names: Name[]): Promise<Orchestrator> {
	const o = await boot({
		projects: names.map((name) => ({ name, root: u.root[name] })),
		mfwHome: u.home,
		log: silentLogger(),
		autostart: false,
		// The seeded run has no session: another test's terminal server would call it dead.
		hostLiveness: { inspect: async () => "live" },
	});
	running.push(o);
	return o;
}

async function stop(o: Orchestrator): Promise<void> {
	await o.shutdown();
	running.splice(running.indexOf(o), 1);
}

/** The desks attached, by name: a service is too large to print in a failure. */
const desks = (o: Orchestrator) => o.list().map((s) => s.name);

const stateFile = (root: string) => join(root, ".mfw", "state", "project.json");

/** What a refusal must leave as it was: the identity, the database, what is set aside. */
async function kept(u: Upgrade, name: Name) {
	const mfw = join(u.root[name], ".mfw");
	return {
		identity: await readFile(stateFile(u.root[name]), "utf8"),
		// The same file, still stating no identity of its own.
		database: (await stat(join(mfw, "mfw.db"))).ino,
		stamp: await readDatabaseIdentity(join(mfw, "mfw.db")),
		setAside: await readdir(join(mfw, "set-aside")).catch(() => []),
	};
}

async function projectRow(u: Upgrade) {
	const store = await openResourceStore(u.home, {
		processBootId: "test-read",
		kernelBootId: null,
	});
	try {
		return {
			root: await store.bindingRoot(u.id),
			earlier: await store.unboundRoot(u.id),
		};
	} finally {
		store.close();
	}
}

/** The original is itself: its id, its run, and the host's record of that run. */
async function isTheOriginal(o: Orchestrator, u: Upgrade): Promise<void> {
	const svc = o.get("original");
	expect(svc.projectId).toBe(u.id);
	expect((await svc.registry.list({})).map((r) => r.id)).toEqual([u.runId]);
	expect([...svc.legacyRunIds]).toEqual([u.runId]);
	const lease = (await o.hostResources.coordinator.store.liveLeases()).find(
		(l) => l.id === u.leaseId,
	);
	expect(lease?.projectId).toBe(svc.projectRef);
}

const ORDERS: Name[][] = [
	["original", "copy"],
	["copy", "original"],
];

describe("two folders with one identity from the earlier version", () => {
	for (const last of ["copy", "original"] as const)
		for (const order of ORDERS)
			test(`registered last: ${last}, listed ${order.join(" then ")}: neither is attached and neither is changed`, async () => {
				const u = await upgrade(last);
				const before = [await kept(u, "original"), await kept(u, "copy")];
				const row = await projectRow(u);

				const o = await serve(u, order);

				expect(desks(o)).toEqual([]);
				expect([await kept(u, "original"), await kept(u, "copy")]).toEqual(
					before,
				);
				expect(await projectRow(u)).toEqual(row);
				// And the owner is told, for each, which other folder it is.
				expect(o.refusedIdentities()).toEqual(
					order.map((name) => ({
						project: name,
						folder: u.root[name === "copy" ? "original" : "copy"],
						shared: true,
					})),
				);
			}, 60_000);

	for (const last of ["copy", "original"] as const)
		for (const order of ORDERS)
			test(`registered last: ${last}, listed ${order.join(" then ")}: once the copy's identity file is deleted, the original is itself again`, async () => {
				const u = await upgrade(last);
				await stop(await serve(u, order));
				await rm(stateFile(u.root.copy));

				const o = await serve(u, order);

				expect(o.refusedIdentities()).toEqual([]);
				await isTheOriginal(o, u);
				const copy = o.get("copy");
				expect(copy.projectId).not.toBe(u.id);
				expect(await copy.registry.list({})).toEqual([]);
				expect(
					await readdir(join(u.root.copy, ".mfw", "set-aside")),
				).toHaveLength(1);
			}, 60_000);

	test("the copy is no longer configured: the original is refused rather than the copy believed, and told which folder it is", async () => {
		const u = await upgrade("copy");
		const before = await kept(u, "original");

		const o = await serve(u, ["original"]);

		expect(desks(o)).toEqual([]);
		expect(await kept(u, "original")).toEqual(before);
		expect(o.refusedIdentities()).toEqual([
			{ project: "original", folder: u.root.copy, shared: true },
		]);

		await stop(o);
		await rm(stateFile(u.root.copy));
		await isTheOriginal(await serve(u, ["original"]), u);
	}, 60_000);

	// The limit the docs state: nothing the machine kept points at the original.
	test("registered last and the only one configured, a copy is taken for the project, and the original added later is refused with nothing of it changed", async () => {
		const u = await upgrade("copy");
		await mutateConfig(u.home, (config) => {
			config.projects.push({ name: "copy", root: u.root.copy });
		});
		const o = await serve(u, ["copy"]);
		expect(o.get("copy").projectId).toBe(u.id);
		const before = await kept(u, "original");

		await expect(
			o.attach({ name: "original", root: u.root.original }),
		).rejects.toThrow(
			`identity of a project this machine already knows at ${u.root.copy}`,
		);

		expect(await kept(u, "original")).toEqual(before);
	}, 60_000);

	test("an identity file that cannot be read gives nothing up", async () => {
		const u = await upgrade("copy");
		await writeFile(stateFile(u.root.copy), "{ not json");

		const o = await serve(u, ["original"]);

		expect(desks(o)).toEqual([]);
		expect(o.refusedIdentities()).toEqual([
			{ project: "original", folder: u.root.copy, shared: false },
		]);
	}, 60_000);

	test("a folder with no database of its own from then takes nothing over from the one that gave the identity up", async () => {
		const u = await upgrade("copy");
		await rm(stateFile(u.root.copy));
		await rm(join(u.root.original, ".mfw", "mfw.db"));

		const o = await serve(u, ["original"]);

		expect(desks(o)).toEqual([]);
		expect(o.refusedIdentities()).toEqual([
			{ project: "original", folder: u.root.copy, shared: false },
		]);
	}, 60_000);

	test("a refusal is forgotten once the desk is attached or removed", async () => {
		const u = await upgrade("copy");
		await mutateConfig(u.home, (config) => {
			for (const name of ["original", "copy"] as const)
				config.projects.push({ name, root: u.root[name] });
		});
		const o = await serve(u, ["original", "copy"]);
		expect(o.refusedIdentities()).toHaveLength(2);

		await o.detach("copy");
		expect(o.refusedIdentities().map((r) => r.project)).toEqual(["original"]);
	}, 60_000);
});
