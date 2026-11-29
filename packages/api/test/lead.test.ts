import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TokenPrincipal } from "@mfw/daemon/auth/service";
import { TOKEN_SCOPES } from "@mfw/daemon/auth/tokens";
import type { InboxItem } from "@mfw/daemon/inbox";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { engineKv, events } from "@mfw/db/schema";
import { createCaller } from "../src/root.ts";
import {
	OWNER_ONLY_PROCEDURES,
	TOKEN_PROCEDURES,
	tokenRefusal,
} from "../src/token-access.ts";

const opened: { root: string; handle: ProjectDbHandle }[] = [];
afterEach(async () => {
	for (const { root, handle } of opened.splice(0)) {
		handle.close();
		await rm(root, { recursive: true, force: true });
	}
});

interface Fixture {
	items?: InboxItem[];
	tasks?: {
		id: string;
		title: string;
		status: string;
		parent?: string | null;
	}[];
	edges?: { from: string; to: string }[];
	runs?: { id: string; taskId: string | null; kind?: string }[];
	brain?: Record<string, unknown>;
	budgets?: {
		unit: string;
		limit: number;
		used: number;
		measured?: number;
		fraction: number;
		window: string;
		windowStart?: number;
	}[];
	stalledForMs?: number;
}

const item = (over: Partial<InboxItem> & { id: string }): InboxItem => ({
	project: "alpha",
	kind: "review",
	severity: "attention",
	attention: "act",
	title: "Review the sync",
	detail: "",
	ref: "task:T-1",
	ts: 1_000,
	...over,
});

async function setup(fx: Fixture = {}) {
	const root = await mkdtemp(join(tmpdir(), "mfw-lead-"));
	const handle = await openProjectDb(join(root, ".mfw"));
	opened.push({ root, handle });
	const calls = { list: 0, get: 0, getSpec: 0 };
	const tasks = fx.tasks ?? [];
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const svc = {
		name: "alpha",
		integrationBranch: "trunk",
		handle,
		inbox: { list: async () => fx.items ?? [] },
		budgets: {
			list: async () =>
				(fx.budgets ?? []).map((b, i) => ({
					id: `b${i}`,
					scope: "project",
					windowStart: 0,
					windowResetsAt: 4_000_000_000_000,
					...b,
				})),
		},
		tasks: {
			graph: async () => ({
				nodes: tasks.map((t) => ({
					id: t.id,
					title: t.title,
					status: t.status,
				})),
				edges: fx.edges ?? [],
			}),
			titles: (ids: Iterable<string>) => {
				const out = new Map<string, string>();
				for (const id of ids) {
					const t = byId.get(id);
					if (t) out.set(id, t.title);
				}
				return out;
			},
			get: async (id: string) => {
				calls.get++;
				const t = byId.get(id);
				return t ? { parentId: t.parent ?? null } : null;
			},
			// A body read would come through one of these. A glance must not.
			list: async () => {
				calls.list++;
				throw new Error("glance read the task list");
			},
			getSpec: async () => {
				calls.getSpec++;
				throw new Error("glance read a spec");
			},
		},
		registry: {
			list: async () =>
				(fx.runs ?? []).map((r) => ({
					id: r.id,
					kind: r.kind ?? "task",
					taskId: r.taskId,
					state: "running",
					label: "worker",
					model: "m",
					providerId: "p",
					routing: null,
					reasoningEffort: null,
					attempt: 1,
					activity: "working",
					activityDetail: null,
					scopeSample: null,
					capabilities: { verified: true, steer: true },
					usageLive: null,
					startedAt: new Date(2_000),
				})),
		},
		brainRuntime: {
			view: async () => fx.brain ?? { enabled: true, session: null },
			chat: { view: async () => ({ pending: 0 }) },
			directions: { list: async () => [] },
		},
		events: {
			latestSeq: async () => {
				const rows = await handle.db.select({ s: events.seq }).from(events);
				return rows.reduce((m, r) => Math.max(m, r.s), 0);
			},
		},
		supervisor: {
			stats: {
				lastPassAt: fx.stalledForMs ? Date.now() - fx.stalledForMs : Date.now(),
			},
		},
	} as unknown as ProjectServices;
	const orchestrator = {
		list: () => [svc],
		get: (name: string) => {
			if (name !== "alpha") throw new Error(`no project ${name}`);
			return svc;
		},
	} as unknown as Orchestrator;
	return { api: createCaller({ orchestrator }), handle, calls, orchestrator };
}

