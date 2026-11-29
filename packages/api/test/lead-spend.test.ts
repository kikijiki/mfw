import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TokenPrincipal } from "@mfw/daemon/auth/service";
import { TOKEN_SCOPES } from "@mfw/daemon/auth/tokens";
import { spendViewSchema } from "@mfw/daemon/lead/spend";
import { visibleSources } from "@mfw/daemon/lead/spend-source";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { recordSpend } from "@mfw/db/spend";
import { createCaller } from "../src/root.ts";
import {
	OWNER_ONLY_PROCEDURES,
	TOKEN_PROCEDURES,
	tokenRefusal,
} from "../src/token-access.ts";

/** `lead.spend` through the real router over two real ledgers. */

const cleanups: (() => Promise<void>)[] = [];
let harbor: ProjectDbHandle;
let orders: ProjectDbHandle;
let orchestrator: Orchestrator;
let api: ReturnType<typeof createCaller>;

const budget = (id: string, scope: string, limit: number, used: number) => ({
	id,
	scope,
	unit: "usd",
	window: "week",
	limit,
	used,
	fraction: used / limit,
	windowStart: Date.now() - 86_400_000,
	windowResetsAt: Date.now() + 5 * 86_400_000,
});

const fake = (
	name: string,
	handle: ProjectDbHandle,
	budgets: ReturnType<typeof budget>[],
	live: { id: string; cost: number }[] = [],
) =>
	({
		name,
		handle,
		tasks: { titles: () => new Map([["T-1", `Card in ${name}`]]) },
		registry: {
			list: async () =>
				live.map((r) => ({
					id: r.id,
					kind: "task",
					taskId: "T-1",
					label: "worker",
					usageLive: { costUsd: r.cost },
				})),
		},
		budgets: { list: async () => budgets },
	}) as unknown as ProjectServices;

beforeAll(async () => {
	for (const which of ["harbor", "orders"]) {
		const dir = await mkdtemp(join(tmpdir(), `mfw-spend-api-${which}-`));
		const h = await openProjectDb(dir);
		cleanups.push(async () => {
			h.close();
			await rm(dir, { recursive: true, force: true });
		});
		if (which === "harbor") harbor = h;
		else orders = h;
	}
	const at = new Date();
	await recordSpend(harbor.db, {
		kind: "agent",
		accountKey: "claude-cli",
		source: "run_usage",
		runId: "h1",
		taskId: "T-1",
		usd: 3,
		ts: at,
	});
	await recordSpend(orders.db, {
		kind: "agent",
		accountKey: "codex-cli",
		source: "run_usage",
		runId: "o1",
		taskId: "T-1",
		usd: 4,
		ts: at,
	});
	const harborSvc = fake(
		"harbor",
		harbor,
		[budget("brain", "project", 10, 3)],
		[{ id: "live-1", cost: 0.5 }],
	);
	const ordersSvc = fake("orders", orders, []);
	orchestrator = {
		list: () => [harborSvc, ordersSvc],
		get: (n: string) => (n === "harbor" ? harborSvc : ordersSvc),
	} as unknown as Orchestrator;
	api = createCaller({ orchestrator });
});

afterAll(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const tz = { tzOffsetMinutes: -new Date().getTimezoneOffset() };

describe("lead.spend", () => {
	test("one desk: its own ledger, valid against the schema, booked and running apart", async () => {
		const v = await api.lead.spend({ project: "harbor", days: 7, ...tz });
		expect(spendViewSchema.safeParse(v).success).toBe(true);
		expect(v.scope).toBe("project");
		expect(v.totals.bookedUsd).toBe(3);
		expect(v.running.usd).toBe(0.5);
		expect(v.budget).toMatchObject({ limitUsd: 10, usedUsd: 3, fraction: 0.3 });
		expect(v.byTask.items[0]?.title).toBe("Card in harbor");
		expect(v.byProject).toBeNull();
	});

	test("the room sums every desk the caller may see", async () => {
		const v = await api.lead.spend({ room: true, days: 7, ...tz });
		expect(v.scope).toBe("room");
		expect(v.totals.bookedUsd).toBe(7);
		expect(v.byProject?.map((p) => p.project)).toEqual(["orders", "harbor"]);
	});

	test("exactly one of project or room", async () => {
		await expect(
			api.lead.spend({ days: 7, ...tz } as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.lead.spend({ project: "harbor", room: true, days: 7, ...tz }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("an unknown desk is NOT_FOUND", async () => {
		await expect(
			api.lead.spend({ project: "nope", days: 7, ...tz }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("the offset and the day count are bounded", async () => {
		await expect(
			api.lead.spend({ project: "harbor", days: 7, tzOffsetMinutes: 900 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.lead.spend({ project: "harbor", days: 0, ...tz }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.lead.spend({ project: "harbor", days: 32, ...tz }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.lead.spend({ project: "harbor", days: 7, tzOffsetMinutes: 1.5 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("lead.spend: who may call it, and what the room may sum", () => {
	const token = (project: string | null): TokenPrincipal => ({
		kind: "token",
		id: "token:t1",
		tokenId: "t1",
		name: "t",
		scopes: TOKEN_SCOPES,
		project,
		projectRef: project === null ? null : `ref:${project}`,
	});

	test("owner-only in the manifest: no token scope reaches it", () => {
		expect(OWNER_ONLY_PROCEDURES.has("lead.spend")).toBe(true);
		expect(TOKEN_PROCEDURES.has("lead.spend")).toBe(false);
		expect(
			tokenRefusal(token(null), "lead.spend", { room: true }),
		).not.toBeNull();
		expect(
			tokenRefusal(token("harbor"), "lead.spend", { project: "harbor" }),
		).not.toBeNull();
	});

	test("a token, the brain and an anonymous caller are refused through the router", async () => {
		const input = { room: true as const, days: 7, ...tz };
		await expect(
			createCaller({ orchestrator, principal: token(null) }).lead.spend(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			createCaller({
				orchestrator,
				principal: {
					kind: "brain",
					id: "brain:r1",
					runId: "r1",
					project: "harbor",
					sessionId: "s1",
				},
			}).lead.spend(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			createCaller({ orchestrator, principal: null }).lead.spend(input),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("a caller bound to one desk would see that desk and no other (the second lock)", () => {
		const all = [{ name: "harbor" }, { name: "orders" }, { name: "tide" }];
		expect(visibleSources({ kind: "owner" }, all)).toEqual(all);
		expect(visibleSources({ kind: "token", project: null }, all)).toEqual(all);
		expect(visibleSources({ kind: "token", project: "orders" }, all)).toEqual([
			{ name: "orders" },
		]);
		expect(visibleSources({ kind: "brain", project: "harbor" }, all)).toEqual([
			{ name: "harbor" },
		]);
		expect(visibleSources({ kind: "token", project: "gone" }, all)).toEqual([]);
	});
});
