/**
 * What is on the lead's screen, derived from the URL and back.
 *
 * The URL is the source of truth: `screenOf` reads it, `hrefOf` writes it, and
 * the two are inverses for every screen (`screen.test.ts` walks `ROUTES`). Both
 * are pure, so the shell, the tabs, the palette and the tests all agree on one
 * mapping.
 *
 * URLs are today's (`/p/<project>/...`, `/fleet/...`): the desk's shorter
 * scheme and the redirect table from the old paths are a later step, and
 * changing a path is a change to this file and `routes.tsx` only.
 *
 * `/_scaffold/<today's path>` is the temporary mount of a page that has not
 * been rebuilt (`scaffold.ts`). It maps to the same screen with `scaffold`
 * set, and only while scaffolds are enabled; otherwise it is an unknown path.
 */

import { deskNameKey } from "@mfw/daemon/lead/desk-name";
import { href, type NodeSearch, parseNodeSearch } from "~/routes";
import { type ParsedNodeRef, parseNodeRef } from "../../lib/nodeRef";
import { scaffoldEnabled } from "./scaffold-flag";

export const SCAFFOLD_PREFIX = "/_scaffold";

/** The primitives catalog's address: a page of its own, not a screen, and present only while scaffolds are. */
export const CATALOG_PATH = `${SCAFFOLD_PREFIX}/catalog`;
export function isCatalogPath(pathname: string): boolean {
	return pathname.replace(/\/$/, "").endsWith(CATALOG_PATH);
}

export interface BoardSearch extends NodeSearch {
	q?: string;
	label?: string;
	priority?: string;
	type?: string;
	gate?: "review";
}

export interface RepoSearch {
	ref?: string;
	run?: string;
	path?: string;
	file?: string;
	q?: string;
	kind?: string;
	mode?: "two-dot";
	f?: string;
}

export type CapacityTab = "overview" | "resources" | "runpod" | "openrouter";

export type Screen =
	| { kind: "home" }
	| { kind: "capacity"; tab: CapacityTab }
	| { kind: "settings"; tab?: string }
	/**
	 * The plan and where it is looking, so Back and Forward move inside it and a
	 * drill-in can be linked: the epics lens (`epic` is the container opened),
	 * the cards near one card, and an open fold.
	 */
	| {
			kind: "plan";
			lens?: "epics";
			focus?: string;
			around?: string;
			expand?: "done" | "parked";
	  }
	| { kind: "board"; search: BoardSearch }
	| { kind: "timeline"; search: NodeSearch }
	| { kind: "task"; id: string; tab?: string; t?: string }
	| { kind: "run"; id: string; entry?: number; q?: string }
	| { kind: "review"; taskId: string }
	| { kind: "compare"; id: string }
	| { kind: "decision"; id: number }
	| { kind: "notebook" }
	/** A node the desk has no screen of its own for yet (a turn, a subagent, a merge). */
	| { kind: "node"; ref: string }
	| { kind: "docs"; splat: string; q?: string }
	| { kind: "repo"; splat: string; search: RepoSearch }
	| { kind: "triggers"; highlight?: string }
	| { kind: "desk-settings" }
	| { kind: "spend" }
	| { kind: "since" }
	| { kind: "not-found" };

export type ScreenKind = Screen["kind"];

export const SCREEN_KINDS = [
	"home",
	"capacity",
	"settings",
	"plan",
	"board",
	"timeline",
	"task",
	"run",
	"review",
	"compare",
	"decision",
	"notebook",
	"node",
	"docs",
	"repo",
	"triggers",
	"desk-settings",
	"spend",
	"since",
	"not-found",
] as const satisfies readonly ScreenKind[];

/** Screens of the home (fleet-wide), as opposed to a desk. */
export const HOME_KINDS: readonly ScreenKind[] = [
	"home",
	"capacity",
	"settings",
];

