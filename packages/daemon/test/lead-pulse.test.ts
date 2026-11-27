import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventSchema } from "@mfw/core/events";
import {
	foldPulse,
	PULSE_COUNT_MAX,
	PULSE_SKEW_MS,
	type PulseRow,
	pulseSchema,
} from "../src/lead/pulse.ts";
import { PULSE_EVENT_TYPES, PULSE_EVENTS } from "../src/lead/pulse-events.ts";

const B = 6;
const MS = 10_000;
const NOW = 1_000 * MS + 1; // the last bucket is slot 1000
const slotTs = (slot: number, off = 0) => slot * MS + off;
const fold = (rows: PulseRow[], baselines?: Map<string, number>) =>
	foldPulse(rows, {
		now: NOW,
		buckets: B,
		bucketMs: MS,
		...(baselines ? { baselines } : {}),
	});
const row = (
	type: string,
	ts: number,
	runId: string | null,
	taskId: string | null,
	payload: unknown = {},
): PulseRow => ({ type, ts, runId, taskId, payload });
const usage = (ts: number, run: string, tokens: number): PulseRow =>
	row("run.usage_sampled", ts, run, "T-1", { tokensIn: tokens, tokensOut: 0 });

/** Where each counted event is appended (`appendEvent` with this `type`). Moving an emitter means changing this table on purpose. */
const EMITTER_FILE: Record<string, string> = {
	"merge.completed": "merge-queue.ts",
	"run.activity_changed": "run-registry.ts",
	"run.started": "run-registry.ts",
	"run.state_changed": "run-registry.ts",
	"run.subagents_changed": "run-subagents.ts",
	"run.usage_sampled": "run-registry.ts",
	"task.claimed": "task-service.ts",
	"task.status_changed": "task-service.ts",
};

describe("the counted event names are the host's emitters", () => {
	const emitted = new Set(
		EventSchema.options.map(
			(o) => (o.shape.type as unknown as { value: string }).value,
		),
	);
	test("every counted name is an event type the schema (the emitters' contract) defines", () => {
		for (const t of PULSE_EVENT_TYPES) expect(emitted.has(t)).toBe(true);
	});
	test("the table is exactly this list (a renamed or added emitter fails here)", () => {
		expect([...PULSE_EVENT_TYPES].sort()).toEqual(
			[
				"merge.completed",
				"run.activity_changed",
				"run.started",
				"run.state_changed",
				"run.subagents_changed",
				"run.usage_sampled",
				"task.claimed",
				"task.status_changed",
			].sort(),
		);
	});
	test("each name is written by a daemon emitter and read by the desk's applyEvent", () => {
		const root = join(import.meta.dir, "..", "..", "..");
		const read = (p: string) => readFileSync(join(root, p), "utf8");
		const live = read("apps/start/src/lib/live.ts");
		for (const t of PULSE_EVENT_TYPES) {
			// `applyEvent` has a case for it ...
			expect(live.includes(`case "${t}"`)).toBe(true);
			// ... and the emitter's own file appends it as an event object (`type: "<name>",`):
			// the name merely appearing somewhere else (a wake table, a comment) does not count.
			const file = EMITTER_FILE[t] as string;
			expect(file, `no emitter file named for ${t}`).toBeDefined();
			const src = read(`packages/daemon/src/${file}`);
			expect(
				new RegExp(`\\btype:\\s*"${t.replace(".", "\\.")}"\\s*,`).test(src),
				`${t} is not appended as an event in ${file}`,
			).toBe(true);
		}
	});
	test("the emitter table names every counted type and nothing else", () => {
		expect(Object.keys(EMITTER_FILE).sort()).toEqual(
			[...PULSE_EVENT_TYPES].sort(),
		);
	});
	test("nothing that is only an agent's say-so is counted", () => {
		for (const t of Object.keys(PULSE_EVENTS))
			expect(t).not.toMatch(/^(brain|human|clarify)\./);
	});
});

