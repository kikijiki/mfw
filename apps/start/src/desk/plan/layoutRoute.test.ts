import { describe, expect, test } from "bun:test";
import {
	compareIds,
	countCrossings,
	type LayoutEdge,
	type LayoutNode,
	layoutRoute,
	NODE_BOX,
	type Pt,
	type RouteLayout,
	roundedPath,
} from "./layoutRoute";

const ids = (...n: string[]): LayoutNode[] => n.map((id) => ({ id }));
const edge = (from: string, to: string): LayoutEdge => ({ from, to });
const at = (l: RouteLayout, id: string) => {
	const n = l.nodes.find((x) => x.id === id);
	if (!n) throw new Error(`no node ${id}`);
	return n;
};

/** A small deterministic generator, so the 40-node graph is the same on every run. */
function lcg(seed: number) {
	let s = seed;
	return () => {
		s = (s * 1664525 + 1013904223) % 4294967296;
		return s / 4294967296;
	};
}

function boxesOverlap(l: RouteLayout): [string, string] | null {
	const b = l.nodes.map((n) => ({
		id: n.id,
		x0: n.x - NODE_BOX.halfW,
		x1: n.x + NODE_BOX.halfW,
		y0: n.y - NODE_BOX.top,
		y1: n.y + NODE_BOX.bottom,
	}));
	for (let i = 0; i < b.length; i++)
		for (let j = i + 1; j < b.length; j++) {
			const p = b[i];
			const q = b[j];
			if (!p || !q) continue;
			if (p.x0 < q.x1 && q.x0 < p.x1 && p.y0 < q.y1 && q.y0 < p.y1)
				return [p.id, q.id];
		}
	return null;
}

