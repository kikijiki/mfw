/**
 * The usage reader ends the whole process group it started, so a child the
 * reader's `codex app-server` spawned does not outlive the probe, and nothing
 * it did not start is touched.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnCodexTransport } from "../src/usage/codex-usage.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];
const strays: number[] = [];

afterEach(async () => {
	for (const pid of strays.splice(0)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	// A zombie that nobody has waited for is dead for this purpose.
	try {
		return !/^\s*\d+\s+\(.*\)\s+Z/.test(
			readFileSync(`/proc/${pid}/stat`, "utf8"),
		);
	} catch {
		return false;
	}
};

async function until(done: () => boolean, ms: number): Promise<boolean> {
	const end = performance.now() + ms;
	while (performance.now() < end) {
		if (done()) return true;
		await Bun.sleep(25);
	}
	return done();
}

describe("the codex usage reader's process", () => {
	test("is ended with the child it spawned", async () => {
		const dir = await mkdtemp(join(tmpdir(), "mfw-usage-group-"));
		dirs.push(dir);
		const pidFile = join(dir, "child.pid");
		const fake = join(dir, "fake-codex");
		await writeFile(
			fake,
			`#!/bin/sh\nsleep 300 &\necho $! > '${pidFile}'\necho ready\nwait\n`,
		);
		await chmod(fake, 0o755);
		const transport = spawnCodexTransport(fake);
		await new Promise<string>((resolve) => transport.onLine(resolve));
		const child = Number((await readFile(pidFile, "utf8")).trim());
		strays.push(child);
		// Positive control: it is there before the kill.
		expect(alive(child)).toBe(true);
		transport.kill();
		expect(await until(() => !alive(child), 5_000)).toBe(true);
	});

	test("leaves this process and its own group alone", async () => {
		const dir = await mkdtemp(join(tmpdir(), "mfw-usage-group-"));
		dirs.push(dir);
		const fake = join(dir, "fake-codex");
		await writeFile(fake, "#!/bin/sh\necho ready\nwait\n");
		await chmod(fake, 0o755);
		const transport = spawnCodexTransport(fake);
		await new Promise<string>((resolve) => transport.onLine(resolve));
		transport.kill();
		// Killing twice, after it ended, is quiet.
		await Bun.sleep(100);
		expect(() => transport.kill()).not.toThrow();
		expect(alive(process.pid)).toBe(true);
	});
});