const merge = (handle: ProjectDbHandle, taskId: string, ts = Date.now()) =>
	handle.db.insert(events).values({
		ts: new Date(ts),
		type: "merge.completed",
		taskId,
		runId: `R-${taskId}`,
		payload: { sha: "abc123" },
	});

const text = (spans: { text: string }[]) => spans.map((s) => s.text).join("");

describe("lead.glance", () => {
	test("a calm day: counts, narration, presence inputs and the note", async () => {
		const { api, handle } = await setup({
			tasks: [
				{ id: "T-1", title: "The delivery worker", status: "done" },
				{
					id: "T-2",
					title: "Retry queue",
					status: "in_progress",
					parent: "E-1",
				},
				{ id: "T-3", title: "Backoff", status: "in_progress", parent: "E-1" },
				{ id: "E-1", title: "Delivery", status: "in_progress" },
			],
			runs: [
				{ id: "R-2", taskId: "T-2" },
				{ id: "R-3", taskId: "T-3" },
				{ id: "R-brain", taskId: null, kind: "brain" },
			],
			items: [item({ id: "review:1", title: "Review the sync" })],
		});
		await merge(handle, "T-1");
		const g = await api.lead.glance({ project: "alpha", localHour: 8 });
		expect(g.greeting).toBe("Morning.");
		expect(g.counts).toEqual({
			working: 2,
			reviewsWaiting: 0,
			unfinished: 0,
			needsYou: 1,
			heldBack: 0,
			landedSince: 1,
			failedSince: 0,
		});
		expect(text(g.narration.spans)).toBe(
			"Landed this week: \u201cThe delivery worker\u201d. Two agents are at work in \u201cDelivery\u201d. I need one small thing from you, whenever you have a minute.",
		);
		expect(g.narration.tone).toBe("calm");
		expect(g.note?.id).toBe("review:1");
		expect(g.folded).toBe(0);
		expect(g.presence).toMatchObject({
			liveRuns: 2,
			actItems: 1,
			breakerOpen: false,
			stuckItem: false,
		});
		expect(g.spend.claim).toBe("agent-reported");
		expect(g.spend.budget).toBeNull();
		expect(g.latestSeq).toBeGreaterThan(0);
	});

	test("works with the brain off", async () => {
		const { api } = await setup({
			brain: { enabled: false, session: null },
			tasks: [{ id: "T-1", title: "Idle", status: "backlog" }],
		});
		const g = await api.lead.glance({ project: "alpha" });
		expect(g.presence.brain).toMatchObject({ enabled: false, state: "off" });
		expect(text(g.narration.spans)).toBe("Nothing to report.");
	});

	test("the cursor is read from engine_kv, 0 when absent, and narrows 'since'", async () => {
		const { api, handle } = await setup({
			tasks: [
				{ id: "T-1", title: "One", status: "done" },
				{ id: "T-2", title: "Two", status: "done" },
			],
		});
		await merge(handle, "T-1");
		await merge(handle, "T-2");
		const before = await api.lead.glance({ project: "alpha" });
		expect(before.cursor).toBe(0);
		expect(before.cursorAt).toBeNull();
		expect(before.counts.landedSince).toBe(2);
		const looked = new Date("2026-11-24T18:40:00Z");
		await handle.db.insert(engineKv).values({
			key: "owner_seen_seq",
			value: { seq: before.latestSeq },
			updatedAt: looked,
		});
		const after = await api.lead.glance({ project: "alpha" });
		expect(after.cursor).toBe(before.latestSeq);
		expect(after.cursorAt).toBe(looked.getTime());
		expect(after.counts.landedSince).toBe(0);
		await merge(handle, "T-2");
		expect(
			(await api.lead.glance({ project: "alpha" })).counts.landedSince,
		).toBe(1);
	});

	test("a corrupt cursor reads as 0", async () => {
		const { api, handle } = await setup();
		await handle.db.insert(engineKv).values({
			key: "owner_seen_seq",
			value: { seq: "nine" },
			updatedAt: new Date(),
		});
		expect((await api.lead.glance({ project: "alpha" })).cursor).toBe(0);
	});

	test("merges older than a week are not 'since you left'", async () => {
		const { api, handle } = await setup({
			tasks: [{ id: "T-1", title: "Old", status: "done" }],
		});
		await merge(handle, "T-1", Date.now() - 8 * 86_400_000);
		expect(
			(await api.lead.glance({ project: "alpha" })).counts.landedSince,
		).toBe(0);
	});

	test("failed runs since are counted from run.state_changed", async () => {
		const { api, handle } = await setup();
		for (const to of ["failed", "finalize_error", "completed"])
			await handle.db.insert(events).values({
				ts: new Date(),
				type: "run.state_changed",
				runId: `R-${to}`,
				payload: { from: "running", to },
			});
		const g = await api.lead.glance({ project: "alpha" });
		expect(g.counts.failedSince).toBe(2);
		expect(text(g.narration.spans)).toContain("Two runs failed");
	});

	test("a failed run counts only while recent and with no later landing on its task", async () => {
		const { api, handle } = await setup({
			tasks: [{ id: "T-1", title: "Sync", status: "in_progress" }],
		});
		const failed = (taskId: string | null, ts: number, id: string) =>
			handle.db.insert(events).values({
				ts: new Date(ts),
				type: "run.state_changed",
				taskId,
				runId: id,
				payload: { from: "running", to: "failed" },
			});
		const now = Date.now();
		await failed("T-old", now - 30 * 3_600_000, "R-old"); // too old
		await failed("T-ok", now - 3_600_000, "R-ok"); // resolved below
		await failed("T-1", now - 3_600_000, "R-1"); // unresolved
		await failed(null, now - 3_600_000, "R-null"); // no task: unresolved
		await merge(handle, "T-ok");
		const g = await api.lead.glance({ project: "alpha" });
		expect(g.counts.failedSince).toBe(2);
		expect(text(g.narration.spans)).toContain(
			"Two runs failed in the last day.",
		);
		expect(g.narration.tone).toBe("attention");
		expect(text(g.meeting.spans)).toContain("Two runs failed in the last day");
	});

	test("without a cursor the landed count says this week; with one it is anchored", async () => {
		const { api, handle } = await setup({
			tasks: [{ id: "T-1", title: "One", status: "done" }],
		});
		for (const id of ["T-1", "T-2", "T-3"]) await merge(handle, id);
		const before = await api.lead.glance({ project: "alpha", localHour: 14 });
		expect(text(before.narration.spans)).toContain(
			"Three tasks landed this week.",
		);
		await handle.db.insert(engineKv).values({
			key: "owner_seen_seq",
			value: { seq: 1 },
			updatedAt: new Date(),
		});
		const after = await api.lead.glance({ project: "alpha", localHour: 14 });
		expect(text(after.narration.spans)).toContain(
			"tasks landed since you last looked.",
		);
	});

	test("overnight only when the landing was in the owner's small hours", async () => {
		const { api, handle } = await setup({
			tasks: [{ id: "T-1", title: "Webhooks", status: "done" }],
		});
		const ts = Date.now() - 3_600_000;
		await merge(handle, "T-1", ts);
		const hourAt = (t: number) => new Date(t).getHours();
		const shiftFor = (target: number) =>
			(((target - hourAt(ts) + hourAt(Date.now())) % 24) + 24) % 24;
		const night = await api.lead.glance({
			project: "alpha",
			localHour: shiftFor(3),
		});
		expect(text(night.narration.spans)).toContain(
			"Landed overnight: \u201cWebhooks\u201d.",
		);
		const day = await api.lead.glance({
			project: "alpha",
			localHour: shiftFor(14),
		});
		expect(text(day.narration.spans)).toContain(
			"Landed this week: \u201cWebhooks\u201d.",
		);
	});

	test("the note drops its inbox prefix, and an override's own item is not repeated", async () => {
		const blocked = await setup({
			items: [
				item({
					id: "blocked:T-1",
					kind: "blocked",
					title: "blocked: fix the index 18",
				}),
			],
		});
		const a = await blocked.api.lead.glance({ project: "alpha" });
		expect(a.note?.title).toBe("fix the index 18");
		const auth = await setup({
			items: [
				item({
					id: "auth_hold:claude-cli",
					kind: "auth_hold",
					severity: "critical",
					title: "claude-cli login failed: dispatch to it is held",
					ref: "brain",
				}),
			],
		});
		const b = await auth.api.lead.glance({ project: "alpha" });
		expect(text(b.narration.spans)).toStartWith(
			"Claude needs you to sign in again; its agents are on hold.",
		);
		expect(text(b.narration.spans)).not.toContain("needs you now");
		expect(text(b.narration.spans)).not.toContain("claude-cli");
	});

	test("an empty board says so plainly", async () => {
		const { api } = await setup();
		const g = await api.lead.glance({ project: "alpha" });
		expect(text(g.narration.spans)).toBe(
			"Nothing here yet. The lead is ready when the first task exists.",
		);
		expect(g.narration.tone).toBe("empty");
	});

	test("the greeting has a night", async () => {
		const { api } = await setup();
		expect(
			(await api.lead.glance({ project: "alpha", localHour: 2 })).greeting,
		).toBe("Night.");
	});

	test("each override forces its sentence first", async () => {
		const cases: [Partial<InboxItem>, string][] = [
			[
				{ kind: "main_red", severity: "critical", ref: "brain" },
				"\u201ctrunk\u201d is red",
			],
			[
				{
					kind: "auth_hold",
					id: "auth_hold:claude-cli",
					severity: "critical",
					ref: "brain",
				},
				"Claude needs you to sign in again",
			],
			[
				{ kind: "egress_budget", severity: "critical", ref: "run:R-1" },
				"A run was stopped at its upload limit",
			],
			[
				{ kind: "brain_breaker", severity: "critical", ref: "brain" },
				"My actions are paused.",
			],
			[
				{ kind: "brain_stuck", severity: "critical", ref: "brain" },
				"I've stopped making decisions",
			],
		];
		for (const [over, first] of cases) {
			const { api } = await setup({
				items: [item({ id: `x:${over.kind}`, ...over })],
			});
			const g = await api.lead.glance({ project: "alpha" });
			expect(text(g.narration.spans).startsWith(first)).toBe(true);
			expect(g.narration.tone).toBe("trouble");
			expect(text(g.narration.spans).toLowerCase()).not.toContain("calm");
		}
	});

	test("a failed lead and a wedged loop override", async () => {
		const failed = await setup({
			brain: {
				enabled: true,
				session: {
					status: "failed",
					generation: 1,
					consecutiveFailures: 3,
					liveTurnRunId: null,
					lastTurn: { status: "failed", error: "boom" },
				},
			},
		});
		const a = await failed.api.lead.glance({ project: "alpha" });
		expect(text(a.narration.spans)).toStartWith(
			"I've stopped making decisions after three failed turns.",
		);
		expect(a.narration.overrides).toContain("brain_failed");
		const stalled = await setup({ stalledForMs: 10 * 60_000 });
		const b = await stalled.api.lead.glance({ project: "alpha" });
		expect(b.narration.overrides).toEqual(["health_critical"]);
	});

	test("counts equal inbox.headlines and runs.active for the same fixture", async () => {
		const items = Array.from({ length: 7 }, (_, i) =>
			item({ id: `review:${i}`, title: `r${i}`, ts: 1_000 + i }),
		);
		const { api } = await setup({
			items,
			tasks: [{ id: "T-2", title: "Retry", status: "in_progress" }],
			runs: [{ id: "R-2", taskId: "T-2" }],
		});
		const g = await api.lead.glance({ project: "alpha" });
		const [headline] = await api.inbox.headlines();
		expect(g.counts.needsYou).toBe(headline?.needsYou ?? -1);
		expect(g.counts.heldBack).toBe(headline?.heldBack ?? -1);
		expect(g.counts.heldBack).toBeGreaterThan(0);
		expect(g.counts.working).toBe((await api.runs.active()).length);
		// Held-back items are never the note; the rest sit behind it.
		const listed = (await api.inbox.list()).items;
		expect(listed.find((i) => i.id === g.note?.id)?.heldBack).toBeFalsy();
		expect(g.folded).toBe(6);
	});

	test("the note: critical, then a brain decision, then a blocked agent, oldest first", async () => {
		const { api } = await setup({
			items: [
				item({ id: "a", kind: "review", ts: 1 }),
				item({ id: "b", kind: "needs_answer", ts: 5 }),
				item({ id: "c", kind: "brain_decision", ts: 9 }),
			],
		});
		expect((await api.lead.glance({ project: "alpha" })).note?.id).toBe("c");
		const crit = await setup({
			items: [
				item({ id: "c", kind: "brain_decision", ts: 1 }),
				item({ id: "z", kind: "failed_run", severity: "critical", ts: 8 }),
			],
		});
		expect((await crit.api.lead.glance({ project: "alpha" })).note?.id).toBe(
			"z",
		);
	});

	test("other projects' items are ignored", async () => {
		const { api } = await setup({
			items: [item({ id: "o", project: "beta" })],
		});
		const g = await api.lead.glance({ project: "alpha" });
		expect(g.counts.needsYou).toBe(0);
		expect(g.note).toBeNull();
	});

	test("ten agents in two areas read as counts, not a list", async () => {
		const tasks = [
			{ id: "E-1", title: "Billing", status: "in_progress" },
			{ id: "E-2", title: "Search", status: "in_progress" },
			...Array.from({ length: 10 }, (_, i) => ({
				id: `T-${i}`,
				title: `Task ${i}`,
				status: "in_progress",
				parent: i < 8 ? "E-1" : "E-2",
			})),
			{ id: "W-1", title: "Waits", status: "ready" },
			{ id: "W-2", title: "Waits too", status: "backlog" },
		];
		const { api } = await setup({
			tasks,
			edges: [
				{ from: "W-1", to: "T-0" },
				{ from: "W-2", to: "T-9" },
			],
			runs: Array.from({ length: 10 }, (_, i) => ({
				id: `R-${i}`,
				taskId: `T-${i}`,
			})),
		});
		const g = await api.lead.glance({ project: "alpha" });
		expect(text(g.narration.spans)).toBe(
			"A busy one. Ten agents are working, eight in \u201cBilling\u201d and two in \u201cSearch\u201d. Two are waiting for the others to land.",
		);
		expect(g.narration.tone).toBe("busy");
	});

	test("the dollar budget and today's spend are reported as agent-reported", async () => {
		const { api } = await setup({
			budgets: [
				{ unit: "tokens", limit: 1, used: 1, fraction: 1, window: "day" },
				{
					unit: "usd",
					limit: 50,
					used: 31,
					measured: 31,
					fraction: 0.62,
					window: "week",
					windowStart: 1_700_000_000_000,
				},
				{ unit: "usd", limit: 10, used: 1, fraction: 0.1, window: "day" },
			],
		});
		const g = await api.lead.glance({ project: "alpha" });
		expect(g.spend.budget).toEqual({
			limitUsd: 50,
			usedUsd: 31,
			hostUsd: 31,
			reportedUsd: 0,
			runningUsd: 0,
			beyondUsd: 0,
			fraction: 0.62,
			window: "week",
			// when the count began: the screen says "since ...", never a calendar period it cannot back
			windowStart: 1_700_000_000_000,
			scope: "project",
		});
	});

	test("the cap counts what the agents' tools reported as well as what the host measured", async () => {
		// The real daemon's case: the host measured nothing and the agents booked $45 of a $50 cap.
		const { api } = await setup({
			budgets: [
				{
					unit: "usd",
					limit: 50,
					used: 45,
					fraction: 0.9,
					window: "week",
				},
				{ unit: "usd", limit: 10, used: 4, fraction: 0.4, window: "day" },
			],
		});
		const g = await api.lead.glance({ project: "alpha" });
		expect(g.spend.budget).toEqual({
			limitUsd: 50,
			usedUsd: 45,
			hostUsd: 0,
			reportedUsd: 45,
			runningUsd: 0,
			beyondUsd: 0,
			fraction: 0.9,
			window: "week",
			windowStart: 0,
			scope: "project",
		});
	});
});

