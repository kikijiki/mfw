import { describe, expect, test } from "bun:test";
import { STRONG_WORDS } from "../src/claims.ts";
import { buildBody, moverOf, taskLine } from "../src/lead/task.ts";
import { stepsOf } from "../src/lead/task-source.ts";
import { DESK_NODE_STATES, TASK_BODY_MAX } from "../src/lead/types.ts";
import { u } from "./support/hostile.ts";

describe("taskLine: the plain line, in the host's words", () => {
	test("every state has a sentence, none with a strong status word", () => {
		for (const state of DESK_NODE_STATES) {
			const line = taskLine(state, "ready", 0, 0);
			expect(line.length).toBeGreaterThan(5);
			for (const w of STRONG_WORDS) expect(line.toLowerCase()).not.toContain(w);
		}
	});

	test("waiting names how many cards, one and many", () => {
		expect(taskLine("wait", "ready", 1, 0)).toBe("Waiting on one card.");
		expect(taskLine("wait", "ready", 2, 0)).toBe("Waiting on two cards.");
		expect(taskLine("wait", "ready", 12, 0)).toBe("Waiting on 12 cards.");
		expect(taskLine("wait", "backlog", 0, 0)).toBe("Parked in the backlog.");
		expect(taskLine("wait", "ready", 0, 0)).toBe(
			"Ready. Nothing is working on it yet.",
		);
	});

	test("in progress with no run says so, and is not at work", () => {
		const line = taskLine("idle", "in_progress", 0, 0);
		expect(line).toBe("Marked in progress, nothing running.");
		expect(line).not.toMatch(/at work|working/i);
		expect(taskLine("live", "in_progress", 0, 0)).toBe(
			"An agent is at work on it.",
		);
	});
});

describe("moverOf: four words, never a raw name", () => {
	test("table", () => {
		expect(moverOf("human")).toBe("owner");
		expect(moverOf("brain")).toBe("lead");
		for (const a of ["scheduler", "verifier", "watchdog", "boot"])
			expect(moverOf(a)).toBe("host");
		for (const a of [null, "", "someone", `brain${u(0x202e)}`, "Brain"])
			expect(moverOf(a)).toBe("other");
	});
});

describe("stepsOf: the tail of a transcript", () => {
	const call = (
		i: number,
		name = "Read",
		input: unknown = { file_path: `f${i}` },
	) =>
		JSON.stringify({
			ts: new Date(1_000_000 + i).toISOString(),
			seq: i,
			type: "tool_call",
			id: `c${i}`,
			name,
			input,
		});

	test("the last six calls, oldest first, results matched by id", () => {
		const lines = [];
		for (let i = 0; i < 20; i++) lines.push(call(i));
		lines.push(
			JSON.stringify({
				ts: new Date(1).toISOString(),
				seq: 99,
				type: "tool_result",
				id: "c19",
				ok: false,
				output: "x",
			}),
		);
		const steps = stepsOf(lines.join("\n"));
		expect(steps.map((s) => s.detail)).toEqual([
			"f14",
			"f15",
			"f16",
			"f17",
			"f18",
			"f19",
		]);
		expect(steps.map((s) => s.ok)).toEqual([
			null,
			null,
			null,
			null,
			null,
			false,
		]);
	});

	test("torn, empty and unknown lines are skipped, never thrown on", () => {
		const text = [
			"",
			"{not json",
			'{"type":"nope"}',
			call(1),
			'{"ts":"x"',
			call(2),
		].join("\n");
		expect(stepsOf(text).map((s) => s.detail)).toEqual(["f1", "f2"]);
		expect(stepsOf("")).toEqual([]);
	});

	test("an input that is not an object is described as text, a big one is cut", () => {
		expect(stepsOf(call(1, "Bash", "ls -la"))[0]?.detail).toBe("ls -la");
		expect(
			stepsOf(call(1, "Odd", { big: "z".repeat(5000) }))[0]?.detail.length,
		).toBeLessThanOrEqual(400);
		expect(stepsOf(call(1, "Odd", 42))[0]?.detail).toBe("");
	});
});

