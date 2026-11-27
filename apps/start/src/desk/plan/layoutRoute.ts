/**
 * The route layout: a layered left-to-right drawing of the plan's nodes and
 * the edges between them (LEAD-PLAN P1.4). Pure, deterministic and free of
 * the DOM, so the same plan always draws the same picture and a test can
 * hold it to the rules:
 *
 * - **Columns are depth.** Kahn's algorithm, each node on the longest path
 *   from a source: a card sits one column right of its latest prerequisite
 *   ("after N cards"). Nodes it cannot place (in a cycle, or waiting behind
 *   one) go to one final column and carry `cycle: true`; it never loops.
 *   A column never wraps: a tall one is tall, and the pane scrolls.
 * - **Order inside a column.** Starts from the caller's rank then id, then
 *   barycenter sweeps; every tie is broken by id, so the result does not
 *   depend on the order the caller listed the nodes in.
 * - **Height.** Cards are then pulled towards the middle of their neighbours
 *   (an isotonic fit that keeps their order and their room), so most links
 *   are straight or a single step.
 * - **Links stay in the gutters.** A link that skips columns passes through
 *   a small lane reserved for it in each column it crosses (a dummy slot, as
 *   in a Sugiyama drawing), so no link runs through a card. Every link is
 *   drawn square with rounded corners: out of its card, down a lane in the
 *   gutter, into the next.
 * - **Bad edges.** An edge to or from a node that is not drawn is dropped (the
 *   server reports it as `hiddenDeps`); a self edge is kept apart (`selfLoops`)
 *   and never affects the layers; a repeated edge counts once.
 */

export interface LayoutNode {
	id: string;
	/** How far its label reaches below the middle of its mark (a one-line label is shorter than a four-line one). */
	bottom?: number;
	/** Lower draws first when nothing else decides (a live node before a waiting one). */
	rank?: number;
}

export interface LayoutEdge {
	from: string;
	to: string;
}

export interface PlacedNode {
	id: string;
	/** Dependency depth: 0 has nothing before it. The cycle column is the last. */
	layer: number;
	/** The column: the same as `layer`. */
	col: number;
	/** Position from the top of its column. */
	row: number;
	/** Centre of the node's mark, in layout units. */
	x: number;
	y: number;
	cycle: boolean;
	/** The same, as laid out: how far the card's box reaches below `y`. */
	bottom: number;
}

export interface Pt {
	x: number;
	y: number;
}

/** An edge with its drawing: the corners it turns at and the path through them. */
export interface PlacedEdge extends LayoutEdge {
	/** From the middle of the first card to the middle of the last, through every gutter lane it uses. */
	points: Pt[];
	/** SVG path data through `points`, corners rounded. */
	d: string;
}

export interface RouteLayout {
	nodes: PlacedNode[];
	/** Edges between two different drawn nodes, once each, in a stable order. */
	edges: PlacedEdge[];
	/** Edges not drawn because another path already says it (A to C when A to B to C). */
	reduced: number;
	/** Nodes that depend on themselves. */
	selfLoops: string[];
	/** Edges dropped because an end is not drawn. */
	dropped: number;
	width: number;
	height: number;
	cols: number;
	rows: number;
	/** Crossings among edges that join the same two layers (the layout's own measure). */
	crossings: number;
}

export interface LayoutOptions {
	/** Most cards in one column; a deeper column goes on in another one beside it (links still run left to right). */
	maxRows?: number;
	colWidth?: number;
	padX?: number;
	padY?: number;
}

export const LAYOUT_DEFAULTS = {
	colWidth: 176,
	padX: 84,
	padY: 36,
	maxRows: Number.POSITIVE_INFINITY,
} as const;

/** The box a node needs around its centre for its mark, two lines of label and a sub line. */
export const NODE_BOX = { halfW: 72, top: 26, bottom: 72 } as const;
/** Room kept between two cards in a column (below the first's box). */
const NODE_GAP = 6;
/** The slot a passing link takes in a column, and how far corners are rounded. */
const LANE = 22;
const CORNER = 8;

