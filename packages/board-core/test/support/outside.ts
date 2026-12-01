/**
 * Fixtures for the containment tests. Every "outside" folder is a throwaway
 * made here, with a canary that is proved present before anything that could
 * delete runs, and compared as a small `name=text` list (never a live object).
 */

import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

const made: string[] = [];

export async function temp(prefix = "mfw-contain-"): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	made.push(dir);
	return dir;
}

export async function removeTemps(): Promise<void> {
	for (const dir of made.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
}

export async function put(root: string, files: Record<string, string>) {
	for (const [name, text] of Object.entries(files)) {
		await mkdir(dirname(join(root, name)), { recursive: true });
		await writeFile(join(root, name), text);
	}
}

/** Every file below `dir` as `relative/path=text`, sorted, one string. */
export async function snapshot(dir: string): Promise<string> {
	const out: string[] = [];
	for (const e of await readdir(dir, {
		recursive: true,
		withFileTypes: true,
	})) {
		const path = join(e.parentPath, e.name);
		const name = relative(dir, path);
		if (e.isFile()) out.push(`${name}=${await readFile(path, "utf8")}`);
		else if (!e.isDirectory()) out.push(`${name}=(not a file)`);
	}
	return out.sort().join("\n");
}

/** A folder somebody else owns, with its canary checked before it is used. */
export async function victim(
	files: Record<string, string> = {},
): Promise<{ dir: string; before: string }> {
	const dir = await temp("mfw-victim-");
	await put(dir, { CANARY: "canary\n", ...files });
	if ((await readFile(join(dir, "CANARY"), "utf8")) !== "canary\n") {
		throw new Error("the canary is missing: nothing destructive may run");
	}
	return { dir, before: await snapshot(dir) };
}