describe("buildBody", () => {
	test("the body and the spec, cleaned, empty ones left out", () => {
		const b = buildBody({ body: `a${u(0x200b)}b\n\n\n\nc`, spec: "" });
		expect(b.sections).toHaveLength(1);
		expect(b.sections[0]).toMatchObject({
			kind: "body",
			text: "ab\n\nc",
			truncated: false,
		});
		expect(buildBody({ body: "", spec: "  " }).sections).toEqual([]);
	});

	test("a long text is cut by code points and says how long it was", () => {
		const long = `${u(0x1f680).repeat(TASK_BODY_MAX)}tail`;
		const b = buildBody({ body: long, spec: "" });
		const s = b.sections[0];
		expect(s?.truncated).toBe(true);
		expect(s?.chars).toBe(TASK_BODY_MAX + 4);
		expect(Array.from(s?.text ?? "").length).toBeLessThanOrEqual(TASK_BODY_MAX);
		// never half of a surrogate pair
		expect(s?.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
	});
});

// ---------------------------------------------------------------------------
// the whole fold, over hostile records
// ---------------------------------------------------------------------------

import { HostEvidence } from "../src/claims.ts";
import { buildTask } from "../src/lead/task.ts";
import { deskTaskSchema } from "../src/lead/types.ts";
import {
	HAS_INVISIBLE,
	hasQuote,
	hostileString,
	mulberry32,
	points,
	TOKEN,
	unmarked,
} from "./support/hostile.ts";

const rec = (
	id: string,
	over: Record<string, unknown>,
	body = "",
	criteria: unknown[] = [],
) =>
	({
		id,
		num: Number(id.replace(/\D/g, "")) || 1,
		status: (over.status as string) ?? "ready",
		path: `/x/${id}/task.md`,
		hash: "h",
		file: {
			frontmatter: {
				id,
				rev: 1,
				title: "t",
				status: "ready",
				type: "implementation",
				priority: "medium",
				size: null,
				labels: [],
				parent: null,
				depends_on: [],
				blocked_reason: null,
				verification: null,
				...over,
			},
			body,
			criteria,
		},
		state: {},
	}) as never;

describe("buildTask over hostile records", () => {
	test("400 rounds: schema-valid, every string clean, quotations free of marks, nothing unmarked", () => {
		const rng = mulberry32(20261127);
		for (let i = 0; i < 400; i++) {
			const t = () => hostileString(rng);
			const main = rec(
				"H-1",
				{
					title: t(),
					status: "blocked",
					blocked_reason: t(),
					labels: [t(), t()],
					parent: "H-2",
					depends_on: ["H-3", "NOPE-9"],
					verification: {
						verifier: "deterministic",
						checks: [{ run: t(), expect_exit: 0 }, { files_exist: [t(), t()] }],
					},
				},
				"",
				[{ text: t(), checked: i % 2 === 0 }],
			);
			const records = [
				main,
				rec("H-2", { title: t() }),
				rec("H-3", { title: t() }),
				rec("H-4", { title: t(), depends_on: ["H-1"] }),
			];
			const view = buildTask({
				now: 1_000_000,
				rec: main,
				records,
				live: [],
				failedTaskIds: new Set(),
				held: new Map(),
				runs: {
					rows: [
						{
							id: "run-1",
							label: t(),
							model: t(),
							state: t(),
							activity: t(),
							startedAt: 1,
							finishedAt: null,
							costUsd: 1,
							question: null,
						},
					],
					total: 1,
					failed: 0,
					live: [
						{
							id: "run-2",
							label: t(),
							model: t(),
							state: "running",
							activity: "working",
							startedAt: 2,
							finishedAt: null,
							costUsd: null,
							question: t(),
						},
					],
				},
				verify: {
					runId: "run-1",
					checks: [{ check: "run: x", passed: false, detail: t() }],
				},
				evidence: HostEvidence.empty(),
				steps: {
					runId: "run-2",
					rows: [{ at: 1, name: t(), detail: t(), ok: false }],
				},
				history: {
					rows: [
						{
							seq: 1,
							at: 1,
							kind: "moved",
							cause: null,
							from: t(),
							to: t(),
							actor: t(),
							reason: t(),
						},
					],
					total: 1,
				},
				intent: { rationale: t(), at: 1 },
				hasBody: true,
				historyLimit: 20,
				runsLimit: 10,
			});
			// the output schema is the contract: a hostile string can never make the reply fail
			const parsed = deskTaskSchema.safeParse(view);
			expect(parsed.success, `round ${i}`).toBe(true);
			const quotes: string[] = [
				...view.facts.flatMap((f) => (f.quote ? [f.quote] : [])),
				...(view.intent?.quote ? [view.intent.quote] : []),
				...view.steps.rows.flatMap((s) => [s.name, s.detail]),
				...view.history.rows.flatMap((h) => (h.reason ? [h.reason] : [])),
			];
			for (const q of quotes) {
				expect(q, `round ${i}`).not.toMatch(HAS_INVISIBLE);
				expect(hasQuote(q), `round ${i}: quote mark in ${q}`).toBe(false);
				expect(points(q), `round ${i}`).toBeLessThanOrEqual(400);
				expect(unmarked(q, "agent"), `round ${i}: unmarked in ${q}`).toBe(
					false,
				);
			}
			// the host's own words never carry data
			for (const f of view.facts) {
				expect(f.text.includes(TOKEN), `round ${i}`).toBe(false);
				expect(f.text, `round ${i}`).not.toMatch(HAS_INVISIBLE);
			}
			expect(view.line?.text.includes(TOKEN)).toBe(false);
			// the class of a fact is the template's: only these, and nothing a text could pick
			for (const f of view.facts)
				expect(["host-observed", "agent-reported", "inference"]).toContain(
					f.claim,
				);
			// a hostile mover never reaches a sentence as a name
			expect(view.history.rows[0]?.by).toBe("other");
			// labels and titles are single clean lines
			for (const s of [
				view.task.title,
				...view.task.labels,
				...view.deps.after.map((d) => d.title),
				...view.deps.before.map((d) => d.title),
			]) {
				expect(s, `round ${i}`).not.toMatch(HAS_INVISIBLE);
				expect(s.includes("\n")).toBe(false);
			}
			// the inference is the lead's, never seen
			if (view.intent) expect(view.intent.claim).toBe("inference");
		}
	});

	test("a card that depends on itself or sits in a parent loop does not hang or recurse", () => {
		const a = rec("H-1", { depends_on: ["H-1"], parent: "H-2" });
		const b = rec("H-2", { parent: "H-1", depends_on: ["H-1"] });
		const view = buildTask({
			now: 1,
			rec: a,
			records: [a, b],
			live: [],
			failedTaskIds: new Set(),
			held: new Map(),
			runs: { rows: [], total: 0, failed: 0, live: [] },
			verify: { runId: null, checks: [] },
			evidence: HostEvidence.empty(),
			steps: { runId: null, rows: [] },
			history: { rows: [], total: 0 },
			intent: null,
			hasBody: false,
			historyLimit: 20,
			runsLimit: 10,
		});
		expect(view.task.place.length).toBeLessThanOrEqual(2);
		expect(deskTaskSchema.safeParse(view).success).toBe(true);
	});
});
