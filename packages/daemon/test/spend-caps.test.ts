import { afterEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import {
	brainSessions,
	brainTurns,
	events,
	runs,
	spendLedger,
} from "@mfw/db/schema";
import { recordBrainUsage, recordRunUsage, recordSpend } from "@mfw/db/spend";
import { eq } from "drizzle-orm";
import { applyActBudget, DEFAULT_ACT_BUDGET } from "../src/act-budget.ts";
import { ChatBudget } from "../src/brain-runtime/chat-budget.ts";
import { BRAIN_TURN_LABEL } from "../src/brain-runtime/turn-run.ts";
import {
	BudgetService,
	type BudgetServiceDeps,
	type SpendPause,
} from "../src/budgets.ts";
import type { StoredBudgets } from "../src/config.ts";
import { type InboxItem, InboxService } from "../src/inbox.ts";
import { pickNote } from "../src/lead/glance.ts";
import { compareNotes } from "../src/lead/note-order.ts";
import { fullestUsdBudget } from "../src/lead/spend.ts";
import { collectSpend, type SpendSource } from "../src/lead/spend-source.ts";
import { silentLogger } from "../src/log.ts";
import { reached } from "../src/spend-count.ts";
import type { SpendingGate } from "../src/spend-gate.ts";
import { type BrainUnit, brainUnit } from "./support/brain-unit.ts";
import { openTestBudgetStores } from "./support/host-ledger.ts";
import { ownerBudgets } from "./support/owner.ts";

/**
 * Spending caps on a daemon as it really runs: the only rows production writes
 * for agents and the lead are what their tools report. Real database, run
 * registry, ledger writers, budget service, inbox and spend reader; only the
 * two effects that need a live agent (hold, stop) are recorded. Every figure
 * asserted here is written from what the fixture put in.
 */

const NOW = Date.UTC(2027, 0, 20, 12);

let u: BrainUnit | undefined;
const extra: ProjectDbHandle[] = [];
afterEach(async () => {
	for (const h of extra.splice(0)) h.close();
	await u?.cleanup();
	u = undefined;
});

const SHARED: StoredBudgets = {
	agents: { "claude-cli": { window: "day", limitUsd: 50, warnAt: 0.8 } },
};

async function harness(
	budgets: StoredBudgets = SHARED,
	over: Partial<BudgetServiceDeps> = {},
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
	/** What the engine was asked to do, in order. */
	const engine: { call: "hold" | "release" | "stop"; run: string }[] = [];
	const brain: boolean[] = [];
	const make = (more: Partial<BudgetServiceDeps> = {}) =>
		ownerBudgets(
			new BudgetService({
				handle: unit.handle,
				bus: unit.bus,
				log: silentLogger(),
				mfwHome: home,
				project: "unit",
				ref: "unit",
				stored: budgets,
				holds,
				windows,
				registry: unit.registry,
				stopRun: async (run) => {
					engine.push({ call: "stop", run });
				},
				holdRun: async (run, held) => {
					engine.push({ call: held ? "hold" : "release", run });
				},
				pauseBrain: async (p) => {
					brain.push(p);
				},
				now: () => unit.clock.t,
				minIntervalMs: 0,
				...over,
				...more,
			}),
		);
	const first = make();

	const liveRun = async (
		id: string,
		o: { taskId?: string; provider?: string; kind?: "task" | "brain" } = {},
	) => {
		await unit.registry.create({
			id,
			kind: o.kind ?? "task",
			label: o.kind === "brain" ? "one-shot" : id,
			model: "sonnet",
			providerId: o.provider ?? "claude-cli",
			cwd: unit.root,
			...(o.taskId ? { taskId: o.taskId } : {}),
		});
		await unit.handle.db
			.update(runs)
			.set({ startedAt: new Date(unit.clock.t) })
			.where(eq(runs.id, id));
		await unit.registry.transition(id, "running", { from: "starting" });
	};
	/** What the supervisor stores while a run is live. */
	const sample = (id: string, costUsd: number) =>
		unit.registry.recordUsageSample(id, { tokensIn: 1, tokensOut: 1, costUsd });
	/** A finished run's usage, as finalize books it. */
	const booked = (
		runId: string,
		costUsd: number,
		o: { taskId?: string; account?: string } = {},
	) =>
		recordRunUsage(unit.handle.db, {
			runId,
			accountKey: o.account ?? "claude-cli",
			...(o.taskId ? { taskId: o.taskId } : {}),
			usage: { costUsd },
			ts: new Date(unit.clock.t),
		});
	const inbox = new InboxService({
		handle: unit.handle,
		project: "unit",
		tasks: unit.tasks,
		budgets: first,
	});

	const budgetOf = async (svc: BudgetService, id: string) => {
		const b = (await svc.list()).find((x) => x.id === id);
		if (!b) throw new Error(`no budget ${id}`);
		return b;
	};
	const openOf = async (svc: BudgetService): Promise<SpendPause[]> =>
		(await svc.pauses()).filter((p) => p.status === "open");

	return {
		u: unit,
		home,
		holds,
		windows,
		engine,
		brain,
		svc: first,
		make,
		liveRun,
		sample,
		booked,
		budget: (svc: BudgetService = first, id = "agent:claude-cli") =>
			budgetOf(svc, id),
		open: (svc: BudgetService = first) => openOf(svc),
		notes: async () => (await inbox.list()).filter((i) => i.kind === "budget"),
		eventsOf: (type: string) =>
			unit.handle.db.select().from(events).where(eq(events.type, type)),
		heldNow(): string[] {
			const held = new Set<string>();
			for (const e of engine) {
				if (e.call === "hold") held.add(e.run);
				else held.delete(e.run);
			}
			return [...held].sort();
		},
		hold: async () => (await holds.active())["claude-cli"],
		/** `lead.spend` over this service and ledger. */
		view(svc: BudgetService = first) {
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
				days: 1,
			});
		},
	};
}

/** Each handle as one desk's ledger, the first being the harness's own. */
const asLedgers = (...handles: ProjectDbHandle[]) =>
	handles.map((handle, i) => ({ handle, ref: i === 0 ? "unit" : `desk${i}` }));

