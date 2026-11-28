import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeNodeModules } from "../../../packaging/nix/normalize-node-modules.ts";

/**
 * `bun install` leaves two things in an isolated tree to the order its workers
 * finish in: which version of a name takes the one hoisted slot, and whether a
 * `.bin` link inside a dependency cycle gets made. The Nix derivation of
 * node_modules is fixed-output, so both are rewritten from the packages alone.
 */

const roots: string[] = [];
afterAll(() => {
	for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const put = (path: string, text: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	chmodSync(path, 0o644);
};
const link = (path: string, target: string) => {
	mkdirSync(dirname(path), { recursive: true });
	symlinkSync(target, path);
};

/** One tree as `bun install` may leave it: `luck` picks how the races fell. */
function tree(luck: "a" | "b"): string {
	const root = mkdtempSync(join(tmpdir(), "mfw-normalize-"));
	roots.push(root);
	put(
		join(root, "package.json"),
		JSON.stringify({ workspaces: ["packages/*"] }),
	);
	const store = join(root, "node_modules", ".bun");
	const pkg = (
		entry: string,
		name: string,
		version: string,
		bin?: string | Record<string, string>,
	) => {
		const dir = join(store, entry, "node_modules", name);
		put(
			join(dir, "package.json"),
			JSON.stringify({ name, version, ...(bin ? { bin } : {}) }),
		);
		const paths = typeof bin === "string" ? [bin] : Object.values(bin ?? {});
		for (const p of paths) put(join(dir, p), "#!/usr/bin/env node\n");
	};
	pkg("h3@2.0.1-rc.5+aa", "h3", "2.0.1-rc.5");
	pkg("h3@2.0.1-rc.20+aa", "h3", "2.0.1-rc.20", { h3: "bin/h3.mjs" });
	pkg("@s+two@1.9.0", "@s/two", "1.9.0");
	pkg("@s+two@1.10.0", "@s/two", "1.10.0");
	pkg("tool@1.0.0", "tool", "1.0.0", "cli.js");
	pkg("user@1.0.0", "user", "1.0.0");
	link(
		join(store, "user@1.0.0", "node_modules", "tool"),
		"../../tool@1.0.0/node_modules/tool",
	);
	link(
		join(store, "node_modules", "h3"),
		luck === "a"
			? "../h3@2.0.1-rc.5+aa/node_modules/h3"
			: "../h3@2.0.1-rc.20+aa/node_modules/h3",
	);
	if (luck === "a")
		link(
			join(store, "node_modules", "@s", "two"),
			"../../@s+two@1.9.0/node_modules/@s/two",
		);
	// The link inside the cycle: made on one run, missed on the other.
	if (luck === "b")
		link(
			join(store, "user@1.0.0", "node_modules", ".bin", "tool"),
			"../tool/cli.js",
		);
	// A workspace package that offers a command, and one that depends on it.
	put(
		join(root, "packages", "board", "package.json"),
		JSON.stringify({ name: "@mfw/board", bin: { "mfw-board": "cli.ts" } }),
	);
	put(join(root, "packages", "board", "cli.ts"), "");
	link(
		join(root, "packages", "daemon", "node_modules", "@mfw", "board"),
		"../../../board",
	);
	put(join(root, "packages", "daemon", "package.json"), "{}");
	return root;
}

/** Every entry of every node_modules directory, with link targets and the exec bit. */
function listing(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string, rel: string) => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, e.name);
			const at = `${rel}/${e.name}`;
			if (e.isSymbolicLink()) out.push(`${at} -> ${readlinkSync(path)}`);
			else if (e.isDirectory()) walk(path, at);
			else out.push(`${at} ${statSync(path).mode & 0o111 ? "x" : "-"}`);
		}
	};
	walk(root, "");
	return out.sort();
}

describe("normalizeNodeModules", () => {
	test("two installs whose races fell differently become the same tree", () => {
		const a = tree("a");
		const b = tree("b");
		expect(listing(a)).not.toEqual(listing(b));
		normalizeNodeModules(a);
		normalizeNodeModules(b);
		expect(listing(a)).toEqual(listing(b));
	});

	test("a hoisted name with two versions gets the highest, by version order", () => {
		const root = tree("a");
		normalizeNodeModules(root);
		const slot = join(root, "node_modules", ".bun", "node_modules");
		expect(readlinkSync(join(slot, "h3"))).toBe(
			"../h3@2.0.1-rc.20+aa/node_modules/h3",
		);
		expect(readlinkSync(join(slot, "@s", "two"))).toBe(
			"../../@s+two@1.10.0/node_modules/@s/two",
		);
	});

	test("every command is linked and runnable, a workspace's own included", () => {
		const root = tree("a");
		normalizeNodeModules(root);
		const store = join(root, "node_modules", ".bun");
		for (const [dir, name, target] of [
			["user@1.0.0", "tool", "../tool/cli.js"],
			["tool@1.0.0", "tool", "../tool/cli.js"],
			["h3@2.0.1-rc.20+aa", "h3", "../h3/bin/h3.mjs"],
		] as const) {
			const bin = join(store, dir, "node_modules", ".bin", name);
			expect(readlinkSync(bin)).toBe(target);
			expect(statSync(bin).mode & 0o111).not.toBe(0);
		}
		expect(
			readlinkSync(
				join(root, "packages", "daemon", "node_modules", ".bin", "mfw-board"),
			),
		).toBe("../@mfw/board/cli.ts");
		expect(
			existsSync(join(store, "h3@2.0.1-rc.5+aa", "node_modules", ".bin")),
		).toBe(false);
	});

	test("running it again changes nothing", () => {
		const root = tree("b");
		normalizeNodeModules(root);
		const once = listing(root);
		normalizeNodeModules(root);
		expect(listing(root)).toEqual(once);
	});

	test("a tree with no isolated store is refused, not silently passed", () => {
		const root = mkdtempSync(join(tmpdir(), "mfw-normalize-"));
		roots.push(root);
		put(join(root, "package.json"), "{}");
		expect(() => normalizeNodeModules(root)).toThrow(/node_modules\/\.bun/);
	});
});
