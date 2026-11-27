import { stripInvisible } from "../lead/quote-data.ts";

/**
 * What the lead's model reads is clipped where it is read: by code points
 * (never half a surrogate pair), with a mark that says something was cut. One
 * card with a megabyte for a title must not push every other card out of a
 * read.
 *
 * Nothing else is done to it. A turn that ACTS on a card can write it back
 * (`update_task`), so what it reads is the card as it was written, byte for
 * byte up to the cap: a rewrite here would be saved. Only the CHAT model, which
 * can write nothing and whose answer is read for phrase markers, gets more:
 * what cannot be seen is gone before the cap counts (so hidden padding cannot
 * push the visible words out of what the host compares an answer with), and
 * `markerFree` takes the markers' characters out of everything in its prompt.
 */

/**
 * Text for a CHAT turn: no bracket and no bar at all, in any width, so no words
 * someone else wrote can hold a phrase marker (`chat-spans.ts`) and the model
 * cannot repeat one. Taking only the pairs apart is not enough, because the
 * answer's sanitizer removes marks (a quote, an angle bracket) and so could
 * push two single brackets back together. Never used on what a turn acts on.
 */
export const markerFree = (text: string): string =>
	stripInvisible(text)
		.replace(/[[［﹇]/gu, "(")
		.replace(/[\]］﹈]/gu, ")")
		.replace(/[|｜]/gu, "/");

/** `markerFree` over every string and key of a read's result, as JSON would carry it. */
export function markerFreeDeep(value: unknown): unknown {
	const walk = (v: unknown): unknown => {
		if (typeof v === "string") return markerFree(v);
		if (Array.isArray(v)) return v.map(walk);
		if (v && typeof v === "object") {
			return Object.fromEntries(
				Object.entries(v).map(([k, x]) => [markerFree(k), walk(x)]),
			);
		}
		return v;
	};
	return walk(JSON.parse(JSON.stringify(value) ?? "null"));
}

/** What follows a title that was cut. */
export const TITLE_CLIP_MARK = "… [title clipped]";
const CLIP_MARK = "… [clipped]";

/** The most code points of each kind of field. */
export const CLIP = {
	title: 200,
	/** A label, a model or harness name, a status: a word or a short line. */
	label: 80,
	/** An id, a path or a glob. */
	path: 300,
	/** A reason, a hold, a decision's rationale. */
	reason: 1_000,
	/** A card's body or spec. */
	body: 20_000,
} as const;
/** The most entries of one list field (owns, dependencies, labels, checks). */
export const CLIP_ITEMS = 100;

/** `text` cut to `max` code points, with `mark` after it when anything was cut; otherwise `text` itself. */
export function clipText(
	text: string,
	max: number,
	mark: string = CLIP_MARK,
): string {
	// Fewer UTF-16 units than the cap can only be fewer code points.
	if (text.length <= max) return text;
	// Only as much as the cap can hold is split into code points, however long the text is.
	const points = Array.from(text.slice(0, max * 2 + 2));
	if (points.length <= max && text.length <= max * 2 + 2) return text;
	return `${points.slice(0, max).join("")}${mark}`;
}

export const clipTitle = (text: string): string =>
	clipText(text, CLIP.title, TITLE_CLIP_MARK);

/** The last entry of a list that was cut: how many were left off. */
const moreEntry = (hidden: number): string => `… ${hidden} more`;

/**
 * The marks above, as a write is searched for them: a value carrying one is a
 * shortened read on its way back, and is never saved (`shortened.ts`).
 */
export const HOST_CLIP_MARKS: readonly RegExp[] = [
	/…\s*\[(?:title )?clipped\]/u,
	/^\s*…\s*\d+ more\s*$/u,
];

/** A list with each entry clipped, and its own count of what was left off. */
export function clipList(
	list: readonly string[],
	max: number = CLIP.path,
): string[] {
	const out = list.slice(0, CLIP_ITEMS).map((s) => clipText(s, max));
	if (list.length > CLIP_ITEMS) out.push(moreEntry(list.length - CLIP_ITEMS));
	return out;
}

/** Every string in a value of unknown shape clipped to `max`, and every list to `CLIP_ITEMS`, which then says so. */
export function clipDeep<T>(value: T, max: number = CLIP.reason): T {
	if (typeof value === "string") return clipText(value, max) as T;
	if (Array.isArray(value)) {
		const out: unknown[] = value
			.slice(0, CLIP_ITEMS)
			.map((v) => clipDeep(v, max));
		if (value.length > CLIP_ITEMS)
			out.push(moreEntry(value.length - CLIP_ITEMS));
		return out as T;
	}
	if (value && typeof value === "object" && value.constructor === Object) {
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [k, clipDeep(v, max)]),
		) as T;
	}
	return value;
}

/** The clips of one read. */
export interface Clips {
	text(text: string, max: number, mark?: string): string;
	title(text: string): string;
	list(list: readonly string[], max?: number): string[];
	deep<T>(value: T, max?: number): T;
}

/** For a turn that acts, plans or drafts: the text as written, cut only for size. */
export const AS_WRITTEN: Clips = {
	text: clipText,
	title: clipTitle,
	list: clipList,
	deep: clipDeep,
};

/** For the chat model: hidden characters go first, so they use up none of a cap. */
export const FOR_CHAT: Clips = {
	text: (text, max, mark) => clipText(stripInvisible(text), max, mark),
	title: (text) => clipTitle(stripInvisible(text)),
	list: (list, max) => clipList(list.map(stripInvisible), max),
	deep: <T>(value: T, max: number = CLIP.reason): T => {
		const walk = (v: unknown): unknown => {
			if (typeof v === "string") return stripInvisible(v);
			if (Array.isArray(v)) return v.map(walk);
			if (v && typeof v === "object" && v.constructor === Object)
				return Object.fromEntries(
					Object.entries(v).map(([k, x]) => [k, walk(x)]),
				);
			return v;
		};
		return clipDeep(walk(value) as T, max);
	},
};
