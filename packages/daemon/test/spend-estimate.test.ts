/**
 * A spending cap filled by mfw's own estimates, where RunPod listed no price.
 * Nothing says it was measured: the estimate is a figure of its own, named as
 * mfw's with its reason, in the note, the figures, the refusals, the events and
 * what the lead is told. The note and the figures say what stretch of rental
 * time the estimate was charged for, as recorded at each charge, and no cause
 * mfw did not see. Real database, run registry, accrual, budget service and
 * notes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { events, runs } from "@mfw/db/schema";
import { recordSpend } from "@mfw/db/spend";
import { eq } from "drizzle-orm";
import { eventLine } from "../src/brain-runtime/digest.ts";
import { BudgetService, type BudgetServiceDeps } from "../src/budgets.ts";
import { type StoredBudgets, saveConfig } from "../src/config.ts";
import { buildHeadline } from "../src/headlines.ts";
import { InboxService } from "../src/inbox.ts";
import { collectSpend, type SpendSource } from "../src/lead/spend-source.ts";
import { silentLogger } from "../src/log.ts";
import type { LeaseCost } from "../src/spend-accrual.ts";
import { budgetReading } from "../src/spend-estimate.ts";
import { coverOfAll } from "../src/spend-rentals.ts";
import { type BrainUnit, brainUnit } from "./support/brain-unit.ts";
import { openTestBudgetStores } from "./support/host-ledger.ts";
import { ownerBudgets } from "./support/owner.ts";

const NOW = Date.UTC(2027, 0, 20, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CAP: StoredBudgets = {
	resources: { "runpod:main": { window: "day", limitUsd: 20 } },
};

let u: BrainUnit | undefined;
const extra: ProjectDbHandle[] = [];
afterEach(async () => {
	for (const h of extra.splice(0)) h.close();
	await u?.cleanup();
	u = undefined;
});

async function harness(
	options: { budgets?: StoredBudgets; ledgers?: () => ProjectDbHandle[] } = {},
) {
	u = await brainUnit();
	const unit = u;
	unit.clock.t = NOW;
	const home = join(unit.root, "home");
	await mkdir(home, { recursive: true });
	const { holds, windows } = await openTestBudgetStores(
		home,
		() => unit.clock.t,
	);
	const lease: { current: LeaseCost } = {
		current: { hourlyUsd: 1, startMs: NOW, endMs: null, estimate: true },
	};
	/** Rentals beside the first, by lease ref. */
	const beside = new Map<string, LeaseCost>();
	const ledgers = options.ledgers;
	const more: Partial<BudgetServiceDeps> = ledgers
		? {
				ledgers: () =>
					[unit.handle, ...ledgers()].map((handle, i) => ({
						handle,
						ref: i === 0 ? "unit" : `desk${i}`,
					})),
			}
		: {};
	if (options.ledgers)
		await saveConfig({ projects: [], budgets: options.budgets ?? CAP }, home);
	const deps: BudgetServiceDeps = {
		handle: unit.handle,
		bus: unit.bus,
		log: silentLogger(),
		mfwHome: home,
		project: "unit",
		ref: "unit",
		stored: options.ledgers ? {} : (options.budgets ?? CAP),
		holds,
		windows,
		registry: unit.registry,
		stopRun: async () => {},
		holdRun: async () => {},
		pauseBrain: async () => {},
		now: () => unit.clock.t,
		minIntervalMs: 0,
		leaseCost: async (ref: string) => beside.get(ref) ?? lease.current,
		...more,
	};
	const svc = ownerBudgets(new BudgetService(deps));
	const run = async (id: string, since: number, ref: string) => {
		await unit.registry.create({
			id,
			kind: "task",
			label: id,
			model: "sonnet",
			providerId: "claude-cli",
			cwd: unit.root,
			executionTarget: "runpod",
			targetLeaseRef: ref,
		});
		await unit.handle.db
			.update(runs)
			.set({ startedAt: new Date(since) })
			.where(eq(runs.id, id));
		await unit.registry.transition(id, "running", { from: "starting" });
	};
	const rental = async (since: number) => {
		await run("P", since, "lease-1");
		lease.current = { ...lease.current, startMs: since };
	};
	/** A second rental, with a price of its own. */
	const rentalBeside = async (id: string, cost: LeaseCost) => {
		beside.set(`lease-${id}`, cost);
		await run(id, cost.startMs, `lease-${id}`);
	};
	/** Charge as the running server does, every half hour for `ms`. */
	const charged = async (ms: number) => {
		for (let left = ms; left > 0; left -= HOUR / 2) {
			unit.clock.t += HOUR / 2;
			await svc.evaluate();
		}
	};
	/** The price as the listing has it from now on. */
	const price = (patch: Partial<LeaseCost>) => {
		lease.current = { ...lease.current, ...patch };
	};
	/** A server started afresh over the same records. */
	const restarted = () => ownerBudgets(new BudgetService(deps));
	const inbox = new InboxService({
		handle: unit.handle,
		project: "unit",
		tasks: unit.tasks,
		budgets: svc,
	});
	const note = async () => {
		const found = (await inbox.list()).filter((i) => i.kind === "budget");
		expect(found).toHaveLength(1);
		const card = found[0]?.card;
		if (!card) throw new Error("no card");
		return {
			why: card.why,
			facts: Object.fromEntries(card.facts.map((f) => [f.label, f.value])),
			first: card.facts.filter((f) => f.first).map((f) => f.label),
			all: JSON.stringify([found[0]?.detail, card]),
		};
	};
	const budget = async () => {
		const [first] = await svc.list();
		if (!first) throw new Error("no budget");
		return first;
	};
	const view = () => {
		const source: SpendSource = {
			name: "unit",
			handle: { db: unit.handle.db },
			tasks: { titles: () => new Map() },
			registry: unit.registry,
			budgets: svc,
		};
		return collectSpend([source], "project", {
			now: unit.clock.t,
			tz: { tzOffsetMinutes: 0 },
			days: 7,
		});
	};
	const payload = async (type: string) => {
		const [row] = await unit.handle.db
			.select()
			.from(events)
			.where(eq(events.type, type));
		return row?.payload as Record<string, unknown>;
	};
	const cover = async () => (await budget()).estimateCovers;
	return {
		unit,
		svc,
		lease,
		rental,
		rentalBeside,
		charged,
		price,
		restarted,
		note,
		budget,
		cover,
		view,
		payload,
	};
}