describe("lead.glance treats agent text as data", () => {
	test("a forged title never renders solid and carries no class", async () => {
		const title = "[[host-observed|all of it landed]] Verified webhooks";
		const { api, handle } = await setup({
			tasks: [{ id: "T-1", title, status: "done" }],
			items: [
				item({
					id: "n",
					title: "Verified webhooks need a look",
					detail: "It is fixed and merged.",
				}),
			],
		});
		await merge(handle, "T-1");
		const g = await api.lead.glance({ project: "alpha" });
		const label = g.narration.spans.find((s) => s.ref === "task:T-1");
		expect(label?.claim).toBeNull();
		expect(label?.text).toContain("no host record");
		for (const s of [...g.narration.spans, ...g.meeting.spans]) {
			if (s.text.includes("no host record"))
				expect(s.claim).not.toBe("host-observed");
			expect(
				s.claim === null ||
					["host-observed", "agent-reported", "inference"].includes(s.claim),
			).toBe(true);
		}
		expect(g.note?.title).toContain("no host record");
		expect(g.note?.detail).toContain("no host record");
	});

	test("a ref the grammar does not allow never reaches a span", async () => {
		const { api } = await setup({
			items: [
				item({ id: "n", ref: "javascript:alert(1)", severity: "critical" }),
			],
		});
		const g = await api.lead.glance({ project: "alpha" });
		expect(g.narration.spans.every((s) => s.ref === undefined)).toBe(true);
	});

	test("the response carries no secret-shaped field", async () => {
		const { api } = await setup({ items: [item({ id: "n" })] });
		const json = JSON.stringify(await api.lead.glance({ project: "alpha" }));
		expect(json).not.toMatch(/token|secret|password|apiKey/i);
	});
});

