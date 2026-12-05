import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { spendLedger } from "@mfw/db/schema";
import { recordSpend, spendTotals } from "@mfw/db/spend";
import {
	DAY_MS,
	localDays,
	PROJECTION_MIN_DAYS,
	type SpendView,
	spendViewSchema,
	type TzInput,
} from "../src/lead/spend.ts";
import { collectSpend, type SpendSource } from "../src/lead/spend-source.ts";
import { HAS_INVISIBLE, HOSTILE } from "./support/hostile.ts";

/**
 * `lead.spend`, over a real ledger. Every expectation about which day a row
 * lands in is worked out here with plain `Date` arithmetic, never by calling
 * the code under test.
 */

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
	for (const c of cleanups.reverse()) await c();
});

async function ledger(): Promise<ProjectDbHandle> {
	const dir = await mkdtemp(join(tmpdir(), "mfw-lead-spend-"));
	const h = await openProjectDb(dir);
	cleanups.push(async () => {
		h.close();
		await rm(dir, { recursive: true, force: true });
	});
	return h;
}

interface FakeOpts {
	name?: string;
	runs?: { id: string; taskId: string | null; label: string; cost: number }[];
	budgets?: {
		id: string;
		scope?: string;
		unit?: string;
		window?: string;
		limit: number;
		used: number;
		fraction?: number;
	}[];
	titles?: Record<string, string>;
}

function source(h: ProjectDbHandle, o: FakeOpts = {}): SpendSource {
	return {
		name: o.name ?? "demo",
		handle: { db: h.db },
		tasks: {
			titles: (ids) => {
				const m = new Map<string, string>();
				for (const id of ids)
					if (o.titles && id in o.titles) m.set(id, o.titles[id] as string);
				return m;
			},
		},
		registry: {
			list: async () =>
				(o.runs ?? []).map((r) => ({
					id: r.id,
					kind: "task",
					taskId: r.taskId,
					label: r.label,
					usageLive: { costUsd: r.cost },
				})),
		},
		budgets: {
			list: async () =>
				(o.budgets ?? []).map((b) => ({
					id: b.id,
					scope: b.scope ?? "project",
					unit: b.unit ?? "usd",
					window: b.window ?? "week",
					limit: b.limit,
					used: b.used,
					fraction: b.fraction ?? b.used / b.limit,
					windowStart: Date.UTC(2026, 5, 15),
					windowResetsAt: Date.UTC(2026, 5, 22),
				})),
		},
	};
}

const NOW = Date.UTC(2026, 5, 17, 12, 0, 0); // Wed 17 June 2026, 12:00 UTC

async function put(
	h: ProjectDbHandle,
	ts: number,
	usd: number | null,
	extra: Partial<Parameters<typeof recordSpend>[1]> = {},
) {
	await recordSpend(h.db, {
		kind: "agent",
		accountKey: "claude-cli",
		source: "run_usage",
		runId: `r-${ts}-${Math.random().toString(36).slice(2)}`,
		usd,
		ts: new Date(ts),
		...extra,
	});
}

const isoDay = (ts: number, offsetMin: number) =>
	new Date(ts + offsetMin * 60_000).toISOString().slice(0, 10);