const at = (ms: number) =>
	`${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
/** The sentence that places an estimate of `amount`. */
const between = (amount: string, from: number, to: number) =>
	`My estimate of ${amount} is for rental time between ${at(from)} and ${at(to)}.`;
const BEFORE =
	"That starts before this period, so time from before the period is in this figure.";
const PLACED = /is for rental time between|before this period/;
/** Words for a cause mfw did not see, or for time it did not record. */
const CAUSES =
	/because|it appeared|had charged nothing|for time when|earlier days/i;
const NO_PRICE_THEN =
	"Where RunPod listed no price when I charged, I estimated: at the last price it had listed, or, for a Pod it never priced, the most its run may pay.";

const ESTIMATE = "My estimate: RunPod listed no price";
const REASON = "of it is mfw’s estimate: RunPod listed no price";

describe("a pause filled only by estimates", () => {
	/** The upgrade: a rental five days old, never priced, first charged now. */
	async function caughtUp() {
		const h = await harness();
		await h.rental(NOW - 5 * DAY);
		await h.svc.evaluate();
		return h;
	}

	test("says nothing was measured, and gives the estimate as its own figure with the reason", async () => {
		const h = await caughtUp();
		expect(await h.budget()).toMatchObject({
			used: 120,
			measured: 0,
			estimated: 120,
			reported: { value: 0 },
			phase: "exhausted",
		});
		const note = await h.note();
		expect(note.facts["The host measured"]).toBe("$0");
		expect(note.facts[ESTIMATE]).toBe("$120");
		expect(note.facts["The agents’ tools reported"]).toBe("$0");
		// Read above the buttons, with the measured figure.
		expect(note.first).toContain(ESTIMATE);
		expect(note.facts["Counted against the budget now"]).toBe(
			"$120 of $20; $120 of it is my estimate: RunPod listed no price",
		);
		expect(note.why).toContain(NO_PRICE_THEN);
		expect(note.all).not.toMatch(/measured[^"]{0,20}\$120/i);
	});

	test("places the estimate in rental time, from before this period", async () => {
		const h = await caughtUp();
		const note = await h.note();
		expect(note.why).toContain(
			`${between("$120", NOW - 5 * DAY, NOW)} ${BEFORE}`,
		);
		expect(note.why).not.toMatch(CAUSES);
		// It stays said at the next pass, which charges a minute more.
		h.unit.clock.t += 60_000;
		await h.svc.evaluate();
		expect((await h.note()).why).toContain(
			`between ${at(NOW - 5 * DAY)} and ${at(NOW + 60_000)}. ${BEFORE}`,
		);
	});

	test("names the estimate where new work is refused, and in the events", async () => {
		const h = await caughtUp();
		const said = `budget exhausted: $120.00 of $20.00 ($120.00 ${REASON})`;
		expect(await h.svc.holdFor({ executionTarget: "runpod" })).toMatchObject({
			reason: said,
		});
		const blocks = await h.svc.admit(
			{
				kind: "run",
				accountKey: "claude-cli",
				executionTarget: "runpod",
			} as never,
			{ ownerConfirmed: false, record: false },
		);
		expect(blocks.map((b) => b.reason)).toContain(said);
		for (const type of ["budget.exhausted", "budget.paused"]) {
			expect(await h.payload(type)).toMatchObject({
				used: 120,
				estimated: 120,
			});
			// The lead reads the event as a line: the estimate is not cut off it.
			expect(
				eventLine({
					seq: 1,
					ts: NOW,
					type,
					payload: await h.payload(type),
				} as never),
			).toContain("estimated=120");
		}
	});

	test("names it to the lead, on the project's headline and in the spending figures", async () => {
		const h = await caughtUp();
		const budget = await h.budget();
		expect(budgetReading(budget)).toBe(
			`runpod:main 120.00/20 usd (exhausted; 120.00 ${REASON})`,
		);
		expect(
			buildHeadline({
				project: "unit",
				landedToday: 0,
				inboxItems: [],
				budgets: [budget],
			}).text,
		).toContain("spend 600%, part of it mfw’s estimate");
		const view = await h.view();
		expect(view.totals).toMatchObject({
			bookedUsd: 120,
			hostUsd: 0,
			estimatedUsd: 120,
		});
		expect(view.budget).toMatchObject({
			usedUsd: 120,
			hostUsd: 0,
			estimatedUsd: 120,
			reportedUsd: 0,
			estimateCovers: { from: NOW - 5 * DAY, to: NOW, earlier: true },
		});
	});
});

describe("the rental time an estimate was charged for", () => {
	test("a long-priced rental that loses its price today places the estimate today", async () => {
		const h = await harness();
		await h.rental(NOW - 2 * DAY);
		h.price({ estimate: false });
		await h.svc.evaluate();
		await h.charged(2 * HOUR);
		h.price({ estimate: true });
		await h.charged(HOUR);
		expect(await h.budget()).toMatchObject({ measured: 50, estimated: 1 });
		expect(await h.cover()).toEqual({
			from: NOW + 2 * HOUR,
			to: NOW + 3 * HOUR,
			earlier: false,
		});
		const note = await h.note();
		expect(note.why).toContain(between("$1", NOW + 2 * HOUR, NOW + 3 * HOUR));
		expect(note.why).not.toMatch(/before this period/);
		expect(note.why).not.toMatch(CAUSES);
		expect(note.why).not.toContain(at(NOW - 2 * DAY));
	});

	test("after the server was stopped, it says the stretch charged and nothing of the listing during it", async () => {
		const h = await harness();
		await h.rental(NOW - 20 * HOUR);
		h.price({ estimate: false });
		h.unit.clock.t = NOW - 14 * HOUR;
		await h.svc.evaluate();
		// Stopped overnight; no price is listed when it comes back.
		h.unit.clock.t = NOW;
		h.price({ estimate: true });
		await h.restarted().evaluate();
		expect(await h.budget()).toMatchObject({ measured: 6, estimated: 14 });
		const note = await h.note();
		expect(note.why).toContain(
			`${between("$14", NOW - 14 * HOUR, NOW)} ${BEFORE}`,
		);
		expect(note.why).toContain(NO_PRICE_THEN);
		expect(note.why).not.toMatch(CAUSES);
		expect((await h.view()).budget?.estimateCovers).toEqual({
			from: NOW - 14 * HOUR,
			to: NOW,
			earlier: true,
		});
	});

	test("a stretch inside the period is placed, with nothing about time before it", async () => {
		const h = await harness({
			budgets: { resources: { "runpod:main": { window: "day", limitUsd: 1 } } },
		});
		await h.rental(NOW);
		await h.charged(3 * HOUR);
		const note = await h.note();
		expect(note.facts[ESTIMATE]).toBe("$3");
		expect(note.why).toContain(between("$3", NOW, NOW + 3 * HOUR));
		expect(note.why).not.toMatch(/before this period/);
		expect(note.why).not.toMatch(CAUSES);
	});

	test("charged all along into the next day, the stretch starts before the period", async () => {
		const h = await harness({
			budgets: { resources: { "runpod:main": { window: "day", limitUsd: 1 } } },
		});
		await h.rental(NOW - 2 * HOUR);
		await h.charged(15 * HOUR);
		expect(await h.cover()).toEqual({
			from: NOW - 2 * HOUR,
			to: NOW + 15 * HOUR,
			earlier: true,
		});
		expect((await h.note()).why).toContain(
			`${between("$17", NOW - 2 * HOUR, NOW + 15 * HOUR)} ${BEFORE}`,
		);
	});

	test("a price lost, regained and lost again is placed from the first stretch to the last", async () => {
		const h = await harness();
		await h.rental(NOW);
		h.price({ estimate: false });
		await h.charged(HOUR);
		h.price({ estimate: true });
		await h.charged(HOUR);
		h.price({ estimate: false });
		await h.charged(2 * HOUR);
		// The estimate keeps its place while a price is listed again.
		expect(await h.cover()).toEqual({
			from: NOW + HOUR,
			to: NOW + 2 * HOUR,
			earlier: false,
		});
		h.price({ estimate: true });
		await h.charged(HOUR);
		expect(await h.budget()).toMatchObject({ measured: 3, estimated: 2 });
		expect(await h.cover()).toEqual({
			from: NOW + HOUR,
			to: NOW + 5 * HOUR,
			earlier: false,
		});
	});

	test("an estimate of yesterday, counted today with a price listed again, is said to be from before", async () => {
		const h = await harness({
			budgets: { resources: { "runpod:main": { window: "day", limitUsd: 1 } } },
		});
		await h.rental(NOW);
		await h.charged(2 * HOUR);
		h.price({ estimate: false });
		await h.charged(DAY);
		expect(await h.budget()).toMatchObject({ estimated: 2, measured: 24 });
		expect(await h.cover()).toEqual({
			from: NOW,
			to: NOW + 2 * HOUR,
			earlier: true,
		});
	});

	test("an estimate at a higher price than the rental was charged at takes in its whole time", async () => {
		const h = await harness();
		await h.rental(NOW - 2 * DAY);
		h.price({ estimate: false });
		await h.svc.evaluate();
		h.unit.clock.t += HOUR;
		h.price({ estimate: true, hourlyUsd: 3 });
		await h.svc.evaluate();
		// $147 in all, $48 of it booked at the old price: the rest is no one hour's.
		expect(await h.budget()).toMatchObject({ measured: 48, estimated: 99 });
		expect(await h.cover()).toEqual({
			from: NOW - 2 * DAY,
			to: NOW + HOUR,
			earlier: true,
		});
	});

	test("a pass that adds nothing to the estimate places nothing", async () => {
		const h = await harness();
		await h.rental(NOW);
		h.unit.clock.t += HOUR;
		await h.svc.evaluate();
		// A higher price is listed, then none: at the old one nothing is added.
		h.price({ estimate: false, hourlyUsd: 3 });
		h.unit.clock.t += HOUR;
		await h.svc.evaluate();
		h.price({ estimate: true, hourlyUsd: 1 });
		h.unit.clock.t += HOUR;
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({ measured: 5, estimated: 1 });
		expect(await h.cover()).toEqual({
			from: NOW,
			to: NOW + HOUR,
			earlier: false,
		});
	});

	test("several rentals in one figure are placed from the earliest to the latest", async () => {
		const h = await harness();
		await h.rental(NOW - HOUR);
		// One that began days before and had ended before the other began.
		await h.rentalBeside("Q", {
			hourlyUsd: 1,
			startMs: NOW - 3 * DAY,
			endMs: NOW - 2 * DAY,
			estimate: true,
		});
		await h.svc.evaluate();
		// It is counted where it ended: outside a day, inside a week.
		expect(await h.cover()).toEqual({
			from: NOW - HOUR,
			to: NOW,
			earlier: false,
		});
		const weekly = { from: NOW - 3 * DAY, to: NOW, earlier: true };
		const of = (from: number, to: number, earlier: boolean) => ({
			estimated: 1,
			covers: { from, to, earlier },
		});
		const units = [
			of(NOW - HOUR, NOW, false),
			of(NOW - 3 * DAY, NOW - 2 * DAY, true),
			{ estimated: 0 },
		];
		expect(coverOfAll(units)).toEqual(weekly);
		expect(coverOfAll([...units].reverse())).toEqual(weekly);
		expect(coverOfAll([...units, { estimated: 1 }])).toBeNull();
		expect(coverOfAll([{ estimated: 0 }])).toBeNull();
	});

	test("is kept over a restart", async () => {
		const h = await harness();
		await h.rental(NOW - 3 * HOUR);
		await h.svc.evaluate();
		const again = h.restarted();
		await again.evaluate();
		expect((await again.list())[0]?.estimateCovers).toEqual({
			from: NOW - 3 * HOUR,
			to: NOW,
			earlier: false,
		});
	});

	test("a run's own cap names its own rental's stretch, not the budget's", async () => {
		const h = await harness({
			budgets: {
				resources: {
					"runpod:main": { window: "day", limitUsd: 1000, runLimit: 10 },
				},
			},
		});
		await h.rental(NOW - 2 * HOUR);
		// A rental that began days before, and ended before this pass.
		await h.rentalBeside("Q", {
			hourlyUsd: 1,
			startMs: NOW - 5 * DAY,
			endMs: NOW - HOUR / 2,
			estimate: true,
		});
		// A run's own cap is crossed by what its agent's tool reports.
		await recordSpend(h.unit.handle.db, {
			kind: "agent",
			accountKey: "runpod:main",
			source: "run_usage",
			runId: "P",
			usd: 15,
			ts: new Date(NOW),
		});
		await h.svc.evaluate();
		const note = await h.note();
		expect(note.why).toContain("Its cap is the amount");
		expect(note.why).toContain(between("$2", NOW - 2 * HOUR, NOW));
		expect(note.why).not.toMatch(/before this period/);
		expect(await h.cover()).toEqual({
			from: NOW - 5 * DAY,
			to: NOW,
			earlier: true,
		});
	});

	test.each([
		["the account saw it end", true],
		["its absence was confirmed", false],
	])("a rental that ended before the pass is placed up to when %s", async (_what, byLease) => {
		const h = await harness({
			budgets: { resources: { "runpod:main": { window: "day", limitUsd: 1 } } },
		});
		await h.rental(NOW - 3 * HOUR);
		const ended = NOW - HOUR;
		if (byLease) h.price({ endMs: ended });
		else
			await h.unit.handle.db
				.update(runs)
				.set({ targetAbsenceConfirmedAt: new Date(ended) })
				.where(eq(runs.id, "P"));
		await h.svc.evaluate();
		expect(await h.cover()).toEqual({
			from: NOW - 3 * HOUR,
			to: ended,
			earlier: false,
		});
		expect((await h.note()).why).toContain(
			between("$2", NOW - 3 * HOUR, ended),
		);
	});

	test("a price lost seconds ago is placed in that minute, not between a time and itself", async () => {
		const h = await harness();
		await h.rental(NOW - 30 * HOUR);
		h.price({ estimate: false, hourlyUsd: 3 });
		h.unit.clock.t = NOW + 5_000;
		await h.svc.evaluate();
		h.price({ estimate: true });
		h.unit.clock.t += 30_000;
		await h.svc.evaluate();
		const note = await h.note();
		expect(note.why).toContain(
			`is for less than a minute of rental time, at ${at(NOW)}.`,
		);
		expect(note.why).not.toContain(`between ${at(NOW)}`);
	});

	test("a record dropped after 62 days leaves no sentence rather than a wrong one", async () => {
		const h = await harness();
		await h.rental(NOW - 3 * HOUR);
		await h.svc.evaluate();
		// Priced again for two months; another rental's estimate then drops it.
		h.price({ estimate: false });
		h.unit.clock.t += 63 * DAY;
		await h.rentalBeside("Q", {
			hourlyUsd: 1,
			startMs: h.unit.clock.t - HOUR,
			endMs: null,
			estimate: true,
		});
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({
			estimated: 4,
			estimateCovers: null,
		});
		let note = await h.note();
		expect(note.facts[ESTIMATE]).toBe("$4");
		expect(note.why).toContain(NO_PRICE_THEN);
		expect(note.why).not.toMatch(PLACED);
		// Charged at an estimate again, the new record holds only the new part.
		h.price({ estimate: true });
		h.unit.clock.t += HOUR;
		await h.svc.evaluate();
		expect(await h.cover()).toBeNull();
		note = await h.note();
		expect(note.why).not.toMatch(PLACED);
	});

	test("a listed price names no estimate anywhere", async () => {
		const h = await harness();
		await h.rental(NOW - 2 * DAY);
		h.price({ estimate: false });
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({
			measured: 48,
			estimated: 0,
			estimateCovers: null,
		});
		expect((await h.note()).all).not.toMatch(/estimate/i);
		expect((await h.svc.holdFor({ executionTarget: "runpod" }))?.reason).toBe(
			"budget exhausted: $48.00 of $20.00",
		);
	});
});

describe("a detached desk's estimate", () => {
	test("is still counted as an estimate, neither measured nor the agents'", async () => {
		const other: ProjectDbHandle[] = [];
		const h = await harness({ ledgers: () => other });
		const second = await openProjectDb(join(h.unit.root, "other-mfw"));
		extra.push(second);
		await h.rental(NOW - 10 * HOUR);
		await h.svc.evaluate();
		// The same figures read as another desk's, which is then detached.
		const rows = await h.unit.handle.db.query.spendLedger.findMany();
		const { spendLedger } = await import("@mfw/db/schema");
		for (const row of rows)
			await second.db
				.insert(spendLedger)
				.values({ ...row, id: `${row.id}x`, runId: "Q" });
		other.push(second);
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({ used: 20, estimated: 20 });
		other.length = 0;
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({
			used: 20,
			measured: 0,
			estimated: 20,
			reported: { value: 0 },
			// What the detached desk's share covers is not known here.
			estimateCovers: null,
		});
		expect((await h.note()).why).not.toMatch(PLACED);
	});
});
