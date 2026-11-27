import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToString } from "react-dom/server";
import { AgentMark } from "./AgentMark";
import {
	BEAT_WINDOW_MS,
	createBeatBatcher,
	MAX_RIPPLES,
	SlotBudget,
} from "./beat";
import { blinkWhileVisible, createBlinkTimer } from "./blink";
import { Face } from "./Face";
import { AGENT_STATES, FACE_LOOK, FACE_STATES, harnessLetter } from "./faces";
import { MotionCatalog } from "./MotionCatalog";
import {
	MOTION_CHOICES,
	motionAttribute,
	parseMotionChoice,
	resolveReduced,
} from "./motionPref";
import { Halo, LandRing, Ripple } from "./Ripple";
import { Sketch, sketchPath } from "./Sketch";
import { subscribeHidden } from "./visibility";
import { Waveform } from "./Waveform";
import { waveLevels, waveSummary } from "./wave";

const html = (node: React.ReactElement) => renderToString(node);

/** A clock the test drives by hand. */
function fakeClock() {
	let now = 0;
	let nextId = 1;
	const timers = new Map<number, { at: number; fn: () => void }>();
	return {
		now: () => now,
		setTimeout: (fn: () => void, ms: number) => {
			const id = nextId++;
			timers.set(id, { at: now + ms, fn });
			return id;
		},
		clearTimeout: (h: unknown) => {
			timers.delete(h as number);
		},
		random: () => 0.5,
		get pending() {
			return timers.size;
		},
		advance(ms: number) {
			const end = now + ms;
			for (;;) {
				const due = [...timers.entries()]
					.filter(([, t]) => t.at <= end)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				timers.delete(due[0]);
				now = due[1].at;
				due[1].fn();
			}
			now = end;
		},
	};
}

describe("beat batching (a key animates at most once per 800 ms)", () => {
	test("the first event fires at once, a burst becomes one trailing beat", () => {
		const clock = fakeClock();
		const fired: string[] = [];
		const b = createBeatBatcher(
			(k) => fired.push(`${clock.now()}:${k}`),
			BEAT_WINDOW_MS,
			clock,
		);
		b.push("t1");
		expect(fired).toEqual(["0:t1"]);
		for (let i = 0; i < 20; i++) b.push("t1");
		expect(fired).toEqual(["0:t1"]);
		clock.advance(799);
		expect(fired).toEqual(["0:t1"]);
		clock.advance(1);
		expect(fired).toEqual(["0:t1", "800:t1"]);
		clock.advance(5000);
		expect(fired.length).toBe(2); // 21 events, 2 beats
	});
	test("never more than one beat per key inside any 800 ms window", () => {
		const clock = fakeClock();
		const at: number[] = [];
		const b = createBeatBatcher(() => at.push(clock.now()), 800, clock);
		for (let t = 0; t < 10_000; t += 37) {
			clock.advance(37);
			b.push("k");
		}
		clock.advance(2000);
		for (let i = 1; i < at.length; i++)
			expect((at[i] ?? 0) - (at[i - 1] ?? 0)).toBeGreaterThanOrEqual(800);
		expect(at.length).toBeLessThanOrEqual(Math.ceil(12_000 / 800) + 1);
	});
	test("keys are independent", () => {
		const clock = fakeClock();
		const fired: string[] = [];
		const b = createBeatBatcher((k) => fired.push(k), 800, clock);
		b.push("a");
		b.push("b");
		b.push("a");
		expect(fired).toEqual(["a", "b"]);
	});
	test("a quiet key beats again at once after the window", () => {
		const clock = fakeClock();
		let n = 0;
		const b = createBeatBatcher(() => n++, 800, clock);
		b.push("a");
		clock.advance(900);
		b.push("a");
		expect(n).toBe(2);
		expect(clock.pending).toBe(0);
	});
	test("a hidden tab holds beats and returns one catch-up beat per key", () => {
		const clock = fakeClock();
		const fired: string[] = [];
		const b = createBeatBatcher((k) => fired.push(k), 800, clock);
		b.pause();
		for (let i = 0; i < 50; i++) {
			b.push("a");
			b.push("b");
		}
		clock.advance(60_000);
		expect(fired).toEqual([]);
		b.resume();
		expect(fired.sort()).toEqual(["a", "b"]);
	});
	test("dispose leaves no timer", () => {
		const clock = fakeClock();
		const b = createBeatBatcher(() => {}, 800, clock);
		b.push("a");
		b.push("a");
		expect(clock.pending).toBe(1);
		b.dispose();
		expect(clock.pending).toBe(0);
	});
	test("at most six ripples play at once", () => {
		const budget = new SlotBudget();
		const got = Array.from({ length: 10 }, () => budget.acquire());
		expect(got.filter(Boolean).length).toBe(MAX_RIPPLES);
		budget.release();
		expect(budget.acquire()).toBe(true);
		expect(budget.acquire()).toBe(false);
	});
});

