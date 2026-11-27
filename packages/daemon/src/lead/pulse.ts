import { z } from "zod";
import {
	PULSE_EVENT_TYPES,
	PULSE_EVENTS,
	PULSE_NOT_COUNTED,
	pulseTaskOf,
	pulseTokensOf,
} from "./pulse-events.ts";

/**
 * `lead.pulse`'s fold (LEAD-PLAN 3.8): counts of host-recorded events per run
 * and per task in fixed buckets, newest last. PURE: rows in, small arrays out.
 *
 * Honest by construction:
 *  - a bucket holds a COUNT of events the host wrote (`pulse-events.ts`);
 *    no text of any kind is read, so no agent-authored string can be a level;
 *  - a token sample counts only when the run's total ROSE since its previous
 *    sample (the sample fires on a timer; an unchanged total is silence);
 *  - an empty window is all zeros, which the screen draws as a flat line;
 *  - buckets are ABSOLUTE slots (`floor(ts / bucketMs)`), so the desk can keep
 *    appending to the same series from the live channel without re-aligning.
 */

export const PULSE_BUCKETS_DEFAULT = 24;
export const PULSE_WINDOW_MINUTES_DEFAULT = 12;
export const PULSE_WINDOW_MINUTES_MAX = 120;
/** A bucket's count never exceeds this (four digits on the wire): ten agents at 20 events/s still show their relative shape in a 30 s bucket. */
export const PULSE_COUNT_MAX = 9999;
export const PULSE_RUNS_MAX = 40;
export const PULSE_TASKS_MAX = 80;
/** Events from a clock this far ahead are treated as "now"; further ahead they are dropped. */
export const PULSE_SKEW_MS = 60_000;

const counts = (n: number) =>
	z.array(z.number().int().min(0).max(PULSE_COUNT_MAX)).max(n);
const ID = z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/);

export const pulseSchema = z.object({
	/** The server's clock when it read; the desk uses it to correct its own. */
	now: z.number().int(),
	bucketMs: z.number().int().positive(),
	buckets: z.number().int().positive().max(60),
	/** `floor(now / bucketMs)`: the last bucket's absolute slot. The first is `endSlot - buckets + 1`. */
	endSlot: z.number().int(),
	/** The event types that were counted: the table in `pulse-events.ts`. */
	events: z.array(z.string().max(60)).max(30),
	/** What exists but is not counted, in words written here. */
	notCounted: z.array(z.string().max(80)).max(10),
	/** Every counted event of the project, bucketed: the meeting / Home pulse. */
	total: counts(60),
	runs: z
		.array(z.object({ runId: ID, taskId: ID.nullable(), counts: counts(60) }))
		.max(PULSE_RUNS_MAX),
	tasks: z
		.array(z.object({ taskId: ID, counts: counts(60) }))
		.max(PULSE_TASKS_MAX),
	/** The read hit its row cap: the oldest events of the window are missing. */
	truncated: z.boolean(),
});
export type Pulse = z.infer<typeof pulseSchema>;

/** The part of an `events` row the fold reads. Rows must come in `seq` order. */
export interface PulseRow {
	type: string;
	ts: number;
	runId: string | null;
	taskId: string | null;
	payload: unknown;
}

export interface FoldOptions {
	now: number;
	buckets: number;
	bucketMs: number;
	/** The run's last token total BEFORE the window, when there was one. */
	baselines?: ReadonlyMap<string, number>;
	truncated?: boolean;
}

const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
/** An id the wire accepts; anything else is not attributed (the project total still counts it). */
const safeId = (id: string | null): string | null =>
	id !== null && ID_RE.test(id) ? id : null;
const clamp = (n: number) => Math.min(n, PULSE_COUNT_MAX);

export function foldPulse(rows: readonly PulseRow[], o: FoldOptions): Pulse {
	const { now, buckets, bucketMs } = o;
	const endSlot = Math.floor(now / bucketMs);
	const first = endSlot - buckets + 1;
	const total = new Array<number>(buckets).fill(0);
	const byRun = new Map<
		string,
		{ taskId: string | null; counts: number[]; sum: number }
	>();
	const byTask = new Map<string, { counts: number[]; sum: number }>();
	const tokens = new Map<string, number>(o.baselines ?? []);

	const bump = <T extends { counts: number[]; sum: number }>(
		m: Map<string, T>,
		key: string,
		i: number,
		make: () => T,
	) => {
		let e = m.get(key);
		if (!e) {
			e = make();
			m.set(key, e);
		}
		e.counts[i] = clamp((e.counts[i] ?? 0) + 1);
		e.sum += 1;
		return e;
	};

	for (const r of rows) {
		const kind = PULSE_EVENTS[r.type];
		if (!kind) continue;
		const ts = Number.isFinite(r.ts) ? r.ts : Number.NaN;
		if (Number.isNaN(ts)) continue;
		// A token sample moves the baseline even when it falls outside the window or does not count.
		let counted = true;
		if (kind === "tokens") {
			const t = pulseTokensOf(r.payload);
			const key = r.runId ?? pulseTaskOf(r);
			if (t === null || key === null) counted = false;
			else {
				const before = tokens.get(key);
				tokens.set(key, t);
				// No earlier total known: a first sample is not a delta, and a drop is a reset.
				counted = before !== undefined && t > before;
			}
		}
		if (!counted) continue;
		let slot = Math.floor(ts / bucketMs);
		if (slot > endSlot) {
			if (ts - now > PULSE_SKEW_MS) continue; // from the future: not evidence of now
			slot = endSlot;
		}
		if (slot < first) continue;
		const i = slot - first;
		total[i] = clamp((total[i] ?? 0) + 1);
		const task = safeId(pulseTaskOf(r));
		const run = safeId(r.runId);
		if (run)
			bump(byRun, run, i, () => ({
				taskId: task,
				counts: new Array<number>(buckets).fill(0),
				sum: 0,
			}));
		if (task)
			bump(byTask, task, i, () => ({
				counts: new Array<number>(buckets).fill(0),
				sum: 0,
			}));
	}

	const busiest = <T extends { sum: number }>(m: Map<string, T>, cap: number) =>
		[...m]
			.sort((a, b) => b[1].sum - a[1].sum || (a[0] < b[0] ? -1 : 1))
			.slice(0, cap);
	return {
		now,
		bucketMs,
		buckets,
		endSlot,
		events: [...PULSE_EVENT_TYPES],
		notCounted: [...PULSE_NOT_COUNTED],
		total,
		runs: busiest(byRun, PULSE_RUNS_MAX).map(([runId, v]) => ({
			runId,
			taskId: v.taskId,
			counts: v.counts,
		})),
		tasks: busiest(byTask, PULSE_TASKS_MAX).map(([taskId, v]) => ({
			taskId,
			counts: v.counts,
		})),
		truncated: o.truncated ?? false,
	};
}