describe("reported spend counts toward the cap", () => {
	test("$45 reported of a $50 cap shows 90 percent, close to the cap, and does not pause", async () => {
		const h = await harness();
		await h.booked("A", 23);
		await h.booked("B", 22);
		await h.svc.evaluate();
		const b = await h.budget();
		expect(b).toMatchObject({
			used: 45,
			measured: 0,
			beyond: 0,
			phase: "warned",
			pauses: 0,
		});
		expect(b.reported.value).toBe(45);
		expect(b.fraction).toBeCloseTo(0.9, 9);
		expect(await h.open()).toEqual([]);
		expect(await h.hold()).toBeUndefined();
		const line = (await h.view()).budget;
		expect(line).toMatchObject({ usedUsd: 45, reportedUsd: 45, hostUsd: 0 });
		expect(line?.fraction).toBeCloseTo(0.9, 9);
	});

	test("$50 trips: the account is held, the live run is held, one note asks", async () => {
		const h = await harness();
		await h.booked("A", 23);
		await h.booked("B", 22);
		await h.liveRun("C");
		await h.sample("C", 5);
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({
			used: 50,
			running: 5,
			phase: "exhausted",
			pauses: 1,
		});
		expect(await h.open()).toMatchObject([
			{ target: "shared", cap: 50, runIds: ["C"] },
		]);
		expect(h.engine).toEqual([{ call: "hold", run: "C" }]);
		expect(await h.hold()).toMatchObject({ reason: "budget" });
		const notes = await h.notes();
		expect(notes).toHaveLength(1);
		expect(notes[0]?.attention).toBe("act");
		expect(notes[0]?.card?.options.map((o) => o.id)).toEqual([
			"raise_cap",
			"continue_once",
			"stop_run",
			"open",
		]);
	});

	test("a hair under the cap does not trip, and float noise at the cap does", async () => {
		const h = await harness({
			agents: { "claude-cli": { window: "day", limitUsd: 0.3, runShare: 1 } },
		});
		await h.booked("A", 0.1);
		await h.booked("B", 0.199999);
		await h.svc.evaluate();
		expect(await h.open()).toEqual([]);
		await h.booked("B", 0.2);
		await h.svc.evaluate();
		expect((await h.budget()).used).toBe(0.3);
		expect(await h.open()).toHaveLength(1);
		expect(reached(0.1 + 0.2, 0.3)).toBe(true);
		expect(reached(16.7 + 16.7 + 16.6, 50)).toBe(true);
	});

	test("nothing is ever stopped by reaching a cap, a resource budget included", async () => {
		const h = await harness({
			resources: {
				"host:box": { window: "day", limitUsd: 1 },
			},
		});
		await h.u.registry.create({
			id: "S",
			kind: "task",
			label: "S",
			model: "sonnet",
			providerId: "claude-cli",
			cwd: h.u.root,
			executionTarget: "ssh",
			hostId: "box",
		});
		await h.u.registry.transition("S", "running", { from: "starting" });
		await recordSpend(h.u.handle.db, {
			kind: "resource",
			accountKey: "host:box",
			source: "runpod_billing",
			usd: 2,
			ts: new Date(NOW),
		});
		await h.svc.evaluate();
		expect(h.engine).toEqual([{ call: "hold", run: "S" }]);
	});
});

describe("a run can only exhaust its own share", () => {
	test("a run reporting $1,000,000 pauses ITSELF; others go on; the shared budget shows the excess", async () => {
		const h = await harness();
		await h.liveRun("FORGER", { taskId: "T-forged" });
		await h.liveRun("HONEST", { taskId: "T-honest" });
		await h.sample("FORGER", 1_000_000);
		await h.sample("HONEST", 1);
		await h.svc.evaluate();

		expect(h.engine).toEqual([{ call: "hold", run: "FORGER" }]);
		const b = await h.budget();
		// Half the shared cap is one run's share, and no more of it counts.
		expect(b).toMatchObject({ used: 26, beyond: 999_975, phase: "ok" });
		expect(await h.hold()).toBeUndefined();
		expect(await h.open()).toMatchObject([
			{
				target: "run",
				runId: "FORGER",
				cap: 25,
				figures: { told: 1_000_000, beyond: 999_975, budgetUsed: 26 },
			},
		]);
		// Only the forger's task waits; the other starts as before.
		expect(await h.svc.holdFor({ id: "T-forged" })).toMatchObject({
			key: "claude-cli",
		});
		expect(await h.svc.holdFor({ id: "T-honest" })).toBeNull();
		expect((await h.view()).budget).toMatchObject({
			usedUsd: 26,
			beyondUsd: 999_975,
			pauses: 1,
		});
		const [note] = await h.notes();
		expect(note?.card?.facts).toContainEqual({
			label: "Reported beyond this run’s share, not counted in the budget",
			value: "$999975",
		});
	});

	test("the run's own cap, when the budget sets one, is the share", async () => {
		const h = await harness({
			agents: { "claude-cli": { window: "day", limitUsd: 100, runLimit: 10 } },
		});
		await h.booked("A", 9.99);
		await h.svc.evaluate();
		expect(await h.open()).toEqual([]);
		await h.booked("A", 40);
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({ used: 10, beyond: 30 });
		expect(await h.open()).toMatchObject([{ target: "run", cap: 10 }]);
	});

	test("runShare sets the fraction", async () => {
		const h = await harness({
			agents: { "claude-cli": { window: "day", limitUsd: 100, runShare: 0.1 } },
		});
		await h.booked("A", 500);
		await h.svc.evaluate();
		expect((await h.budget()).used).toBe(10);
	});

	test("two runs crossing at once: two run pauses and one budget pause, each told once", async () => {
		const h = await harness();
		await h.liveRun("A");
		await h.liveRun("B");
		await h.sample("A", 400);
		await h.sample("B", 400);
		await Promise.all([h.svc.evaluate(), h.svc.evaluate(), h.svc.evaluate()]);
		expect((await h.budget()).used).toBe(50);
		expect(
			(await h.open()).map((p) => `${p.target}:${p.runId}`).sort(),
		).toEqual(["run:A", "run:B", "shared:null"]);
		expect(h.engine.map((e) => `${e.call}:${e.run}`).sort()).toEqual([
			"hold:A",
			"hold:B",
		]);
		expect(await h.eventsOf("budget.paused")).toHaveLength(3);
		expect(await h.notes()).toHaveLength(3);
	});
});

describe("the host's own measurement is never lowered by a report", () => {
	const measured = (h: Awaited<ReturnType<typeof harness>>, usd: number) =>
		recordSpend(h.u.handle.db, {
			kind: "agent",
			accountKey: "claude-cli",
			source: "runpod_billing",
			runId: "A",
			usd,
			ts: new Date(NOW),
		});

	test("the host's figure above the report wins, past the run's share too", async () => {
		const h = await harness();
		await measured(h, 40);
		await h.booked("A", 3);
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({ used: 40, measured: 40 });
		expect((await h.budget()).reported.value).toBe(0);
		// A host figure is not a report: the run's own share does not apply to it.
		expect(await h.open()).toEqual([]);
	});

	test("a report above the host's figure counts up to the share, never below the host's", async () => {
		const h = await harness();
		await measured(h, 10);
		await h.booked("A", 18);
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({ used: 18, measured: 10 });
		expect((await h.budget()).reported.value).toBe(8);
	});
});

