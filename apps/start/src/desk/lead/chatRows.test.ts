import { describe, expect, test } from "bun:test";
import { DIRECTION_MAX_CHARS } from "@mfw/daemon/brain-runtime/directions";
import {
	CHAT_CHARS,
	type ChatRow,
	chatRows,
	intentLabel,
	lastItems,
	offerOpen,
	PAGE,
	threadItems,
} from "./chatRows";
import type { NoteReceipt } from "./noteActions";

const question = (id: string, text: string, at = 1) =>
	({ id, kind: "question", at, text }) as const;
const answer = (over: Record<string, unknown> = {}) =>
	({
		id: "a1",
		kind: "answer",
		at: 2,
		questionId: "q1",
		text: "One run is live.",
		source: "records",
		citations: [{ kind: "run", id: "01RUNABCDEF" }],
		grounded: true,
		provenance: ["host"],
		intent: "question",
		...over,
	}) as never;

describe("the box's limit", () => {
	test("is the server's", () => {
		expect(CHAT_CHARS).toBe(DIRECTION_MAX_CHARS);
	});
});

describe("rows", () => {
	test("entries pair into rows, and an open question has no answer", () => {
		const rows = chatRows([
			question("q1", "what is running"),
			answer({ offer: "x" }),
			{ id: "d1", kind: "direction", at: 3, answerId: "a1", directionId: "D" },
			question("q2", "and now", 4),
		] as never);
		expect(rows.map((r) => r.id)).toEqual(["q1", "q2"]);
		expect(rows[0]?.directionGiven).toBe(true);
		expect(rows[0]?.at).toBe(1);
		expect(rows[1]?.answer).toBeNull();
	});

	test("no entries, no rows", () => {
		expect(chatRows(undefined)).toEqual([]);
	});
});

describe("what is said under the owner's line", () => {
	test("each intent reads as what the host did with the words", () => {
		expect(intentLabel("question")).toBe("asked");
		expect(intentLabel("both")).toBe("asked, and a request");
		expect(intentLabel("request")).toBe("a request");
	});
	test("a value from a newer server says nothing rather than guess", () => {
		expect(intentLabel("command")).toBeNull();
		expect(intentLabel("")).toBeNull();
	});
});

describe("offerOpen", () => {
	const row = (over: Record<string, unknown>, given = false): ChatRow => ({
		id: "q1",
		at: 1,
		question: "stop it",
		about: null,
		answer: answer(over),
		directionGiven: given,
	});
	test("an unanswered, unfolded offer on the newest exchange is open", () => {
		expect(offerOpen([row({ offer: "stop it" })], new Set())).toBe(true);
	});
	test("taken, folded, absent or still thinking: not open", () => {
		expect(offerOpen([row({ offer: "x" }, true)], new Set())).toBe(false);
		expect(offerOpen([row({ offer: "x" })], new Set(["a1"]))).toBe(false);
		expect(offerOpen([row({})], new Set())).toBe(false);
		expect(offerOpen([], new Set())).toBe(false);
		expect(
			offerOpen(
				[
					{
						id: "q",
						at: 1,
						question: "?",
						about: null,
						answer: null,
						directionGiven: false,
					},
				],
				new Set(),
			),
		).toBe(false);
	});
});

describe("the thread's one time-ordered list", () => {
	const receipt = (id: string, at: number): NoteReceipt => ({
		id,
		project: "p",
		itemId: "x",
		text: "Done.",
		tone: "done",
		at,
	});
	const direction = (id: string, at: number) =>
		({
			id,
			text: "stop it",
			at,
			status: "held",
			received: true,
			taskIds: [],
			heldActionIds: [],
		}) as never;
	test("turns, asides and receipts are merged by time, a tie keeping turn, aside, receipt", () => {
		const rows = chatRows([
			question("q1", "a", 10),
			question("q2", "b", 30),
		] as never);
		const items = threadItems(
			rows,
			[direction("D", 30), direction("E", 20)],
			[receipt("r2", 30), receipt("r1", 5)],
		);
		expect(items.map((i) => i.key)).toEqual([
			"r:r1",
			"t:q1",
			"d:E",
			"t:q2",
			"d:D",
			"r:r2",
		]);
	});

	test("paging takes the last items and says how many are before them", () => {
		const rows = chatRows(
			Array.from({ length: 50 }, (_, i) => question(`q${i}`, "x", i)) as never,
		);
		const items = threadItems(rows, [], []);
		const first = lastItems(items, PAGE);
		expect(first.visible).toHaveLength(PAGE);
		expect(first.earlier).toBe(30);
		expect(first.visible.at(-1)?.key).toBe("t:q49");
		expect(lastItems(items, PAGE * 3).earlier).toBe(0);
		expect(lastItems([], PAGE)).toEqual({ visible: [], earlier: 0 });
	});
});
