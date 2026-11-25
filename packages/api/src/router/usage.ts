import type { UsageSubscription } from "@mfw/daemon/usage-monitor";
import { createTRPCRouter, publicProcedure } from "../trpc.ts";

/**
 * Subscription usage meters (`daemon/usage-monitor.ts`): how full each found
 * harness subscription's rolling windows (5h, 7d, ...) are. Machine-wide.
 *
 *  usage.subscriptions   the cached snapshot (never probes)
 *  usage.refresh         probe now (single flight) and return the snapshot
 *
 * Changes arrive as the `usage` topic of the one live stream (`live.stream`).
 */

export interface UsageSnapshot {
	generatedAt: number;
	subscriptions: UsageSubscription[];
}

export const usageRouter = createTRPCRouter({
	subscriptions: publicProcedure.query(
		({ ctx }): UsageSnapshot => ({
			generatedAt: Date.now(),
			subscriptions: ctx.orchestrator.usage.snapshot(),
		}),
	),
	refresh: publicProcedure.mutation(
		async ({ ctx }): Promise<UsageSnapshot> => ({
			generatedAt: Date.now(),
			subscriptions: await ctx.orchestrator.usage.refresh(),
		}),
	),
});