describe("reported figures are untrusted", () => {
	const HOSTILE: [string, unknown][] = [
		["negative", -1000],
		["NaN", Number.NaN],
		["-Infinity", Number.NEGATIVE_INFINITY],
		["a string", "1000000"],
		["an object", { valueOf: () => 1e9 }],
		["null", null],
	];

	test.each(
		HOSTILE,
	)("%s never lowers spend and is never counted", async (_, v) => {
		const h = await harness();
		await h.liveRun("A");
		await h.sample("A", 12);
		await h.sample("A", v as number);
		await h.booked("B", 7);
		await h.booked("B", v as number);
		await h.booked("C", v as number);
		await h.svc.evaluate();
		const b = await h.budget();
		expect(b.used).toBe(19);
		expect(Number.isFinite(b.reported.value)).toBe(true);
		expect(b.beyond).toBe(0);
		for (const row of await h.u.handle.db.select().from(spendLedger))
			expect(row.usd === null || row.usd >= 0).toBe(true);
	});

	test.each([
		["huge", 1e300],
		["+Infinity", Number.POSITIVE_INFINITY],
	])("%s is clamped, counts only the share, and no total breaks", async (_, v) => {
		const h = await harness();
		await h.booked("A", v);
		await h.liveRun("B");
		await h.sample("B", v);
		await h.svc.evaluate();
		const b = await h.budget();
		expect(b.used).toBe(50);
		expect(b.beyond).toBe(2e9 - 50);
		const view = await h.view();
		expect(Number.isFinite(view.totals.bookedUsd)).toBe(true);
		expect(view.budget?.usedUsd).toBe(50);
	});

	test("a live figure that drops does not take spend back", async () => {
		const h = await harness();
		await h.liveRun("A");
		await h.sample("A", 20);
		await h.sample("A", 0);
		await h.svc.evaluate();
		expect((await h.budget()).used).toBe(20);
		// Nor does a final figure under what the run had said while live.
		await h.u.registry.transition("A", "completed", {
			usage: { costUsd: 0.01 },
			finishedAt: new Date(NOW),
		});
		await h.svc.evaluate();
		expect((await h.budget()).used).toBe(20);
	});

	test("fractions of a millionth add up rather than vanish", async () => {
		const h = await harness();
		for (let i = 0; i < 20; i++) await h.booked(`R${i}`, 4e-7);
		await h.svc.evaluate();
		expect((await h.budget()).used).toBeGreaterThan(0);
	});
});

describe("late, repeated and replayed usage", () => {
	test("a replayed ingest adds nothing and a lower replay takes nothing", async () => {
		const h = await harness();
		await h.booked("A", 20);
		await h.booked("A", 20);
		await h.booked("A", 5);
		await h.svc.evaluate();
		await h.svc.evaluate();
		expect((await h.budget()).used).toBe(20);
		expect(await h.u.handle.db.select().from(spendLedger)).toHaveLength(1);
	});

	test("a replayed brain call is one row", async () => {
		const h = await harness({ brain: { window: "day", limitUsd: 5 } });
		const call = () =>
			recordBrainUsage(h.u.handle.db, {
				runId: "turn-1",
				accountKey: "claude-cli",
				cumulative: { costUsd: 2 },
				ts: new Date(NOW),
			});
		await call();
		await call();
		await h.svc.evaluate();
		expect((await h.budget(h.svc, "brain")).used).toBe(2);
	});

	test("usage arriving after the run ended is counted and asked about", async () => {
		const h = await harness();
		await h.liveRun("A", { taskId: "T-late" });
		await h.u.registry.transition("A", "completed", {
			finishedAt: new Date(NOW),
		});
		// A late live sample is refused: the run is over.
		expect(await h.sample("A", 99)).toBe(false);
		await h.svc.evaluate();
		expect((await h.budget()).used).toBe(0);
		await h.booked("A", 30, { taskId: "T-late" });
		await h.svc.evaluate();
		expect((await h.budget()).used).toBe(25);
		expect(await h.open()).toMatchObject([
			{ target: "run", runId: "A", runIds: [] },
		]);
		expect(h.engine).toEqual([]);
		const [note] = await h.notes();
		expect(note?.card?.why).toContain("had already ended");
		expect(note?.card?.options.map((o) => o.id)).not.toContain("stop_run");
	});
});

describe("the pause is idempotent and survives a restart", () => {
	test("a new service over the same state repeats nothing and still answers", async () => {
		const h = await harness();
		await h.liveRun("A", { taskId: "T-1" });
		await h.sample("A", 30);
		await h.svc.evaluate();
		const [pause] = await h.open();
		const told = [...h.engine];

		const again = h.make();
		await again.evaluate();
		await again.evaluate();
		expect(await h.open(again)).toHaveLength(1);
		expect((await h.open(again))[0]?.id).toBe(pause?.id as string);
		expect((await h.open(again))[0]?.at).toBe(pause?.at as number);
		expect(h.engine).toEqual(told);
		expect(await h.eventsOf("budget.paused")).toHaveLength(1);
		// The task is still held by the new service before anything else runs.
		expect(await h.make().holdFor({ id: "T-1" })).not.toBeNull();

		await again.resolvePause({
			pauseId: pause?.id as string,
			action: "raise",
			amount: 10,
		});
		expect(h.engine.at(-1)).toEqual({ call: "release", run: "A" });
		expect(await again.holdFor({ id: "T-1" })).toBeNull();
	});

	test("a hold that could not be delivered is sent again", async () => {
		let fail = true;
		const sent: string[] = [];
		const h = await harness(SHARED, {
			holdRun: async (id) => {
				if (fail) throw new Error("target unreachable");
				sent.push(id);
			},
		});
		await h.liveRun("A");
		await h.sample("A", 60);
		await h.svc.evaluate();
		fail = false;
		await h.svc.evaluate();
		await h.svc.evaluate();
		expect(sent).toEqual(["A"]);
	});
});

