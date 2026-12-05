/**
 * Whether two recorded paths are one folder is asked while a project attaches.
 * Another recorded path that is broken, or may not be read, must not stop it,
 * and no error of the file system's reaches the owner as it came. Everything is
 * a throwaway.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { errorText } from "@mfw/board-core";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import { boot } from "../src/boot.ts";
import { silentLogger } from "../src/log.ts";
import { isSameFolder } from "../src/ownership.ts";
import type { Orchestrator } from "../src/services.ts";

setDefaultTimeout(60_000);

const running: Orchestrator[] = [];
const locked: string[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
	await removeTemps();
});

/** The ways another recorded folder can no longer be looked at. */
const BROKEN: readonly [string, (folder: string, holder: string) => void][] = [
	["is a plain file now", (folder) => writeFileSync(folder, "a note\n")],
	["is a link that goes round", (folder) => symlinkSync(folder, folder)],
	[
		"is in a folder that may not be searched",
		(folder, holder) => {
			mkdirSync(folder);
			chmodSync(holder, 0);
			locked.push(holder);
		},
	],
	["is gone", () => {}],
];

describe("whether two paths are one folder", () => {
	for (const [name, lay] of BROKEN) {
		test(`is answered no, and never thrown, where one ${name}`, async () => {
			const holder = await temp("mfw-same-");
			const here = await temp("mfw-same-here-");
			mkdirSync(join(here, ".mfw"));
			const other = join(holder, "old");
			lay(other, holder);
			expect(await isSameFolder(join(other, ".mfw"), join(here, ".mfw"))).toBe(
				false,
			);
		});
	}

	test("is answered no where neither of the two can be looked at", async () => {
		const holder = await temp("mfw-same-");
		for (const name of ["one", "two"]) mkdirSync(join(holder, name));
		chmodSync(holder, 0);
		locked.push(holder);
		expect(await isSameFolder(join(holder, "one"), join(holder, "two"))).toBe(
			false,
		);
	});

	test("is still answered yes for one folder by two paths", async () => {
		const here = await temp("mfw-same-here-");
		mkdirSync(join(here, ".mfw"));
		symlinkSync(here, `${here}-link`);
		expect(
			await isSameFolder(join(`${here}-link`, ".mfw"), join(here, ".mfw")),
		).toBe(true);
		await rm(`${here}-link`);
	});
});

describe("a copy of a project whose own folder can no longer be looked at", () => {
	for (const [name, lay] of BROKEN) {
		test(`attaches as a project of its own where that one ${name}`, async () => {
			const holder = await temp("mfw-same-");
			const first = await repository(join(holder, "app"), { "a.txt": "a\n" });
			const home = await temp("mfw-home-");
			const serve = async () => {
				const o = await boot({
					projects: [],
					mfwHome: home,
					log: silentLogger(),
					autostart: false,
					hostLiveness: { inspect: async () => "live" as const },
				});
				running.push(o);
				return o;
			};
			const before = await serve();
			await before.attach({ name: "app", root: first });
			await running.pop()?.shutdown();
			const copy = join(await temp("mfw-same-copy-"), "app");
			await cp(first, copy, { recursive: true });
			await rm(first, { recursive: true });
			lay(first, holder);
			const said = await (await serve())
				.attach({ name: "copy", root: copy })
				.then(
					() => "attached",
					(e) => errorText(e),
				);
			expect(said).toBe("attached");
		});
	}
});