describe("the blink timer", () => {
	test("blinks every 3 to 7 s for 130 ms", () => {
		const clock = fakeClock();
		const log: string[] = [];
		const t = createBlinkTimer(
			(c) => log.push(`${clock.now()}:${c ? "close" : "open"}`),
			clock,
		);
		t.start();
		clock.advance(5000); // random 0.5 => 5000 ms gap
		expect(log).toEqual(["5000:close"]);
		clock.advance(130);
		expect(log).toEqual(["5000:close", "5130:open"]);
	});
	test("stops when the tab is hidden and leaves no timer, and resumes on return", () => {
		const clock = fakeClock();
		let hidden = false;
		const listeners = new Set<(h: boolean) => void>();
		const closed: boolean[] = [];
		const off = blinkWhileVisible((c) => closed.push(c), {
			subscribe: (l) => {
				listeners.add(l);
				return () => listeners.delete(l);
			},
			isHidden: () => hidden,
			clock,
		});
		expect(clock.pending).toBe(1);
		clock.advance(5000);
		expect(closed).toEqual([true]);
		hidden = true;
		for (const l of listeners) l(true);
		expect(clock.pending).toBe(0);
		expect(closed.at(-1)).toBe(false); // never left with closed eyes
		const before = closed.length;
		clock.advance(60_000);
		expect(closed.length).toBe(before);
		hidden = false;
		for (const l of listeners) l(false);
		expect(clock.pending).toBe(1);
		off();
		expect(clock.pending).toBe(0);
		expect(listeners.size).toBe(0);
	});
	test("a page that starts hidden never starts the timer", () => {
		const clock = fakeClock();
		const off = blinkWhileVisible(() => {}, {
			subscribe: () => () => {},
			isHidden: () => true,
			clock,
		});
		expect(clock.pending).toBe(0);
		off();
	});
});

describe("the visibility pause (document.hidden -> data-hidden)", () => {
	const g = globalThis as unknown as { document?: unknown };
	const saved = g.document;
	afterEach(() => {
		g.document = saved;
	});
	test("paints data-hidden on <html>, notifies, and removes everything with the last subscriber", () => {
		const attrs = new Set<string>();
		const handlers: (() => void)[] = [];
		const doc = {
			hidden: false,
			documentElement: {
				setAttribute: (k: string) => attrs.add(k),
				removeAttribute: (k: string) => attrs.delete(k),
			},
			addEventListener: (_: string, h: () => void) => handlers.push(h),
			removeEventListener: (_: string, h: () => void) => {
				handlers.splice(handlers.indexOf(h), 1);
			},
		};
		g.document = doc;
		const seen: boolean[] = [];
		const off = subscribeHidden((h) => seen.push(h));
		expect(handlers.length).toBe(1);
		doc.hidden = true;
		for (const h of handlers) h();
		expect(attrs.has("data-hidden")).toBe(true);
		doc.hidden = false;
		for (const h of handlers) h();
		expect(attrs.has("data-hidden")).toBe(false);
		expect(seen).toEqual([true, false]);
		off();
		expect(handlers.length).toBe(0);
	});
});

describe("the reduced-motion preference", () => {
	test("an explicit choice beats the OS; System follows it", () => {
		expect(resolveReduced("system", true)).toBe(true);
		expect(resolveReduced("system", false)).toBe(false);
		expect(resolveReduced("reduce", false)).toBe(true);
		expect(resolveReduced("full", true)).toBe(false);
	});
	test("only the three choices parse; System leaves <html> bare", () => {
		for (const c of MOTION_CHOICES) expect(parseMotionChoice(c)).toBe(c);
		for (const bad of ["calm", "", null, undefined, 1])
			expect(parseMotionChoice(bad)).toBeNull();
		expect(motionAttribute("system")).toBeNull();
		expect(motionAttribute("reduce")).toBe("reduce");
		expect(motionAttribute("full")).toBe("full");
	});
});

