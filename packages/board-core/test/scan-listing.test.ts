/**
 * A check that reads part of a root, or none of it, must not pass for one that
 * read it: a listing git could not give whole is no listing.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scanRoot } from "../src/scan.ts";
import { lookalikeFiles } from "./support/lookalike.ts";
import { removeTemps, temp } from "./support/outside.ts";
import {
	missingFoldedTree,
	plainGit,
	repository,
} from "./support/partial-clone.ts";

setDefaultTimeout(30_000);

afterEach(removeTemps);

/** The files a scan read, by path: a failure prints names, not contents. */
const read = (root: string) =>
	scanRoot(root, ["**/*.txt", "*.txt"], { maxBytes: 1000 }).then((r) =>
		r.files.map((f) => f.path),
	);

describe("a scan of a root git cannot list whole", () => {
	test("fails where git lists part of it and reports an error", async () => {
		const root = await repository(join(await temp(), "root"), {
			"kept/a.txt": "marker\n",
			"folded/inner/b.txt": "marker\n",
		});
		await missingFoldedTree(root);
		await mkdir(join(root, "kept"), { recursive: true });
		await writeFile(join(root, "kept", "new.txt"), "marker\n");
		await expect(read(root)).rejects.toThrow("git could not list");
	});

	test("fails in a folder made to look like a repository, instead of reading nothing", async () => {
		const source = await repository(join(await temp(), "source"), {
			"sub/real.txt": "marker\n",
			...lookalikeFiles("sub", "true"),
			"sub/gitdata/info/exclude": "*\n",
		});
		const clone = join(await temp(), "clone");
		expect(plainGit(await temp(), "clone", "-q", source, clone).code).toBe(0);
		await expect(read(join(clone, "sub"))).rejects.toThrow(
			"git could not list",
		);
	});

	// Git calls it a warning, and ends well without the folder's files. Root can
	// open any folder, so there is nothing to see as root.
	test.skipIf(process.getuid?.() === 0)(
		"fails where git cannot open a folder of it",
		async () => {
			const root = await repository(join(await temp(), "root"), {
				"kept/a.txt": "marker\n",
			});
			const locked = join(root, "locked");
			await mkdir(locked);
			await writeFile(join(locked, "unread.txt"), "marker\n");
			await chmod(locked, 0o000);
			try {
				const control = plainGit(root, "ls-files", "-co", "--exclude-standard");
				expect([control.code, control.err]).toEqual([
					0,
					expect.stringContaining("could not open directory"),
				]);
				await expect(read(root)).rejects.toThrow("git could not list");
			} finally {
				await chmod(locked, 0o755);
			}
		},
	);

	test("reads a folder that is in no repository as it is", async () => {
		const root = await temp();
		await writeFile(join(root, "a.txt"), "marker\n");
		expect(await read(root)).toEqual(["a.txt"]);
	});
});
