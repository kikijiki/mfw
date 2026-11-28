/**
 * What the owner is told about holds. The owner's pause is theirs alone: their
 * resume lifts it and nothing else, so when something else still holds, these
 * sentences say what. All of them are the host's words.
 */

type LeadHold = "owner" | "budget";

/** Whether the owner's own pause is on: only then is "resume" theirs to offer. */
export const ownerHolds = (holds: readonly LeadHold[] | undefined): boolean =>
	holds?.includes("owner") ?? false;

const LEAD_PAUSED = "Paused. I won't make new decisions until you say so.";
const LEAD_BACK = "Back on it.";
const LEAD_STILL_AT_LIMIT =
	"Your pause is lifted. I’m still paused at a spending limit: answer its note.";

/** What the lead says after the owner pressed pause or resume. */
export function afterLeadHold(
	paused: boolean,
	holds: readonly LeadHold[],
): string {
	if (paused) return LEAD_PAUSED;
	return holds.includes("budget") ? LEAD_STILL_AT_LIMIT : LEAD_BACK;
}

/** What is said after the owner pressed Pause on a run; `held`: its task is. */
export const afterRunPause = (held: boolean): string =>
	held
		? "Paused. Nothing else starts on this task until you resume."
		: "Stopped. This run belongs to no task, so there is nothing to hold.";

/** Why a re-plan did not start (`clarify.answer`'s typed reason). */
type ReplanFailure = "over_budget" | "spending_limit" | "launch";

const REPLAN: Record<ReplanFailure, string> = {
	over_budget:
		"This budget is over its limit, so planning did not start. Your answers are saved.",
	spending_limit:
		"A spending limit is holding this, so planning did not start. Answer the spending note first. Your answers are saved.",
	launch:
		"Planning did not start. Your answers are saved, and sending them again tries again.",
};

/** The host's sentence for a re-plan that did not start; never the daemon's words. */
export const replanFailure = (reason: ReplanFailure): string => REPLAN[reason];

export type TaskStillHeld = "pause" | "awaiting_human" | "spending";

const TASK_WHY: Record<TaskStillHeld, string> = {
	pause: "the lead paused it",
	awaiting_human: "the lead is waiting for your answer about it",
	spending: "a run of it waits at a spending limit",
};

/** After the owner resumed a task: what holds it still, or null. */
export function taskStillHeld(
	stillHeld: readonly TaskStillHeld[],
): string | null {
	return stillHeld.length === 0
		? null
		: `Your pause is lifted. It is still on hold: ${stillHeld.map((s) => TASK_WHY[s]).join(", and ")}.`;
}