describe("layoutRoute", () => {
	test("an empty plan lays out to nothing", () => {
		const l = layoutRoute([], []);
		expect(l.nodes).toEqual([]);
		expect(l.edges).toEqual([]);
		expect(l.cols).toBe(0);
		expect(l.crossings).toBe(0);
	});

	test("layers are the longest path from a source", () => {
		// a -> b -> d and a -> d: d sits two layers from a, not one.
		const l = layoutRoute(ids("a", "b", "d"), [
			edge("a", "b"),
			edge("b", "d"),
			edge("a", "d"),
		]);
		expect([at(l, "a").layer, at(l, "b").layer, at(l, "d").layer]).toEqual([
			0, 1, 2,
		]);
		expect(at(l, "a").x).toBeLessThan(at(l, "b").x);
		expect(at(l, "b").x).toBeLessThan(at(l, "d").x);
		expect(l.cols).toBe(3);
	});

	test("the same plan lays out the same whatever order it arrives in", () => {
		const rnd = lcg(7);
		const nodes = Array.from({ length: 24 }, (_, i) => ({ id: `T-${i + 1}` }));
		const edges: LayoutEdge[] = [];
		for (let i = 1; i < 24; i++)
			for (let k = 0; k < 2; k++) {
				const from = Math.floor(rnd() * i);
				edges.push(edge(`T-${from + 1}`, `T-${i + 1}`));
			}
		const a = layoutRoute(nodes, edges);
		const shuffle = <T>(xs: T[], seed: number) => {
			const r = lcg(seed);
			return [...xs].sort(() => r() - 0.5);
		};
		for (const seed of [1, 2, 3]) {
			const b = layoutRoute(shuffle(nodes, seed), shuffle(edges, seed + 10));
			expect(b).toEqual(a);
		}
		expect(layoutRoute(nodes, edges)).toEqual(a);
	});

	test("ids compare by their numbers", () => {
		expect(["H-10", "H-9", "H-100", "H-2"].sort(compareIds)).toEqual([
			"H-2",
			"H-9",
			"H-10",
			"H-100",
		]);
	});

	test("a cycle does not hang: its nodes go to the last column, flagged", () => {
		const l = layoutRoute(ids("a", "b", "c", "x"), [
			edge("a", "b"),
			edge("b", "c"),
			edge("c", "b"),
			edge("x", "a"),
		]);
		expect(at(l, "x").cycle).toBe(false);
		expect(at(l, "a").cycle).toBe(false);
		expect(at(l, "b").cycle).toBe(true);
		expect(at(l, "c").cycle).toBe(true);
		const last = Math.max(...l.nodes.map((n) => n.layer));
		expect(at(l, "b").layer).toBe(last);
		expect(at(l, "c").layer).toBe(last);
		expect(at(l, "b").layer).toBeGreaterThan(at(l, "a").layer);
		// the edges are all kept so the drawing still shows what the host said
		expect(l.edges).toHaveLength(4);
		expect(boxesOverlap(l)).toBeNull();
	});

	test("a plan that is only a cycle still lays out", () => {
		const l = layoutRoute(ids("a", "b"), [edge("a", "b"), edge("b", "a")]);
		expect(l.nodes.every((n) => n.cycle)).toBe(true);
		expect(l.nodes).toHaveLength(2);
		expect(boxesOverlap(l)).toBeNull();
	});

	test("a self edge is a loop on its node, never a cycle of the layout", () => {
		const l = layoutRoute(ids("a", "b"), [edge("a", "a"), edge("a", "b")]);
		expect(l.selfLoops).toEqual(["a"]);
		expect(at(l, "a").cycle).toBe(false);
		expect(at(l, "a").layer).toBe(0);
		expect(at(l, "b").layer).toBe(1);
		expect(l.edges.map((e) => [e.from, e.to])).toEqual([["a", "b"]]);
	});

	test("an edge to a node that is not drawn is dropped and counted, a repeat counts once", () => {
		const l = layoutRoute(ids("a", "b"), [
			edge("ghost", "a"),
			edge("a", "ghost"),
			edge("a", "b"),
			edge("a", "b"),
		]);
		expect(l.dropped).toBe(2);
		expect(l.edges.map((e) => [e.from, e.to])).toEqual([["a", "b"]]);
		expect(at(l, "a").layer).toBe(0);
	});

	test("a repeated node id is drawn once", () => {
		const l = layoutRoute(ids("a", "a", "b"), []);
		expect(l.nodes.map((n) => n.id).sort()).toEqual(["a", "b"]);
	});

	test("rank decides the order when nothing else does, then id", () => {
		const l = layoutRoute(
			[
				{ id: "T-1", rank: 5 },
				{ id: "T-2", rank: 0 },
				{ id: "T-3", rank: 0 },
			],
			[],
		);
		const order = l.nodes
			.filter((n) => n.col === 0)
			.sort((a, b) => a.row - b.row)
			.map((n) => n.id);
		expect(order).toEqual(["T-2", "T-3", "T-1"]);
	});

	test("the sweeps untangle a plain crossing", () => {
		// Sources a, b feed d, c in the opposite order to their ids.
		const l = layoutRoute(ids("a", "b", "c", "d"), [
			edge("a", "d"),
			edge("b", "c"),
		]);
		expect(l.crossings).toBe(0);
		// and a harder one never gets worse than its starting order
		const nodes = Array.from({ length: 12 }, (_, i) => ({
			id: `n${String(i).padStart(2, "0")}`,
		}));
		const edges: LayoutEdge[] = [];
		for (let i = 0; i < 6; i++)
			edges.push(
				edge(
					`n${String(i).padStart(2, "0")}`,
					`n${String(11 - i).padStart(2, "0")}`,
				),
			);
		const sorted = layoutRoute(nodes, edges);
		const layerOf = new Map(sorted.nodes.map((n) => [n.id, n.layer]));
		const naive = new Map(
			[...nodes]
				.sort((p, q) => compareIds(p.id, q.id))
				.map((n, i) => [n.id, i]),
		);
		const startCrossings = countCrossings(sorted.edges, layerOf, naive);
		expect(sorted.crossings).toBeLessThanOrEqual(startCrossings);
	});

	test("no two of 40 nodes overlap, across several shapes", () => {
		for (const seed of [1, 2, 3, 4, 5, 6]) {
			const rnd = lcg(seed);
			const nodes = Array.from({ length: 40 }, (_, i) => ({
				id: `T-${i + 1}`,
				rank: i % 4,
			}));
			const edges: LayoutEdge[] = [];
			const density = seed % 3; // 0: none, 1: sparse, 2: dense
			for (let i = 1; i < 40; i++)
				for (let k = 0; k < density * 2; k++)
					if (rnd() < 0.6)
						edges.push(edge(`T-${Math.floor(rnd() * i) + 1}`, `T-${i + 1}`));
			// a cycle and a self edge in some of them
			if (seed % 2 === 0)
				edges.push(
					edge("T-40", "T-30"),
					edge("T-30", "T-40"),
					edge("T-5", "T-5"),
				);
			const l = layoutRoute(nodes, edges);
			expect(l.nodes).toHaveLength(40);
			expect(boxesOverlap(l)).toBeNull();
			// every node has its own grid cell
			const cells = new Set(l.nodes.map((n) => `${n.col}:${n.row}`));
			expect(cells.size).toBe(40);
		}
	});

	test("40 nodes with no dependencies are one column: the plan never wraps", () => {
		const l = layoutRoute(
			Array.from({ length: 40 }, (_, i) => ({ id: `T-${i + 1}` })),
			[],
		);
		expect(l.cols).toBe(1);
		expect(l.rows).toBe(40);
		expect(new Set(l.nodes.map((n) => n.x)).size).toBe(1);
		expect(boxesOverlap(l)).toBeNull();
	});

	test("folded nodes lay out like any node and keep their edges", () => {
		const l = layoutRoute(ids("fold:done:root", "a", "b"), [edge("a", "b")]);
		expect(l.nodes).toHaveLength(3);
		expect(l.dropped).toBe(0);
		expect(boxesOverlap(l)).toBeNull();
	});

	test("the size covers every node", () => {
		const l = layoutRoute(ids("a", "b", "c"), [edge("a", "b"), edge("b", "c")]);
		for (const n of l.nodes) {
			expect(n.x + NODE_BOX.halfW).toBeLessThanOrEqual(l.width);
			expect(n.y + NODE_BOX.bottom).toBeLessThanOrEqual(l.height);
			expect(n.x - NODE_BOX.halfW).toBeGreaterThanOrEqual(0);
			expect(n.y - NODE_BOX.top).toBeGreaterThanOrEqual(0);
		}
	});
});

