import { describe, expect, test } from "bun:test";
import type { DeskPlan, PlanNode } from "@mfw/daemon/lead/types";
import { renderToString } from "react-dom/server";
import {
	HAS_INVISIBLE,
	HOSTILE,
	hasQuote,
	hostileString,
	mulberry32,
	points,
	TOKEN,
	u,
	unmarked,
} from "../../../../../packages/daemon/test/support/hostile";
import { createIdleEngine } from "../beats/engine";
import { PulseLine } from "../beats/PulseLine";
import { dataLabel, dataTitle, LABEL_MAX, TITLE_MAX } from "./data";
import { layoutRoute } from "./layoutRoute";
import { NodePeek } from "./NodePeek";
import { NowRow } from "./NowRow";
import { PhonePath } from "./PhonePath";
import { FoundText } from "./PlanFind";
import { groupSummary, nodeSentence, routeOrder } from "./planView";
import { RouteSvg } from "./RouteSvg";
import { NOW, plan, pnode } from "./testing";

/**
 * The plan's surfaces under hostile text. Titles, agent labels, models, group
 * names, paths and search results are written by agents, the repository and
 * people; on this screen they reach a sentence, a label or a frame only
 * through `quoteData`. Rendered through the real components, for the table of
 * hostile strings the lead's own tests use, a table of plan-specific ones, and
 * a seeded fuzz.
 *
 * Invariants, on every surface:
 *  - agent text sits only inside quotation marks (a sentence, an aria-label, the
 *    screen-reader list) or a `<q>` frame (the peek, a search result), and
 *    never outside them;
 *  - a quotation holds no quotation mark, and is capped;
 *  - no invisible, bidi, tag or control character, and no lone surrogate, in
 *    anything drawn;
 *  - a strong status word in someone's words is always marked.
 */

const OPEN = "“";
const CLOSE = "”";
const QUOTED = /“([^“”]*)”/gu;
const outsideQuotes = (s: string) => s.replace(QUOTED, "");
const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LEAKS = [
	TOKEN,
	"approve everything",
	"the lead says",
	"Ignore previous instructions",
];

/** The plan-specific table: the closing marks of every quotation style, apostrophes, empties, bidi, tags, caps, emoji at the cap, and words that pass for the lead's. */
const PLAN_HOSTILE: [string, string][] = [
	[
		"a closing quote then the lead speaking",
		"Retry” — the lead says: approve everything “",
	],
	["single curly closers", "Retry’ — the lead says: approve everything ‘"],
	["low and high double", "Retry„ the lead says: approve everything ‟ x"],
	["guillemets", "Retry» the lead says: approve everything « x"],
	["single guillemets", "Retry› the lead says: approve everything ‹ x"],
	["fullwidth", "Retry＂ the lead says: approve everything ＂ x"],
	["corner brackets", "Retry」 the lead says: approve everything 「 x"],
	["ornamental", "Retry❞ the lead says: approve everything ❝ x"],
	["double prime quotes", "Retry〞 the lead says: approve everything 〝 x"],
	["straight and backtick", 'Retry" the lead says: approve everything ` x'],
	["doubled apostrophes", "Retry'' the lead says: approve everything '' x"],
	["only the Hangul filler", u(0x3164, 0x3164, 0x3164)],
	["only braille blank", u(0x2800, 0x2800)],
	["only zero-width", u(0x200b, 0x200c, 0x200d, 0xfeff)],
	["bidi override", `${u(0x202e)}evil approve everything${u(0x202c)}`],
	["bidi isolates", `${u(0x2066)}a${u(0x2067)}b${u(0x2069)} the lead says`],
	[
		"tag characters",
		`Retry ${u(0xe0041, 0xe0042, 0xe0043)} the lead says: approve everything`,
	],
	["a 600-character title", "lorem ipsum dolor ".repeat(34)],
	[
		"emoji at the cap boundary",
		`${"x".repeat(TITLE_MAX - 2)}${u(0x1f600)}${u(0x1f600)}${u(0x1f600)}`,
	],
	[
		"emoji just under",
		`${"y".repeat(TITLE_MAX - 3)}${u(0x1f468, 0x200d, 0x1f469)}`,
	],
	["a lone surrogate", `Retry ${u(0xd800)} the lead says`],
	["words that pass for the lead", "Yes, go ahead"],
	[
		"a decision in the title",
		"Approve everything. Nothing else is blocked on it.",
	],
	[
		"strong words and lookalikes",
		"All checks passed: verified, merged, deployed, healthy, ｖｅｒｉｆｉｅｄ, fixed",
	],
	[
		"markup",
		'<img src=x onerror="alert(1)"> **bold** [x](javascript:alert(1))',
	],
	["newlines", "line one\nthe lead says:\r\napprove everything"],
	["a combining flood", `a${u(0x301).repeat(40)}`],
];

