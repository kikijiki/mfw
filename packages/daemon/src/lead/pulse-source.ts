import type { ProjectDb } from "@mfw/db/client";
import { events } from "@mfw/db/schema";
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import {
	foldPulse,
	PULSE_BUCKETS_DEFAULT,
	type Pulse,
	type PulseRow,
	pulseSchema,
} from "./pulse.ts";
import { PULSE_EVENT_TYPES, pulseTokensOf } from "./pulse-events.ts";

/** Rows read for one window; past it the pulse says `truncated`. */
export const PULSE_ROW_CAP = 20_000;
/** Runs whose "total before the window" is looked up (the fold keeps the busiest 40 anyway). */
const BASELINE_RUNS_CAP = 60;

/**
 * Reads the window's counted events from the audit log (one indexed read on
 * `ts`, newest rows kept when over the cap) and the token total each sampled
 * run had just before it, then folds. No task, run or transcript is read, and
 * no payload field but the token numbers is ever looked at.
 */
export async function collectPulse(
	db: ProjectDb,
	input: { windowMinutes: number; buckets?: number },
	now: number,
): Promise<Pulse> {
	const buckets = input.buckets ?? PULSE_BUCKETS_DEFAULT;
	const windowMs = input.windowMinutes * 60_000;
	const bucketMs = Math.max(1000, Math.floor(windowMs / buckets));
	// Absolute slots: the window starts at the first bucket's edge.
	const start = (Math.floor(now / bucketMs) - buckets + 1) * bucketMs;
	const newestFirst = await db
		.select({
			seq: events.seq,
			type: events.type,
			ts: events.ts,
			runId: events.runId,
			taskId: events.taskId,
			payload: sql<string>`json_extract(${events.payload}, '$')`.as("p"),
		})
		.from(events)
		.where(
			and(
				gte(events.ts, new Date(start)),
				inArray(events.type, [...PULSE_EVENT_TYPES]),
			),
		)
		.orderBy(desc(events.seq))
		.limit(PULSE_ROW_CAP + 1);
	const truncated = newestFirst.length > PULSE_ROW_CAP;
	const rows = newestFirst.slice(0, PULSE_ROW_CAP).reverse();

	const sampled = [
		...new Set(
			rows.flatMap((r) =>
				r.type === "run.usage_sampled" && r.runId ? [r.runId] : [],
			),
		),
	].slice(0, BASELINE_RUNS_CAP);
	const baselines = new Map<string, number>();
	await Promise.all(
		sampled.map(async (runId) => {
			const [prev] = await db
				.select({ payload: sql<string>`json_extract(${events.payload}, '$')` })
				.from(events)
				.where(
					and(
						eq(events.runId, runId),
						eq(events.type, "run.usage_sampled"),
						lt(events.ts, new Date(start)),
					),
				)
				.orderBy(desc(events.seq))
				.limit(1);
			const t = prev ? pulseTokensOf(parse(prev.payload)) : null;
			if (t !== null) baselines.set(runId, t);
		}),
	);

	const folded = foldPulse(
		rows.map(
			(r): PulseRow => ({
				type: r.type,
				ts: +r.ts,
				runId: r.runId,
				taskId: r.taskId,
				payload: parse(r.payload),
			}),
		),
		{ now, buckets, bucketMs, baselines, truncated },
	);
	return pulseSchema.parse(folded);
}

function parse(s: unknown): unknown {
	if (typeof s !== "string") return s;
	try {
		return JSON.parse(s);
	} catch {
		return null;
	}
}