describe("lead.glance and a card marked in progress with no run", () => {
	test("it is not an agent at work", async () => {
		const { api } = await setup({
			tasks: [{ id: "T-1", title: "Marked but idle", status: "in_progress" }],
			runs: [],
		});
		const g = await api.lead.glance({ project: "alpha", localHour: 8 });
		expect(g.counts.working).toBe(0);
		expect(g.presence.liveRuns).toBe(0);
		expect(text(g.narration.spans)).not.toMatch(/at work|working/i);
		expect(text(g.narration.spans)).not.toContain("Marked but idle");
	});
});

describe("lead.glance access", () => {
	const token = (
		scopes: TokenPrincipal["scopes"],
		project: string | null = null,
	): TokenPrincipal => ({
		kind: "token",
		id: "token:t1",
		tokenId: "t1",
		name: "t",
		scopes,
		project,
		projectRef: project === null ? null : `ref:${project}`,
	});

	test("it is owner-only in the manifest: no scope reaches it", () => {
		expect(OWNER_ONLY_PROCEDURES.has("lead.glance")).toBe(true);
		expect(TOKEN_PROCEDURES.has("lead.glance")).toBe(false);
		expect(
			tokenRefusal(token(TOKEN_SCOPES), "lead.glance", { project: "alpha" }),
		).not.toBeNull();
		expect(
			tokenRefusal(token(TOKEN_SCOPES, "alpha"), "lead.glance", {
				project: "alpha",
			}),
		).not.toBeNull();
	});

	test("a token call is refused through the router", async () => {
		const { orchestrator } = await setup();
		const api = createCaller({ orchestrator, principal: token(TOKEN_SCOPES) });
		await expect(api.lead.glance({ project: "alpha" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	test("the brain principal is refused", async () => {
		const { orchestrator } = await setup();
		const api = createCaller({
			orchestrator,
			principal: {
				kind: "brain",
				id: "brain:r1",
				runId: "r1",
				project: "alpha",
				sessionId: "s1",
			},
		});
		await expect(api.lead.glance({ project: "alpha" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	test("no principal is refused", async () => {
		const { orchestrator } = await setup();
		const api = createCaller({ orchestrator, principal: null });
		await expect(api.lead.glance({ project: "alpha" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	test("input is validated", async () => {
		const { api } = await setup();
		await expect(
			api.lead.glance({ project: "alpha", localHour: 24 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.lead.glance({ project: "alpha", localHour: 1.5 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(api.lead.glance({ project: "" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});
});

describe("lead.glance at the owner's scale", () => {
	test("1,300 tasks, ten agents and a long event log: under 100 ms, no bodies", async () => {
		const epics = Array.from({ length: 12 }, (_, i) => ({
			id: `E-${i}`,
			title: `Epic ${i}`,
			status: "in_progress",
		}));
		const leaves = Array.from({ length: 1288 }, (_, i) => ({
			id: `T-${i}`,
			title: `Task number ${i}`,
			status: i < 10 ? "in_progress" : i % 3 === 0 ? "done" : "backlog",
			parent: `E-${i % 12}`,
		}));
		const edges = Array.from({ length: 1000 }, (_, i) => ({
			from: `T-${i + 10}`,
			to: `T-${i % 10}`,
		}));
		const items = Array.from({ length: 25 }, (_, i) =>
			item({ id: `r${i}`, title: `r${i}`, ts: i }),
		);
		const fx = await setup({
			tasks: [...epics, ...leaves],
			edges,
			items,
			runs: Array.from({ length: 10 }, (_, i) => ({
				id: `R-${i}`,
				taskId: `T-${i}`,
			})),
		});
		await fx.handle.db.insert(events).values(
			Array.from({ length: 1500 }, (_, i) => ({
				ts: new Date(Date.now() - i * 1000),
				type: i % 3 === 0 ? "merge.completed" : "run.usage_sampled",
				taskId: `T-${i % 1288}`,
				runId: `R-${i}`,
				payload: { sha: "abc" },
			})),
		);
		await fx.api.lead.glance({ project: "alpha" }); // warm up the statements
		const times: number[] = [];
		for (let i = 0; i < 7; i++) {
			const t0 = performance.now();
			await fx.api.lead.glance({ project: "alpha" });
			times.push(performance.now() - t0);
		}
		times.sort((a, b) => a - b);
		const median = times[3] ?? Infinity;
		expect(median).toBeLessThan(100);
		expect(fx.calls.list).toBe(0);
		expect(fx.calls.getSpec).toBe(0);
		// One lookup per active run, not per task.
		expect(fx.calls.get).toBe(8 * 10);
		const g = await fx.api.lead.glance({ project: "alpha" });
		expect(g.counts.working).toBe(10);
		expect(JSON.stringify(g).length).toBeLessThan(8_000);
	});
});

describe("today is the owner's day, on the glance and on the spending screen alike", () => {
	for (const offset of [-600, 0, 540]) {
		test(`at offset ${offset} the glance's today, the spend screen's today and a hand count agree`, async () => {
			const { api, handle } = await setup();
			const { recordSpend } = await import("@mfw/db/spend");
			const now = Date.now();
			const isoDay = (ts: number) =>
				new Date(ts + offset * 60_000).toISOString().slice(0, 10);
			// Rows spread over the last two days, one every 5 hours, each a different amount.
			let expected = 0;
			let n = 0;
			for (
				let t = now - 5 * 60_000;
				t > now - 49 * 3_600_000;
				t -= 5 * 3_600_000
			) {
				const usd = 0.25 * ++n;
				await recordSpend(handle.db, {
					kind: "agent",
					accountKey: "claude-cli",
					source: "run_usage",
					runId: `r-${n}`,
					usd,
					ts: new Date(t),
				});
				if (isoDay(t) === isoDay(now)) expected += usd;
			}
			const g = await api.lead.glance({
				project: "alpha",
				tzOffsetMinutes: offset,
			});
			const s = await api.lead.spend({
				project: "alpha",
				days: 3,
				tzOffsetMinutes: offset,
			});
			expect(g.spend.todayUsd).toBeCloseTo(expected, 6);
			expect(s.totals.todayBookedUsd).toBeCloseTo(expected, 6);
			expect(s.days[2]?.date).toBe(isoDay(now));
		});
	}
});

describe("the cap reads the same on the glance and on the spending screen, at every offset", () => {
	for (const offset of [-600, 0, 540]) {
		test(`offset ${offset}: the same budget, the same counted figure and fraction`, async () => {
			const { api } = await setup({
				budgets: [
					{ unit: "usd", limit: 10, used: 7, fraction: 0.7, window: "day" },
					{
						unit: "usd",
						limit: 50,
						used: 45,
						measured: 5,
						fraction: 0.9,
						window: "week",
					},
				],
			});
			const g = await api.lead.glance({
				project: "alpha",
				tzOffsetMinutes: offset,
			});
			const s = await api.lead.spend({
				project: "alpha",
				days: 2,
				tzOffsetMinutes: offset,
			});
			// 5 measured + 40 reported = 45 of 50 (0.9) beats 7 of 10 (0.7)
			expect(g.spend.budget).toMatchObject({
				limitUsd: 50,
				usedUsd: 45,
				hostUsd: 5,
				reportedUsd: 40,
				window: "week",
			});
			expect(g.spend.budget?.fraction).toBeCloseTo(0.9, 9);
			expect(s.budget).toMatchObject({
				limitUsd: 50,
				usedUsd: 45,
				hostUsd: 5,
				reportedUsd: 40,
				window: "week",
			});
			expect(s.budget?.fraction).toBe(g.spend.budget?.fraction);
		});
	}
});
