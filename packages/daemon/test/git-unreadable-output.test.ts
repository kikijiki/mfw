import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitRaw } from "../src/git.ts";
import { HostGit } from "../src/host-git/runner.ts";

/**
 * The runner's contract, which holds for every caller, including one written
 * later: a listing, diff or object read that failed or was cut has no output to
 * read. A caller that never looks at the exit code gets a throw, not an empty
 * answer that reads as "nothing changed". It cannot stop a caller that checks
 * the exit code and then chooses an empty answer itself.
 */

let root: string;
/** A commit whose tree does not exist: it resolves, and nothing can diff it. */
let hollow: string;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "mfw-git-sealed-"));
	await git(["init", "-q", "-b", "main"], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "a.txt"), "a\n");
	// Past the runner's 4 MiB cap.
	await writeFile(join(root, "big.txt"), "x".repeat(5 * 1024 * 1024));
	await git(["add", "-A"], root);
	await git(["commit", "-q", "-m", "init"], root);
	const raw = [
		`tree ${"1".repeat(40)}`,
		"author t <t@t> 0 +0000",
		"committer t <t@t> 0 +0000",
		"",
		"hollow",
		"",
	].join("\n");
	const made = await gitRaw(
		["hash-object", "-t", "commit", "-w", "--literally", "--stdin"],
		root,
		{ input: raw },
	);
	hollow = made.stdout.trim();
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

const HOLLOW = "<hollow>";
const failing: string[][] = [
	["diff", "HEAD", HOLLOW],
	["diff", "--name-status", "-z", "HEAD", HOLLOW],
	["diff-tree", "-r", "-z", "--name-only", "HEAD", HOLLOW],
	["diff-index", "--cached", HOLLOW],
	["ls-tree", "-r", "-z", HOLLOW],
	["ls-files", "--no-such-option"],
	["log", "--oneline", "no-such-rev"],
	["rev-list", "no-such-rev"],
	["for-each-ref", "--no-such-option"],
	["status", "--no-such-option"],
	["show", "no-such-rev"],
	["cat-file", "blob", "no-such-rev"],
	["--no-pager", "-c", "core.quotepath=off", "diff", "HEAD", HOLLOW],
	["--literal-pathspecs", "diff", "HEAD", HOLLOW],
];

describe("git output that would read as nothing", () => {
	test.each(
		failing.map((args) => [args.join(" "), args] as const),
	)("a failed `git %s` has no stdout", async (_what, template) => {
		const args = template.map((a) => (a === HOLLOW ? hollow : a));
		for (const run of [git, gitRaw]) {
			const r = await run(args, root);
			expect(r.exitCode).not.toBe(0);
			// The exit code and stderr stay readable, so a caller can say why.
			expect(r.stderr.length).toBeGreaterThan(0);
			expect(() => r.stdout).toThrow("could not be read");
			// What a caller does when it never looks at the exit code.
			expect(() => r.stdout.split("\0").filter(Boolean)).toThrow(
				"could not be read",
			);
		}
	});

	const hostGit = () =>
		new HostGit({
			workspaceRoot: join(root, "..", "no-workspaces"),
			ownedRoots: [root],
		});

	test("the landing runner holds to the same: failed or cut, there is nothing to read", async () => {
		const host = hostGit();
		const opts = { cwd: root, repo: root };
		const bad = await host.run(["diff-tree", "-r", "-z", "HEAD", hollow], opts);
		expect(bad.exitCode).not.toBe(0);
		expect(bad.stderr.length).toBeGreaterThan(0);
		expect(() => bad.stdout).toThrow("could not be read");
		expect(() => bad.raw.stdout).toThrow("could not be read");
		const cut = await host.run(["cat-file", "-p", "HEAD:big.txt"], {
			...opts,
			maxOutputBytes: 1024,
		});
		expect(cut.raw.truncated).toBe(true);
		expect(() => cut.stdout).toThrow("was cut");
		expect(() => cut.raw.stdout).toThrow("was cut");
		// Its throwing forms keep their own error, with nothing printed.
		await expect(
			host.runOk(["cat-file", "-e", "1".repeat(40)], opts),
		).rejects.toThrow("git cat-file -e failed");
		const read = await host.run(["cat-file", "-p", "HEAD:a.txt"], opts);
		expect(read.stdout).toBe("a");
	});

	test("a cut listing has no stdout, whatever git exited with", async () => {
		for (const run of [git, gitRaw]) {
			const r = await run(["cat-file", "blob", "HEAD:big.txt"], root);
			expect(r.exitCode).toBe(0);
			expect(() => r.stdout).toThrow("was cut");
		}
	});

	test("a caller that asks for a cut answer gets it, and a failed one never", async () => {
		const cut = await gitRaw(["cat-file", "blob", "HEAD:big.txt"], root, {
			partial: true,
		});
		expect(cut.truncated).toBe(true);
		expect(cut.stdout.length).toBeGreaterThan(0);
		const bad = await gitRaw(["diff", "HEAD", hollow], root, { partial: true });
		expect(() => bad.stdout).toThrow("could not be read");
	});

	test("an answer that is really empty reads as empty", async () => {
		for (const args of [
			["diff", "HEAD", "HEAD"],
			["for-each-ref", "refs/none"],
			["log", "--oneline", "HEAD..HEAD"],
		]) {
			const r = await git(args, root);
			expect([r.exitCode, r.stdout]).toEqual([0, ""]);
		}
	});

	test("`diff --quiet` and `--exit-code` exit 1 to say there is a difference", async () => {
		await writeFile(join(root, "a.txt"), "changed\n");
		for (const flag of ["--quiet", "--exit-code"]) {
			const r = await git(["diff", flag, "--", "a.txt"], root);
			expect(r.exitCode).toBe(1);
			expect(() => r.stdout).not.toThrow();
		}
		await writeFile(join(root, "a.txt"), "a\n");
	});

	test("commands that answer with their exit code are left alone", async () => {
		const missing = await git(
			["rev-parse", "--verify", "-q", "refs/none"],
			root,
		);
		expect([missing.exitCode, missing.stdout]).toEqual([1, ""]);
		const ancestor = await git(
			["merge-base", "--is-ancestor", hollow, "HEAD"],
			root,
		);
		expect(ancestor.stdout).toBe("");
	});
});
