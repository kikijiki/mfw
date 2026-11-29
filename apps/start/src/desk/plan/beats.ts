import {
	PULSE_EVENTS,
	pulseTaskOf,
	pulseTokensOf,
} from "@mfw/daemon/lead/pulse-events";
import { RUN_PHASE_EVENTS } from "@mfw/daemon/lead/run-phase";

/**
 * Which live events the plan reacts to, and how. A table, so the rule "no
 * motion without an event" is one thing to read and test.
 *
 * Every entry is an event the host recorded (the audit log, through the single
 * `live.events` channel). A beat is a ripple on a node, a landing is the ring
 * when a task's work reached the main line on a host record, a refetch is the
 * plan being read again. Nothing here is a timer.
 *
 * What COUNTS as activity is `PULSE_EVENTS` (`daemon/lead/pulse-events.ts`),
 * the same table `lead.pulse` folds the audit log with, so the past minute
 * (the server) and the next one (this channel) are counted by one rule.
 */

/** The part of a stored event the plan reads. */
export interface PlanEvent {
	type: string;
	ts: number;
	runId?: string | null | undefined;
	taskId?: string | null | undefined;
	payload?: unknown;
}

export interface Reaction {
	/** Ripple this task's node (the batcher still limits it to one per 800 ms). */
	beat: string | null;
	/** Count this event in the run's activity strip (the run id). */
	run: string | null;
	/** Count this event in the card's activity (the task id). */
	task: string | null;
	/** The event is activity at all: it counts in the project's pulse. */
	counted: boolean;
	/** The host recorded this task's work reaching the main line: play the landing ring. */
	land: string | null;
	/** The plan's data may have changed: read it again (batched by the caller). */
	refetch: boolean;
}

/** Events that move the plan: a card's status, a run's life, who holds a card, the hierarchy, a merge, a human action. */
export const PLAN_EVENTS: ReadonlySet<string> = new Set([
	"task.created",
	"task.status_changed",
	"task.edited",
	"task.deleted",
	"task.claimed",
	"task.claim_released",
	"task.quarantined",
	// A node says its run's phase, so each of these moves it.
	...RUN_PHASE_EVENTS,
	"run.activity_changed",
	"run.group_changed",
	"merge.completed",
	"human.override",
	"clarify.raised",
	"clarify.resolved",
	"brain.action",
]);

/** A counted event that is NOT a ripple on the node: the landing ring is its motion. */
const LANDS_NOT_RIPPLES: ReadonlySet<string> = new Set(["merge.completed"]);

const NONE: Reaction = {
	beat: null,
	run: null,
	task: null,
	counted: false,
	land: null,
	refetch: false,
};

/** Runs whose last token total is remembered (the least recently seen is forgotten first). */
const TOKEN_RUNS_MAX = 512;

/**
 * Maps events to reactions. It remembers the last token total of each run so a
 * usage sample is activity only when the agent actually did more (the sample
 * fires on a timer; an unchanged total is silence, and silence stays still).
 */
export class BeatMapper {
	private readonly tokens = new Map<string, number>();

	react(e: PlanEvent): Reaction {
		const task = pulseTaskOf(e);
		const run = e.runId ?? null;
		const kind = PULSE_EVENTS[e.type];
		let counted = kind !== undefined;
		if (kind === "tokens") counted = this.rose(run ?? task, e.payload);
		const refetch = PLAN_EVENTS.has(e.type);
		if (!counted && !refetch) return NONE;
		return {
			beat: counted && task && !LANDS_NOT_RIPPLES.has(e.type) ? task : null,
			run: counted ? run : null,
			task: counted ? task : null,
			counted,
			land: e.type === "merge.completed" && task ? task : null,
			refetch,
		};
	}

	/** Did this run's token total rise since the last sample? */
	private rose(key: string | null, payload: unknown): boolean {
		const total = pulseTokensOf(payload);
		if (key === null || total === null) return false;
		// The same rule as the server's fold (`lead/pulse.ts`): a FIRST sample is not a delta, it only sets the baseline; equal or lower totals (a reset) set a new baseline and are silence.
		const before = this.tokens.get(key);
		this.tokens.delete(key);
		this.tokens.set(key, total);
		while (this.tokens.size > TOKEN_RUNS_MAX) {
			const oldest = this.tokens.keys().next().value;
			if (oldest === undefined) break;
			this.tokens.delete(oldest);
		}
		return before !== undefined && total > before;
	}
}
