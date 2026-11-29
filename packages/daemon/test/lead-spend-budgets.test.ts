import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { recordSpend } from "@mfw/db/spend";
import { BudgetService } from "../src/budgets.ts";
import { countedUsd, fullestUsdBudget } from "../src/lead/spend.ts";
import { collectSpend, type SpendSource } from "../src/lead/spend-source.ts";
import type { ProviderHoldStore } from "../src/provider-holds.ts";
import type { BudgetWindows } from "../src/resources/budget-windows.ts";
import { openTestBudgetStores, openTestHolds } from "./support/host-ledger.ts";

/**
 * The cap's meter, over the REAL budget service and a real ledger. On a real
 * daemon the writers for an agent or lead budget are `run_usage` and
 * `brain_usage` (what the agents' tools report), and they count: the meter
 * draws the very figure enforcement compares (`spend-count.ts`), reported spend
 * only up to each run's share (half of a shared limit by default). Every figure
 * here is written from what the fixture put in.
 */

const NOW = Date.UTC(2026, 5, 17, 12);
let home: string;
let handle: ProjectDbHandle;
let windows: BudgetWindows;
let store: ProviderHoldStore;

beforeEach(async () => {
	home = mkdtempSync(join(tmpdir(), "mfw-spend-budgets-"));
	handle = await openProjectDb(join(home, "db"));
	({ windows } = await openTestBudgetStores(home));
	store = await openTestHolds(home);
});
afterEach(() => {
	handle.close();
	rmSync(home, { recursive: true, force: true });
});

const service = () =>
	new BudgetService({
		handle,
		bus: { publish: () => {} },
		log: { warn: () => {}, info: () => {} },
		mfwHome: home,
		project: "a",
		ref: "a",
		stored: {
			agents: {
				"claude-cli": { window: "day", limitUsd: 50 },
				"codex-cli": { window: "day", limitUsd: 20 },
			},
			resources: { "runpod:x": { window: "day", limitUsd: 10 } },
			brain: { window: "day", limitUsd: 5 },
		},
		holds: store,
		windows,
		registry: { list: async () => [] },
		stopRun: async () => {},
		holdRun: async () => {},
		ledgers: () => [{ handle, ref: "a" }],
		now: () => NOW,
		minIntervalMs: 0,
	} as never);

async function put(
	kind: "agent" | "brain" | "resource",
	accountKey: string,
	source: "run_usage" | "brain_usage" | "runpod_billing",
	usd: number,
	n = Math.random(),
) {
	await recordSpend(handle.db, {
		kind,
		accountKey,
		source,
		runId: source === "runpod_billing" ? null : `r-${n}`,
		usd,
		ts: new Date(NOW - 60_000),
	});
}

async function view() {
	const budgets = service();
	const src: SpendSource = {
		name: "a",
		handle: { db: handle.db },
		tasks: { titles: () => new Map() },
		registry: { list: async () => [] },
		budgets: { list: () => budgets.list() },
	};
	return collectSpend([src], "project", {
		now: NOW,
		tz: { tzOffsetMinutes: 0 },
		days: 1,
	});
}

const byId = (v: Awaited<ReturnType<typeof view>>, id: string) =>
	v.budgets.find((b) => b.id === id);

