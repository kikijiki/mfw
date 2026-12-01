import type { CodexLoginHolder } from "@mfw/core/events";
import { lastTried, runPhase } from "@mfw/daemon/lead/run-phase";
import type { DeskNodeState, DeskPlan, PlanNode } from "@mfw/daemon/lead/types";
import { formatDuration } from "../../lib/format";
import type { AgentState } from "../motion";
import { dataLabel, dataTitle, readsAsSpeech, said, shownTitle } from "./data";
import { compareIds, type LayoutEdge, type RouteLayout } from "./layoutRoute";

/**
 * What the plan screen says about a node, in words, from the host's records
 * only. Pure: the components print what these functions return and add no
 * status word of their own. The vocabulary is the neutral one ("landed",
 * "working", "waiting"): the strong words (verified, merged, ...) reach a
 * screen only through the server's claim path, never from here.
 */

/** The mark a node wears. Every state has its own shape, so colour is never the only signal. */
export type NodeShape =
	| "face" // working: a face with a letter tab
	| "flat" // idle: flat eyes, nothing running
	| "ring" // held: needs you
	| "cross" // failed
	| "glass" // in review
	| "bar" // blocked
	| "dash" // drafting
	| "hollow" // waiting
	| "solid" // landed
	| "dashed" // parked
	| "stack" // a fold of many
	| "progress" // an epic or group with its ring
	| "half"; // a run not over, with no agent at work

export interface StateLook {
	/** The state in two or three plain words. */
	word: string;
	shape: NodeShape;
	/** The shape, in words, for the legend and the screen-reader list. */
	cue: string;
}

export const STATE_LOOK: Record<DeskNodeState, StateLook> = {
	live: { word: "working", shape: "face", cue: "a face with open eyes" },
	// A run is open with no agent counted at work: no face, and the line under
	// the name says which it is.
	unfinished: {
		word: "run still open",
		shape: "half",
		cue: "a half-filled circle",
	},
	idle: {
		word: "marked in progress, nothing running",
		shape: "flat",
		cue: "flat eyes",
	},
	held: { word: "needs you", shape: "ring", cue: "a ring around the dot" },
	failed: { word: "failed", shape: "cross", cue: "a cross" },
	review: { word: "in review", shape: "glass", cue: "an eye shape" },
	blocked: { word: "blocked", shape: "bar", cue: "a bar across the dot" },
	drafting: { word: "being drafted", shape: "dash", cue: "a dashed circle" },
	wait: { word: "waiting", shape: "hollow", cue: "an empty circle" },
	done: { word: "landed", shape: "solid", cue: "a filled circle" },
	parked: { word: "parked", shape: "dashed", cue: "a dotted outline" },
	goal: { word: "in progress", shape: "progress", cue: "a ring that fills" },
	goaldone: { word: "all landed", shape: "progress", cue: "a full ring" },
};

/** The order things draw and read in when nothing else decides: what needs a person first. */
const STATE_RANK: Record<DeskNodeState, number> = {
	held: 0,
	live: 1,
	unfinished: 2,
	failed: 3,
	review: 4,
	idle: 5,
	blocked: 6,
	wait: 7,
	drafting: 8,
	goal: 9,
	parked: 10,
	goaldone: 11,
	done: 12,
};
export const stateRank = (s: DeskNodeState): number => STATE_RANK[s];

const nf = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, one: string, many = `${one}s`) =>
	`${nf(n)} ${n === 1 ? one : many}`;

/** The one small line under a node's name. */
/** A fold's state: shut, open, or open with a next page of its cards to show. */
export type FoldOpen = boolean | "more";

