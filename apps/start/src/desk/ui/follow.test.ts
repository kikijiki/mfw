import { describe, expect, test } from "bun:test";
import { atBottom, FollowPin } from "./follow";

/** Within this many pixels of the end still counts as the bottom. */
const SLACK = 32;

const m = (scrollTop: number, scrollHeight = 5000, clientHeight = 600) => ({
	scrollTop,
	scrollHeight,
	clientHeight,
});

describe("at the bottom", () => {
	test("exactly at the end and within the slack", () => {
		expect(atBottom(m(4400))).toBe(true);
		expect(atBottom(m(4400 - SLACK))).toBe(true);
		expect(atBottom(m(4400 - SLACK - 1))).toBe(false);
	});
	test("scrolled up is not at the bottom", () => {
		expect(atBottom(m(100))).toBe(false);
	});
});

/** A box, a list of rows, and the pin that decides where the view goes. */
function drawn(offsets: number[], keys: string[], scrollTop: number) {
	const box = m(scrollTop, offsets.at(-1) ?? 0, 100);
	const pin = new FollowPin();
	pin.content(box, false, keys, offsets);
	return { box, pin };
}

describe("a change of width rewraps the rows", () => {
	const keys = ["a", "b", "c"];
	test("the row being read keeps the reader as far through it, however tall it became", () => {
		// 40px into "b", which is 100px tall
		const { box, pin } = drawn([0, 200, 300, 700], keys, 240);
		pin.scrolled(box);
		// narrower: every row is taller
		pin.content(box, true, keys, [0, 320, 520, 1100]);
		expect(box.scrollTop).toBe(320 + 80);
		// and wider again, back to the pixel
		pin.content(box, true, keys, [0, 200, 300, 700]);
		expect(box.scrollTop).toBe(240);
	});

	test("rows changing above the one being read move the view by exactly that much", () => {
		const { box, pin } = drawn([0, 200, 300, 700], keys, 240);
		pin.scrolled(box);
		pin.content(box, true, keys, [0, 260, 360, 760]);
		expect(box.scrollTop).toBe(300);
	});

	test("a view above the first row's end, or past a row's end, is not stretched", () => {
		const { box, pin } = drawn([0, 100, 200, 800], keys, 0);
		pin.scrolled(box);
		pin.content(box, true, keys, [0, 180, 300, 900]);
		expect(box.scrollTop).toBe(0);
	});
});

describe("the view moves by itself only while following", () => {
	test("following: to the end, wherever the content grew to", () => {
		const box = m(4400);
		const pin = new FollowPin();
		box.scrollHeight = 5200;
		pin.content(box, true, [], [0]);
		expect(box.scrollTop).toBe(4600);
	});
	test("scrolled up: no snap-back, however the content changes", () => {
		for (const h of [5000, 5200, 9000]) {
			const box = m(100);
			const pin = new FollowPin();
			pin.scrolled(box);
			box.scrollHeight = h;
			pin.content(box, true, [], [0]);
			expect(box.scrollTop).toBe(100);
		}
	});
	test("a reader who scrolled up and then had rows measured stays put", () => {
		// the sequence the browser produced: scroll up, then the heights change several times
		const box = m(4400);
		const pin = new FollowPin();
		pin.scrolled(box);
		expect(pin.following).toBe(true);
		box.scrollTop = 1200;
		pin.scrolled(box);
		for (const height of [5100, 5300, 5250]) {
			box.scrollHeight = height;
			pin.content(box, true, [], [0]);
			expect(box.scrollTop).toBe(1200);
		}
	});
});

describe("the line being read", () => {
	const keys = ["a", "b", "c", "d"];
	const offsets = [0, 100, 250, 400, 520];
	test("older items added above push it down; the view follows it, keeping how far into it", () => {
		const { box, pin } = drawn(offsets, keys, 120);
		pin.scrolled(box);
		// `b` is index 3 of the longer list, now at offset 280; the 20px into it are kept
		const moved = [0, 90, 180, 280, 430, 550, 670];
		box.scrollHeight = 670;
		pin.content(box, true, ["x", "y", ...keys], moved);
		expect(box.scrollTop).toBe(280 + 20);
	});
	test("a line that is gone leaves the view where it is", () => {
		const { box, pin } = drawn(offsets, keys, 120);
		pin.scrolled(box);
		pin.content(box, true, ["x", "y"], [0, 90, 180]);
		expect(box.scrollTop).toBe(120);
	});
	test("an empty list has no line to keep", () => {
		const { box, pin } = drawn([0], [], 0);
		pin.content(box, false, keys, offsets);
		expect(box.scrollTop).toBe(0);
	});
});
