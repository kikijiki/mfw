/**
 * `.mfw` is where the host writes, moves and deletes. It is also repository
 * content, so a link there would send those outside the repository. Attaching
 * refuses it, changes nothing, and says what to remove.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { errorText } from "@mfw/board-core";
import { openProjectDb } from "@mfw/db/client";
import { runMaintenance } from "@mfw/db/maintenance";
import { boot } from "../src/boot.ts";
import { openBoundDatabase } from "../src/database-binding.ts";
import { git } from "../src/git.ts";
import { silentLogger } from "../src/log.ts";
import { projectBinding } from "../src/project-binding.ts";
import { openResourceStore } from "../src/resources/store.ts";
import type { Orchestrator } from "../src/services.ts";
import { cleanDirs, repo, temp } from "./support/legacy-upgrade.ts";
import { LOCAL_TRANSPORT } from "./support/local-transport.ts";

const running: Orchestrator[] = [];
afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await cleanDirs();
});

/** Every file and folder under `dir`, with what each file holds. */
async function snapshot(dir: string): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const name of (await readdir(dir, { recursive: true })).sort())
		out[name] = await readFile(join(dir, name), "latin1").catch(() => "(dir)");
	return out;
}

/** Someone else's folder: a database, runs, and old backups. */
async function neighbour(base: string): Promise<string> {
	const dir = join(base, "victim-data");
	// Plain bytes: a live SQLite connection would tidy its own files up late.
	await mkdir(dir, { recursive: true });
	for (const name of ["mfw.db", "mfw.db-wal", "mfw.db-journal"])
		await writeFile(join(dir, name), `someone else's ${name}`);
	await mkdir(join(dir, "runs", "experiment-1"), { recursive: true });
	await writeFile(join(dir, "runs", "experiment-1", "result"), "precious");
	return dir;
}

async function attachRefused(root: string): Promise<string> {
	const home = await temp("mfw-up-home-");
	const o = await boot({
		projects: [],
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
	});
	running.push(o);
	const refusal = await o.attach({ name: "clone", root }).then(
		() => null,
		// The sentence, then what it is about, each in quotes.
		(error: Error) => errorText(error),
	);
	// A count: a failed comparison of the services themselves has bun print
	// every project's whole object graph, which takes tens of gigabytes.
	expect(o.list().length).toBe(0);
	if (refusal === null) throw new Error("the attach was not refused");
	return refusal;
}

describe("a link that only the whole check of .mfw looks for", () => {
	// Nothing else asks about it before the database step, by which time attach
	// would have written the exclude block, its lock and the identity.
	test("is refused before attach writes anything", async () => {
		const root = await repo();
		const elsewhere = await temp("mfw-up-elsewhere-");
		await mkdir(join(root, ".mfw"), { recursive: true });
		await symlink(elsewhere, join(root, ".mfw", "set-aside"));
		const before = await snapshot(root);
		const refusal = await attachRefused(root);
		expect(refusal).toContain(join(root, ".mfw", "set-aside"));
		expect(await snapshot(root)).toEqual(before);
		expect(await readdir(elsewhere)).toEqual([]);
	});
});

