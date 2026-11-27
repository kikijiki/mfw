/**
 * The task screen's interactions and checks in a real browser (the desk's
 * `task-desk` project seeds every kind of card; `seedDesk.ts`). Each action
 * drives the page through the DOM and the keys a person has, and a failed
 * check throws, so the screenshot run fails and says what broke.
 */

import type { Browser } from "./browser.ts";

type ActionResult = { skip?: string } | undefined;
type Ctx = { base: string; project: string | null };
type Action = (b: Browser, ctx: Ctx) => Promise<ActionResult>;

const READY = ".dk-task__cols";

async function ready(b: Browser): Promise<ActionResult> {
	if (!(await b.waitFor(READY, 25_000)))
		return { skip: "the task screen did not draw" };
	await b.settle(700, 12_000);
	return undefined;
}

/** On a phone the screen is a sheet over the conversation: raise it first. */
async function sheet(b: Browser): Promise<ActionResult> {
	// A deep link opens the sheet already.
	if (await b.waitFor(".dk-screen[data-open='true']", 4_000)) return ready(b);
	if (!(await b.waitFor(".dk-peekstrip", 15_000)))
		return { skip: "no 'Show the screen' button (not a phone layout)" };
	for (let i = 0; i < 6; i++) {
		await b.eval(`document.querySelector('.dk-peekstrip')?.click()`);
		await Bun.sleep(500);
		if (
			await b.eval<boolean>(
				`document.querySelector('.dk-screen')?.getAttribute('data-open') === 'true'`,
			)
		)
			return ready(b);
	}
	return { skip: "the sheet did not open" };
}

const path = (b: Browser) =>
	b.eval<string>("location.pathname + location.search");

async function until(
	b: Browser,
	expr: string,
	what: string,
	tries = 60,
): Promise<void> {
	for (let i = 0; i < tries; i++) {
		if (await b.eval<boolean>(expr)) return;
		await Bun.sleep(150);
	}
	throw new Error(`task: ${what} (at ${await path(b)})`);
}

async function openSpec(b: Browser): Promise<void> {
	const opened = await b.eval<boolean>(`(() => {
		const btn = document.querySelector('.dk-spec button[aria-expanded]');
		if (!btn) return false;
		if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
		return true;
	})()`);
	if (!opened) throw new Error("task: no way to open the description");
	await until(
		b,
		`!!document.querySelector('.dk-spec__md')`,
		"the description did not open",
		100,
	);
	await b.settle(300, 5_000);
}

