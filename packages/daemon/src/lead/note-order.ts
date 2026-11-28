import type { InboxItem } from "../inbox.ts";

/**
 * Which note comes first. One pure comparison, imported by the daemon's
 * glance (which names the note in the narration) and by the desk's `pickNote`
 * (which shows it), so the sentence and the slip can never name different
 * notes. It reads only fields of the inbox item and imports no runtime code,
 * so the browser bundle can take it.
 *
 * Order, strictest first:
 *   1. critical: mfw is stuck and cannot go on without you; then a spending
 *      pause, which keeps live runs and new work frozen;
 *   2. the decision right: ask-first before notify-after before the rest;
 *   3. who is blocked: a held decision of the lead, then an agent that is
 *      waiting on you, then everything else;
 *   4. oldest first, then by id, so the order is the same on every machine.
 */

/**
 * Whether the owner chose "Not now" on a note. Every count of what waits for the
 * owner, in the daemon and on the screen, asks this one question (or
 * `isWaiting`) and nothing else about it.
 */
export const isSetAside = (i: { deferred?: boolean | undefined }): boolean =>
	i.deferred === true;

/** Whether a listed note still counts as waiting for someone. */
export const isWaiting = (i: { deferred?: boolean | undefined }): boolean =>
	!isSetAside(i);

/** Items that block an agent until a person answers. */
const BLOCKED_KINDS: ReadonlySet<string> = new Set([
	"needs_answer",
	"approval_pending",
	"clarify",
]);

const RIGHT_RANK = { ask_first: 0, notify_after: 1, autonomous: 2 } as const;

/** What the item needs from a person, from its card, else from its attention class. */
function rightRank(i: InboxItem): number {
	const right = i.card?.right;
	if (right) return RIGHT_RANK[right];
	return i.attention === "act" ? 0 : i.attention === "know" ? 1 : 2;
}

function blockedRank(i: InboxItem): number {
	if (i.kind === "brain_decision") return 0;
	if (BLOCKED_KINDS.has(i.kind)) return 1;
	return 2;
}

/** The sort key of one item: compare element by element. */
export function noteKey(i: InboxItem): [number, number, number, number] {
	return [
		i.severity === "critical"
			? 0
			: i.kind === "budget" && i.attention === "act"
				? 1
				: 2,
		rightRank(i),
		blockedRank(i),
		i.ts,
	];
}

/** `Array.prototype.sort` comparator: the note that should be seen first sorts first. */
export function compareNotes(a: InboxItem, b: InboxItem): number {
	const ka = noteKey(a);
	const kb = noteKey(b);
	for (let n = 0; n < ka.length; n++) {
		const d = (ka[n] ?? 0) - (kb[n] ?? 0);
		if (d !== 0) return d;
	}
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
