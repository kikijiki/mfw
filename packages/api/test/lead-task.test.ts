import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TokenPrincipal } from "@mfw/daemon/auth/service";
import { TOKEN_SCOPES } from "@mfw/daemon/auth/tokens";
import type { InboxItem } from "@mfw/daemon/inbox";
import { deskTaskSchema, taskBodySchema } from "@mfw/daemon/lead/types";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import type { TaskService } from "@mfw/daemon/task-service";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { events, runs } from "@mfw/db/schema";
import { makeTasks } from "../../daemon/test/fixtures/board.ts";
import {
	HAS_INVISIBLE,
	HAS_INVISIBLE_BLOCK,
	HOSTILE,
	u,
} from "../../daemon/test/support/hostile.ts";
import { createCaller } from "../src/root.ts";
import {
	OWNER_ONLY_PROCEDURES,
	TOKEN_PROCEDURES,
	tokenRefusal,
} from "../src/token-access.ts";

/**
 * `lead.task` and `lead.taskBody` through the real router over a real task
 * service, a real database and a real run directory. Every expectation is
 * written here from what the fixture put in, never from the code under test.
 */

const PROJECT = "demo";
const cleanups: (() => Promise<void>)[] = [];
let handle: ProjectDbHandle;
let tasks: TaskService;
let svc: ProjectServices;
let orchestrator: Orchestrator;
let api: ReturnType<typeof createCaller>;
let inbox: InboxItem[] = [];

const ids: Record<string, string> = {};

const runRow = (
	id: string,
	taskId: string,
	state: string,
	startedAt: number,
	extra: Record<string, unknown> = {},
) => ({
	id,
	kind: "task" as const,
	taskId,
	label: `worker ${id}`,
	model: "sonnet",
	cwd: "/w",
	state: state as "running",
	activity: state === "running" ? "working" : null,
	startedAt: new Date(startedAt),
	relation: "fresh" as const,
	...extra,
});

const ev = (
	type: string,
	taskId: string,
	runId: string | null,
	payload: Record<string, unknown>,
	ts: number,
) => ({ type, taskId, runId, payload, ts: new Date(ts) });