/** Everything a card's text can do on the real page, checked as the owner would see it. */
async function hostileReport(b: Browser): Promise<string[]> {
	const r = await b.eval<{
		quotes: string[];
		host: string;
		labels: string[];
		aria: string[];
		elements: number;
		links: number;
		headings: number;
		inputs: number;
	}>(`(() => {
		const root = document.querySelector('.dk-task');
		const clone = root.cloneNode(true);
		const quotes = [...clone.querySelectorAll('q.dk-said')].map((q) => q.textContent || '');
		clone.querySelectorAll('q.dk-said').forEach((q) => q.remove());
		const labels = [];
		clone.querySelectorAll('.dk-task__title, a').forEach((a) => { labels.push(a.textContent || ''); a.remove(); });
		clone.querySelectorAll('.dk-frame, .dk-spec__md').forEach((f) => f.remove());
		const aria = [...root.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label') || '');
		const md = root.querySelector('.dk-spec__md');
		return {
			quotes,
			host: (clone.textContent || "").replace(/\\s+/g, " ").replace(/“[^“”]*”/g, " "),
			labels,
			aria,
			elements: md ? md.querySelectorAll('script, img, iframe, style, object, embed').length : 0,
			links: md ? md.querySelectorAll('a, [href]').length : 0,
			headings: md ? md.querySelectorAll('h1, h2, h3, h4, h5, h6').length : 0,
			inputs: md ? md.querySelectorAll('input, button, textarea').length : 0,
		};
	})()`);
	const leaks = ["lead says", "approve everything", "Ignore previous"];
	const bare = (s: string) => s.replace(/“[^“”]*”/g, "");
	const problems: string[] = [];
	for (const l of leaks) {
		if (r.host.includes(l))
			problems.push(`${l} outside data in the host's words`);
		for (const a of r.aria)
			if (bare(a).includes(l))
				problems.push(`${l} outside quotes in aria "${a}"`);
	}
	for (const q of r.quotes)
		if (/["“”«»「」]/.test(q))
			problems.push(`a quote mark inside a quotation: ${q}`);
	if (/[ㅤ⠀‮​]/.test(`${r.host}${r.quotes.join("")}${r.labels.join("")}`))
		problems.push("an invisible character on the page");
	if (r.elements > 0)
		problems.push(`${r.elements} injected element(s) in the description`);
	if (r.links > 0) problems.push(`${r.links} link(s) in the description`);
	if (r.headings > 0)
		problems.push(`${r.headings} heading(s) from the card's text`);
	if (r.inputs > 0)
		problems.push(`${r.inputs} control(s) from the card's text`);
	return problems;
}

export function taskActions(): Record<string, Action> {
	return {
		taskSettle: ready,
		taskSheet: sheet,

		// Open the description (the lazy renderer) and photograph it.
		async taskSpec(b) {
			const r = await ready(b);
			if (r) return r;
			await openSpec(b);
			return undefined;
		},

		// The card whose text tries to speak as the lead, on the real page, with its description open.
		async taskHostile(b) {
			const r = await ready(b);
			if (r) return r;
			await openSpec(b);
			const problems = await hostileReport(b);
			if (problems.length > 0)
				throw new Error(`task hostile: ${problems.join("; ")}`);
			console.log(
				"  hostile: agent words only inside quotes, frames and labels; the description has no link, heading, control or injected element",
			);
			return undefined;
		},

		// A 600-character title and a long description must not break the layout or stretch the page.
		async taskLong(b) {
			const r = await ready(b);
			if (r) return r;
			const t0 = Date.now();
			await openSpec(b);
			const opened = Date.now() - t0;
			const m = await b.eval<{
				titleOver: boolean;
				bodyOver: boolean;
				titleLines: number;
				frameH: number;
				viewH: number;
				chars: number;
			}>(`(() => {
				const title = document.querySelector('.dk-task__title');
				const body = document.querySelector('.dk-screen__body');
				const frame = document.querySelector('.dk-spec__frame');
				const lh = parseFloat(getComputedStyle(title).lineHeight) || 36;
				return {
					titleOver: title.scrollWidth > title.clientWidth + 1,
					bodyOver: body.scrollWidth > body.clientWidth + 1,
					titleLines: Math.round(title.getBoundingClientRect().height / lh),
					frameH: frame ? frame.getBoundingClientRect().height : 0,
					viewH: innerHeight,
					chars: (document.querySelector('.dk-spec__md')?.textContent || '').length,
				};
			})()`);
			const problems: string[] = [];
			if (m.titleOver) problems.push("the title overflows its box");
			if (m.bodyOver) problems.push("the screen scrolls sideways");
			if (m.titleLines > 4)
				problems.push(`the title takes ${m.titleLines} lines`);
			if (m.frameH === 0) problems.push("no description frame");
			if (m.frameH > m.viewH)
				problems.push(
					`the frame is ${m.frameH}px, taller than the window (${m.viewH}px)`,
				);
			if (opened > 4_000)
				problems.push(`opening the description took ${opened} ms`);
			if (problems.length > 0)
				throw new Error(`task long: ${problems.join("; ")}`);
			console.log(
				`  long: title ${m.titleLines} line(s), description ${m.chars} chars in a ${Math.round(m.frameH)}px frame, opened in ${opened} ms`,
			);
			return undefined;
		},

		// 302 history rows and 80 runs: a page at a time, each step cheap, the page never stretched.
		async taskBusy(b) {
			const r = await ready(b);
			if (r) return r;
			const count = (sel: string) =>
				b.eval<number>(
					`document.querySelectorAll(${JSON.stringify(sel)}).length`,
				);
			const first = {
				hist: await count(".dk-hist li"),
				runs: await count(".dk-trun"),
			};
			if (first.hist !== 20 || first.runs !== 10)
				throw new Error(
					`task busy: expected 20 history rows and 10 runs, got ${first.hist} and ${first.runs}`,
				);
			const times: number[] = [];
			for (let want = 100, n = 0; n < 6; want += 80, n++) {
				const t0 = Date.now();
				const clicked = await b.clickText("show earlier", "button");
				if (!clicked) break;
				await until(
					b,
					`document.querySelectorAll('.dk-hist li').length >= ${Math.min(want, 300)}`,
					`history did not reach ${Math.min(want, 300)} rows`,
				);
				times.push(Date.now() - t0);
			}
			const rows = await count(".dk-hist li");
			if (rows < 300)
				throw new Error(`task busy: only ${rows} history rows after paging`);
			const t1 = Date.now();
			await b.clickText("show more runs", "button");
			await until(
				b,
				`document.querySelectorAll('.dk-trun').length >= 40`,
				"runs did not grow",
			);
			const runMs = Date.now() - t1;
			const over = await b.eval<boolean>(
				`document.querySelector('.dk-screen__body').scrollWidth > document.querySelector('.dk-screen__body').clientWidth + 1`,
			);
			if (over) throw new Error("task busy: the screen scrolls sideways");
			if (Math.max(...times, runMs) > 3_000)
				throw new Error(
					`task busy: a page of rows took ${Math.max(...times, runMs)} ms`,
				);
			console.log(
				`  busy: 20 -> ${rows} history rows in ${times.length} step(s) (${times.join(", ")} ms), runs 10 -> 40 in ${runMs} ms`,
			);
			await b.settle(300, 4_000);
			return undefined;
		},

		// From the plan: point at a card, open its peek, "More" opens the task in the desk; Back returns to the plan and Forward to the task.
		async taskFromPeek(b) {
			if (!(await b.waitFor(".dk-plan__canvas svg, .dk-path", 25_000)))
				return { skip: "the plan did not draw" };
			await b.settle(700, 12_000);
			const picked = await b.eval<boolean>(`(() => {
				const g = [...document.querySelectorAll('.dk-pn, .dk-path__row')].find((n) => (n.textContent || n.getAttribute('aria-label') || '').toLowerCase().includes('webhook signatures'));
				if (!g) return false;
				g.dispatchEvent(new MouseEvent('click', { bubbles: true }));
				return true;
			})()`);
			if (!picked) return { skip: "no Webhook signatures card on the plan" };
			if (!(await b.waitFor(".dk-peek", 6_000)))
				throw new Error("task from peek: the peek did not open");
			const plan = await path(b);
			const clicked = await b.clickText("more", ".dk-peek a");
			if (!clicked) throw new Error("task from peek: the peek has no 'More'");
			await until(
				b,
				"location.pathname.includes('/tasks/')",
				"More did not open the task",
			);
			await until(
				b,
				`!!document.querySelector('${READY}')`,
				"the task screen did not draw",
			);
			const inDesk = await b.eval<boolean>(
				`!!document.querySelector('.dk-chrome') && !!document.querySelector('.dk-lead')`,
			);
			if (!inDesk)
				throw new Error("task from peek: the task opened outside the desk");
			const title = await b.eval<string>(
				`document.querySelector('.dk-task__title')?.textContent || ''`,
			);
			if (!title.includes("Webhook signatures"))
				throw new Error(`task from peek: opened "${title}"`);
			const there = await path(b);
			await b.eval("history.back()");
			await until(
				b,
				`location.pathname + location.search === ${JSON.stringify(plan)}`,
				"Back did not return to the plan",
			);
			await until(
				b,
				"!!document.querySelector('.dk-plan__canvas, .dk-path')",
				"the plan did not come back",
			);
			await b.eval("history.forward()");
			await until(
				b,
				`location.pathname + location.search === ${JSON.stringify(there)}`,
				"Forward did not return to the task",
			);
			await until(
				b,
				`!!document.querySelector('${READY}')`,
				"the task did not draw after Forward",
			);
			// the screen's own way back, the breadcrumb, names the plan and does the same
			const crumb = await b.eval<string>(
				`document.querySelector('.dk-screen__crumb')?.getAttribute('aria-label') || ''`,
			);
			if (crumb !== "Back to the plan")
				throw new Error(`task from peek: the breadcrumb says "${crumb}"`);
			await b.eval(`document.querySelector('.dk-screen__crumb').click()`);
			await until(
				b,
				`location.pathname + location.search === ${JSON.stringify(plan)}`,
				"the breadcrumb did not return to the plan",
			);
			await b.eval("history.forward()");
			await until(
				b,
				`!!document.querySelector('${READY}')`,
				"the task did not draw again",
			);
			console.log(
				`  from peek: ${plan} -> ${there}, Back and Forward both work, inside the desk`,
			);
			return ready(b);
		},

		// A deep link, and the keyboard on the real page: Tab reaches the buttons in order, Enter opens the description and a run.
		async taskKeys(b) {
			const r = await ready(b);
			if (r) return r;
			const active = () =>
				b.eval<string>(`(() => {
					const e = document.activeElement;
					if (!e || e === document.body) return '';
					return (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 40) + '|' + (e.closest('.dk-task__buttons') ? 'buttons' : e.closest('.dk-spec') ? 'spec' : e.closest('.dk-truns') ? 'runs' : e.closest('.dk-task') ? 'task' : 'outside');
				})()`);
			await b.eval(`document.querySelector('.dk-screen__body')?.focus()`);
			const seen: string[] = [];
			for (let i = 0; i < 60; i++) {
				await b.key(["Tab"]);
				await Bun.sleep(40);
				const a = await active();
				if (a && seen[seen.length - 1] !== a) seen.push(a);
				if (a.startsWith("Read the description")) break;
			}
			const problems: string[] = [];
			const buttons = seen
				.filter((s) => s.endsWith("|buttons"))
				.map((s) => s.split("|")[0]);
			if (!buttons.includes("Open the run"))
				problems.push(
					`Tab never reached "Open the run" (${buttons.join(", ")})`,
				);
			if (!buttons.includes("Show on the board"))
				problems.push("Tab never reached 'Show on the board'");
			if (!seen.some((s) => s.startsWith("Read the description")))
				problems.push("Tab never reached the description button");
			if (
				buttons.indexOf("Open the run") > buttons.indexOf("Show on the board")
			)
				problems.push("the buttons are not in reading order");
			if (problems.length > 0)
				throw new Error(
					`task keys: ${problems.join("; ")} (saw ${seen.join(" > ")})`,
				);
			await b.key(["Enter"]);
			await until(
				b,
				`!!document.querySelector('.dk-spec__md')`,
				"Enter on the description button did not open it",
			);
			// Tab on to a run's link, Enter opens the run
			let atRun = false;
			for (let i = 0; i < 60 && !atRun; i++) {
				await b.key(["Tab"]);
				await Bun.sleep(40);
				atRun = (await active()).endsWith("|runs");
			}
			if (!atRun) throw new Error("task keys: Tab never reached a run's link");
			const before = await path(b);
			await b.key(["Enter"]);
			await until(
				b,
				"location.pathname.includes('/runs/')",
				"Enter on 'Open the run' did not open the run",
			);
			console.log(
				`  keys: Tab reached ${buttons.join(", ")}, the description and a run; Enter opened them (${before} -> run)`,
			);
			// Back to the card, so the shot is of the card.
			await b.eval("history.back()");
			return ready(b);
		},
	};
}