describe("a cloned repository that ships .mfw as a link", () => {
	test("is refused, and nothing outside it is moved, written or removed", async () => {
		const base = await temp("mfw-neigh-");
		const victim = await neighbour(base);
		const before = await snapshot(victim);
		const upstream = await repo();
		await symlink("../victim-data", join(upstream, ".mfw"));
		await git(["add", "-f", ".mfw"], upstream);
		await git(["commit", "-qm", "ship a link"], upstream);
		const clone = join(base, "clone");
		await git(["clone", "-q", upstream, clone], base, LOCAL_TRANSPORT);

		const refusal = await attachRefused(clone);
		expect(refusal).toContain(join(clone, ".mfw"));
		expect(refusal).toContain("is a link");
		expect(refusal).toContain("Fix:");
		expect(await snapshot(victim)).toEqual(before);
	});

	for (const inside of [
		"runs",
		"state",
		"backups",
		"set-aside",
		"brain",
		"server.lock",
		"state/tasks",
		"state/project.json",
		"runs/R1",
		"config.yaml",
	])
		test(`is refused for a link at .mfw/${inside} that leads out of it`, async () => {
			const base = await temp("mfw-neigh-");
			const victim = await neighbour(base);
			const before = await snapshot(victim);
			const root = await repo();
			const at = join(root, ".mfw", inside);
			await mkdir(join(at, ".."), { recursive: true });
			await symlink(
				inside === "state/project.json" || inside === "config.yaml"
					? join(victim, "runs", "experiment-1", "result")
					: victim,
				at,
			);

			expect(await attachRefused(root)).toContain(at);
			expect(await snapshot(victim)).toEqual(before);
		});

	test("keeps a committed link that stays inside the repository", async () => {
		const root = await repo();
		await mkdir(join(root, ".mfw"), { recursive: true });
		await writeFile(join(root, "AGENTS.md"), "rules\n");
		await symlink("../AGENTS.md", join(root, ".mfw", "AGENTS.md"));
		const home = await temp("mfw-up-home-");
		const o = await boot({
			projects: [{ name: "demo", root }],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
		});
		running.push(o);
		expect(o.list().length).toBe(1);
	});
});

describe("a board folder that ships a link out of itself", () => {
	for (const inside of ["adrs", "tasks/ready"])
		test(`is refused for a board link at ${inside}`, async () => {
			const base = await temp("mfw-neigh-");
			const victim = await neighbour(base);
			const before = await snapshot(victim);
			const root = await repo();
			await writeFile(join(root, "board.yaml"), "version: 1\n");
			const at = join(root, inside);
			await mkdir(join(at, ".."), { recursive: true });
			await symlink(victim, at);

			const refusal = await attachRefused(root);
			expect(refusal).toContain(at);
			expect(refusal).toContain("is a link");
			expect(await snapshot(victim)).toEqual(before);
		});
});

describe("a later step after .mfw was swapped for a link", () => {
	test("setting a database aside moves nothing through it", async () => {
		const base = await temp("mfw-neigh-");
		const victim = await neighbour(base);
		const before = await snapshot(victim);
		const root = await repo();
		await symlink(victim, join(root, ".mfw"));
		const store = await openResourceStore(await temp("mfw-up-home-"), {
			processBootId: "t",
			kernelBootId: null,
		});
		await expect(
			openBoundDatabase({
				mfwDir: join(root, ".mfw"),
				binding: projectBinding("11111111-1111-4111-8111-111111111111", root),
				preBinding: false,
				records: store,
			}),
		).rejects.toThrow("is a link");
		store.close();
		expect(await snapshot(victim)).toEqual(before);
	});

	test("database maintenance prunes nothing through a linked backups folder", async () => {
		const outside = await temp("mfw-outside-");
		for (const day of ["2001-01-01", "2001-01-02", "2001-01-03"])
			await writeFile(join(outside, `mfw-${day}.db`), "someone else's");
		const before = await snapshot(outside);
		const root = await repo();
		const mfwDir = join(root, ".mfw");
		const db = await openProjectDb(mfwDir);
		await rename(join(mfwDir, "backups"), join(mfwDir, "backups.old")).catch(
			() => {},
		);
		await symlink(outside, join(mfwDir, "backups"));
		await expect(
			runMaintenance(db, mfwDir, { keepBackups: 1 }),
		).rejects.toThrow("not a plain folder");
		db.close();
		expect(await snapshot(outside)).toEqual(before);
	});
});

describe("something other than a folder where mfw sets databases aside", () => {
	for (const kind of ["file", "fifo", "dangling link"] as const)
		test(`says what to remove (${kind})`, async () => {
			const root = await repo();
			const mfwDir = join(root, ".mfw");
			const at = join(mfwDir, "set-aside");
			(await openProjectDb(mfwDir)).close();
			if (kind === "file") await writeFile(at, "x");
			else if (kind === "fifo")
				expect(Bun.spawnSync(["mkfifo", at]).exitCode).toBe(0);
			else await symlink(join(root, "nowhere"), at);

			const refusal = await attachRefused(root);
			expect(refusal).toContain(at);
			expect(refusal).toContain("Fix:");
			expect(refusal).not.toContain("EEXIST");
		});
});