export function nodeSub(
	node: PlanNode,
	now: number,
	expanded: FoldOpen = false,
): string {
	if (node.kind === "fold" && node.fold) {
		const word = node.fold.class === "done" ? "landed" : "parked";
		if (!expanded) return `open the ${word} cards`;
		if (expanded === "more") return `show ${FOLD_PAGE} more`;
		return node.fold.cards > 0 ? "the rest are not drawn" : "close the list";
	}
	if (node.kind === "group" && node.ring) {
		const r = node.ring;
		const landed = r.counts.done;
		return `${nf(landed)} of ${nf(r.total)} landed`;
	}
	const since = (at: number | null) =>
		at === null ? null : formatDuration(Math.max(0, now - at));
	switch (node.note.kind) {
		case "running": {
			const t = since(node.note.at);
			return t ? `working, ${t}` : "working";
		}
		case "review_wait": {
			const t = since(node.note.at);
			return t
				? `waiting for the codex login, ${t}`
				: "waiting for the codex login";
		}
		case "starting":
			return "starting";
		case "wrapping":
			return "mfw is wrapping up its run";
		case "merging":
			return "in the merge queue";
		case "stuck":
			return "its landing keeps failing";
		case "no_run":
			return "marked in progress, nothing running";
		case "needs_you":
			return "needs you";
		case "failed":
			return "failed";
		case "review":
			return "in review";
		case "blocked":
			return "blocked";
		case "drafting":
			return "being drafted";
		case "landed": {
			const t = since(node.note.at);
			return t ? `landed ${t} ago` : "landed";
		}
		case "up_next":
			return "up next";
		case "later":
			return "waiting on other cards";
		case "finished":
			return "finished";
		default:
			return STATE_LOOK[node.state].word;
	}
}

/** The name drawn for a node. A fold has no title of its own: it says how many it stands for. */
export function nodeName(node: PlanNode, expanded: FoldOpen = false): string {
	if (node.kind === "fold" && node.fold) {
		const word = node.fold.class === "done" ? "landed" : "parked";
		if (!expanded) return `${nf(node.fold.cards)} ${word}`;
		return node.fold.cards > 0
			? `${nf(node.fold.cards)} more ${word}`
			: `Close the ${word} list`;
	}
	return dataTitle(node.title);
}

/** A node's name as drawn in one piece (the phone's path): `nodeName`, quoted when it could pass for speech. */
export function drawnName(node: PlanNode, expanded: FoldOpen = false): string {
	return node.kind === "fold"
		? nodeName(node, expanded)
		: shownTitle(node.title);
}

/**
 * A title in up to `lines` lines of at most `n` characters, cut with an
 * ellipsis on the last line when there is more (or when one word is longer than
 * a line). Never wider than `n`, whatever the title: a 600-character title and
 * one unbroken word both stay in their column. The full title is in the node's
 * accessible name and the peek.
 */
