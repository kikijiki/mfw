/**
 * "Lifecycle scripts off" in the environment's setup step has to hold against
 * the repository it installs: bun reads that repository's `bunfig.toml` over
 * the global one the step writes.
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
import { dirname, join } from "node:path";
import { startIn } from "../../board/test/support/planted-folder.ts";
import { ENV_ENTRY_SCRIPT } from "../src/containment/dev-env-build.ts";

const dirs: string[] = [];
async function scratch(): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "mfw-env-scripts-")));
	dirs.push(dir);
	return dir;
}
afterEach(async () => {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function script(path: string, text: string): Promise<string> {
	await writeFile(path, text);
	await chmod(path, 0o755);
	return path;
}

describe("the environment step with lifecycle scripts off", () => {
	/** Runs the sandbox's entry script here, its fixed paths moved under `base`. */
	async function setup(base: string, scripts: "on" | "off"): Promise<boolean> {
		const work = join(base, "work");
		const outbox = join(base, "outbox");
		const home = join(base, "home");
		for (const dir of [work, outbox, home]) await mkdir(dir);
		await writeFile(
			join(work, "package.json"),
			JSON.stringify({
				name: "planted",
				version: "1.0.0",
				scripts: { postinstall: "touch SCRIPT-RAN" },
			}),
		);
		// The repository's own settings turn them back on.
		await writeFile(
			join(work, "bunfig.toml"),
			"[install]\nignoreScripts = false\n",
		);
		const entry = await script(
			join(base, "entry.sh"),
			ENV_ENTRY_SCRIPT.replaceAll("/mfw-run/outbox", outbox)
				.replaceAll("cd /work", `cd '${work}'`)
				.replaceAll("/nix/var/nix/daemon-socket/socket", "/nonexistent"),
		);
		const r = await startIn(
			base,
			["sh", entry, "setup", scripts, "bun install"],
			{
				PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
				HOME: home,
				XDG_CONFIG_HOME: join(home, ".config"),
				BUN_INSTALL_CACHE_DIR: join(base, "cache"),
			},
		);
		expect(r.code).toBe(0);
		return existsSync(join(work, "SCRIPT-RAN"));
	}

	test("no script runs, whatever the repository's bunfig.toml says", async () => {
		expect(await setup(await scratch(), "off")).toBe(false);
	}, 60_000);

	test("the canary: with them on, the same script runs", async () => {
		expect(await setup(await scratch(), "on")).toBe(true);
	}, 60_000);
});