/** Where the owner is: a desk (project) or Home, with what is on the screen. */
export interface Place {
	/** The desk's project; `null` on Home screens. */
	project: string | null;
	screen: Screen;
	/** True at `/_scaffold/...`: the screen shows the old page, temporarily. */
	scaffold: boolean;
	/** How the address spells the desk's name, when that is not `project`. Whether it may mean that desk depends on the desks there are (`deskForAddress`). */
	spelled?: string;
}

export type SearchInput = Record<string, unknown> | string | null | undefined;

// ---------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------

function searchRecord(search: SearchInput): Record<string, unknown> {
	if (!search) return {};
	if (typeof search !== "string") return search;
	const out: Record<string, unknown> = {};
	for (const [k, v] of new URLSearchParams(search)) out[k] = v;
	return out;
}

/** The router's search parser coerces bare numbers and booleans; a path or id is still a string. */
function str(value: unknown, max = 600): string | undefined {
	const s =
		typeof value === "number" || typeof value === "boolean"
			? String(value)
			: value;
	return typeof s === "string" && s.length > 0 && s.length <= max
		? s
		: undefined;
}

function decode(segment: string): string | null {
	try {
		return decodeURIComponent(segment);
	} catch {
		return null;
	}
}

/** The mount prefix (`/mfw`) is the router's business; strip it if a caller passes it. */
function stripBase(pathname: string): string {
	const base = (import.meta.env?.BASE_URL ?? "/").replace(/\/+$/, "");
	if (base && (pathname === base || pathname.startsWith(`${base}/`)))
		return pathname.slice(base.length) || "/";
	return pathname;
}

const NOT_FOUND: Place = {
	project: null,
	screen: { kind: "not-found" },
	scaffold: false,
};

function nodeScreen(ref: ParsedNodeRef, raw: string): Screen {
	switch (ref.kind) {
		case "task":
			return { kind: "task", id: ref.id };
		case "run":
			return { kind: "run", id: ref.id };
		case "sub":
			return { kind: "run", id: ref.runId };
		case "group":
			return { kind: "compare", id: ref.id };
		case "decision":
			return { kind: "decision", id: ref.id };
		case "brain":
			return { kind: "notebook" };
		default:
			return { kind: "node", ref: raw };
	}
}

function repoSearchOf(s: Record<string, unknown>): RepoSearch {
	return {
		ref: str(s.ref),
		run: str(s.run),
		path: str(s.path),
		file: str(s.file),
		q: str(s.q),
		kind: str(s.kind),
		mode: s.mode === "two-dot" ? "two-dot" : undefined,
		f: str(s.f),
	};
}

function boardSearchOf(s: Record<string, unknown>): BoardSearch {
	return {
		q: str(s.q, 200),
		label: str(s.label, 200),
		priority: str(s.priority, 200),
		type: str(s.type, 200),
		gate: s.gate === "review" ? "review" : undefined,
		...parseNodeSearch(s),
	};
}

/** The plan's view from its search: `?lens=epics&epic=ID`, `?near=ID`, `?fold=done|parked`. Anything else is the plain plan. */
function planOf(s: Record<string, unknown>): Screen {
	const near = str(s.near, 200);
	if (near) return { kind: "plan", around: near };
	// `epic` is what the plan writes; `focus` (the name of the `lead.plan` input) is read too, so either link works.
	const focus = str(s.epic, 200) ?? str(s.focus, 200);
	const lens = s.lens === "epics" || focus ? ("epics" as const) : undefined;
	const fold = s.fold === "done" || s.fold === "parked" ? s.fold : undefined;
	return compact({ kind: "plan" as const, lens, focus, expand: fold });
}

/** Drop `undefined` keys so equal screens compare equal. */
function compact<T extends object>(o: T): T {
	return Object.fromEntries(
		Object.entries(o).filter(([, v]) => v !== undefined),
	) as T;
}