export function wrapTitle(title: string, n = 20, lines = 2): string[] {
	// Every length and cut counts code points, never UTF-16 halves: an emoji at the cut is whole or gone.
	const len = (s: string) => Array.from(s).length;
	// A cut never leaves an apostrophe at the edge: next to the ellipsis it would read as a quotation mark.
	const head = (s: string, k: number) =>
		Array.from(s)
			.slice(0, k)
			.join("")
			.replace(/['’]+$/u, "");
	const all = Array.from(title);
	const words = all.slice(0, 400).join("").split(/\s+/).filter(Boolean);
	const out: string[] = [];
	let cur = "";
	let cut = all.length > 400;
	for (const [i, raw] of words.entries()) {
		let w = raw;
		if (len(w) > n) {
			w = `${head(w, n - 1)}…`;
			cut = true;
		}
		if (cur === "") cur = w;
		else if (len(`${cur} ${w}`) <= n) cur = `${cur} ${w}`;
		else {
			out.push(cur);
			cur = w;
		}
		if (out.length === lines) {
			cut = true;
			cur = "";
			break;
		}
		if (i === words.length - 1 && cur !== "") out.push(cur);
	}
	if (out.length === 0 && cur !== "") out.push(cur);
	const shown = out.slice(0, lines);
	if (cut && shown.length > 0) {
		const last = (shown[shown.length - 1] as string).replace(/[ ,.;:]+$/, "");
		shown[shown.length - 1] = last.endsWith("…")
			? last
			: len(last) + 1 > n
				? `${head(last, n - 1)}…`
				: `${last}…`;
	}
	return shown.length === 0 ? [""] : shown;
}

/** The agent working on a card, for a sentence: its label (and model) inside quotation marks, or the plain word when it has none. */
export function agentSaid(owner: {
	label: string;
	model?: string | null;
}): string {
	const label = dataLabel(owner.label);
	const model = dataLabel(owner.model ?? "");
	return `${label ? `“${label}”` : "An agent"}${model ? ` (“${model}”)` : ""}`;
}

/** Why a node waits and on what: the titles of its drawn prerequisites that are not finished. These are raw: say them with `said`. */
export function waitingOn(
	plan: Pick<DeskPlan, "nodes" | "edges">,
	id: string,
): { titles: string[]; hidden: number } {
	const byId = new Map(plan.nodes.map((n) => [n.id, n]));
	const titles: string[] = [];
	for (const e of plan.edges) {
		if (e.to !== id) continue;
		const from = byId.get(e.from);
		if (from && from.state !== "done" && from.state !== "goaldone")
			titles.push(from.title);
	}
	titles.sort((a, b) => a.localeCompare(b));
	return { titles, hidden: byId.get(id)?.hiddenDeps ?? 0 };
}

/**
 * The whole sentence for a node, for the screen-reader list and the node's
 * accessible name: "Retry queue. Working, 38m. Waiting on Delivery worker."
 */
export function nodeSentence(
	node: PlanNode,
	plan: Pick<DeskPlan, "nodes" | "edges">,
	now: number,
	expanded: FoldOpen = false,
): string {
	// A fold's name is the host's own count; a card's or group's is someone's words, so it is said inside quotation marks.
	const name =
		node.kind === "fold" ? nodeName(node, expanded) : said(node.title);
	const parts = [`${name}.`, `${capital(nodeSub(node, now, expanded))}.`];
	if (node.kind === "card" && node.owner)
		parts.push(`${agentSaid(node.owner)} is on it.`);
	if (node.kind === "card" && node.state !== "done") {
		const w = waitingOn(plan, node.id);
		const shown = w.titles.slice(0, 3).map((t) => said(t));
		const more = w.titles.length - shown.length;
		const rest = [
			...(more > 0 ? [`${more} more`] : []),
			...(w.hidden > 0 ? [`${plural(w.hidden, "other card")} not drawn`] : []),
		];
		if (shown.length > 0 || rest.length > 0)
			parts.push(`Depends on ${[...shown, ...rest].join(", ")}.`);
	}
	return parts.join(" ");
}

const capital = (s: string) =>
	s === "" ? s : s[0]?.toUpperCase() + s.slice(1);

/** Nodes in route order: layer, then column and row. The reading order of the SR list and the phone path. */
export function routeOrder(layout: RouteLayout): string[] {
	return [...layout.nodes]
		.sort(
			(a, b) =>
				a.layer - b.layer ||
				a.col - b.col ||
				a.row - b.row ||
				compareIds(a.id, b.id),
		)
		.map((n) => n.id);
}

export type Dir = "left" | "right" | "up" | "down";

/**
 * Where an arrow key goes from `from`. Left and right follow an edge to a
 * prerequisite or a dependent (the nearest in row); with no edge that way they
 * go to the nearest node in the neighbouring column. Up and down walk the
 * column. Null when there is nowhere to go.
 */
export function neighbour(
	layout: RouteLayout,
	from: string,
	dir: Dir,
	edges: readonly LayoutEdge[] = layout.edges,
): string | null {
	const me = layout.nodes.find((n) => n.id === from);
	if (!me) return null;
	const byId = new Map(layout.nodes.map((n) => [n.id, n]));
	const nearest = (ids: Iterable<string>, pred: (col: number) => boolean) => {
		let best: { id: string; d: number } | null = null;
		for (const id of ids) {
			const n = byId.get(id);
			if (!n || id === from || !pred(n.col)) continue;
			const d = Math.abs(n.row - me.row) + Math.abs(n.col - me.col) * 0.01;
			if (!best || d < best.d || (d === best.d && compareIds(id, best.id) < 0))
				best = { id, d };
		}
		return best?.id ?? null;
	};
	if (dir === "up" || dir === "down") {
		const column = layout.nodes
			.filter((n) => n.col === me.col)
			.sort((a, b) => a.row - b.row);
		const i = column.findIndex((n) => n.id === from);
		return column[dir === "up" ? i - 1 : i + 1]?.id ?? null;
	}
	const right = dir === "right";
	const linked = edges
		.filter((e) => (right ? e.from === from : e.to === from))
		.map((e) => (right ? e.to : e.from));
	const ahead = (col: number) => (right ? col > me.col : col < me.col);
	const viaEdge = nearest(linked, ahead);
	if (viaEdge) return viaEdge;
	// the neighbouring column, whatever is in it
	const cols = layout.nodes.map((n) => n.col).filter(ahead);
	if (cols.length === 0) return null;
	const target = right ? Math.min(...cols) : Math.max(...cols);
	return nearest(
		layout.nodes.filter((n) => n.col === target).map((n) => n.id),
		() => true,
	);
}

export type KeyAction =
	| { kind: "move"; to: string }
	| { kind: "pick" }
	| { kind: "close" }
	| { kind: "ask" };

const ARROW_DIR: Record<string, Dir> = {
	ArrowLeft: "left",
	ArrowRight: "right",
	ArrowUp: "up",
	ArrowDown: "down",
};

/**
 * What a key does on a node of the graph: arrows move along edges and down
 * columns, Enter or Space opens the peek, Escape closes it, `a` asks about the
 * card (only when asking is possible). Pure, so the whole keyboard map is a
 * table in a test. Null: the key is not ours, leave it alone.
 */
export function routeKey(
	layout: RouteLayout,
	from: string,
	key: string,
	canAsk: boolean,
): KeyAction | null {
	if (key === "Home" || key === "End") {
		const order = routeOrder(layout);
		const to = key === "Home" ? order[0] : order[order.length - 1];
		return to && to !== from ? { kind: "move", to } : null;
	}
	const dir = ARROW_DIR[key];
	if (dir) {
		const to = neighbour(layout, from, dir);
		return to ? { kind: "move", to } : null;
	}
	if (key === "Enter" || key === " ") return { kind: "pick" };
	if (key === "Escape") return { kind: "close" };
	if ((key === "a" || key === "A") && canAsk) return { kind: "ask" };
	return null;
}

/** Layout rank for a node: what needs a person draws first. */
export const layoutRank = (n: PlanNode): number => stateRank(n.state);

// ---------------------------------------------------------------------------
// the agents at work (the now row)
// ---------------------------------------------------------------------------

export interface RunLite {
	runId: string;
	state: string;
	/** Set while its review waits for the Codex login: who had it at the last try. */
	reviewWaitsOn?: CodexLoginHolder | null;
	/** Set while its landing keeps failing. */
	landingStuck?: boolean;
	taskId: string | null;
	taskTitle: string | null;
	label: string;
	model: string;
	activity: string | null;
	startedAt: number;
	liveCostUsd: number | null;
}

/** What an open run with no agent at work is doing, in the host's words. */
export function openRunWords(
	run: Pick<RunLite, "state" | "reviewWaitsOn" | "landingStuck">,
): string {
	switch (
		runPhase({
			state: run.state,
			waits: run.reviewWaitsOn,
			stuck: run.landingStuck,
		})
	) {
		case "review_wait":
			return run.reviewWaitsOn
				? `waiting to be reviewed: ${lastTried(run.reviewWaitsOn)}`
				: "waiting to be reviewed";
		case "starting":
			return "starting";
		case "merging":
			return "in the merge queue";
		case "stuck":
			return "its landing keeps failing: see the note on the desk";
		case "working":
			return "working";
		default:
			return "mfw is wrapping it up";
	}
}

/** An agent's face state from the host's activity record. Unknown or absent activity reads as working: the run is live. */
export function agentStateOf(activity: string | null): AgentState {
	switch (activity) {
		case "needs_answer":
		case "awaiting_approval":
			return "asks";
		case "stalled":
			return "stuck";
		case "idle":
		case "ended":
			return "finished";
		default:
			return "working";
	}
}

/** What the agent is doing, in the host's words for its activity. */
export function agentActivityWord(activity: string | null): string {
	switch (activity) {
		case "needs_answer":
			return "asking a question";
		case "awaiting_approval":
			return "waiting for an approval";
		case "stalled":
			return "stalled";
		case "idle":
			return "between turns";
		case "ended":
			return "finishing up";
		default:
			return "working";
	}
}

export interface AgentGroup {
	key: string;
	name: string;
	runs: RunLite[];
}

/** Four agents or more read as groups, not a list. */
export const GROUP_FROM = 4;

/**
 * Agents grouped by the epic or group their card sits under; the biggest group
 * first, ties by name. A card whose parent has no known name goes to "Other
 * cards" rather than being guessed at.
 */
export function groupAgents(
	runs: readonly RunLite[],
	parentOf: ReadonlyMap<string, string | null>,
	nameOf: ReadonlyMap<string, string>,
): AgentGroup[] {
	const groups = new Map<string, AgentGroup>();
	for (const r of runs) {
		const p = r.taskId ? (parentOf.get(r.taskId) ?? null) : null;
		const name = p ? nameOf.get(p) : undefined;
		const key = name ? `parent:${p}` : "other";
		const g = groups.get(key) ?? {
			key,
			name: name ?? "Other cards",
			runs: [],
		};
		g.runs.push(r);
		groups.set(key, g);
	}
	for (const g of groups.values())
		g.runs.sort(
			(a, b) => a.startedAt - b.startedAt || a.runId.localeCompare(b.runId),
		);
	return [...groups.values()].sort(
		(a, b) => b.runs.length - a.runs.length || a.name.localeCompare(b.name),
	);
}

/** "8 in Architecture, 2 in Performance". */
export function groupSummary(groups: readonly AgentGroup[]): string {
	return groups
		.map((g) => `${g.runs.length} in ${said(g.name, 60)}`)
		.join(", ");
}

// ---------------------------------------------------------------------------
// a one-line account of the plan
// ---------------------------------------------------------------------------

export interface PlanCounts {
	working: number;
	/** Cards whose finished run waits for its review. */
	reviewWaits: number;
	/** Other cards with a run not over and no agent at work. */
	unfinished: number;
	needsYou: number;
	idle: number;
	failed: number;
	review: number;
	waiting: number;
}

export function countNodes(nodes: readonly PlanNode[]): PlanCounts {
	const c: PlanCounts = {
		working: 0,
		reviewWaits: 0,
		unfinished: 0,
		needsYou: 0,
		idle: 0,
		failed: 0,
		review: 0,
		waiting: 0,
	};
	for (const n of nodes) {
		if (n.kind !== "card") continue;
		if (n.state === "live") c.working++;
		else if (n.state === "unfinished") {
			if (n.note.kind === "review_wait") c.reviewWaits++;
			else c.unfinished++;
		} else if (n.state === "held") c.needsYou++;
		else if (n.state === "idle") c.idle++;
		else if (n.state === "failed") c.failed++;
		else if (n.state === "review") c.review++;
		else if (n.state === "wait" || n.state === "blocked") c.waiting++;
	}
	return c;
}

/** "2 working, 1 needs you, 3 waiting". Zero counts say nothing. */
export function countsLine(c: PlanCounts): string {
	const bits: string[] = [];
	if (c.needsYou)
		bits.push(`${nf(c.needsYou)} ${c.needsYou === 1 ? "needs" : "need"} you`);
	if (c.working) bits.push(`${nf(c.working)} working`);
	if (c.reviewWaits) bits.push(`${nf(c.reviewWaits)} waiting to be reviewed`);
	if (c.unfinished) bits.push(`${nf(c.unfinished)} with a run still open`);
	if (c.failed) bits.push(`${nf(c.failed)} failed`);
	if (c.review) bits.push(`${nf(c.review)} in review`);
	if (c.idle)
		bits.push(`${nf(c.idle)} marked in progress with nothing running`);
	if (c.waiting) bits.push(`${nf(c.waiting)} waiting`);
	return bits.join(", ");
}

/** The line under the graph: what is drawn, and what is folded away. */
export function planFoot(plan: DeskPlan): string {
	const shown = plan.nodes.filter((n) => n.kind !== "fold").length;
	const bits: string[] = [];
	const counts = countsLine(countNodes(plan.nodes));
	if (counts) bits.push(`${capital(counts)}.`);
	if (plan.lens === "around") {
		const near = Math.max(shown - 1, 0);
		bits.push(
			near === 0
				? "The card you pointed at. No other card depends on it or is depended on by it."
				: `The card you pointed at and ${plural(near, "card")} within two steps of it.`,
		);
	} else if (
		plan.lens === "epics" &&
		plan.scope === null &&
		plan.focus === null
	) {
		bits.push(
			`${nf(shown)} at the top. The ring on an epic is how much of it has landed; open one to see what is inside.`,
		);
	} else {
		bits.push(`Showing ${plural(shown, "card")}.`);
	}
	const f: string[] = [];
	// Only what is still folded: finished cards drawn as beads are on the route, not away.
	const folded = (cls: "done" | "parked") =>
		plan.nodes.some((n) => n.kind === "fold" && n.fold?.class === cls);
	if (plan.folded.done > 0 && folded("done"))
		f.push(`${nf(plan.folded.done)} landed`);
	if (plan.folded.parked > 0 && folded("parked"))
		f.push(`${nf(plan.folded.parked)} parked`);
	if (f.length > 0)
		bits.push(`${f.join(" and ")} cards are folded away until you open them.`);
	if (plan.notShown > 0)
		bits.push(
			`${plural(plan.notShown, "more open card")} not drawn; search for one to point at it.`,
		);
	return bits.join(" ");
}

/** How many of a fold's cards are drawn at a time: the full board never reaches the page. */
export const FOLD_PAGE = 24;

/**
 * An open fold, a page at a time. The host sends up to forty of a fold's
 * newest cards when it is opened; the screen draws the first `shown` (24, then
 * 24 more) and leaves the rest folded, so opening 1,169 landed cards costs two
 * dozen nodes, not eighty. Pure: the plan in, the plan to draw out. Cards that
 * are cut are counted in the fold node ("N more landed"), never lost, and the
 * edges to them go with them. `more` is true when the fold has a next page.
 */
export function pageFolds(
	plan: DeskPlan,
	expand: "done" | "parked" | null,
	shown: number,
): { plan: DeskPlan; more: boolean } {
	if (!expand) return { plan, more: false };
	const isExtra = (n: PlanNode) =>
		n.kind !== "fold" &&
		(expand === "done"
			? n.state === "done" || n.state === "goaldone"
			: n.state === "parked");
	const extras = plan.nodes.filter(isExtra);
	const cut = extras.slice(Math.max(shown, 0));
	const gone = new Set(cut.map((n) => n.id));
	const cards = cut.reduce((sum, n) => sum + 1 + (n.ring?.total ?? 0), 0);
	const nodes = plan.nodes.filter((n) => !gone.has(n.id));
	const at = nodes.findIndex(
		(n) => n.kind === "fold" && n.fold?.class === expand,
	);
	const have = at >= 0 ? (nodes[at] as PlanNode) : null;
	if (have?.fold) {
		nodes[at] = {
			...have,
			fold: {
				class: expand,
				count: have.fold.count + cut.length,
				cards: have.fold.cards + cards,
			},
		};
	} else {
		// The host sent every card of the fold, so it sent no fold node; an open list still needs a way to close.
		nodes.push({
			id: `fold:${expand}:${plan.scope?.id ?? "root"}`,
			kind: "fold",
			type: null,
			title: expand === "done" ? "Finished work" : "Parked",
			state: expand === "done" ? "done" : "parked",
			parent: null,
			note: { kind: expand === "done" ? "finished" : "later", at: null },
			runIds: [],
			groupId: null,
			cardId: null,
			owner: null,
			ring: null,
			fold: { class: expand, count: cut.length, cards },
			hiddenDeps: 0,
			hop: null,
		});
	}
	return {
		plan: {
			...plan,
			nodes,
			edges: plan.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to)),
		},
		more: cut.length > 0,
	};
}

