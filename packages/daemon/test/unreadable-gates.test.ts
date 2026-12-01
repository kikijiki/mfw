import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoWithdrawal } from "../src/claims-approval-git.ts";
import type { Standing } from "../src/claims-approval-validity.ts";
import { checkGateRefusal } from "../src/containment/check-gate.ts";
import { git, gitOk, gitRaw } from "../src/git.ts";
import { HostGit } from "../src/host-git/runner.ts";
import { hostExecutedChange } from "../src/merge-gate.ts";
import {
	ChangeUnreadableError,
	changedEntries,
	readWhole,
} from "../src/run-change.ts";
import { changedFilesInRef } from "../src/scope-watchdog.ts";
import type { VerificationPlan } from "../src/tasks/types.ts";
import { verify } from "../src/verifier.ts";

/**
 * Gates that decide from the repository. For each: an answer git does not give,
 * or gives in part, never reads as "nothing changed", "nothing to check" or
 * "still as approved".
 */

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function repo() {
	const root = await mkdtemp(join(tmpdir(), "mfw-gates-"));
	dirs.push(root);
	await git(["init", "-q", "-b", "main"], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "base.txt"), "base\n");
	await git(["add", "-A"], root);
	await git(["commit", "-q", "-m", "init"], root);
	return { root, base: await gitOk(["rev-parse", "HEAD"], root) };
}

/** A commit over `base` whose tree lists more paths than a listing may carry. */
async function unlistable(root: string, base: string): Promise<string> {
	const blob = await gitOk(["rev-parse", `${base}:base.txt`], root);
	const long = "n".repeat(180);
	const entries = Array.from(
		{ length: 30_000 },
		(_, i) => `100644 blob ${blob}\t${long}-${i}\n`,
	).join("");
	const tree = await gitRaw(["mktree"], root, {
		input: entries,
		timeoutMs: 60_000,
	});
	return gitOk(
		["commit-tree", tree.stdout.trim(), "-p", base, "-m", "many"],
		root,
	);
}

describe("diff_against_base", () => {
	const check: VerificationPlan = {
		verifier: "deterministic",
		checks: [{ diff_against_base: true }],
	};

	test("with no recorded base it fails: nothing says anything changed", async () => {
		const { root, base } = await repo();
		const out = await verify(root, check, "", { candidateSha: base });
		expect(out.passed).toBe(false);
		expect(out.checks[0]?.detail).toContain("no base commit");
	});

	test("with a repository that does not answer it fails, and says why", async () => {
		const { root, base } = await repo();
		await writeFile(join(root, "base.txt"), "dirty\n");
		await git(["config", "core.pager", "cat"], root);
		const out = await verify(root, check, base);
		expect(out.passed).toBe(false);
		expect(out.checks[0]?.detail).toContain("could not be read");
	});
});

describe("the host-executed gate's listing", () => {
	test("a change too large to list is marked unlisted, never empty", async () => {
		const { root, base } = await repo();
		const many = await unlistable(root, base);
		const change = await hostExecutedChange(root, base, many);
		expect(change).not.toBeNull();
		expect(change?.unlisted).toBe(true);
	}, 60_000);

	test("a change with nothing protected, read in full, is null", async () => {
		const { root, base } = await repo();
		await writeFile(join(root, "other.txt"), "x\n");
		await git(["add", "-A"], root);
		await git(["commit", "-q", "-m", "other"], root);
		expect(await hostExecutedChange(root, base, "HEAD")).toBeNull();
	});
});

describe("an approval that still stands", () => {
	const standing = (commit: string): Standing =>
		({
			record: { commit, runId: "01GONE" },
			job: { branch: "mfw/01GONE" },
			landed: null,
		}) as unknown as Standing;

	test("is not confirmed when the work under it cannot be found", async () => {
		const { root, base } = await repo();
		// Neither the run's quarantine ref nor a branch resolves.
		expect(await repoWithdrawal(root, standing(base))).toBe("unchecked");
	});

	test("is not confirmed when the repository does not answer", async () => {
		const { root, base } = await repo();
		await git(["update-ref", "refs/mfw/quarantine/01GONE", base], root);
		expect(await repoWithdrawal(root, standing(base))).toBeNull();
		await git(["config", "core.pager", "cat"], root);
		expect(await repoWithdrawal(root, standing(base))).toBe("unchecked");
	});
});

