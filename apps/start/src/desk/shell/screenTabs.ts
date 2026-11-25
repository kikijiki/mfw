/**
 * The folder tabs along the top of the lead's screen, and the words that name
 * a screen. Pure. The tabs are always visible and every page is one click
 * away; "More" holds the rest of the desk's pages in one short menu.
 */

import type { Screen, ScreenKind } from "./screen";

export interface DeskTabSpec {
	id: string;
	label: string;
	/** Where the tab goes. `more` has none: it opens a menu. */
	screen: Screen | null;
	/** The `g` chord, as the keyboard help prints it. */
	key?: string;
}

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
	{ id: "more", label: "More", screen: null },
];

/** What More lists: the desk's other pages. */
export const MORE_PAGES: readonly (DeskTabSpec & { hint: string })[] = [
	{
		id: "notebook",
		label: "The lead's notebook",
		hint: "Its plan, decisions and turns",
		screen: { kind: "notebook" },
	},
	{
		id: "since",
		label: "Since you left",
		hint: "What happened while you were away",
		screen: { kind: "since" },
	},
	{
		id: "triggers",
		label: "Triggers",
		hint: "What wakes the desk up",
		screen: { kind: "triggers" },
	},
	{
		id: "desk-settings",
		label: "Settings for this desk",
		hint: "Lead, board, environments",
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

/** The tab that holds this screen. A task, a review or a comparison is a page of the board; a run belongs to the plan's agents. */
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
		case "home":
			return "home";
		case "capacity":
			return "capacity";
		case "settings":
			return "settings";
		case "decision":
		case "notebook":
		case "node":
		case "since":
		case "triggers":
		case "desk-settings":
			return "more";
		case "not-found":
			return "";
	}
}

export function isHomeKind(kind: ScreenKind): boolean {
	return kind === "home" || kind === "capacity" || kind === "settings";
}

const short = (id: string) =>
	id.length > 12 ? `${id.slice(0, 4)}…${id.slice(-6)}` : id;

/** The screen head's two lines: what kind of page, and what it is about. */
export function screenWords(
	screen: Screen,
	project: string | null,
): { kicker: string; title: string } {
	const desk = project ?? "mfw";
	switch (screen.kind) {
		case "home":
			return { kicker: "Home", title: "Every desk" };
		case "capacity":
			return { kicker: "Home", title: "Capacity" };
		case "settings":
			return { kicker: "Home", title: "Settings" };
		case "plan":
			return { kicker: desk, title: "The plan" };
		case "board":
			return { kicker: desk, title: "The board" };
		case "timeline":
			return { kicker: desk, title: "Timeline" };
		case "task":
			return { kicker: `${desk} · task`, title: screen.id };
		case "run":
			return { kicker: `${desk} · an agent's run`, title: short(screen.id) };
		case "review":
			return { kicker: `${desk} · review`, title: screen.taskId };
		case "compare":
			return { kicker: `${desk} · attempts`, title: short(screen.id) };
		case "decision":
			return { kicker: `${desk} · a decision`, title: `No. ${screen.id}` };
		case "notebook":
			return { kicker: desk, title: "The lead's notebook" };
		case "node":
			return { kicker: desk, title: screen.ref };
		case "docs":
			return { kicker: desk, title: "Docs" };
		case "repo":
			return { kicker: desk, title: "Repo" };
		case "triggers":
			return { kicker: desk, title: "Triggers" };
		case "desk-settings":
			return { kicker: desk, title: "Settings for this desk" };
		case "spend":
			return { kicker: desk, title: "Spending" };
		case "since":
			return { kicker: desk, title: "Since you left" };
		case "not-found":
			return { kicker: "mfw", title: "Nothing here" };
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
