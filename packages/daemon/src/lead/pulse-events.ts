/**
 * The events that are "activity" (LEAD-PLAN 3.8): the one list both `lead.pulse`
 * (the server's fold of the audit log) and the desk's beat mapper (the live
 * channel) read, so a past minute and a live one are counted by the same rule.
 *
 * Pure, with no imports: the desk imports it from the client. Every name is an
 * event the host's emitters write (`packages/core/src/events.ts`); the test
 * `lead-pulse.test.ts` fails when an emitter renames one, and
 * `apps/start/src/lib/live.ts applyEvent` handles the same names.
 *
 * What is NOT here, on purpose: any agent-authored text, and any event whose
 * only content is an agent's say-so. `run.usage_sampled` is the host reading
 * the agent's transcript totals: it counts only when the total ROSE.
 */

export type PulseKind = "tokens" | "run" | "task";

/** event type -> how it is counted. */
export const PULSE_EVENTS: Readonly<Record<string, PulseKind>> = {
	// tokens: the host sampled the run's transcript totals; counts only when they rose.
	"run.usage_sampled": "tokens",
	// a run's life, and its asking (approvals requested and questions are `run.activity_changed`).
	"run.started": "run",
	"run.state_changed": "run",
	"run.activity_changed": "run",
	"run.subagents_changed": "run",
	// a card's life.
	"task.status_changed": "task",
	"task.claimed": "task",
	"merge.completed": "task",
};

export const PULSE_EVENT_TYPES: readonly string[] = Object.keys(PULSE_EVENTS);

/**
 * Tool calls are not a host event today: the host only totals them from the
 * transcript after the fact (`transcript-summary.ts`), with no time. They are
 * therefore NOT counted, rather than invented into buckets.
 */
export const PULSE_NOT_COUNTED = ["tool calls (no timed host record)"] as const;

/** The task an event belongs to, from the row or, failing that, its payload. */
export function pulseTaskOf(e: {
	taskId?: string | null | undefined;
	payload?: unknown;
}): string | null {
	if (e.taskId) return e.taskId;
	const p = e.payload as { taskId?: unknown } | null | undefined;
	return typeof p?.taskId === "string" ? p.taskId : null;
}

/** The token total of a `run.usage_sampled` payload, or null when it is not numbers. */
export function pulseTokensOf(payload: unknown): number | null {
	const p = payload as { tokensIn?: unknown; tokensOut?: unknown } | null;
	const a = p?.tokensIn;
	const b = p?.tokensOut;
	if (typeof a !== "number" || typeof b !== "number") return null;
	if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) return null;
	return a + b;
}
