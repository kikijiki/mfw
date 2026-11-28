/**
 * Fails when a source file imports a bare module its nearest package.json
 * does not declare (dependencies, devDependencies, peerDependencies,
 * optionalDependencies). Such an import only resolves by hoisting luck.
 *
 *   bun run tools/undeclared-imports-check.ts
 *
 * The root package.json's dependencies and workspace package names are shared
 * by design, and for a test file its development dependencies too: a test is
 * not shipped, and a package's own list changes what the packaged build
 * installs. Reads `git ls-files`. Type-only imports count: they need
 * `@types/*` too.
 */
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";

const SPECIFIER =
	/^(?:import|export)\b[^'"`;]*?\bfrom\s*["']([^"']+)["']|^import\s*["']([^"']+)["']|\bawait\s+import\s*\(\s*["']([^"']+)["']\s*\)/gm;

/** Specifiers that are never package dependencies. */
const ALIAS_PREFIXES = ["~/", "@/"];

export function packageName(spec: string): string | null {
	if (spec.startsWith(".") || spec.startsWith("/")) return null;
	if (/^[a-z]+:/.test(spec) || spec === "bun") return null; // node:, bun:, virtual schemes
	if (ALIAS_PREFIXES.some((p) => spec.startsWith(p))) return null;
	const parts = spec.split("/");
	const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
	if (!name || builtinModules.includes(name)) return null;
	return name;
}

export function importedPackages(text: string): string[] {
	const out = new Set<string>();
	for (const m of text.matchAll(SPECIFIER)) {
		const name = packageName(m[1] ?? m[2] ?? m[3] ?? "");
		if (name) out.add(name);
	}
	return [...out];
}

export function declaredIn(pkg: Record<string, unknown>): Set<string> {
	const names = new Set<string>();
	for (const key of [
		"dependencies",
		"devDependencies",
		"peerDependencies",
		"optionalDependencies",
	]) {
		const block = pkg[key];
		if (block && typeof block === "object") {
			for (const n of Object.keys(block)) names.add(n);
		}
	}
	if (typeof pkg.name === "string") names.add(pkg.name);
	return names;
}

/** A file only the test run reads. */
export const isTestFile = (path: string): boolean =>
	/(^|\/)test\/|\.test\.[cm]?[jt]sx?$/.test(path);

/**
 * `shared` holds names that resolve for every package by design: the root
 * package.json dependencies and the workspace package names.
 */
export function undeclared(
	text: string,
	pkg: Record<string, unknown>,
	shared: ReadonlySet<string> = new Set(),
) {
	const declared = new Set([...declaredIn(pkg), ...shared]);
	// A type-only module is declared by its `@types/*` package.
	const typesName = (n: string) => `@types/${n.replace(/^@(.+?)\//, "$1__")}`;
	return importedPackages(text).filter(
		(n) => !declared.has(n) && !declared.has(typesName(n)),
	);
}

if (import.meta.main) {
	const root = join(import.meta.dir, "..");
	const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
	if (listed.exitCode !== 0) {
		console.error("undeclared-imports-check: git ls-files failed");
		process.exit(2);
	}
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const shared = declaredIn({ dependencies: manifest.dependencies });
	const forTests = declaredIn({ devDependencies: manifest.devDependencies });
	for (const f of listed.stdout.toString().split("\0")) {
		if (/^(?:apps|packages)\/[^/]+\/package\.json$/.test(f)) {
			const name = JSON.parse(readFileSync(join(root, f), "utf8")).name;
			if (typeof name === "string") shared.add(name);
		}
	}
	const cache = new Map<string, Record<string, unknown> | null>();
	const nearest = (file: string) => {
		let dir = dirname(file);
		for (;;) {
			if (!cache.has(dir)) {
				const p = join(root, dir, "package.json");
				cache.set(
					dir,
					existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null,
				);
			}
			const pkg = cache.get(dir);
			if (pkg) return pkg;
			if (dir === "." || dir === "") return null;
			dir = dirname(dir);
		}
	};
	const problems: string[] = [];
	for (const file of listed.stdout.toString().split("\0").filter(Boolean)) {
		if (!/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(file)) continue;
		let text: string;
		try {
			text = readFileSync(join(root, file), "utf8");
		} catch {
			continue; // listed but absent in this checkout
		}
		const pkg = nearest(file);
		if (!pkg) continue;
		const available = isTestFile(file)
			? new Set([...shared, ...forTests])
			: shared;
		for (const name of undeclared(text, pkg, available)) {
			problems.push(
				`${file}: imports "${name}", not declared in its package.json`,
			);
		}
	}
	if (problems.length > 0) {
		console.error(`undeclared imports:\n${problems.join("\n")}`);
		process.exit(1);
	}
	console.log("undeclared-imports-check: clean");
}
