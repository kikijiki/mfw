import type { Seen } from "@mfw/daemon/lead/types";
import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { cursorMoved, movedHere } from "./cursorMoves";
import type { LiveHub } from "./live-hub";
import { type TRPCProxy, useTRPC } from "./trpc";

/**
 * The owner's "seen" place: ONE cursor per project, kept on the server
 * (`lead.seen` / `lead.markSeen`, `engine_kv` `owner_seen_seq`), so the phone
 * and the desk agree on where "you left here" is. It moves only when the owner
 * presses "I'm caught up" on the since screen: never on a glance, never by
 * navigation.
 *
 * Separate from the live channel's applied-seq (`lib/live.ts`): that tracks
 * what the cache consumed, this tracks what the person read.
 *
 * Until this version the marker lived in this browser's localStorage, per
 * project. `planMigration` brings an old marker across once and the key is
 * then deleted.
 */

// ---------------------------------------------------------------------------
// the old, per-device marker
// ---------------------------------------------------------------------------

/** The localStorage key the old per-device marker used: one per project. */
const LEGACY_PREFIX = "mfw:v2:history:seen:";
export const legacySeenKey = (project: string): string =>
	LEGACY_PREFIX + project;

/** The slice of `Storage` the migration touches, so a test can supply it. */
export interface SeenStorage {
	getItem(key: string): string | null;
	removeItem(key: string): void;
}

/** The old marker, or null when there is none or it is not a whole number of 0 or more. */
export function readLegacySeen(
	storage: SeenStorage,
	project: string,
): number | null {
	let raw: string | null;
	try {
		raw = storage.getItem(legacySeenKey(project));
	} catch {
		return null;
	}
	if (raw === null) return null;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : 0;
}

export function dropLegacySeen(storage: SeenStorage, project: string): void {
	try {
		storage.removeItem(legacySeenKey(project));
	} catch {
		// A browser that will not let us delete it will not let us read it either.
	}
}

export type MigrationPlan =
	| { action: "none" }
	| { action: "drop" }
	| { action: "import"; seq: number };

/**
 * What to do with an old per-device marker, given what the server says:
 *  - no old marker: nothing;
 *  - the server already has a cursor: it wins, the old key is dropped unread;
 *  - otherwise the marker is imported, held to the server's newest event (a
 *    marker from before the database was reset must not point past the log);
 *    an empty result is just dropped.
 */
export function planMigration(
	server: Pick<Seen, "seq" | "latestSeq">,
	legacy: number | null,
): MigrationPlan {
	if (legacy === null) return { action: "none" };
	if (server.seq > 0) return { action: "drop" };
	const seq = Math.min(legacy, server.latestSeq);
	return seq > 0 ? { action: "import", seq } : { action: "drop" };
}

/**
 * Bring an old marker across (the hook's one-time step, over its dependencies
 * so it is tested without a browser). The old key is deleted only once the
 * server has the value (or has a cursor of its own, or the marker is empty): a
 * mark that did not get through leaves it for the next load.
 */
export async function migrateLegacySeen(args: {
	storage: SeenStorage;
	project: string;
	server: Pick<Seen, "seq" | "latestSeq">;
	/** `useSeenCursor().markSeen`: whether the server took it. */
	mark: (seq: number) => Promise<MarkOutcome>;
}): Promise<"none" | "dropped" | "imported" | "kept"> {
	const { storage, project } = args;
	const plan = planMigration(args.server, readLegacySeen(storage, project));
	if (plan.action === "none") return "none";
	if (plan.action === "drop") {
		dropLegacySeen(storage, project);
		return "dropped";
	}
	if (!(await args.mark(plan.seq)).ok) return "kept";
	dropLegacySeen(storage, project);
	return "imported";
}

// ---------------------------------------------------------------------------
// the hook
// ---------------------------------------------------------------------------

/** The highest cursor this tab has written, per project and per query client. */
const MARKED_HERE = new WeakMap<object, Map<string, { current: number }>>();
function markedHere(queryClient: object, project: string): { current: number } {
	let byProject = MARKED_HERE.get(queryClient);
	if (!byProject) {
		byProject = new Map();
		MARKED_HERE.set(queryClient, byProject);
	}
	let cell = byProject.get(project);
	if (!cell) {
		cell = { current: 0 };
		byProject.set(project, cell);
	}
	return cell;
}

/** Note that this tab wrote a cursor of `seq` for `project` (the hook does it on every mark). */
export function recordMarkedHere(
	queryClient: object,
	project: string,
	seq: number,
): void {
	const cell = markedHere(queryClient, project);
	cell.current = Math.max(cell.current, seq);
}

/** Whether this tab itself wrote a cursor of `seq` or more for `project`: then a live "the cursor moved" is its own echo, not another device. */
export function wroteHere(
	queryClient: object,
	project: string,
	seq: number,
): boolean {
	return markedHere(queryClient, project).current >= seq;
}

// ---------------------------------------------------------------------------
// reading it again
// ---------------------------------------------------------------------------

/** Read a desk's cursor and what follows from it again. */
export function readSeenAgain(
	queryClient: QueryClient,
	trpc: TRPCProxy,
	project: string,
	story: boolean,
): void {
	void queryClient.invalidateQueries(trpc.lead.seen.queryFilter({ project }));
	void queryClient.invalidateQueries(trpc.lead.glance.queryFilter({ project }));
	if (story)
		void queryClient.invalidateQueries(
			trpc.lead.since.queryFilter({ project }),
		);
}

/**
 * Each time the stream comes back, read every desk's cursor, glance and story
 * once: a mark made while it was down is a signal this tab never got (signals
 * are not replayed), and would otherwise wait for the 15 s poll. Every time,
 * with nothing that can skip it: a full refetch made as the page noticed the
 * outage ran before the new stream carried the topics, so a mark could fall
 * between the two. Returns the way to stop.
 */
