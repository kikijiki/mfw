import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ulid } from "@mfw/db/ids";
import { git } from "../src/git.ts";
import { type BrainUnit, brainUnit } from "./support/brain-unit.ts";
import {
	agentWork,
	importResult,
	seedRun,
	useCheckClones,
} from "./support/check-clones.ts";

/**
 * The lead's reads of a finished run's change, on a real run clone. The host
 * runs no git there, so both reads take the imported commit in the project; one
 * that cannot be read says so, and never looks like a run that changed nothing.
 */

let unit: BrainUnit | undefined;
let drop: (() => Promise<void>) | undefined;
afterEach(async () => {
	await drop?.();
	drop = undefined;
	await unit?.cleanup();
	unit = undefined;
});

async function finished(
	before: (tree: string) => Promise<unknown> = async () => {},
	work: Record<string, string> = { "a.txt": "changed\n", "b.txt": "new\n" },
) {
	const u = await brainUnit();
	unit = u;
	await git(["init", "-q", "-b", "main"], u.root);
	await git(["config", "user.email", "t@t"], u.root);
	await git(["config", "user.name", "t"], u.root);
	await writeFile(join(u.root, ".git/info/exclude"), ".mfw/\nboard.yaml\n");
	await writeFile(join(u.root, "a.txt"), "base\n");
	await git(["add", "a.txt"], u.root);
	await git(["commit", "-q", "-m", "base"], u.root);
	drop = useCheckClones(u.root);
	const runId = ulid();
	const clone = await seedRun(u.root, runId);
	await before(clone.path);
	await agentWork(clone.path, work);
	const imported = await importResult(u.root, clone);
	if (!imported.sha) throw new Error(`not imported: ${imported.failure}`);
	await u.registry.create({
		id: runId,
		kind: "task",
		taskId: "MFW-1",
		label: "work",
		model: "sonnet",
		providerId: "claude-cli",
		cwd: clone.path,
		workspacePath: clone.path,
		branch: clone.branch,
		baseSha: clone.baseSha,
	});
	return { u, runId, ref: imported.ref, tip: imported.sha };
}

type Report = { diffStat: string | null; diffUnreadable: string | null };
type Diff = { commit: string; diff: string; truncated: boolean };

describe("the lead reads a finished run's change", () => {
	test("run_report and diff give the real change of a run clone", async () => {
		const { u, runId, tip } = await finished();
		const report = (await u.runtime.reads.read("run_report", {
			runId,
		})) as Report;
		expect(report.diffStat).toContain("a.txt");
		expect(report.diffStat).toContain("2 files changed");
		expect(report.diffUnreadable).toBeNull();
		const diff = (await u.runtime.reads.read("diff", { runId })) as Diff;
		expect(diff.commit).toBe(tip);
		expect(diff.diff).toContain("+changed");
		expect(diff.diff).toContain("+new");
		const one = (await u.runtime.reads.read("diff", {
			runId,
			path: "b.txt",
		})) as Diff;
		expect(one.diff).toContain("+new");
		expect(one.diff).not.toContain("+changed");
	});

	test("with no imported result both say so, and neither is empty", async () => {
		const { u, runId, ref } = await finished();
		await git(["update-ref", "-d", ref], u.root);
		const report = (await u.runtime.reads.read("run_report", {
			runId,
		})) as Report;
		expect(report.diffStat).toBeNull();
		expect(report.diffUnreadable).toContain("This is not an empty change");
		await expect(u.runtime.reads.read("diff", { runId })).rejects.toThrow(
			"This is not an empty change",
		);
	});

	// Read alone, the new name would look like a file written from nothing.
	test("the diff of a moved file's new name says where it came from", async () => {
		const { u, runId } = await finished((tree) => rm(join(tree, "a.txt")), {
			"moved.txt": "base\n",
		});
		const one = (await u.runtime.reads.read("diff", {
			runId,
			path: "moved.txt",
		})) as Diff;
		expect(one.diff).toContain("rename from a.txt");
		expect(one.diff).toContain("rename to moved.txt");
		const report = (await u.runtime.reads.read("run_report", {
			runId,
		})) as Report;
		expect(report.diffStat).toContain("a.txt => moved.txt");
	});

	test("a path that is a pathspec pattern is read as a name", async () => {
		const { u, runId } = await finished();
		const out = (await u.runtime.reads.read("diff", {
			runId,
			path: ":(glob)**",
		})) as Diff;
		expect(out.diff).toBe("");
	});
});
