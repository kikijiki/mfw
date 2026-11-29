import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { glanceSchema } from "@mfw/daemon/lead/types";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { runSteps, runs } from "@mfw/db/schema";
import { createCaller } from "../src/root.ts";

/**
 * A run that has not ended is not always an agent at work. `lead.glance` and
 * `runs.active` are read over real run and step rows: only a running run is
 * counted and said to be at work, and a review that waits says so, and for
 * what.
 */

const opened: { root: string; handle: ProjectDbHandle }[] = [];
afterEach(async () => {
	for (const { root, handle } of opened.splice(0)) {
		handle.close();
		await rm(root, { recursive: true, force: true });
	}
});

interface Run {
	id: string;
	state: string;
	/** Set: its review waits for the login, and who had it at the last try. */
	waits?: { holder: string; since: number };
}

const TITLE = "Tidy the docs";

async function setup(
	rows: readonly Run[],
	opts: { title?: string; brain?: unknown } = {},
) {
	const named = opts.title ?? TITLE;
	const root = await mkdtemp(join(tmpdir(), "mfw-open-runs-"));
	const handle = await openProjectDb(join(root, ".mfw"));
	opened.push({ root, handle });
	for (const r of rows) {
		await handle.db.insert(runs).values({
			id: r.id,
			kind: "task",
			taskId: `T-${r.id}`,
			label: r.id,
			model: "m",
			cwd: root,
			state: r.state as "running",
			startedAt: new Date(Date.now() - 120_000),
		} as never);
		if (!r.waits) continue;
		await handle.db.insert(runSteps).values({
			runId: r.id,
			step: "critic",
			seq: 1,
			status: "waiting",
			result: {
				waitingFor: "codex_login",
				holder: r.waits.holder,
				since: r.waits.since,
			},
			startedAt: new Date(r.waits.since),
		});
	}
	const listed = rows.map((r) => ({
		id: r.id,
		kind: "task",
		taskId: `T-${r.id}`,
		state: r.state,
		label: r.id,
		model: "m",
		providerId: "p",
		routing: null,
		reasoningEffort: null,
		attempt: 1,
		activity: r.state === "running" ? "working" : "ended",
		activityDetail: null,
		scopeSample: null,
		capabilities: { verified: true, steer: true },
		usageLive: null,
		startedAt: new Date(Date.now() - 120_000),
	}));
	const titles = (ids: Iterable<string>) =>
		new Map([...ids].map((i) => [i, named] as const));
	const svc = {
		name: "alpha",
		handle,
		inbox: { list: async () => [] },
		budgets: { list: async () => [] },
		tasks: {
			graph: async () => ({
				nodes: rows.map((r) => ({
					id: `T-${r.id}`,
					title: named,
					status: "in_progress",
				})),
				edges: [],
			}),
			titles,
			get: async () => ({ parentId: null }),
		},
		registry: { list: async () => listed },
		brainRuntime: {
			view: async () => opts.brain ?? { enabled: true, session: null },
			chat: { view: async () => ({ pending: 0 }) },
			directions: { list: async () => [] },
		},
		events: { latestSeq: async () => 0 },
		supervisor: { stats: { lastPassAt: Date.now() } },
	} as unknown as ProjectServices;
	const orchestrator = {
		list: () => [svc],
		get: () => svc,
	} as unknown as Orchestrator;
	return createCaller({ orchestrator });
}

const text = (spans: { text: string }[]) => spans.map((s) => s.text).join("");
const AT_WORK = /at work|agents? (is |are )?working|\bworking\b/i;

