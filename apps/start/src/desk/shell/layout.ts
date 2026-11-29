/**
 * The desk's layout state: lean in or sit back, and the phone's sheet. Pure,
 * so the rules are tested without a browser; `useDeskLayout.ts` binds them to
 * storage and the window.
 *
 * LEAN IN (`\`) shrinks the conversation to a rail so the screen gets the
 * room. The rule the owner asked for is STICKY: automatic only until the owner
 * chooses. Before any manual choice, a screen that wants room (a run, a
 * review) opens leaning in on windows narrower than `AUTO_LEAN_BELOW`. After
 * the owner leans in or out, that choice stays through every tab and screen
 * change, until they change it again. It is remembered per device.
 */

import type { ScreenKind } from "./screen";

/** What the owner chose on this device; `auto` until they choose. */
export type LeanChoice = "auto" | "in" | "out";

export const LEAN_KEY = "mfw:desk:lean";

/** Screens that open leaning in (below `AUTO_LEAN_BELOW`) while the choice is still `auto`. */
export const AUTO_LEAN_KINDS: readonly ScreenKind[] = [
	"run",
	"review",
	"compare",
];
export const AUTO_LEAN_BELOW = 1600;

/** The phone layout: the conversation is the page and the screen is a sheet over it. */
export const PHONE_MAX = 820;

export function parseLeanChoice(raw: unknown): LeanChoice {
	return raw === "in" || raw === "out" ? raw : "auto";
}

/** Is the desk leaning in right now? A manual choice always wins. */
export function resolveLean(input: {
	choice: LeanChoice;
	kind: ScreenKind;
	/** The window's width in CSS px. */
	width: number;
}): boolean {
	if (input.choice === "in") return true;
	if (input.choice === "out") return false;
	return AUTO_LEAN_KINDS.includes(input.kind) && input.width < AUTO_LEAN_BELOW;
}

/**
 * The choice after the owner presses lean. Toggles what they SEE, so pressing
 * it on a screen that auto-leaned in sits back (a manual `out`), not `auto`.
 */
export function toggleLean(current: boolean): LeanChoice {
	return current ? "out" : "in";
}

/** Storage can throw (private window, blocked site data); a preference is never worth a crash. */
export interface LeanStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}

export function readLeanChoice(storage: LeanStorage | null): LeanChoice {
	try {
		return parseLeanChoice(storage?.getItem(LEAN_KEY));
	} catch {
		return "auto";
	}
}

export function writeLeanChoice(
	storage: LeanStorage | null,
	choice: LeanChoice,
): void {
	try {
		if (choice === "auto") return;
		storage?.setItem(LEAN_KEY, choice);
	} catch {
		// The choice still applies to this page view.
	}
}

/**
 * Does a move open the phone's sheet? Every move does (the owner asked to see
 * something) except a QUIET one: the lead turning the screen, or "Put it back".
 * Those happen while the owner reads the conversation, and the sheet would
 * cover the very line that says what happened; it says so there, with
 * "Open it".
 */
export function sheetOpensOnMove(input: {
	phone: boolean;
	quiet: boolean;
}): boolean {
	return input.phone && !input.quiet;
}

/** Did the window just cross from a desktop's width to a phone's? `was` is `null` until the window has been read once. */
export function becamePhone(was: boolean | null, phone: boolean): boolean {
	return was === false && phone;
}

/**
 * A desktop window narrowed to a phone's: the screen that was docked beside the
 * conversation is the sheet now, open as a link to it would open it (a task
 * stays in view; the plan, the desk's front page, leaves the conversation with
 * its strip). Not over a message the owner is writing to the lead.
 */
export function sheetOnBecomingPhone(input: {
	kind: ScreenKind;
	typing: boolean;
}): boolean {
	return !input.typing && sheetStartsOpen(input.kind);
}

/**
 * The phone's sheet starts open when the URL names something other than the
 * desk's own front page (a deep link to a run is a sheet over the
 * conversation), and closed on the plan and on Home.
 */
export function sheetStartsOpen(kind: ScreenKind): boolean {
	return kind !== "plan" && kind !== "home";
}
