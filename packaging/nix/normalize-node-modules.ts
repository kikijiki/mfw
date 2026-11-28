/**
 * Makes the tree of `bun install` a function of the lockfile alone, so the
 * fixed-output derivation of node_modules (`mfw.nix`) has one hash.
 *
 * With bun's isolated linker two things depend on which worker finishes first:
 *
 *  - `node_modules/.bun/node_modules/<name>`, the one hoisted slot of a name
 *    the lockfile holds in several versions (h3, rou3, srvx, esbuild, ...):
 *    here it always gets the highest;
 *  - `.bin` links between packages that depend on each other (browserslist and
 *    update-browserslist-db), made only if the target was there first: here
 *    every `.bin` is rebuilt from the `package.json` files next to it, the
 *    first package by name winning a command two of them offer.
 *
 *   bun packaging/nix/normalize-node-modules.ts <repo root>
 */
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

interface Manifest {
	version?: string;
	bin?: string | Record<string, string>;
	workspaces?: string[];
}

const manifestOf = (dir: string): Manifest | null => {
	const file = join(dir, "package.json");
	return existsSync(file)
		? (JSON.parse(readFileSync(file, "utf8")) as Manifest)
		: null;
};

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const entriesOf = (dir: string) =>
	existsSync(dir) ? readdirSync(dir).sort(byCodeUnit) : [];

/** The packages directly in one node_modules directory, by name, in order. */
function packagesIn(nodeModules: string): string[] {
	return entriesOf(nodeModules)
		.filter((e) => !e.startsWith("."))
		.flatMap((e) =>
			e.startsWith("@")
				? entriesOf(join(nodeModules, e)).map((s) => `${e}/${s}`)
				: [e],
		);
}

/** Every node_modules directory bun makes (not those a package ships inside itself). */
function installDirs(root: string, store: string): string[] {
	const workspaces = (manifestOf(root)?.workspaces ?? []).flatMap((pattern) =>
		pattern.endsWith("/*")
			? entriesOf(join(root, pattern.slice(0, -2))).map((d) =>
					join(root, pattern.slice(0, -2), d),
				)
			: [join(root, pattern)],
	);
	return [
		join(root, "node_modules"),
		...workspaces.map((w) => join(w, "node_modules")),
		...entriesOf(store).map((e) =>
			e === "node_modules" ? join(store, e) : join(store, e, "node_modules"),
		),
	].filter((d) => existsSync(d));
}

function pinHoistedSlots(store: string): number {
	const found = new Map<string, { version: string; dir: string }[]>();
	for (const entry of entriesOf(store)) {
		if (entry === "node_modules") continue;
		const nodeModules = join(store, entry, "node_modules");
		for (const name of packagesIn(nodeModules)) {
			const dir = join(nodeModules, name);
			// The entry's own package is a real directory; its dependencies are links.
			if (lstatSync(dir).isSymbolicLink()) continue;
			const version = manifestOf(dir)?.version ?? "0.0.0";
			found.set(name, [...(found.get(name) ?? []), { version, dir }]);
		}
	}
	let pinned = 0;
	for (const [name, candidates] of found) {
		if (candidates.length < 2) continue;
		const [best] = candidates.sort(
			(a, b) =>
				Bun.semver.order(b.version, a.version) || byCodeUnit(a.dir, b.dir),
		);
		if (!best) continue;
		const slot = join(store, "node_modules", name);
		rmSync(slot, { recursive: true, force: true });
		mkdirSync(dirname(slot), { recursive: true });
		symlinkSync(relative(dirname(slot), best.dir), slot);
		pinned++;
	}
	return pinned;
}

function rebuildBins(nodeModules: string): number {
	const bins = join(nodeModules, ".bin");
	rmSync(bins, { recursive: true, force: true });
	const commands = new Map<string, string>();
	for (const name of packagesIn(nodeModules)) {
		const dir = join(nodeModules, name);
		const bin = manifestOf(dir)?.bin;
		const offered =
			typeof bin === "string"
				? { [name.split("/").at(-1) as string]: bin }
				: (bin ?? {});
		for (const [command, path] of Object.entries(offered)) {
			// A command is a plain file name inside its own package.
			if (/[/\\]/.test(command) || command === "." || command === "..")
				continue;
			const target = resolve(dir, path);
			if (!target.startsWith(`${resolve(dir)}/`) || !existsSync(target))
				continue;
			if (!commands.has(command)) commands.set(command, target);
		}
	}
	for (const [command, target] of commands) {
		mkdirSync(bins, { recursive: true });
		// bun sets the exec bit as it links, so a missed link also missed the bit.
		chmodSync(target, statSync(target).mode | 0o111);
		symlinkSync(relative(bins, target), join(bins, command));
	}
	return commands.size;
}

export function normalizeNodeModules(root: string): {
	slots: number;
	bins: number;
} {
	const base = resolve(root);
	const store = join(base, "node_modules", ".bun");
	if (!existsSync(store))
		throw new Error(
			`${store}: no node_modules/.bun, so this is not an isolated install`,
		);
	const slots = pinHoistedSlots(store);
	let bins = 0;
	for (const dir of installDirs(base, store)) bins += rebuildBins(dir);
	return { slots, bins };
}

if (import.meta.main) {
	const done = normalizeNodeModules(process.argv[2] ?? ".");
	console.log(
		`normalized: ${done.slots} hoisted slots, ${done.bins} .bin links`,
	);
}