/** Which place a URL is. An unknown path is the `not-found` screen, never a guess. */
export function placeOf(pathname: string, search?: SearchInput): Place {
	let path = stripBase(pathname);
	let scaffold = false;
	if (path === SCAFFOLD_PREFIX || path.startsWith(`${SCAFFOLD_PREFIX}/`)) {
		// Without scaffolds enabled this is an ordinary unknown path.
		if (!scaffoldEnabled()) return NOT_FOUND;
		scaffold = true;
		path = path.slice(SCAFFOLD_PREFIX.length) || "/";
	}
	const s = searchRecord(search);
	const parts: string[] = [];
	for (const raw of path.split("/")) {
		if (raw === "") continue;
		const d = decode(raw);
		if (d === null) return NOT_FOUND;
		parts.push(d);
	}
	const at = (screen: Screen, project: string | null = null): Place => ({
		project,
		screen,
		scaffold,
		...(project !== null && parts[1] !== project ? { spelled: parts[1] } : {}),
	});

	const [head, second, ...rest] = parts;
	if (head === undefined) return at({ kind: "home" });
	if (head === "settings" && second === undefined)
		return at({ kind: "settings", tab: str(s.tab, 32) });
	if (head === "fleet") {
		if (second === undefined) return at({ kind: "capacity", tab: "overview" });
		if (
			rest.length === 0 &&
			(second === "resources" || second === "runpod" || second === "openrouter")
		)
			return at({ kind: "capacity", tab: second });
		return NOT_FOUND;
	}
	if (head !== "p" || second === undefined) return NOT_FOUND;

	// However the address spaces the name, it is that desk: the server and the browser must read it alike.
	const project = deskNameKey(second);
	const [section, arg, ...more] = rest;
	const on = (screen: Screen) => at(screen, project);
	if (section === undefined) return on(planOf(s));
	switch (section) {
		case "board":
			if (arg !== undefined) return NOT_FOUND;
			return on({ kind: "board", search: compact(boardSearchOf(s)) });
		case "flow":
			if (arg !== undefined) return NOT_FOUND;
			return on({ kind: "timeline", search: compact(parseNodeSearch(s)) });
		case "n": {
			// A node ref may contain `/` (`sub:<run>/<call>`): the rest is one ref.
			const raw = [arg, ...more].join("/");
			const parsed = arg === undefined ? null : parseNodeRef(raw);
			if (!parsed) return NOT_FOUND;
			const screen = nodeScreen(parsed, raw);
			if (screen.kind === "task") {
				const { tab, t } = parseNodeSearch(s);
				return on(compact({ ...screen, tab, t }));
			}
			if (screen.kind === "run") {
				const entry = Number(s.entry);
				return on(
					compact({
						...screen,
						entry: Number.isFinite(entry) && entry >= 0 ? entry : undefined,
					}),
				);
			}
			return on(screen);
		}
		case "tasks": {
			if (arg === undefined || more.length > 0) return NOT_FOUND;
			const { tab, t } = parseNodeSearch(s);
			return on(compact({ kind: "task" as const, id: arg, tab, t }));
		}
		case "runs": {
			if (arg === undefined || more.length > 0) return NOT_FOUND;
			const entry = Number(s.entry);
			return on(
				compact({
					kind: "run" as const,
					id: arg,
					entry: Number.isFinite(entry) && entry >= 0 ? entry : undefined,
					q: str(s.q, 200),
				}),
			);
		}
		case "review":
			if (arg === undefined || more.length > 0) return NOT_FOUND;
			return on({ kind: "review", taskId: arg });
		case "docs":
			return on(
				compact({
					kind: "docs" as const,
					splat: [arg, ...more].filter((x) => x !== undefined).join("/"),
					q: str(s.q, 200),
				}),
			);
		case "repo":
			return on({
				kind: "repo",
				splat: [arg, ...more].filter((x) => x !== undefined).join("/"),
				search: compact(repoSearchOf(s)),
			});
		case "triggers":
			if (arg !== undefined) return NOT_FOUND;
			return on(
				compact({ kind: "triggers" as const, highlight: str(s.highlight) }),
			);
		case "settings":
			if (arg !== undefined) return NOT_FOUND;
			return on({ kind: "desk-settings" });
		case "spend":
			if (arg !== undefined) return NOT_FOUND;
			return on({ kind: "spend" });
		case "since":
			if (arg !== undefined) return NOT_FOUND;
			return on({ kind: "since" });
		default:
			return NOT_FOUND;
	}
}

