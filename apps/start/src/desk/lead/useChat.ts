import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { useTRPC } from "../../lib/trpc";
import { type DirectionState, directionsOpen } from "./directions";

/**
 * The thread's data and the two things the owner can do with it: send words
 * (`chatAsk`) and take an offer (`chatGiveDirection`). Every mutation opts out
 * of the app's red toast (`meta.toast = false`): a failure is said in place, in
 * the host's own sentence (`talkError`), never in the server's.
 */

const QUESTION_POLL_MS = 2_000;
const DIRECTION_POLL_MS = 5_000;

export function useChatThread(project: string) {
	const trpc = useTRPC();
	return useQuery(
		trpc.brain.chatThread.queryOptions(
			{ project },
			{
				// Only while a question is open: nothing changes by itself otherwise.
				refetchInterval: (q) =>
					((q.state.data as { pending: number } | undefined)?.pending ?? 0) > 0
						? QUESTION_POLL_MS
						: false,
			},
		),
	);
}

export function useDirections(project: string) {
	const trpc = useTRPC();
	return useQuery(
		trpc.brain.directions.queryOptions(
			{ project },
			{
				refetchInterval: (q) =>
					directionsOpen(
						q.state.data as { status: DirectionState }[] | undefined,
					)
						? DIRECTION_POLL_MS
						: false,
			},
		),
	);
}

/** Refresh what a send or a taken offer changes: the thread, the directions, the glance (the face and its words). */
export function useRefreshChat(project: string) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	return useCallback(() => {
		void queryClient.invalidateQueries(
			trpc.brain.chatThread.queryFilter({ project }),
		);
		void queryClient.invalidateQueries(
			trpc.brain.directions.queryFilter({ project }),
		);
		void queryClient.invalidateQueries(
			trpc.lead.glance.queryFilter({ project }),
		);
	}, [queryClient, trpc, project]);
}

export function useAsk(project: string) {
	const trpc = useTRPC();
	const refresh = useRefreshChat(project);
	return useMutation(
		trpc.brain.chatAsk.mutationOptions({
			meta: { toast: false, label: "Ask the lead" },
			onSettled: refresh,
		}),
	);
}

export function useGiveOffer(project: string) {
	const trpc = useTRPC();
	const refresh = useRefreshChat(project);
	return useMutation(
		trpc.brain.chatGiveDirection.mutationOptions({
			meta: { toast: false, label: "Take on" },
			onSettled: refresh,
		}),
	);
}

// ---------------------------------------------------------------------------
// "Not now": which offers the owner folded. Client state only; the offer stays
// available and one tap unfolds it.
// ---------------------------------------------------------------------------

const folded = new Map<string, Set<string>>();
const listeners = new Set<() => void>();
const NONE: ReadonlySet<string> = new Set();

export function foldOffer(project: string, answerId: string, fold: boolean) {
	const set = new Set(folded.get(project) ?? []);
	if (fold) set.add(answerId);
	else set.delete(answerId);
	folded.set(project, set);
	for (const l of listeners) l();
}

export function useFoldedOffers(project: string): ReadonlySet<string> {
	return useSyncExternalStore(
		(cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		() => folded.get(project) ?? NONE,
		() => NONE,
	);
}
