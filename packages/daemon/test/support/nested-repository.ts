/**
 * Throwaway projects with repositories inside them, as a copy or an unpacked
 * archive brings them: the project's own config says nothing about them. What
 * a nested config names only makes a marker file.
 */
import { appendFile, mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { temp } from "../../../board-core/test/support/outside.ts";
import { plainGit } from "../../../board-core/test/support/partial-clone.ts";

function must(cwd: string, ...args: string[]): string {
	const r = plainGit(cwd, ...args);
	if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
	return r.out;
}

/**
 * How a nested repository keeps its git directory: in the folder, as one added
 * by hand or copied in does, or in the project's `.git/modules`, as git's own
 * submodule commands leave it.
 */
export type NestedLayout = "its own .git" | "the project's .git/modules";

export interface Nested {
	root: string;
	/** `lib`, in the project, and `lib/deep`, in `lib`. */
	lib: string;
	deep: string;
	/** Where each keeps its git directory. */
	store: { lib: string; deep: string };
}

/**
 * A project with `lib/` recorded in it as a gitlink, and `lib/deep/` recorded
 * in `lib` the same way.
 */
export async function nestedProject(
	layout: NestedLayout = "its own .git",
): Promise<Nested> {
	const root = join(await temp("mfw-nested-"), "project");
	const lib = join(root, "lib");
	const deep = join(lib, "deep");
	await mkdir(deep, { recursive: true });
	const begin = async (at: string, file: string) => {
		must(at, "init", "-q", "-b", "main", ".");
		await writeFile(join(at, file), `${file}\n`);
	};
	await begin(deep, "deep.txt");
	must(deep, "add", "-A");
	must(deep, "commit", "-qm", "deep");
	// `.gitmodules` is a file anyone's commit can write. Its `ignore = none`
	// brings back what a `-c diff.ignoreSubmodules` would leave out.
	const modules = (name: string) =>
		`[submodule "${name}"]\n\tpath = ${name}\n\turl = ./${name}\n\tignore = none\n`;
	await begin(lib, "lib.txt");
	await writeFile(join(lib, ".gitmodules"), modules("deep"));
	must(lib, "add", "lib.txt", ".gitmodules", "deep");
	must(lib, "commit", "-qm", "lib");
	await begin(root, "app.txt");
	await writeFile(join(root, ".gitmodules"), modules("lib"));
	must(root, "add", "app.txt", ".gitmodules", "lib");
	must(root, "commit", "-qm", "project");
	const store = { lib: join(lib, ".git"), deep: join(deep, ".git") };
	if (layout === "the project's .git/modules") {
		must(root, "submodule", "--quiet", "absorbgitdirs", "lib");
		store.lib = join(root, ".git", "modules", "lib");
		store.deep = join(store.lib, "modules", "deep");
	}
	return { root, lib, deep, store };
}

/** Give the repository kept in `store` a filter and a diff driver that run `program`. */
export async function nameProgramIn(
	store: string,
	program: string,
): Promise<void> {
	await appendFile(
		join(store, "config"),
		`[filter "x"]\n\tclean = ${program}\n\tsmudge = ${program}\n[diff "d"]\n\ttextconv = ${program}\n\tcommand = ${program}\n`,
	);
	await mkdir(join(store, "info"), { recursive: true });
	await writeFile(join(store, "info", "attributes"), "* filter=x diff=d\n");
}

/** Make git look into the nested files again, as it does after a copy. */
export async function touchNested(n: Nested): Promise<void> {
	const old = new Date(Date.now() - 3_600_000);
	await utimes(join(n.lib, "lib.txt"), old, old);
	await utimes(join(n.deep, "deep.txt"), old, old);
}
