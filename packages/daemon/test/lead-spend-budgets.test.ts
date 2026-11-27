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
 * daemon the only writers are `run_usage` and `brain_usage` (what the agents'
 * tools report): the host basis the enforcement counts (`used`) is 0 for an
 * agent or brain budget, so the meter must count `reported` as well or it can
 * never say "close to the cap". Every figure here is written from what the
 * fixture put in.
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
		ledgers: () => [handle],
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

async function view(running: { id: string; cost: number }[] = []) {
	const budgets = service();
	const src: SpendSource = {
		name: "a",
		handle: { db: handle.db },
		tasks: { titles: () => new Map() },
		registry: {
			list: async () =>
				running.map((r) => ({
					id: r.id,
					kind: "task",
					taskId: null,
					label: "w",
					usageLive: { costUsd: r.cost },
				})),
		},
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
		await put("agent", "claude-cli", "run_usage", 45);
		const v = await view();
		const b = byId(v, "agent:claude-cli");
		// the enforcement's own basis is blind to it (by design: forged usage must not stop the fleet)
		expect(
			(await service().list()).find((x) => x.key === "claude-cli")?.used,
		).toBe(0);
		expect(b).toMatchObject({
			usedUsd: 45,
			hostUsd: 0,
			reportedUsd: 45,
			limitUsd: 50,
		});
		expect(b?.fraction).toBeCloseTo(0.9, 9);
		expect(v.budget?.id).toBe("agent:claude-cli");
	});

	test("$50 reported against a $50 cap is a full cap", async () => {
		await put("agent", "claude-cli", "run_usage", 50);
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

	test("a brain budget counts the brain's own reported usage", async () => {
		await put("brain", "claude-cli", "brain_usage", 4);
		const b = byId(await view(), "brain");
		expect(b).toMatchObject({ usedUsd: 4, hostUsd: 0, reportedUsd: 4 });
		expect(b?.fraction).toBeCloseTo(0.8, 9);
	});

	test("a per-provider budget counts that provider's rows and no other's", async () => {
		await put("agent", "claude-cli", "run_usage", 45);
		await put("agent", "codex-cli", "run_usage", 5);
		const v = await view();
		expect(byId(v, "agent:claude-cli")?.usedUsd).toBe(45);
		expect(byId(v, "agent:codex-cli")?.usedUsd).toBe(5);
		expect(byId(v, "agent:codex-cli")?.fraction).toBeCloseTo(0.25, 9);
	});

	test("running-only: nothing booked, the cap's own figure stays 0 and running is told apart", async () => {
		const v = await view([{ id: "run-a", cost: 0.4 }]);
		const b = byId(v, "agent:claude-cli");
		expect(b?.usedUsd).toBe(0);
		expect(b?.fraction).toBe(0);
		expect(v.running.usd).toBe(0.4);
	});

	test("the fullest budget is picked by the total, so 90 percent reported beats 70 percent host-measured", async () => {
		await put("agent", "claude-cli", "run_usage", 45);
		await put("resource", "runpod:x", "runpod_billing", 7);
		expect((await view()).budget?.id).toBe("agent:claude-cli");
	});
});

describe("countedUsd and the shared pick", () => {
	test("host plus reported, never less than either, fraction on the total", () => {
		expect(countedUsd({ used: 2, limit: 10, reported: { value: 3 } })).toEqual({
			hostUsd: 2,
			reportedUsd: 3,
			totalUsd: 5,
			fraction: 0.5,
		});
		expect(countedUsd({ used: 0, limit: 10 }).totalUsd).toBe(0);
		expect(
			countedUsd({ used: 0, limit: 0, reported: { value: 5 } }).fraction,
		).toBe(0);
		// garbage never goes negative or NaN
		expect(
			countedUsd({ used: Number.NaN, limit: 10, reported: { value: -4 } }),
		).toMatchObject({ totalUsd: 0, fraction: 0 });
	});

	test("fullestUsdBudget ignores token budgets and picks by the total fraction", () => {
		const pick = fullestUsdBudget([
			{ unit: "tokens", used: 9, limit: 10, reported: { value: 9 } },
			{ unit: "usd", used: 7, limit: 10 },
			{ unit: "usd", used: 0, limit: 50, reported: { value: 45 } },
		]);
		expect(pick?.totalUsd).toBe(45);
	});
});