describe("the owner's local day", () => {
	for (const offset of [-600, 0, 540]) {
		test(`rows land in the day the owner's clock says at offset ${offset}`, async () => {
			const h = await ledger();
			const tz: TzInput = { tzOffsetMinutes: offset };
			// One row every 3 hours for the last 4 days, amounts all different.
			const expected = new Map<string, number>();
			let n = 0;
			for (let t = NOW - 4 * DAY_MS; t <= NOW; t += 3 * 3_600_000) {
				const usd = 0.01 * ++n;
				await put(h, t, usd);
				const d = isoDay(t, offset);
				expected.set(d, (expected.get(d) ?? 0) + usd);
			}
			const v = await collectSpend([source(h)], "project", {
				now: NOW,
				tz,
				days: 3,
			});
			expect(v.days).toHaveLength(3);
			// The last day is today on the owner's clock.
			expect(v.days[2]?.date).toBe(isoDay(NOW, offset));
			for (const d of v.days) {
				expect(d.bookedUsd).toBeCloseTo(expected.get(d.date) ?? 0, 6);
				expect(d.endMs - d.startMs).toBe(DAY_MS);
				// Each day starts at the owner's midnight.
				expect(isoDay(d.startMs, offset)).toBe(d.date);
				expect(new Date(d.startMs + offset * 60_000).getUTCHours()).toBe(0);
			}
			// Rows older than the window are in no bar and no total.
			const inWindow = v.days.reduce((s, d) => s + d.bookedUsd, 0);
			expect(v.totals.bookedUsd).toBeCloseTo(inWindow, 6);
			const all = await spendTotals(h.db, { since: new Date(0) });
			expect(all.usd).toBeGreaterThan(v.totals.bookedUsd);
		});
	}

	test("the same instant is a different day at -600, 0 and +540", async () => {
		const h = await ledger();
		// 2026-06-17T05:00Z: 15:00 on the 17th at +540... and 19:00 on the 16th at -600.
		await put(h, Date.UTC(2026, 5, 17, 5), 2);
		const at = async (offset: number) =>
			(
				await collectSpend([source(h)], "project", {
					now: NOW,
					tz: { tzOffsetMinutes: offset },
					days: 2,
				})
			).days.find((d) => d.bookedUsd === 2)?.date;
		expect(await at(-600)).toBe("2026-06-16");
		expect(await at(0)).toBe("2026-06-17");
		expect(await at(540)).toBe("2026-06-17");
		// And one at 23:30Z is the next day in Tokyo.
		await put(h, Date.UTC(2026, 5, 16, 23, 30), 3);
		const tokyo = await collectSpend([source(h)], "project", {
			now: NOW,
			tz: { tzOffsetMinutes: 540 },
			days: 2,
		});
		// 23:30Z on the 16th is 08:30 on the 17th in Tokyo: both rows are the 17th there.
		expect(tokyo.days.find((d) => d.date === "2026-06-17")?.bookedUsd).toBe(5);
		expect(tokyo.days.find((d) => d.date === "2026-06-16")?.bookedUsd).toBe(0);
	});

	test("a spring-forward day is 23 hours and a fall-back day 25", async () => {
		// Clocks go 01:00 -> 02:00 UTC+0 -> UTC+1 at 01:00Z on 29 March 2026.
		const spring: TzInput = {
			tzOffsetMinutes: 60,
			before: { untilMs: Date.UTC(2026, 2, 29, 1), tzOffsetMinutes: 0 },
		};
		const springNow = Date.UTC(2026, 2, 31, 12);
		const sd = localDays(springNow, 5, spring);
		expect(sd.map((d) => d.date)).toEqual([
			"2026-03-27",
			"2026-03-28",
			"2026-03-29",
			"2026-03-30",
			"2026-03-31",
		]);
		expect(sd.map((d) => (d.endMs - d.startMs) / 3_600_000)).toEqual([
			24, 24, 23, 24, 24,
		]);
		// Clocks go 02:00 -> 01:00 UTC+1 -> UTC+0 at 01:00Z on 25 October 2026.
		const fall: TzInput = {
			tzOffsetMinutes: 0,
			before: { untilMs: Date.UTC(2026, 9, 25, 1), tzOffsetMinutes: 60 },
		};
		const fd = localDays(Date.UTC(2026, 9, 26, 12), 3, fall);
		expect(fd.map((d) => (d.endMs - d.startMs) / 3_600_000)).toEqual([
			24, 25, 24,
		]);

		// Rows either side of the changes land in the day the owner's wall clock shows.
		const h = await ledger();
		const rows: [number, string][] = [
			[Date.UTC(2026, 2, 29, 0, 30), "2026-03-29"], // 00:30 local
			[Date.UTC(2026, 2, 29, 22, 59), "2026-03-29"], // 23:59 local (UTC+1)
			[Date.UTC(2026, 2, 29, 23, 0), "2026-03-30"], // 00:00 local
		];
		for (const [t] of rows) await put(h, t, 1);
		const sv = await collectSpend([source(h)], "project", {
			now: springNow,
			tz: spring,
			days: 5,
		});
		expect(sv.days.find((d) => d.date === "2026-03-29")?.bookedUsd).toBe(2);
		expect(sv.days.find((d) => d.date === "2026-03-30")?.bookedUsd).toBe(1);

		const h2 = await ledger();
		const fallRows: [number, string][] = [
			[Date.UTC(2026, 9, 24, 23, 30), "2026-10-25"], // 00:30 local (UTC+1)
			[Date.UTC(2026, 9, 25, 0, 30), "2026-10-25"], // 01:30 local, the first time
			[Date.UTC(2026, 9, 25, 1, 30), "2026-10-25"], // 01:30 local, the second time
			[Date.UTC(2026, 9, 25, 23, 30), "2026-10-25"], // 23:30 local (UTC+0)
			[Date.UTC(2026, 9, 26, 0, 0), "2026-10-26"],
		];
		for (const [t] of fallRows) await put(h2, t, 1);
		const fv = await collectSpend([source(h2)], "project", {
			now: Date.UTC(2026, 9, 26, 12),
			tz: fall,
			days: 3,
		});
		expect(fv.days.find((d) => d.date === "2026-10-25")?.bookedUsd).toBe(4);
		expect(fv.days.find((d) => d.date === "2026-10-26")?.bookedUsd).toBe(1);
	});
});

