import { parseAboutRef } from "@mfw/core/node-ref";
import type { ChatIntent } from "@mfw/daemon/brain-runtime/chat-thread";
import { capGuarded, neutralizeRun } from "@mfw/daemon/lead/quote-data";
import type { Span } from "@mfw/daemon/lead/types";
import type { RouterOutputs } from "../../lib/trpc";
import type { NoteReceipt } from "./noteActions";
import type { TurnNote } from "./turnStore";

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
	/** The node the owner pointed at, as the server stored it (`task:<id>`), or null. */
	about: string | null;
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
				about: parseAboutRef(e.about) ? (e.about ?? null) : null,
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
	| { kind: "turned"; key: string; at: number; turn: TurnNote }
	| { kind: "receipt"; key: string; at: number; receipt: NoteReceipt };

const ORDER = { turn: 0, turned: 1, aside: 2, receipt: 3 } as const;

/** Turns, the lead's "I put it on the screen" lines, direction asides and receipts in one list, oldest first; a tie keeps that order. */
export function threadItems(
	rows: readonly ChatRow[],
	directions: readonly DirectionView[] | undefined,
	receipts: readonly NoteReceipt[],
	turns: readonly TurnNote[] = [],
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
		...turns.map((turn) => ({
			kind: "turned" as const,
			key: `s:${turn.id}`,
			at: turn.at,
			turn,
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

/** A brain answer is one line (no break can start what looks like another voice); a records answer is a list. */
const asDrawn = (a: ChatAnswerView, text: string) =>
	a.source === "brain" ? text.replace(/\s*\n\s*/g, " ") : text;

/** The whole answer with no spans: every quote mark and hidden character gone, cut by code points without parting a claim from its mark. */
function plainAnswer(a: ChatAnswerView): string {
	return capGuarded(
		asDrawn(a, neutralizeRun(a.text))
			.replace(/\n{3,}/g, "\n\n")
			.trim(),
		ANSWER_CHARS,
	);
}

/** One answer as the claim machinery draws it: the text from the sanitizer, the class from the answer's source and nothing else. */
export function answerSpans(a: ChatAnswerView): Span[] {
	const text = plainAnswer(a);
	return text
		? [{ text, claim: a.source === "brain" ? "inference" : null }]
		: [];
}

/** A stretch of an answer: plain words, words that point at a node, or someone else's words. */
export interface AnswerPart {
	text: string;
	/** A node ref the host cited: the words open it. Absent for plain words. */
	ref?: string;
	/** Words someone else wrote (a card's title): drawn in a frame. */
	data?: true;
}

/**
 * The answer as the thread draws it: its words in order, with the data the host
 * framed and the phrases it linked. The server shapes an answer before it is
 * stored (`brain-runtime/chat-answer.ts`); this is the second line, for
 * whatever arrives. Every run is neutralised on its own (nothing invisible, no
 * bidi or tag character, no quote-like glyph) and the whole is cut by code
 * points. A link survives only when its ref is a ref the lead takes AND one of
 * a brain answer's own citations; anything else, whatever the server sent, is
 * plain words, so a forged or stale ref never becomes a button. A datum stays
 * framed with or without a link. The class of the answer is not decided here:
 * it is the answer's source (`answerSpans`), never a span's text.
 */
export function answerParts(a: ChatAnswerView): AnswerPart[] {
	const cited = new Set(
		a.citations
			.filter((c) => c.kind !== "view")
			.map((c) => `${c.kind}:${c.id}`),
	);
	const linkOf = (ref: string | undefined) =>
		a.source === "brain" && ref && cited.has(ref) && parseAboutRef(ref)
			? ref
			: null;
	const spans = a.spans ?? [];
	if (!spans.some((s) => s.data || linkOf(s.ref))) {
		const text = plainAnswer(a);
		return text ? [{ text }] : [];
	}
	const parts: AnswerPart[] = [];
	for (const [i, s] of spans.entries()) {
		// A word cut between two runs keeps its apostrophe; a frame is never part of a word, so nothing may hang against one.
		const beside = (n: Span | undefined) => (s.data || n?.data ? "" : n?.text);
		let text = asDrawn(
			a,
			neutralizeRun(s.text, beside(spans[i - 1]), beside(spans[i + 1])),
		);
		if (s.data) text = text.replace(/\n/g, " ");
		if (text === "") continue;
		const ref = linkOf(s.ref);
		const last = parts[parts.length - 1];
		if (ref || s.data)
			parts.push({
				text,
				...(ref ? { ref } : {}),
				...(s.data ? { data: true as const } : {}),
			});
		else if (last && !last.ref && !last.data) last.text += text;
		else parts.push({ text });
	}
	const first = parts[0];
	if (first && !first.ref && !first.data) first.text = first.text.trimStart();
	const end = parts[parts.length - 1];
	if (end && !end.ref && !end.data) end.text = end.text.trimEnd();
	return cutParts(parts.filter((p) => p.text !== ""));
}

/**
 * The parts cut to the answer's cap. Where to cut is decided over the whole
 * line, because a strong word and its mark can stand in two different parts.
 */
function cutParts(parts: AnswerPart[]): AnswerPart[] {
	const line = parts.map((p) => p.text).join("");
	const cut = capGuarded(line, ANSWER_CHARS);
	if (cut === line) return parts;
	// `cut` is the start of the line and an ellipsis.
	let left = cut.length - 1;
	const out: AnswerPart[] = [];
	for (const p of parts) {
		if (left <= 0) break;
		out.push({ ...p, text: p.text.slice(0, left) });
		left -= p.text.length;
	}
	const last = out[out.length - 1];
	if (last) last.text = `${last.text}…`;
	else out.push({ text: "…" });
	return out;
}