export function catchUpOnReconnect(
	hub: Pick<LiveHub, "onReconnected">,
	queryClient: QueryClient,
	trpc: TRPCProxy,
	projects: readonly string[],
): () => void {
	return hub.onReconnected(() => {
		for (const project of projects)
			readSeenAgain(queryClient, trpc, project, true);
	});
}

/** Whether the server took a mark; when it did not, what went wrong (for the caller's own sentence). */
export type MarkOutcome = { ok: true } | { ok: false; error: unknown };

/** How often a visible tab asks the server where the cursor is, so another device's mark shows up. */
export const SEEN_POLL_MS = 15_000;

export interface SeenCursor {
	/** The server's cursor; null until it has been read (or while the daemon cannot be reached). */
	seq: number | null;
	/** When it was written (ms); null with no cursor or before it is read. */
	at: number | null;
	/** The newest event the server has, as last read. */
	latestSeq: number | null;
	/** A mark is on its way. */
	pending: boolean;
	/** The last mark did not reach the server (the cursor stayed where it was). */
	failed: boolean;
	/** Move the cursor to `seq`. Resolves with whether the server took it (and the error when it did not); never throws. */
	markSeen: (seq: number) => Promise<MarkOutcome>;
}

/**
 * The cursor for one project: the server's word, with an optimistic move when
 * the owner marks, put back if the server did not take it, and safe offline
 * (a failed read leaves `seq` null, a failed mark leaves the cursor where it
 * was and says so).
 *
 * A visible tab re-reads the cursor every `SEEN_POLL_MS` and on focus. When it
 * has moved without this tab moving it, another device marked: the glance (the
 * "you left here" line, the counts) and the story are read again.
 */
export function useSeenCursor(project: string): SeenCursor {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const seenQuery = useQuery({
		...trpc.lead.seen.queryOptions({ project }),
		refetchInterval: SEEN_POLL_MS,
		refetchOnWindowFocus: true,
		staleTime: 5_000,
	});
	const mutation = useMutation(
		trpc.lead.markSeen.mutationOptions({
			// The failure is said in place, in the host's words, by the screen that pressed the button.
			meta: { toast: false },
		}),
	);

	// Shared by every use of the hook in this tab (the lead's side and the since screen both hold one): a mark made here is not "another device".
	const mine = markedHere(queryClient, project);
	const seq = seenQuery.data?.seq;
	useEffect(() => {
		if (seq === undefined || !cursorMoved(queryClient, project, seq)) return;
		void queryClient.invalidateQueries(
			trpc.lead.glance.queryFilter({ project }),
		);
		// The story this tab is showing is the one the owner is reading: only another device's mark rewrites it.
		if (seq !== mine.current)
			void queryClient.invalidateQueries(
				trpc.lead.since.queryFilter({ project }),
			);
	}, [seq, project, queryClient, trpc, mine]);

	const markSeen = useCallback(
		async (to: number): Promise<MarkOutcome> => {
			const seenKey = trpc.lead.seen.queryKey({ project });
			const glanceKey = trpc.lead.glance.queryKey({ project });
			const before = queryClient.getQueryData(seenKey);
			const glanceBefore = queryClient.getQueryData(glanceKey);
			const now = Date.now();
			recordMarkedHere(queryClient, project, to);
			// Optimistic: the marker moves at once. Never backwards, as on the server.
			if (!before || to >= before.seq)
				queryClient.setQueryData(seenKey, {
					seq: Math.max(to, before?.seq ?? 0),
					at: now,
					latestSeq: Math.max(before?.latestSeq ?? 0, to),
				});
			if (glanceBefore && to >= glanceBefore.cursor)
				queryClient.setQueryData(glanceKey, {
					...glanceBefore,
					cursor: Math.max(to, glanceBefore.cursor),
					cursorAt: now,
				});
			try {
				const result = await mutation.mutateAsync({ project, seq: to });
				queryClient.setQueryData(seenKey, (old: Seen | undefined) => ({
					seq: result.seq,
					at: result.at,
					latestSeq: Math.max(old?.latestSeq ?? 0, result.seq),
				}));
				movedHere(queryClient, project, result.seq);
				// The counts and the narration ("since you last looked") follow the cursor.
				void queryClient.invalidateQueries(
					trpc.lead.glance.queryFilter({ project }),
				);
				return { ok: true };
			} catch (error) {
				// Not taken: put the marker back where it was.
				mine.current = before?.seq ?? 0;
				if (before) queryClient.setQueryData(seenKey, before);
				if (glanceBefore) queryClient.setQueryData(glanceKey, glanceBefore);
				return { ok: false, error };
			}
		},
		[mutation, project, queryClient, trpc, mine],
	);

	// Once per project per page load, bring an old per-device marker across.
	const migrated = useRef<string | null>(null);
	const server = seenQuery.data;
	useEffect(() => {
		if (!server || migrated.current === project) return;
		if (typeof window === "undefined") return;
		let storage: Storage;
		try {
			storage = window.localStorage;
		} catch {
			return;
		}
		migrated.current = project;
		// Kept until the server has it: offline, it is tried again next load.
		void migrateLegacySeen({ storage, project, server, mark: markSeen }).then(
			(done) => {
				if (done === "kept") migrated.current = null;
			},
		);
	}, [server, project, markSeen]);

	return {
		seq: seenQuery.data?.seq ?? null,
		at: seenQuery.data?.at ?? null,
		latestSeq: seenQuery.data?.latestSeq ?? null,
		pending: mutation.isPending,
		failed: mutation.isError,
		markSeen,
	};
}
