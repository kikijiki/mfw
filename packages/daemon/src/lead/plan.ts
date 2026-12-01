import type { TaskStatus } from "@mfw/core/types";
import type { TaskRecord } from "../tasks/index.ts";
import {
	type ClassCounts,
	isOpen,
	nowSet,
	type Rollup,
	type RollupNode,
	rollup,
	type StatusClass,
	statusClassOf,
} from "../tasks/slim.ts";
import { sanitizeLabel, sliceCodePoints } from "./quote-data.ts";
import type { ReviewWait } from "./review-waits.ts";
import { leadingRun, runPhase } from "./run-phase.ts";
import {
	type DeskNodeState,
	type DeskPlan,
	NODE_REF,
	type PlanLens,
	type PlanNode,
} from "./types.ts";

/**
 * `lead.plan` (LEAD-PLAN 3.3 DeskPlan): the data for the plan graph screen.
 *
 * The screen must open on what matters now and never receive a board of
 * 1,300 cards, so the lens is decided here:
 *
 * - `now` (default): the cards that are not finished, with their open
 *   dependency edges; the finished and the parked fold into one node each.
 * - `epics`: the epics and groups under `focus` (the top level when absent)
 *   as nodes with a progress ring, plus loose cards; the finished and the
 *   parked fold into one node each, at every level.
 * - `around`: the card pointed at and its dependencies and dependents, two
 *   hops out. The card is always drawn.
 *
 * Everything is a fold over the in-memory task index (frontmatter and
 * sidecar state; no body) plus the live runs, the failed ones and the
 * inbox items the caller read. Node states come from those host records
 * only. Task titles are labels: data, never a status.
 */

export const PLAN_LIMIT_DEFAULT = 40;
export const PLAN_LIMIT_MAX = 200;
/** `around` reaches this far along dependency edges, both ways. */
const AROUND_HOPS = 2;

/** A live run, as far as the plan needs it. */
export interface PlanRun {
	id: string;
	taskId: string | null;
	state: string;
	activity: string | null;
	label: string;
	model: string;
	startedAt: number;
	/** Set while its review waits for the Codex login. */
	waits?: ReviewWait | null;
	/** Its landing keeps failing. */
	stuck?: boolean;
}

export interface PlanEnv {
	/** The project's name: the goal when no card holds the work. */
	project: string;
	/** Runs that are starting, running, ending or merging; oldest first. */
	runs: readonly PlanRun[];
	/** Tasks whose newest run failed. */
	failedTaskIds: ReadonlySet<string>;
	/** Task id to the inbox item (act) that waits on the owner for it. */
	held: ReadonlyMap<string, string>;
	now: number;
}

export interface PlanQuery {
	lens: Exclude<PlanLens, "around">;
	focus?: string | undefined;
	around?: string | undefined;
	limit?: number | undefined;
	/** Draw the folded `done` or `parked` cards of the lens, up to `limit`, instead of only counting them. */
	expand?: "done" | "parked" | undefined;
}

// ---------------------------------------------------------------------------
// the node state
// ---------------------------------------------------------------------------

export interface NodeStateInput {
	status: TaskStatus;
	/** The task's open runs. */
	runs: readonly {
		activity: string | null;
		state: string;
		waits?: unknown;
	}[];
	/** An inbox item (act) waits on the owner for this task. */
	held: boolean;
	/** The newest run of the task failed. */
	latestRunFailed: boolean;
}

const ASKING = new Set(["needs_answer", "awaiting_approval"]);

/**
 * The first match wins: needs you, a running run (`live`), any other open run
 * (`unfinished`), blocked, in review, a failed
 * newest run, finished, drafting, waiting. `in_progress` without an open run
 * is `idle`: the status says in progress and the host knows of no run, so
 * nothing is working on it and it must not read as live. Archived cards are
 * dropped (null).
 */
export function deskNodeState(t: NodeStateInput): DeskNodeState | null {
	if (t.status === "archived") return null;
	if (t.held || t.runs.some((r) => r.activity && ASKING.has(r.activity)))
		return "held";
	if (t.runs.some((r) => runPhase(r) === "working")) return "live";
	if (t.runs.length > 0) return "unfinished";
	if (t.status === "blocked") return "blocked";
	if (t.status === "review") return "review";
	if (t.latestRunFailed) return "failed";
	if (t.status === "done") return "done";
	if (t.status === "draft") return "drafting";
	if (t.status === "ready" || t.status === "backlog") return "wait";
	return "idle";
}

