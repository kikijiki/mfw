/**
 * The input's rules, apart from the component so each is tested on its own:
 * what a key does, how tall the box grows, and when a word is a key to focus it.
 */

/** The box grows to this many lines and then scrolls. */
export const MAX_ROWS = 5;

/** The lines a text takes, counting its own line breaks (wrapping is the browser's), clamped to 1..MAX_ROWS. */
export function rowsFor(text: string): number {
	return Math.max(1, Math.min(MAX_ROWS, text.split("\n").length));
}

/** The pixel height for a measured content height, never above `MAX_ROWS` lines. */
export function boxHeight(scrollHeight: number, lineHeight: number): number {
	const max = lineHeight * MAX_ROWS;
	return Math.max(lineHeight, Math.min(max, scrollHeight));
}

export interface KeyLike {
	key: string;
	shiftKey: boolean;
	ctrlKey?: boolean;
	metaKey?: boolean;
	altKey?: boolean;
	isComposing?: boolean;
	keyCode?: number;
}

/**
 * Enter sends, Shift+Enter is a new line. Enter while an input method is
 * composing confirms the conversion and sends nothing (Safari reports
 * keyCode 229 for it).
 */
export function enterSends(e: KeyLike): boolean {
	if (e.key !== "Enter" || e.shiftKey) return false;
	if (e.ctrlKey || e.metaKey || e.altKey) return false;
	if (e.isComposing || e.keyCode === 229) return false;
	return true;
}

/** A text the box may send: not blank, not past the limit. */
export function canSend(text: string, limit: number): boolean {
	return text.trim() !== "" && text.length <= limit;
}

/** What is left under the limit, shown only when the owner is close to it. */
export function charsLeft(text: string, limit: number): number | null {
	const left = limit - text.length;
	return left <= Math.floor(limit / 10) ? left : null;
}

/**
 * A fresh submit key: it makes a double click or a retry after a lost response
 * the same question. `randomUUID` exists only in a secure context, and the
 * desk is also opened over plain http on a LAN, so the fallback draws the same
 * shape from `getRandomValues`.
 */
export function newKey(): string {
	const c = globalThis.crypto;
	if (typeof c?.randomUUID === "function") return c.randomUUID();
	const bytes = new Uint8Array(16);
	c.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
