/**
 * Which live events the plan reacts to, and how. A table, so the rule "no
 * motion without an event" is one thing to read and test.
 *
 * Every entry is an event the host recorded (the audit log, through the single
 * `live.events` channel). A beat is a ripple on a node, a landing is the ring
 * when a task's work reached the main line on a host record, a refetch is the
 * plan being read again. Nothing here is a timer.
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
	/** Count this event in the run's activity strip. */
	run: string | null;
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
	"run.started",
	"run.state_changed",
	"run.activity_changed",
	"run.group_changed",
	"merge.completed",
	"human.override",
	"clarify.raised",
	"clarify.resolved",
	"brain.action",
]);

/** Events that are a beat on the card's node (an agent did something, or something happened to the card). */
const BEAT_EVENTS: ReadonlySet<string> = new Set([
	"run.started",
	"run.state_changed",
	"run.activity_changed",
	"run.usage_sampled",
	"task.status_changed",
	"task.claimed",
]);

const NONE: Reaction = { beat: null, run: null, land: null, refetch: false };

function taskOf(e: PlanEvent): string | null {
	if (e.taskId) return e.taskId;
	const p = e.payload as { taskId?: unknown } | null | undefined;
	return typeof p?.taskId === "string" ? p.taskId : null;
}

/**
 * Maps events to reactions. It remembers the last token total of each run so a
 * usage sample is a beat only when the agent actually did more (the sample
 * fires on a timer; an unchanged total is silence, and silence stays still).
 */
export class BeatMapper {
	private readonly tokens = new Map<string, number>();

	react(e: PlanEvent): Reaction {
		const task = taskOf(e);
		const run = e.runId ?? null;
		let beat: string | null = null;
		if (BEAT_EVENTS.has(e.type) && task) {
			if (e.type === "run.usage_sampled") {
				const p = e.payload as
					| { tokensIn?: number; tokensOut?: number }
					| undefined;
				const total = (p?.tokensIn ?? 0) + (p?.tokensOut ?? 0);
				const key = run ?? task;
				const before = this.tokens.get(key) ?? 0;
				this.tokens.set(key, total);
				if (total > before) beat = task;
			} else beat = task;
		}
		const inRun = run !== null && e.type.startsWith("run.");
		if (
			!beat &&
			!inRun &&
			!PLAN_EVENTS.has(e.type) &&
			e.type !== "run.usage_sampled"
		)
			return NONE;
		return {
			beat,
			run:
				inRun && (beat !== null || e.type !== "run.usage_sampled") ? run : null,
			land: e.type === "merge.completed" && task ? task : null,
			refetch: PLAN_EVENTS.has(e.type),
		};
	}
}