// A checked-out `.gitmodules` may say `ignore = all`, and git then leaves a
// moved submodule out of every diff, the plumbing's too.
describe("a moved submodule that `.gitmodules` says to ignore", () => {
	const moved = async () => {
		const { root } = await repo();
		await writeFile(
			join(root, ".gitmodules"),
			'[submodule "lib"]\n\tpath = lib\n\turl = ./nowhere\n\tignore = all\n',
		);
		await git(["add", ".gitmodules"], root);
		const link = (c: string) =>
			git(
				["update-index", "--add", "--cacheinfo", `160000,${c.repeat(40)},lib`],
				root,
			);
		await link("1");
		await git(["commit", "-q", "-m", "with lib"], root);
		const base = await gitOk(["rev-parse", "HEAD"], root);
		await link("2");
		const tree = await gitOk(["write-tree"], root);
		const tip = await gitOk(
			["commit-tree", tree, "-p", base, "-m", "move lib"],
			root,
		);
		return { root, base, tip };
	};

	test.each([
		"diff --name-only",
		"diff-tree -r --name-only",
		"-c core.quotepath=true diff --name-only",
	])("is listed by the host's git: %s", async (head) => {
		const { root, base, tip } = await moved();
		const args = [...head.split(" "), base, tip];
		expect((await git(args, root)).stdout).toBe("lib");
		expect((await gitRaw(args, root)).stdout).toBe("lib\n");
	});

	test("is listed by the bounded runner", async () => {
		const { root, base, tip } = await moved();
		const host = new HostGit({
			workspaceRoot: join(root, "..", "no-workspaces"),
			ownedRoots: [root],
		});
		const out = await host.run(["diff-tree", "-r", "--name-only", base, tip], {
			cwd: root,
			repo: root,
		});
		expect(out.stdout).toBe("lib");
	});

	test("is in the review's files and the scope watchdog's", async () => {
		const { root, base, tip } = await moved();
		const files = await changedEntries(root, base, tip);
		expect(files.map((f) => f.newPath.text)).toEqual(["lib"]);
		await git(["update-ref", "refs/heads/moved", tip], root);
		expect(
			(await changedFilesInRef(root, base, "refs/heads/moved")).files,
		).toEqual(["lib"]);
	});
});

describe("the review's own reader", () => {
	test("a listing cut at its limit is refused, never returned in part", async () => {
		const { root, base } = await repo();
		const args = ["cat-file", "commit", base];
		expect(await readWhole(root, args)).toContain("init");
		await expect(
			readWhole(root, args, { maxOutputBytes: 16 }),
		).rejects.toBeInstanceOf(ChangeUnreadableError);
	});
});

describe("the check gate's base scripts", () => {
	test("a base script whose content is gone is unreadable, never absent", async () => {
		const { root } = await repo();
		const scripts = JSON.stringify({ scripts: { test: "true" } });
		await writeFile(join(root, "package.json"), scripts);
		await git(["add", "-A"], root);
		await git(["commit", "-q", "-m", "pkg"], root);
		const gate = { primaryRoot: root, baseRev: "HEAD" };
		// The tree still lists it: only its content cannot be had.
		const blob = await gitOk(["rev-parse", "HEAD:package.json"], root);
		await unlink(join(root, ".git/objects", blob.slice(0, 2), blob.slice(2)));
		const refused = await checkGateRefusal(
			root,
			"bun run test",
			undefined,
			gate,
		);
		expect(refused?.reason).toContain("cannot read");
	});

	test("a base file it cannot read refuses the check, never reads as absent", async () => {
		const { root } = await repo();
		const scripts = JSON.stringify({ scripts: { test: "true" } });
		await writeFile(join(root, "package.json"), scripts);
		await git(["add", "-A"], root);
		await git(["commit", "-q", "-m", "pkg"], root);
		const gate = { primaryRoot: root, baseRev: "HEAD" };
		expect(
			await checkGateRefusal(root, "bun run test", undefined, gate),
		).toBeNull();
		await git(["config", "core.pager", "cat"], root);
		const refused = await checkGateRefusal(
			root,
			"bun run test",
			undefined,
			gate,
		);
		expect(refused?.reason).toContain("cannot read");
	});
});