describe("the CSS removes animation under reduced motion", () => {
	const css = readFileSync(join(import.meta.dir, "motion.css"), "utf8");
	/** Rules at the top level, without the @media and @keyframes bodies. */
	const stripped = css
		.replace(/@keyframes[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "")
		.replace(/@media[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
	const rules = [...stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
		sel: (m[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").trim(),
		body: m[2] ?? "",
	}));
	const animated = rules.filter(
		(r) =>
			/animation(-name)?:/.test(r.body) &&
			!/animation:\s*none/.test(r.body) &&
			!r.sel.includes("data-hidden") &&
			!r.sel.includes("data-stale"),
	);

	test("there are animated rules to cover", () => {
		expect(animated.length).toBeGreaterThan(8);
	});
	/** The CSS on one line, with the formatter's line breaks inside parentheses removed. */
	const flat = css
		.replace(/\s+/g, " ")
		.replace(/\( /g, "(")
		.replace(/ \)/g, ")")
		.replace(/, \./g, ",.");
	const OS_HEAD =
		'@media (prefers-reduced-motion: reduce) { :root:not([data-motion="full"]) :is(';
	test("every animated selector is reached by the reduced-motion list", () => {
		const at = flat.indexOf(OS_HEAD);
		expect(at).toBeGreaterThan(-1);
		const list = flat
			.slice(at + OS_HEAD.length, flat.indexOf(")", at + OS_HEAD.length))
			.split(",")
			.map((x) => x.trim());
		for (const r of animated) {
			for (const part of r.sel.split(",")) {
				const subject = part.trim().split(/\s+/).pop() ?? "";
				const cls = subject.match(/\.dk-[a-z_-]+/)?.[0] ?? "";
				// anything inside .dk-face is reached by `.dk-face *`
				const covered =
					list.includes(cls) ||
					(list.includes(".dk-face *") && part.includes(".dk-face"));
				expect({ selector: part.trim(), covered }).toEqual({
					selector: part.trim(),
					covered: true,
				});
			}
		}
	});
	test("the OS block and the Settings block say the same thing", () => {
		const start = flat.indexOf("@media (prefers-reduced-motion: reduce) {");
		const settings = flat.indexOf(':root[data-motion="reduce"]', start);
		const norm = (x: string) =>
			x
				.replace(/:root:not\(\[data-motion="full"\]\)/g, "ROOT")
				.replace(/:root\[data-motion="reduce"\]/g, "ROOT")
				.trim();
		const osBody = norm(
			flat
				.slice(
					start + "@media (prefers-reduced-motion: reduce) {".length,
					settings,
				)
				.replace(/\}\s*$/, ""),
		);
		const settingsBody = norm(flat.slice(settings));
		expect(osBody).toBe(settingsBody);
	});
	test("the hidden tab and the stale desk pause the loops", () => {
		expect(css).toMatch(
			/:root\[data-hidden\] \.dk-mo \*[\s\S]*?animation-play-state: paused/,
		);
		expect(css).toMatch(
			/\[data-stale\] \.dk-mo \*[\s\S]*?animation-play-state: paused/,
		);
	});
	test("the Settings override Full wins over the OS", () => {
		expect(css).toContain(':root:not([data-motion="full"])');
	});
});

describe("the face", () => {
	test("every state renders its own markup: a SSR snapshot per state", () => {
		for (const s of FACE_STATES)
			expect(html(<Face state={s} />)).toMatchSnapshot(s);
		expect(html(<Face state="working" variant="room" />)).toMatchSnapshot(
			"room",
		);
	});
	test("no state is told by colour alone: every pair differs in SHAPE", () => {
		const shape = (s: (typeof FACE_STATES)[number]) =>
			html(<Face state={s} />)
				.replace(/ data-state="[^"]*"/, "")
				.replace(/ style="[^"]*"/, "")
				.replace(/ class="dk-face[^"]*"/, "");
		const seen = new Map<string, string>();
		for (const s of FACE_STATES) {
			const sig = shape(s);
			// working has the plain face, asleep/paused have closed eyes; speaking, stuck,
			// thinking, waiting, listening and offline each add an element or change geometry.
			const twin = seen.get(sig);
			if (twin !== undefined) {
				// Two states may share geometry only if the state word differs and a CSS cue does:
				// offline (hollow) and working are the only such pair, and offline is hollow in CSS.
				expect([s, twin].sort()).toEqual(["offline", "working"]);
			}
			seen.set(sig, s);
		}
		for (const s of FACE_STATES) {
			expect(FACE_LOOK[s].word.length).toBeGreaterThan(3);
			expect(FACE_LOOK[s].cue.length).toBeGreaterThan(3);
		}
	});
	test("the face is decoration unless named; the state word is the caller's", () => {
		const bare = html(<Face state="waiting" />);
		expect(bare.slice(0, bare.indexOf(">"))).toContain('aria-hidden="true"');
		const named = html(
			<Face state="waiting" label="Your lead has a question" />,
		);
		expect(named).toContain('role="img"');
		expect(named).toContain('aria-label="Your lead has a question"');
		expect(named.slice(0, named.indexOf(">"))).not.toContain("aria-hidden");
	});
	test("gaze and size are CSS-variable driven, with the state's own default", () => {
		expect(html(<Face state="working" />)).toContain("--gx:1");
		expect(html(<Face state="thinking" />)).toContain("--gy:-1");
		const o = html(
			<Face state="working" gaze={{ x: -1, y: 0.5 }} size={174} />,
		);
		expect(o).toContain("--gx:-1");
		expect(o).toContain('width="174"');
	});
	test("a ring marks waiting, three dots mark thinking", () => {
		expect(html(<Face state="waiting" />)).toContain("dk-face__ring");
		expect(html(<Face state="thinking" />)).toContain("dk-face__dots");
		expect(html(<Face state="working" />)).not.toContain("dk-face__ring");
	});
});

describe("agent marks", () => {
	test("each has the state AND the harness in its name, and a letter tab", () => {
		for (const s of AGENT_STATES) {
			const o = html(<AgentMark harness="claude" name="Claude" state={s} />);
			expect(o).toContain('role="img"');
			expect(o).toMatch(/aria-label="Claude, [a-z ]+"/);
			expect(o).toContain(">C<");
			expect(o).toMatchSnapshot(`agent-${s}`);
		}
		expect(harnessLetter("codex")).toBe("C");
		expect(harnessLetter(" gemini")).toBe("G");
		expect(harnessLetter("")).toBe("?");
	});
	test("different agents differ by letter, same state", () => {
		const a = html(<AgentMark harness="claude" />);
		const b = html(<AgentMark harness="gemini" />);
		expect(a).toContain(">C<");
		expect(b).toContain(">G<");
	});
	test("an agent's mark has no loop of its own", () => {
		expect(html(<AgentMark harness="claude" />)).toContain("data-still");
	});
});

describe("the waveform is honest", () => {
	test("no events is a flat line, with no height to animate", () => {
		expect(waveLevels([0, 0, 0, 0])).toEqual([0, 0, 0, 0]);
		const o = html(<Waveform counts={[0, 0, 0, 0]} unit="in the last hour" />);
		expect(o).toContain("data-quiet");
		expect(o).toContain("No activity in the last hour");
		expect(o).not.toContain("data-last");
		// every bar is the baseline: a level of zero, drawn one unit tall
		expect(o.match(/data-level="0"/g)?.length).toBe(4);
		expect(o.match(/transform:scaleY\(0\.05/g)?.length).toBe(4);
	});
	test("levels are a pure function of the counts: same in, same out; nothing invented", () => {
		const c = [0, 2, 8, 0, 4];
		expect(waveLevels(c)).toEqual(waveLevels(c));
		expect(waveLevels(c)).toEqual([0, 0.25, 1, 0, 0.5]);
		expect(waveLevels([1])).toEqual([0.25]); // one lone event is not a full bar
		expect(waveLevels([Number.NaN, -3, 2.9])).toEqual([0, 0, 0.5]);
		expect(waveLevels([])).toEqual([]);
	});
	test("the text equivalent names the real total", () => {
		expect(waveSummary([1, 0, 2], "today")).toBe("3 events today");
		expect(waveSummary([1], "today")).toBe("1 event today");
		expect(html(<Waveform counts={[1, 0, 2]} unit="today" />)).toContain(
			'aria-label="3 events today"',
		);
	});
});

describe("the marks on the plan", () => {
	test("a ripple draws nothing until a beat, and is hidden from assistive tech once drawn", () => {
		expect(
			html(
				<svg role="img" aria-label="plan">
					<Ripple beat={0} />
				</svg>,
			),
		).not.toContain("dk-ripple");
		// effects do not run in SSR: a mounted ripple is the client's, tested in Chrome (tools/desk-motion-check)
	});
	test("halo is a ring that is always present (the host svg hides it)", () => {
		const o = html(
			<svg role="img" aria-label="plan">
				<Halo />
			</svg>,
		);
		expect(o).toContain("dk-halo");
	});
	test("landing and sketch draw nothing before they are asked", () => {
		expect(
			html(
				<svg role="img" aria-label="plan">
					<LandRing play={0} />
				</svg>,
			),
		).not.toContain("dk-land");
		expect(
			html(
				<svg role="img" aria-label="plan">
					<Sketch play={0} />
				</svg>,
			),
		).not.toContain("dk-sketch");
	});
	test("the sketch loop is deterministic and does not quite close", () => {
		expect(sketchPath(26)).toBe(sketchPath(26));
		const pts = sketchPath(26).slice(1).split("L");
		expect(pts.length).toBe(27);
		expect(pts[0]).not.toBe(pts[pts.length - 1]);
	});
});

describe("the catalog", () => {
	test("shows every face state, every agent state and the marks", () => {
		const o = html(<MotionCatalog />);
		for (const s of FACE_STATES) expect(o).toContain(`data-face-state="${s}"`);
		expect(o).toContain('data-face-state="room"');
		for (const s of AGENT_STATES)
			expect(o).toContain(`data-agent-state="${s}"`);
		expect(o).toContain("dk-wave");
		expect(o).toContain("dk-halo");
	});
});