describe("honest empty states", () => {
	test("a project with no ledger rows and no budget gives zero days, no projection, no budget", async () => {
		const h = await ledger();
		const v = await collectSpend([source(h)], "project", {
			now: NOW,
			tz: { tzOffsetMinutes: 0 },
			days: 7,
		});
		expect(spendViewSchema.safeParse(v).success).toBe(true);
		expect(v.days).toHaveLength(7);
		expect(v.days.every((d) => d.bookedUsd === 0 && d.rows === 0)).toBe(true);
		expect(v.totals).toEqual({
			bookedUsd: 0,
			hostUsd: 0,
			rows: 0,
			unpricedRows: 0,
			todayBookedUsd: 0,
		});
		expect(v.budget).toBeNull();
		expect(v.budgets).toEqual([]);
		expect(v.projection).toBeNull();
		expect(v.byAgent.items).toEqual([]);
		expect(v.byTask.items).toEqual([]);
		expect(v.running.usd).toBe(0);
	});

	test("a budget with no ledger rows is a budget at zero, not a missing one", async () => {
		const h = await ledger();
		const v = await collectSpend(
			[
				source(h, {
					budgets: [{ id: "agent:claude-cli", limit: 40, used: 0 }],
				}),
			],
			"project",
			{ now: NOW, tz: { tzOffsetMinutes: 0 }, days: 7 },
		);
		expect(v.budget?.limitUsd).toBe(40);
		expect(v.budget?.usedUsd).toBe(0);
		expect(v.budget?.fraction).toBe(0);
	});

	test("rows with tokens and no dollars are counted apart, not as zero spend", async () => {
		const h = await ledger();
		await put(h, NOW - 3_600_000, null, { tokensIn: 100, tokensOut: 20 });
		await put(h, NOW - 3_000_000, 1.5);
		const v = await collectSpend([source(h)], "project", {
			now: NOW,
			tz: { tzOffsetMinutes: 0 },
			days: 1,
		});
		expect(v.totals.rows).toBe(2);
		expect(v.totals.unpricedRows).toBe(1);
		expect(v.totals.bookedUsd).toBe(1.5);
	});

	test("non-dollar budgets are never drawn", async () => {
		const h = await ledger();
		const v = await collectSpend(
			[
				source(h, {
					budgets: [
						{ id: "agent:codex", unit: "tokens", limit: 1000, used: 900 },
						{ id: "resource:host", unit: "slot_hours", limit: 10, used: 9 },
					],
				}),
			],
			"project",
			{ now: NOW, tz: { tzOffsetMinutes: 0 }, days: 7 },
		);
		expect(v.budget).toBeNull();
		expect(v.budgets).toEqual([]);
	});
});