describe("the owner's three answers", () => {
	async function paused(h: Awaited<ReturnType<typeof harness>>) {
		await h.liveRun("A", { taskId: "T-1" });
		await h.sample("A", 60);
		await h.svc.evaluate();
		const [pause] = await h.open();
		return pause as SpendPause;
	}

	test("raise: the run's own cap grows, it resumes, and the new cap asks again", async () => {
		const h = await harness();
		const pause = await paused(h);
		expect((await h.budget()).used).toBe(25);
		await h.svc.resolvePause({
			pauseId: pause.id,
			action: "raise",
			amount: 40,
		});
		// Its cap is 65 now: all 60 count, and the shared cap of 50 is reached,
		// which is its own question; the run waits for that one.
		expect(h.heldNow()).toEqual(["A"]);
		expect(await h.budget()).toMatchObject({ used: 60, beyond: 0 });
		expect(await h.open()).toMatchObject([{ target: "shared", cap: 50 }]);
	});

	test("raise on a shared pause writes the limit and what waited goes on", async () => {
		const h = await harness();
		await h.booked("X", 25);
		await h.booked("Y", 25);
		await h.liveRun("C");
		await h.svc.evaluate();
		const [pause] = await h.open();
		// The raise goes into the config file, where the project must be listed.
		const { saveConfig } = await import("../src/config.ts");
		await saveConfig(
			{ projects: [{ name: "unit", root: h.u.root, budgets: SHARED }] },
			h.home,
		);
		await h.svc.resolvePause({
			pauseId: pause?.id as string,
			action: "raise",
			amount: 25,
		});
		expect(await h.budget()).toMatchObject({ limit: 75, phase: "ok" });
		expect(h.heldNow()).toEqual([]);
		expect(await h.hold()).toBeUndefined();
		expect(await h.notes()).toEqual([]);
		// And the new limit trips in its turn.
		await h.booked("Z", 25);
		await h.svc.evaluate();
		expect(await h.open()).toMatchObject([{ target: "shared", cap: 75 }]);
	});

	test("raise lifts the hold an earlier version filed under this desk's name, and no other desk's", async () => {
		// As the server wires it: the binding is not the name.
		const h = await harness(SHARED, { ref: "binding-of-unit" });
		await h.booked("X", 25);
		await h.booked("Y", 25);
		await h.svc.evaluate();
		const [pause] = await h.open();
		const until = (await h.hold())?.until as number;
		// Placed before the upgrade, by name; and another desk's, also by name.
		for (const project of ["unit", "another-desk"])
			await h.holds.hold("claude-cli", { until, reason: "budget", project });
		const { saveConfig } = await import("../src/config.ts");
		await saveConfig(
			{ projects: [{ name: "unit", root: h.u.root, budgets: SHARED }] },
			h.home,
		);

		await h.svc.resolvePause({
			pauseId: pause?.id as string,
			action: "raise",
			amount: 25,
		});

		expect(
			(await h.holds.activeAll())["claude-cli"]?.map((x) => x.project),
		).toEqual(["another-desk"]);
	});

	test("continue once: the run goes on and is not asked again; spend still cannot spread", async () => {
		const h = await harness();
		const pause = await paused(h);
		await h.svc.resolvePause({ pauseId: pause.id, action: "continue_once" });
		await h.sample("A", 5000);
		await h.svc.evaluate();
		expect(h.heldNow()).toEqual([]);
		expect(await h.open()).toEqual([]);
		expect(await h.budget()).toMatchObject({ used: 25, beyond: 4975 });
		expect(await h.notes()).toEqual([]);
	});

	test("continue once on a shared pause with nothing running lets exactly one run start", async () => {
		const h = await harness();
		await h.booked("X", 25);
		await h.booked("Y", 25);
		await h.svc.evaluate();
		const [pause] = await h.open();
		expect(await h.hold()).toBeDefined();
		await h.svc.resolvePause({
			pauseId: pause?.id as string,
			action: "continue_once",
		});
		expect(await h.hold()).toBeUndefined();
		h.u.clock.t += 1000;
		await h.liveRun("ONE");
		await h.svc.evaluate();
		expect(await h.hold()).toBeDefined();
		expect(h.heldNow()).toEqual([]);
		// The budget does not ask again; the two finished runs' own notes remain.
		expect((await h.open()).filter((p) => p.target === "shared")).toEqual([]);
	});

	test("stop: the owner's answer is the only thing that stops a run", async () => {
		const h = await harness();
		const pause = await paused(h);
		expect(h.engine.map((e) => e.call)).toEqual(["hold"]);
		await h.svc.resolvePause({ pauseId: pause.id, action: "stop" });
		expect(h.engine.filter((e) => e.call === "stop")).toEqual([
			{ call: "stop", run: "A" },
		]);
		expect(await h.notes()).toEqual([]);
	});

	test("an answer given twice does nothing the second time", async () => {
		const h = await harness();
		const pause = await paused(h);
		const [a, b] = await Promise.all([
			h.svc.resolvePause({ pauseId: pause.id, action: "stop" }),
			h.svc.resolvePause({ pauseId: pause.id, action: "stop" }),
		]);
		expect([a.alreadyResolved, b.alreadyResolved].sort()).toEqual([
			false,
			true,
		]);
		expect(h.engine.filter((e) => e.call === "stop")).toHaveLength(1);
		expect(await h.eventsOf("budget.pause_resolved")).toHaveLength(1);
	});

	test.each([
		0,
		-5,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		1e12,
		undefined,
	])("a raise of %p is refused and the pause stays", async (amount) => {
		const h = await harness();
		const pause = await paused(h);
		await expect(
			h.svc.resolvePause({
				pauseId: pause.id,
				action: "raise",
				...(amount === undefined ? {} : { amount }),
			}),
		).rejects.toMatchObject({ code: "invalid_amount" });
		expect(await h.open()).toHaveLength(1);
	});

	test("a new window lapses the pause and releases the run", async () => {
		const h = await harness();
		await paused(h);
		await h.u.registry.transition("A", "completed", {
			finishedAt: new Date(NOW),
		});
		h.u.clock.t = Date.UTC(2027, 0, 21, 0, 5);
		await h.svc.evaluate();
		expect(await h.open()).toEqual([]);
		expect(await h.notes()).toEqual([]);
	});
});

