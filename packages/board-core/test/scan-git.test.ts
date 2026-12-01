/**
 * A check root may be a clone somebody else wrote, an agent's included. Git
 * lists its files, and git runs what that clone's own config names unless it is
 * told not to.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanRoot } from "../src/scan.ts";

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): void => {
	const r = Bun.spawnSync(["git", ...args], { cwd });
	if (r.exitCode !== 0) throw new Error(r.stderr.toString());
};

/** A repository whose config names a program git runs while it lists files. */
async function clone(): Promise<{ root: string; ran: () => boolean }> {
	const base = await realpath(await mkdtemp(join(tmpdir(), "mfw-scan-git-")));
	dirs.push(base);
	const root = join(base, "clone");
	await mkdir(root);
	git(root, "init", "-q", ".");
	await writeFile(join(root, "tracked.txt"), "a\n");
	git(root, "add", "tracked.txt");
	await writeFile(join(root, "new.txt"), "b\n");
	const mark = join(base, "HOOK-RAN");
	const hook = join(base, "hook.sh");
	await writeFile(hook, `#!/bin/sh\ntouch '${mark}'\n`);
	await chmod(hook, 0o755);
	git(root, "config", "core.fsmonitor", hook);
	return { root, ran: () => existsSync(mark) };
}

describe("listing a check root with git", () => {
	test("the canary: git left to itself runs the clone's program", async () => {
		const c = await clone();
		git(c.root, "ls-files", "-co", "--exclude-standard", "-z");
		expect(c.ran()).toBe(true);
	});

	test("the scan reads the files and runs nothing the clone names", async () => {
		const c = await clone();
		const found = await scanRoot(c.root, ["*.txt"], { maxBytes: 1000 });
		expect(found.files.map((f) => f.path)).toEqual(["new.txt", "tracked.txt"]);
		expect(c.ran()).toBe(false);
	});

	test("a variable that points git elsewhere does not hide files from the scan", async () => {
		const c = await clone();
		const other = await clone();
		// With this repository's index and rules, git would call every file ignored.
		await writeFile(join(other.root, ".git/info/exclude"), "*\n");
		const before = process.env.GIT_DIR;
		process.env.GIT_DIR = join(other.root, ".git");
		try {
			const found = await scanRoot(c.root, ["*.txt"], { maxBytes: 1000 });
			expect(found.files.map((f) => f.path)).toEqual([
				"new.txt",
				"tracked.txt",
			]);
		} finally {
			if (before === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = before;
		}
	});
});
