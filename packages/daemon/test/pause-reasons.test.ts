import { afterEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { recordBrainUsage } from "@mfw/db/spend";
import { AUTH_HOLD_REASON } from "../src/auth-failure.ts";
import { BudgetService } from "../src/budgets.ts";
import {
	budgetEntrySchema,
	budgetsSchema,
	mutateConfig,
	parseConfigText,
	type StoredBudgets,
} from "../src/config.ts";
import { silentLogger } from "../src/log.ts";
import { USAGE_HOLD_PREFIX } from "../src/provider-holds.ts";
import { type BrainUnit, brainUnit } from "./support/brain-unit.ts";
import { openTestBudgetStores } from "./support/host-ledger.ts";
import { OWNER } from "./support/owner.ts";

/**
 * Anything the owner and mfw can both hold keeps each reason apart: whoever
 * releases removes its own and no other, in every order, across a restart,
 * and when a spending window rolls over. Real database, lead runtime, action
 * executor, budget service and provider hold store.
 */

const NOW = Date.UTC(2027, 0, 20, 12);

let u: BrainUnit | undefined;
afterEach(async () => {
	await u?.cleanup();
	u = undefined;
});

async function harness(budgets: StoredBudgets) {
	u = await brainUnit();
	const unit = u;
	unit.clock.t = NOW;
	const home = join(unit.root, "home");
	await mkdir(home, { recursive: true });
	await mutateConfig(home, (c) => {
		c.projects.push({ name: "unit", root: unit.root, budgets });
	});
	const stores = await openTestBudgetStores(home, () => unit.clock.t);
	/** A budget service as a boot builds it: a new one is a restart. */
	const boot = () =>
		new BudgetService({
			handle: unit.handle,
			bus: unit.bus,
			log: silentLogger(),
			mfwHome: home,
			project: "unit",
			ref: "unit",
			holds: stores.holds,
			windows: stores.windows,
			registry: unit.registry,
			stopRun: async () => {},
			holdRun: async () => {},
			pauseBrain: (p) => unit.runtime.setBudgetPause(p),
			now: () => unit.clock.t,
		});
	const leadSpends = async (costUsd: number) => {
		await unit.runtime.tick();
		const session = await unit.runtime.currentSession();
		await recordBrainUsage(unit.handle.db, {
			runId: `turn-${costUsd}`,
			accountKey: "claude-cli",
			brainSessionId: session?.id ?? "",
			cumulative: { costUsd },
			previous: null,
			ts: new Date(unit.clock.t),
		});
	};
	return { unit, home, holds: stores.holds, boot, leadSpends };
}

const LEAD: StoredBudgets = { brain: { window: "day", limitUsd: 10 } };

/** What can happen to the lead's two holds. */
const STEPS = ["owner pauses", "budget trips", "restart"] as const;
const ENDS = ["raise", "continue_once", "rollover", "limit moved"] as const;

function orderings<T>(items: readonly T[]): T[][] {
	if (items.length <= 1) return [[...items]];
	return items.flatMap((head, i) =>
		orderings([...items.slice(0, i), ...items.slice(i + 1)]).map((tail) => [
			head,
			...tail,
		]),
	);
}

describe("the lead: the owner's pause and the budget's are separate", () => {
	for (const order of orderings(STEPS))
		for (const end of ENDS)
			test(`${order.join(", then ")}; the budget's hold ends by ${end}`, async () => {
				const h = await harness(LEAD);
				let svc = h.boot();
				for (const step of order) {
					if (step === "owner pauses") await h.unit.runtime.setPaused(true);
					else if (step === "restart") svc = h.boot();
					else {
						await h.leadSpends(12);
						await svc.evaluate();
					}
				}
				await svc.evaluate();
				expect(await h.unit.runtime.holds()).toEqual(["owner", "budget"]);
				const [pause] = await svc.pausesForInbox();
				if (end === "raise" || end === "continue_once")
					await svc.resolvePause({
						by: OWNER,
						pauseId: pause?.id as string,
						action: end,
						...(end === "raise" ? { amount: 100 } : {}),
					});
				else if (end === "rollover") h.unit.advance(86_400_000);
				else
					await svc.set({
						by: OWNER,
						scope: "project",
						kind: "brain",
						key: "brain",
						entry: { window: "day", limitUsd: 500 },
					});
				await svc.evaluate();
				expect(await h.unit.runtime.holds()).toEqual(["owner"]);
				svc = h.boot();
				await svc.evaluate();
				expect(await h.unit.runtime.holds()).toEqual(["owner"]);
				expect((await h.unit.runtime.tick()).state).toBe("paused");
				// Only the owner's resume lifts the owner's hold.
				await h.unit.runtime.setPaused(false);
				expect(await h.unit.runtime.holds()).toEqual([]);
			});

	test("the owner's resume leaves the budget's hold, and the view says so", async () => {
		const h = await harness(LEAD);
		const svc = h.boot();
		await h.unit.runtime.setPaused(true);
		await h.leadSpends(12);
		await svc.evaluate();
		await h.unit.runtime.setPaused(false);
		expect(await h.unit.runtime.holds()).toEqual(["budget"]);
		const view = await h.unit.runtime.view();
		expect(view.holds).toEqual(["budget"]);
		expect(view.session?.status).toBe("paused");
		expect((await h.unit.runtime.tick()).state).toBe("paused");
	});

	test("an owner's pause outlives a turn that ends, a failed circuit and its retry", async () => {
		const h = await harness(LEAD);
		await h.unit.runtime.tick();
		await h.unit.human("go");
		expect((await h.unit.runtime.tick()).state).toBe("started");
		await h.unit.runtime.setPaused(true);
		await h.unit.endRun(h.unit.launched.at(-1)?.runId ?? "", {
			state: "failed",
			exitCode: 1,
		});
		await h.unit.runtime.tick();
		expect(await h.unit.runtime.holds()).toEqual(["owner"]);
		await h.unit.runtime.resetCircuit();
		expect((await h.unit.runtime.tick()).state).toBe("paused");
	});

	test("a pause pressed before the lead has a session is kept", async () => {
		const h = await harness(LEAD);
		await h.unit.runtime.setPaused(true);
		expect((await h.unit.runtime.tick()).state).toBe("paused");
	});
});

describe("tasks: the owner's pause and the lead's reasons are separate", () => {
	async function tasks() {
		const h = await harness({});
		const task = await h.unit.tasks.create({
			title: "t",
			body: "x",
			status: "ready",
		});
		const executor = h.unit.runtime.executor;
		const owner = (paused: boolean) =>
			executor.setHumanHolds({
				taskIds: [task.id],
				paused,
				reason: "owner",
				decisionId: 1,
			});
		/** The lead's own `pause` / `resume` effect, as an accepted action runs it. */
		const lead = (tool: "pause" | "resume") =>
			(
				executor as unknown as {
					pauseResume(
						row: { tool: string; id: string },
						args: object,
					): Promise<Record<string, unknown>>;
				}
			).pauseResume({ tool, id: "a1" }, { taskIds: [task.id] });
		const reasons = async () =>
			((await executor.holds())[task.id] ?? []).map((x) => x.by);
		return { h, task, executor, owner, lead, reasons };
	}

	test("the lead's pause and resume never replace or lift the owner's", async () => {
		const t = await tasks();
		await t.owner(true);
		await t.lead("pause");
		expect(await t.reasons()).toEqual(["human", "pause"]);
		expect(await t.lead("resume")).toMatchObject({
			stillPausedByOwner: [t.task.id],
		});
		expect(await t.reasons()).toEqual(["human"]);
	});

	test("the owner's resume lifts the owner's alone, whichever came first", async () => {
		const t = await tasks();
		await t.lead("pause");
		await t.owner(true);
		await t.owner(false);
		expect(await t.reasons()).toEqual(["pause"]);
	});

	test("the lead's resume of a task only the owner paused is refused", async () => {
		const t = await tasks();
		await t.owner(true);
		const checked = await t.h.unit.runtime.actions.check("resume", {
			taskIds: [t.task.id],
			rationale: "go",
		});
		expect(checked).toMatchObject({
			ok: false,
			rejection: { code: "owner_paused" },
		});
	});

	test("the owner's override of the lead's pause or resume touches only what it names", async () => {
		const t = await tasks();
		await t.owner(true);
		await t.lead("pause");
		await t.executor.releaseHolds([t.task.id]);
		expect(await t.reasons()).toEqual(["human"]);
		await t.owner(false);
		// Overriding a lead resume is the owner holding it: the lead cannot lift it.
		await t.executor.addHolds([t.task.id], "held again", "override-1");
		await t.lead("resume");
		expect(await t.reasons()).toEqual(["human"]);
	});

	test("two writers at once lose neither reason", async () => {
		const t = await tasks();
		await Promise.all([t.owner(true), t.lead("pause")]);
		expect(await t.reasons()).toEqual(["human", "pause"]);
	});
});

describe("provider accounts: every hold is its own", () => {
	const KEY = "claude-cli";
	const later = (h: number) => NOW + h * 3_600_000;
	const reasons = async (holds: Awaited<ReturnType<typeof harness>>["holds"]) =>
		((await holds.activeAll())[KEY] ?? []).map((x) => x.reason).sort();

	const PLACE = {
		budget: { until: later(2), reason: "budget", project: "unit" },
		other: { until: later(3), reason: "budget", project: "second" },
		auth: { until: later(24), reason: AUTH_HOLD_REASON },
		limit: { until: later(1), reason: "rate-limited run r1" },
		usage: { until: later(5), reason: `${USAGE_HOLD_PREFIX}: weekly` },
	};

	for (const order of [
		["budget", "other", "auth", "limit", "usage"],
		["usage", "limit", "auth", "other", "budget"],
		["auth", "budget", "usage", "other", "limit"],
	] as const)
		test(`placed ${order.join(", ")}: all are kept, and each release takes one`, async () => {
			const h = await harness({});
			for (const which of order) await h.holds.hold(KEY, PLACE[which]);
			const all = Object.values(PLACE)
				.map((p) => p.reason)
				.sort();
			expect(await reasons(h.holds)).toEqual(all);
			expect((await h.holds.active())[KEY]?.until).toBe(later(24));
			await h.holds.clear(KEY, { source: "usage" });
			expect(await reasons(h.holds)).toHaveLength(4);
			await h.holds.clear(KEY, { source: "budget", project: "unit" });
			expect(await reasons(h.holds)).toEqual(
				[AUTH_HOLD_REASON, "budget", "rate-limited run r1"].sort(),
			);
			expect((await h.holds.active())[KEY]?.until).toBe(later(24));
		});

	test("a budget that turns its window lifts its own hold only", async () => {
		const h = await harness({
			agents: { [KEY]: { window: "hour", limitUsd: 5, runShare: 1 } },
		});
		const svc = h.boot();
		await h.holds.hold(KEY, PLACE.auth);
		await h.leadSpends(6);
		await svc.evaluate();
		expect(await reasons(h.holds)).toEqual([AUTH_HOLD_REASON, "budget"].sort());
		expect((await svc.list()).find((b) => b.key === KEY)?.held).toBe(true);
		h.unit.advance(3_600_000);
		await svc.evaluate();
		expect(await reasons(h.holds)).toEqual([AUTH_HOLD_REASON]);
	});
});

describe("budget config", () => {
	test("an unknown key is refused by name, wherever a budget is read or written", () => {
		const entry = { window: "day", limitUsd: 5, liveRunPolicy: "stop" };
		const named = /unknown budget key liveRunPolicy; valid keys: /;
		expect(() => budgetEntrySchema.parse(entry)).toThrow(named);
		expect(() => budgetsSchema.parse({ brain: entry })).toThrow(named);
		expect(() =>
			parseConfigText(
				JSON.stringify({ projects: [], budgets: { brain: entry } }),
			),
		).toThrow(named);
		expect(() => budgetsSchema.parse({ agent: {} })).toThrow(
			/unknown budgets key agent; valid keys: agents, brain, resources/,
		);
	});

	test("a config that cannot be read drops no limit: the chokepoint refuses", async () => {
		const h = await harness(LEAD);
		const svc = h.boot();
		const path = join(h.home, "config.json");
		const text = await Bun.file(path).text();
		await Bun.write(
			path,
			text.replace('"window"', '"liveRunPolicy": "stop",\n"window"'),
		);
		await expect(
			svc.admit(
				{ runId: null, kind: "brain", accountKey: "claude-cli", taskId: null },
				{ ownerConfirmed: false, record: false },
			),
		).rejects.toThrow(/unknown budget key liveRunPolicy/);
	});
});
