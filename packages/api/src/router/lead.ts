import { budgetedInbox } from "@mfw/daemon/act-budget";
import { collectGlance } from "@mfw/daemon/lead/glance";
import { PLAN_LIMIT_DEFAULT, PLAN_LIMIT_MAX } from "@mfw/daemon/lead/plan";
import { collectPlan } from "@mfw/daemon/lead/plan-source";
import { deskPlanSchema, glanceSchema } from "@mfw/daemon/lead/types";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createTRPCRouter, projectInput, projectProcedure } from "../trpc.ts";

/**
 * The desk's backend (LEAD-PLAN 3.3). A thin shell: the reads and the
 * narration live in `daemon/lead/*`. Every procedure here is owner-only
 * (`token-access.ts`) and absent from the brain's paths.
 */
export const leadRouter = createTRPCRouter({
	/**
	 * The desk's first screen: narration, counts, presence inputs, the one note,
	 * spend and the owner's seen cursor. Reads no task bodies.
	 */
	glance: projectProcedure
		.input(
			projectInput.extend({
				/** The caller's local hour for the greeting; the server's own when absent. */
				localHour: z.number().int().min(0).max(23).optional(),
			}),
		)
		.output(glanceSchema)
		.query(async ({ ctx, input }) => {
			// The act budget is machine-wide, so it is applied over every project's inbox.
			const budget = await budgetedInbox(ctx.orchestrator.list());
			return collectGlance(ctx.svc, {
				items: budget.items,
				now: Date.now(),
				...(input.localHour !== undefined
					? { localHour: input.localHour }
					: {}),
			});
		}),

	/**
	 * The plan graph, cut on the server so a board of 1,300 cards never
	 * reaches the screen (see `daemon/lead/plan.ts` for the lens rules).
	 * Reads the task index (no bodies), the live and failed runs and the
	 * inbox items that wait on the owner.
	 */
	plan: projectProcedure
		.input(
			projectInput
				.extend({
					/** `now`: what is not finished. `epics`: the groups, one level. */
					lens: z.enum(["now", "epics"]).default("now"),
					/** `epics`: open this epic or group; `now`: only the work under it. */
					focus: z.string().min(1).max(100).optional(),
					/** The card pointed at or searched for: it and its 2-hop neighbourhood, always including it. */
					around: z.string().min(1).max(100).optional(),
					limit: z
						.number()
						.int()
						.min(1)
						.max(PLAN_LIMIT_MAX)
						.default(PLAN_LIMIT_DEFAULT),
					/** Draw the folded finished or parked cards (newest first, up to `limit`) instead of only counting them. */
					expand: z.enum(["done", "parked"]).optional(),
				})
				.refine((v) => v.around === undefined || v.focus === undefined, {
					message: "around and focus are exclusive",
				}),
		)
		.output(deskPlanSchema)
		.query(async ({ ctx, input }) => {
			const budget = await budgetedInbox(ctx.orchestrator.list());
			const plan = await collectPlan(ctx.svc, input, budget.items, Date.now());
			if (!plan)
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `no card ${input.around ?? input.focus ?? ""} on this board`,
				});
			return plan;
		}),
});
