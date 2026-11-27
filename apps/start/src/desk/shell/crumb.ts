/**
 * The way back from a detail screen ("← Board"). Pure: the shell keeps the
 * trail (the place seen at each history index) and asks `crumbFor` what the
 * breadcrumb on this place says and does. A tab screen has none.
 *
 * A detail is a task, a run, a review, a comparison, a decision or another
 * node; and a board or timeline with a card docked beside it (`?node=`), which
 * is what choosing a card there does on a wide window.
 */

import type { KeyBinding } from "../../lib/keyboard";
import type { Place, Screen, ScreenKind } from "./screen";
import { isHomeKind } from "./screenTabs";

/** The place seen at each of the browser's history indexes, in this page load. */
export type Trail = (Place | undefined)[];

export interface Crumb {
	/** The screen it goes to, in the host's words. */
	name: string;
	to: Screen;
	/** How many history entries back that screen is; `null`: it is not behind us on this desk, so navigate to it. */
	steps: number | null;
}

const NAMES: Record<ScreenKind, string> = {
	plan: "The plan",
	board: "Board",
	timeline: "Timeline",
	docs: "Docs",
	repo: "Repo",
	spend: "Spending",
	since: "Since you left",
	triggers: "Triggers",
	notebook: "The lead’s notebook",
	"desk-settings": "Desk settings",
	task: "Task",
	run: "The run",
	review: "Review",
	compare: "Attempts",
	decision: "The decision",
	node: "The entry",
	home: "Home",
	capacity: "Capacity",
	settings: "Settings",
	"not-found": "Back",
};

const docked = (s: Screen): boolean =>
	(s.kind === "board" || s.kind === "timeline") && Boolean(s.search.node);

/** What one detail page is, whatever tab or position it is at; `null` for a tab screen. */
function detailKey(s: Screen): string | null {
	switch (s.kind) {
		case "task":
		case "run":
		case "compare":
		case "decision":
			return JSON.stringify([s.kind, s.id]);
		case "review":
			return JSON.stringify([s.kind, s.taskId]);
		case "node":
			return JSON.stringify([s.kind, s.ref]);
		case "board":
		case "timeline":
			// Every card docked on one page is that one detail: back leaves the dock.
			return docked(s) ? JSON.stringify([s.kind, "docked"]) : null;
		default:
			return null;
	}
}

/** Where a detail belongs when nothing behind it says: its natural parent. */
function parentOf(s: Screen): Screen {
	switch (s.kind) {
		case "task":
		case "run":
		case "compare":
			return { kind: "board", search: {} };
		case "review":
			return { kind: "task", id: s.taskId };
		case "board":
		case "timeline": {
			const { node: _node, tab: _tab, ...rest } = s.search;
			return { ...s, search: rest };
		}
		default:
			return { kind: "plan" };
	}
}

/** The breadcrumb for the place at history index `index`, or `null` on a screen that has none. */
export function crumbFor(
	place: Place,
	trail: Trail,
	index: number,
): Crumb | null {
	const { screen, project } = place;
	const key = detailKey(screen);
	if (key === null || project === null) return null;
	let back = index - 1;
	// Entries of this same page (its own tabs) are stepped over.
	for (; back >= 0; back--) {
		const seen = trail[back];
		if (!seen || seen.project !== project || detailKey(seen.screen) !== key)
			break;
	}
	const prev = back >= 0 ? trail[back] : undefined;
	if (
		prev &&
		prev.project === project &&
		!isHomeKind(prev.screen.kind) &&
		prev.screen.kind !== "not-found"
	)
		return {
			name: NAMES[prev.screen.kind],
			to: prev.screen,
			steps: index - back,
		};
	const to = parentOf(screen);
	return { name: NAMES[to.kind], to, steps: null };
}

/** What the breadcrumb is called to assistive tech. */
export function crumbLabel(name: string): string {
	return `Back to ${name.replace(/^The /, "the ")}`;
}

/** Is a sheet, a peek, a menu, a list or a toast open? Escape is theirs. */
export function overlayOpen(): boolean {
	if (typeof document === "undefined") return false;
	return (
		document.querySelector(
			'[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-toasts]',
		) !== null
	);
}

/**
 * Escape as the breadcrumb's key. It is not for text fields (the registry keeps
 * single keys out of them), and it leaves the key alone when something is open
 * or has already used it.
 */
export function backBinding({
	enabled,
	run,
	overlayOpen: blocked,
}: {
	enabled: boolean;
	run: () => void;
	overlayOpen: () => boolean;
}): KeyBinding {
	return {
		key: "Escape",
		label: "Back to where you came from",
		group: "Desk",
		enabled,
		when: (e) => !e.defaultPrevented && !blocked(),
		run,
	};
}
