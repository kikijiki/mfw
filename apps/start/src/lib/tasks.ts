import { type QueryKey, useQuery } from "@tanstack/react-query";
import type { RouterOutputs } from "./trpc";
import { useTRPC, useTRPCClient } from "./trpc";

/** One slim card: no body (`tasks.get` has the document). */
export type TaskRow = RouterOutputs["tasks"]["list"]["items"][number];
/** One ADR without its text (`adrs.get` has it). */
export type AdrRow = RouterOutputs["adrs"]["list"]["items"][number];

/** The server's page cap for both lists. */
const PAGE = 500;

/**
 * Every card of a project as slim rows, read page by page. The legacy screens
 * (board, palette, pickers) still want the whole board in hand; a slim row is
 * about a quarter KB, so this is the board's size in titles and not in bodies.
 * The cache entry sits under the `tasks.list` key for `{ project }`, so the
 * existing `tasks.list` invalidations and live patches reach it unchanged.
 */
export function useAllTasks(project: string, enabled = true) {
	const trpc = useTRPC();
	const client = useTRPCClient();
	return useQuery<TaskRow[]>({
		queryKey: trpc.tasks.list.queryKey({ project }) as unknown as QueryKey,
		queryFn: async () => {
			const rows: TaskRow[] = [];
			let cursor: string | undefined;
			do {
				const page = await client.tasks.list.query({
					project,
					limit: PAGE,
					...(cursor ? { cursor } : {}),
				});
				rows.push(...page.items);
				cursor = page.nextCursor ?? undefined;
			} while (cursor);
			return rows;
		},
		enabled,
	});
}

/** Every ADR of a project without bodies, same arrangement as `useAllTasks`. */
export function useAllAdrs(project: string) {
	const trpc = useTRPC();
	const client = useTRPCClient();
	return useQuery<AdrRow[]>({
		queryKey: trpc.adrs.list.queryKey({ project }) as unknown as QueryKey,
		queryFn: async () => {
			const rows: AdrRow[] = [];
			let cursor: string | undefined;
			do {
				const page = await client.adrs.list.query({
					project,
					limit: 200,
					...(cursor ? { cursor } : {}),
				});
				rows.push(...page.items);
				cursor = page.nextCursor ?? undefined;
			} while (cursor);
			return rows;
		},
	});
}