/** Does the segment p-q pass through the inside of the rectangle? (Axis-aligned segments only: the links are square.) */
function segmentHits(
	p: Pt,
	q: Pt,
	r: { x0: number; x1: number; y0: number; y1: number },
): boolean {
	const x0 = Math.min(p.x, q.x);
	const x1 = Math.max(p.x, q.x);
	const y0 = Math.min(p.y, q.y);
	const y1 = Math.max(p.y, q.y);
	return x0 < r.x1 && r.x0 < x1 && y0 < r.y1 && r.y0 < y1;
}

/** The first link that cuts through a card it does not join: [edge, card]. */
function linkThroughCard(l: RouteLayout): [string, string] | null {
	for (const e of l.edges) {
		for (const n of l.nodes) {
			if (n.id === e.from || n.id === e.to) continue;
			const box = {
				x0: n.x - NODE_BOX.halfW,
				x1: n.x + NODE_BOX.halfW,
				y0: n.y - NODE_BOX.top,
				y1: n.y + NODE_BOX.bottom,
			};
			for (let i = 0; i + 1 < e.points.length; i++)
				if (segmentHits(e.points[i] as Pt, e.points[i + 1] as Pt, box))
					return [`${e.from}>${e.to}`, n.id];
		}
	}
	return null;
}