/** Numbers inside ids compare as numbers, so `H-9` sorts before `H-10`. */
export function compareIds(a: string, b: string): number {
	const pa = a.split(/(\d+)/);
	const pb = b.split(/(\d+)/);
	for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
		const x = pa[i] as string;
		const y = pb[i] as string;
		if (x === y) continue;
		if (i % 2 === 1) {
			const d = Number(x) - Number(y);
			if (d !== 0) return d;
		}
		return x < y ? -1 : 1;
	}
	return pa.length - pb.length;
}

export function layoutRoute(
	nodesIn: readonly LayoutNode[],
	edgesIn: readonly LayoutEdge[],
	options: LayoutOptions = {},
): RouteLayout {
	const o = { ...LAYOUT_DEFAULTS, ...options };

	// --- the nodes, once each, in an order that does not depend on the input's ---
	const rankOf = new Map<string, number>();
	const belowOf = new Map<string, number>();
	for (const n of nodesIn)
		if (!rankOf.has(n.id)) {
			rankOf.set(n.id, n.rank ?? 0);
			belowOf.set(n.id, n.bottom ?? NODE_BOX.bottom);
		}
	const base = [...rankOf.keys()].sort(
		(a, b) =>
			(rankOf.get(a) as number) - (rankOf.get(b) as number) || compareIds(a, b),
	);
	const known = new Set(base);

	// --- the edges ---
	const selfLoops = new Set<string>();
	const seen = new Set<string>();
	const edges: LayoutEdge[] = [];
	let dropped = 0;
	for (const e of edgesIn) {
		if (!known.has(e.from) || !known.has(e.to)) {
			dropped++;
			continue;
		}
		if (e.from === e.to) {
			selfLoops.add(e.from);
			continue;
		}
		const key = `${e.from}\u0000${e.to}`;
		if (seen.has(key)) continue;
		seen.add(key);
		edges.push({ from: e.from, to: e.to });
	}
	edges.sort((a, b) => compareIds(a.from, b.from) || compareIds(a.to, b.to));

	const into = new Map<string, string[]>();
	const out = new Map<string, string[]>();
	for (const id of base) {
		into.set(id, []);
		out.set(id, []);
	}
	for (const e of edges) {
		(into.get(e.to) as string[]).push(e.from);
		(out.get(e.from) as string[]).push(e.to);
	}

	// --- layers: Kahn, longest path ---
	const indeg = new Map(
		base.map((id) => [id, (into.get(id) as string[]).length]),
	);
	const depth = new Map<string, number>();
	const layerOf = new Map<string, number>();
	let ready = base.filter((id) => indeg.get(id) === 0);
	for (const id of ready) depth.set(id, 0);
	while (ready.length > 0) {
		const next: string[] = [];
		for (const id of ready) {
			layerOf.set(id, depth.get(id) as number);
			for (const to of out.get(id) as string[]) {
				depth.set(
					to,
					Math.max(depth.get(to) ?? 0, (depth.get(id) as number) + 1),
				);
				const left = (indeg.get(to) as number) - 1;
				indeg.set(to, left);
				if (left === 0) next.push(to);
			}
		}
		ready = next;
	}
	// Nodes Kahn never reached: in a cycle, or waiting behind one.
	const stuck = base.filter((id) => !layerOf.has(id));
	let maxLayer = 0;
	for (const l of layerOf.values()) maxLayer = Math.max(maxLayer, l);
	const cycleLayer = layerOf.size > 0 ? maxLayer + 1 : 0;
	for (const id of stuck) layerOf.set(id, cycleLayer);
	const cycleSet = new Set(stuck);
	const depthCount =
		base.length === 0 ? 0 : (stuck.length > 0 ? cycleLayer : maxLayer) + 1;

	// --- the links that say nothing new are not drawn ---
	// A to C is implied when A to B to C exists: drawing it only hatches the gutters.
	const stuckSet = new Set(stuck);
	const full = new Map<string, string[]>(
		base.map((id) => [id, out.get(id) as string[]]),
	);
	const implied = (e: LayoutEdge): boolean => {
		const goal = layerOf.get(e.to) as number;
		const seenIds = new Set<string>([e.from]);
		const stack = (full.get(e.from) as string[]).filter((n) => n !== e.to);
		while (stack.length > 0) {
			const n = stack.pop() as string;
			if (seenIds.has(n) || stuckSet.has(n)) continue;
			seenIds.add(n);
			if ((layerOf.get(n) as number) >= goal) continue;
			for (const m of full.get(n) as string[]) {
				if (m === e.to) return true;
				stack.push(m);
			}
		}
		return false;
	};
	let reduced = 0;
	const drawn: LayoutEdge[] = [];
	for (const e of edges) {
		const a = layerOf.get(e.from) as number;
		const b = layerOf.get(e.to) as number;
		if (
			!stuckSet.has(e.from) &&
			!stuckSet.has(e.to) &&
			b - a >= 2 &&
			implied(e)
		)
			reduced++;
		else drawn.push(e);
	}
	edges.length = 0;
	edges.push(...drawn);
	for (const id of base) {
		into.set(id, []);
		out.set(id, []);
	}
	for (const e of edges) {
		(into.get(e.to) as string[]).push(e.from);
		(out.get(e.from) as string[]).push(e.to);
	}

	// --- a column deeper than `maxRows` goes on in another beside it ---
	let layerCount2 = depthCount;
	if (Number.isFinite(o.maxRows)) {
		const rows = Math.max(1, Math.floor(o.maxRows));
		const byLayer: string[][] = Array.from({ length: depthCount }, () => []);
		for (const id of base) byLayer[layerOf.get(id) as number]?.push(id);
		let offset = 0;
		const moved = new Map<string, number>();
		for (const members of byLayer) {
			const chunks = Math.max(1, Math.ceil(members.length / rows));
			members.forEach((id, i) => {
				moved.set(
					id,
					(layerOf.get(id) as number) + offset + Math.floor(i / rows),
				);
			});
			offset += chunks - 1;
		}
		for (const [id, l] of moved) layerOf.set(id, l);
		layerCount2 = depthCount + offset;
	}

	// --- long edges get a lane in every column they cross ---
	// `chain[e]` is the ids an edge passes through, ends included; an edge that
	// does not go strictly right (inside the cycle column) has no chain.
	const chains = new Map<LayoutEdge, string[]>();
	const aug: LayoutEdge[] = [];
	const lanes: string[] = [];
	const layerCount = layerCount2;
	const layerAug = new Map(layerOf);
	for (const e of edges) {
		const a = layerOf.get(e.from) as number;
		const b = layerOf.get(e.to) as number;
		if (b <= a) continue;
		const ids = [e.from];
		for (let l = a + 1; l < b; l++) {
			const id = `\u0001${e.from}>${e.to}@${l}`;
			layerAug.set(id, l);
			lanes.push(id);
			ids.push(id);
		}
		ids.push(e.to);
		chains.set(e, ids);
		for (let i = 0; i + 1 < ids.length; i++)
			aug.push({ from: ids[i] as string, to: ids[i + 1] as string });
	}
	const laneSet = new Set(lanes);
	const aInto = new Map<string, string[]>();
	const aOut = new Map<string, string[]>();
	for (const id of [...base, ...lanes]) {
		aInto.set(id, []);
		aOut.set(id, []);
	}
	for (const e of aug) {
		(aInto.get(e.to) as string[]).push(e.from);
		(aOut.get(e.from) as string[]).push(e.to);
	}

	// --- order inside each column: base order, then barycenter sweeps ---
	const layers: string[][] = Array.from({ length: layerCount }, () => []);
	for (const id of [...base, ...lanes])
		layers[layerAug.get(id) as number]?.push(id);
	const pos = new Map<string, number>();
	const reindex = (l: number) => {
		(layers[l] as string[]).forEach((id, i) => {
			pos.set(id, i);
		});
	};
	for (let l = 0; l < layerCount; l++) reindex(l);
	const bary = (id: string, nbrs: Map<string, string[]>): number => {
		const list = nbrs.get(id) as string[];
		if (list.length === 0) return pos.get(id) as number;
		let s = 0;
		for (const n of list) s += pos.get(n) as number;
		return s / list.length;
	};
	const sweep = (l: number, nbrs: Map<string, string[]>) => {
		const layer = layers[l] as string[];
		const key = new Map(layer.map((id) => [id, bary(id, nbrs)]));
		layer.sort(
			(a, b) =>
				(key.get(a) as number) - (key.get(b) as number) ||
				(pos.get(a) as number) - (pos.get(b) as number) ||
				compareIds(a, b),
		);
		reindex(l);
	};
	const measure = () => countCrossings(aug, layerAug, pos);
	let best = layers.map((l) => [...l]);
	let bestCross = measure();
	for (let round = 0; round < 4 && bestCross > 0; round++) {
		for (let l = 1; l < layerCount; l++) sweep(l, aInto);
		for (let l = layerCount - 2; l >= 0; l--) sweep(l, aOut);
		const c = measure();
		if (c < bestCross) {
			bestCross = c;
			best = layers.map((l) => [...l]);
		}
	}
	// Keep the best order seen (a sweep can make it worse).
	for (let l = 0; l < layerCount; l++) {
		layers[l] = best[l] as string[];
		reindex(l);
	}

	// --- height: stack each column, then pull towards the neighbours ---
	const up = (id: string) => (laneSet.has(id) ? LANE / 2 : NODE_BOX.top);
	const below = (id: string) =>
		laneSet.has(id) ? LANE / 2 : (belowOf.get(id) ?? NODE_BOX.bottom);
	const down = (id: string) => below(id) + (laneSet.has(id) ? 0 : NODE_GAP);
	const y = new Map<string, number>();
	for (const layer of layers) {
		let at = 0;
		layer.forEach((id, i) => {
			const prev = layer[i - 1];
			at = prev === undefined ? 0 : at + down(prev) + up(id);
			y.set(id, at);
		});
	}
	const settle = (l: number, nbrs: Map<string, string[]>) => {
		const layer = layers[l] as string[];
		const want = layer.map((id) => {
			const list = nbrs.get(id) as string[];
			if (list.length === 0) return y.get(id) as number;
			let s = 0;
			for (const n of list) s += y.get(n) as number;
			return s / list.length;
		});
		// Isotonic fit of the wanted heights under "at least this far below the one above".
		const off: number[] = [];
		layer.forEach((id, i) => {
			const prev = layer[i - 1];
			off.push(
				prev === undefined ? 0 : (off[i - 1] as number) + down(prev) + up(id),
			);
		});
		const blocks: { sum: number; n: number }[] = [];
		layer.forEach((_, i) => {
			blocks.push({ sum: (want[i] as number) - (off[i] as number), n: 1 });
			while (blocks.length > 1) {
				const b = blocks[blocks.length - 1] as { sum: number; n: number };
				const a = blocks[blocks.length - 2] as { sum: number; n: number };
				if (a.sum / a.n <= b.sum / b.n) break;
				blocks.splice(-2, 2, { sum: a.sum + b.sum, n: a.n + b.n });
			}
		});
		let i = 0;
		for (const b of blocks)
			for (let k = 0; k < b.n; k++, i++)
				y.set(layer[i] as string, b.sum / b.n + (off[i] as number));
	};
	for (let round = 0; round < 6; round++) {
		for (let l = 1; l < layerCount; l++) settle(l, aInto);
		for (let l = layerCount - 2; l >= 0; l--) settle(l, aOut);
	}
	let top = Number.POSITIVE_INFINITY;
	let bottom = Number.NEGATIVE_INFINITY;
	for (const [id, v] of y) {
		top = Math.min(top, v - up(id));
		bottom = Math.max(bottom, v + below(id));
	}
	const shift = o.padY - (Number.isFinite(top) ? top : 0);
	for (const [id, v] of y) y.set(id, Math.round((v + shift) * 2) / 2);

	// --- the nodes ---
	const colX = (l: number) => o.padX + l * o.colWidth;
	const placed: PlacedNode[] = [];
	let rows = 0;
	for (let l = 0; l < layerCount; l++) {
		let row = 0;
		for (const id of layers[l] as string[]) {
			if (laneSet.has(id)) continue;
			placed.push({
				id,
				layer: l,
				col: l,
				row: row++,
				x: colX(l),
				y: y.get(id) as number,
				cycle: cycleSet.has(id),
				bottom: belowOf.get(id) ?? NODE_BOX.bottom,
			});
		}
		rows = Math.max(rows, row);
	}
	const at = new Map(placed.map((p) => [p.id, p]));

	// --- the links: one lane each in the gutter they turn in ---
	const gutter = o.colWidth - 2 * NODE_BOX.halfW;
	interface Hop {
		edge: LayoutEdge;
		gut: number;
		y0: number;
		y1: number;
		i: number;
	}
	const hops: Hop[] = [];
	for (const e of edges) {
		const ids = chains.get(e);
		if (ids) {
			for (let i = 0; i + 1 < ids.length; i++) {
				const a = ids[i] as string;
				const b = ids[i + 1] as string;
				hops.push({
					edge: e,
					gut: layerAug.get(a) as number,
					y0: y.get(a) as number,
					y1: y.get(b) as number,
					i,
				});
			}
		} else {
			// inside the cycle column: out of the right side and back in
			const a = at.get(e.from) as PlacedNode;
			const b = at.get(e.to) as PlacedNode;
			hops.push({ edge: e, gut: a.layer, y0: a.y, y1: b.y, i: 0 });
		}
	}
	const laneAt = new Map<Hop, number>();
	const byGut = new Map<number, Hop[]>();
	for (const h of hops) {
		if (h.y0 === h.y1 && chains.has(h.edge)) continue;
		(byGut.get(h.gut) ?? byGut.set(h.gut, []).get(h.gut))?.push(h);
	}
	for (const [g, list] of byGut) {
		list.sort(
			(a, b) =>
				a.y0 - b.y0 ||
				a.y1 - b.y1 ||
				compareIds(a.edge.from, b.edge.from) ||
				compareIds(a.edge.to, b.edge.to),
		);
		const usable = Math.max(gutter - 2 * CORNER, 0);
		const step = list.length > 1 ? Math.min(7, usable / (list.length - 1)) : 0;
		list.forEach((h, k) => {
			laneAt.set(
				h,
				colX(g) + o.colWidth / 2 + (k - (list.length - 1) / 2) * step,
			);
		});
	}
	const placedEdges: PlacedEdge[] = edges.map((e) => {
		const a = at.get(e.from) as PlacedNode;
		const b = at.get(e.to) as PlacedNode;
		const mine = hops.filter((h) => h.edge === e).sort((p, q) => p.i - q.i);
		const pts: Pt[] = [{ x: a.x, y: a.y }];
		for (const h of mine) {
			const gx = laneAt.get(h);
			if (gx === undefined) continue;
			pts.push({ x: gx, y: h.y0 }, { x: gx, y: h.y1 });
		}
		pts.push({ x: b.x, y: b.y });
		const points = dedupe(pts);
		return { ...e, points, d: roundedPath(points, CORNER) };
	});

	return {
		nodes: placed,
		edges: placedEdges,
		selfLoops: [...selfLoops].sort(compareIds),
		dropped,
		reduced,
		width: o.padX * 2 + Math.max(layerCount - 1, 0) * o.colWidth,
		height: Number.isFinite(bottom) ? bottom + shift + 8 : 0,
		cols: layerCount,
		rows,
		crossings: bestCross,
	};
}