/**
 * A node's label as drawn: its name in up to two lines, the state under it in
 * up to two, and how far that reaches below the middle of the mark (so a
 * one-line card takes less room in its column than a four-line one).
 */
export function nodeLabel(
	node: PlanNode,
	now: number,
	open: FoldOpen = false,
): { title: string[]; sub: string[]; subY: number; bottom: number } {
	// A name that could pass for the lead speaking is set in quotation marks, put on after the cut so neither is lost.
	const quoted = node.kind !== "fold" && readsAsSpeech(node.title);
	const title = wrapTitle(nodeName(node, open), quoted ? 19 : 20);
	if (quoted) {
		title[0] = `“${title[0] ?? ""}`;
		title[title.length - 1] = `${title[title.length - 1] ?? ""}”`;
	}
	const sub = wrapTitle(nodeSub(node, now, open), 22, 2);
	const subY = 34 + (title.length - 1) * 15 + 17;
	return { title, sub, subY, bottom: subY + (sub.length - 1) * 14 + 7 };
}

/**
 * On the epics lens at the top, the cards that sit in no epic (and the folds)
 * are not drawn among the epics: they are a tray of their own under the route,
 * so a column of loose cards never stands in for an epic's column. Everywhere
 * else, and on a phone (which is a list already), the plan is drawn whole.
 */
export function splitLoose(
	plan: DeskPlan | undefined,
	phone: boolean,
): { drawn: DeskPlan | undefined; loose: PlanNode[] } {
	if (
		!plan ||
		phone ||
		plan.lens !== "epics" ||
		plan.scope !== null ||
		plan.focus !== null
	)
		return { drawn: plan, loose: [] };
	const groups = plan.nodes.filter((n) => n.kind === "group");
	if (groups.length === 0) return { drawn: plan, loose: [] };
	const ids = new Set(groups.map((n) => n.id));
	return {
		drawn: {
			...plan,
			nodes: groups,
			edges: plan.edges.filter((e) => ids.has(e.from) && ids.has(e.to)),
		},
		loose: plan.nodes.filter((n) => n.kind !== "group"),
	};
}