describe("foldPulse", () => {
	test("idle: an empty window is all zeros, a flat line", () => {
		const p = fold([]);
		expect(p.total).toEqual([0, 0, 0, 0, 0, 0]);
		expect(p.runs).toEqual([]);
		expect(p.tasks).toEqual([]);
		expect(p.endSlot).toBe(1000);
		pulseSchema.parse(p);
	});

	test("steady: one event per bucket lands one per bucket", () => {
		const rows = [995, 996, 997, 998, 999, 1000].map((s) =>
			row("run.activity_changed", slotTs(s, 5), "r1", "T-1"),
		);
		const p = fold(rows);
		expect(p.total).toEqual([1, 1, 1, 1, 1, 1]);
		expect(p.runs[0]?.counts).toEqual([1, 1, 1, 1, 1, 1]);
		expect(p.tasks[0]?.counts).toEqual([1, 1, 1, 1, 1, 1]);
	});

	test("burst: 1,000 events in one bucket are one clamped count, and the bytes stay bounded", () => {
		const rows = Array.from({ length: PULSE_COUNT_MAX + 1000 }, () =>
			row("task.status_changed", slotTs(1000, 3), null, "T-9"),
		);
		const p = fold(rows);
		expect(p.total.at(-1)).toBe(PULSE_COUNT_MAX);
		expect(p.tasks[0]?.counts.at(-1)).toBe(PULSE_COUNT_MAX);
		expect(JSON.stringify(p).length).toBeLessThan(2_000);
	});

	test("gaps: silence between events is zeros, not interpolation", () => {
		const p = fold([
			row("run.started", slotTs(995, 1), "r1", "T-1"),
			row("run.state_changed", slotTs(1000, 1), "r1", "T-1"),
		]);
		expect(p.runs[0]?.counts).toEqual([1, 0, 0, 0, 0, 1]);
	});

	test("events older than the window are not counted", () => {
		const p = fold([row("run.started", slotTs(994, 9), "r1", "T-1")]);
		expect(p.total.every((c) => c === 0)).toBe(true);
	});

	test("clock skew: a little ahead is now, far ahead is dropped, never a made-up bucket", () => {
		const near = fold([row("run.started", NOW + 5_000, "r1", "T-1")]);
		expect(near.total.at(-1)).toBe(1);
		const far = fold([
			row("run.started", NOW + PULSE_SKEW_MS + 10_000, "r1", "T-1"),
			row("run.started", Number.NaN, "r1", "T-1"),
		]);
		expect(far.total.every((c) => c === 0)).toBe(true);
	});

	test("tokens: only a rise counts; an unchanged total, a first unknown sample and a reset are silence", () => {
		const base = new Map([["r1", 100]]);
		const p = fold(
			[
				usage(slotTs(996), "r1", 100), // unchanged
				usage(slotTs(997), "r1", 150), // rose
				usage(slotTs(998), "r1", 150), // unchanged
				usage(slotTs(999), "r1", 10), // reset: not a delta
				usage(slotTs(1000), "r1", 40), // rose again after the reset
				usage(slotTs(1000, 1), "r2", 500), // first sample of an unknown run
			],
			base,
		);
		expect(p.runs.find((r) => r.runId === "r1")?.counts).toEqual([
			0, 0, 1, 0, 0, 1,
		]);
		expect(p.runs.find((r) => r.runId === "r2")).toBeUndefined();
	});

	test("tokens: a first sample only sets the baseline, even for a run that started in the window", () => {
		const p = fold([
			row("run.started", slotTs(998), "r1", "T-1"),
			usage(slotTs(999), "r1", 30), // first sample: baseline, no activity
			usage(slotTs(1000), "r1", 31), // a rise: activity
		]);
		expect(p.runs[0]?.counts).toEqual([0, 0, 0, 1, 0, 1]);
	});

	test("the pulse never counts agent-reported text: unknown types and text in payloads are not read", () => {
		const p = fold([
			row("brain.action", slotTs(1000), "r1", "T-1", { text: "BUSY BUSY" }),
			row("run.activity_changed", slotTs(1000), "r1", "T-1", {
				question: "I am doing a lot of work right now!!!",
			}),
		]);
		// the one counted event counts once, whatever its text says
		expect(p.total.at(-1)).toBe(1);
		expect(JSON.stringify(p)).not.toContain("BUSY");
		expect(JSON.stringify(p)).not.toContain("a lot of work");
	});

	test("ids the wire would refuse are not attributed (the project total still counts them)", () => {
		const p = fold([
			row("run.started", slotTs(1000), "bad id <script>", "T-1"),
		]);
		expect(p.total.at(-1)).toBe(1);
		expect(p.runs).toEqual([]);
		pulseSchema.parse(p);
	});

	test("it keeps the busiest runs and tasks only", () => {
		const rows = Array.from({ length: 100 }, (_, i) =>
			row("run.started", slotTs(1000), `r${i}`, `T-${i}`),
		);
		const p = fold(rows);
		expect(p.runs.length).toBe(40);
		expect(p.tasks.length).toBe(80);
	});

	const wide = (buckets: number, agents: number, perBucket: number) => {
		const MSB = 30_000;
		const now = 1_000 * MSB + 1;
		const rows: PulseRow[] = [];
		for (let a = 0; a < agents; a++)
			for (let b = 0; b < buckets; b++)
				for (let k = 0; k < perBucket; k++)
					rows.push(
						row("run.activity_changed", (1000 - b) * MSB, `r${a}`, `T-${a}`),
					);
		return foldPulse(rows, { now, buckets, bucketMs: MSB });
	};

	test("payload bytes: ten agents streaming flat out for the whole window", () => {
		// 20 events/s x 30 s = 600 per bucket, every bucket, ten agents
		const bytes = JSON.stringify(wide(24, 10, 600)).length;
		expect(bytes).toBeLessThan(4_000);
	});

	test("payload bytes: a board of 1,300 active cards and 130 runs cannot make it grow past its caps", () => {
		const MSB = 30_000;
		const rows: PulseRow[] = [];
		for (let i = 0; i < 1300; i++)
			for (let b = 0; b < 24; b++)
				rows.push(
					row(
						"run.activity_changed",
						(1000 - b) * MSB,
						`r${i % 130}`,
						`T-${i}`,
					),
				);
		const p = foldPulse(rows, {
			now: 1_000 * MSB + 1,
			buckets: 24,
			bucketMs: MSB,
		});
		const bytes = JSON.stringify(p).length;
		expect(p.runs.length).toBe(40);
		expect(p.tasks.length).toBe(80);
		// the largest it can ever be (40 runs + 80 tasks + total, 60 buckets, 4-digit counts)
		const full = new Array(60).fill(9999);
		const worst = JSON.stringify({
			...p,
			buckets: 60,
			total: full,
			runs: Array.from({ length: 40 }, (_, i) => ({
				runId: `r${i}`.padEnd(100, "x"),
				taskId: `T-${i}`.padEnd(100, "x"),
				counts: full,
			})),
			tasks: Array.from({ length: 80 }, (_, i) => ({
				taskId: `T-${i}`.padEnd(100, "x"),
				counts: full,
			})),
		}).length;
		expect(bytes).toBeLessThan(20_000);
		// even the schema's own worst case (100-character ids, 60 buckets of 9999) is bounded
		expect(worst).toBeLessThan(120_000);
		expect(() =>
			pulseSchema.parse(JSON.parse(JSON.stringify(p))),
		).not.toThrow();
	});
});
