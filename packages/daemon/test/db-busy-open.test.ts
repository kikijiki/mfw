/**
 * The auth and RunPod account databases are opened like the project's: the
 * busy timeout is set before anything else is asked of the file, so an open
 * that meets another process's hold waits for it instead of failing at once.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type HeldDatabase,
	holdDatabase,
} from "../../db/test/support/other-process.ts";
import { openAuthDb } from "../src/auth/store.ts";
import { RunPodAccountStore } from "../src/runpod-account-store.ts";

/** How long the other process keeps the file. */
const HELD_MS = 1_000;
setDefaultTimeout(30_000);

const dirs: string[] = [];
const holders: HeldDatabase[] = [];

afterEach(async () => {
	for (const held of holders.splice(0)) await held.release();
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/**
 * Open the databases in a process of their own and let them go with it: a
 * closed libsql connection lets go of the file only when it is collected, and
 * the hold needs the file to itself.
 */
async function createdElsewhere(script: string, env: Record<string, string>) {
	const child = Bun.spawn([process.execPath, "-e", script], {
		cwd: join(import.meta.dir, ".."),
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const said = await new Response(child.stderr).text();
	if ((await child.exited) !== 0) throw new Error(said);
}

const temp = async () => {
	const d = await mkdtemp(join(tmpdir(), "mfw-busy-open-"));
	dirs.push(d);
	return d;
};

describe("a database another process holds while it is opened", () => {
	test("the auth database waits for it", async () => {
		const path = join(await temp(), "auth.db");
		await createdElsewhere(
			`const { openAuthDb } = await import(process.env.AUTH);
			(await openAuthDb(process.env.DB_PATH)).close();`,
			{ AUTH: join(import.meta.dir, "../src/auth/store.ts"), DB_PATH: path },
		);
		holders.push(await holdDatabase(path, HELD_MS));
		const started = performance.now();
		const auth = await openAuthDb(path);
		auth.close();
		// It really was held when the open began, and the open outwaited it.
		expect(performance.now() - started).toBeGreaterThan(HELD_MS / 4);
	});

	test("the RunPod account database waits for it", async () => {
		const home = await temp();
		const path = RunPodAccountStore.path(home, "acct");
		await createdElsewhere(
			`const { RunPodAccountStore } = await import(process.env.STORE);
			(await RunPodAccountStore.open(process.env.HOME_DIR, "acct")).close();`,
			{
				STORE: join(import.meta.dir, "../src/runpod-account-store.ts"),
				HOME_DIR: home,
			},
		);
		holders.push(await holdDatabase(path, HELD_MS));
		const started = performance.now();
		const again = await RunPodAccountStore.open(home, "acct");
		again.close();
		expect(performance.now() - started).toBeGreaterThan(HELD_MS / 4);
	});
});
