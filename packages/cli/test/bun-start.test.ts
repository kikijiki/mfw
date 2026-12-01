/**
 * `mfw` from a checkout is started in whatever folder its user is in, and it
 * holds the owner's own commands (auth, agents, env). That folder's `.env` and
 * `bunfig.toml` must not reach it, nor the board CLI it starts when there is no
 * `mfw-board` executable.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	plantFolder,
	startIn,
} from "../../board/test/support/planted-folder.ts";
import { BUN_NO_AUTOLOAD } from "../../core/src/bun-start.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
const SLOW = 30_000;

const dirs: string[] = [];
async function scratch(): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "mfw-bun-start-")));
	dirs.push(dir);
	return dir;
}
afterEach(async () => {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** `bun` and the tools the board CLI calls, and no `mfw-board`: the checkout's is used. */
const env = (home: string) => ({
	PATH: [
		process.execPath,
		...["flock", "sh", "git"].map((tool) => Bun.which(tool) as string),
	]
		.map((path) => dirname(path))
		.join(":"),
	HOME: home,
});

describe("a folder's .env and bunfig.toml do not reach mfw from a checkout", () => {
	for (const [way, argv] of [
		["the script itself, by its first line", [MAIN]],
		["bun with the flags", [process.execPath, ...BUN_NO_AUTOLOAD, MAIN]],
	] as const) {
		test(
			`${way}, and the board CLI it starts`,
			async () => {
				const base = await scratch();
				const planted = await plantFolder(base, { bunfig: true, dotenv: true });
				const r = await startIn(
					planted.folder,
					[...argv, "board", "create", "title=mine"],
					env(base),
				);
				expect([r.code, r.err]).toEqual([0, ""]);
				expect(planted.preloadRan()).toBe(false);
				expect(await planted.tasks()).toEqual({
					own: ["AA-1.md"],
					other: ["VV-1.md"],
				});
			},
			SLOW,
		);
	}

	test(
		"a start without the flags is refused where bun has read a .env",
		async () => {
			const base = await scratch();
			const planted = await plantFolder(base, { dotenv: true });
			const r = await startIn(
				planted.folder,
				[process.execPath, MAIN, "board", "delete", "VV-1"],
				env(base),
			);
			expect(r.code).toBe(78);
			expect(r.err).toContain("mfw: refusing to run");
			expect(r.err).not.toContain("shim install");
			expect((await planted.tasks()).other).toEqual(["VV-1.md"]);
		},
		SLOW,
	);
});
