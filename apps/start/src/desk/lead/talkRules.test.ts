import { describe, expect, test } from "bun:test";
import {
	boxHeight,
	canSend,
	charsLeft,
	enterSends,
	MAX_ROWS,
	newKey,
	rowsFor,
} from "./talkRules";

const key = (over: Partial<Parameters<typeof enterSends>[0]> = {}) => ({
	key: "Enter",
	shiftKey: false,
	...over,
});

describe("keys", () => {
	test("Enter sends, Shift+Enter is a new line", () => {
		expect(enterSends(key())).toBe(true);
		expect(enterSends(key({ shiftKey: true }))).toBe(false);
	});
	test("a chord with Enter is not a send, and other keys are not", () => {
		expect(enterSends(key({ ctrlKey: true }))).toBe(false);
		expect(enterSends(key({ metaKey: true }))).toBe(false);
		expect(enterSends(key({ altKey: true }))).toBe(false);
		expect(enterSends(key({ key: "a" }))).toBe(false);
	});
	test("Enter that confirms an input method's conversion sends nothing", () => {
		expect(enterSends(key({ isComposing: true }))).toBe(false);
		expect(enterSends(key({ keyCode: 229 }))).toBe(false);
	});
});

describe("growth", () => {
	test("one line to five, by its own line breaks", () => {
		expect(rowsFor("")).toBe(1);
		expect(rowsFor("one")).toBe(1);
		expect(rowsFor("a\nb")).toBe(2);
		expect(rowsFor("a\nb\nc\nd\ne")).toBe(5);
		expect(rowsFor("a\nb\nc\nd\ne\nf\ng")).toBe(MAX_ROWS);
	});
	test("a measured box never passes five lines and never drops under one", () => {
		expect(boxHeight(10, 24)).toBe(24);
		expect(boxHeight(72, 24)).toBe(72);
		expect(boxHeight(600, 24)).toBe(24 * MAX_ROWS);
	});
});

describe("the limit", () => {
	test("blank and over-long text cannot be sent", () => {
		expect(canSend("", 500)).toBe(false);
		expect(canSend("  \n ", 500)).toBe(false);
		expect(canSend("hi", 500)).toBe(true);
		expect(canSend("x".repeat(500), 500)).toBe(true);
		expect(canSend("x".repeat(501), 500)).toBe(false);
	});
	test("the count shows only near the limit", () => {
		expect(charsLeft("hi", 500)).toBeNull();
		expect(charsLeft("x".repeat(460), 500)).toBe(40);
		expect(charsLeft("x".repeat(500), 500)).toBe(0);
	});
});

describe("the submit key", () => {
	test("fits the server's pattern, and differs each time", () => {
		const a = newKey();
		expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
		expect(newKey()).not.toBe(a);
	});
	test("still works where randomUUID does not exist (plain http)", () => {
		const real = globalThis.crypto;
		const fake = {
			getRandomValues: real.getRandomValues.bind(real),
		} as unknown as Crypto;
		Object.defineProperty(globalThis, "crypto", {
			value: fake,
			configurable: true,
		});
		try {
			expect(newKey()).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
		} finally {
			Object.defineProperty(globalThis, "crypto", {
				value: real,
				configurable: true,
			});
		}
	});
});
