/**
 * Proves the flake's fixed-output hash of node_modules. An ordinary `nix build`
 * reuses an output that already has the stated hash without running the
 * builder, so a stale hash passes it. This builds the derivation again.
 *
 *   bun run check:nix-modules [base]   # default base: integ/desk
 *
 * Part of the gate whenever bun.lock or any package.json differs from `base`;
 * with no such difference it says so and does nothing. `--always` forces it.
 */
import { join } from "node:path";

/** Whether a change to `path` can change what the derivation installs. */
export const changesNodeModules = (path: string): boolean =>
	path === "bun.lock" ||
	/(^|\/)package\.json$/.test(path) ||
	path === "packaging/nix/normalize-node-modules.ts" ||
	path === "packaging/nix/mfw.nix";

if (import.meta.main) {
	const root = join(import.meta.dir, "..");
	const args = process.argv.slice(2);
	const base = args.find((a) => !a.startsWith("--")) ?? "integ/desk";
	const diff = Bun.spawnSync(["git", "diff", "--name-only", "-z", base], {
		cwd: root,
	});
	if (diff.exitCode !== 0) {
		console.error(`nix-node-modules-check: cannot compare with ${base}`);
		process.exit(2);
	}
	const touched = diff.stdout.toString().split("\0").filter(changesNodeModules);
	if (touched.length === 0 && !args.includes("--always")) {
		console.log(
			`nix-node-modules-check: nothing that is installed differs from ${base}`,
		);
		process.exit(0);
	}
	console.log(
		`nix-node-modules-check: rebuilding (${touched.join(", ") || "--always"})`,
	);
	const run = (extra: string[]) =>
		Bun.spawnSync(
			["nix", "build", ".#mfw.nodeModules", "--no-link", "-L", ...extra],
			{ cwd: root, stdout: "inherit", stderr: "inherit" },
		).exitCode;
	// `--rebuild` compares with an output that is there: make one first.
	process.exit(run([]) || run(["--rebuild"]));
}
