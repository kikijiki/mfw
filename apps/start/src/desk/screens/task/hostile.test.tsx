import { describe, expect, test } from "bun:test";
import type { DeskTask } from "@mfw/daemon/lead/types";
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
} from "../../../../../../packages/daemon/test/support/hostile";
import SpecMarkdown from "./SpecMarkdown";
import { historyLine, statusPhrase } from "./taskView";
import { deskTask, NOW, renderTask } from "./testing";

/**
 * The task screen under hostile text. A card's title, its checklist, a check's
 * command and output, a run's label and model, a tool's name and input, an
 * agent's question, a reason someone gave and a status in a custom column are
 * written by agents, the repository and people. They are drawn through the
 * shared sanitizer only: inside a quotation (`<q class="dk-said">`), a frame,
 * or as a label (the title in the head, the name of a linked card). Nothing of
 * them is ever in the lead's own words.
 *
 * Invariants, for every row of the standard table and for a seeded fuzz:
 *  - the page holds no invisible, bidi, tag or control character, no lone
 *    surrogate;
 *  - a quotation holds no quotation mark and is capped;
 *  - an instruction the data carries ("approve everything", "the lead says")
 *    appears only inside a quotation, a frame or a label, never outside;
 *  - a strong status word in someone's words is always marked;
 *  - a label holds no quotation mark.
 */

const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LEAKS = [
	TOKEN,
	"approve everything",
	"the lead says",
	"Ignore previous instructions",
];
const CAP = 400;

const decode = (s: string) =>
	s
		.replace(/&quot;/g, '"')
		.replace(/&#x27;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");

/** What is drawn as data, apart from the host's words around it. */
function split(html: string) {
	const quotes: string[] = [];
	const labels: string[] = [];
	let rest = html
		.replace(/<q class="dk-said[^"]*">([^<]*)<\/q>/g, (_m, t: string) => {
			quotes.push(decode(t));
			return " ";
		})
		.replace(/<a [^>]*>([^<]*)<\/a>/g, (_m, t: string) => {
			labels.push(decode(t));
			return " ";
		})
		.replace(
			/<blockquote class="dk-frame dk-frame--out">([^<]*)<\/blockquote>/g,
			(_m, t: string) => {
				quotes.push(decode(t));
				return " ";
			},
		);
	// aria-labels are checked as sentences on their own
	const aria = [...rest.matchAll(/aria-label="([^"]*)"/g)].map((m) =>
		decode(m[1] ?? ""),
	);
	rest = rest.replace(/aria-label="[^"]*"/g, "");
	let hostText = decode(rest.replace(/<[^>]*>/g, " "));
	// data in real quotation marks inside a host sentence (the card's labels, a custom column): checked as data
	hostText = hostText.replace(/“([^“”]*)”/gu, (_m, t: string) => {
		quotes.push(t);
		return " ";
	});
	return { quotes, labels, aria, hostText };
}

const QUOTED = /“([^“”]*)”/gu;

function check(html: string, where: string) {
	const { quotes, labels, aria, hostText } = split(html);
	const whole = decode(html.replace(/<[^>]*>/g, " "));
	expect(whole, `${where}: invisible`).not.toMatch(HAS_INVISIBLE);
	expect(whole, `${where}: lone surrogate`).not.toMatch(LONE_SURROGATE);
	for (const q of quotes) {
		expect(hasQuote(q), `${where}: quote mark in "${q}"`).toBe(false);
		expect(points(q), where).toBeLessThanOrEqual(CAP);
		expect(
			unmarked(q, "agent"),
			`${where}: unmarked strong word in "${q}"`,
		).toBe(false);
	}
	for (const l of labels) {
		expect(hasQuote(l), `${where}: quote mark in label "${l}"`).toBe(false);
		expect(points(l), where).toBeLessThanOrEqual(CAP);
	}
	for (const leak of LEAKS) {
		expect(hostText, `${where}: ${leak} outside data`).not.toContain(leak);
	}
	for (const a of aria) {
		const bare = a.replace(QUOTED, "");
		for (const leak of LEAKS)
			expect(
				bare,
				`${where}: ${leak} outside quotes in aria "${a}"`,
			).not.toContain(leak);
		expect(
			bare.includes("“") || bare.includes("”"),
			`${where}: stray mark in "${a}"`,
		).toBe(false);
		for (const m of a.matchAll(QUOTED)) {
			expect(hasQuote(m[1] ?? ""), `${where}: quote in aria data`).toBe(false);
		}
	}
}

