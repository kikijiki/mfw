import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "../src/git.ts";
import { changeFacts, reviewFiles } from "../src/review-files.ts";

/** What the review screen is told of a file that moved. */

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}
});

async function moved(
	files: Record<string, string>,
	moves: [from: string, to: string, body?: string][],
) {
	const root = await mkdtemp(join(tmpdir(), "mfw-renames-"));
	roots.push(root);
	const run = async (...argv: string[]) => {
		const r = await git(argv, root);
		if (r.exitCode !== 0) throw new Error(r.stderr);
		return r.stdout.trim();
	};
	await run("init", "-q", "-b", "main");
	await run("config", "user.email", "t@t");
	await run("config", "user.name", "t");
	for (const [path, body] of Object.entries(files)) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), body);
	}
	await run("add", "-A");
	await run("commit", "-qm", "base");
	const base = await run("rev-parse", "HEAD");
	for (const [from, to, body] of moves) {
		await mkdir(dirname(join(root, to)), { recursive: true });
		await rename(join(root, from), join(root, to));
		if (body !== undefined) await writeFile(join(root, to), body);
	}
	await run("add", "-A");
	await run("commit", "-qm", "move");
	const tip = await run("rev-parse", "HEAD");
	return reviewFiles(root, await changeFacts(root, base, tip));
}

const lines = Array.from({ length: 40 }, (_, i) => `const n${i} = ${i};\n`);

describe("a moved file in a review", () => {
	test("keeps both names, and says whether its contents changed", async () => {
		const files = await moved(
			{
				"src/auth/require-owner.ts": lines.join(""),
				"src/kept.ts": lines.map((l) => `// ${l}`).join(""),
				"assets/mark.bin": "\u0000\u0001binary",
			},
			[
				["src/auth/require-owner.ts", "docs/notes-scratch.txt"],
				[
					"src/kept.ts",
					"src/edited.ts",
					`${lines.map((l) => `// ${l}`).join("")}const more = 1;\n`,
				],
				["assets/mark.bin", "old/mark.bin"],
			],
		);
		expect(
			files.map((f) => [f.status, f.oldPath, f.path, f.contentsUnchanged]),
		).toEqual([
			["renamed", "src/auth/require-owner.ts", "docs/notes-scratch.txt", true],
			["renamed", "assets/mark.bin", "old/mark.bin", true],
			["renamed", "src/kept.ts", "src/edited.ts", false],
		]);
	});

	test("an added or deleted file is not called unchanged", async () => {
		const files = await moved({ "a.txt": "one\n" }, [
			["a.txt", "b.txt", "something else entirely\n"],
		]);
		expect(files.map((f) => f.contentsUnchanged)).toEqual([false, false]);
	});
});
