/**
 * Every card's peek, opened in the real app, at several window sizes, with the
 * card near the top, the middle and the bottom of what scrolls it. A peek must
 * be wholly inside the window, inside the plan's pane from side to side, not
 * below the lead's screen, and every one of its links and buttons must be what
 * a click at its centre hits.
 */

import type { Browser } from "./browser.ts";

export type Size = readonly [number, number];

/** The sizes asked for: every width and every short height of a laptop. */
const WIDTHS = [1280, 1366, 1536, 1440, 1920] as const;
const HEIGHTS = [657, 720, 730, 768, 800] as const;
// 1280x800 is where a peek once reached 3px under the screen: it is in the normal run too.

/** `MFW_SHOTS_PEEK_FULL=1` sweeps every pair (25 sizes); a normal run takes each width and each height once. */
export function desktopSizes(): Size[] {
	if (process.env.MFW_SHOTS_PEEK_FULL === "1")
		return WIDTHS.flatMap((w) => HEIGHTS.map((h): Size => [w, h]));
	return [
		[1366, 657],
		[1280, 800],
		[1280, 720],
		[1536, 730],
		[1440, 768],
		[1920, 800],
	];
}

/** A card on the drawn route (and its tray), and a card in the phone's path. */
export const DESKTOP_CARDS =
	'.dk-plan__canvas .dk-pn[data-kind="card"], .dk-plan__tray .dk-path__item[data-kind="card"] button';
export const PHONE_CARDS =
	'.dk-plan__canvas .dk-path__item[data-kind="card"] button, .dk-plan__tray .dk-path__item[data-kind="card"] button';

/** The phones a peek must fit: a tall one and a small one. */
export const PHONE_SIZES: readonly Size[] = [
	[390, 844],
	[360, 640],
];

interface SweepResult {
	cards: number;
	opened: number;
	bad: string[];
	/** What each card on the screen is called (its row's sentence), to count different cards across views. */
	names: string[];
}

/** Sweep the cards on the screen as it is now. Runs in the page: hundreds of peeks. */
export function sweepHere(b: Browser, cards: string): Promise<SweepResult> {
	return b.eval<SweepResult>(`(async () => {
		const SEL = ${JSON.stringify(cards)};
		const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
		const until = async (f, ms) => { for (let t = 0; t < ms; t += 30) { const v = f(); if (v) return v; await sleep(30); } return null; };
		const total = document.querySelectorAll(SEL).length;
		const bad = [];
		const names = [...document.querySelectorAll(SEL)].map((n) => n.getAttribute('aria-label') || n.textContent || '');
		let opened = 0;
		for (let i = 0; i < total; i++) {
			for (const block of ['start', 'center', 'end']) {
				const node = document.querySelectorAll(SEL)[i];
				if (!node) continue;
				node.scrollIntoView({ block, inline: 'nearest', behavior: 'instant' });
				await sleep(60);
				node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
				const peek = await until(() => document.querySelector('.dk-peek'), 3000);
				const name = 'card ' + (node.getAttribute('data-id') || i + 1) + ' at ' + block;
				if (!peek) { bad.push(name + ': no peek opened'); continue; }
				await Promise.all(peek.getAnimations().map((a) => a.finished.catch(() => {})));
				let last = '', same = 0;
				await until(() => {
					const r = peek.getBoundingClientRect();
					const k = [r.left, r.top, r.width, r.height].map(Math.round).join();
					same = k === last ? same + 1 : 0;
					last = k;
					return same >= 3;
				}, 2000);
				opened += 1;
				const at = peek.getBoundingClientRect();
				const pane = document.querySelector('.dk-screen__body').getBoundingClientRect();
				const W = document.documentElement.clientWidth, H = document.documentElement.clientHeight;
				const out = [];
				const over = (what, by) => { if (by > 0.5) out.push(what + ' ' + Math.round(by) + 'px'); };
				over('above the window', -at.top);
				over('below the window', at.bottom - H);
				over('left of the window', -at.left);
				over('right of the window', at.right - W);
				over('left of the pane', pane.left - at.left);
				over('right of the pane', at.right - pane.right);
				// at the bottom: inside the lead's screen, not only the window
				over('below the screen', at.bottom - document.querySelector('.dk-screen').getBoundingClientRect().bottom);
				for (const c of peek.querySelectorAll('a, button')) {
					const r = c.getBoundingClientRect();
					const label = JSON.stringify((c.textContent || '').trim());
					const cut = Math.max(-r.top, r.bottom - H, -r.left, r.right - W);
					if (cut > 0.5) { out.push(label + ' outside the window by ' + Math.round(cut) + 'px'); continue; }
					const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
					if (!hit || !(hit === c || c.contains(hit))) out.push(label + ' cannot be clicked');
				}
				if (out.length) bad.push(name + ' (' + Math.round(at.height) + 'px peek): ' + out.join(', '));
				peek.querySelector('.dk-peek__close')?.click();
				await until(() => !document.querySelector('.dk-peek'), 2000);
				await sleep(60);
			}
		}
		return { cards: total, opened, bad, names };
	})()`);
}

/** The phone's rows that change the view instead of opening a peek: a fold opens in place, a group is drilled into. */
const PHONE_ROW = (kind: "fold" | "group") =>
	`.dk-plan__canvas .dk-path__item[data-kind="${kind}"] button, .dk-plan__tray .dk-path__item[data-kind="${kind}"] button`;

/**
 * Every view the phone's plan can show from here: this one, each fold opened,
 * the epics, and every epic drilled into (and the folds and epics inside it).
 * `here` is called on each, with a name for the view. Each view is a history
 * entry, so the way back is the browser's own.
 */
export async function walkPhoneViews(
	b: Browser,
	here: (view: string) => Promise<void>,
): Promise<void> {
	const count = (sel: string) =>
		b.eval<number>(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
	const settle = async () => {
		await Bun.sleep(500);
		await b.settle(500, 8_000);
	};
	const into = async (click: string, run: () => Promise<void>) => {
		const was = await b.eval<string>("location.href");
		await b.eval(click);
		await settle();
		if ((await b.eval<string>("location.href")) === was)
			throw new Error(`plan peek: a row did not change the view: ${click}`);
		await run();
		await b.eval("history.back()");
		await settle();
	};
	const walk = async (view: string): Promise<void> => {
		await here(view);
		for (const kind of ["fold", "group"] as const) {
			const sel = PHONE_ROW(kind);
			const total = await count(sel);
			for (let i = 0; i < total; i++)
				await into(
					`document.querySelectorAll(${JSON.stringify(sel)})[${i}]?.click()`,
					() =>
						kind === "group"
							? walk(`${view} > epic ${i + 1}`)
							: here(`${view} > fold ${i + 1} open`),
				);
		}
	};
	await walk("now");
	await into(
		`[...document.querySelectorAll('.dk-seg button')].find((x) => (x.textContent || '').trim() === 'Epics')?.click()`,
		() => walk("epics"),
	);
}
