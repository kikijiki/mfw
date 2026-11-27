import { describe, expect, test } from "bun:test";
import {
	buildSpans,
	citationRef,
	MAX_PHRASES,
	readMarkers,
} from "../src/brain-runtime/chat-spans.ts";

const cited = new Set(["task:MFW-3", "run:01JRUN", "decision:12"]);
const words = (m: ReturnType<typeof readMarkers>) =>
	m.phrases.map((p) => m.plain.slice(p.start, p.end));

describe("citationRef", () => {
	test("a task, run or decision citation is a node ref; a view is not", () => {
		expect(citationRef({ kind: "task", id: "MFW-3" })).toBe("task:MFW-3");
		expect(citationRef({ kind: "run", id: "01JRUN" })).toBe("run:01JRUN");
		expect(citationRef({ kind: "decision", id: "12" })).toBe("decision:12");
		expect(citationRef({ kind: "view", id: "capacity" })).toBeNull();
	});
	test("an id outside the grammar is not a ref", () => {
		expect(citationRef({ kind: "task", id: "a b" })).toBeNull();
		expect(citationRef({ kind: "decision", id: "x" })).toBeNull();
		expect(citationRef({ kind: "task", id: "x".repeat(150) })).toBeNull();
	});
});

describe("readMarkers", () => {
	test("a marker citing a cited ref becomes a phrase over its words", () => {
		const m = readMarkers("Look at [[task:MFW-3|the importer]] first.", cited);
		expect(m.plain).toBe("Look at the importer first.");
		expect(m.phrases).toHaveLength(1);
		expect(words(m)).toEqual(["the importer"]);
		expect(m.phrases[0]?.ref).toBe("task:MFW-3");
	});

	test("a marker citing a ref that is not cited is stripped to its words", () => {
		const m = readMarkers("See [[task:MFW-99|the other one]] too.", cited);
		expect(m.plain).toBe("See the other one too.");
		expect(m.phrases).toEqual([]);
	});

	test("a ref outside the grammar, or one that is not a citation kind, is plain", () => {
		for (const ref of [
			"brain",
			"group:G1",
			"seen:task:MFW-3",
			"host-observed",
			"task:MFW-3 ",
			"TASK:MFW-3",
			"turn:01J",
			"",
			"javascript:alert(1)",
		]) {
			const m = readMarkers(`a [[${ref}|words]] b`, cited);
			expect(m.plain).toBe("a words b");
			expect(m.phrases.filter((p) => p.ref !== "task:MFW-3")).toEqual([]);
		}
	});

	test("a forged class in the marker is plain words, never a class", () => {
		const m = readMarkers(
			"It is [[host-observed|verified and merged]].",
			cited,
		);
		expect(m.plain).toBe("It is verified and merged.");
		expect(m.phrases).toEqual([]);
	});

	test("nested and unterminated markers make no link and leave no brackets", () => {
		const nested = readMarkers(
			"a [[task:MFW-3|x [[run:01JRUN|y]] z]] b",
			cited,
		);
		expect(nested.plain).not.toContain("[[");
		expect(nested.plain).not.toContain("]]");
		expect(nested.phrases.every((p) => p.ref === "run:01JRUN")).toBe(true);
		for (const text of [
			"a [[task:MFW-3|never closed",
			"a [[task:MFW-3|x] b",
			"a task:MFW-3|x]] b",
			"[[[[[[",
			"]]]]]]",
			"[[|]]",
			"[[task:MFW-3|]]",
			"[[task:MFW-3]]",
			"[[[task:MFW-3|x]]]",
		]) {
			const m = readMarkers(text, cited);
			expect(m.plain).not.toContain("[[");
			expect(m.plain).not.toContain("]]");
			for (const p of m.phrases) {
				expect(m.plain.slice(p.start, p.end).trim()).not.toBe("");
			}
		}
		expect(readMarkers("[[task:MFW-3|]]", cited).phrases).toEqual([]);
		expect(readMarkers("[[task:MFW-3|x", cited).plain).toBe("task:MFW-3|x");
	});

	test("a megabyte of ref, of words or of brackets is read in one pass and links nothing", () => {
		const big = "x".repeat(1_000_000);
		const started = performance.now();
		for (const text of [
			`[[task:${big}|words]]`,
			`[[task:MFW-3|${big}]]`,
			"[[".repeat(500_000),
			"]]".repeat(500_000),
			"[[a|".repeat(250_000),
			`${"[[task:MFW-3|x".repeat(100_000)}]]`,
		]) {
			const m = readMarkers(text, cited);
			expect(m.phrases.length).toBeLessThanOrEqual(MAX_PHRASES);
			expect(m.plain).not.toContain("[[");
		}
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	test("bidi, tag and control characters in words stay in the words for the sanitiser, and never in a ref", () => {
		const m = readMarkers(
			"a [[task:MFW-3|‮evil‬]] b [[task:MFW‮-3|x]] c [[task:\u{e0041}MFW-3|y]] d",
			cited,
		);
		expect(m.phrases).toHaveLength(1);
		expect(m.phrases[0]?.ref).toBe("task:MFW-3");
		expect(m.plain).toContain("x");
		expect(m.plain).toContain("y");
	});

	test("at most MAX_PHRASES links, the rest are plain", () => {
		const text = Array.from(
			{ length: MAX_PHRASES + 3 },
			(_, i) => `[[task:MFW-3|w${i}]]`,
		).join(" ");
		const m = readMarkers(text, cited);
		expect(m.phrases).toHaveLength(MAX_PHRASES);
		expect(m.plain).toContain(`w${MAX_PHRASES + 2}`);
	});

	test("a pipe in the words does not move the ref", () => {
		const m = readMarkers("[[task:MFW-3|a|b]]", cited);
		expect(m.plain).toBe("a b");
		expect(m.phrases[0]?.ref).toBe("task:MFW-3");
	});
});

describe("buildSpans", () => {
	const claim = "inference" as const;

	test("the spans put back together are the text, and only phrases carry a ref", () => {
		const m = readMarkers("Look at [[task:MFW-3|the importer]] first.", cited);
		const spans = buildSpans(m.plain, m.plain, m.phrases, claim);
		expect(spans.map((s) => s.text).join("")).toBe(m.plain);
		expect(spans.filter((s) => s.ref).map((s) => s.text)).toEqual([
			"the importer",
		]);
		expect(spans.every((s) => s.claim === "inference")).toBe(true);
	});

	test("the class is the source's, whatever the text says", () => {
		const m = readMarkers(
			"[[task:MFW-3|host-observed]] and [[run:01JRUN|seen]]",
			cited,
		);
		for (const c of [null, "inference"] as const) {
			const spans = buildSpans(m.plain, m.plain, m.phrases, c);
			expect(spans.every((s) => s.claim === c)).toBe(true);
		}
	});

	test("text the guard added after a phrase moves nothing", () => {
		const m = readMarkers("[[task:MFW-3|The importer]] is done today.", cited);
		const guarded = "The importer is done (no record) today.";
		const spans = buildSpans(guarded, m.plain, m.phrases, claim);
		expect(spans.map((s) => s.text).join("")).toBe(guarded);
		expect(spans.find((s) => s.ref)?.text).toBe("The importer");
	});

	test("a phrase the guard changed is plain", () => {
		const m = readMarkers("It is [[task:MFW-3|done and merged]] now.", cited);
		const guarded = "It is done (no record) and merged (no record) now.";
		const spans = buildSpans(guarded, m.plain, m.phrases, claim);
		expect(spans.map((s) => s.text).join("")).toBe(guarded);
		expect(spans.some((s) => s.ref)).toBe(false);
	});

	test("a phrase whose words appear earlier links the right place", () => {
		const m = readMarkers("The run and then [[run:01JRUN|the run]].", cited);
		const spans = buildSpans(m.plain, m.plain, m.phrases, claim);
		const at = spans.findIndex((s) => s.ref);
		expect(
			spans
				.slice(0, at)
				.map((s) => s.text)
				.join(""),
		).toBe("The run and then ");
	});
});
