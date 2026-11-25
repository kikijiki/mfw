import { useSyncExternalStore } from "react";
import type { NoteReceipt } from "./noteActions";

/**
 * Receipts: what the owner's answer to a note did, one line each ("Done. I
 * started the load test."). They are the lead's words about a host answer and
 * never repeat agent-written text; there is no Undo, because the host offers
 * no inverse for these answers (LEAD-PLAN 3.5: only where the backend does).
 *
 * The conversation is the ONE place they are drawn (`Conversation.tsx` merges
 * them into the thread by time). This module is only where they are kept: a
 * module-level store, per project, so a receipt survives a change of screen.
 */

const KEEP = 20;
const store = new Map<string, NoteReceipt[]>();
const listeners = new Set<() => void>();
const EMPTY: NoteReceipt[] = [];

export function addReceipt(receipt: NoteReceipt): void {
	const list = [receipt, ...(store.get(receipt.project) ?? [])].slice(0, KEEP);
	store.set(receipt.project, list);
	for (const l of listeners) l();
}

/** Used by `testing.ts` only. */
export function clearReceipts(project?: string): void {
	if (project) store.delete(project);
	else store.clear();
	for (const l of listeners) l();
}

function receiptsOf(project: string): NoteReceipt[] {
	return store.get(project) ?? EMPTY;
}

export function useReceipts(project: string): NoteReceipt[] {
	return useSyncExternalStore(
		(cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		() => receiptsOf(project),
		() => EMPTY,
	);
}
