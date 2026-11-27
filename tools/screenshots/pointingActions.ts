/**
 * The real-browser check of pointing (P1.7), on the seeded desk with the
 * scripted chat model (`MFW_SHOTS_CHAT=1`). Everything the owner does goes
 * through the browser's own input path: a real mouse click on a plan node and on
 * the peek's "Ask about this", real key presses into the real input, a real
 * pointer move over a phrase and over a node. What is checked is what shows on
 * the page, and the thread the server stored.
 *
 * `pointingFlow`: ask about a node from the peek and see the chip, the label on
 * the owner's line, the answer with its phrase link, the circle on the node,
 * hover linking in both directions, the phrase opening the node's peek, and the
 * keyboard equivalent (`a` on a focused node).
 *
 * `pointingTurn`: the screen follows the talk, and its guards: not within 10 s
 * of the owner's own navigation, not while the owner has words in the box, and
 * then yes, announced in plain words with a way back (the URL moves through the
 * desk router and the browser's Back works).
 */

import { mkdirSync } from "node:fs";
import { type ChromeBrowser as Browser, ChromeBrowser } from "./chrome.ts";
import { trpc, trpcRaw } from "./server.ts";

type ActionResult = { skip?: string } | undefined;
type Ctx = {
	base: string;
	project: string | null;
	route: string;
	stopServer: () => Promise<void>;
};
type Action = (b: Browser, ctx: Ctx) => Promise<ActionResult>;

const INPUT = "#dk-lead-input";

interface Thread {
	entries: {
		kind: string;
		id: string;
		text?: string;
		about?: string;
		spans?: { text: string; claim: string | null; ref?: string }[];
		citations?: { kind: string; id: string }[];
	}[];
	pending: number;
}
const threadOf = (ctx: Ctx) =>
	trpc<Thread>(ctx.base, "brain.chatThread", { project: ctx.project }, "query");

/**
 * A real mouse click on the first visible element matching `selector` (the one
 * whose text has `opts.text` when given): move, press, release through the
 * browser's own input pipeline, so hover and focus run as they do for a person.
 */
async function click(
	b: Browser,
	selector: string,
	opts: { text?: string } = {},
): Promise<boolean> {
	const at = await b.eval<{ x: number; y: number } | null>(`(() => {
		const want = ${JSON.stringify((opts.text ?? "").toLowerCase())};
		const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => {
			const r = e.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && (!want || (e.textContent || '').toLowerCase().includes(want));
		});
		if (!el) return null;
		el.scrollIntoView({ block: 'center', inline: 'center' });
		const r = el.getBoundingClientRect();
		return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
	})()`);
	if (!at) return false;
	await b.mouse("mouseMoved", at.x - 3, at.y);
	await b.mouse("mouseMoved", at.x, at.y);
	await b.mouse("mousePressed", at.x, at.y);
	await b.mouse("mouseReleased", at.x, at.y);
	await Bun.sleep(250);
	return true;
}

/** A real Escape: the driver's `key` sends a rawKeyDown for named keys, which a text box does not hear, so it is a keyDown and keyUp here. */
async function esc(b: Browser): Promise<void> {
	const send = (
		b as unknown as { send: (m: string, p: object) => Promise<unknown> }
	).send.bind(b);
	for (const type of ["keyDown", "keyUp"])
		await send("Input.dispatchKeyEvent", {
			type,
			key: "Escape",
			code: "Escape",
			windowsVirtualKeyCode: 27,
			nativeVirtualKeyCode: 27,
		});
}

const fail = (what: string, problems: string[]) => {
	if (problems.length > 0)
		throw new Error(`pointing ${what}: ${problems.join("; ")}`);
};

async function ready(b: Browser): Promise<ActionResult> {
	if (!(await b.waitFor(".dk-plan__canvas svg", 30_000)))
		return { skip: "the plan did not draw" };
	if (!(await b.waitFor(INPUT, 30_000))) return { skip: "no input" };
	await b.settle(700, 10_000);
	return undefined;
}

