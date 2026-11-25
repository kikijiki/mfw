import { describe, expect, test } from "bun:test";
import type { TaskStatus } from "@mfw/core/types";
import { buildPlan, type PlanEnv } from "../src/lead/plan.ts";
import type { TaskRecord } from "../src/tasks/index.ts";
import { nowSet, rollup } from "../src/tasks/slim.ts";
import { id, rec } from "./fixtures/fake-task-records.ts";

/** Archived cards are not work: no count, no ring, no fold, no edge counts them. */

const env: PlanEnv = {
	project: "demo",
	runs: [],
	failedTaskIds: new Set(),
	held: new Map(),
	now: 1,
};

describe("archived cards in the rollup", () => {
	test("an epic with 1 ready, 2 archived and 1 done child", () => {
		const recs = [
			rec({ n: 1, type: "epic", status: "in_progress" }),
			rec({ n: 2, parent: id(1), status: "ready" }),
			rec({ n: 3, parent: id(1), status: "archived" }),
			rec({ n: 4, parent: id(1), status: "archived" }),
			rec({ n: 5, parent: id(1), status: "done" }),
		];
		const n = rollup(recs).nodes[0];
		expect(n).toMatchObject({ id: id(1), children: 2, total: 2, open: 1 });
		expect(n?.counts).toEqual({
			done: 1,
			working: 0,
			ready: 1,
			waiting: 0,
			needsOwner: 0,
			parked: 0,
		});
		expect(rollup(recs, id(1)).loose.total).toBe(2);
	});

	test("an archived epic is out, the work under it sits at the top, edges to it are dropped", () => {
		const recs = [
			rec({ n: 1, type: "epic", status: "archived" }),
			rec({ n: 2, parent: id(1), status: "ready" }),
			rec({ n: 3, type: "epic", status: "in_progress" }),
			rec({ n: 4, parent: id(3), status: "ready", deps: [2] }),
			rec({ n: 5, status: "ready", deps: [1] }),
		];
		const r = rollup(recs);
		expect(r.nodes.map((x) => x.id)).toEqual([id(3)]);
		// card 2 (under the archived epic) and card 5 are loose; card 1 is not counted.
		expect(r.loose.total).toBe(2);
		expect(r.edges).toEqual([{ from: id(2), to: id(3) }]);
	});

	test("brute force on a random board with every status", () => {
		let seed = 7;
		const rnd = () => {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			return seed / 2 ** 32;
		};
		const statuses: TaskStatus[] = [
			"draft",
			"backlog",
			"ready",
			"in_progress",
			"blocked",
			"review",
			"done",
			"archived",
		];
		const recs: TaskRecord[] = [];
		for (let n = 1; n <= 400; n++) {
			const parent =
				n > 12 && rnd() < 0.85 ? id(1 + Math.floor(rnd() * 12)) : null;
			recs.push(
				rec({
					n,
					parent,
					type: n <= 12 ? "epic" : "implementation",
					status: statuses[Math.floor(rnd() * statuses.length)] as TaskStatus,
					deps: rnd() < 0.3 ? [1 + Math.floor(rnd() * 400)] : [],
				}),
			);
		}
		const byId = new Map(recs.map((r) => [r.id, r]));
		const klass = (s: TaskStatus) =>
			s === "done"
				? "done"
				: s === "in_progress"
					? "working"
					: s === "blocked" || s === "review"
						? "needsOwner"
						: s === "ready"
							? "ready"
							: "parked";
		const under = (root: string) => {
			// a card counts if no card on its chain to the root (itself included) is archived
			const out: TaskRecord[] = [];
			for (const r of recs) {
				let cur: TaskRecord | undefined = r;
				let ok = r.id !== root;
				while (ok && cur && cur.id !== root) {
					if (cur.status === "archived") ok = false;
					const p: string | null = cur.file.frontmatter.parent;
					cur = p ? byId.get(p) : undefined;
				}
				if (ok && cur?.id === root) out.push(r);
			}
			return out;
		};
		const r = rollup(recs);
		for (const node of r.nodes) {
			const d = under(node.id);
			expect(node.total).toBe(d.length);
			expect(node.open).toBe(d.filter((x) => x.status !== "done").length);
			expect(node.counts.done).toBe(
				d.filter((x) => x.status === "done").length,
			);
			expect(node.counts.parked).toBe(
				d.filter((x) => klass(x.status) === "parked").length,
			);
			expect(node.counts.working).toBe(
				d.filter((x) => x.status === "in_progress").length,
			);
			expect(Object.values(node.counts).reduce((a, b) => a + b, 0)).toBe(
				d.length,
			);
		}
		const live = nowSet(recs, new Set());
		expect(live.items.some((i) => i.status === "archived")).toBe(false);
	});
});

describe("archived cards in the plan", () => {
	test("a finished epic with an archived child folds as done", () => {
		const recs = [
			rec({ n: 1, type: "epic", status: "done" }),
			rec({ n: 2, parent: id(1), status: "done" }),
			rec({ n: 3, parent: id(1), status: "archived" }),
		];
		const p = buildPlan(recs, env, { lens: "epics" });
		expect(p?.nodes.map((n) => [n.kind, n.fold?.class, n.fold?.cards])).toEqual(
			[["fold", "done", 2]],
		);
		expect(p?.folded).toEqual({ done: 2, parked: 0 });
	});

	test("an epic's ring and the drill-in leave archived cards out in every lens", () => {
		const recs = [
			rec({ n: 1, type: "epic", status: "in_progress" }),
			rec({ n: 2, parent: id(1), status: "ready" }),
			rec({ n: 3, parent: id(1), status: "archived" }),
			rec({ n: 4, parent: id(1), status: "archived" }),
			rec({ n: 5, parent: id(1), status: "done" }),
		];
		const top = buildPlan(recs, env, { lens: "epics" });
		expect(top?.nodes[0]?.ring).toMatchObject({ total: 2, open: 1 });
		const inside = buildPlan(recs, env, { lens: "epics", focus: id(1) });
		expect(inside?.scope?.ring?.total).toBe(2);
		expect(inside?.folded).toEqual({ done: 1, parked: 0 });
		const now = buildPlan(recs, env, { lens: "now" });
		expect(
			now?.nodes.map((n) => n.id).filter((i) => i === id(3) || i === id(4)),
		).toEqual([]);
		expect(now?.folded).toEqual({ done: 1, parked: 0 });
		const around = buildPlan(recs, env, { lens: "now", around: id(2) });
		expect(around?.goal.counts?.parked).toBe(0);
	});
});
