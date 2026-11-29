import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import {
	lastTried,
	RUN_PHASE_EVENTS,
	waitedFor,
} from "@mfw/daemon/lead/run-phase";
import type { DeskTask } from "@mfw/daemon/lead/types";
import { cancelSentence } from "@mfw/daemon/merge-approval";
import { PLAN_EVENTS } from "../../plan/beats";
import { dataLabel, dataTitle } from "../../plan/data";
import { STATE_LOOK } from "../../plan/planView";

/**
 * The Task screen's view model: the host's words for what the server sent. Pure,
 * so every state can be tested without a browser.
 *
 * Trust: a card's title, a run's label, a tool's name, a reason someone gave are
 * DATA. They come back out of here only through the shared sanitizer
 * (`dataTitle` / `dataLabel`, which are `quoteData`) and are drawn inside
 * quotation marks or a quote frame. The words around them are the host's, taken
 * from closed tables below; a status the table does not know is drawn as
 * quoted data, never as the host's word. The class of a fact (seen, told, my
 * read) is the SERVER's field; nothing here reads it out of any text.
 */

export const HISTORY_PAGE = 20;
export const RUNS_PAGE = 10;
/** The title is drawn this long in the head; the whole of it (up to the server's cap) is under the head when it was cut. */
export const HEAD_TITLE_MAX = 140;

/** The board's own statuses in plain words. A custom column is drawn as quoted data instead. */
const BOARD_STATUS: Readonly<Record<string, string>> = {
	draft: "a draft",
	backlog: "the backlog",
	ready: "up next",
	in_progress: "in progress",
	blocked: "blocked",
	review: "in review",
	done: "finished",
	archived: "archived",
};

/** A board status as words in a sentence: a known one is the host's, any other is quoted data. */
export function statusPhrase(status: string): string {
	return (
		BOARD_STATUS[status] ?? `“${dataLabel(status, 40) || "another column"}”`
	);
}

/** A run's lifecycle state in plain, neutral words. Unknown states read as "ended", never as a claim. */
const RUN_STATE: Readonly<Record<string, string>> = {
	starting: "starting",
	running: "working",
	ended: "wrapping up",
	finalizing: "wrapping up",
	merging: "being queued to land",
	completed: "finished",
	failed: "failed",
	finalize_error: "failed",
	killed: "stopped",
	stopped: "stopped",
	cancelled: "stopped",
};

export function runStateWord(state: string): string {
	return RUN_STATE[state] ?? "ended";
}

/**
 * What a run is doing, or what it waits for and who has that: a postponed
 * review never reads as work going on.
 */
export function runLine(
	run: Pick<DeskTask["runs"]["rows"][number], "state" | "waits">,
): string {
	if (!run.waits) return runStateWord(run.state);
	return `waiting to be reviewed: ${lastTried(run.waits)}, and the review starts once ${waitedFor(run.waits, "it is free")}`;
}

/** The head: "H-44 · working" over the title. The id is the board's own. */
export function kicker(task: DeskTask["task"]): string {
	return `${dataLabel(task.id, 60) || "card"} · ${STATE_LOOK[task.state].word}`;
}

/** The title as drawn in the head, and whether the card's whole title is longer than that. */
export function headTitle(title: string): { shown: string; cut: boolean } {
	const shown = dataTitle(title, HEAD_TITLE_MAX);
	const whole = dataTitle(title, 400);
	return { shown, cut: whole !== shown };
}

/** Who moved a card, in words. */
const MOVER: Record<DeskTask["history"]["rows"][number]["by"], string> = {
	owner: "You",
	lead: "The lead",
	host: "The host",
	other: "Someone",
};

/**
 * One history row as a sentence in the host's words; the reason, when there is
 * one, is returned apart so it is drawn in quotation marks.
 */
export function historyLine(h: DeskTask["history"]["rows"][number]): {
	text: string;
	reason: string | null;
} {
	const reason = h.reason ? dataLabel(h.reason, 240) || null : null;
	if (h.kind === "landing_cancelled") {
		return {
			text: h.cause ? cancelSentence(h.cause) : PLAIN.cancelledUnknown,
			reason: null,
		};
	}
	if (h.kind === "moved_while_landing") {
		const at = h.to ? statusPhrase(h.to) : null;
		return {
			text: `It was moved${at ? ` to ${at}` : ""} while its work was landing, so the host closed it.`,
			reason: null,
		};
	}
	if (h.kind === "created") {
		return {
			text: h.by === "owner" ? "You created it." : `${MOVER[h.by]} created it.`,
			reason: null,
		};
	}
	const to = h.to ? statusPhrase(h.to) : null;
	const from = h.from ? statusPhrase(h.from) : null;
	const where = from && to ? ` from ${from} to ${to}` : to ? ` to ${to}` : "";
	return { text: `${MOVER[h.by]} moved it${where}.`, reason };
}

/** A check's result as the host's word; the verifier is the host's. */
export function checkWord(
	result: DeskTask["checks"]["items"][number]["result"],
): string {
	return result === "passed"
		? "passed"
		: result === "failed"
			? "failed"
			: "not run yet";
}

/** What a check is, in the host's words; the command or the paths are data, drawn apart. */
export function checkKind(
	kind: DeskTask["checks"]["items"][number]["kind"],
): string {
	return kind === "run"
		? "Runs"
		: kind === "files"
			? "Needs these files"
			: "Needs a change against the base";
}

/** What a step in the agent's transcript says about itself, in the host's words. */
export function stepResult(ok: boolean | null): string | null {
	return ok === null ? null : ok ? null : "the tool reported an error";
}

/** The checklist, as the card has it: ticked by whoever ticked it. */
export function criteriaLine(c: DeskTask["criteria"]): string {
	return c.total === 0
		? "No checklist."
		: `${c.met} of ${c.total} ticked on the card. Nothing has checked them.`;
}

/** The run to open from the header: the one at work, else the newest. */
export function runToOpen(data: DeskTask): string | null {
	return data.task.owner?.runId ?? data.runs.rows[0]?.runId ?? null;
}

/** How much older history is not shown yet. */
export function moreHistory(h: DeskTask["history"]): number {
	return Math.max(0, h.total - h.rows.length);
}

export function moreRuns(r: DeskTask["runs"]): number {
	return Math.max(0, r.total - r.rows.length);
}

/** The live events that make the card be read again. */
export const TASK_EVENTS: ReadonlySet<string> = new Set([
	"task.created",
	"task.status_changed",
	"task.edited",
	"task.deleted",
	"task.claimed",
	"task.claim_released",
	...RUN_PHASE_EVENTS,
	"run.activity_changed",
	"verify.check",
	"merge.completed",
	"merge.cancelled",
	"merge.moved_while_landing",
	"human.override",
	"brain.action",
]);

/**
 * What of the task screen a live event makes it read again: this card, and the
 * map of the cards near it. Any of those may be moved by an event about itself,
 * so the map follows what the plan follows, whichever card it names.
 */
export function taskScreenReads(
	event: { type: string; taskId?: string | null | undefined },
	taskId: string,
): { card: boolean; near: boolean } {
	return {
		card: touchesTask(event, taskId),
		near: PLAN_EVENTS.has(event.type),
	};
}

/** Whether a live event is about this card, or about a run (which carries no card id) and so may be. */
export function touchesTask(
	event: { type: string; taskId?: string | null | undefined },
	taskId: string,
): boolean {
	if (!TASK_EVENTS.has(event.type)) return false;
	return event.taskId == null || event.taskId === taskId;
}
