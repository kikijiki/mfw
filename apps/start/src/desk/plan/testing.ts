import type { DeskNodeState, DeskPlan, PlanNode } from "@mfw/daemon/lead/types";

/**
 * Test support for the plan screen: small builders for `lead.plan` payloads
 * and a deterministic generator for the shape the server serves for a
 * 1,300-card board. Nothing here is taken from a real project.
 */

export const NOW = 1_700_000_000_000;

const NOTE: Record<DeskNodeState, PlanNode["note"]["kind"]> = {
	live: "running",
	unfinished: "wrapping",
	idle: "no_run",
	held: "needs_you",
	failed: "failed",
	review: "review",
	blocked: "blocked",
	drafting: "drafting",
	wait: "up_next",
	done: "landed",
	parked: "later",
	goal: "up_next",
	goaldone: "finished",
};

export function pnode(
	id: string,
	state: DeskNodeState = "wait",
	over: Partial<PlanNode> = {},
): PlanNode {
	return {
		id,
		kind: "card",
		type: "implementation",
		title: `Card ${id}`,
		state,
		parent: null,
		note: {
			kind: NOTE[state],
			at: state === "live" ? NOW - 38 * 60_000 : null,
		},
		runIds: [],
		groupId: null,
		cardId: null,
		owner:
			state === "live"
				? {
						runId: `run-${id}`,
						label: `Agent ${id}`,
						model: "claude-opus",
						activity: "working",
					}
				: null,
		ring: null,
		fold: null,
		hiddenDeps: 0,
		hop: null,
		...over,
	};
}

export function epic(
	id: string,
	title: string,
	done: number,
	total: number,
	over: Partial<PlanNode> = {},
): PlanNode {
	return pnode(id, done >= total ? "goaldone" : "goal", {
		kind: "group",
		type: "epic",
		title,
		note: { kind: done >= total ? "finished" : "up_next", at: null },
		ring: {
			total,
			open: total - done,
			live: 0,
			counts: {
				done,
				working: 0,
				ready: total - done,
				waiting: 0,
				needsOwner: 0,
				parked: 0,
			},
		},
		...over,
	});
}

export function foldOf(
	cls: "done" | "parked",
	scope: string | null,
	cards: number,
): PlanNode {
	return pnode(
		`fold:${cls}:${scope ?? "root"}`,
		cls === "done" ? "done" : "parked",
		{
			kind: "fold",
			type: null,
			title: cls === "done" ? "Finished work" : "Parked",
			note: { kind: cls === "done" ? "finished" : "later", at: null },
			fold: { class: cls, count: cards, cards },
		},
	);
}

export function plan(
	nodes: PlanNode[],
	edges: [string, string][] = [],
	over: Partial<DeskPlan> = {},
): DeskPlan {
	return {
		asOf: NOW,
		lens: "now",
		focus: null,
		around: null,
		limit: 40,
		title: null,
		goal: {
			kind: "project",
			id: null,
			title: "Harbor",
			state: "goal",
			counts: null,
		},
		scope: null,
		place: [],
		nodes,
		edges: edges.map(([from, to]) => ({ from, to })),
		folded: { done: 0, parked: 0 },
		notShown: 0,
		truncated: false,
		...over,
	};
}

/** The nine-card plan of the design: a goal with two lanes, one live, one needing you, one failed. */
export function nineCards(): DeskPlan {
	const nodes = [
		pnode("H-1", "done", {
			title: "Event schema",
			note: { kind: "landed", at: NOW - 86_400_000 },
		}),
		pnode("H-2", "done", {
			title: "Delivery worker",
			note: { kind: "landed", at: NOW - 7 * 3_600_000 },
		}),
		pnode("H-3", "live", { title: "Retry queue" }),
		pnode("H-4", "failed", { title: "Session test" }),
		pnode("H-5", "held", { title: "Load test", cardId: "inbox:1" }),
		pnode("H-6", "done", { title: "Signing keys" }),
		pnode("H-7", "live", { title: "Signature checks" }),
		pnode("H-8", "wait", {
			title: "Customer docs",
			note: { kind: "later", at: null },
		}),
		pnode("H-9", "idle", { title: "Release notes" }),
	];
	return plan(
		nodes,
		[
			["H-1", "H-2"],
			["H-2", "H-3"],
			["H-2", "H-4"],
			["H-3", "H-5"],
			["H-6", "H-7"],
			["H-7", "H-8"],
		],
		{
			goal: {
				kind: "parent",
				id: "H-0",
				title: "Webhooks v2 out by Friday",
				state: "goal",
				counts: null,
			},
			title: { text: "Webhooks v2 out by Friday", claim: null },
		},
	);
}

/** A mulberry32 generator, so the board is the same on every run. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * What `lead.plan` serves for a 1,300-card board in the `now` lens: the open
 * cards cut to `limit`, one fold for the finished and one for the parked, and
 * the counts of what the folds stand for. The full board never reaches the
 * screen, which is the point of the test that renders this.
 */
export function scalePlan(
	cards = 1_300,
	limit = 40,
	/** Open the landed fold: the host then adds up to `limit` of its newest cards. */
	expand: "done" | null = null,
): DeskPlan {
	const rand = rng(11);
	const openCount = Math.min(55, cards);
	const parked = Math.floor(cards * 0.04);
	const landed = cards - openCount - parked;
	const states: DeskNodeState[] = [
		"live",
		"wait",
		"wait",
		"review",
		"held",
		"failed",
		"idle",
		"blocked",
	];
	const all: PlanNode[] = [];
	for (let i = 0; i < openCount; i++) {
		const st = states[Math.floor(rand() * states.length)] as DeskNodeState;
		all.push(
			pnode(`S-${1000 + i}`, st, {
				title: `Rework the ${["scheduler", "cache", "parser", "router", "budget"][i % 5]} path number ${i}`,
				parent: i % 2 === 0 ? "S-1" : "S-2",
			}),
		);
	}
	const drawn = all.slice(0, limit);
	const ids = new Set(drawn.map((n) => n.id));
	const edges: [string, string][] = [];
	for (let i = 1; i < drawn.length; i++) {
		const from = (drawn[Math.floor(rand() * i)] as PlanNode).id;
		const to = (drawn[i] as PlanNode).id;
		if (ids.has(from) && from !== to) edges.push([from, to]);
	}
	const extras = expand
		? Array.from({ length: Math.min(limit, landed) }, (_, i) =>
				pnode(`S-${i + 1}`, "done", {
					title: `Landed card ${i + 1}`,
					note: { kind: "landed", at: NOW - (i + 1) * 3_600_000 },
				}),
			)
		: [];
	const rest = landed - extras.length;
	return plan(
		[
			...drawn,
			...extras,
			...(rest > 0 ? [foldOf("done", null, rest)] : []),
			foldOf("parked", null, parked),
		],
		edges,
		{
			folded: { done: landed, parked },
			notShown: all.length - drawn.length,
			truncated: all.length > drawn.length,
			limit,
		},
	);
}
