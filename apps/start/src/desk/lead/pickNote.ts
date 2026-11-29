import type { InboxItem } from "@mfw/daemon/inbox";
import {
	compareNotes,
	isSetAside,
	isWaiting,
} from "@mfw/daemon/lead/note-order";

/**
 * Which note is on the desk (LEAD-PLAN 3.5). Pure and deterministic: the same
 * items give the same answer on every device, in every order they arrive.
 *
 * One note is prominent. It is the first act item that is not held back,
 * ordered by the daemon's own `compareNotes` (the same function the narration
 * uses to name the note, so the sentence and the slip never disagree):
 * critical first, then ask-first before notify-after, then the lead's held
 * call, then an agent that is waiting on you, then the rest; oldest first.
 *
 * One kind is shown with no note to answer in its way: a long wait for the
 * Codex login, which asks for nothing and must still be seen without a click.
 *
 * Everything else is behind it, in three folds that the UI words differently:
 * the other notes ("N more can wait"), the ones the machine's act budget held
 * back ("I held back 2 smaller things"), and the ones only to read.
 */
export interface PickedNotes {
	/** The one prominent note, or null when nothing needs you. */
	note: InboxItem | null;
	/** Other act items that are not held back, in the order they would come up next. */
	folded: InboxItem[];
	/** Act items over the machine's budget, in release order. Still answerable. */
	heldBack: InboxItem[];
	/** Items to read, nothing to answer. */
	reading: InboxItem[];
	/** Notes the owner set aside: in none of the folds above, and counted nowhere. */
	aside: InboxItem[];
}

const isLongWait = (i: InboxItem) => i.kind === "login_wait";

const byRelease = (a: InboxItem, b: InboxItem) =>
	(a.heldRank ?? Number.MAX_SAFE_INTEGER) -
		(b.heldRank ?? Number.MAX_SAFE_INTEGER) || compareNotes(a, b);

export function pickNote(
	items: readonly InboxItem[],
	project?: string,
): PickedNotes {
	const listed = project ? items.filter((i) => i.project === project) : items;
	const mine = listed.filter(isWaiting);
	const act = mine.filter((i) => i.attention === "act");
	const open = act.filter((i) => !i.heldBack).sort(compareNotes);
	const reading = mine.filter((i) => i.attention === "know").sort(compareNotes);
	const wait = open[0] ? undefined : reading.find(isLongWait);
	return {
		note: open[0] ?? wait ?? null,
		folded: open.slice(1),
		heldBack: act.filter((i) => i.heldBack).sort(byRelease),
		reading: reading.filter((i) => i !== wait),
		aside: listed.filter(isSetAside).sort(compareNotes),
	};
}

export interface NoteGroup {
	project: string;
	picked: PickedNotes;
	/** Every waiting note of the desk in the order to read them: the note, the others, held back, then to read. The set-aside ones are `picked.aside`. */
	all: InboxItem[];
}

/**
 * The Notes sheet: every desk's notes, the current desk first and the rest by
 * name, a desk with nothing to show left out.
 */
export function groupNotes(
	items: readonly InboxItem[],
	current: string | null,
): NoteGroup[] {
	const projects = [...new Set(items.map((i) => i.project))].sort((a, b) =>
		a === current ? -1 : b === current ? 1 : a.localeCompare(b),
	);
	return projects
		.map((project) => {
			const picked = pickNote(items, project);
			const all = [
				...(picked.note ? [picked.note] : []),
				...picked.folded,
				...picked.heldBack,
				...picked.reading,
			];
			return { project, picked, all };
		})
		.filter((g) => g.all.length > 0 || g.picked.aside.length > 0);
}

/** "One more can wait." / "3 more can wait." */
export function foldedLine(n: number): string {
	return n === 1 ? "One more can wait." : `${n} more can wait.`;
}

/** "I held back one smaller thing. Show it" / "I held back 2 smaller things. Show them" */
export function heldBackLine(n: number): string {
	return n === 1
		? "I held back one smaller thing. Show it"
		: `I held back ${n} smaller things. Show them`;
}

/** "I have one note for you to read. Show it" / "I have 2 notes for you to read. Show them" */
export function readingLine(n: number): string {
	return n === 1
		? "I have one note for you to read. Show it"
		: `I have ${n} notes for you to read. Show them`;
}

/** "You set one note aside. Show it" / "You set 2 notes aside. Show them" */
export function asideLine(n: number): string {
	return n === 1
		? "You set one note aside. Show it"
		: `You set ${n} notes aside. Show them`;
}

/**
 * Put one note in front: the owner opened it from the Notes sheet. The note
 * that was prominent goes first among the others. An id that is no longer
 * among the notes changes nothing, so a note answered elsewhere never leaves a
 * ghost.
 */
export function promote(picked: PickedNotes, id: string | null): PickedNotes {
	if (id === null || picked.note?.id === id) return picked;
	const wanted = [
		...picked.folded,
		...picked.heldBack,
		...picked.reading,
		...picked.aside,
	].find((i) => i.id === id);
	if (!wanted) return picked;
	const rest = (list: InboxItem[]) => list.filter((i) => i.id !== id);
	return {
		note: wanted,
		folded: [...(picked.note ? [picked.note] : []), ...rest(picked.folded)],
		heldBack: rest(picked.heldBack),
		reading: rest(picked.reading),
		aside: rest(picked.aside),
	};
}
