import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { CommitId } from "../shown-change.ts";
import { createTRPCRouter, projectProcedure } from "../trpc.ts";

/**
 * A click on a merge job that moved on (settled, retried by someone else, or
 * gone) is a conflict the owner can read, not a server fault. The queue throws
 * plain errors for these; any other failure still surfaces as one.
 */
async function parkedJob(run: () => Promise<void>): Promise<void> {
	try {
		await run();
	} catch (error) {
		const e = error as { name?: string } | null;
		const message = error instanceof Error ? error.message : "";
		const refuse = (code: TRPCError["code"], text: string): never => {
			throw new TRPCError({ code, message: text });
		};
		// By name as well as by class: the bundled server can hold two copies of the daemon modules.
		if (
			e?.name === "MergeJobError" ||
			/^the tip moved since it was verified/.test(message)
		)
			refuse("CONFLICT", PLAIN.branchMoved);
		if (/^unknown merge job/.test(message))
			refuse("NOT_FOUND", PLAIN.mergeJobGone);
		if (/is not parked/.test(message))
			refuse("CONFLICT", PLAIN.mergeNotWaiting);
		if (e?.name === "TaskClaimedError") refuse("CONFLICT", PLAIN.taskClaimed);
		if (e?.name === "TaskUnmergedError") refuse("CONFLICT", PLAIN.taskUnlanded);
		if (/^unknown task /.test(message)) refuse("NOT_FOUND", PLAIN.taskGone);
		throw error;
	}
}

/**
 * Review router - one bundle per judgement, and structured inline comments.
 * The derivation lives in the daemon's ReviewService; this stays a thin shell.
 */

export const reviewRouter = createTRPCRouter({
	/** Diff, verification results, acceptance verdict, cost and run meta in one call. */
	bundle: projectProcedure
		.input(z.object({ taskId: z.string(), runId: z.string().optional() }))
		.query(({ ctx, input }) =>
			ctx.svc.review.bundle(input.taskId, input.runId),
		),

	/** One page of the diff of a file too large for one screen. */
	page: projectProcedure
		.input(
			z.object({
				taskId: z.string(),
				runId: z.string().optional(),
				commit: CommitId,
				key: z
					.string()
					.regex(/^[0-9a-f]+$/)
					.max(8192),
				page: z.number().int().min(0).max(100_000),
			}),
		)
		.query(({ ctx, input }) =>
			ctx.svc.review.page(
				input.taskId,
				input.commit,
				input.key,
				input.page,
				input.runId,
			),
		),

	/** Every reviewer verdict on the task, oldest first, with the current round count. */
	verdicts: projectProcedure
		.input(z.object({ taskId: z.string() }))
		.query(({ ctx, input }) => ctx.svc.review.verdicts(input.taskId)),

	/** Latest verdict per task, for board card chips. */
	latestVerdicts: projectProcedure.query(({ ctx }) =>
		ctx.svc.review.latestVerdicts(),
	),

	/** Tasks whose branch is already queued or mid-merge; the review queue uses this to stop offering a decision already made. */
	activeMerges: projectProcedure.query(({ ctx }) =>
		ctx.svc.mergeQueue.activeByTask(),
	),

	/** Operator actions on a `parked` merge job. */
	mergeJob: createTRPCRouter({
		/** Re-queue for another attempt (often enough: the conflicting change may have landed). */
		retry: projectProcedure
			.input(z.object({ jobId: z.number().int() }))
			.mutation(async ({ ctx, input }) => {
				await parkedJob(() =>
					ctx.svc.mergeQueue.retry(input.jobId, { byOwner: true }),
				);
				return { ok: true };
			}),

		/** Give up on the branch outright. */
		abandon: projectProcedure
			.input(z.object({ jobId: z.number().int() }))
			.mutation(async ({ ctx, input }) => {
				await parkedJob(() =>
					ctx.svc.mergeQueue.abandon(input.jobId, { byOwner: true }),
				);
				return { ok: true };
			}),

		/** Discard the branch and send the task back to `ready`, to be redone from the current tip. */
		sendToReady: projectProcedure
			.input(z.object({ jobId: z.number().int() }))
			.mutation(async ({ ctx, input }) => {
				await parkedJob(() => ctx.svc.mergeQueue.sendToReady(input.jobId));
				return { ok: true };
			}),
	}),

	comments: createTRPCRouter({
		list: projectProcedure
			.input(z.object({ taskId: z.string() }))
			.query(({ ctx, input }) => ctx.svc.review.listComments(input.taskId)),

		add: projectProcedure
			.input(
				z.object({
					taskId: z.string(),
					file: z.string().min(1),
					line: z.number().int().nonnegative(),
					side: z.enum(["old", "new"]).default("new"),
					body: z.string().min(1),
				}),
			)
			.mutation(({ ctx, input }) => ctx.svc.review.addComment(input)),

		resolve: projectProcedure
			.input(z.object({ id: z.number().int(), resolved: z.boolean() }))
			.mutation(async ({ ctx, input }) => {
				await ctx.svc.review.resolveComment(input.id, input.resolved);
				return { ok: true };
			}),

		remove: projectProcedure
			.input(z.object({ id: z.number().int() }))
			.mutation(async ({ ctx, input }) => {
				await ctx.svc.review.deleteComment(input.id);
				return { ok: true };
			}),
	}),

	/** Preview of the exact text a repair run would be sent. */
	repairBrief: projectProcedure
		.input(z.object({ taskId: z.string(), reason: z.string().min(1) }))
		.query(({ ctx, input }) =>
			ctx.svc.review.repairBrief(input.taskId, input.reason),
		),
});