describe("the cap counts what the host measured AND what the agents' tools reported", () => {
	test("the exact failing case: $45 reported against a $50 cap reads 90 percent, not 0", async () => {
		await put("agent", "claude-cli", "run_usage", 23);
		await put("agent", "claude-cli", "run_usage", 22);
		const b = byId(await view(), "agent:claude-cli");
		expect(b).toMatchObject({
			usedUsd: 45,
			hostUsd: 0,
			reportedUsd: 45,
			beyondUsd: 0,
			limitUsd: 50,
		});
		expect(b?.fraction).toBeCloseTo(0.9, 9);
		// And it is the figure enforcement reads.
		expect(
			(await service().list()).find((x) => x.key === "claude-cli")?.used,
		).toBe(45);
	});

	test("one run alone fills at most its share, and the rest is named", async () => {
		await put("agent", "claude-cli", "run_usage", 45);
		expect(byId(await view(), "agent:claude-cli")).toMatchObject({
			usedUsd: 25,
			beyondUsd: 20,
		});
	});

	test("$50 reported by two runs against a $50 cap is a full cap", async () => {
		await put("agent", "claude-cli", "run_usage", 25);
		await put("agent", "claude-cli", "run_usage", 25);
		const b = byId(await view(), "agent:claude-cli");
		expect(b?.fraction).toBe(1);
		expect(b?.usedUsd).toBe(50);
	});

	test("only host-measured rows: the host part is the whole of it", async () => {
		await put("resource", "runpod:x", "runpod_billing", 7);
		const b = byId(await view(), "resource:runpod:x");
		expect(b).toMatchObject({ usedUsd: 7, hostUsd: 7, reportedUsd: 0 });
		expect(b?.fraction).toBeCloseTo(0.7, 9);
	});

	test("mixed: both parts are counted, each named", async () => {
		await put("resource", "runpod:x", "runpod_billing", 6);
		await put("resource", "runpod:x", "run_usage", 3);
		const b = byId(await view(), "resource:runpod:x");
		expect(b).toMatchObject({ usedUsd: 9, hostUsd: 6, reportedUsd: 3 });
		expect(b?.fraction).toBeCloseTo(0.9, 9);
	});

	test("a project's own lead budget counts the lead's reported usage in full", async () => {
		await put("brain", "claude-cli", "brain_usage", 4);
		const b = byId(await view(), "brain");
		expect(b).toMatchObject({ usedUsd: 4, hostUsd: 0, reportedUsd: 4 });
		expect(b?.fraction).toBeCloseTo(0.8, 9);
	});

	test("a per-provider budget counts that provider's rows and no other's", async () => {
		await put("agent", "claude-cli", "run_usage", 25);
		await put("agent", "codex-cli", "run_usage", 5);
		const v = await view();
		expect(byId(v, "agent:claude-cli")?.usedUsd).toBe(25);
		expect(byId(v, "agent:codex-cli")?.usedUsd).toBe(5);
		expect(byId(v, "agent:codex-cli")?.fraction).toBeCloseTo(0.25, 9);
	});

	test("the fullest budget is picked by the total, so 90 percent reported beats 70 percent host-measured", async () => {
		await put("agent", "claude-cli", "run_usage", 23);
		await put("agent", "claude-cli", "run_usage", 22);
		await put("resource", "runpod:x", "runpod_billing", 7);
		expect((await view()).budget?.id).toBe("agent:claude-cli");
	});
});

describe("countedUsd and the shared pick", () => {
	test("the total is what enforcement counted; the parts only name it", () => {
		expect(
			countedUsd({
				used: 5,
				limit: 10,
				measured: 2,
				running: 1,
				beyond: 7,
				reportedTotal: 10,
			}),
		).toEqual({
			reportedTotalUsd: 10,
			hostUsd: 2,
			reportedUsd: 2,
			runningUsd: 1,
			beyondUsd: 7,
			totalUsd: 5,
			fraction: 0.5,
		});
		expect(countedUsd({ used: 0, limit: 10 }).totalUsd).toBe(0);
		expect(countedUsd({ used: 5, limit: 0 }).fraction).toBe(0);
		// garbage never goes negative or NaN
		expect(
			countedUsd({ used: Number.NaN, limit: 10, measured: -4 }),
		).toMatchObject({ totalUsd: 0, hostUsd: 0, reportedUsd: 0, fraction: 0 });
	});

	test("fullestUsdBudget ignores token budgets and picks by the total fraction", () => {
		const pick = fullestUsdBudget([
			{ unit: "tokens", used: 18, limit: 10 },
			{ unit: "usd", used: 7, limit: 10 },
			{ unit: "usd", used: 45, limit: 50 },
		]);
		expect(pick?.totalUsd).toBe(45);
	});
});
