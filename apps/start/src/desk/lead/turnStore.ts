import { useSyncExternalStore } from "react";

/**
 * Where the lead turned the screen, kept for the thread: one line each
 * ("I put “Retry queue” on the screen.") and the way back. Like the receipts,
 * this is only where they are kept: a module-level store per project, so the
 * line survives a change of screen. The sentence is the host's, written by
 * `turnWords`.
 */
export interface TurnNote {
	id: string;
	project: string;
	/** Sorts just after the answer that caused it. */
	at: number;
	text: string;
	/** Where the screen was before: the path to put it back. */
	back: string;
	/** What it turned to, so the line can offer it again. */
	to: string;
	/** Not seen on the screen yet: the phone's strip announces it. */
	fresh?: boolean;
}

const KEEP = 20;
const store = new Map<string, TurnNote[]>();
const listeners = new Set<() => void>();
const EMPTY: TurnNote[] = [];

export function addTurn(note: TurnNote): void {
	const list = [note, ...(store.get(note.project) ?? [])].slice(0, KEEP);
	store.set(note.project, list);
	for (const l of listeners) l();
}

/** The newest turn of a desk the owner has not seen on the screen. */
export function freshTurn(project: string): TurnNote | null {
	return store.get(project)?.find((t) => t.fresh) ?? null;
}

/** The owner saw the screen, or moved it themselves: nothing is news any more. */
export function seeTurns(project: string): void {
	const list = store.get(project);
	if (!list?.some((t) => t.fresh)) return;
	store.set(
		project,
		list.map((t) => (t.fresh ? { ...t, fresh: false } : t)),
	);
	for (const l of listeners) l();
}

/** Used by tests only. */
export function clearTurns(project?: string): void {
	if (project) store.delete(project);
	else store.clear();
	for (const l of listeners) l();
}

export function useTurns(project: string): TurnNote[] {
	// Turns happen only in a browser, so a server render and hydration both find none.
	const read = () => store.get(project) ?? EMPTY;
	return useSyncExternalStore(
		(cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		read,
		read,
	);
}
