import type { ChatIntent } from "@mfw/daemon/brain-runtime/chat-thread";
import { sanitizeBlock } from "@mfw/daemon/lead/quote-data";
import type { Span } from "@mfw/daemon/lead/types";
import type { RouterOutputs } from "../../lib/trpc";
import type { NoteReceipt } from "./noteActions";

/**
 * The thread's pure model: the chat entries as question-and-answer rows, what
 * is said under the owner's line, and the one time-ordered list the thread
 * draws (turns, direction asides and receipts together, so nothing the owner
 * did is drawn somewhere else).
 */

/** The server's limit on a question (`DIRECTION_MAX_CHARS`); a test keeps them equal. */
export const CHAT_CHARS = 500;

type ChatEntryView = RouterOutputs["brain"]["chatThread"]["entries"][number];
export type ChatAnswerView = Extract<ChatEntryView, { kind: "answer" }>;
export type ChatCitationView = ChatAnswerView["citations"][number];
export type DirectionView = RouterOutputs["brain"]["directions"][number];

export interface ChatRow {
	id: string;
	at: number;
	question: string;
	answer: ChatAnswerView | null;
	directionGiven: boolean;
}

/** The append-only entries as question-and-answer rows, oldest first. */
export function chatRows(
	entries: readonly ChatEntryView[] | undefined,
): ChatRow[] {
	const list = entries ?? [];
	const answers = new Map<string, ChatAnswerView>();
	const given = new Set<string>();
	for (const e of list) {
		if (e.kind === "answer") answers.set(e.questionId, e);
		if (e.kind === "direction") given.add(e.answerId);
	}
	return list.flatMap((e) => {
		if (e.kind !== "question") return [];
		const answer = answers.get(e.id) ?? null;
		return [
			{
				id: e.id,
				at: e.at,
				question: e.text,
				answer,
				directionGiven: answer ? given.has(answer.id) : false,
			},
		];
	});
}

/**
 * The small label under the owner's line once the answer is there. It says
 * what the host did with the words, so "asked" never hides that a request was
 * heard, and a request is never taken for an answer. An unknown value (a
 * newer server) says nothing rather than guess.
 */
export function intentLabel(intent: ChatIntent | string): string | null {
	switch (intent) {
		case "question":
			return "asked";
		case "both":
			return "asked, and a request";
		case "request":
			return "a request";
		default:
			return null;
	}
}

export type ThreadItem =
	| { kind: "turn"; key: string; at: number; row: ChatRow }
	| { kind: "aside"; key: string; at: number; direction: DirectionView }
	| { kind: "receipt"; key: string; at: number; receipt: NoteReceipt };

const ORDER = { turn: 0, aside: 1, receipt: 2 } as const;

/** Turns, direction asides and receipts in one list, oldest first; a tie keeps turn, aside, receipt. */
export function threadItems(
	rows: readonly ChatRow[],
	directions: readonly DirectionView[] | undefined,
	receipts: readonly NoteReceipt[],
): ThreadItem[] {
	const items: ThreadItem[] = [
		...rows.map((row) => ({
			kind: "turn" as const,
			key: `t:${row.id}`,
			at: row.at,
			row,
		})),
		...(directions ?? []).map((direction) => ({
			kind: "aside" as const,
			key: `d:${direction.id}`,
			at: direction.at,
			direction,
		})),
		...receipts.map((receipt) => ({
			kind: "receipt" as const,
			key: `r:${receipt.id}`,
			at: receipt.at,
			receipt,
		})),
	];
	return items.sort(
		(a, b) =>
			a.at - b.at ||
			ORDER[a.kind] - ORDER[b.kind] ||
			a.key.localeCompare(b.key),
	);
}

/** How many items one page of the thread holds, and how many more "Earlier" brings. */
export const PAGE = 20;

/** The last `shown` items, and how many are before them. */
export function lastItems(
	items: readonly ThreadItem[],
	shown: number,
): { visible: ThreadItem[]; earlier: number } {
	const n = Math.max(0, Math.min(items.length, shown));
	return { visible: items.slice(items.length - n), earlier: items.length - n };
}

/** Above this many drawn items the thread uses the shared virtual list. */
export const VIRTUAL_AT = 60;

/** Whether the newest exchange holds an offer the owner has neither taken nor folded: its two buttons are then the replies. */
export function offerOpen(
	rows: readonly ChatRow[],
	folded: ReadonlySet<string>,
): boolean {
	const last = rows.at(-1);
	const a = last?.answer;
	return Boolean(a?.offer) && !last?.directionGiven && !folded.has(a?.id ?? "");
}

/** The longest answer drawn; the server's are far shorter, and a longer one is clipped with an ellipsis. */
export const ANSWER_CHARS = 1600;

/** One answer as the claim machinery draws it: the text from the sanitizer, the class from the answer's source and nothing else. */
export function answerSpans(a: ChatAnswerView): Span[] {
	const text = sanitizeBlock(a.text, ANSWER_CHARS);
	return text
		? [{ text, claim: a.source === "brain" ? "inference" : null }]
		: [];
}
