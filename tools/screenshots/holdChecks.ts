/**
 * Hold to approve, driven through the browser's own input pipeline (mouse,
 * touch and keyboard events, not dispatched DOM events), on the real app.
 * Completion is a `brain.resolveDecision` request leaving the page; the seeded
 * environment note's approval is refused by the server (a 400), so the note
 * stays and the sequences run one after the other on it.
 *
 * The button must not move. Its bounding box is read at rest, while it is held,
 * with the hint shown, and while held again as the hint goes away: all four
 * must be identical, or a finger that is still down is suddenly beside it.
 */
import { HOLD_MS } from "../../apps/start/src/desk/lead/hold.ts";
import type { ChromeBrowser } from "./chrome.ts";

export interface Box {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** The largest difference on any side, in CSS pixels. */
export function boxShift(a: Box, b: Box): number {
	return Math.max(
		Math.abs(a.x - b.x),
		Math.abs(a.y - b.y),
		Math.abs(a.width - b.width),
		Math.abs(a.height - b.height),
	);
}

/** The refused approval as the browser reports it: the 400 itself and the console line about it. */
export function isExpectedRefusal(i: { kind: string; text: string }): boolean {
	return (
		(i.kind === "http" &&
			/^HTTP 400: \S+brain\.resolveDecision/.test(i.text)) ||
		(i.kind === "console" && i.text.includes("brain.resolveDecision"))
	);
}

/** Sub-pixel noise from layout rounding; anything a person could see is far above it. */
export const BOX_TOLERANCE = 0.5;

/** The row gap of a note's buttons, with room for rounding. */
const GAP_MAX = 14;

/** The other buttons and links of the note that the visible hint lies over. */
const coveredByHint = `(() => {
	const hint = document.querySelector('.dk-hold__hint').getBoundingClientRect();
	return [...document.querySelectorAll('.dk-note button, .dk-note a')]
		.filter((e) => !e.closest('.dk-hold__hint'))
		.filter((e) => {
			const r = e.getBoundingClientRect();
			return r.width > 0 && r.left < hint.right && hint.left < r.right && r.top < hint.bottom && hint.top < r.bottom;
		})
		.map((e) => e.textContent.trim());
})()`;

/** The empty height between the hold button and the first button on a later row, or null when none is below. */
const gapUnderHold = `(() => {
	const hold = document.querySelector('.dk-hold__btn').getBoundingClientRect();
	const below = [...document.querySelectorAll('.dk-note__actions button, .dk-note__actions a')]
		.map((e) => e.getBoundingClientRect())
		.filter((r) => r.height > 0 && r.top >= hold.bottom - 1)
		.map((r) => r.top - hold.bottom);
	return below.length ? Math.round(Math.min(...below)) : null;
})()`;

const FULL = HOLD_MS + 250;
const SHORT = 250;

export async function runHoldChecks(
	b: ChromeBrowser,
	log: (line: string) => void,
): Promise<void> {
	const calls = () =>
		b.eval<number>(
			`performance.getEntriesByType('resource').filter((r) => r.name.includes('brain.resolveDecision')).length`,
		);
	const box = async (): Promise<Box> => {
		const r = await b.eval<Box | null>(`(() => {
			const e = document.querySelector('.dk-hold__btn');
			if (!e) return null;
			const r = e.getBoundingClientRect();
			return { x: r.x, y: r.y, width: r.width, height: r.height };
		})()`);
		if (!r) throw new Error("HOLD-CHECK: no hold button");
		return r;
	};
	/** Bring the button into view, let the page settle, and read where it is. */
	const rest = async () => {
		await b.eval(
			`(() => { document.querySelector('.dk-hold__btn')?.scrollIntoView({ block: 'center' }); return 1; })()`,
		);
		await Bun.sleep(400);
		const at = await box();
		return {
			at,
			x: Math.round(at.x + at.width / 2),
			y: Math.round(at.y + at.height / 2),
		};
	};
	const hint = () =>
		b.eval<boolean>(
			`document.querySelector('.dk-hold__hint')?.dataset.shown === 'true'`,
		);
	const phase = () =>
		b.eval<string>(
			`document.querySelector('.dk-hold')?.dataset.phase ?? 'none'`,
		);
	const results: string[] = [];
	const fail = (line: string): never => {
		results.push(`FAIL ${line}`);
		throw new Error(`HOLD-CHECK ${line}`);
	};
	const same = (name: string, was: Box, now: Box) => {
		if (boxShift(was, now) > BOX_TOLERANCE)
			fail(
				`${name}: the button moved or changed size (${JSON.stringify(was)} -> ${JSON.stringify(now)})`,
			);
		results.push(`ok   ${name}: same box`);
	};
	const expectCalls = async (name: string, before: number, add: number) => {
		await Bun.sleep(700);
		const got = (await calls()) - before;
		if (got !== add) fail(`${name}: ${got} request(s), wanted ${add}`);
		results.push(`ok   ${name}: ${got} request(s)`);
	};

	type Press = {
		down: (x: number, y: number) => Promise<void>;
		up: (x: number, y: number) => Promise<void>;
	};
	const mouse: Press = {
		down: async (x, y) => {
			await b.mouse("mouseMoved", x, y);
			await b.mouse("mousePressed", x, y);
		},
		up: (x, y) => b.mouse("mouseReleased", x, y),
	};
	const touch: Press = {
		down: (x, y) => b.touch("touchStart", x, y),
		up: (x, y) => b.touch("touchEnd", x, y),
	};
	const enter: Press = {
		down: async () => {
			await b.eval(`document.querySelector('.dk-hold__btn').focus()`);
			await b.keyEvent("down", "Enter");
		},
		up: () => b.keyEvent("up", "Enter"),
	};

	/** A press let go after `ms`. */
	const press = async (p: Press, x: number, y: number, ms: number) => {
		await p.down(x, y);
		await Bun.sleep(ms);
		await p.up(x, y);
	};

	try {
		// 0. No room is kept for a hint that is not there: what follows the button sits right by it.
		await rest();
		const gap = await b.eval<number | null>(gapUnderHold);
		if (gap !== null && gap > GAP_MAX)
			fail(`${gap}px of empty room under the hold button`);
		results.push(
			`ok   no empty room under the button (${gap === null ? "same row" : `${gap}px`})`,
		);
		// 1. A quick tap approves nothing; a quick Enter approves nothing.
		for (const [name, p] of [
			["a quick tap", touch],
			["a quick click", mouse],
			["a quick Enter", enter],
		] as const) {
			const r = await rest();
			const n = await calls();
			await press(p, r.x, r.y, 40);
			await expectCalls(`${name} approves nothing`, n, 0);
		}

		// 2. A held press approves: the mouse, a held Enter, a held finger.
		for (const [name, p] of [
			["a mouse hold", mouse],
			["a held Enter", enter],
			["a touch hold", touch],
		] as const) {
			const r = await rest();
			const n = await calls();
			await press(p, r.x, r.y, FULL);
			await expectCalls(`${name} approves`, n, 1);
			await Bun.sleep(600);
		}

		// 3. Aborted, then retried: nothing, then one; and the button never moves.
		for (const [name, p] of [
			["mouse", mouse],
			["touch", touch],
			["keyboard", enter],
		] as const) {
			// A fresh note has no hint yet: a reload would lose the note's place, so the first
			// box is taken after the last completion, when the hold is idle again.
			const r = await rest();
			if ((await hint()) && name === "mouse")
				fail("the hint is showing before any aborted hold");
			const n = await calls();
			await p.down(r.x, r.y);
			await Bun.sleep(SHORT);
			if ((await phase()) !== "holding")
				fail(`${name}: not holding ${SHORT}ms into a press`);
			same(`${name}: while held`, r.at, await box());
			await p.up(r.x, r.y);
			await Bun.sleep(150);
			if (!(await hint())) fail(`${name}: no hint after an early release`);
			same(`${name}: with the hint shown`, r.at, await box());
			const covered = await b.eval<string[]>(coveredByHint);
			if (covered.length > 0)
				fail(`${name}: the hint lies over ${covered.join(", ")}`);
			results.push(`ok   ${name}: the hint covers no other control`);
			await expectCalls(`${name}: an aborted hold approves nothing`, n, 0);
			// The retry presses the very same point: the finger has not moved.
			await p.down(r.x, r.y);
			await Bun.sleep(SHORT);
			if (await hint()) fail(`${name}: the hint stayed while held again`);
			same(`${name}: as the hint goes away`, r.at, await box());
			await Bun.sleep(FULL - SHORT);
			await p.up(r.x, r.y);
			await expectCalls(`${name}: the retry approves`, n, 1);
			await Bun.sleep(600);
		}
		log(
			`  hold: the note says: ${JSON.stringify(await b.eval<string | null>(`document.querySelector('.dk-note__error')?.textContent ?? null`))}`,
		);
		log(
			`  hold: red toasts on screen: ${await b.eval<number>(`document.querySelectorAll('[data-tone="error"], .dk-toast[data-tone="error"]').length`)}`,
		);
		// The refusals are what keeps the note there for the next sequence: only they are expected, anything else stays a problem.
		await Bun.sleep(500);
		b.issues.push(...b.takeIssues().filter((i) => !isExpectedRefusal(i)));
	} finally {
		for (const r of results) log(`  hold: ${r}`);
	}
}
