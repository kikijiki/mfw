import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { runs } from "@mfw/db/schema";
import { failedTasks } from "../src/lead/plan-source.ts";

const open: { dir: string; handle: ProjectDbHandle }[] = [];
afterEach(async () => {
	for (const { dir, handle } of open.splice(0)) {
		handle.close();
		await rm(dir, { recursive: true, force: true });
	}
});

const row = (id: string, taskId: string, state: string, at: number) => ({
	id,
	kind: "task" as const,
	taskId,
	label: id,
	model: "m",
	cwd: "/w",
	state: state as "failed",
	activity: null,
	startedAt: new Date(at),
	relation: "fresh" as const,
});

test("the cap is on tasks, not on failed rows: one noisy task cannot push the others out", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mfw-failed-"));
	const handle = await openProjectDb(dir);
	open.push({ dir, handle });
	const rows = [row("old-1", "T-quiet", "failed", 1_000)];
	for (let i = 0; i < 350; i++)
		rows.push(row(`noisy-${i}`, "T-noisy", "failed", 10_000 + i));
	// A task whose newest run succeeded is not failed, however many failures came before.
	rows.push(
		row("rec-0", "T-recovered", "failed", 500),
		row("rec-1", "T-recovered", "running", 2_000),
	);
	for (let i = 0; i < rows.length; i += 100)
		await handle.db.insert(runs).values(rows.slice(i, i + 100));
	const failed = await failedTasks(handle.db);
	expect([...failed].sort()).toEqual(["T-noisy", "T-quiet"]);
});

test("more failing tasks than the cap: the newest are kept, none is lost to another's repeats", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mfw-failed-"));
	const handle = await openProjectDb(dir);
	open.push({ dir, handle });
	const rows = [];
	for (let t = 0; t < 320; t++)
		rows.push(row(`r-${t}`, `T-${t}`, "failed", 1_000 + t));
	for (let i = 0; i < rows.length; i += 100)
		await handle.db.insert(runs).values(rows.slice(i, i + 100));
	const failed = await failedTasks(handle.db);
	expect(failed.size).toBe(300);
	expect(failed.has("T-319")).toBe(true);
	expect(failed.has("T-0")).toBe(false);
});
