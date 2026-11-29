/**
 * The divider between the lead's side and the lead's screen: how wide the
 * conversation may be, what the keys do, and how the owner's width is kept.
 * Pure, so the rules are tested without a browser; `splitDrag.ts` runs a drag,
 * `Splitter.tsx` draws the divider and `useDeskLayout.ts` holds the width.
 *
 * The width is kept per device as a FRACTION of the window, so it means the
 * same on a window of another size. What is drawn is that share clamped to
 * what fits now; clamping never rewrites what the owner chose.
 */

import { PHONE_MAX } from "./layout";

/** The narrowest conversation; leaning in is this width too (shell.css). */
export const LEAD_MIN = 300;
/** The widest conversation, as a share of the window. */
const LEAD_MAX_SHARE = 0.6;
/** The screen is never narrower than this (where the window can hold it beside 300px). */
export const SCREEN_MIN = 480;
/** What the desk's row spends beside the two panes while sitting back: 28px padding each side and the 34px gap (shell.css). */
const DESK_PAD_X = 28;
const DESK_GAP = 34;
export const DESK_CHROME_X = 2 * DESK_PAD_X + DESK_GAP;
/** The prototype's `minmax(380px, 41%)` of the padded row. */
const DEFAULT_MIN = 380;
const DEFAULT_SHARE = 0.41;
/** The arrow keys' step, and Shift's. */
const KEY_STEP = 16;
const KEY_BIG_STEP = 64;

export const LEAD_WIDTH_KEY = "mfw:desk:lead-width";

export interface SplitLimits {
	min: number;
	/** Never under `min`, also when the divider is disabled. */
	max: number;
	/** Is there room to move the divider at all? Never on a phone. */
	enabled: boolean;
}

export function splitLimits(windowWidth: number): SplitLimits {
	const room = Math.floor(
		Math.min(
			windowWidth * LEAD_MAX_SHARE,
			windowWidth - DESK_CHROME_X - SCREEN_MIN,
		),
	);
	return {
		min: LEAD_MIN,
		max: Math.max(LEAD_MIN, room),
		enabled: windowWidth > PHONE_MAX && room > LEAD_MIN,
	};
}

/** A whole number of pixels inside the limits. */
export function clampLeadWidth(
	px: number,
	{ min, max }: Pick<SplitLimits, "min" | "max">,
): number {
	if (Number.isNaN(px)) return min;
	return Math.min(max, Math.max(min, Math.round(px)));
}

/**
 * The conversation's width while the owner has set none, as one continuous
 * function of the window (no width where it jumps):
 *
 *   max(300, min(max(380, 41% of (W - 56)), W - 570))
 *
 * From about 950px up it is the prototype's `minmax(380px, 41%)`. Below that,
 * the 380px gives way pixel for pixel so the screen keeps 480px (W - 90px of
 * desk - 480), down to the conversation's own 300px at 870 and narrower.
 * `shell.css` writes the same expression, so the first paint needs no script.
 */
export function defaultLeadWidth(windowWidth: number): number {
	const wanted = Math.round(
		Math.max(DEFAULT_MIN, DEFAULT_SHARE * (windowWidth - 2 * DESK_PAD_X)),
	);
	const room = windowWidth - DESK_CHROME_X - SCREEN_MIN;
	return Math.round(Math.max(LEAD_MIN, Math.min(wanted, room)));
}

/** The conversation's width while sitting back: the saved share of this window, or the default. */
export function leadWidth(
	fraction: number | null,
	windowWidth: number,
): number {
	return fraction === null
		? defaultLeadWidth(windowWidth)
		: clampLeadWidth(fraction * windowWidth, splitLimits(windowWidth));
}

export function fractionOf(px: number, windowWidth: number): number {
	return px / windowWidth;
}

export interface SplitKeyEvent {
	key: string;
	shiftKey: boolean;
	altKey: boolean;
	ctrlKey: boolean;
	metaKey: boolean;
}

export type SplitMove = { kind: "width"; px: number } | { kind: "reset" };

/** What a key does on the focused divider; `null`: not the divider's key (Alt+arrows stay history's). */
export function splitKey(
	event: SplitKeyEvent,
	current: number,
	limits: Pick<SplitLimits, "min" | "max">,
): SplitMove | null {
	if (event.altKey || event.ctrlKey || event.metaKey) return null;
	const step = event.shiftKey ? KEY_BIG_STEP : KEY_STEP;
	const to = (px: number): SplitMove => ({
		kind: "width",
		px: clampLeadWidth(px, limits),
	});
	switch (event.key) {
		case "ArrowLeft":
			return to(current - step);
		case "ArrowRight":
			return to(current + step);
		case "Home":
			return to(limits.min);
		case "End":
			return to(limits.max);
		case "Enter":
			return { kind: "reset" };
		default:
			return null;
	}
}

/** Storage can throw (private window, blocked site data); a width is never worth a crash. */
export interface SplitStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

/** Only a plain decimal share between 0 and 1; anything else in storage is nothing saved. */
export function parseLeadFraction(raw: unknown): number | null {
	if (typeof raw !== "string" || !/^0?\.\d{1,20}$/.test(raw)) return null;
	const n = Number(raw);
	return n > 0 && n < 1 ? n : null;
}

export function readLeadFraction(storage: SplitStorage | null): number | null {
	try {
		return parseLeadFraction(storage?.getItem(LEAD_WIDTH_KEY));
	} catch {
		return null;
	}
}

export function writeLeadFraction(
	storage: SplitStorage | null,
	fraction: number,
): void {
	if (!(fraction > 0 && fraction < 1)) return;
	try {
		// Six places: under 0.01px of error on any window, so a width reads back as itself.
		storage?.setItem(LEAD_WIDTH_KEY, fraction.toFixed(6));
	} catch {
		// The width still applies to this page view.
	}
}

export function clearLeadFraction(storage: SplitStorage | null): void {
	try {
		storage?.removeItem(LEAD_WIDTH_KEY);
	} catch {
		// Nothing to forget where nothing could be kept.
	}
}
