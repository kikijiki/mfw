import type { TaskSize, TaskStatus, TaskType } from "@mfw/core/types";
import type { TaskRecord } from "./index.ts";

/**
 * Read models over the in-memory task index, for lists that must not carry
 * bodies: the slim row, the paged list, the epic/group rollup, the "now" set
 * and title search. Everything here is a pure fold over `TaskRecord[]` that
 * reads frontmatter and sidecar state only; no body, template or document is
 * touched, so the cost is the number of cards, not their size.
 */

export const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set([
	"done",
	"archived",
]);

export const isOpen = (status: TaskStatus): boolean =>
	!TERMINAL_STATUSES.has(status);

/** What a draft is doing; the slim `stage`. Null for every other status. */
export type SlimStage =
	| "queued"
	| "expanding"
	| "waiting_for_answers"
	| "retrying"
	| "failed";

/** A task without its document: everything a list, board column or palette needs. */
export interface SlimTask {
	id: string;
	/** The numeric id suffix; the stable sort key and the cursor. */
	num: number;
	title: string;
	/** The board's task type (`implementation`, `spike`, `epic`, `maintenance`). */
	kind: TaskType;
	status: TaskStatus;
	parent: string | null;
	dependsOn: string[];
	priority: string;
	ownsCount: number;
	acceptance: { done: number; total: number };
	/** ISO instants; the board sorts on them. */
	createdAt: string;
	updatedAt: string;
	/*
	 * The fields below are left out when empty, not sent as null: a board of
	 * 1,300 cards carries them on a few dozen, and a null costs bytes on every row.
	 */
	size?: TaskSize;
	/** The run (or attempt group) holding the claim: somebody is working on it. */
	agent?: string;
	/** A draft's expansion phase. */
	stage?: SlimStage;
	/** ISO instant a done or archived task reached that status. */
	closed?: string;
	/** One line on why it ended up here: the superseding task, else the first line of its block reason. */
	outcome?: string;
	labels?: string[];
	/** Where a draft goes once expanded. Drafts only. */
	afterExpansion?: "backlog" | "ready";
	/** How many task-specific checks it carries (project merge checks come on top). */
	checks?: number;
}

const OUTCOME_MAX = 140;

function oneLine(text: string | null | undefined): string | null {
	const first = (text ?? "").split("\n", 1)[0]?.trim() ?? "";
	if (first.length === 0) return null;
	return first.length <= OUTCOME_MAX
		? first
		: `${first.slice(0, OUTCOME_MAX - 1).trimEnd()}…`;
}

function stageOf(
	rec: TaskRecord,
	waiting: ReadonlySet<string>,
): SlimStage | null {
	if (rec.status !== "draft") return null;
	if (rec.state.claimedByGroupId !== null) return "expanding";
	if (waiting.has(rec.id)) return "waiting_for_answers";
	if (rec.state.draftExhausted) return "failed";
	return rec.state.draftAttempts > 0 ? "retrying" : "queued";
}

export function slimTask(
	rec: TaskRecord,
	waiting: ReadonlySet<string>,
): SlimTask {
	const fm = rec.file.frontmatter;
	const created = fm.created ? new Date(fm.created).getTime() : 0;
	const changedAt = rec.state.statusChangedAt ?? created;
	let done = 0;
	for (const c of rec.file.criteria) if (c.checked) done++;
	const checks = fm.verification?.checks.length ?? 0;
	const agent = rec.state.leadRunId ?? rec.state.claimedByGroupId;
	const stage = stageOf(rec, waiting);
	const outcome = fm.superseded_by
		? `superseded by ${fm.superseded_by}`
		: oneLine(fm.blocked_reason);
	return {
		id: rec.id,
		num: rec.num,
		title: fm.title,
		kind: fm.type,
		status: rec.status,
		parent: fm.parent,
		dependsOn: fm.depends_on,
		priority: fm.priority,
		ownsCount: fm.owns.length,
		acceptance: { done, total: rec.file.criteria.length },
		createdAt: new Date(created).toISOString(),
		updatedAt: new Date(rec.state.updatedAt ?? created).toISOString(),
		...(fm.size ? { size: fm.size } : {}),
		...(agent ? { agent } : {}),
		...(stage ? { stage } : {}),
		...(isOpen(rec.status)
			? {}
			: { closed: new Date(changedAt).toISOString() }),
		...(outcome ? { outcome } : {}),
		...(fm.labels.length > 0 ? { labels: fm.labels } : {}),
		...(rec.status === "draft" ? { afterExpansion: fm.after_expansion } : {}),
		...(checks > 0 ? { checks } : {}),
	};
}

