/**
 * Guards that no other test failed without: the rule that `.mfw` is a real
 * folder even where links are followed, and that deleting a tree never opens a
 * link, even one put there while it runs.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, renameSync, symlinkSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { boardFiles, repoFiles } from "../src/confined.ts";
import { put, removeTemps, snapshot, temp, victim } from "./support/outside.ts";

afterEach(removeTemps);

describe("`.mfw` among a repository's files", () => {
	test("must be a real folder, even when its link stays in the repository", async () => {
		const root = await temp();
		await put(root, { "shadow/config.yaml": "taskKey: SH\n" });
		await symlink("shadow", join(root, ".mfw"));
		const files = repoFiles(root);
		for (const use of [
			() => files.readText(".mfw/config.yaml"),
			() => files.readdir(".mfw/triggers"),
			async () => files.checkSync(".mfw/config.yaml"),
		]) {
			const said = await use().then(
				() => "(allowed)",
				(e: { reason?: string }) => e.reason ?? "(other)",
			);
			expect(said).toBe("link-forbidden");
		}
	});
});

describe("a link with nothing behind it", () => {
	test("ends the check made without waiting there too", async () => {
		const root = await temp();
		await put(root, { file: "f\n", "real/a": "a\n" });
		// Nothing gets past either, so what the rest would name is not judged.
		await symlink("nowhere/../.git", join(root, "gone"));
		await symlink("file/../.git", join(root, "through"));
		const files = boardFiles(root);
		for (const path of ["gone/config", "through/config"]) {
			files.checkSync(path);
			expect(
				await files.readText(path).then(
					() => "(read)",
					(e: NodeJS.ErrnoException) => e.code ?? "(other)",
				),
			).toMatch(/^ENO(ENT|TDIR)$/);
		}
	});
});

describe("removing a tree", () => {
	test("a folder swapped for a link while it runs is unlinked, never entered", async () => {
		const other = await victim({ "keep/precious": "still here\n" });
		const root = await temp();
		await put(root, { "doc/z/inner": "mine\n" });
		// Enough files that the removal is busy with them when the swap lands:
		// folders are entered only after every file is gone.
		const files = 3000;
		await mkdir(join(root, "doc"), { recursive: true });
		for (let i = 0; i < files; i += 200) {
			await Promise.all(
				Array.from({ length: Math.min(200, files - i) }, (_, n) =>
					writeFile(join(root, "doc", `f${i + n}`), "x"),
				),
			);
		}
		const removing = boardFiles(root).removeWithin("doc", { recursive: true });
		while (readdirSync(join(root, "doc")).length > files) {
			await new Promise((done) => setImmediate(done));
		}
		renameSync(join(root, "doc", "z"), join(root, "aside"));
		symlinkSync(join(other.dir, "keep"), join(root, "doc", "z"));
		await removing;
		expect(await snapshot(other.dir)).toBe(other.before);
		expect(readdirSync(root).sort()).toEqual(["aside"]);
	}, 60_000);
});