/** The screen a URL puts on the lead's screen. */
export function screenOf(pathname: string, search?: SearchInput): Screen {
	return placeOf(pathname, search).screen;
}

// ---------------------------------------------------------------------------
// writing
// ---------------------------------------------------------------------------

function query(params: Record<string, string | undefined>): string {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined || value === "") continue;
		parts.push(
			`${key}=${encodeURIComponent(value).replace(/%3A/gi, ":").replace(/%2F/gi, "/")}`,
		);
	}
	return parts.length ? `?${parts.join("&")}` : "";
}

const segments = (path: string): string =>
	path
		.split("/")
		.filter((x) => x.length > 0)
		.map(encodeURIComponent)
		.join("/");

function need(project: string | null | undefined, screen: Screen): string {
	if (!project) throw new Error(`hrefOf: a ${screen.kind} screen needs a desk`);
	return project;
}

/** The URL of a screen on a desk. The inverse of `screenOf`. */
export function hrefOf(
	screen: Screen,
	project?: string | null,
	opts?: { scaffold?: boolean },
): string {
	const path = plainHref(screen, project);
	return opts?.scaffold ? `${SCAFFOLD_PREFIX}${path}` : path;
}

function plainHref(screen: Screen, project?: string | null): string {
	switch (screen.kind) {
		case "home":
		case "not-found":
			return href.home();
		case "capacity":
			return screen.tab === "overview"
				? href.fleet()
				: `${href.fleet()}/${screen.tab}`;
		case "settings":
			return `${href.settings()}${query({ tab: screen.tab })}`;
		case "plan":
			return `${href.project(need(project, screen))}${query({
				lens: screen.around ? undefined : screen.lens,
				epic: screen.around ? undefined : screen.focus,
				near: screen.around,
				fold: screen.around ? undefined : screen.expand,
			})}`;
		case "board":
			return href.board(need(project, screen), screen.search);
		case "timeline":
			return href.flow(need(project, screen), screen.search);
		case "task": {
			const base = href.task(need(project, screen), screen.id);
			return `${base}${query({ tab: screen.tab, t: screen.t })}`;
		}
		case "run": {
			const base = href.run(need(project, screen), screen.id);
			return `${base}${query({
				entry: screen.entry === undefined ? undefined : String(screen.entry),
				q: screen.q,
			})}`;
		}
		case "review":
			return href.review(need(project, screen), screen.taskId);
		case "compare":
			return href.node(need(project, screen), `group:${screen.id}`);
		case "decision":
			return href.node(need(project, screen), `decision:${screen.id}`);
		case "notebook":
			return href.node(need(project, screen), "brain");
		case "node":
			return href.node(need(project, screen), screen.ref);
		case "docs": {
			const [source, ...key] = screen.splat.split("/").filter(Boolean);
			return href.docs(need(project, screen), {
				source,
				key: key.join("/") || undefined,
				q: screen.q,
			});
		}
		case "repo": {
			const base = href.repo(need(project, screen));
			const splat = segments(screen.splat);
			const s = screen.search;
			return `${base}${splat ? `/${splat}` : ""}${query({ ...s })}`;
		}
		case "triggers":
			return href.triggers(need(project, screen), screen.highlight);
		case "desk-settings":
			return href.projectSettings(need(project, screen));
		case "spend":
			return `${href.project(need(project, screen))}/spend`;
		case "since":
			return `${href.project(need(project, screen))}/since`;
	}
}
