import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { useTRPC } from "../../lib/trpc";
import { NOW_VIEW, planInput } from "../plan/PlanScreen";
import type { TitleSource } from "./aboutLabel";

/**
 * The titles the page already has, for naming what the owner pointed at ("about
 * “Retry queue”"). Read from the query cache only: the plan's cards (every
 * view the page has read) and the agents at work. Nothing is fetched for a
 * label, and a thing the cache has not seen is named by its kind instead.
 * The titles are data: `aboutWords` and `turnWords` quote them.
 */
export function useTitles(project: string): TitleSource {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	// Subscribe to the two queries the plan screen keeps; `enabled: false` never fetches.
	const plan = useQuery({
		...trpc.lead.plan.queryOptions(planInput(project, NOW_VIEW)),
		enabled: false,
	});
	const active = useQuery({
		...trpc.runs.active.queryOptions(),
		enabled: false,
	});
	const stamp = `${plan.dataUpdatedAt}:${active.dataUpdatedAt}`;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the stamp says when the caches changed
	return useMemo(() => {
		const tasks = new Map<string, string>();
		const runs = new Map<string, string>();
		const views = queryClient.getQueriesData<{
			nodes?: { id: string; kind: string; title: string }[];
		}>(trpc.lead.plan.pathFilter());
		for (const [, data] of views) {
			for (const n of data?.nodes ?? [])
				if ((n.kind === "card" || n.kind === "group") && !tasks.has(n.id))
					tasks.set(n.id, n.title);
		}
		for (const r of active.data ?? []) {
			if (r.project !== project) continue;
			if (r.taskId && r.taskTitle && !tasks.has(r.taskId))
				tasks.set(r.taskId, r.taskTitle);
			runs.set(r.runId, r.taskTitle ?? r.label ?? "");
		}
		return { tasks, runs };
	}, [stamp, project, queryClient, trpc, active.data]);
}
