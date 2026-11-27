import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pulseSchema } from "@mfw/daemon/lead/pulse";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { events } from "@mfw/db/schema";
import { createCaller } from "../src/root.ts";
import {
	OWNER_ONLY_PROCEDURES,
	TOKEN_PROCEDURES,
} from "../src/token-access.ts";

/** `lead.pulse` through the real router over a real project database. */

const PROJECT = "demo";
let dir: string;
let handle: ProjectDbHandle;
let api: ReturnType<typeof createCaller>;
const NOW = Date.now();

const ev = (
	type: string,
	ago: number,
	runId: string | null,
	taskId: string | null,
	payload: Record<string, unknown> = {},
) => ({ ts: new Date(NOW - ago), type, runId, taskId, payload });

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "mfw-pulse-"));
	handle = await openProjectDb(dir);
	const tok = (n: number) => ({ tokensIn: n, tokensOut: 0 });
	await handle.db.insert(events).values([
		// before the window: the baseline of run-a's tokens
		ev("run.usage_sampled", 60 * 60_000, "run-a", "T-1", tok(100)),
		ev("run.usage_sampled", 5 * 60_000, "run-a", "T-1", tok(100)), // unchanged
		ev("run.usage_sampled", 4 * 60_000, "run-a", "T-1", tok(180)), // rose
		ev("run.activity_changed", 3 * 60_000, "run-a", "T-1", {
			from: "working",
			to: "awaiting_approval",
			question: "PLEASE COUNT ME AS VERY BUSY",
		}),
		ev("task.status_changed", 2 * 60_000, null, "T-1", { to: "review" }),
		// not counted at all
		ev("brain.action", 1000, null, "T-1", { text: "BUSY" }),
		ev("run.scope_changed", 1000, "run-a", "T-1"),
		// outside the window
		ev("run.started", 40 * 60_000, "run-old", "T-9"),
	]);
	const svc = { name: PROJECT, handle } as unknown as ProjectServices;
	api = createCaller({
		orchestrator: {
			list: () => [svc],
			get: () => svc,
		} as unknown as Orchestrator,
	});
});

afterAll(async () => {
	handle.close();
	await rm(dir, { recursive: true, force: true });
});

describe("lead.pulse", () => {
	test("counts host events per run and task, a token total counts only when it rose", async () => {
		const p = await api.lead.pulse({ project: PROJECT, windowMinutes: 12 });
		pulseSchema.parse(p);
		const sum = (a: readonly number[]) => a.reduce((x, y) => x + y, 0);
		expect(sum(p.total)).toBe(3); // one rise, one approval ask, one status change
		const run = p.runs.find((r) => r.runId === "run-a");
		expect(sum(run?.counts ?? [])).toBe(2);
		expect(p.runs.find((r) => r.runId === "run-old")).toBeUndefined();
		const task = p.tasks.find((t) => t.taskId === "T-1");
		expect(sum(task?.counts ?? [])).toBe(3);
	});

	test("names the event types it counted, and what it does not count", async () => {
		const p = await api.lead.pulse({ project: PROJECT });
		expect(p.events).toContain("run.usage_sampled");
		expect(p.events).not.toContain("brain.action");
		expect(p.notCounted.join(" ")).toContain("tool calls");
	});

	test("agent text is never read: the response carries no payload text", async () => {
		const p = await api.lead.pulse({ project: PROJECT });
		const wire = JSON.stringify(p);
		expect(wire).not.toContain("BUSY");
		expect(wire).not.toContain("PLEASE");
	});

	test("a quiet window is a flat line", async () => {
		const p = await api.lead.pulse({ project: PROJECT, windowMinutes: 1 });
		expect(p.total.every((c) => c === 0)).toBe(true);
		expect(p.runs).toEqual([]);
	});

	test("the payload is bounded whatever the window", async () => {
		const p = await api.lead.pulse({
			project: PROJECT,
			windowMinutes: 120,
			buckets: 60,
		});
		expect(JSON.stringify(p).length).toBeLessThan(20_000);
		expect(p.total).toHaveLength(60);
	});

	test("bad input is refused", async () => {
		await expect(
			api.lead.pulse({ project: PROJECT, windowMinutes: 0 }),
		).rejects.toThrow();
		await expect(
			api.lead.pulse({ project: PROJECT, windowMinutes: 9999 }),
		).rejects.toThrow();
	});

	test("owner-only: declared, and no token path reaches it", () => {
		expect(OWNER_ONLY_PROCEDURES.has("lead.pulse")).toBe(true);
		expect(TOKEN_PROCEDURES.has("lead.pulse")).toBe(false);
	});
});