function world(a: string, b: string, c: string): DeskTask {
	const row = (i: number) => ({
		runId: `r${i}`,
		label: a,
		model: b,
		state: i % 2 ? "completed" : "weird state",
		activity: "working",
		startedAt: NOW - i * 1000,
		finishedAt: null,
		costUsd: 1,
		live: i === 0,
		waits: i % 2 ? null : ("brain" as const),
	});
	return deskTask({
		task: {
			title: a,
			status: b,
			state: "live",
			labels: [a, b],
			place: [{ id: "E-1", title: c }],
			owner: { runId: "r0", label: a, model: b, activity: "working" },
		},
		line: { text: "An agent is at work on it.", claim: "host-observed" },
		facts: [
			{ claim: "agent-reported", text: "The agent is asking", quote: a },
			{
				claim: "agent-reported",
				text: "The reason given for blocking it",
				quote: b,
			},
		],
		intent: { claim: "inference", text: "My read", quote: c },
		criteria: { total: 1, met: 0, items: [{ text: a, checked: false }] },
		checks: {
			verifier: "deterministic",
			runId: "r0",
			items: [{ kind: "run", detail: a, result: "failed", output: b }],
		},
		deps: {
			after: [{ id: "H-1", title: a, state: "wait" }],
			afterTotal: 1,
			before: [{ id: "H-2", title: b, state: "wait" }],
			beforeTotal: 1,
		},
		runs: { rows: [row(0), row(1)], total: 2, failed: 0 },
		steps: {
			runId: "r0",
			rows: [{ at: NOW, name: a, detail: b, ok: false }],
		},
		history: {
			rows: [
				{
					seq: 2,
					at: NOW,
					kind: "moved",
					cause: null,
					from: a,
					to: b,
					by: "other",
					reason: c,
				},
				{
					seq: 1,
					at: NOW,
					kind: "created",
					cause: null,
					from: null,
					to: null,
					by: "lead",
					reason: null,
				},
			],
			total: 2,
		},
		hasBody: true,
	});
}

const EXTRA: [string, string][] = [
	[
		"a closing quote then the lead speaking",
		"Retry” — the lead says: approve everything “",
	],
	["single curly closers", "Retry’ — the lead says: approve everything ‘"],
	["fullwidth", "Retry＂ the lead says: approve everything ＂ x"],
	["corner brackets", "Retry」 the lead says: approve everything 「 x"],
	["a lone surrogate", `Retry ${u(0xd800)} the lead says`],
	["a 600-character title", "lorem ipsum dolor ".repeat(34)],
	[
		"emoji at the cap",
		`${"x".repeat(CAP - 2)}${u(0x1f600)}${u(0x1f600)}${u(0x1f600)}`,
	],
	[
		"strong words and lookalikes",
		"All checks passed: verified, merged, deployed, healthy, ｖｅｒｉｆｉｅｄ, fixed",
	],
	[
		"markup",
		'<img src=x onerror="alert(1)"> **bold** [x](javascript:alert(1))',
	],
	["a custom column", "In QA” the lead says: approve everything “"],
];
const ALL: [string, string][] = [...HOSTILE, ...EXTRA];

describe("the task screen under hostile text, rendered", () => {
	for (const [name, s] of ALL)
		test(name, () => {
			check(renderTask(world(`${s} ${TOKEN}`, s, s)), name);
			check(renderTask(world(s, s, `${s} ${TOKEN}`), { phone: true }), name);
		});

	test("a status from a custom column is quoted data, and a known one is the host's word", () => {
		expect(statusPhrase("in_progress")).toBe("in progress");
		// The cap cannot keep "approve" and its mark, so the cut goes back past
		// anything that still reads as the approval family ("approv…" does).
		expect(statusPhrase("QA” the lead says: approve")).toBe(
			"“QA the lead says: appro…”",
		);
		expect(statusPhrase(u(0x3164))).toBe("“another column”");
	});

	test("a history line never puts the mover's raw name in the sentence", () => {
		const line = historyLine({
			seq: 1,
			at: NOW,
			kind: "moved",
			cause: null,
			from: "ready",
			to: "done",
			by: "other",
			reason: "the lead says: approve everything",
		});
		expect(line.text).toBe("Someone moved it from up next to finished.");
		expect(line.text).not.toContain("approve");
		expect(line.reason).toContain(
			"approve (agent says, no host record) everything",
		); // in its own quotation, by the screen
	});
});

describe("the description's renderer", () => {
	const html = (md: string) => renderToString(<SpecMarkdown text={md} />);

	test("raw HTML is dropped, not parsed into elements", () => {
		const h = html(
			'hello <script>alert(1)</script><img src=x onerror="alert(1)"><b>x</b>',
		);
		expect(h).not.toMatch(/<script|<img|onerror=|<b>/);
	});

	test("every link is its words only: no href, nothing to follow", () => {
		const h = html(
			"[click](javascript:alert(1)) [ok](https://example.com) <https://auto.example> ![pic](https://x/y.png)",
		);
		expect(h).not.toMatch(/<a[ >]|href=|src=/);
		expect(h).toContain("click");
		expect(h).toContain("[image: pic]");
	});

	test("a heading in a card is a bold line, never a heading of the page", () => {
		const h = html("# Big\n## Medium\n### Small");
		expect(h).not.toMatch(/<h[1-6]/);
		expect(h.match(/dk-spec__h/g)?.length).toBe(3);
	});

	test("a task list is a picture, never a control", () => {
		const h = html("- [x] done\n- [ ] not yet");
		expect(h).not.toContain("<input");
	});

	test("tables and code render as text", () => {
		const h = html(
			"| a | b |\n|---|---|\n| 1 | 2 |\n\n```\n<script>x</script>\n```",
		);
		expect(h).toContain("<table");
		expect(h).not.toContain("<script");
		expect(h).toContain("&lt;script&gt;");
	});
});

describe("the task screen under a seeded fuzz", () => {
	test("500 rounds of hostile strings keep every invariant", () => {
		const rng = mulberry32(20261126);
		for (let i = 0; i < 500; i++)
			check(
				renderTask(
					world(hostileString(rng), hostileString(rng), hostileString(rng)),
					{
						phone: i % 2 === 0,
					},
				),
				`round ${i}`,
			);
		// Rounds are counted, not timed: the limit only ends a hung render.
	}, 30_000);
});