/** A graph of `n` nodes: each takes up to `k` edges from earlier ones, some reaching far back. */
function randomPlan(seed: number, n: number, k: number) {
	const rnd = lcg(seed);
	const nodes = Array.from({ length: n }, (_, i) => ({
		id: `T-${i + 1}`,
		rank: i % 4,
	}));
	const edges: LayoutEdge[] = [];
	for (let i = 1; i < n; i++)
		for (let j = 0; j < k; j++)
			if (rnd() < 0.7) {
				const far = rnd() < 0.3 ? 0 : Math.max(0, i - 4);
				edges.push(
					edge(`T-${far + Math.floor(rnd() * (i - far)) + 1}`, `T-${i + 1}`),
				);
			}
	return { nodes, edges };
}

describe("the links", () => {
	test("a link is square: every step runs along a row or a gutter", () => {
		const { nodes, edges } = randomPlan(3, 30, 2);
		for (const e of layoutRoute(nodes, edges).edges)
			for (let i = 0; i + 1 < e.points.length; i++) {
				const p = e.points[i] as Pt;
				const q = e.points[i + 1] as Pt;
				expect(p.x === q.x || p.y === q.y).toBe(true);
			}
	});

	test("a link joins the middle of its two cards", () => {
		const l = layoutRoute(ids("a", "b", "c"), [edge("a", "b"), edge("a", "c")]);
		for (const e of l.edges) {
			const a = at(l, e.from);
			const b = at(l, e.to);
			expect(e.points[0]).toEqual({ x: a.x, y: a.y });
			expect(e.points[e.points.length - 1]).toEqual({ x: b.x, y: b.y });
		}
	});

	test("a link that skips a column goes through a lane of its own, not the card in that column", () => {
		// a joins c only; x and y make c two columns deep, so a's link passes the column y is in
		const l = layoutRoute(ids("a", "x", "y", "c"), [
			edge("x", "y"),
			edge("y", "c"),
			edge("a", "c"),
		]);
		expect(linkThroughCard(l)).toBeNull();
		const skip = l.edges.find((e) => e.from === "a" && e.to === "c");
		expect(skip).toBeDefined();
		// out of a, down a lane in the gutter, along the free slot past y, into c
		expect(skip?.points.length).toBeGreaterThanOrEqual(3);
	});

	test("a link another path already implies is not drawn (A to C when A to B to C)", () => {
		const l = layoutRoute(ids("a", "b", "c"), [
			edge("a", "b"),
			edge("b", "c"),
			edge("a", "c"),
		]);
		expect(l.edges.map((e) => `${e.from}>${e.to}`)).toEqual(["a>b", "b>c"]);
		expect(l.reduced).toBe(1);
	});

	test("a link nothing else implies is kept, and the reduction never touches a cycle", () => {
		const l = layoutRoute(ids("a", "b", "c", "d"), [
			edge("a", "b"),
			edge("b", "c"),
			edge("c", "b"),
			edge("a", "c"),
			edge("a", "d"),
		]);
		expect(l.edges.some((e) => e.from === "a" && e.to === "d")).toBe(true);
		expect(l.edges.some((e) => e.from === "a" && e.to === "c")).toBe(true);
	});

	test("a column deeper than maxRows goes on beside itself, and every link still runs left to right", () => {
		const nodes = Array.from({ length: 10 }, (_, i) => ({ id: `T-${i + 1}` }));
		const edges = [edge("T-1", "T-10"), edge("T-2", "T-9")];
		const l = layoutRoute(nodes, edges, { maxRows: 4 });
		expect(l.rows).toBeLessThanOrEqual(4);
		expect(l.cols).toBeGreaterThan(2);
		for (const e of l.edges)
			expect(at(l, e.from).x).toBeLessThan(at(l, e.to).x);
		expect(boxesOverlap(l)).toBeNull();
		expect(linkThroughCard(l)).toBeNull();
	});

	test("a card with a short label takes less room than one with a long one", () => {
		const l = layoutRoute(
			[
				{ id: "a", bottom: 52 },
				{ id: "b", bottom: 80 },
				{ id: "c", bottom: 80 },
			],
			[],
		);
		const gap = (p: string, q: string) => at(l, q).y - at(l, p).y;
		expect(gap("a", "b")).toBeLessThan(gap("b", "c"));
	});

	test("dense epics: the drawn links do not hatch the plan (bounded crossings, 11 nodes, 32 links)", () => {
		for (const seed of [1, 2, 3, 4]) {
			const rnd = lcg(seed * 7);
			const nodes = Array.from({ length: 11 }, (_, i) => ({
				id: `E-${i + 1}`,
			}));
			const edges: LayoutEdge[] = [];
			while (edges.length < 32) {
				const a = Math.floor(rnd() * 10);
				const b = a + 1 + Math.floor(rnd() * (10 - a));
				if (
					!edges.some((e) => e.from === `E-${a + 1}` && e.to === `E-${b + 1}`)
				)
					edges.push(edge(`E-${a + 1}`, `E-${b + 1}`));
			}
			const l = layoutRoute(nodes, edges);
			expect(l.edges.length).toBeLessThan(32);
			expect(l.crossings).toBeLessThanOrEqual(30);
			expect(linkThroughCard(l)).toBeNull();
			expect(boxesOverlap(l)).toBeNull();
		}
	});

	test("no link runs through a card, up to 40 nodes, across shapes and cycles", () => {
		for (let seed = 1; seed <= 24; seed++) {
			const n = [8, 15, 24, 32, 40][seed % 5] as number;
			const { nodes, edges } = randomPlan(seed, n, 1 + (seed % 3));
			if (seed % 4 === 0)
				edges.push(edge(`T-${n}`, `T-${n - 5}`), edge(`T-${n - 5}`, `T-${n}`));
			const l = layoutRoute(nodes, edges);
			expect(boxesOverlap(l)).toBeNull();
			expect(linkThroughCard(l)).toBeNull();
		}
	});

	test("the plan keeps its crossings low: a regression bound on fixed plans", () => {
		// Measured once, with a little room; a worse ordering makes these fail.
		const bound: [number, number, number, number][] = [
			// seed, nodes, edges per node, most crossings allowed
			[1, 20, 1, 5],
			[2, 30, 2, 3],
			[3, 40, 1, 5],
			[4, 40, 3, 60],
		];
		for (const [seed, n, k, most] of bound) {
			const { nodes, edges } = randomPlan(seed, n, k);
			const l = layoutRoute(nodes, edges);
			expect(l.crossings).toBeLessThanOrEqual(most);
		}
	});

	test("two straight lanes: a plain chain has no corners", () => {
		const l = layoutRoute(ids("a", "b", "c"), [edge("a", "b"), edge("b", "c")]);
		for (const e of l.edges) expect(e.points).toHaveLength(2);
		expect(at(l, "a").y).toBe(at(l, "c").y);
	});

	test("a link inside the cycle column leaves by the right side", () => {
		const l = layoutRoute(ids("a", "b"), [edge("a", "b"), edge("b", "a")]);
		expect(l.nodes.every((n) => n.cycle)).toBe(true);
		for (const e of l.edges) {
			expect(e.points.length).toBeGreaterThan(2);
			expect(e.points.some((p) => p.x > at(l, e.from).x + NODE_BOX.halfW)).toBe(
				true,
			);
		}
		expect(linkThroughCard(l)).toBeNull();
	});

	test("the drawing is the same whatever order the plan arrives in", () => {
		const { nodes, edges } = randomPlan(7, 28, 2);
		const a = layoutRoute(nodes, edges);
		const b = layoutRoute([...nodes].reverse(), [...edges].reverse());
		expect(b.edges).toEqual(a.edges);
		expect(b.nodes).toEqual(a.nodes);
	});
});

describe("roundedPath", () => {
	test("turns the corners and keeps the ends", () => {
		const d = roundedPath(
			[
				{ x: 0, y: 0 },
				{ x: 40, y: 0 },
				{ x: 40, y: 60 },
				{ x: 100, y: 60 },
			],
			8,
		);
		expect(d).toBe("M0 0 L32 0 Q40 0 40 8 L40 52 Q40 60 48 60 L100 60");
	});
});