/**
 * The layout with the most rows per column (up to `options.maxRows`) whose
 * drawing is inside `pane`, so no row hangs half below it and no column
 * beside it: a deep column goes on beside itself instead. Fewer rows do not
 * always mean a shorter drawing (a passing link takes room in each column it
 * crosses), so when none is inside, it gives the shortest of those that are
 * not too wide (the pane scrolls down, never across), else the shortest.
 */
export function layoutToFit(
	nodes: readonly LayoutNode[],
	edges: readonly LayoutEdge[],
	options: LayoutOptions & { maxRows: number },
	pane: { width: number; height: number },
): RouteLayout {
	const tried: RouteLayout[] = [];
	for (let rows = Math.max(1, Math.floor(options.maxRows)); rows >= 1; rows--) {
		const layout = layoutRoute(nodes, edges, { ...options, maxRows: rows });
		if (layout.height <= pane.height && layout.width <= pane.width)
			return layout;
		tried.push(layout);
	}
	const narrow = tried.filter((l) => l.width <= pane.width);
	return (narrow.length > 0 ? narrow : tried).reduce((a, b) =>
		b.height < a.height ? b : a,
	);
}

/** Corners only: drop a point that repeats the last, or lies on a straight run. */
function dedupe(pts: Pt[]): Pt[] {
	const out: Pt[] = [];
	for (const p of pts) {
		const last = out[out.length - 1];
		if (last && last.x === p.x && last.y === p.y) continue;
		out.push(p);
	}
	for (let i = out.length - 2; i > 0; i--) {
		const a = out[i - 1] as Pt;
		const b = out[i] as Pt;
		const c = out[i + 1] as Pt;
		if ((a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y))
			out.splice(i, 1);
	}
	return out;
}