describe("the lead's budget", () => {
	const BRAIN: StoredBudgets = { brain: { window: "day", limitUsd: 5 } };
	const call = (
		h: Awaited<ReturnType<typeof harness>>,
		id: string,
		usd: number,
	) =>
		recordBrainUsage(h.u.handle.db, {
			runId: id,
			accountKey: "claude-cli",
			cumulative: { costUsd: usd },
			ts: new Date(h.u.clock.t),
		});

	test("crossing it pauses the lead and says so on a note; it never goes quiet without one", async () => {
		const h = await harness(BRAIN);
		await call(h, "t1", 4.5);
		await h.svc.evaluate();
		expect(h.brain).toEqual([]);
		await call(h, "t2", 0.5);
		await h.svc.evaluate();
		expect(h.brain).toEqual([true]);
		const notes = await h.notes();
		expect(notes).toHaveLength(1);
		expect(notes[0]?.card?.title).toBe("The lead’s spending limit is reached");
		expect(notes[0]?.card?.why).toContain("starts no new turn");
	});

	test("continue once is one more turn, then it asks again", async () => {
		const h = await harness(BRAIN);
		await call(h, "t1", 9);
		await h.svc.evaluate();
		const [pause] = await h.open();
		await h.svc.resolvePause({
			pauseId: pause?.id as string,
			action: "continue_once",
		});
		expect(h.brain.at(-1)).toBe(false);
		await h.svc.evaluate();
		expect(await h.open()).toEqual([]);
		// One turn ends.
		h.u.clock.t += 1000;
		await h.u.handle.db.insert(brainSessions).values({
			id: "S",
			scope: { kind: "project" },
			status: "idle",
			harness: "claude-cli",
			model: "sonnet",
			effort: "medium",
			nativeHost: "x",
			generation: 0,
			generationStartedAt: new Date(NOW),
			cursor: 0,
			createdAt: new Date(NOW),
		});
		await h.u.handle.db.insert(brainTurns).values({
			runId: "t2",
			sessionId: "S",
			seq: 1,
			generation: 0,
			wakeClass: "human",
			eventsFrom: 0,
			eventsTo: 0,
			resumed: false,
			status: "ok",
			startedAt: new Date(h.u.clock.t),
		});
		await h.svc.evaluate();
		expect(h.brain.at(-1)).toBe(true);
		expect(await h.open()).toHaveLength(1);
		expect(await h.notes()).toHaveLength(1);
	});

	test("a live lead turn is not counted twice: its running total is the whole conversation's", async () => {
		const h = await harness(BRAIN);
		await h.u.registry.create({
			id: "turn",
			kind: "brain",
			label: BRAIN_TURN_LABEL,
			model: "sonnet",
			providerId: "claude-cli",
			cwd: h.u.root,
		});
		await h.u.registry.transition("turn", "running", { from: "starting" });
		await h.sample("turn", 400);
		await h.svc.evaluate();
		expect((await h.budget(h.svc, "brain")).used).toBe(0);
		expect(h.engine).toEqual([]);
	});

	test("on a machine-wide lead budget, one desk's forged turn fills only its share", async () => {
		const h = await harness({});
		const { saveConfig } = await import("../src/config.ts");
		await saveConfig(
			{ projects: [], budgets: { brain: { window: "day", limitUsd: 10 } } },
			h.home,
		);
		await call(h, "forged", 1e9);
		await h.svc.evaluate();
		expect((await h.budget(h.svc, "brain")).used).toBe(5);
		expect(await h.open()).toMatchObject([{ target: "run", cap: 5 }]);
	});

	test("the chat ledger can never be lowered or broken by a reported figure", async () => {
		const h = await harness();
		const chat = new ChatBudget(join(h.home, "chat.json"), () => NOW, {
			usd: 1,
		});
		expect(await chat.admit("a", "unit")).toBe(true);
		await chat.charge("a", 100, 0.4);
		for (const bad of [-10, Number.NaN, Number.NEGATIVE_INFINITY])
			await chat.charge("a", bad, bad);
		expect(await chat.usage()).toMatchObject({ usd: 0.4 });
		await chat.charge("a", 1, Number.POSITIVE_INFINITY);
		const after = await chat.usage();
		expect(Number.isFinite(after?.usd)).toBe(true);
		expect(await chat.admit("b", "unit")).toBe(false);
	});
});

describe("the real lead runtime", () => {
	test("a turn that crosses the cap is the last: the same pass starts no other; continue once is exactly one more", async () => {
		const h = await harness({ brain: { window: "day", limitUsd: 5 } });
		const { runtime } = h.u;
		const svc = h.make({ pauseBrain: (p) => runtime.setBudgetPause(p) });
		(runtime as unknown as { deps: { spending: SpendingGate } }).deps.spending =
			svc;
		const end = async (cost: number) => {
			const launched = h.u.launched.at(-1);
			await h.u.endRun(launched?.runId ?? "", { usage: { costUsd: cost } });
		};
		await runtime.tick();
		await h.u.human("first");
		expect((await runtime.tick()).state).toBe("started");
		await end(9);
		await h.u.human("second");
		h.u.advance(60_000);
		expect((await runtime.tick()).state).toBe("paused");
		expect(h.u.launched).toHaveLength(1);
		expect((await runtime.view()).session?.status).toBe("paused");
		expect(await runtime.holds()).toEqual(["budget"]);
		const [pause] = await h.open(svc);
		expect(pause).toMatchObject({ kind: "brain", target: "shared" });

		await svc.resolvePause({
			pauseId: pause?.id as string,
			action: "continue_once",
		});
		h.u.advance(60_000);
		expect((await runtime.tick()).state).toBe("started");
		expect(h.u.launched).toHaveLength(2);
		await end(1);
		await h.u.human("third");
		h.u.advance(60_000);
		expect((await runtime.tick()).state).toBe("paused");
		expect(h.u.launched).toHaveLength(2);
		expect(await h.open(svc)).toHaveLength(1);
	});
});

describe("the meters and enforcement are one figure", () => {
	/** Ledgers with every kind of spend in them, including one past every share. */
	type Spent = [string, number, "booked" | "live" | "host"];
	const booked = (id: string, usd: number): Spent => [id, usd, "booked"];
	const live = (id: string, usd: number): Spent => [id, usd, "live"];
	const host = (id: string, usd: number): Spent => [id, usd, "host"];
	const SCENARIOS: [string, Spent[]][] = [
		["nothing", []],
		["under", [booked("a", 12)]],
		["close", [booked("a", 23), live("b", 22)]],
		["at the cap", [booked("a", 25), live("b", 25)]],
		["forged", [live("a", 1e6), booked("b", 2)]],
		["host over report", [host("a", 33), booked("a", 4)]],
		["mixed", [host("a", 8), live("a", 19), booked("b", 70)]],
	];

	// The screen draws what enforcement compares, and says full exactly when it pauses.
	test.each(SCENARIOS)("one figure: %s", async (_, spend) => {
		const h = await harness();
		for (const [id, usd, how] of spend) {
			if (how === "booked") await h.booked(id, usd);
			else if (how === "live") {
				await h.liveRun(id);
				await h.sample(id, usd);
			} else
				await recordSpend(h.u.handle.db, {
					kind: "agent",
					accountKey: "claude-cli",
					source: "runpod_billing",
					runId: id,
					usd,
					ts: new Date(NOW),
				});
		}
		await h.svc.evaluate();
		const enforced = await h.budget();
		const view = await h.view();
		const glance = fullestUsdBudget(await h.svc.list());
		expect(view.budget?.usedUsd).toBe(enforced.used);
		expect(glance?.totalUsd).toBe(enforced.used);
		expect(view.budget?.fraction).toBe(enforced.fraction);
		expect(view.budget?.beyondUsd).toBe(enforced.beyond);
		expect(
			(view.budget?.hostUsd ?? 0) +
				(view.budget?.reportedUsd ?? 0) +
				(view.budget?.runningUsd ?? 0),
		).toBeCloseTo(enforced.used, 6);
		const tripped = (await h.open()).some((p) => p.target === "shared");
		expect((view.budget?.fraction ?? 0) >= 1).toBe(tripped);
	});
});