// ---------------------------------------------------------------------------
// the paged list
// ---------------------------------------------------------------------------

export const LIST_DEFAULT_LIMIT = 100;
export const LIST_MAX_LIMIT = 500;

export interface TaskListQuery {
	status?: readonly TaskStatus[] | undefined;
	/** A parent id; `null` selects top-level tasks only; absent selects any. */
	parent?: string | null | undefined;
	kind?: TaskType | undefined;
	/** Case-insensitive; every word must occur in the id or the title. */
	q?: string | undefined;
	/** The `nextCursor` of the previous page. */
	cursor?: string | undefined;
	limit?: number | undefined;
}

export interface TaskPage {
	items: SlimTask[];
	/** Pass back as `cursor` for the next page; null on the last page. */
	nextCursor: string | null;
	/** Cards matching the filters, whatever the page. */
	total: number;
}

function words(q: string | undefined): string[] {
	return (q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}

function matchesWords(rec: TaskRecord, ws: readonly string[]): boolean {
	if (ws.length === 0) return true;
	const hay = `${rec.id} ${rec.file.frontmatter.title}`.toLowerCase();
	return ws.every((w) => hay.includes(w));
}

/**
 * One page of the filtered list in id order. The cursor is the last id number
 * handed out, so a page never shifts when cards are created or closed
 * around it. `recs` must be sorted by `num` (the index lists them so).
 */
export function listPage(
	recs: readonly TaskRecord[],
	query: TaskListQuery,
	waiting: ReadonlySet<string>,
): TaskPage {
	const limit = Math.min(
		Math.max(query.limit ?? LIST_DEFAULT_LIMIT, 1),
		LIST_MAX_LIMIT,
	);
	const after = query.cursor === undefined ? -1 : Number(query.cursor);
	const statuses = query.status?.length ? new Set(query.status) : null;
	const ws = words(query.q);
	const items: SlimTask[] = [];
	let total = 0;
	let more = false;
	for (const rec of recs) {
		if (statuses && !statuses.has(rec.status)) continue;
		if (query.kind !== undefined && rec.file.frontmatter.type !== query.kind)
			continue;
		if (
			query.parent !== undefined &&
			(rec.file.frontmatter.parent ?? null) !== query.parent
		)
			continue;
		if (!matchesWords(rec, ws)) continue;
		total++;
		if (rec.num <= after) continue;
		if (items.length < limit) items.push(slimTask(rec, waiting));
		else more = true;
	}
	const last = items[items.length - 1];
	return {
		items,
		nextCursor: more && last ? String(last.num) : null,
		total,
	};
}

// ---------------------------------------------------------------------------
// rollup
// ---------------------------------------------------------------------------

/** Where a card stands, for counting: every card is in exactly one class. */
export type StatusClass =
	| "done"
	| "working"
	| "ready"
	| "waiting"
	| "needsOwner"
	| "parked";

export type ClassCounts = Record<StatusClass, number>;

const emptyCounts = (): ClassCounts => ({
	done: 0,
	working: 0,
	ready: 0,
	waiting: 0,
	needsOwner: 0,
	parked: 0,
});

/** The ids in `depends_on` that exist on the board and are not finished. */
function openDeps(
	rec: TaskRecord,
	byId: ReadonlyMap<string, TaskRecord>,
): string[] {
	const out: string[] = [];
	for (const dep of rec.file.frontmatter.depends_on) {
		const d = byId.get(dep);
		if (d && isOpen(d.status)) out.push(dep);
	}
	return out;
}

/**
 * done: `done`. working: `in_progress`. needsOwner: `blocked` and `review`
 * (a person has to act). ready / waiting: `ready`, with every dependency
 * finished or with one still open. parked: `draft`, `backlog` (nobody is
 * expected to move them now). `archived` cards are never counted.
 */
export function statusClassOf(
	rec: TaskRecord,
	byId: ReadonlyMap<string, TaskRecord>,
): StatusClass {
	switch (rec.status) {
		case "done":
			return "done";
		case "in_progress":
			return "working";
		case "blocked":
		case "review":
			return "needsOwner";
		case "ready":
			return openDeps(rec, byId).length > 0 ? "waiting" : "ready";
		default:
			return "parked";
	}
}

export interface RollupNode {
	id: string;
	title: string;
	kind: TaskType;
	status: TaskStatus;
	parent: string | null;
	/** Direct children. */
	children: number;
	/** Every descendant (not the node itself). */
	total: number;
	/** Descendants by class; sums to `total`. */
	counts: ClassCounts;
	/** Descendants that are not done or archived. */
	open: number;
	/** Descendants with a claim: an agent working on them right now. */
	live: number;
}

export interface Rollup {
	/** The parent asked for, as a node of its own (counts over its descendants); null at the top. */
	scope: RollupNode | null;
	/** The cards under the scope that have children of their own (epics, groups). */
	nodes: RollupNode[];
	/** The scope's children without children of their own, counted together. */
	loose: { total: number; counts: ClassCounts; open: number; live: number };
	/**
	 * Dependencies across siblings. A task depending on another inside a
	 * different sibling draws an edge between the two siblings: `from` is the
	 * prerequisite, `to` the one that waits.
	 */
	edges: { from: string; to: string }[];
}

interface Agg {
	total: number;
	counts: ClassCounts;
	open: number;
	live: number;
}

export function rollup(recs: readonly TaskRecord[], parent?: string): Rollup {
	const byId = new Map<string, TaskRecord>();
	for (const r of recs) byId.set(r.id, r);
	/** A parent that is not on the board, or is archived, counts as no parent. */
	const parentOf = (r: TaskRecord): string | null => {
		const p = r.file.frontmatter.parent;
		return p && p !== r.id && byId.get(p) && byId.get(p)?.status !== "archived"
			? p
			: null;
	};
	const kids = new Map<string | null, TaskRecord[]>();
	// An archived card is not work: it is in no count. What hung under an
	// archived parent is still work, so it sits at the top, as under a missing parent.
	for (const r of recs) {
		if (r.status === "archived") continue;
		const p = parentOf(r);
		const list = kids.get(p);
		if (list) list.push(r);
		else kids.set(p, [r]);
	}

	const own = new Map<string, StatusClass>();
	const classOf = (r: TaskRecord): StatusClass => {
		let c = own.get(r.id);
		if (!c) {
			c = statusClassOf(r, byId);
			own.set(r.id, c);
		}
		return c;
	};
	const aggs = new Map<string, Agg>();
	const walking = new Set<string>();
	/** Descendants of `r` (excluding it), memoised; a cycle in the data stops at the revisit. */
	const aggOf = (r: TaskRecord): Agg => {
		const hit = aggs.get(r.id);
		if (hit) return hit;
		const agg: Agg = { total: 0, counts: emptyCounts(), open: 0, live: 0 };
		if (walking.has(r.id)) return agg;
		walking.add(r.id);
		for (const c of kids.get(r.id) ?? []) {
			const sub = aggOf(c);
			agg.total += 1 + sub.total;
			agg.counts[classOf(c)]++;
			for (const k of Object.keys(agg.counts) as StatusClass[])
				agg.counts[k] += sub.counts[k];
			agg.open += (isOpen(c.status) ? 1 : 0) + sub.open;
			agg.live += (c.state.claimedByGroupId ? 1 : 0) + sub.live;
		}
		walking.delete(r.id);
		aggs.set(r.id, agg);
		return agg;
	};
	const nodeOf = (r: TaskRecord): RollupNode => {
		const a = aggOf(r);
		return {
			id: r.id,
			title: r.file.frontmatter.title,
			kind: r.file.frontmatter.type,
			status: r.status,
			parent: parentOf(r),
			children: kids.get(r.id)?.length ?? 0,
			total: a.total,
			counts: a.counts,
			open: a.open,
			live: a.live,
		};
	};

	const scopeRec = parent === undefined ? undefined : byId.get(parent);
	const siblings = kids.get(scopeRec ? scopeRec.id : null) ?? [];
	const nodes: RollupNode[] = [];
	const loose = { total: 0, counts: emptyCounts(), open: 0, live: 0 };
	for (const r of siblings) {
		if ((kids.get(r.id)?.length ?? 0) > 0) {
			nodes.push(nodeOf(r));
			continue;
		}
		loose.total++;
		loose.counts[classOf(r)]++;
		if (isOpen(r.status)) loose.open++;
		if (r.state.claimedByGroupId) loose.live++;
	}

	// The sibling that holds a task: its ancestor directly under the scope.
	const topCache = new Map<string, string | null>();
	const scopeId = scopeRec ? scopeRec.id : null;
	const topOf = (r: TaskRecord): string | null => {
		const hit = topCache.get(r.id);
		if (hit !== undefined) return hit;
		let cur: TaskRecord = r;
		let top: string | null = null;
		for (let guard = 0; guard < 1000; guard++) {
			const p = parentOf(cur);
			if (p === scopeId) {
				top = cur.id;
				break;
			}
			if (p === null) break; // not under the scope
			cur = byId.get(p) as TaskRecord;
		}
		topCache.set(r.id, top);
		return top;
	};
	const edgeKeys = new Set<string>();
	const edges: { from: string; to: string }[] = [];
	for (const r of recs) {
		if (r.status === "archived") continue;
		const to = topOf(r);
		if (to === null) continue;
		for (const dep of r.file.frontmatter.depends_on) {
			const d = byId.get(dep);
			if (!d || d.status === "archived") continue;
			const from = topOf(d);
			if (from === null || from === to) continue;
			const key = `${from}\u0000${to}`;
			if (edgeKeys.has(key)) continue;
			edgeKeys.add(key);
			edges.push({ from, to });
		}
	}
	return {
		scope: scopeRec ? nodeOf(scopeRec) : null,
		nodes,
		loose,
		edges,
	};
}

// ---------------------------------------------------------------------------
// now
// ---------------------------------------------------------------------------

export interface NowItem extends SlimTask {
	/** Dependencies that are not finished yet. */
	waitingOn: string[];
}

export interface NowSet {
	items: NowItem[];
	/** Dependencies between open cards: `from` is the prerequisite, `to` the one that waits. */
	edges: { from: string; to: string }[];
}

/** Every card that is not done or archived, with the dependencies still holding it. */
export function nowSet(
	recs: readonly TaskRecord[],
	waiting: ReadonlySet<string>,
): NowSet {
	const byId = new Map<string, TaskRecord>();
	for (const r of recs) byId.set(r.id, r);
	const items: NowItem[] = [];
	const edges: { from: string; to: string }[] = [];
	for (const r of recs) {
		if (!isOpen(r.status)) continue;
		const waitingOn = openDeps(r, byId);
		for (const from of waitingOn) edges.push({ from, to: r.id });
		items.push({ ...slimTask(r, waiting), waitingOn });
	}
	return { items, edges };
}

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

export const SEARCH_MAX_LIMIT = 20;

export interface SearchHit {
	id: string;
	title: string;
	/** Ancestor titles, outermost first, joined by ` › `; empty for a top-level card. */
	path: string;
	pathIds: string[];
	status: TaskStatus;
}

function score(rec: TaskRecord, q: string, ws: readonly string[]): number {
	const id = rec.id.toLowerCase();
	const title = rec.file.frontmatter.title.toLowerCase();
	const suffix = id.slice(id.lastIndexOf("-") + 1);
	if (id === q) return 100;
	if (suffix === q) return 95;
	if (id.startsWith(q)) return 80;
	if (title === q) return 75;
	if (title.startsWith(q)) return 70;
	if (new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(q)}`, "u").test(title))
		return 50;
	if (title.includes(q)) return 30;
	if (id.includes(q)) return 20;
	return ws.length > 0 ? 10 : 0;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Best matches first: exact id, id number, id prefix, title prefix, a title
 * word, any title substring. Open cards beat finished ones at equal score, then
 * the lower number wins.
 */
export function searchTasks(
	recs: readonly TaskRecord[],
	text: string,
	limit: number,
): SearchHit[] {
	const q = text.trim().toLowerCase();
	const ws = words(q);
	if (ws.length === 0) return [];
	const byId = new Map<string, TaskRecord>();
	for (const r of recs) byId.set(r.id, r);
	const scored: { rec: TaskRecord; s: number }[] = [];
	for (const rec of recs) {
		if (!matchesWords(rec, ws)) continue;
		scored.push({ rec, s: score(rec, q, ws) });
	}
	scored.sort(
		(a, b) =>
			b.s - a.s ||
			Number(isOpen(b.rec.status)) - Number(isOpen(a.rec.status)) ||
			a.rec.num - b.rec.num,
	);
	return scored
		.slice(0, Math.min(Math.max(limit, 1), SEARCH_MAX_LIMIT))
		.map(({ rec }) => {
			const ids: string[] = [];
			const seen = new Set<string>([rec.id]);
			let p = rec.file.frontmatter.parent;
			while (p && !seen.has(p)) {
				const anc = byId.get(p);
				if (!anc) break;
				seen.add(p);
				ids.unshift(p);
				p = anc.file.frontmatter.parent;
			}
			return {
				id: rec.id,
				title: rec.file.frontmatter.title,
				path: ids
					.map((id) => byId.get(id)?.file.frontmatter.title ?? id)
					.join(" › "),
				pathIds: ids,
				status: rec.status,
			};
		});
}