describe("booked and still running are two numbers", () => {
	test("a live run's figure never enters a booked total, a day or a card's booked amount", async () => {
		const h = await ledger();
		await put(h, NOW - 3_600_000, 2, { taskId: "T-1" });
		const v = await collectSpend(
			[
				source(h, {
					runs: [
						{ id: "run-a", taskId: "T-1", label: "worker a", cost: 0.75 },
						{ id: "run-b", taskId: null, label: "worker b", cost: 0.25 },
					],
					titles: { "T-1": "Retry queue" },
				}),
			],
			"project",
			{ now: NOW, tz: { tzOffsetMinutes: 0 }, days: 1 },
		);
		expect(v.totals.bookedUsd).toBe(2);
		expect(v.days[0]?.bookedUsd).toBe(2);
		expect(v.totals.todayBookedUsd).toBe(2);
		expect(v.running.usd).toBe(1);
		expect(v.running.runs).toBe(2);
		expect(v.byTask.items[0]).toMatchObject({
			taskId: "T-1",
			usd: 2,
			runningUsd: 0.75,
			title: "Retry queue",
		});
		expect(v.claims).toEqual({
			hostMeasured: "host-observed",
			ledgerReported: "agent-reported",
			running: "agent-reported",
			projection: "inference",
		});
	});

	test("a card that only has a live run is listed with nothing booked", async () => {
		const h = await ledger();
		const v = await collectSpend(
			[
				source(h, {
					runs: [{ id: "run-a", taskId: "T-9", label: "w", cost: 0.5 }],
				}),
			],
			"project",
			{ now: NOW, tz: { tzOffsetMinutes: 0 }, days: 1 },
		);
		expect(v.byTask.items).toHaveLength(1);
		expect(v.byTask.items[0]).toMatchObject({ usd: 0, runningUsd: 0.5 });
	});

	test("hostUsd is the part the host measured, not an agent's own figure", async () => {
		const h = await ledger();
		await put(h, NOW - 3_600_000, 3); // an agent's figure
		await put(h, NOW - 3_500_000, 5, {
			kind: "resource",
			accountKey: "runpod:main",
			source: "runpod_billing",
			runId: null,
		});
		const v = await collectSpend([source(h)], "project", {
			now: NOW,
			tz: { tzOffsetMinutes: 0 },
			days: 1,
		});
		expect(v.totals.bookedUsd).toBe(8);
		expect(v.totals.hostUsd).toBe(5);
		expect(v.days[0]).toMatchObject({
			agentUsd: 3,
			resourceUsd: 5,
			hostUsd: 5,
		});
		const rp = v.byAgent.items.find((i) => i.kind === "resource");
		expect(rp).toMatchObject({ name: "RunPod", usd: 5, hostUsd: 5 });
	});
});

