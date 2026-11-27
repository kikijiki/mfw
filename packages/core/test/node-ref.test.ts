import { describe, expect, test } from "bun:test";

import {
	describeNodeRef,
	formatNodeRef,
	isNodeRef,
	NODE_ID_MAX,
	NODE_KINDS,
	nodeRef,
	type ParsedNodeRef,
	parseAboutRef,
	parseNodeRef,
	taskIdOf,
} from "../src/node-ref.ts";
import { BAD_ABOUT_REFS } from "./support/bad-refs.ts";

const SAMPLES: ParsedNodeRef[] = [
	{ kind: "brain" },
	{ kind: "task", id: "MFW-41" },
	{ kind: "group", id: "01JABCDEF" },
	{ kind: "run", id: "01JQ2ZZZZ" },
	{ kind: "turn", id: "01JTURN" },
	{ kind: "sub", runId: "01JQ2", callId: "toolu_01abc" },
	{ kind: "decision", id: 512 },
	{ kind: "merge", id: 7 },
];

describe("round trip", () => {
	test("every ref kind has a sample", () => {
		expect(SAMPLES.map((s) => s.kind).sort()).toEqual([...NODE_KINDS].sort());
	});

	test("parse(format(x)) is x for every kind", () => {
		for (const sample of SAMPLES) {
			expect(parseNodeRef(formatNodeRef(sample))).toEqual(sample);
		}
	});

	test("format(parse(s)) is s for the documented spellings", () => {
		for (const s of [
			"brain",
			"task:MFW-41",
			"run:01J0",
			"sub:01J0/toolu_x",
			"decision:123",
			"merge:9",
			"turn:01JT",
			"group:g1",
		]) {
			const parsed = parseNodeRef(s);
			expect(parsed).not.toBeNull();
			if (parsed) expect(formatNodeRef(parsed)).toBe(s);
		}
	});

	test("builders agree with the parser", () => {
		expect(parseNodeRef(nodeRef.task("A-1"))).toEqual({
			kind: "task",
			id: "A-1",
		});
		expect(parseNodeRef(nodeRef.sub("r", "c"))).toEqual({
			kind: "sub",
			runId: "r",
			callId: "c",
		});
		expect(parseNodeRef(nodeRef.decision(4))).toEqual({
			kind: "decision",
			id: 4,
		});
		expect(nodeRef.brain()).toBe("brain");
	});

	test("the Flow's fold of old runs is a group ref, and nothing else takes its prefix", () => {
		for (const s of ["group:ended:MFW-4", "group:ended:-"]) {
			expect(parseNodeRef(s)).toEqual({ kind: "group", id: s.slice(6) });
		}
		for (const s of ["task:ended:MFW-4", "group:ended:", "group:ended:a:b"])
			expect(parseNodeRef(s)).toBeNull();
		// What the lead can be asked about is a real record, never the fold.
		expect(parseAboutRef("group:ended:MFW-4")).toBeNull();
	});

	test("a subagent call id may contain a slash; the run id may not", () => {
		expect(parseNodeRef("sub:r1/call/with/slash")).toEqual({
			kind: "sub",
			runId: "r1",
			callId: "call/with/slash",
		});
	});
});

describe("invalid refs", () => {
	test.each([
		"",
		"task",
		"task:",
		":x",
		"nope:1",
		"brain:1",
		"Brain",
		"task: x",
		"task:a b",
		"run:a\nb",
		"sub:run",
		"sub:/call",
		"sub:run/",
		"decision:abc",
		"decision:-1",
		"decision:1.5",
		"decision:",
		"merge:99999999999999999999",
	])("rejects %p", (bad) => {
		expect(parseNodeRef(bad)).toBeNull();
		expect(isNodeRef(bad)).toBe(false);
	});

	test("non-strings are rejected", () => {
		expect(parseNodeRef(null)).toBeNull();
		expect(parseNodeRef(undefined)).toBeNull();
		expect(parseNodeRef(12)).toBeNull();
		expect(parseNodeRef({ kind: "brain" })).toBeNull();
	});

	test("an over-long id is rejected", () => {
		expect(parseNodeRef(`task:${"x".repeat(300)}`)).toBeNull();
		expect(parseNodeRef(`task:${"x".repeat(NODE_ID_MAX + 1)}`)).toBeNull();
		expect(parseNodeRef(`task:${"x".repeat(NODE_ID_MAX)}`)).not.toBeNull();
	});

	// An id is [A-Za-z0-9_.-]: nothing invisible, no bidi, tag or filler character, no path.
	for (const [name, bad] of BAD_ABOUT_REFS)
		test(`rejects ${name}`, () => {
			expect(parseNodeRef(bad)).toBeNull();
			expect(parseAboutRef(bad)).toBeNull();
		});

	test("a subagent's call id holds no invisible character and no dot-dot step", () => {
		for (const bad of [
			"sub:r1/a‮b",
			"sub:r1/../x",
			"sub:r1/a/../b",
			"sub:r1/a​b",
			`sub:r1/${"c".repeat(201)}`,
		])
			expect(parseNodeRef(bad)).toBeNull();
	});
});

describe("what the lead can be asked about", () => {
	test("the five kinds, with plain ids", () => {
		for (const s of [
			"brain",
			"task:MFW-3",
			"task:H-4.2_x",
			"run:01JQ2ZZZZ",
			"decision:12",
			"group:01JGROUP",
		])
			expect(parseAboutRef(s)).not.toBeNull();
	});
});

describe("helpers", () => {
	test("taskIdOf reads only task refs", () => {
		expect(taskIdOf("task:MFW-1")).toBe("MFW-1");
		expect(taskIdOf("run:01J")).toBeNull();
		expect(taskIdOf(undefined)).toBeNull();
	});

	test("describeNodeRef", () => {
		expect(describeNodeRef({ kind: "run", id: "01J" })).toBe("run 01J");
		expect(describeNodeRef({ kind: "brain" })).toBe("brain");
	});
});