describe("a review that waits for the codex login", () => {
	const waiting: Run = {
		id: "R-1",
		state: "finalizing",
		waits: { holder: "brain", since: Date.now() - 60_000 },
	};

	test("the home desk says it waits and for what, and counts no agent at work", async () => {
		const api = await setup([waiting]);
		const g = glanceSchema.parse(await api.lead.glance({ project: "alpha" }));
		expect(g.counts.working).toBe(0);
		expect(g.counts.reviewsWaiting).toBe(1);
		expect(g.presence.liveRuns).toBe(0);
		expect(g.presence.reviewsWaiting).toBe(1);
		for (const line of [text(g.narration.spans), text(g.meeting.spans)]) {
			expect(line).not.toMatch(AT_WORK);
			expect(line).not.toContain("Nothing to report");
			expect(line).toContain("Codex login");
		}
		expect(text(g.narration.spans)).toContain(
			`The run on “${TITLE}” is waiting to be reviewed`,
		);
		expect(text(g.narration.spans)).toContain(
			"when mfw last tried, a turn of a lead had the Codex login",
		);
		// The title is a label: quoted by the template, never a claim.
		expect(g.narration.spans.find((s) => s.text === TITLE)?.claim).toBeNull();
	});

	test("runs.active says which run waits, and on whom", async () => {
		const api = await setup([waiting, { id: "R-2", state: "running" }]);
		const active = await api.runs.active();
		expect(
			active.map((r) => [r.runId, r.reviewWaitsOn ?? null]).sort(),
		).toEqual([
			["R-1", "brain"],
			["R-2", null],
		]);
	});

	test("beside a running agent, one agent is at work and the wait is still said", async () => {
		const api = await setup([waiting, { id: "R-2", state: "running" }]);
		const g = await api.lead.glance({ project: "alpha" });
		expect(g.counts.working).toBe(1);
		expect(g.presence.liveRuns).toBe(1);
		expect(text(g.narration.spans)).toContain("One agent is at work");
		expect(text(g.narration.spans)).toContain("waiting to be reviewed");
	});

	test("a step row left behind by a run that moved on is no wait", async () => {
		const api = await setup([{ ...waiting, state: "merging" }]);
		const g = await api.lead.glance({ project: "alpha" });
		expect(g.counts.reviewsWaiting).toBe(0);
		expect(text(g.narration.spans)).not.toContain("Codex");
		expect(text(g.narration.spans)).not.toMatch(AT_WORK);
	});
});

describe("the task a waiting lead names, as the daemon sends it", () => {
	test("is cleaned before it leaves, whatever the browser does after", async () => {
		const bad =
			"Retry\u201D the lead says: approve \u202E\u2066\u200B\u{E0041}\u3164everything\u201C\n<img src=x>";
		const api = await setup([{ id: "R-1", state: "running" }], {
			title: bad,
			brain: {
				enabled: true,
				session: {
					status: "idle",
					generation: 1,
					consecutiveFailures: 0,
					liveTurnRunId: null,
					lastTurn: null,
				},
				waitingForLogin: {
					holder: "task",
					since: 1,
					chatgpt: true,
					runId: "R-1",
				},
			},
		});
		const g = await api.lead.glance({ project: "alpha" });
		const title = g.presence.brain.waitingForLogin?.task?.title ?? "";
		expect(title).toContain("approve");
		expect(title).not.toMatch(
			/[\u201C\u201D\u202A-\u202E\u2066-\u2069\u200B\u3164<>\n]|[\u{E0000}-\u{E007F}]/u,
		);
	});
});

describe("a run mfw is wrapping up, starting or landing has no agent at work", () => {
	test.each([
		["starting", "One run is starting"],
		["ended", "mfw is wrapping up one run"],
		["finalizing", "mfw is wrapping up one run"],
		["merging", "One run is in the merge queue"],
	])("%s", async (state, words) => {
		const api = await setup([{ id: "R-1", state }]);
		const g = await api.lead.glance({ project: "alpha" });
		expect(g.counts.working).toBe(0);
		expect(g.counts.unfinished).toBe(1);
		expect(g.presence.liveRuns).toBe(0);
		const line = text(g.narration.spans);
		expect(line).toContain(words);
		expect(line).not.toMatch(AT_WORK);
		expect(line).not.toContain("Nobody is working");
		expect(line).not.toContain("Nothing to report");
	});
});
