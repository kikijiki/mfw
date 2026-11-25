import { describe, expect, test } from "bun:test";
import {
	anchorAt,
	anchorTop,
	atBottom,
	FOLLOW_SLACK_PX,
	followTarget,
} from "./follow";

const m = (scrollTop: number, scrollHeight = 5000, clientHeight = 600) => ({
	scrollTop,
	scrollHeight,
	clientHeight,
});

describe("at the bottom", () => {
	test("exactly at the end and within the slack", () => {
		expect(atBottom(m(4400))).toBe(true);
		expect(atBottom(m(4400 - FOLLOW_SLACK_PX))).toBe(true);
		expect(atBottom(m(4400 - FOLLOW_SLACK_PX - 1))).toBe(false);
	});
	test("scrolled up is not at the bottom", () => {
		expect(atBottom(m(100))).toBe(false);
	});
});

describe("the view moves by itself only while following", () => {
	test("following: to the end, wherever the content grew to", () => {
		expect(followTarget(true, m(4400, 5200))).toBe(4600);
	});
	test("scrolled up: no snap-back, however the content changes", () => {
		for (const h of [5000, 5200, 9000])
			expect(followTarget(false, m(100, h))).toBeNull();
	});
	test("a reader who scrolled up and then had rows measured stays put", () => {
		// the sequence the browser produced: scroll up, then the heights change several times
		let pinned = atBottom(m(4400));
		expect(pinned).toBe(true);
		pinned = atBottom(m(1200)); // the scroll event
		for (const height of [5100, 5300, 5250]) {
			expect(followTarget(pinned, m(1200, height))).toBeNull();
		}
	});
});

describe("the anchor", () => {
	const keys = ["a", "b", "c", "d"];
	const offsets = [0, 100, 250, 400, 520];
	test("the line at the top of the view, and how far into it", () => {
		expect(anchorAt(keys, offsets, 0)).toEqual({ key: "a", delta: 0 });
		expect(anchorAt(keys, offsets, 120)).toEqual({ key: "b", delta: 20 });
		expect(anchorAt(keys, offsets, 9999)).toEqual({ key: "d", delta: 9599 });
		expect(anchorAt([], [0], 0)).toBeNull();
	});
	test("older items added above push the anchor down; the view follows it", () => {
		const anchor = anchorAt(keys, offsets, 120);
		const more = ["x", "y", ...keys];
		const moved = [0, 90, 180, 280, 430, 550, 670];
		// `b` is index 3 of `more`, now at offset 280; the 20px into it are kept
		expect(anchor && anchorTop(anchor, more, moved)).toBe(280 + 20);
	});
	test("a gone anchor gives nothing to restore", () => {
		expect(anchorTop({ key: "zz", delta: 3 }, keys, offsets)).toBeNull();
	});
});