describe("rollups", () => {
	test("top N and 'others' add up to the total", async () => {
		const h = await ledger();
		for (let i = 1; i <= 12; i++) {
			await put(h, NOW - i * 60_000, i, {
				taskId: `T-${i}`,
				accountKey: `claude-cli@ep${i}`,
			});
		}
		const v = await collectSpend([source(h)], "project", {
			now: NOW,
			tz: { tzOffsetMinutes: 0 },
			days: 1,
			top: 5,
		});
		expect(v.byTask.items.map((i) => i.taskId)).toEqual([
			"T-12",
			"T-11",
			"T-10",
			"T-9",
			"T-8",
		]);
		expect(v.byTask.othersCount).toBe(7);
		const taskSum =
			v.byTask.items.reduce((s, i) => s + i.usd, 0) + v.byTask.othersUsd;
		expect(taskSum).toBeCloseTo(78, 6);
		expect(v.byAgent.items).toHaveLength(5);
		expect(v.byAgent.othersCount).toBe(7);
		expect(
			v.byAgent.items.reduce((s, i) => s + i.usd, 0) + v.byAgent.othersUsd,
		).toBeCloseTo(78, 6);
		// Known tools carry the host's own name; the ep suffix is data.
		expect(v.byAgent.items[0]?.name).toBe("Claude");
	});

	test("what no card owns is untagged", async () => {
		const h = await ledger();
		await put(h, NOW - 60_000, 4, { taskId: "T-1" });
		await put(h, NOW - 50_000, 1.5, {
			kind: "brain",
			source: "brain_usage",
			accountKey: "claude-cli",
		});
		const v = await collectSpend([source(h)], "project", {
			now: NOW,
			tz: { tzOffsetMinutes: 0 },
			days: 1,
		});
		expect(v.byTask.untaggedUsd).toBe(1.5);
		expect(v.days[0]?.brainUsd).toBe(1.5);
	});
});

describe("budgets", () => {
	test("the fullest dollar budget is the one the plan's meter picks", async () => {
		const h = await ledger();
		const v = await collectSpend(
			[
				source(h, {
					budgets: [
						{ id: "agent:a", limit: 100, used: 10 },
						{ id: "agent:b", limit: 40, used: 31.4 },
						{ id: "agent:t", unit: "tokens", limit: 10, used: 10 },
					],
				}),
			],
			"project",
			{ now: NOW, tz: { tzOffsetMinutes: 0 }, days: 7 },
		);
		expect(v.budget?.id).toBe("agent:b");
		expect(v.budget?.fraction).toBeCloseTo(0.785, 3);
		expect(v.budgets.map((b) => b.id)).toEqual(["agent:b", "agent:a"]);
	});

	test("over the cap is a fraction above one, plainly", async () => {
		const h = await ledger();
		const v = await collectSpend(
			[source(h, { budgets: [{ id: "agent:a", limit: 10, used: 12.5 }] })],
			"project",
			{ now: NOW, tz: { tzOffsetMinutes: 0 }, days: 7 },
		);
		expect(v.budget?.fraction).toBe(1.25);
	});
});

describe("the projection is inference, and only with enough days", () => {
	const week = [{ id: "agent:a", limit: 100, used: 30 }];
	test(`absent under ${PROJECTION_MIN_DAYS} days with rows`, async () => {
		const h = await ledger();
		await put(h, NOW - 2 * DAY_MS, 5);
		await put(h, NOW - 1 * DAY_MS, 5);
		const v = await collectSpend([source(h, { budgets: week })], "project", {
			now: NOW,
			tz: { tzOffsetMinutes: 0 },
			days: 7,
		});
		expect(v.projection).toBeNull();
	});

	test("three days of rows give simple arithmetic to the budget's reset", async () => {
		const h = await ledger();
		for (const back of [2, 1, 0])
			await put(h, NOW - back * DAY_MS - 3600_000, 6);
		const v = await collectSpend([source(h, { budgets: week })], "project", {
			now: NOW,
			tz: { tzOffsetMinutes: 0 },
			days: 7,
		});
		const p = v.projection;
		expect(p?.claim).toBe("inference");
		expect(p?.kind).toBe("to_reset");
		expect(p?.daysOfData).toBe(3);
		// 18 over the 3 days since the first row: 6 a day. The week resets 22 June 00:00Z: 4.5 days left.
		expect(p?.perDayUsd).toBe(6);
		expect(p?.horizonDays).toBe(4.5);
		expect(p?.projectedUsd).toBeCloseTo(30 + 6 * 4.5, 6);
		expect(p?.resetsAt).toBe(Date.UTC(2026, 5, 22));
	});

	test("with no budget it looks a plain seven days ahead", async () => {
		const h = await ledger();
		for (const back of [3, 2, 1, 0])
			await put(h, NOW - back * DAY_MS - 3600_000, 2);
		const v = await collectSpend([source(h)], "project", {
			now: NOW,
			tz: { tzOffsetMinutes: 0 },
			days: 7,
		});
		expect(v.projection).toMatchObject({
			kind: "next_week",
			horizonDays: 7,
			perDayUsd: 2,
			projectedUsd: 14,
			resetsAt: null,
		});
	});
});

