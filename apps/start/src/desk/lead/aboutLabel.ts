import { parseAboutRef } from "@mfw/core/node-ref";
import { said } from "../plan/data";
import { answerParts, type ChatAnswerView } from "./chatRows";

/**
 * What the thread calls a thing the owner pointed at, or the lead turned the
 * screen to. The sentence is the host's; the title is DATA and appears only
 * inside quotation marks (`said`: sanitised, capped, with no quote mark of its
 * own, so no title can close its frame). With no title in the cache the host
 * names the kind of thing instead, never the id as if it were a name.
 */

const TITLE_CHARS = 40;

/** The thing's own title as the cache has it, or `null`: the cache is the caller's. */
export interface TitleSource {
	/** Cards of the plan the page has read: id → title. */
	tasks: ReadonlyMap<string, string>;
	/** Runs the page knows: id → what the run is called. */
	runs: ReadonlyMap<string, string>;
}

export const NO_TITLES: TitleSource = { tasks: new Map(), runs: new Map() };

export function titleOfRef(ref: string, from: TitleSource): string | null {
	const parsed = parseAboutRef(ref);
	if (!parsed) return null;
	if (parsed.kind === "task") return from.tasks.get(parsed.id) ?? null;
	if (parsed.kind === "run") return from.runs.get(parsed.id) ?? null;
	return null;
}

/**
 * What a turn calls its thing: the title the page has, or until the page has
 * read it, the answer's own linked words for that ref (only a link the host
 * validated against the answer's citations, as the thread draws it:
 * `answerParts`). Those words are data like a title, and are quoted like one.
 */
export function titleOfTurn(
	ref: string,
	from: TitleSource,
	answer: ChatAnswerView,
): string | null {
	return (
		titleOfRef(ref, from) ??
		answerParts(answer).find((p) => p.ref === ref)?.text ??
		null
	);
}

/** "about “Retry queue”", or "about this task" with no title in hand; `null` for anything that is not a ref the lead takes. */
export function aboutWords(ref: string, title: string | null): string | null {
	const parsed = parseAboutRef(ref);
	if (!parsed) return null;
	switch (parsed.kind) {
		case "task":
			return title ? `about ${said(title, TITLE_CHARS)}` : "about this task";
		case "run":
			return title ? `about ${said(title, TITLE_CHARS)}` : "about this run";
		case "decision":
			return `about decision ${parsed.id}`;
		case "group":
			return "about these attempts";
		case "brain":
			return "about my plan";
	}
}

/** What the lead says when it turns the screen: one plain sentence, the title in quotes. */
export function turnWords(ref: string, title: string | null): string | null {
	const parsed = parseAboutRef(ref);
	if (!parsed) return null;
	const put = (what: string) => `I put ${what} on the screen.`;
	switch (parsed.kind) {
		case "task":
			return put(title ? said(title, TITLE_CHARS) : "that task");
		case "run":
			return put(title ? said(title, TITLE_CHARS) : "that run");
		case "decision":
			return put(`decision ${parsed.id}`);
		case "group":
			return put("those attempts");
		case "brain":
			return put("my plan");
	}
}
