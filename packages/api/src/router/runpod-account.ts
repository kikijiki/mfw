import { actorLabel, actorOf } from "@mfw/daemon/auth/actor";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createTRPCRouter, publicProcedure } from "../trpc.ts";

/**
 * Process-global RunPod account surface. It intentionally has no project input:
 * inventory, policy, burn and cleanup authority belong to the account service.
 */
export const runpodAccountRouter = createTRPCRouter({
	get: publicProcedure.query(({ ctx }) => ctx.orchestrator.runpod.readModel()),

	/**
	 * The Pods held for a run's result, each with what is true of it now: what
	 * Home and the RunPod page show, with or without a desk, and with RunPod
	 * turned off.
	 */
	held: publicProcedure.query(({ ctx }) => ctx.orchestrator.runpod.heldPods()),

	refresh: publicProcedure
		.input(
			z
				.object({ reason: z.string().trim().min(1).max(500) })
				.default({ reason: "operator_refresh" }),
		)
		.mutation(({ ctx, input }) =>
			ctx.orchestrator.runpod.refresh(input.reason),
		),

	updateSafety: publicProcedure
		.input(
			z.object({
				expectedVersion: z.number().int().positive(),
				safety: z.object({
					enabled: z.literal(true),
					maxHourlyPrice: z.number().finite().positive(),
					maxAggregateHourlyPrice: z.number().finite().positive(),
					maxRuntimeMinutes: z.number().int().positive(),
					maxRunSpend: z.number().finite().positive(),
				}),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			try {
				return await ctx.orchestrator.runpod.updateMachineSafety({
					...input,
					actor: actorLabel(actorOf(ctx.principal)),
				});
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					error.code === "settings_version_conflict"
				) {
					throw new TRPCError({ code: "CONFLICT", message: error.message });
				}
				throw error;
			}
		}),

	updatePolicy: publicProcedure
		.input(
			z.object({
				expectedVersion: z.number().int().positive(),
				policy: z.unknown(),
				reason: z.string().trim().min(1).max(500).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			try {
				return await ctx.orchestrator.runpod.updateMachinePolicy({
					...input,
					actor: actorLabel(actorOf(ctx.principal)),
				});
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					error.code === "settings_version_conflict"
				) {
					throw new TRPCError({ code: "CONFLICT", message: error.message });
				}
				throw error;
			}
		}),

	setPaused: publicProcedure
		.input(
			z.object({
				expectedVersion: z.number().int().positive(),
				paused: z.boolean(),
				reason: z.string().trim().min(1).max(500).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			try {
				return await ctx.orchestrator.runpod.setDispatchPaused({
					...input,
					actor: actorLabel(actorOf(ctx.principal)),
				});
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					error.code === "settings_version_conflict"
				) {
					throw new TRPCError({ code: "CONFLICT", message: error.message });
				}
				throw error;
			}
		}),

	cleanup: publicProcedure
		.input(
			z.object({
				podId: z.string().trim().min(1).max(256),
				reason: z.string().trim().min(1).max(500),
				confirmed: z.literal(true),
				expectedOwnershipFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
				expectedObservedAt: z.number().int().positive(),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.orchestrator.runpod.requestCleanup({
				...input,
				actor: actorLabel(actorOf(ctx.principal)),
			}),
		),
});
