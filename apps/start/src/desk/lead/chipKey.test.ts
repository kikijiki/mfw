import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ChipKeys } from "./talkRules";

/** What `brain.chatAsk` takes as a key; the daemon makes one question of one key. */
const SERVER_KEY = /^[A-Za-z0-9_-]{8,64}$/;

/** How long a second click on the same chip is the same question. */
const CHIP_WINDOW_MS = 2_000;

describe("a quick reply's submit key", () => {
	test("a double click is one question: the same chip within the window has the same key", () => {
		const keys = new ChipKeys();
		const first = keys.keyFor("What is running?", 1_000);
		expect(keys.keyFor("What is running?", 1_080)).toBe(first);
		expect(keys.keyFor("What is running?", 1_000 + CHIP_WINDOW_MS - 1)).toBe(
			first,
		);
		expect(first).toMatch(SERVER_KEY);
	});

	test("asking again later is a new question, and clicking on does not stretch the window", () => {
		const keys = new ChipKeys();
		const first = keys.keyFor("What needs me?", 0);
		keys.keyFor("What needs me?", CHIP_WINDOW_MS - 10);
		const later = keys.keyFor("What needs me?", CHIP_WINDOW_MS);
		expect(later).not.toBe(first);
		expect(later).toMatch(SERVER_KEY);
	});

	test("another chip is another question", () => {
		const keys = new ChipKeys();
		expect(keys.keyFor("What needs me?", 0)).not.toBe(
			keys.keyFor("What is running?", 1),
		);
	});

	test("two desks, or two tabs, never share a key", () => {
		expect(new ChipKeys().keyFor("What needs me?", 0)).not.toBe(
			new ChipKeys().keyFor("What needs me?", 0),
		);
	});

	test("the composer's chips send that key, not a fresh one per click", () => {
		const source = readFileSync(join(import.meta.dir, "Talk.tsx"), "utf8");
		expect(source).toMatch(/send\(q\.text, chips\.keyFor\(q\.text, /);
		expect(source).not.toMatch(/send\(q\.text, newKey\(\)/);
	});
});
