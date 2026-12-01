import type { brainActions } from "@mfw/db/schema";
import type { ActTool } from "./brain-runtime/actions.ts";
import type { ENV_ALLOW_TOOL } from "./containment/dev-env-card.ts";
import type { HOST_MERGE_TOOL } from "./merge-gate.ts";

/**
 * WHAT THE OWNER'S "YES" ON A CARD LANDS. Every held card the owner may answer
 * is one of the kinds below, and each says which run, if any, a yes sends to
 * land: that run is then the owner's decision (`owner-decision.ts`), recorded
 * in the same transaction as the card moves, whichever screen, API call or
 * restart the yes came through. The table covers every kind by its type, so a
 * card kind added without a line here does not compile, and a card whose tool
 * is not in it cannot be approved at all (`answerHeld`).
 *
 * Types only are taken from the modules that name the host's own card tools, so
 * this one can be read by any of them.
 */

/** Every `brain_actions.tool` a card can hold. */
export type CardKind = ActTool | typeof HOST_MERGE_TOOL | typeof ENV_ALLOW_TOOL;

type Card = Pick<typeof brainActions.$inferSelect, "args" | "effects">;

/** The run a yes on the card sends to land; null: it lands nothing. */
type Lands = (card: Card) => string | null;

const runOf: Lands = (card) => {
	const runId = (card.args as { runId?: unknown } | null)?.runId;
	return typeof runId === "string" ? runId : null;
};

/** A yes to the card changes nothing about what lands. */
const lands = (): string | null => null;

export const CARD_YES: Readonly<Record<CardKind, Lands>> = {
	// The queue's card for a merge that changes files this machine runs: a yes
	// sends that run on to land.
	host_executed_merge: runOf,
	// The lead's pick of an attempt: a yes is the owner's pick.
	select_winner: runOf,
	// A yes starts a review, never a landing: what lands after it is judged by
	// the same rules as without it, and the card says nothing of landing.
	request_review: lands,
	// A yes allows an environment to be built, not a merge.
	env_allow: lands,
	// Board edits, runs, notes, budgets: none of them sends a run to land. Some
	// would end a waiting decision, which `overOwner` refuses first.
	create_tasks: lands,
	update_task: lands,
	reparent: lands,
	split_task: lands,
	merge_tasks: lands,
	set_status: lands,
	answer_question: lands,
	spawn: lands,
	spawn_attempts: lands,
	steer: lands,
	stop: lands,
	pause: lands,
	resume: lands,
	notify_human: lands,
	set_budget: lands,
	set_plan: lands,
	note: lands,
	sleep: lands,
};

/** Whether this tool is a card kind at all. */
export const isCardKind = (tool: string): tool is CardKind =>
	Object.hasOwn(CARD_YES, tool);

/** The kinds whose yes sends a run to land. */
export const LANDING_CARD_TOOLS: readonly CardKind[] = (
	Object.keys(CARD_YES) as CardKind[]
).filter((kind) => CARD_YES[kind] !== lands);

/** The run a yes on this card sends to land, or null. */
export function landsOnYes(tool: string, card: Card): string | null {
	return isCardKind(tool) ? CARD_YES[tool](card) : null;
}