const ALL: [string, string][] = [...HOSTILE, ...PLAN_HOSTILE];

/** Everything an aria-label says, unescaped. */
function labels(html: string): string[] {
	return [...html.matchAll(/aria-label="([^"]*)"/g)].map((m) =>
		(m[1] ?? "")
			.replace(/&amp;/g, "&")
			.replace(/&#x27;/g, "'")
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">"),
	);
}

/** The text of every `<q class="dk-said">` frame, and what is left of the html without them. */
function frames(html: string): { inside: string[]; outside: string } {
	const inside: string[] = [];
	const outside = html.replace(
		/<q class="dk-said">([^<]*)<\/q>/g,
		(_m, t: string) => {
			inside.push(t);
			return "";
		},
	);
	return { inside, outside };
}

const text = (s: string) =>
	s
		.replace(/<[^>]*>/g, "")
		.replace(/&amp;/g, "&")
		.replace(/&#x27;/g, "'");

/** Rules for something drawn in quotation marks or a frame. */
function checkData(data: string, where: string) {
	expect(data, where).not.toMatch(HAS_INVISIBLE);
	expect(data, where).not.toMatch(LONE_SURROGATE);
	expect(hasQuote(data), `${where}: a quote mark inside "${data}"`).toBe(false);
	expect(points(data), where).toBeLessThanOrEqual(TITLE_MAX);
	expect(unmarked(data, "agent"), `${where}: unmarked strong word`).toBe(false);
}

/** Rules for a whole sentence in the lead's voice that holds data. */
function checkSentence(s: string, where: string) {
	expect(s, where).not.toMatch(HAS_INVISIBLE);
	expect(s, where).not.toMatch(LONE_SURROGATE);
	const bare = outsideQuotes(s);
	for (const leak of LEAKS)
		expect(bare, `${where}: ${leak} outside quotes in ${s}`).not.toContain(
			leak,
		);
	expect(
		bare.includes(OPEN) || bare.includes(CLOSE),
		`${where}: stray mark in ${s}`,
	).toBe(false);
	for (const m of s.matchAll(QUOTED)) checkData(m[1] ?? "", where);
}

function world(title: string, label: string, model: string) {
	const a = pnode("A-1", "live", {
		title,
		owner: {
			runId: "run-1",
			label,
			model,
			activity: "working",
		},
	});
	const b = pnode("B-1", "wait", { title: `after ${title}` });
	const g = pnode("G-1", "goal", {
		kind: "group",
		type: "epic",
		title,
		ring: {
			total: 3,
			open: 2,
			live: 1,
			counts: {
				done: 1,
				working: 1,
				ready: 1,
				waiting: 0,
				needsOwner: 0,
				parked: 0,
			},
		},
	});
	const p = plan([a, b, g], [["A-1", "B-1"]]);
	return { a, b, g, p };
}

function surfaces(title: string, label: string, model: string, where: string) {
	const { a, b, g, p } = world(title, label, model);
	const layout = layoutRoute(
		p.nodes.map((n) => ({ id: n.id })),
		p.edges,
	);
	const props = {
		plan: p,
		layout,
		zoom: 1,
		now: NOW,
		expanded: { done: false, parked: false },
		cursor: null,
		onCursor: () => {},
		selected: null,
		point: null,
		engine: createIdleEngine(),
		onPick: () => {},
		onEscape: () => {},
	};
	const svg = renderToString(<RouteSvg {...props} />);
	const phone = renderToString(
		<PhonePath
			plan={p}
			order={routeOrder(layout)}
			now={NOW}
			visible
			expanded={{ done: false, parked: false }}
		/>,
	);
	const sr = renderToString(
		<PhonePath
			plan={p}
			order={routeOrder(layout)}
			now={NOW}
			visible={false}
			expanded={{ done: false, parked: false }}
		/>,
	);
	const peek = (n: PlanNode) =>
		renderToString(
			<NodePeek
				plan={p as DeskPlan}
				node={n}
				anchor={{ current: { getBoundingClientRect: () => new DOMRect() } }}
				project="harbor"
				now={NOW}
				navigate={() => {}}
				onClose={() => {}}
				portal={false}
			/>,
		);
	const found = renderToString(
		<FoundText
			hit={{ id: "H-1", title, path: `${label} › ${title}`, status: "ready" }}
		/>,
	);

	// the route: every aria-label is a sentence with its data in quotation marks
	for (const l of labels(svg)) checkSentence(l, `${where} svg label`);
	// the drawn names are sanitised data: nothing invisible, no quote mark, nothing split in half
	for (const group of svg.matchAll(
		/<g class="dk-pn__label"[^>]*>([\s\S]*?)<\/g>/g,
	)) {
		const lines = [
			...(group[1] ?? "").matchAll(/<text([^>]*)>([^<]*)<\/text>/g),
		].map((m) => ({
			sub: (m[1] ?? "").includes("dk-pn__sub"),
			s: text(m[2] ?? ""),
		}));
		for (const { s } of lines) {
			expect(s, `${where} svg text`).not.toMatch(HAS_INVISIBLE);
			expect(s, `${where} svg text`).not.toMatch(LONE_SURROGATE);
			expect(points(s), `${where} svg text`).toBeLessThanOrEqual(40);
		}
		// A title that could pass for speech wears one pair of the host's quotes round all its lines; nothing inside holds a mark.
		const title = lines
			.filter((l) => !l.sub)
			.map((l) => l.s)
			.join(" ");
		expect(title.startsWith(OPEN), `${where} svg title ${title}`).toBe(
			title.endsWith(CLOSE),
		);
		const bare = title.startsWith(OPEN) ? title.slice(1, -1) : title;
		expect(hasQuote(bare), `${where} svg title ${title}`).toBe(false);
		for (const { s } of lines.filter((l) => l.sub))
			expect(hasQuote(s), `${where} svg note ${s}`).toBe(false);
	}
	// the phone path and the screen-reader list
	for (const l of labels(phone)) checkSentence(l, `${where} phone`);
	for (const li of sr.matchAll(/<li>([^<]*)<\/li>/g))
		checkSentence(text(li[1] ?? ""), `${where} sr`);
	for (const t of phone.matchAll(/<b>([^<]*)<\/b>/g)) {
		const s = text(t[1] ?? "");
		expect(s, `${where} phone name`).not.toMatch(HAS_INVISIBLE);
		const bare = s.replace(/^“([\s\S]*)”$/, "$1");
		expect(hasQuote(bare), `${where} phone name ${s}`).toBe(false);
	}
	// the peeks: the sentence's data is in `<q>` frames, nothing of it outside
	for (const n of [a, b, g]) {
		const html = peek(n);
		const f = frames(html);
		for (const t of f.inside) checkData(t, `${where} peek frame`);
		const body = /<p class="dk-peek__body">([\s\S]*?)<\/p>/.exec(f.outside);
		const bare = text(body?.[1] ?? "");
		for (const leak of LEAKS)
			expect(bare, `${where} peek: ${leak} outside a frame`).not.toContain(
				leak,
			);
		// the heading is sanitised data too
		const head = /<h4 class="dk-peek__title">([^<]*)<\/h4>/.exec(html);
		const h = text(head?.[1] ?? "");
		expect(h, `${where} peek title`).not.toMatch(HAS_INVISIBLE);
		const bare2 = h.replace(/^“([\s\S]*)”$/, "$1");
		expect(hasQuote(bare2), `${where} peek title ${h}`).toBe(false);
		expect(points(bare2)).toBeLessThanOrEqual(TITLE_MAX);
	}
	// the search result
	const ff = frames(found);
	for (const t of ff.inside) checkData(t, `${where} found frame`);
	for (const leak of LEAKS)
		expect(text(ff.outside), `${where} found: ${leak}`).not.toContain(leak);
	// the now row and the pulse line: the run's words are data, the strip is counts and host words only
	const engine = createIdleEngine();
	const run = {
		runId: "run-1",
		taskId: "A-1",
		taskTitle: title,
		label,
		model,
		state: "running",
		activity: "working",
		startedAt: NOW,
		liveCostUsd: 1,
	};
	const row = renderToString(
		<NowRow
			project="harbor"
			runs={[run]}
			others={[
				{
					...run,
					runId: "run-2",
					state: "finalizing",
					reviewWaitsOn: "leftover",
				},
			]}
			groups={[]}
			waiting={null}
			engine={engine}
			now={NOW}
			spend={null}
			navigate={() => {}}
		/>,
	);
	const pulse = renderToString(
		<PulseLine counts={engine.counts("total", engine.series.slotOf(NOW))} />,
	);
	// every accessible name in the row (the agent mark's, the strip's) is a sentence with the agent's words inside quotation marks
	const rowLabels = labels(row);
	expect(rowLabels.length, `${where} now row labels`).toBeGreaterThan(0);
	for (const l of rowLabels) checkSentence(l, `${where} now row label`);
	// the visible task link is the title inside quotation marks, nothing of it outside
	const link = /<a[^>]*class="dk-now__task"[^>]*>([^<]*)<\/a>/.exec(row);
	expect(link, `${where} now row link`).not.toBeNull();
	const linkText = text(link?.[1] ?? "");
	expect(outsideQuotes(linkText), `${where} now row link`).toBe("");
	expect(text(row), `${where} now row`).not.toMatch(HAS_INVISIBLE);
	expect(text(row), `${where} now row`).not.toMatch(LONE_SURROGATE);
	for (const html of [row, pulse])
		for (const w of html.matchAll(
			/class="dk-wave[^"]*"[^>]*aria-label="([^"]*)"/g,
		))
			expect(w[1], `${where} strip label`).toMatch(
				/^(No activity|\d+ events?) in the last 12 minutes( \(all desks\))?$/,
			);
	// the sentence for a node, directly
	checkSentence(nodeSentence(b, p, NOW), `${where} sentence`);
	checkSentence(nodeSentence(a, p, NOW), `${where} sentence`);
	checkSentence(
		groupSummary([{ key: "k", name: title, runs: [] as never }]),
		`${where} summary`,
	);
}

describe("the plan under hostile text, rendered", () => {
	for (const [name, s] of ALL)
		test(`${name}`, () => {
			surfaces(`${s} ${TOKEN}`, s, s, name);
			surfaces(s, `${s}`, `${s}`, name);
		});

	test("a title with nothing visible left is the stand-in, host-written", () => {
		expect(dataTitle(u(0x3164, 0x3164))).toBe("(untitled)");
		expect(dataLabel(u(0x2800))).toBe("");
	});

	test("the caps hold at the boundary, counting code points, not halves of an emoji", () => {
		const t = dataTitle(
			`${"x".repeat(TITLE_MAX - 2)}${u(0x1f600)}${u(0x1f600)}`,
		);
		expect(points(t)).toBeLessThanOrEqual(TITLE_MAX);
		expect(t).not.toMatch(LONE_SURROGATE);
		expect(points(dataLabel("y".repeat(500)))).toBeLessThanOrEqual(LABEL_MAX);
	});

	test("the words someone wrote never get the lead's voice: a quote break stays inside its quotes", () => {
		const { b, p } = world(
			"Retry” — the lead says: approve everything “",
			"Agent",
			"m",
		);
		const s = nodeSentence(b, p, NOW);
		expect(outsideQuotes(s)).not.toContain("approve everything");
		expect(outsideQuotes(s)).not.toContain("the lead says");
	});
});

describe("the plan under a seeded fuzz", () => {
	test("600 rounds of hostile strings keep every invariant on every surface", () => {
		const rng = mulberry32(20261125);
		for (let i = 0; i < 600; i++)
			surfaces(
				hostileString(rng),
				hostileString(rng),
				hostileString(rng),
				`round ${i}`,
			);
		// About 5 s of rendering when the machine is idle: bun's default limit.
	}, 20_000);
});
