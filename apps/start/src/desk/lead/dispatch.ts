import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useToast } from "../../lib/toast";
import { useTRPC } from "../../lib/trpc";
import { deskError } from "./deskError";

/**
 * "Stop starting new work", for the face menus. Two switches, both real
 * scheduler procedures: this desk's (`system.scheduler.set`) and the master one
 * (`setGlobal`). Stopping is one choice. Starting again asks first, because it
 * spends a subscription, and is refused while any desk's status cannot be read.
 * Running agents are never touched by either.
 */
export interface Dispatch {
	/** Is new work being started? `null` while the status is unread. */
	playing: boolean | null;
	pending: boolean;
	/** Starting is not offered while a desk's own state is unknown. */
	canStart: boolean;
	stop: () => void;
	start: () => void;
}

function useReporter() {
	const { toast } = useToast();
	return {
		stopped: (title: string) => toast({ tone: "success", title }),
		failed: (error: unknown) =>
			toast({
				tone: "error",
				title: "Could not change that",
				description: deskError(error),
				duration: 0,
			}),
	};
}

export function useDeskDispatch(project: string): Dispatch {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const say = useReporter();
	const status = useQuery(
		trpc.system.scheduler.status.queryOptions({ project }),
	);
	const set = useMutation(
		trpc.system.scheduler.set.mutationOptions({
			meta: { toast: false },
			onSuccess: (_next, vars) => {
				if (!vars.enabled) say.stopped("New work stops starting on this desk.");
			},
			onError: say.failed,
			onSettled: () => {
				void queryClient.invalidateQueries(
					trpc.system.scheduler.status.queryFilter({ project }),
				);
				void queryClient.invalidateQueries(
					trpc.system.scheduler.all.queryFilter(),
				);
			},
		}),
	);
	return {
		playing: status.data ? status.data.projectPlaying : null,
		pending: set.isPending,
		canStart: status.data !== undefined,
		stop: () => set.mutate({ project, enabled: false }),
		start: () => set.mutate({ project, enabled: true }),
	};
}

export function useRoomDispatch(): Dispatch {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const say = useReporter();
	const fleet = useQuery(trpc.system.scheduler.all.queryOptions());
	const set = useMutation(
		trpc.system.scheduler.setGlobal.mutationOptions({
			meta: { toast: false },
			onSuccess: (_next, vars) => {
				if (!vars.enabled)
					say.stopped("New work stops starting on every desk.");
			},
			onError: say.failed,
			onSettled: () => {
				void queryClient.invalidateQueries(
					trpc.system.scheduler.all.queryFilter(),
				);
				void queryClient.invalidateQueries(
					trpc.system.scheduler.status.pathFilter(),
				);
			},
		}),
	);
	const unreadable = (fleet.data?.projects ?? []).some((p) => p.error !== null);
	return {
		playing: fleet.data ? fleet.data.globalPlaying : null,
		pending: set.isPending,
		canStart: fleet.data !== undefined && !unreadable,
		stop: () => set.mutate({ enabled: false }),
		start: () => set.mutate({ enabled: true }),
	};
}