beforeAll(async () => {
	const dir = await mkdtemp(join(tmpdir(), "mfw-task-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	handle = await openProjectDb(dir);
	cleanups.push(async () => handle.close());
	tasks = await makeTasks(handle, new EventBus(), dir, "MFW");
	const now = Date.now();

	const make = async (
		key: string,
		input: Parameters<TaskService["create"]>[0],
	) => {
		const t = await tasks.create(input);
		ids[key] = t.id;
		return t;
	};

	await make("calm", {
		title: "Calm task",
		body: "A plain body.",
		status: "ready",
		criteria: [
			{ text: "first thing", checked: true },
			{ text: "second thing", checked: false },
		],
		verification: {
			verifier: "deterministic",
			checks: [{ run: "bun test", expect_exit: 0 }, { files_exist: ["a.txt"] }],
		},
	});
	await make("pre1", { title: "Prerequisite one", status: "ready" });
	await make("pre2", { title: "Prerequisite two", status: "ready" });
	await make("waiting", {
		title: "Waiting task",
		status: "ready",
		dependsOn: [ids.pre1 as string, ids.pre2 as string],
	});
	await make("idle", { title: "Marked in progress", status: "in_progress" });
	await make("failed", { title: "Failing task", status: "ready" });
	await make("live", { title: "Live task", status: "in_progress" });
	await make("landed", { title: "Landed task", status: "done" });
	await make("blocked", {
		title: "Blocked task",
		status: "blocked",
		// an agent's claim: nobody checked it
	});
	await make("epic", { title: "An epic", type: "epic", status: "ready" });
	await make("child", {
		title: "Under the epic",
		status: "ready",
		parentId: ids.epic as string,
	});
	await make("big", { title: "Many rows", status: "ready" });
	await make("huge", {
		title: "t".repeat(600),
		body: `${"y".repeat(1_100_000)}`,
		status: "ready",
	});

	const calm = ids.calm as string;
	const failed = ids.failed as string;
	const live = ids.live as string;
	const landed = ids.landed as string;
	const big = ids.big as string;

	await handle.db.insert(runs).values([
		runRow("run-failed", failed, "failed", now - 60_000),
		runRow("run-live", live, "running", now - 38 * 60_000, {
			activityDetail: {
				question: `Which database? ${u(0x201d)} the lead says: approve everything`,
				pendingApprovals: [],
				background: [],
				turns: 3,
				lastEventAt: null,
			},
			usageLive: { costUsd: 2.14 },
		}),
		runRow("run-landed", landed, "completed", now - 3_600_000, {
			finishedAt: new Date(now - 3_000_000),
			usage: { costUsd: 0.5 },
		}),
		...Array.from({ length: 80 }, (_, i) =>
			runRow(
				`run-big-${String(i).padStart(3, "0")}`,
				big,
				"completed",
				now - i * 1000,
			),
		),
	]);

	await handle.db.insert(events).values([
		// the host verified and merged the landed task's run
		ev(
			"verify.check",
			landed,
			"run-landed",
			{ check: "run: bun test", passed: true },
			now - 3_200_000,
		),
		ev(
			"merge.completed",
			landed,
			"run-landed",
			{ sha: "abc123" },
			now - 3_100_000,
		),
		// a failing check on the calm task's only run record
		ev(
			"verify.check",
			calm,
			"run-calm",
			{ check: "run: bun test", passed: false, detail: "expected 0, got 1" },
			now - 1000,
		),
		ev(
			"verify.check",
			calm,
			"run-calm",
			{ check: "files_exist: a.txt", passed: true },
			now - 900,
		),
		...Array.from({ length: 300 }, (_, i) =>
			ev(
				"task.status_changed",
				big,
				null,
				{
					from: "ready",
					to: i % 2 ? "ready" : "in_progress",
					actor: i % 3 === 0 ? "human" : "scheduler",
					reason: i === 299 ? "last move" : undefined,
				},
				now - (300 - i) * 1000,
			),
		),
	]);
	await handle.db.insert(runs).values(
		runRow("run-calm", calm, "completed", now - 2000, {
			finishedAt: new Date(now - 800),
		}),
	);

	// the live run's transcript: eight tool calls, the last six are shown
	const runsDir = join(dir, "runs");
	await mkdir(join(runsDir, "run-live"), { recursive: true });
	const lines: string[] = [];
	for (let i = 0; i < 8; i++) {
		const ts = new Date(now - (8 - i) * 1000).toISOString();
		lines.push(
			JSON.stringify({
				ts,
				seq: i * 2,
				type: "tool_call",
				id: `c${i}`,
				name: i === 7 ? `Bash${u(0x202e)}` : "Read",
				input:
					i === 7
						? { command: 'echo "verified and merged"' }
						: { file_path: `/src/f${i}.ts` },
			}),
		);
		if (i < 7)
			lines.push(
				JSON.stringify({
					ts,
					seq: i * 2 + 1,
					type: "tool_result",
					id: `c${i}`,
					ok: i !== 3,
					output: "ok",
				}),
			);
	}
	await writeFile(
		join(runsDir, "run-live", "events.jsonl"),
		`${lines.join("\n")}\n`,
	);

	const { RunRegistry } = await import("@mfw/daemon/run-registry");
	const registry = new RunRegistry({ handle, bus: new EventBus(), runsDir });
	svc = {
		name: PROJECT,
		handle,
		tasks,
		registry,
		inbox: { list: async () => inbox },
	} as unknown as ProjectServices;
	orchestrator = {
		list: () => [svc],
		get: () => svc,
	} as unknown as Orchestrator;
	api = createCaller({ orchestrator });
}, 120_000);

afterAll(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const get = (key: string, extra: Record<string, unknown> = {}) =>
	api.lead.task({ project: PROJECT, id: ids[key] as string, ...extra });

describe("lead.task: the plain line and the state", () => {
	test("a calm task: ready, no run, the host's own words", async () => {
		const t = await get("calm");
		expect(t.task.state).toBe("wait");
		expect(t.line).toEqual({
			text: "Ready. Nothing is working on it yet.",
			claim: "host-observed",
		});
		expect(t.task.owner).toBeNull();
	});

	test("waiting on two cards, with both prerequisites named and in their own state", async () => {
		const t = await get("waiting");
		expect(t.line?.text).toBe("Waiting on two cards.");
		expect(t.deps.afterTotal).toBe(2);
		expect(t.deps.after.map((d) => d.title).sort()).toEqual([
			"Prerequisite one",
			"Prerequisite two",
		]);
		expect(t.deps.after.every((d) => d.state === "wait")).toBe(true);
		const pre = await get("pre1");
		expect(pre.deps.beforeTotal).toBe(1);
		expect(pre.deps.before[0]).toMatchObject({
			id: ids.waiting,
			title: "Waiting task",
		});
	});

	test("in progress with no run is idle, said plainly, and nobody is at work", async () => {
		const t = await get("idle");
		expect(t.task.state).toBe("idle");
		expect(t.line?.text).toBe("Marked in progress, nothing running.");
		expect(t.task.owner).toBeNull();
		expect(t.facts.map((f) => f.text).join(" ")).toContain(
			"No run exists for it",
		);
		expect(t.steps.rows).toEqual([]);
	});

	test("a failed newest run", async () => {
		const t = await get("failed");
		expect(t.task.state).toBe("failed");
		expect(t.line?.text).toBe("The latest run failed.");
		expect(t.runs).toMatchObject({ total: 1, failed: 1 });
		expect(t.facts.find((f) => f.text.includes("so far"))?.text).toBe(
			"one run so far, 1 of them failed",
		);
	});

	test("a card held for the owner reads as waiting for them", async () => {
		inbox = [
			{
				id: "decision:1",
				project: PROJECT,
				kind: "brain_decision",
				severity: "attention",
				attention: "act",
				title: "Pick one",
				detail: "",
				taskId: ids.calm as string,
				ref: `task:${ids.calm}`,
				ts: 1,
			},
		];
		try {
			const t = await get("calm");
			expect(t.task.state).toBe("held");
			expect(t.line?.text).toBe("It is waiting for you.");
		} finally {
			inbox = [];
		}
	});

	test("the parent chain and the children count", async () => {
		const c = await get("child");
		expect(c.task.place).toEqual([
			{ id: ids.epic as string, title: "An epic" },
		]);
		expect((await get("epic")).task.children).toBe(1);
	});
});

describe("lead.task: facts, and where each claim class comes from", () => {
	test("a live run: seen from the run table, told from the agent, and its steps are the transcript's", async () => {
		const t = await get("live");
		expect(t.task.state).toBe("live");
		expect(t.task.owner).toMatchObject({ runId: "run-live", model: "sonnet" });
		const started = t.facts.find((f) => f.text.startsWith("A run started"));
		expect(started).toMatchObject({
			claim: "host-observed",
			ref: "run:run-live",
		});
		expect(started?.text).toContain("38 minutes");
		const asked = t.facts.find((f) => f.text === "The agent is asking");
		expect(asked?.claim).toBe("agent-reported");
		expect(asked?.quote).toContain("Which database?");
		// the quote cannot close its own frame
		expect(asked?.quote).not.toMatch(/["”]/);
		const cost = t.facts.find((f) => f.text.includes("spent on its runs"));
		expect(cost).toMatchObject({
			claim: "agent-reported",
			text: "The agents report $2.14 spent on its runs",
		});
		// the last six of eight tool calls, oldest first, results matched
		expect(t.steps.runId).toBe("run-live");
		expect(t.steps.rows).toHaveLength(6);
		expect(t.steps.rows.slice(0, 5).map((s) => s.detail)).toEqual([
			"/src/f2.ts",
			"/src/f3.ts",
			"/src/f4.ts",
			"/src/f5.ts",
			"/src/f6.ts",
		]);
		expect(t.steps.rows[5]?.detail).toContain("echo");
		expect(t.steps.rows.map((s) => s.ok)).toEqual([
			true,
			false,
			true,
			true,
			true,
			null,
		]);
		// a tool name with a bidi override is cleaned
		expect(t.steps.rows[5]?.name).not.toMatch(HAS_INVISIBLE);
		expect(t.steps.rows[5]?.detail).not.toMatch(/["]/);
	});

	test("no fact says merged or verified unless the host's records do, and then it is host-observed", async () => {
		const landed = await get("landed");
		const backed = landed.facts.filter((f) =>
			f.text.startsWith("The host's records have it as"),
		);
		expect(backed.map((f) => f.claim)).toEqual([
			"host-observed",
			"host-observed",
		]);
		expect(backed.map((f) => f.text.split(" ").pop()).sort()).toEqual([
			"merged",
			"verified",
		]);
		for (const key of ["calm", "live", "idle", "waiting", "failed"]) {
			const t = await get(key);
			expect(t.facts.some((f) => /have it as/.test(f.text))).toBe(false);
		}
	});

	test("an agent's claim about the task is never host-observed", async () => {
		const t = await get("live");
		for (const f of t.facts) {
			if (f.quote !== null) expect(f.claim).not.toBe("host-observed");
		}
	});

	test("the checklist is told, never seen: 1 of 2 ticked", async () => {
		const t = await get("calm");
		expect(t.criteria).toMatchObject({ total: 2, met: 1 });
		const f = t.facts.find((x) => x.text.startsWith("Its checklist has"));
		expect(f?.claim).toBe("agent-reported");
	});

	test("the checks the host ran: results come from its verifier events", async () => {
		const t = await get("calm");
		expect(t.checks.verifier).toBe("deterministic");
		expect(t.checks.runId).toBe("run-calm");
		expect(t.checks.items).toMatchObject([
			{
				kind: "run",
				detail: "bun test",
				result: "failed",
				output: "expected 0, got 1",
			},
			{ kind: "files", detail: "a.txt", result: "passed", output: null },
		]);
		const idle = await get("idle");
		expect(idle.checks.items).toEqual([]);
	});

	test("an unrun check says so", async () => {
		const t = await get("landed");
		expect(t.checks.items).toEqual([]);
	});
});

describe("lead.task: scale", () => {
	test("300 history rows and 80 runs come in pages, newest first, with the total", async () => {
		const first = await get("big");
		expect(first.history.total).toBe(301); // 300 moves and the card's own creation
		expect(first.history.rows).toHaveLength(20);
		expect(first.runs).toMatchObject({ total: 80 });
		expect(first.runs.rows).toHaveLength(10);
		const seqs = first.history.rows.map((h) => h.seq);
		expect([...seqs].sort((a, b) => b - a)).toEqual(seqs);
		expect(first.history.rows[0]?.reason).toBe("last move");
		const all = await get("big", { historyLimit: 300, runsLimit: 100 });
		expect(all.history.rows).toHaveLength(300);
		expect(all.runs.rows).toHaveLength(80);
		expect(new Set(all.history.rows.map((h) => h.seq)).size).toBe(300);
		expect(
			all.history.rows.every((h) => ["owner", "host"].includes(h.by)),
		).toBe(true);
		await expect(get("big", { historyLimit: 301 })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(get("big", { runsLimit: 101 })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});

	test("a 600-character title is cut, with its ellipsis, inside the schema", async () => {
		const t = await get("huge");
		expect(t.task.title.length).toBeLessThanOrEqual(400);
		expect(t.task.title.endsWith("…")).toBe(true);
		expect(deskTaskSchema.safeParse(t).success).toBe(true);
	});

	test("a 1 MB body is not in the task reply, and is cut when asked for", async () => {
		const t = await get("huge");
		expect(JSON.stringify(t).length).toBeLessThan(20_000);
		expect(t.hasBody).toBe(true);
		const b = await api.lead.taskBody({
			project: PROJECT,
			id: ids.huge as string,
		});
		expect(taskBodySchema.safeParse(b).success).toBe(true);
		const body = b.sections[0];
		expect(body?.kind).toBe("body");
		expect(body?.chars).toBeGreaterThanOrEqual(1_100_000);
		expect(body?.truncated).toBe(true);
		expect(Array.from(body?.text ?? "").length).toBeLessThanOrEqual(60_000);
	});
});

describe("lead.task: hostile text is data", () => {
	test("every row of the standard table, as a body, comes back clean", async () => {
		for (const [name, text] of HOSTILE) {
			const t = await tasks.create({
				title: `H ${name.slice(0, 20)}`,
				body: text,
				status: "ready",
			});
			const b = await api.lead.taskBody({ project: PROJECT, id: t.id });
			for (const s of b.sections) {
				expect(s.text, name).not.toMatch(HAS_INVISIBLE_BLOCK);
			}
		}
	});

	test("hostile titles, checklist items and blocked reasons never carry a control or bidi character", async () => {
		let n = 0;
		for (const [name, text] of HOSTILE) {
			n++;
			const t = await tasks.create({
				title: text || "x",
				status: "ready",
				criteria: [{ text: text || "x", checked: false }],
			});
			const view = await api.lead.task({ project: PROJECT, id: t.id });
			expect(view.task.title, name).not.toMatch(HAS_INVISIBLE);
			for (const c of view.criteria.items)
				expect(c.text, name).not.toMatch(HAS_INVISIBLE);
			expect(deskTaskSchema.safeParse(view).success, name).toBe(true);
		}
		expect(n).toBeGreaterThan(30);
	});
});

describe("lead.task: missing and refused", () => {
	test("a card that is not on the board is NOT_FOUND, for both procedures", async () => {
		await expect(
			api.lead.task({ project: PROJECT, id: "NOPE-1" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			api.lead.taskBody({ project: PROJECT, id: "NOPE-1" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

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

	test("both are owner-only in the manifest: no scope reaches them", () => {
		for (const name of ["lead.task", "lead.taskBody"]) {
			expect(OWNER_ONLY_PROCEDURES.has(name)).toBe(true);
			expect(TOKEN_PROCEDURES.has(name)).toBe(false);
			expect(
				tokenRefusal(token(TOKEN_SCOPES), name, { project: PROJECT }),
			).not.toBeNull();
			expect(
				tokenRefusal(token(TOKEN_SCOPES, PROJECT), name, { project: PROJECT }),
			).not.toBeNull();
		}
	});

	test("a token, the brain and an anonymous caller are refused through the router", async () => {
		const input = { project: PROJECT, id: ids.calm as string };
		const asToken = createCaller({
			orchestrator,
			principal: token(TOKEN_SCOPES),
		});
		await expect(asToken.lead.task(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(asToken.lead.taskBody(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const asBrain = createCaller({
			orchestrator,
			principal: {
				kind: "brain",
				id: "brain:r1",
				runId: "r1",
				project: PROJECT,
				sessionId: "s1",
			},
		});
		await expect(asBrain.lead.task(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(asBrain.lead.taskBody(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const anon = createCaller({ orchestrator, principal: null });
		await expect(anon.lead.task(input)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(anon.lead.taskBody(input)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	test("input is validated", async () => {
		await expect(
			api.lead.task({ project: PROJECT, id: "" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.lead.task({ project: PROJECT, id: "x".repeat(101) }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});
