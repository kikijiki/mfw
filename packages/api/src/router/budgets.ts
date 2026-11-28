import { actorOf } from "@mfw/daemon/auth/actor";
import { SpendPauseError } from "@mfw/daemon/budgets";
import { budgetEntrySchema } from "@mfw/daemon/config";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createTRPCRouter, projectProcedure } from "../trpc.ts";

/**
 * Spend budgets (`daemon/budgets.ts`). `list` returns every effective budget
 * (machine ceilings and project budgets) with its current spend in the open
 * window; `set` writes one entry to the machine config or this project's
 * entry, or removes it with `entry: null`. Raising a limit lifts an exhausted
 * budget on the next evaluation (`budget.restored`, `limit_raised`).
 * `resolvePause` is the owner's answer to a spending pause; answering one twice
 * does nothing the second time.
 */

const PAUSE_ERRORS = {
	invalid_amount: ["BAD_REQUEST", PLAIN.raiseAmount],
	nothing_running: ["PRECONDITION_FAILED", PLAIN.nothingRunning],
	budget_gone: ["PRECONDITION_FAILED", PLAIN.budgetGone],
} as const;
export const budgetsRouter = createTRPCRouter({
	list: projectProcedure.query(({ ctx }) => ctx.svc.budgets.list()),

	get: projectProcedure
		.input(z.object({ id: z.string().min(1) }))
		.query(({ ctx, input }) => ctx.svc.budgets.get(input.id)),

	pauses: projectProcedure.query(({ ctx }) => ctx.svc.budgets.pauses()),

	resolvePause: projectProcedure
		.input(
			z.object({
				pauseId: z.string().min(1).max(300),
				action: z.enum(["raise", "continue_once", "stop"]),
				amount: z.number().positive().max(1_000_000_000).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			try {
				return await ctx.svc.budgets.resolvePause({
					by: actorOf(ctx.principal),
					pauseId: input.pauseId,
					action: input.action,
					...(input.amount !== undefined ? { amount: input.amount } : {}),
				});
			} catch (error) {
				if (!(error instanceof SpendPauseError)) throw error;
				const [code, message] = PAUSE_ERRORS[error.code];
				throw new TRPCError({ code, message });
			}
		}),

	set: projectProcedure
		.input(
			z.object({
				scope: z.enum(["project", "machine"]),
				kind: z.enum(["agent", "resource", "brain"]),
				key: z.string().min(1).max(80),
				entry: budgetEntrySchema.nullable(),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.svc.budgets.set({
				by: actorOf(ctx.principal),
				scope: input.scope,
				kind: input.kind,
				key: input.kind === "brain" ? "brain" : input.key,
				entry: input.entry,
			}),
		),
});
