/**
 * The folder tabs along the top of the lead's screen, and the words that name
 * a screen. Pure. Every page of the desk is a tab, one click away; which of
 * them fit the pane is `tabFit.ts`'s business.
 */

import type { Screen, ScreenKind } from "./screen";

export interface DeskTabSpec {
	id: string;
	label: string;
	/** Where the tab goes. */
	screen: Screen;
	/** The `g` chord, as the keyboard help prints it. */
	key?: string;
}

/** In the order of the row; the last ones are the first into "More". */
export const DESK_TABS: readonly DeskTabSpec[] = [
	{ id: "plan", label: "Plan", screen: { kind: "plan" }, key: "g p" },
	{
		id: "board",
		label: "Board",
		screen: { kind: "board", search: {} },
		key: "g b",
	},
	{
		id: "timeline",
		label: "Timeline",
		screen: { kind: "timeline", search: {} },
		key: "g t",
	},
	{
		id: "docs",
		label: "Docs",
		screen: { kind: "docs", splat: "" },
		key: "g d",
	},
	{
		id: "repo",
		label: "Repo",
		screen: { kind: "repo", splat: "", search: {} },
		key: "g r",
	},
	{ id: "spend", label: "Spending", screen: { kind: "spend" } },
	{ id: "since", label: "Since you left", screen: { kind: "since" } },
	{ id: "triggers", label: "Triggers", screen: { kind: "triggers" } },
	{
		id: "notebook",
		label: "The lead’s notebook",
		screen: { kind: "notebook" },
	},
	{
		id: "desk-settings",
		label: "Desk settings",
		screen: { kind: "desk-settings" },
	},
];

export const HOME_TABS: readonly DeskTabSpec[] = [
	{ id: "home", label: "Home", screen: { kind: "home" }, key: "g h" },
	{
		id: "capacity",
		label: "Capacity",
		screen: { kind: "capacity", tab: "overview" },
	},
	{
		id: "settings",
		label: "Settings",
		screen: { kind: "settings" },
		key: "g ,",
	},
];

/** The tab that holds this screen. A task, a review or a comparison is a page of the board; a run belongs to the plan's agents; a decision or another node of the lead's is a page of its notebook. */
export function tabOf(kind: ScreenKind): string {
	switch (kind) {
		case "plan":
		case "run":
			return "plan";
		case "board":
		case "task":
		case "review":
		case "compare":
			return "board";
		case "timeline":
			return "timeline";
		case "docs":
			return "docs";
		case "repo":
			return "repo";
		case "spend":
			return "spend";
		case "since":
			return "since";
		case "triggers":
			return "triggers";
		case "notebook":
		case "decision":
		case "node":
			return "notebook";
		case "desk-settings":
			return "desk-settings";
		case "home":
			return "home";
		case "capacity":
			return "capacity";
		case "settings":
			return "settings";
		case "not-found":
			return "";
	}
}

export function isHomeKind(kind: ScreenKind): boolean {
	return kind === "home" || kind === "capacity" || kind === "settings";
}

const short = (id: string) =>
	id.length > 12 ? `${id.slice(0, 4)}…${id.slice(-6)}` : id;

/**
 * The screen head's words: what the page is about, and, only where the title
 * alone would not say (an id, a number), a line above it that does. Empty for a
 * screen that fills its own head (`ScreenHeadSlot`).
 */
export function screenWords(screen: Screen): { kicker: string; title: string } {
	switch (screen.kind) {
		case "home":
			return { kicker: "", title: "Every desk" };
		case "capacity":
			return { kicker: "", title: "Capacity" };
		case "settings":
			return { kicker: "", title: "Settings" };
		case "plan":
		case "task":
		case "spend":
		case "since":
			return { kicker: "", title: "" };
		case "board":
			return { kicker: "", title: "The board" };
		case "timeline":
			return { kicker: "", title: "Timeline" };
		case "run":
			return { kicker: "An agent's run", title: short(screen.id) };
		case "review":
			return { kicker: "Review", title: screen.taskId };
		case "compare":
			return { kicker: "Attempts", title: short(screen.id) };
		case "decision":
			return { kicker: "A decision", title: `No. ${screen.id}` };
		case "notebook":
			return { kicker: "", title: "The lead's notebook" };
		case "node":
			return { kicker: "", title: screen.ref };
		case "docs":
			return { kicker: "", title: "Docs" };
		case "repo":
			return { kicker: "", title: "Repo" };
		case "triggers":
			return { kicker: "", title: "Triggers" };
		case "desk-settings":
			return { kicker: "", title: "Desk settings" };
		case "not-found":
			return { kicker: "", title: "Nothing here" };
	}
}

/** A `g` chord's target: `g p` is the plan. Only desk pages have one on a desk. */
export function chordTarget(
	key: string,
	onDesk: boolean,
): Screen | "settings" | "home" | null {
	if (key === "h") return "home";
	if (key === ",") return "settings";
	if (!onDesk) return null;
	return DESK_TABS.find((t) => t.key === `g ${key}`)?.screen ?? null;
}