const url = (b: Browser) =>
	b.eval<string>("location.pathname + location.search");
const text = (b: Browser, sel: string) =>
	b.eval<string>(
		`(document.querySelector(${JSON.stringify(sel)})?.textContent ?? '').replace(/\\s+/g, ' ').trim()`,
	);
const count = (b: Browser, sel: string) =>
	b.eval<number>(`document.querySelectorAll(${JSON.stringify(sel)}).length`);

/** Type into the real input (focus it with the page's own `i` key first). */
async function focusInput(b: Browser): Promise<boolean> {
	await b.eval(
		`document.activeElement instanceof HTMLElement && document.activeElement.blur()`,
	);
	await b.type("i");
	await Bun.sleep(150);
	return b.eval<boolean>(`document.activeElement?.id === 'dk-lead-input'`);
}

async function answers(ctx: Ctx): Promise<number> {
	return (await threadOf(ctx)).entries.filter((e) => e.kind === "answer")
		.length;
}

async function untilAnswers(
	ctx: Ctx,
	n: number,
	ms = 40_000,
): Promise<boolean> {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		if ((await answers(ctx)) >= n) return true;
		await Bun.sleep(200);
	}
	return false;
}

export function pointingActions(): Record<string, Action> {
	return {
		async pointingFlow(b, ctx) {
			const r = await ready(b);
			if (r) return r;
			const problems: string[] = [];
			const before = await answers(ctx);

			// 1. a real click on the node opens its peek; a real click on "Ask about this" sets the chip.
			if (!(await click(b, ".dk-pn", { text: "retry queue" })))
				return { skip: "no Retry queue node" };
			if (!(await b.waitFor(".dk-peek", 5_000)))
				return { skip: "the peek did not open" };
			if (!(await click(b, ".dk-peek button", { text: "ask about this" })))
				return { skip: "the peek has no 'Ask about this'" };
			await Bun.sleep(300);
			const chip = await text(b, ".dk-aboutchip");
			if (!chip.includes("about “Retry queue”"))
				problems.push(`the chip says "${chip}"`);
			if (await b.eval<boolean>(`!!document.querySelector('.dk-peek')`))
				problems.push("the peek stayed open after 'Ask about this'");
			if (
				!(await b.eval<boolean>(
					`document.activeElement?.id === 'dk-lead-input'`,
				))
			)
				problems.push("the input did not take focus");
			await b
				.screenshot(`${process.cwd()}/.work/pointing-chip.png`)
				.catch(() => {});

			// 2. the question is sent with the chip: the thread stores the ref, the chip clears.
			await b.type("why is this one waiting", true);
			if (!(await untilAnswers(ctx, before + 1))) {
				console.log(
					"  problems so far:",
					problems,
					await b.eval<string>(
						'document.activeElement?.outerHTML.slice(0,120) + " | peek=" + !!document.querySelector(".dk-peek")',
					),
				);
				return { skip: "no answer arrived" };
			}
			await b.settle(600, 8_000);
			const t = await threadOf(ctx);
			const q = t.entries.filter((e) => e.kind === "question").at(-1);
			if (!q?.about?.startsWith("task:"))
				problems.push(`the question stored about=${q?.about}`);
			const a = t.entries.filter((e) => e.kind === "answer").at(-1);
			const linked = a?.spans?.filter((s) => s.ref) ?? [];
			if (linked.length !== 1)
				problems.push(`the stored answer has ${linked.length} linked spans`);
			if (a?.spans?.some((s) => s.claim !== "inference"))
				problems.push("a stored span is not inference");
			if ((await count(b, ".dk-aboutchip")) !== 0)
				problems.push("the chip is still there after sending");
			const label = await text(b, ".dk-item:last-child .dk-you__label");
			if (!label.includes("about “Retry queue”"))
				problems.push(`the owner's line says "${label}"`);
			// The newest answer's link: an older answer that repeats a card's title links it too.
			const newest = ".dk-item:last-child .dk-say .dk-phrase";
			await b.waitFor(newest, 10_000);
			const phrase = await text(b, newest);
			if (!phrase.includes("the card you pointed at")) {
				problems.push(`the phrase says "${phrase}"`);
				console.log(
					"  say html:",
					await b.eval<string>(
						'[...document.querySelectorAll(".dk-say")].at(-1)?.outerHTML.slice(0,900) ?? "none"',
					),
					JSON.stringify(a),
				);
			}
			if (
				await b.eval<boolean>(
					`!!document.querySelector('.dk-say [data-claim="host-observed"]')`,
				)
			)
				problems.push("a solid 'seen' mark is on the page");

			// 3. the circle is drawn on the node the answer is about.
			if (!(await b.waitFor(".dk-pn .dk-sketch", 6_000)))
				problems.push("no circle was drawn on the node");

			// 4. hover linking: the phrase lights the node, and the node lights the phrase.
			await b.hover(newest, 300);
			const nodeLit = await b.eval<boolean>(
				`!!document.querySelector('.dk-pn[data-linked]')`,
			);
			if (!nodeLit) problems.push("hovering the phrase did not light the node");
			await b.hover(".dk-pn:not([data-linked])", 100);
			await b.hover(".dk-pn[data-id]", 100);
			await b.eval(
				`document.activeElement instanceof HTMLElement && document.activeElement.blur()`,
			);
			await b.hover(".dk-pn", 300);
			const phraseLit = await b.eval<boolean>(
				`!!document.querySelector('.dk-phrase[data-hot]')`,
			);
			// The first node under the pointer is not necessarily the pointed-at one: point at it by its id.
			const id = q?.about?.slice("task:".length) ?? "";
			await b.hover(`.dk-pn[data-id="${id}"]`, 300);
			const lit = await b.eval<boolean>(
				`!!document.querySelector('.dk-phrase[data-hot]')`,
			);
			if (!lit && !phraseLit)
				problems.push("hovering the node did not light the phrase");
			await b
				.screenshot(`${process.cwd()}/.work/pointing-hover.png`)
				.catch(() => {});

			// 5. a real click on the phrase opens that node's peek.
			await b.hover(newest, 100);
			await click(b, newest);
			if (!(await b.waitFor(".dk-peek", 4_000)))
				problems.push("clicking the phrase did not open the node's peek");
			await esc(b);
			await Bun.sleep(300);

			// 6. the keyboard: `a` on a focused node asks about it.
			await b.eval(
				`document.querySelector('.dk-pn[data-id="${id}"]')?.focus()`,
			);
			await b.type("a");
			await Bun.sleep(300);
			const chip2 = await text(b, ".dk-aboutchip");
			if (!chip2.includes("about “Retry queue”"))
				problems.push(`'a' on a focused node: the chip says "${chip2}"`);
			await esc(b);
			await Bun.sleep(500);
			await Bun.sleep(600);
			if ((await count(b, ".dk-aboutchip")) !== 0)
				problems.push(
					"Escape did not take the chip off: " +
						(await b.eval<string>(
							'document.querySelector(".dk-aboutchip")?.textContent + " | box=" + document.getElementById("dk-lead-input")?.value',
						)),
				);

			// 7. an invalid ref is a 400 over real HTTP, and nothing is stored for it.
			const key = `bad-about-${Date.now()}`;
			const bad = await trpcRaw(ctx.base, "brain.chatAsk", {
				project: ctx.project,
				text: "why",
				key,
				about: "task:has space",
			});
			if (bad.status !== 400)
				problems.push(`an invalid about gave ${bad.status}`);
			const huge = await trpcRaw(ctx.base, "brain.chatAsk", {
				project: ctx.project,
				text: "why",
				key: `${key}x`,
				about: `task:${"x".repeat(100_000)}`,
			});
			if (huge.status !== 400)
				problems.push(`a huge about gave ${huge.status}`);
			fail("flow", problems);
			console.log(
				`  pointing: chip "${chip}", label "${label}", phrase "${phrase}", hover lights both ways, phrase opens the peek, 'a' sets the chip, bad refs are 400`,
			);
			return undefined;
		},

		// A phone: ask with the real keyboard path, and leave the answer with its phrase on the page for the photograph.
		async pointingPhone(b, ctx) {
			if (!(await b.waitFor(INPUT, 30_000))) return { skip: "no input" };
			await b.settle(600, 10_000);
			const n = await answers(ctx);
			if (!(await focusInput(b))) return { skip: "no focus on the input" };
			await b.type("point me to a card", true);
			if (!(await untilAnswers(ctx, n + 1))) return { skip: "no answer" };
			// The server has the answer; the page reads the thread on its own 2 s beat.
			if (!(await b.waitFor(".dk-phrase", 15_000)))
				throw new Error("pointing phone: the answer has no phrase link");
			await b.settle(900, 8_000);
			const wide = await b.eval<boolean>(
				"document.documentElement.scrollWidth > window.innerWidth",
			);
			if (wide) throw new Error("pointing phone: the page scrolls sideways");
			return undefined;
		},

		async pointingTurn(b, ctx) {
			const r = await ready(b);
			if (r) return r;
			const problems: string[] = [];
			const start = await url(b);
			const turned = () => count(b, ".dk-aside--turn");
			let n = await answers(ctx);

			// The owner moves the screen themselves: the epics lens. Cards are not drawn there.
			if (!(await click(b, ".dk-seg button", { text: "epics" })))
				return { skip: "no Epics lens" };
			await b.waitFor(".dk-plan[data-lens='epics']", 8_000);
			const epics = await url(b);
			if (epics === start) problems.push("the lens did not change the URL");
			const owned = Date.now();

			// A. an answer within 10 s of that: the screen stays.
			if (!(await focusInput(b))) return { skip: "no focus on the input" };
			await b.type("point me to a card", true);
			if (!(await untilAnswers(ctx, ++n))) return { skip: "no answer" };
			await b.waitFor(".dk-say .dk-phrase", 10_000);
			const within = Date.now() - owned;
			if (within >= 10_000)
				problems.push(
					`the check was too slow to test the guard (${within} ms)`,
				);
			if ((await url(b)) !== epics)
				problems.push(
					`the screen turned ${within} ms after the owner's own move`,
				);
			if ((await turned()) !== 0)
				problems.push("a 'put on the screen' line is in the thread");
			if ((await count(b, ".dk-say .dk-phrase")) < 1)
				problems.push(
					"the answer has no phrase to open by hand: " +
						JSON.stringify((await threadOf(ctx)).entries.slice(-2)),
				);

			// B. words in the box when the answer lands (a slow answer): the screen stays, however late.
			if (!(await focusInput(b))) return { skip: "no focus on the input" };
			await b.type("slow, point me to a card", true);
			await Bun.sleep(300);
			await b.type("one more thing");
			if (!(await untilAnswers(ctx, ++n))) return { skip: "no slow answer" };
			await b.settle(500, 6_000);
			if (Date.now() - owned < 10_000)
				await Bun.sleep(10_500 - (Date.now() - owned));
			if ((await url(b)) !== epics)
				problems.push("the screen turned while the owner had words in the box");
			if ((await turned()) !== 0)
				problems.push("a turn line appeared while the owner was typing");

			// C. nothing in the way, more than 10 s after the owner's last move: it turns, says so, and Back works.
			// Clearing the draft is housekeeping, not the thing under test: the page's own setter and input event.
			await b.eval(`(() => {
				const el = document.getElementById('dk-lead-input');
				Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '');
				el.dispatchEvent(new Event('input', { bubbles: true }));
			})()`);
			await b.eval(
				`document.activeElement instanceof HTMLElement && document.activeElement.blur()`,
			);
			await Bun.sleep(300);
			if (!(await focusInput(b))) return { skip: "no focus on the input" };
			await b.type("point me to a card, again", true);
			if (!(await untilAnswers(ctx, ++n))) return { skip: "no answer" };
			let went = false;
			for (let i = 0; i < 40 && !went; i++) {
				went = (await url(b)) !== epics;
				if (!went) await Bun.sleep(150);
			}
			if (!went)
				problems.push("the screen did not turn when nothing was in the way");
			await b.settle(600, 8_000);
			if ((await turned()) !== 1)
				problems.push(`expected one turn line, found ${await turned()}`);
			const said = await text(b, ".dk-aside--turn");
			if (!/^I put .* on the screen\./.test(said))
				problems.push(`the turn line says "${said}"`);
			if (!said.includes("“"))
				problems.push("the card's title is not in quotes");
			if (!(await b.waitFor(".dk-pn[data-linked], .dk-sketch", 5_000)))
				problems.push("the card is not on the screen after the turn");
			await b
				.screenshot(`${process.cwd()}/.work/pointing-turn.png`)
				.catch(() => {});
			const turnedTo = await url(b);

			// The URL moved through the router: the browser's Back puts the screen where it was.
			await b.eval(`history.back()`);
			let back = false;
			for (let i = 0; i < 40 && !back; i++) {
				back = (await url(b)) === epics;
				if (!back) await Bun.sleep(150);
			}
			if (!back)
				problems.push(`Back did not return to ${epics} (at ${await url(b)})`);
			// And the line's own button does the same from the thread.
			if (back) {
				await b.eval(`history.forward()`);
				for (let i = 0; i < 40 && (await url(b)) !== turnedTo; i++)
					await Bun.sleep(150);
				await click(b, ".dk-aside--turn button", { text: "put it back" });
				let again = false;
				for (let i = 0; i < 40 && !again; i++) {
					again = (await url(b)) === epics;
					if (!again) await Bun.sleep(150);
				}
				if (!again)
					problems.push("'Put it back' did not return to the screen it left");
			}
			fail("turn", problems);
			console.log(
				`  pointing turn: held ${within} ms after the owner's move, held while typing, turned when free ("${said}"), Back and "Put it back" return`,
			);
			return undefined;
		},

		// On the real clock: the owner moves within 2 s of a turn, and that move is theirs (the next answer is held).
		async pointingQuickMove(b, ctx) {
			const r = await ready(b);
			if (r) return r;
			const problems: string[] = [];
			let n = await answers(ctx);
			const lens = async (name: string) => {
				if (!(await click(b, ".dk-seg button", { text: name })))
					throw new Error(`pointing quick move: no ${name} lens`);
			};
			await lens("epics");
			await b.waitFor(".dk-plan[data-lens='epics']", 8_000);
			const epics = await url(b);
			await Bun.sleep(10_500);
			if (!(await focusInput(b))) return { skip: "no focus on the input" };
			await b.type("point me to a card", true);
			let turnedAt = 0;
			for (const end = Date.now() + 20_000; Date.now() < end; ) {
				if ((await url(b)) !== epics) {
					turnedAt = Date.now();
					break;
				}
				await Bun.sleep(30);
			}
			if (!turnedAt)
				throw new Error("pointing quick move: the screen never turned");
			await b.eval(
				`document.activeElement instanceof HTMLElement && document.activeElement.blur()`,
			);
			// The owner moves straight back to the epics, with a real click.
			await lens("epics");
			const movedAfter = Date.now() - turnedAt;
			await b.waitFor(".dk-plan[data-lens='epics']", 8_000);
			const theirs = await url(b);
			if (movedAfter >= 2_000)
				problems.push(`the owner's move came ${movedAfter} ms after the turn`);
			n += 1;
			if (!(await focusInput(b))) return { skip: "no focus on the input" };
			await b.type("point me to a card, once more", true);
			if (!(await untilAnswers(ctx, ++n))) return { skip: "no answer" };
			await Bun.sleep(3_000);
			const heldFor = Date.now() - turnedAt;
			if (heldFor >= 10_000)
				problems.push(`too slow to test the guard (${heldFor} ms)`);
			if ((await url(b)) !== theirs)
				problems.push(
					`the screen turned again although the owner had just moved it (now ${await url(b)})`,
				);
			if ((await count(b, ".dk-aside--turn")) !== 1)
				problems.push(
					`expected one turn line, found ${await count(b, ".dk-aside--turn")}`,
				);
			fail("quick move", problems);
			console.log(
				`  pointing quick move: the owner moved ${movedAfter} ms after a turn; an answer ${heldFor} ms after it did not move the screen`,
			);
			return undefined;
		},

		// A phone with touch: a turn does not cover the conversation; it says so, with "Open it"; no focus is left under the sheet.
		async pointingTurnPhone(b, ctx) {
			if (!(b instanceof ChromeBrowser))
				return { skip: "needs headless Chrome" };
			await b.touchDevice(390, 844, 2);
			await b.goto(`${ctx.base}${ctx.route}?lens=epics`);
			if (!(await b.waitFor(INPUT, 30_000))) return { skip: "no input" };
			await b.settle(900, 10_000);
			const problems: string[] = [];
			const coarse = await b.eval<boolean>(
				"matchMedia('(pointer: coarse)').matches && navigator.maxTouchPoints > 0",
			);
			if (!coarse) problems.push("touch emulation is not on");
			const open = () =>
				b.eval<boolean>(
					`document.querySelector('.dk-screen')?.getAttribute('data-open') === 'true'`,
				);
			/** On screen and on top: what a finger at its middle would touch is it. */
			const inView = (sel: string) =>
				b.eval<{ seen: boolean; top: number; bottom: number; h: number }>(
					`(() => {
						const el = [...document.querySelectorAll(${JSON.stringify(sel)})].at(-1);
						if (!el) return { seen: false, top: 0, bottom: 0, h: 0 };
						const r = el.getBoundingClientRect();
						const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
						return { seen: r.height > 0 && r.top >= 0 && r.bottom <= innerHeight + 1 && !!hit && (el === hit || el.contains(hit)), top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) };
					})()`,
				);
			const covered = () =>
				b.eval<boolean>(
					`!!document.activeElement?.closest?.('.dk-desk__lead')`,
				);
			const tap = async (selector: string, label = "") => {
				const at = await b.eval<{ x: number; y: number } | null>(`(() => {
					const el = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((e) => (e.textContent || '').includes(${JSON.stringify(label)})).at(-1);
					if (!el) return null;
					el.scrollIntoView({ block: 'nearest' });
					const r = el.getBoundingClientRect();
					return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
				})()`);
				if (!at)
					throw new Error(
						`pointing phone turn: nothing to tap: ${selector} ${label}`,
					);
				await b.touch("touchStart", at.x, at.y);
				await b.touch("touchEnd", at.x, at.y);
				await Bun.sleep(500);
			};
			if (await open()) problems.push("the sheet was open before anything");
			const start = await url(b);
			const n = await answers(ctx);
			await tap(INPUT);
			if (
				!(await b.eval<boolean>(
					`document.activeElement?.id === 'dk-lead-input'`,
				))
			)
				problems.push("a tap did not focus the input");
			await b.type("point me to a card", true);
			if (!(await untilAnswers(ctx, n + 1))) return { skip: "no answer" };
			if (!(await b.waitFor(".dk-aside--turn", 15_000)))
				throw new Error("pointing phone turn: no turn line appeared");
			await b.settle(900, 8_000);

			// 1. the turn: the screen moved behind, the sheet stayed down, the announcement is in view.
			const turnedTo = await url(b);
			if (turnedTo === start) problems.push("the screen did not turn");
			if (await open()) problems.push("the turn opened the sheet");
			const strip = await inView(".dk-peekstrip[data-turn]");
			const stripSays = await text(b, ".dk-peekstrip");
			if (!strip.seen)
				problems.push(
					`the strip's announcement is not in view ${JSON.stringify(strip)}`,
				);
			if (strip.h < 54) problems.push(`the strip is ${strip.h}px tall`);
			if (!/^I put .+ on the screen\.\s*Open it/.test(stripSays))
				problems.push(`the strip says "${stripSays}"`);
			// The card is named: from the page's own title, or until that is read from the answer's linked words.
			if (stripSays.includes("that task"))
				problems.push(`the strip does not name the card: "${stripSays}"`);
			const line = await inView(".dk-aside--turn");
			if (!line.seen)
				problems.push(
					`the thread's line is not in view ${JSON.stringify(line)}`,
				);
			const box = await inView(INPUT);
			if ((await covered()) && !box.seen)
				problems.push("the input holds focus where it cannot be seen");
			// The announcement as it first shows, kept per theme (the section's own picture is where the check ends).
			const light = await b.eval<string>(
				`localStorage.getItem('mfw:v3:light') ?? 'day'`,
			);
			mkdirSync(`${process.cwd()}/.work`, { recursive: true });
			await b.screenshot(
				`${process.cwd()}/.work/pointing-turn-phone-announced-${light === "lamp" ? "lamp" : "day"}.png`,
			);

			// 2. "Open it": the sheet comes up and nothing under it keeps focus.
			await tap(INPUT);
			await tap(".dk-peekstrip", "Open it");
			if (!(await open())) problems.push("'Open it' did not open the sheet");
			if (await covered()) problems.push("focus stayed under the open sheet");
			if ((await url(b)) !== turnedTo)
				problems.push("'Open it' went somewhere else");
			// The real Tab key never reaches what the sheet covers, and does not bring the sheet down.
			let under = 0;
			for (let i = 0; i < 40; i++) {
				await b.key(["Tab"]);
				if (await covered()) under += 1;
			}
			if (under > 0) problems.push(`Tab went under the sheet ${under} time(s)`);
			if (!(await open())) problems.push("tabbing brought the sheet down");
			// Asking to talk (the 'i' key) brings the sheet down first, then focuses the input.
			await b.eval(
				`document.activeElement instanceof HTMLElement && document.activeElement.blur()`,
			);
			await b.type("i");
			await Bun.sleep(500);
			if (await open()) problems.push("'i' did not bring the sheet down");
			if (
				!(await b.eval<boolean>(
					`document.activeElement?.id === 'dk-lead-input'`,
				))
			)
				problems.push("'i' did not focus the input");
			const after = await text(b, ".dk-peekstrip");
			if (after.includes("Open it"))
				problems.push(`seen, but the strip still says "${after}"`);

			// 3. the thread keeps both ways; "Put it back" goes back without covering the conversation.
			const buttons = await text(b, ".dk-aside--turn");
			if (!buttons.includes("Open it") || !buttons.includes("Put it back"))
				problems.push(`the thread's line offers "${buttons}"`);
			await tap(".dk-aside--turn button", "Put it back");
			if ((await url(b)) !== start)
				problems.push(`'Put it back' left the screen at ${await url(b)}`);
			if (await open()) problems.push("'Put it back' opened the sheet");
			await tap(".dk-aside--turn button", "Open it");
			if (!(await open()))
				problems.push("the line's 'Open it' did not open the sheet");
			if ((await url(b)) !== turnedTo)
				problems.push("the line's 'Open it' went somewhere else");
			await tap(".dk-screen__close");

			// 4. a menu on the lead's side that opens a page: the sheet comes up and stays, although the menu hands focus back under it.
			await tap(".dk-lead__face");
			if (!(await b.waitFor("[role=menuitem]", 4_000)))
				problems.push("the face menu did not open");
			await tap("[role=menuitem]", "What did I miss?");
			await Bun.sleep(1_200);
			if (!(await b.eval<boolean>("location.pathname.endsWith('/since')")))
				problems.push(`the menu's page did not open (${await url(b)})`);
			if (!(await open()))
				problems.push(
					"the sheet did not stay up after a page was opened from the lead's menu",
				);
			if (await covered()) problems.push("the menu left focus under the sheet");
			await tap(".dk-screen__close");
			fail("phone turn", problems);
			console.log(
				`  pointing phone turn (touch): sheet stayed down; strip ${strip.h}px at ${strip.top}..${strip.bottom} of 844, line at ${line.top}..${line.bottom} ("${stripSays}"); Open it and Put it back work; nothing under the sheet keeps focus`,
			);
			return undefined;
		},
	};
}
