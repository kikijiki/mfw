import { parseAboutRef } from "@mfw/core/node-ref";
import type { Screen } from "../shell/screen";

/**
 * The screen follows the talk (LEAD-PLAN 0.2). When the lead's answer is about
 * exactly one thing and that thing is not on the screen, the screen turns to
 * it, and the thread says so in plain words with a way back. All of the rule is
 * here, pure, so a fake clock can test it:
 *
 *  - never within `OWN_NAV_GUARD_MS` of the owner's own navigation (a click,
 *    a key, the browser's Back: anything the screen did not do itself);
 *  - never while the owner is typing, while a peek or a dialog is open, or
 *    while meeting mode is on;
 *  - never for an answer that was already there when the desk opened, and
 *    never twice for one answer;
 *  - never when the answer is about several things: it points at them with
 *    phrase links instead, and the owner chooses.
 */

export const OWN_NAV_GUARD_MS = 10_000;

/** What an answer can be about: the distinct node refs of its phrase links and its citations. */
export function answerRefs(a: {
	spans?: readonly { ref?: string | undefined }[] | undefined;
	citations: readonly { kind: string; id: string }[];
}): string[] {
	const out: string[] = [];
	const add = (ref: string) => {
		if (parseAboutRef(ref) !== null && !out.includes(ref)) out.push(ref);
	};
	for (const c of a.citations) {
		if (c.kind === "task" || c.kind === "run" || c.kind === "decision")
			add(`${c.kind}:${c.id}`);
	}
	for (const s of a.spans ?? []) if (s.ref) add(s.ref);
	return out;
}

/** The one ref an answer is about, or `null` when it is about none or several. */
export function turnTarget(refs: readonly string[]): string | null {
	return refs.length === 1 ? (refs[0] ?? null) : null;
}

/** Where a ref lives on the desk: a task is shown on the plan, near its neighbours. */
export function screenOfRef(ref: string): Screen | null {
	const parsed = parseAboutRef(ref);
	if (!parsed) return null;
	switch (parsed.kind) {
		case "task":
			return { kind: "plan", around: parsed.id };
		case "run":
			return { kind: "run", id: parsed.id };
		case "decision":
			return { kind: "decision", id: parsed.id };
		case "group":
			return { kind: "compare", id: parsed.id };
		case "brain":
			return { kind: "notebook" };
	}
}

/** Whether the screen already shows the thing: nothing is turned for what the owner can already see. */
export function screenShows(
	screen: Screen,
	ref: string,
	/** The nodes the plan has drawn right now; `null` when the plan is not on the screen. */
	drawn: ReadonlySet<string> | null,
): boolean {
	const parsed = parseAboutRef(ref);
	if (!parsed) return false;
	switch (screen.kind) {
		case "plan":
			return (
				(parsed.kind === "task" || parsed.kind === "group") &&
				drawn?.has(parsed.id) === true
			);
		case "task":
			return parsed.kind === "task" && screen.id === parsed.id;
		case "review":
			return parsed.kind === "task" && screen.taskId === parsed.id;
		case "run":
			return parsed.kind === "run" && screen.id === parsed.id;
		case "decision":
			return parsed.kind === "decision" && screen.id === parsed.id;
		case "compare":
			return parsed.kind === "group" && screen.id === parsed.id;
		case "notebook":
			return parsed.kind === "brain";
		case "board":
			return screen.search.node === ref;
		default:
			return false;
	}
}

/**
 * Tells the screen's own move from the owner's. Whoever asks for a navigation
 * of its own says where it is going; the next move is its own only if it
 * arrives exactly there. Any other arrival is the owner's, however soon it
 * comes, and spends the token either way. No clock: a time window mistook a
 * quick owner for the screen and so lost their move.
 */
export class NavToken {
	private to: string | null = null;

	/** About to navigate to `to` while the screen is at `from`. A move to where we already are moves nothing. */
	expect(to: string, from: string): void {
		this.to = to === from ? null : to;
	}

	/** The screen moved to `here`: was that the move asked for? */
	take(here: string): boolean {
		const own = this.to === here;
		this.to = null;
		return own;
	}
}

export interface TurnState {
	/** When the owner last moved the screen themselves (ms), or `null`. */
	lastOwnNavAt: number | null;
	/** Answers already decided about (turned or not). */
	handled: readonly string[];
}

export const TURN_START: TurnState = { lastOwnNavAt: null, handled: [] };

export type TurnWhy =
	| "own-nav"
	| "typing"
	| "peek"
	| "meeting"
	| "no-target"
	| "already-shown"
	| "handled";

export type TurnEvent =
	| { type: "own-nav"; at: number }
	| {
			type: "answer";
			at: number;
			id: string;
			/** `turnTarget` of the answer. */
			target: string | null;
			screen: Screen;
			drawn: ReadonlySet<string> | null;
			typing: boolean;
			peek: boolean;
			meeting: boolean;
	  };

export type TurnAction =
	| { kind: "turn"; ref: string; to: Screen }
	| { kind: "stay"; why: TurnWhy };

const KEEP_HANDLED = 200;

/** One step: the new state, and what to do about an answer (nothing for an own navigation). */
export function turnStep(
	state: TurnState,
	event: TurnEvent,
): { state: TurnState; action: TurnAction | null } {
	if (event.type === "own-nav") {
		return {
			state: { ...state, lastOwnNavAt: event.at },
			action: null,
		};
	}
	if (state.handled.includes(event.id)) {
		return { state, action: { kind: "stay", why: "handled" } };
	}
	const next: TurnState = {
		...state,
		handled: [...state.handled, event.id].slice(-KEEP_HANDLED),
	};
	const stay = (why: TurnWhy) => ({
		state: next,
		action: { kind: "stay", why } as const,
	});
	if (event.target === null) return stay("no-target");
	if (event.meeting) return stay("meeting");
	if (
		state.lastOwnNavAt !== null &&
		event.at - state.lastOwnNavAt < OWN_NAV_GUARD_MS
	)
		return stay("own-nav");
	if (event.typing) return stay("typing");
	if (event.peek) return stay("peek");
	if (screenShows(event.screen, event.target, event.drawn))
		return stay("already-shown");
	const to = screenOfRef(event.target);
	if (!to) return stay("no-target");
	return {
		state: next,
		action: { kind: "turn", ref: event.target, to },
	};
}
