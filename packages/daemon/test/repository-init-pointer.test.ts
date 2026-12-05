/**
 * `git init` in a `.git` that is not a repository yet follows what is in it: a
 * `commondir` there has it write another folder's config. Everything is a
 * throwaway, and the only effect looked for is a scratch folder outside.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { git } from "../src/git.ts";

setDefaultTimeout(60_000);

afterEach(removeTemps);

const CANARY = "# canary\n";

/** A script run in `cwd`: plain git, none of mfw's settings. */
function sh(cwd: string, script: string): void {
	const r = Bun.spawnSync(["sh", "-c", `set -e\n${script}`], {
		cwd,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: "/nonexistent",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
	});
	if (r.exitCode !== 0) throw new Error(`${script}\n${r.stderr.toString()}`);
}

describe("git init in a .git that is not a repository yet", () => {
	/** A folder whose half `.git` holds a `commondir` naming another folder. */
	async function half(named: (out: string) => string) {
		const base = await temp("mfw-init-");
		const project = join(base, "project");
		const out = join(base, "outside");
		mkdirSync(join(project, ".git"), { recursive: true });
		mkdirSync(out);
		const canary = join(out, "config");
		writeFileSync(canary, CANARY);
		expect(await readFile(canary, "utf8")).toBe(CANARY);
		writeFileSync(join(project, ".git", "commondir"), `${named(out)}\n`);
		return { base, project, out, canary };
	}
	const reached = async (p: { out: string; canary: string }) =>
		readdirSync(p.out).length > 1 ||
		(await readFile(p.canary, "utf8")) !== CANARY;

	for (const [name, named, said] of [
		["plain", (out: string) => out, "commondir file"],
		["relative", () => "../../outside", "commondir file"],
		[
			"through /proc",
			(out: string) => `/proc/self/root${out}`,
			"/proc or /dev/fd",
		],
		[
			"through mfw's own folder",
			() => "/proc/self/cwd/../outside",
			"/proc or /dev/fd",
		],
		["to nothing yet", () => "../../later", "commondir file"],
	] as const) {
		test(`does not follow a commondir that leads out: ${name}`, async () => {
			if (name !== "to nothing yet") {
				const control = await half(named);
				// Fails in the end, having written outside already.
				sh(control.project, "git init -q >/dev/null 2>&1 || true");
				expect(await reached(control)).toBe(true);
			}
			const p = await half(named);
			const r = await git(["init", "-q"], p.project);
			expect(r.exitCode).toBe(128);
			expect(r.stderr).toContain(said);
			expect(await reached(p)).toBe(false);
			expect(existsSync(join(p.base, "later"))).toBe(false);
		});
	}

	test("runs where the commondir names itself", async () => {
		const p = await half(() => ".");
		const r = await git(["init", "-q"], p.project);
		expect([r.exitCode, r.stderr, await reached(p)]).toEqual([0, "", false]);
		expect(statSync(join(p.project, ".git", "HEAD")).isFile()).toBe(true);
	});
});