/** A path through right-angled points with each corner rounded by up to `r`. */
export function roundedPath(pts: readonly Pt[], r: number): string {
	const first = pts[0];
	if (!first) return "";
	let d = `M${first.x} ${first.y}`;
	for (let i = 1; i < pts.length; i++) {
		const p = pts[i] as Pt;
		const next = pts[i + 1];
		if (!next) {
			d += ` L${p.x} ${p.y}`;
			break;
		}
		const prev = pts[i - 1] as Pt;
		const k = Math.min(
			r,
			Math.hypot(p.x - prev.x, p.y - prev.y) / 2,
			Math.hypot(next.x - p.x, next.y - p.y) / 2,
		);
		const ux = Math.sign(p.x - prev.x);
		const uy = Math.sign(p.y - prev.y);
		const vx = Math.sign(next.x - p.x);
		const vy = Math.sign(next.y - p.y);
		d += ` L${p.x - ux * k} ${p.y - uy * k} Q${p.x} ${p.y} ${p.x + vx * k} ${p.y + vy * k}`;
	}
	return d;
}

/** Pairs of edges that join the same two layers and swap order between them. */
export function countCrossings(
	edges: readonly LayoutEdge[],
	layerOf: ReadonlyMap<string, number>,
	pos: ReadonlyMap<string, number>,
): number {
	const groups = new Map<string, [number, number][]>();
	for (const e of edges) {
		const key = `${layerOf.get(e.from)}>${layerOf.get(e.to)}`;
		const list = groups.get(key) ?? [];
		list.push([pos.get(e.from) as number, pos.get(e.to) as number]);
		groups.set(key, list);
	}
	let n = 0;
	for (const list of groups.values()) {
		for (let i = 0; i < list.length; i++) {
			for (let j = i + 1; j < list.length; j++) {
				const a = list[i] as [number, number];
				const b = list[j] as [number, number];
				if ((a[0] - b[0]) * (a[1] - b[1]) < 0) n++;
			}
		}
	}
	return n;
}