// ---------------------------------------------------------------------------
// the plan
// ---------------------------------------------------------------------------

const ACTIVE_CLASSES: readonly StatusClass[] = [
	"working",
	"ready",
	"waiting",
	"needsOwner",
];

/** Sorts after everything drawn for its own state; an expanded fold is appended, never ranked. */
const EXPANDED = 99;

const NO_WAITING: ReadonlySet<string> = new Set();

/** The output schema caps a title at 400 UTF-16 units; a user-written title can be any length. */
export const TITLE_MAX = 400;
export function clip(raw: string, max = TITLE_MAX): string {
	// A title is drawn on the plan and read out in its list: no invisible or bidi character gets there.
	const text = sanitizeLabel(raw);
	if (text.length <= max) return text;
	let cut = text.slice(0, max - 1);
	// Never leave half a surrogate pair.
	if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
	return `${cut}…`;
}

export function clampLimit(limit: number | undefined): number {
	return Math.min(
		Math.max(Math.trunc(limit ?? PLAN_LIMIT_DEFAULT), 1),
		PLAN_LIMIT_MAX,
	);
}

/** `null` when `focus` or `around` names no card on the board. */
export function buildPlan(
	recs: readonly TaskRecord[],
	env: PlanEnv,
	q: PlanQuery,
): DeskPlan | null {
	const limit = clampLimit(q.limit);
	const byId = new Map<string, TaskRecord>();
	for (const r of recs) byId.set(r.id, r);
	/** A parent that is not on the board, is archived, or is the card itself, counts as none (as `rollup` does). */
	const parentOf = (r: TaskRecord): string | null => {
		const p = r.file.frontmatter.parent;
		return p && p !== r.id && byId.get(p) && byId.get(p)?.status !== "archived"
			? p
			: null;
	};
	const kids = new Map<string | null, TaskRecord[]>();
	for (const r of recs) {
		if (r.status === "archived") continue;
		const p = parentOf(r);
		const list = kids.get(p);
		if (list) list.push(r);
		else kids.set(p, [r]);
	}
	const isContainer = (r: TaskRecord) => (kids.get(r.id)?.length ?? 0) > 0;

	const liveByTask = new Map<string, PlanRun[]>();
	for (const run of env.runs) {
		if (!run.taskId) continue;
		const list = liveByTask.get(run.taskId);
		if (list) list.push(run);
		else liveByTask.set(run.taskId, [run]);
	}

	const stateOf = (r: TaskRecord): DeskNodeState | null =>
		deskNodeState({
			status: r.status,
			runs: liveByTask.get(r.id) ?? [],
			held: env.held.has(r.id),
			latestRunFailed: env.failedTaskIds.has(r.id),
		});
	const atRest = (r: TaskRecord) =>
		(liveByTask.get(r.id)?.length ?? 0) === 0 && !env.held.has(r.id);
	const openDepIds = (r: TaskRecord) =>
		r.file.frontmatter.depends_on.filter((d) => {
			const dep = byId.get(d);
			return dep !== undefined && isOpen(dep.status);
		});

	const ancestors = (r: TaskRecord): TaskRecord[] => {
		const out: TaskRecord[] = [];
		const seen = new Set<string>([r.id]);
		let p = parentOf(r);
		while (p && !seen.has(p)) {
			seen.add(p);
			const anc = byId.get(p) as TaskRecord;
			out.unshift(anc);
			p = parentOf(anc);
		}
		return out;
	};
	const placeOf = (r: TaskRecord) =>
		ancestors(r).map((a) => ({
			id: a.id,
			title: clip(a.file.frontmatter.title),
		}));
	const within = (r: TaskRecord, scopeId: string): boolean =>
		ancestors(r).some((a) => a.id === scopeId);

	const changedAt = (r: TaskRecord): number | null =>
		r.state.statusChangedAt ?? null;

	const cardNode = (
		r: TaskRecord,
		extra: { hiddenDeps: number; hop?: number },
	): PlanNode => {
		const runs = liveByTask.get(r.id) ?? [];
		// Who is on it now: the newest run with an agent at work, if any.
		const newest = runs.findLast((x) => runPhase(x) === "working");
		const state: DeskNodeState = stateOf(r) ?? "parked";
		const waits = openDepIds(r).length > 0;
		let note: PlanNode["note"];
		switch (state) {
			case "done":
				note = { kind: "landed", at: changedAt(r) };
				break;
			case "live":
				note = { kind: "running", at: newest?.startedAt ?? changedAt(r) };
				break;
			case "unfinished": {
				// Never null here: the state says an open run is on the card.
				const lead = leadingRun(runs);
				const phase = lead?.phase ?? "wrapping";
				const waits = lead?.run.waits ?? null;
				note =
					phase === "review_wait" && waits
						? { kind: "review_wait", at: waits.since, holder: waits.holder }
						: phase === "starting"
							? { kind: "starting", at: lead?.run.startedAt ?? null }
							: {
									kind:
										phase === "merging" || phase === "stuck"
											? phase
											: "wrapping",
									at: null,
								};
				break;
			}
			case "idle":
				note = { kind: "no_run", at: changedAt(r) };
				break;
			case "held":
				note = { kind: "needs_you", at: changedAt(r) };
				break;
			case "failed":
				note = { kind: "failed", at: changedAt(r) };
				break;
			case "review":
				note = { kind: "review", at: changedAt(r) };
				break;
			case "blocked":
				note = { kind: "blocked", at: changedAt(r) };
				break;
			case "drafting":
				note = { kind: "drafting", at: changedAt(r) };
				break;
			default:
				note = { kind: waits ? "later" : "up_next", at: null };
		}
		return {
			id: r.id,
			kind: "card",
			type: r.file.frontmatter.type,
			title: clip(r.file.frontmatter.title),
			state,
			parent: parentOf(r),
			note,
			runIds: runs.map((x) => x.id).slice(-20),
			groupId: r.state.claimedByGroupId ?? null,
			cardId: env.held.get(r.id) ?? null,
			owner: newest
				? {
						runId: newest.id,
						label: sliceCodePoints(sanitizeLabel(newest.label), 200),
						model: sliceCodePoints(sanitizeLabel(newest.model), 100),
						activity: newest.activity,
					}
				: null,
			ring: null,
			fold: null,
			hiddenDeps: extra.hiddenDeps,
			hop: extra.hop ?? null,
		};
	};

	const ringOf = (n: RollupNode) => ({
		total: n.total,
		open: n.open,
		live: n.live,
		counts: n.counts,
	});

	const groupNode = (r: TaskRecord, n: RollupNode): PlanNode => {
		const c = n.counts;
		const kind: PlanNode["note"]["kind"] =
			c.needsOwner > 0
				? "needs_you"
				: n.live > 0
					? "running"
					: c.working > 0
						? "no_run"
						: c.ready > 0
							? "up_next"
							: n.open > 0
								? "later"
								: "finished";
		return {
			id: r.id,
			kind: "group",
			type: r.file.frontmatter.type,
			title: clip(r.file.frontmatter.title),
			state: n.open > 0 ? "goal" : "goaldone",
			parent: parentOf(r),
			note: { kind, at: null },
			runIds: [],
			groupId: null,
			cardId: null,
			owner: null,
			ring: ringOf(n),
			fold: null,
			hiddenDeps: 0,
			hop: null,
		};
	};

	const foldNode = (
		cls: "done" | "parked",
		scopeId: string | null,
		count: number,
		cards: number,
	): PlanNode => ({
		id: `fold:${cls}:${scopeId ?? "root"}`,
		kind: "fold",
		type: null,
		title: cls === "done" ? "Finished work" : "Parked",
		state: cls === "done" ? "done" : "parked",
		parent: scopeId,
		note: { kind: cls === "done" ? "finished" : "later", at: null },
		runIds: [],
		groupId: null,
		cardId: null,
		owner: null,
		ring: null,
		fold: { class: cls, count, cards },
		hiddenDeps: 0,
		hop: null,
	});

	/** Edges among the cards drawn: `from` is the prerequisite. Cycles and self edges are returned as they are. */
	const edgesAmong = (ids: ReadonlySet<string>) => {
		const out: { from: string; to: string }[] = [];
		const seen = new Set<string>();
		for (const id of ids) {
			const r = byId.get(id) as TaskRecord;
			for (const dep of r.file.frontmatter.depends_on) {
				if (!ids.has(dep)) continue;
				const key = `${dep}\u0000${id}`;
				if (seen.has(key)) continue;
				seen.add(key);
				out.push({ from: dep, to: id });
			}
		}
		return out;
	};

	const rankOf = (s: DeskNodeState, depsOpen: number): number => {
		switch (s) {
			case "held":
				return 0;
			case "failed":
				return 1;
			case "live":
			case "unfinished":
				return 2;
			case "idle":
				return 3;
			case "review":
				return 4;
			case "blocked":
				return 5;
			default:
				return depsOpen === 0 ? 6 : 7;
		}
	};

	const goalFor = (
		scope: TaskRecord | null,
		roll: Rollup | null,
		openCards: number,
	): DeskPlan["goal"] => {
		if (scope) {
			const n = roll?.scope ?? null;
			return {
				kind: "parent",
				id: scope.id,
				title: clip(scope.file.frontmatter.title),
				state: n && n.open === 0 && n.total > 0 ? "goaldone" : "goal",
				counts: n?.counts ?? null,
			};
		}
		return {
			kind: "project",
			id: null,
			title: clip(env.project),
			state: openCards === 0 ? "goaldone" : "goal",
			counts: null,
		};
	};

	const finish = (
		lens: PlanLens,
		parts: {
			goal: DeskPlan["goal"];
			scope: DeskPlan["scope"];
			place: DeskPlan["place"];
			nodes: PlanNode[];
			edges: DeskPlan["edges"];
			folded: DeskPlan["folded"];
			notShown: number;
		},
	): DeskPlan => {
		const goalId = parts.goal.id;
		const ref = goalId ? `task:${goalId}` : null;
		return {
			asOf: env.now,
			lens,
			focus: q.focus ?? null,
			around: q.around ?? null,
			limit,
			title:
				parts.goal.kind === "parent"
					? {
							text: parts.goal.title,
							claim: null,
							...(ref && NODE_REF.test(ref) ? { ref } : {}),
						}
					: null,
			...parts,
			truncated: parts.notShown > 0,
		};
	};

	// --- around: the card pointed at and its two-hop neighbourhood ----------
	if (q.around !== undefined) {
		const center = byId.get(q.around);
		if (!center) return null;
		const dependents = new Map<string, TaskRecord[]>();
		for (const r of recs) {
			for (const d of r.file.frontmatter.depends_on) {
				if (!byId.has(d)) continue;
				const list = dependents.get(d);
				if (list) list.push(r);
				else dependents.set(d, [r]);
			}
		}
		const hopOf = new Map<string, number>([[center.id, 0]]);
		let frontier: TaskRecord[] = [center];
		for (let hop = 1; hop <= AROUND_HOPS; hop++) {
			const next: TaskRecord[] = [];
			for (const r of frontier) {
				const around = [
					...r.file.frontmatter.depends_on.flatMap((d) => {
						const x = byId.get(d);
						return x ? [x] : [];
					}),
					...(dependents.get(r.id) ?? []),
				];
				for (const x of around) {
					if (x.status === "archived" || hopOf.has(x.id)) continue;
					hopOf.set(x.id, hop);
					next.push(x);
				}
			}
			frontier = next;
		}
		const ordered = [...hopOf.keys()]
			.map((id) => byId.get(id) as TaskRecord)
			.sort(
				(a, b) =>
					(hopOf.get(a.id) as number) - (hopOf.get(b.id) as number) ||
					a.num - b.num,
			);
		const kept = ordered.slice(0, limit); // the card is first: hop 0
		const keptIds = new Set(kept.map((r) => r.id));
		const nodes = kept.map((r) =>
			cardNode(r, {
				hiddenDeps: openDepIds(r).filter((d) => !keptIds.has(d)).length,
				hop: hopOf.get(r.id) as number,
			}),
		);
		const parent = parentOf(center);
		const goalRec = parent ? (byId.get(parent) as TaskRecord) : null;
		return finish("around", {
			goal: goalFor(
				goalRec,
				goalRec ? rollup(recs, goalRec.id) : null,
				recs.filter((r) => r.status !== "archived" && isOpen(r.status)).length,
			),
			scope: null,
			place: placeOf(center),
			nodes,
			edges: edgesAmong(keptIds),
			folded: { done: 0, parked: 0 },
			notShown: ordered.length - kept.length,
		});
	}

	// --- epics: one level of the hierarchy, groups with rings ---------------
	if (q.lens === "epics") {
		const scopeRec = q.focus === undefined ? null : (byId.get(q.focus) ?? null);
		if (q.focus !== undefined && !scopeRec) return null;
		const roll = rollup(recs, scopeRec?.id);
		const agg = new Map(roll.nodes.map((n) => [n.id, n]));
		const level = (kids.get(scopeRec?.id ?? null) ?? []).filter(
			(r) => r.status !== "archived",
		);
		const drawn: { rec: TaskRecord; n: RollupNode | null; rank: number }[] = [];
		const foldDone: TaskRecord[] = [];
		const foldParked: TaskRecord[] = [];
		for (const r of level) {
			const n = agg.get(r.id) ?? null;
			if (n) {
				const active =
					ACTIVE_CLASSES.some((c) => n.counts[c] > 0) ||
					ACTIVE_CLASSES.includes(statusClassOf(r, byId));
				if (active || !atRest(r)) {
					drawn.push({ rec: r, n, rank: n.counts.needsOwner > 0 ? 0 : 1 });
				} else if (n.counts.parked > 0) foldParked.push(r);
				else foldDone.push(r);
				continue;
			}
			const cls = statusClassOf(r, byId);
			if (cls === "done" && atRest(r)) foldDone.push(r);
			else if (cls === "parked" && atRest(r)) foldParked.push(r);
			else {
				const s = stateOf(r) ?? "wait";
				drawn.push({
					rec: r,
					n: null,
					rank: rankOf(s, openDepIds(r).length),
				});
			}
		}
		// An expanded fold is drawn newest first, up to `limit`; the rest stays folded.
		const expandAll =
			q.expand === "done" ? foldDone : q.expand === "parked" ? foldParked : [];
		expandAll.sort(
			(a, b) => (changedAt(b) ?? 0) - (changedAt(a) ?? 0) || b.num - a.num,
		);
		const extra = expandAll
			.slice(0, limit)
			.map((rec) => ({ rec, n: agg.get(rec.id) ?? null, rank: EXPANDED }));
		const extraIds = new Set(extra.map((e) => e.rec.id));
		const foldedDone = foldDone.filter((r) => !extraIds.has(r.id));
		const foldedParked = foldParked.filter((r) => !extraIds.has(r.id));
		drawn.sort(
			(a, b) =>
				a.rank - b.rank ||
				(b.n?.open ?? 0) - (a.n?.open ?? 0) ||
				a.rec.num - b.rec.num,
		);
		const kept = [...drawn.slice(0, limit), ...extra];
		const keptIds = new Set(kept.map((k) => k.rec.id));
		const cardsIn = (list: TaskRecord[]) =>
			list.reduce((sum, r) => sum + 1 + (agg.get(r.id)?.total ?? 0), 0);
		const nodes: PlanNode[] = kept.map((k) =>
			k.n
				? groupNode(k.rec, k.n)
				: cardNode(k.rec, {
						hiddenDeps: openDepIds(k.rec).filter((d) => !keptIds.has(d)).length,
					}),
		);
		if (foldedDone.length > 0)
			nodes.push(
				foldNode(
					"done",
					scopeRec?.id ?? null,
					foldedDone.length,
					cardsIn(foldedDone),
				),
			);
		if (foldedParked.length > 0)
			nodes.push(
				foldNode(
					"parked",
					scopeRec?.id ?? null,
					foldedParked.length,
					cardsIn(foldedParked),
				),
			);
		return finish("epics", {
			goal: goalFor(
				scopeRec,
				roll,
				recs.filter((r) => r.status !== "archived" && isOpen(r.status)).length,
			),
			scope:
				scopeRec && roll.scope
					? {
							id: scopeRec.id,
							title: clip(scopeRec.file.frontmatter.title),
							ring: ringOf(roll.scope),
						}
					: null,
			place: scopeRec ? placeOf(scopeRec) : [],
			nodes,
			edges: roll.edges.filter((e) => keptIds.has(e.from) && keptIds.has(e.to)),
			folded: {
				done: cardsIn(foldedDone),
				parked: cardsIn(foldedParked),
			},
			notShown: Math.max(drawn.length - limit, 0),
		});
	}

	// --- now: what matters, as a dependency graph ----------------------------
	const scopeRec = q.focus === undefined ? null : (byId.get(q.focus) ?? null);
	if (q.focus !== undefined && !scopeRec) return null;
	const scopeRoll = scopeRec ? rollup(recs, scopeRec.id) : null;
	const inScope = (r: TaskRecord) => !scopeRec || within(r, scopeRec.id);
	const leaf = (r: TaskRecord) => !isContainer(r) && inScope(r);
	const open = nowSet(recs, NO_WAITING);
	const waitingOn = new Map(open.items.map((i) => [i.id, i.waitingOn]));
	const candidates: { rec: TaskRecord; state: DeskNodeState; rank: number }[] =
		[];
	const foldParked: TaskRecord[] = [];
	for (const item of open.items) {
		const r = byId.get(item.id) as TaskRecord;
		if (!leaf(r)) continue;
		if (statusClassOf(r, byId) === "parked" && atRest(r)) {
			foldParked.push(r);
			continue;
		}
		const state = stateOf(r) ?? "wait";
		candidates.push({
			rec: r,
			state,
			rank: rankOf(state, item.waitingOn.length),
		});
	}
	const foldDone: TaskRecord[] = [];
	for (const r of recs) {
		if (r.status === "done" && leaf(r)) foldDone.push(r);
	}
	candidates.sort(
		(a, b) =>
			a.rank - b.rank ||
			(waitingOn.get(a.rec.id)?.length ?? 0) -
				(waitingOn.get(b.rec.id)?.length ?? 0) ||
			a.rec.num - b.rec.num,
	);
	const expandAll =
		q.expand === "done" ? foldDone : q.expand === "parked" ? foldParked : [];
	expandAll.sort(
		(a, b) => (changedAt(b) ?? 0) - (changedAt(a) ?? 0) || b.num - a.num,
	);
	const drawnExtra = expandAll.slice(0, limit);
	const kept = candidates.slice(0, limit).map((c) => c.rec);
	const keptIds = new Set([...kept, ...drawnExtra].map((r) => r.id));
	const foldedDone = foldDone.filter((r) => !keptIds.has(r.id));
	const foldedParked = foldParked.filter((r) => !keptIds.has(r.id));
	const nodes: PlanNode[] = [...kept, ...drawnExtra].map((r) =>
		cardNode(r, {
			hiddenDeps: (waitingOn.get(r.id) ?? openDepIds(r)).filter(
				(d) => !keptIds.has(d),
			).length,
		}),
	);
	if (foldedDone.length > 0)
		nodes.push(
			foldNode(
				"done",
				scopeRec?.id ?? null,
				foldedDone.length,
				foldedDone.length,
			),
		);
	if (foldedParked.length > 0)
		nodes.push(
			foldNode(
				"parked",
				scopeRec?.id ?? null,
				foldedParked.length,
				foldedParked.length,
			),
		);

	// The goal: a parent holding at least half of the drawn work.
	const byParent = new Map<string, number>();
	for (const r of kept) {
		const p = parentOf(r);
		if (p) byParent.set(p, (byParent.get(p) ?? 0) + 1);
	}
	let goalRec: TaskRecord | null = scopeRec;
	if (!goalRec) {
		let best: [string, number] | null = null;
		for (const e of byParent)
			if (!best || e[1] > best[1] || (e[1] === best[1] && e[0] < best[0]))
				best = e;
		if (best && best[1] * 2 >= kept.length)
			goalRec = byId.get(best[0]) as TaskRecord;
	}
	return finish("now", {
		goal: goalFor(
			goalRec,
			goalRec === scopeRec
				? scopeRoll
				: goalRec
					? rollup(recs, goalRec.id)
					: null,
			recs.filter((r) => r.status !== "archived" && isOpen(r.status)).length,
		),
		scope:
			scopeRec && scopeRoll?.scope
				? {
						id: scopeRec.id,
						title: clip(scopeRec.file.frontmatter.title),
						ring: ringOf(scopeRoll.scope),
					}
				: null,
		place: scopeRec ? placeOf(scopeRec) : [],
		nodes,
		edges: edgesAmong(new Set([...kept, ...drawnExtra].map((r) => r.id))),
		folded: { done: foldedDone.length, parked: foldedParked.length },
		notShown: candidates.length - kept.length,
	});
}

export type { ClassCounts };
