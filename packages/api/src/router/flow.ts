import { createHash } from "node:crypto";
import {
	type FlowTaskInput,
	flowAt,
	flowSpans,
	flowTree,
	liveSubset,
	subtreeRefs,
} from "@mfw/daemon/flow";
import type { ProjectServices } from "@mfw/daemon/services";
import { z } from "zod";
import { createTRPCRouter, projectProcedure } from "../trpc.ts";

/** The board index as the flow tree sees it: titles, statuses and parents only. */
export function flowTasks(
	svc: Pick<ProjectServices, "tasks">,
): FlowTaskInput[] {
	return svc.tasks.flowInputs();
}

/** The runs held for the owner, which the tree counts in nothing live. */
const heldIds = async (
	svc: Pick<ProjectServices, "registry">,
): Promise<ReadonlySet<string>> =>
	new Set((await svc.registry.heldRuns()).map((run) => run.id));

/**
 * A short fingerprint of a tree's content. A client that sends it back as
 * `ifNoneMatch` is told `unchanged` instead of being sent the tree again, so
 * a scrub step that lands on the same tree costs a few bytes. Not a security
 * value: it only has to differ when the tree does.
 */
export function treeEtag(tree: { nodes: unknown; seq: number }): string {
	return createHash("sha1")
		.update(JSON.stringify(tree.nodes))
		.update(String(tree.seq))
		.digest("base64url")
		.slice(0, 16);
}

/** The tree answer: the nodes, or `unchanged` with none when the caller already holds this exact tree. */
function answerTree<T extends { nodes: unknown[]; seq: number }>(
	tree: T,
	ifNoneMatch: string | undefined,
): T & { etag: string; unchanged: boolean } {
	const etag = treeEtag(tree);
	return ifNoneMatch === etag
		? { ...tree, nodes: [], etag, unchanged: true }
		: { ...tree, etag, unchanged: false };
}

/**
 * FLOW router: the work tree and its timeline. `tree` is the structural
 * snapshot (with the event `seq` it reflects); `spans` is the time axis for a
 * window and a subtree, with point markers.
 */
export const flowRouter = createTRPCRouter({
	tree: projectProcedure
		.input(
			z
				.object({
					include: z
						.object({ ended: z.enum(["folded", "all"]).optional() })
						.optional(),
					/** Ended runs finished before this fold into one group per task. Default: 7 days ago. */
					since: z.date().optional(),
					/** The `etag` of the tree the caller holds; a match answers `unchanged` with no nodes. */
					ifNoneMatch: z.string().max(64).optional(),
				})
				.default({}),
		)
		.query(async ({ ctx, input }) =>
			answerTree(
				await flowTree(ctx.svc.handle.db, {
					tasks: flowTasks(ctx.svc),
					held: await heldIds(ctx.svc),
					...(input.since ? { since: input.since } : {}),
					...(input.include?.ended ? { ended: input.include.ended } : {}),
				}),
				input.ifNoneMatch,
			),
		),

	/**
	 * The tree as it was at `t` (quantised to a second), for the scrub cursor
	 * and the board at t. Same node shape as `tree`; `t` is the instant used.
	 * A step that lands on a tree the caller already holds (`ifNoneMatch`) is
	 * answered `unchanged` with no nodes.
	 */
	at: projectProcedure
		.input(
			z.object({
				t: z.date(),
				include: z
					.object({ ended: z.enum(["folded", "all"]).optional() })
					.optional(),
				/** The `etag` of the tree the caller holds; a match answers `unchanged` with no nodes. */
				ifNoneMatch: z.string().max(64).optional(),
			}),
		)
		.query(async ({ ctx, input }) =>
			answerTree(
				await flowAt(ctx.svc.handle.db, {
					tasks: flowTasks(ctx.svc),
					t: input.t,
					...(input.include?.ended ? { ended: input.include.ended } : {}),
				}),
				input.ifNoneMatch,
			),
		),

	/**
	 * What is running now: live run nodes and their ancestors only (same node
	 * shape as `tree`), so Home draws a run exactly as the Flow lens does
	 * without paying for the whole board.
	 */
	live: projectProcedure.query(async ({ ctx }) => {
		const tree = await flowTree(ctx.svc.handle.db, {
			tasks: flowTasks(ctx.svc),
			held: await heldIds(ctx.svc),
		});
		return { nodes: liveSubset(tree.nodes), seq: tree.seq };
	}),

	spans: projectProcedure
		.input(
			z.object({
				from: z.date(),
				to: z.date(),
				/** Explicit subjects (`run:<id>`, `task:<id>`); absent with no `subtree` = the whole project. */
				subjects: z.array(z.string()).max(5000).optional(),
				/** A node and everything under it in the tree. */
				subtree: z.string().optional(),
			}),
		)
		.query(async ({ ctx, input }) => {
			let subjects: string[] | undefined = input.subjects;
			if (input.subtree) {
				const tree = await flowTree(ctx.svc.handle.db, {
					tasks: flowTasks(ctx.svc),
					ended: "all",
				});
				const under = subtreeRefs(tree.nodes, input.subtree);
				subjects = [...new Set([...under, ...(subjects ?? [])])];
			}
			return flowSpans(ctx.svc.handle.db, {
				from: input.from,
				to: input.to,
				...(subjects ? { subjects } : {}),
			});
		}),
});
