/**
 * Bun reads `.env` and `bunfig.toml` from the folder it is started in, before
 * the first line of the script. From source the board CLI is started in
 * whatever folder the user is in, so every way of starting it must stop that,
 * and a start that did not must say so.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUN_NO_AUTOLOAD } from "../../core/src/bun-start.ts";
import { ambientEnv, runBoard } from "./support/board-run.ts";
import { launcherEnv, plantFolder, startIn } from "./support/planted-folder.ts";

const CLI = join(import.meta.dir, "../src/cli.ts");
/** Each test starts real processes. */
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

async function installShim(base: string): Promise<string> {
	const bin = join(base, "bin");
	const made = await runBoard(base, ["shim", "install", "--dir", bin], {
		env: ambientEnv(),
	});
	expect(made.code).toBe(0);
	return join(bin, "mfw-board");
}

const WAYS: Record<string, (base: string) => Promise<string[]>> = {
	"the script itself, by its first line": async () => [CLI],
	"a link to the script, as an installed bin is": async (base) => {
		const link = join(base, "linked-mfw-board");
		await symlink(CLI, link);
		return [link];
	},
	"the launcher `shim install` writes": async (base) => [
		await installShim(base),
	],
	"bun with the flags": async () => [process.execPath, ...BUN_NO_AUTOLOAD, CLI],
};

describe("a folder's .env and bunfig.toml do not reach the board CLI", () => {
	for (const [way, argv] of Object.entries(WAYS)) {
		test(
			way,
			async () => {
				const base = await scratch();
				const planted = await plantFolder(base, { bunfig: true, dotenv: true });
				const r = await startIn(
					planted.folder,
					[...(await argv(base)), "create", "title=mine"],
					launcherEnv(base),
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
});

describe("a start without the flags", () => {
	test(
		"is refused where bun has read a .env, before anything is done",
		async () => {
			const base = await scratch();
			const planted = await plantFolder(base, { dotenv: true });
			const r = await startIn(
				planted.folder,
				[process.execPath, CLI, "delete", "VV-1"],
				launcherEnv(base),
			);
			expect(r.code).toBe(78);
			expect(r.err).toContain("refusing to run");
			expect(r.err).toContain("than you meant: .env.\n");
			expect(r.err).toContain("shim install");
			expect(r.err).toContain(BUN_NO_AUTOLOAD.join(" "));
			expect(r.out).toBe("");
			expect((await planted.tasks()).other).toEqual(["VV-1.md"]);
		},
		SLOW,
	);

	test(
		"says that a bunfig.toml there may already have run code",
		async () => {
			const base = await scratch();
			const planted = await plantFolder(base, { bunfig: true });
			const r = await startIn(
				planted.folder,
				[process.execPath, CLI, "list"],
				launcherEnv(base),
			);
			expect(r.code).toBe(78);
			expect(r.err).toContain("may already have run code");
			// The canary proves the plant works: without the flags it does run.
			expect(planted.preloadRan()).toBe(true);
		},
		SLOW,
	);

	test(
		"is warned about where there is nothing for bun to read",
		async () => {
			const base = await scratch();
			const planted = await plantFolder(base, {});
			const r = await startIn(
				planted.folder,
				[process.execPath, CLI, "list"],
				launcherEnv(base),
			);
			expect(r.code).toBe(0);
			expect(r.err).toContain("warning: started without");
		},
		SLOW,
	);

	test(
		"by an old launcher is refused, and `shim status` calls it outdated",
		async () => {
			const base = await scratch();
			const planted = await plantFolder(base, { dotenv: true });
			const shim = await installShim(base);
			// What `shim install` wrote before the flags: the same two lines without them.
			const old = (await readFile(shim, "utf8")).replace(
				` ${BUN_NO_AUTOLOAD.join(" ")}`,
				"",
			);
			expect(old).toContain("exec bun '");
			await writeFile(shim, old);
			const status = await runBoard(
				base,
				["shim", "status", "--dir", join(base, "bin")],
				{ env: ambientEnv() },
			);
			expect(status.stdout).toContain("outdated");
			const r = await startIn(
				planted.folder,
				[shim, "delete", "VV-1"],
				launcherEnv(base),
			);
			expect(r.code).toBe(78);
			expect((await planted.tasks()).other).toEqual(["VV-1.md"]);
			await mkdir(join(base, "clean"));
			const fixed = await startIn(
				join(base, "clean"),
				[shim, "shim", "install", "--dir", join(base, "bin")],
				launcherEnv(base),
			);
			expect(fixed.out).toContain("installed");
			expect(await readFile(shim, "utf8")).toContain(
				`exec bun ${BUN_NO_AUTOLOAD.join(" ")} `,
			);
		},
		SLOW,
	);
});