describe("the room", () => {
	test("sums the desks it is given, each desk's own ledger, and counts a machine budget once", async () => {
		const a = await ledger();
		const b = await ledger();
		await put(a, NOW - 60_000, 3, { taskId: "T-1" });
		await put(b, NOW - 60_000, 4, { taskId: "T-1" }); // same card id on another desk
		const machine = {
			id: "agent:claude-cli",
			scope: "machine",
			limit: 100,
			used: 7,
		};
		const v = await collectSpend(
			[
				source(a, {
					name: "harbor",
					budgets: [machine],
					titles: { "T-1": "A" },
				}),
				source(b, {
					name: "orders",
					budgets: [machine],
					titles: { "T-1": "B" },
				}),
			],
			"room",
			{ now: NOW, tz: { tzOffsetMinutes: 0 }, days: 1 },
		);
		expect(v.scope).toBe("room");
		expect(v.totals.bookedUsd).toBe(7);
		expect(v.budgets).toHaveLength(1);
		expect(v.budgets[0]?.project).toBeNull();
		// Same card id, two desks: two rows, each with its own title.
		expect(v.byTask.items.map((i) => [i.project, i.title, i.usd])).toEqual([
			["orders", "B", 4],
			["harbor", "A", 3],
		]);
		expect(v.byProject?.map((p) => [p.project, p.usd])).toEqual([
			["orders", 4],
			["harbor", 3],
		]);
	});

	test("a desk with its own budget keeps it, named", async () => {
		const a = await ledger();
		const v = await collectSpend(
			[
				source(a, {
					name: "harbor",
					budgets: [{ id: "brain", limit: 10, used: 2 }],
				}),
			],
			"room",
			{ now: NOW, tz: { tzOffsetMinutes: 0 }, days: 1 },
		);
		expect(v.budget?.project).toBe("harbor");
	});
});