describe("the note is claim-safe", () => {
	/** Built from code points, so the source carries no invisible control. */
	const BIDI = String.fromCharCode(0x202e);
	const NUL = String.fromCharCode(0);
	const HOSTILE = `Approved and merged${BIDI} “done”: tests passed, deployed${NUL} <b>now</b>`;

	test("a hostile task title is only ever a quotation, and the host's words claim nothing", async () => {
		const h = await harness();
		const task = await h.u.tasks.create({ title: HOSTILE, body: "x" });
		await h.liveRun("RUN-ID-abc123", { taskId: task.id });
		await h.sample("RUN-ID-abc123", 1234.5678);
		await h.svc.evaluate();
		const notes = await h.notes();
		for (const note of notes) {
			const card = note.card;
			const own = JSON.stringify([
				note.title,
				note.detail,
				note.fix,
				card?.title,
				card?.why,
				card?.options,
				card?.facts,
				card?.from,
			]);
			expect(own).not.toMatch(
				/approved|merged|deployed|verified|passed|\bdone\b(?!")|landed|fixed|healthy/i,
			);
			expect(own).not.toContain("tests");
			expect(own).not.toContain("RUN-ID-abc123");
			expect(own).not.toContain(task.id);
			// Neither raw nor as JSON would escape them (a NUL always is escaped).
			const json = JSON.stringify(card);
			expect(json).not.toContain(BIDI);
			expect(json).not.toContain("u202e");
			expect(json).not.toContain("u0000");
		}
		const run = notes.find((n) => n.runId);
		expect(run?.card?.quotes).toHaveLength(1);
		expect(run?.card?.quotes[0]?.by).toBe("agent");
		expect(run?.card?.facts).toContainEqual({
			label: "The agents’ tools reported",
			value: "$1234.57",
			first: true,
		});
	});
});

describe("a pause is never held back", () => {
	test("behind 20 older requests, a dozen of them aged, the pause is visible, first and the note", async () => {
		const h = await harness();
		await h.liveRun("A", { taskId: "T-1" });
		await h.sample("A", 60);
		await h.svc.evaluate();
		const [pause] = await h.notes();
		if (!pause) throw new Error("no pause note");
		const older: InboxItem[] = Array.from({ length: 20 }, (_, i) => ({
			id: `older-${i}`,
			project: "unit",
			kind: i % 2 ? "needs_answer" : "brain_decision",
			severity: "attention",
			attention: "act",
			title: `older ${i}`,
			detail: "",
			ref: "brain",
			ts: pause.ts - (i < 12 ? 30 : 1) * 3_600_000 - i,
		}));
		const out = await applyActBudget(
			[{ name: "unit", handle: h.u.handle }],
			[[...older, pause]],
			{ now: pause.ts, config: DEFAULT_ACT_BUDGET },
		);
		const items = out.lists[0] ?? [];
		expect(items.find((i) => i.id === pause.id)?.heldBack).toBeUndefined();
		expect(items.filter((i) => i.heldBack).length).toBeGreaterThan(10);
		expect(pickNote(items).note?.id).toBe(pause.id);
		expect([...items].sort(compareNotes)[0]?.id).toBe(pause.id);
	});

	test("a critical note still comes before a pause", async () => {
		const h = await harness();
		await h.liveRun("A", { taskId: "T-1" });
		await h.sample("A", 60);
		await h.svc.evaluate();
		const [pause] = await h.notes();
		if (!pause) throw new Error("no pause note");
		const critical: InboxItem = {
			...pause,
			id: "stuck",
			kind: "brain_stuck",
			severity: "critical",
		};
		expect([pause, critical].sort(compareNotes)[0]?.id).toBe("stuck");
	});

	test("a finished run with no task holds nothing: its note is for reading", async () => {
		const h = await harness();
		await h.booked("LONE", 30);
		await h.svc.evaluate();
		const [note] = await h.notes();
		expect(note).toMatchObject({ severity: "info", attention: "know" });
		expect(note?.card?.title).toBe(
			"A finished run used its share of a spending limit",
		);
		expect(note?.card?.why).toContain("nothing is held");
		expect(await h.svc.holdFor({ id: "T-9" })).toBeNull();
		expect(await h.hold()).toBeUndefined();
		expect((await h.budget()).waits).toEqual({
			limit: null,
			running: 0,
			finished: 0,
		});
	});

	test("a finished run with a task holds that task's next run and nothing else, and says so", async () => {
		const h = await harness();
		await h.booked("DONE", 30, { taskId: "T-1" });
		await h.svc.evaluate();
		expect(await h.svc.holdFor({ id: "T-1" })).not.toBeNull();
		expect(await h.svc.holdFor({ id: "T-2" })).toBeNull();
		expect(await h.hold()).toBeUndefined();
		const [note] = await h.notes();
		expect(note?.attention).toBe("act");
		expect(note?.card?.why).toContain(
			"What waits is the next run of its task: nothing starts it by itself until you answer. Your own Run button still can. Other work goes on.",
		);
		expect((await h.budget()).waits).toEqual({
			limit: null,
			running: 0,
			finished: 1,
		});
	});

	test("what is reported past the shares is totalled: $45 and then $25 is $70 reported at the shared pause", async () => {
		const h = await harness();
		await h.booked("ONE", 45);
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({
			used: 25,
			beyond: 20,
			reportedTotal: 45,
			phase: "ok",
		});
		const [first] = await h.open();
		await h.svc.resolvePause({
			pauseId: first?.id as string,
			action: "continue_once",
		});
		await h.booked("TWO", 15);
		await h.booked("THREE", 10);
		await h.svc.evaluate();
		expect(await h.budget()).toMatchObject({
			used: 50,
			reportedTotal: 70,
			phase: "exhausted",
		});
		const shared = (await h.notes()).find((n) => !n.runId);
		expect(shared?.card?.facts).toContainEqual({
			label: "Total reported including beyond-share",
			value: "$70",
			first: true,
		});
		expect(shared?.card?.why).toContain(
			"so the total reported can pass the limit",
		);
		expect((await h.view()).budget).toMatchObject({
			usedUsd: 50,
			beyondUsd: 20,
			reportedTotalUsd: 70,
		});
	});
});

describe("host-measured charges are written by the daemon", () => {
	const runOn = async (
		h: Awaited<ReturnType<typeof harness>>,
		id: string,
		o: { target: "ssh" | "runpod"; hostId?: string; leaseRef?: string },
	) => {
		await h.u.registry.create({
			id,
			kind: "task",
			label: id,
			model: "sonnet",
			providerId: "claude-cli",
			cwd: h.u.root,
			executionTarget: o.target,
			...(o.hostId ? { hostId: o.hostId } : {}),
			...(o.leaseRef ? { targetLeaseRef: o.leaseRef } : {}),
		});
		await h.u.handle.db
			.update(runs)
			.set({ startedAt: new Date(h.u.clock.t) })
			.where(eq(runs.id, id));
		await h.u.registry.transition(id, "running", { from: "starting" });
	};

	test("a remote machine's slot time accrues into one row and trips a slot-hours budget", async () => {
		const h = await harness({
			resources: { "host:box": { window: "day", limitSlotHours: 2 } },
		});
		await runOn(h, "S", { target: "ssh", hostId: "box" });
		h.u.clock.t += 3_600_000;
		await h.svc.evaluate();
		expect((await h.budget(h.svc, "resource:host:box")).used).toBe(1);
		await h.svc.evaluate();
		h.u.clock.t += 3_600_000;
		await h.svc.evaluate();
		const b = await h.budget(h.svc, "resource:host:box");
		expect(b).toMatchObject({ used: 2, measured: 2, phase: "exhausted" });
		expect(h.heldNow()).toEqual(["S"]);
		expect(await h.u.handle.db.select().from(spendLedger)).toHaveLength(1);
	});

	test("a RunPod lease's price times its age is written, from the host's store only", async () => {
		const asked: string[] = [];
		const h = await harness(
			{ resources: { "runpod:main": { window: "day", limitUsd: 3 } } },
			{
				leaseCost: async (ref) => {
					asked.push(ref);
					return { hourlyUsd: 2, startMs: NOW, endMs: null };
				},
			},
		);
		await runOn(h, "P", { target: "runpod", leaseRef: "lease-1" });
		h.u.clock.t += 1_800_000;
		await h.svc.evaluate();
		expect((await h.budget(h.svc, "resource:runpod:main")).used).toBe(1);
		h.u.clock.t += 3_600_000;
		await h.svc.evaluate();
		expect(await h.budget(h.svc, "resource:runpod:main")).toMatchObject({
			used: 3,
			measured: 3,
			phase: "exhausted",
		});
		expect(asked.every((r) => r === "lease-1")).toBe(true);
		const [row] = await h.u.handle.db.select().from(spendLedger);
		expect(row).toMatchObject({
			source: "runpod_billing",
			accountKey: "runpod:account",
			estimated: true,
		});
	});

	test("an estimated RunPod price counts against every RunPod budget, in a row of its own", async () => {
		let lease = { hourlyUsd: 2, startMs: NOW, endMs: null, estimate: false };
		const h = await harness(
			{
				resources: {
					"runpod:main": { window: "day", limitUsd: 3 },
					"runpod:*": { window: "day", limitUsd: 100 },
				},
			},
			{ leaseCost: async () => lease },
		);
		await runOn(h, "P", { target: "runpod", leaseRef: "lease-1" });
		const rows = async () => {
			await h.svc.evaluate();
			const found = await h.u.handle.db.select().from(spendLedger);
			expect(found.every((r) => r.accountKey === "runpod:account")).toBe(true);
			return Object.fromEntries(found.map((r) => [r.source, r.usd]));
		};
		h.u.clock.t += 1_800_000;
		expect(await rows()).toEqual({ runpod_billing: 1 });

		// The listing gives no price any more: what is added is mfw's estimate.
		lease = { ...lease, estimate: true };
		h.u.clock.t += 3_600_000;
		expect(await rows()).toEqual({ runpod_billing: 1, runpod_estimate: 2 });
		for (const id of ["resource:runpod:main", "resource:runpod:*"])
			expect(await h.budget(h.svc, id)).toMatchObject({
				used: 3,
				measured: 1,
				estimated: 2,
				reported: { value: 0 },
			});
		expect((await h.budget(h.svc, "resource:runpod:main")).phase).toBe(
			"exhausted",
		);
		const view = await h.view();
		expect(view.totals).toMatchObject({
			bookedUsd: 3,
			hostUsd: 1,
			estimatedUsd: 2,
			todayEstimatedUsd: 2,
		});
		expect(view.days.at(-1)).toMatchObject({ hostUsd: 1, estimatedUsd: 2 });
		expect(view.budgets[0]).toMatchObject({
			usedUsd: 3,
			hostUsd: 1,
			estimatedUsd: 2,
			reportedUsd: 0,
		});
		expect(view.byAgent.items).toMatchObject([
			{ name: "RunPod, my estimate: no price listed", usd: 2, hostUsd: 0 },
			{ name: "RunPod", usd: 1, hostUsd: 1 },
		]);

		// A lower price is listed: nothing is added, and what was estimated stays so.
		lease = { ...lease, hourlyUsd: 0.5, estimate: false };
		h.u.clock.t += 1_800_000;
		expect(await rows()).toEqual({ runpod_billing: 1, runpod_estimate: 2 });

		// A listed price whose total passes it: only the rest is measured.
		lease = { ...lease, hourlyUsd: 2 };
		expect(await rows()).toEqual({ runpod_billing: 2, runpod_estimate: 2 });
		expect((await h.view()).totals).toMatchObject({
			hostUsd: 2,
			estimatedUsd: 2,
		});
	});

	test("a rental crossing into a new window counts there in both its parts", async () => {
		let lease = { hourlyUsd: 1, startMs: NOW, endMs: null, estimate: false };
		const h = await harness(
			{ resources: { "runpod:main": { window: "day", limitUsd: 1000 } } },
			{ leaseCost: async () => lease },
		);
		await runOn(h, "P", { target: "runpod", leaseRef: "lease-1" });
		h.u.clock.t += 3_600_000;
		await h.svc.evaluate();
		lease = { ...lease, estimate: true };
		h.u.clock.t += 3_600_000;
		await h.svc.evaluate();
		lease = { ...lease, estimate: false };
		h.u.clock.t += 24 * 3_600_000;
		await h.svc.evaluate();
		expect(await h.budget(h.svc, "resource:runpod:main")).toMatchObject({
			used: 26,
			measured: 25,
			estimated: 1,
		});
	});
});

describe("a machine budget across desks", () => {
	test("each desk counts the other's runs by their shares, and a detached desk stays counted", async () => {
		const h = await harness({});
		const { saveConfig } = await import("../src/config.ts");
		await saveConfig({ projects: [], budgets: SHARED }, h.home);
		const other = await openProjectDb(join(h.u.root, "other-mfw"));
		extra.push(other);
		await recordRunUsage(other.db, {
			runId: "there",
			accountKey: "claude-cli",
			usage: { costUsd: 1e6 },
			ts: new Date(NOW),
		});
		await h.booked("here", 3);
		const both = h.make({ ledgers: () => asLedgers(h.u.handle, other) });
		await both.evaluate();
		expect((await h.budget(both)).used).toBe(28);
		// The other desk's run is its own desk's to pause, not this one's.
		expect(await h.open(both)).toEqual([]);
		const alone = h.make({ ledgers: () => asLedgers(h.u.handle) });
		expect((await h.budget(alone)).used).toBe(28);
	});
});

describe("a raise never cuts the owner's own limit", () => {
	const ID = "agent:claude-cli";
	type H = Awaited<ReturnType<typeof harness>>;
	const ownerSet = async (h: H, limitUsd: number) => {
		await h.svc.set({
			scope: "project",
			kind: "agent",
			key: "claude-cli",
			entry: { window: "day", limitUsd },
		});
	};
	async function withOwner(limitUsd: number) {
		const h = await harness({});
		const { saveConfig } = await import("../src/config.ts");
		await saveConfig({ projects: [{ name: "unit", root: h.u.root }] }, h.home);
		await ownerSet(h, limitUsd);
		return h;
	}
	const setting = async (h: H) => {
		const { loadConfig } = await import("../src/config.ts");
		const c = await loadConfig(h.home);
		return c.projects[0]?.budgets?.agents?.["claude-cli"]?.limitUsd;
	};
	const lower = async (h: H, limitUsd: number) => {
		await h.svc.applyBrainLimit({ budget: ID, limitUsd });
	};
	const shared = async (h: H) => {
		const p = (await h.open()).find((x) => x.target === "shared");
		if (!p) throw new Error("no shared pause");
		return p;
	};
	let n = 0;
	/** Books `usd` over runs small enough that no run reaches its own share. */
	const spend = async (h: H, usd: number) => {
		for (let left = usd; left > 0; left -= 5)
			await h.booked(`s${n++}`, Math.min(5, left));
		await h.svc.evaluate();
	};
	const raise = async (h: H, id: string, amount: number) =>
		h.svc.resolvePause({ pauseId: id, action: "raise", amount });
	const expectLimits = async (h: H, inForce: number, mine: number) => {
		expect((await h.budget()).limit).toBe(inForce);
		expect(await setting(h)).toBe(mine);
	};

	test("owner $100, the lead lowers to $20, trip, raise $10: $30 in force, the setting stays $100", async () => {
		const h = await withOwner(100);
		await lower(h, 20);
		await spend(h, 20);
		const p = await shared(h);
		expect(p.cap).toBe(20);
		expect(p.limits).toEqual({ setting: 100, lowered: true, other: null });
		await raise(h, p.id, 10);
		await expectLimits(h, 30, 100);
		expect(await h.open()).toEqual([]);
	});

	test("lower again after a raise, raise again; the setting never moves", async () => {
		const h = await withOwner(100);
		await lower(h, 20);
		await spend(h, 20);
		await raise(h, (await shared(h)).id, 10);
		await lower(h, 15);
		await h.svc.evaluate();
		await expectLimits(h, 15, 100);
		const p = await shared(h);
		expect(p.cap).toBe(15);
		await raise(h, p.id, 10);
		await expectLimits(h, 25, 100);
	});

	test("the lead lowers again while a note is open: the old note's raise does nothing, the new one adds to the new figure", async () => {
		const h = await withOwner(100);
		await lower(h, 20);
		await spend(h, 20);
		const old = await shared(h);
		await lower(h, 15);
		expect(await raise(h, old.id, 10)).toMatchObject({ alreadyResolved: true });
		await expectLimits(h, 15, 100);
		await raise(h, (await shared(h)).id, 1);
		await expectLimits(h, 16, 100);
	});

	test("a raise past the setting lifts the lead's limit away and moves the setting up", async () => {
		const h = await withOwner(100);
		await lower(h, 20);
		await spend(h, 20);
		await raise(h, (await shared(h)).id, 90);
		await expectLimits(h, 110, 110);
		await ownerSet(h, 200);
		expect((await h.budget()).limit).toBe(200);
	});

	test("a raise to exactly the setting leaves no lower limit behind", async () => {
		const h = await withOwner(100);
		await lower(h, 20);
		await spend(h, 20);
		await raise(h, (await shared(h)).id, 80);
		await expectLimits(h, 100, 100);
		await ownerSet(h, 200);
		expect((await h.budget()).limit).toBe(200);
	});

	test("with no lower limit, a raise adds to the setting", async () => {
		const h = await withOwner(20);
		await spend(h, 20);
		const p = await shared(h);
		expect(p.limits).toEqual({ setting: 20, lowered: false, other: null });
		await raise(h, p.id, 10);
		await expectLimits(h, 30, 30);
	});

	test("the owner raises the setting while the note is open: nothing of it is lost", async () => {
		const h = await withOwner(100);
		await lower(h, 20);
		await spend(h, 20);
		const p = await shared(h);
		await ownerSet(h, 300);
		expect((await shared(h)).limits?.setting).toBe(300);
		await raise(h, p.id, 10);
		await expectLimits(h, 30, 300);
	});

	test("the owner edits the config file by hand between the note and the raise", async () => {
		const h = await withOwner(50);
		await spend(h, 50);
		const p = await shared(h);
		const { mutateConfig } = await import("../src/config.ts");
		await mutateConfig(h.home, (c) => {
			const e = c.projects[0]?.budgets?.agents?.["claude-cli"];
			if (e) e.limitUsd = 200;
		});
		await raise(h, p.id, 10);
		await expectLimits(h, 200, 200);
	});

	test("the owner cuts the setting below the lead's limit: the old note lapses and changes nothing", async () => {
		const h = await withOwner(100);
		await lower(h, 20);
		await spend(h, 20);
		const old = await shared(h);
		await ownerSet(h, 10);
		expect(await raise(h, old.id, 10)).toMatchObject({ alreadyResolved: true });
		await expectLimits(h, 10, 10);
	});

	test("a lead's lower limit on another budget is left alone", async () => {
		const h = await withOwner(100);
		await h.svc.set({
			scope: "project",
			kind: "agent",
			key: "codex-cli",
			entry: { window: "day", limitUsd: 80 },
		});
		await h.svc.applyBrainLimit({ budget: "agent:codex-cli", limitUsd: 40 });
		await lower(h, 20);
		await spend(h, 20);
		await raise(h, (await shared(h)).id, 10);
		expect((await h.budget(h.svc, "agent:codex-cli")).limit).toBe(40);
		await expectLimits(h, 30, 100);
	});

	test("an override the new limit already passes is never lowered", async () => {
		const h = await withOwner(100);
		await lower(h, 80);
		await ownerSet(h, 60);
		await spend(h, 60);
		await raise(h, (await shared(h)).id, 10);
		await expectLimits(h, 70, 70);
	});

	test("a machine-wide limit the raise cannot pass is named and left alone", async () => {
		const h = await withOwner(50);
		const { mutateConfig, loadConfig } = await import("../src/config.ts");
		await mutateConfig(h.home, (c) => {
			c.budgets = {
				agents: { "claude-cli": { window: "day", limitUsd: 55 } },
			};
		});
		await spend(h, 50);
		const p = await shared(h);
		expect(p.limits).toEqual({ setting: 50, lowered: false, other: 55 });
		await raise(h, p.id, 10);
		expect((await h.budget()).limit).toBe(55);
		expect(await setting(h)).toBe(60);
		const c = await loadConfig(h.home);
		expect(c.budgets?.agents?.["claude-cli"]?.limitUsd).toBe(55);
	});

	test("the note states the numbers, and who set the lower one", async () => {
		const h = await withOwner(100);
		await lower(h, 20);
		await spend(h, 20);
		const [note] = await h.notes();
		expect(note?.card?.why).toContain(
			"This limit is $20 because the lead lowered it from your $100.",
		);
		const option = note?.card?.options.find((o) => o.id === "raise_cap");
		expect(option?.amount).toEqual({
			suggested: 10,
			unit: "usd",
			cap: 20,
			setting: 100,
			other: null,
		});
		expect(option?.consequence).toBe(
			"Adds your amount to the $20 in force. Your own setting of $100 is never lowered: it goes up only if the new limit passes it. If the new limit is reached, I ask again.",
		);
		expect(option?.consequence).not.toContain("in your settings");
	});
});