describe("hostile labels", () => {
	test("a hostile provider key, card title and run label come out sanitised", async () => {
		for (const [name, text] of HOSTILE) {
			const h = await ledger();
			await put(h, NOW - 60_000, 1, { taskId: "T-1", accountKey: text });
			const v = await collectSpend(
				[
					source(h, {
						name: text,
						titles: { "T-1": text },
						runs: [{ id: "r", taskId: "T-1", label: text, cost: 1 }],
					}),
				],
				"room",
				{ now: NOW, tz: { tzOffsetMinutes: 0 }, days: 1 },
			);
			const strings = [
				v.byAgent.items[0]?.key ?? "",
				v.byTask.items[0]?.title ?? "",
				v.byTask.items[0]?.project ?? "",
				v.running.items[0]?.label ?? "",
				v.byProject?.[0]?.project ?? "",
			];
			for (const s of strings) {
				expect(HAS_INVISIBLE.test(s), `${name}: ${JSON.stringify(s)}`).toBe(
					false,
				);
				expect(/["“”]/.test(s), `${name}: quote in ${s}`).toBe(false);
				expect(Array.from(s).length).toBeLessThanOrEqual(100);
			}
		}
	});
});

describe("performance", () => {
	// Counted and compared, not timed against a clock: a busy machine runs the
	// whole of a read slower and says nothing about the reader.
	test("a 100,000-row ledger is read in two scans that return aggregates, not rows", async () => {
		const h = await ledger();
		const rows = 100_000;
		const base = NOW - 6 * DAY_MS;
		const batch: (typeof spendLedger.$inferInsert)[] = [];
		const flush = async () => {
			if (batch.length) await h.db.insert(spendLedger).values(batch.splice(0));
		};
		for (let i = 0; i < rows; i++) {
			batch.push({
				id: `id-${i}`,
				ts: new Date(base + Math.floor((i / rows) * 6.5 * DAY_MS)),
				kind: i % 9 === 0 ? "brain" : "agent",
				accountKey: `claude-cli@ep${i % 12}`,
				runId: `run-${i}`,
				taskId: `T-${i % 1300}`,
				usd: (i % 50) / 100,
				tokensIn: 10,
				tokensOut: 5,
				estimated: false,
				source: i % 9 === 0 ? "brain_usage" : "run_usage",
			});
			if (batch.length >= 1000) await flush();
		}
		await flush();
		const run = () =>
			collectSpend([source(h)], "project", {
				now: NOW,
				tz: { tzOffsetMinutes: 540 },
				days: 7,
			});

		// What one read asks the database, and how much comes back.
		const asked: { sql: string; rows: number }[] = [];
		const execute = h.client.execute.bind(h.client) as (
			statement: string | { sql: string; args: number[] },
		) => ReturnType<ProjectDbHandle["client"]["execute"]>;
		h.client.execute = (async (statement: Parameters<typeof execute>[0]) => {
			const result = await execute(statement);
			const sql = typeof statement === "string" ? statement : statement.sql;
			asked.push({ sql, rows: result.rows.length });
			return result;
		}) as ProjectDbHandle["client"]["execute"];
		let v: SpendView;
		try {
			v = await run();
		} finally {
			h.client.execute = execute as ProjectDbHandle["client"]["execute"];
		}
		expect(v.totals.rows).toBeGreaterThan(90_000);
		// Two reads of the ledger, whatever it holds: by day, source and account
		// (8 days x 2 sources x 12 accounts at most) and by card (1,300).
		expect(asked).toHaveLength(2);
		expect(asked[0]?.rows).toBeLessThanOrEqual(8 * 2 * 12);
		expect(asked[1]?.rows).toBe(1300);
		for (const { sql } of asked) {
			const plan = await execute({
				sql: `EXPLAIN QUERY PLAN ${sql}`,
				args: Array(sql.split("?").length - 1).fill(0),
			});
			// One pass over the ledger and the sort for its groups: no second
			// look at the table for each row or group of the first.
			expect(plan.rows.map((r) => r.detail)).toEqual([
				"SCAN spend_ledger",
				"USE TEMP B-TREE FOR GROUP BY",
			]);
		}

		// What the two scans and the work on their answers cost, against one
		// plain grouped scan of the same rows: this process's CPU time, the best
		// of nine of each in turn. About 3.5 as written.
		const cpu = async (work: () => Promise<unknown>) => {
			const before = process.cpuUsage();
			await work();
			const used = process.cpuUsage(before);
			return (used.user + used.system) / 1000;
		};
		const scan = () =>
			h.client.execute(
				"SELECT task_id, SUM(usd) FROM spend_ledger GROUP BY task_id",
			);
		await scan();
		let reader = Number.POSITIVE_INFINITY;
		let one = Number.POSITIVE_INFINITY;
		for (let i = 0; i < 9; i++) {
			reader = Math.min(reader, await cpu(run));
			one = Math.min(one, await cpu(scan));
		}
		console.log(
			`lead.spend over ${rows} rows: ${reader.toFixed(1)} ms of CPU, ${(reader / one).toFixed(1)} plain scans`,
		);
		expect(reader / one).toBeLessThan(5);
	}, 120_000);
});

beforeAll(() => {});
