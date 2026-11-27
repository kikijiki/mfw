import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FollowPin, type Metrics } from "./follow";

/**
 * The guard on the virtual list's scroll behaviour, without a browser. The
 * list hands every decision about where the view goes to `FollowPin`; these
 * drive it with a box that behaves like a scrolling element (it clamps
 * `scrollTop` as a browser does). "Follow whenever asked to" instead of "only
 * while the reader is at the end" fails here.
 */

class Box implements Metrics {
	private top = 0;
	scrollHeight = 0;
	constructor(readonly clientHeight = 600) {}
	get scrollTop() {
		return this.top;
	}
	set scrollTop(v: number) {
		this.top = Math.max(
			0,
			Math.min(v, Math.max(0, this.scrollHeight - this.clientHeight)),
		);
	}
	/** How far the view is from the end. */
	get below() {
		return this.scrollHeight - this.top - this.clientHeight;
	}
}

/** A list of rows with these heights, drawn into the box the way the component does it. */
function list(heights: number[]) {
	const box = new Box();
	const pin = new FollowPin();
	let keys = heights.map((_, i) => `k${i}`);
	let hs = [...heights];
	const offsets = () => {
		const out = [0];
		for (const h of hs) out.push((out.at(-1) ?? 0) + h);
		return out;
	};
	const draw = (pinned = true) => {
		box.scrollHeight = offsets().at(-1) ?? 0;
		pin.content(box, pinned, keys, offsets());
	};
	return {
		box,
		pin,
		draw,
		/** The reader moves the view: the element scrolls, then says so. */
		read(top: number) {
			box.scrollTop = top;
			pin.scrolled(box);
		},
		append(height: number) {
			keys = [...keys, `k${keys.length}`];
			hs = [...hs, height];
			draw();
		},
		prepend(height: number) {
			keys = [`older${keys.length}`, ...keys];
			hs = [height, ...hs];
			draw();
		},
		/** A row is measured: its estimate is replaced. */
		measure(key: string, height: number) {
			hs[keys.indexOf(key)] = height;
			draw();
		},
		/** Which row is at the top of the view, and how far into it. */
		top() {
			const o = offsets();
			let i = 0;
			while (i < keys.length - 1 && (o[i + 1] ?? 0) <= box.scrollTop) i++;
			return [keys[i], box.scrollTop - (o[i] ?? 0)];
		},
	};
}

const hundred = () => Array.from({ length: 100 }, () => 100);

describe("following the end", () => {
	test("asked to follow, the list opens at its end and stays there as lines arrive and grow", () => {
		const l = list(hundred());
		l.draw();
		l.pin.pin(l.box);
		expect(l.box.below).toBe(0);
		l.append(140);
		expect(l.box.below).toBe(0);
		l.measure("k100", 400);
		expect(l.box.below).toBe(0);
	});

	test("a list not asked to follow never moves", () => {
		const l = list(hundred());
		l.draw(false);
		expect(l.box.scrollTop).toBe(0);
		l.draw(false);
		expect(l.box.scrollTop).toBe(0);
	});
});

describe("a reader who scrolled up", () => {
	const reading = () => {
		const l = list(hundred());
		l.draw();
		l.pin.pin(l.box);
		l.read(2230);
		expect(l.pin.following).toBe(false);
		return l;
	};

	test("is not snapped back by new lines, however many", () => {
		const l = reading();
		for (let i = 0; i < 5; i++) l.append(120);
		expect(l.box.scrollTop).toBe(2230);
	});

	test("is not moved by rows below being measured", () => {
		const l = reading();
		for (const k of ["k80", "k90", "k99"]) l.measure(k, 260);
		expect(l.box.scrollTop).toBe(2230);
	});

	test("keeps the line being read when rows above are measured or older lines are added", () => {
		const l = reading();
		const line = l.top();
		expect(line).toEqual(["k22", 30]);
		l.measure("k3", 380);
		expect(l.top()).toEqual(line);
		l.prepend(90);
		expect(l.top()).toEqual(line);
	});

	test("coming back to the end follows again", () => {
		const l = reading();
		l.read(l.box.scrollHeight);
		expect(l.pin.following).toBe(true);
		l.append(150);
		expect(l.box.below).toBe(0);
	});

	test("'jump to latest' counts at once: a redraw before the scroll event does not put the old line back", () => {
		const l = reading();
		l.pin.jumpToEnd(l.box);
		l.append(150);
		expect(l.box.below).toBe(0);
	});

	test("a jump to a found line stays on it", () => {
		const l = list(hundred());
		l.draw();
		l.pin.pin(l.box);
		l.pin.jumpTo(l.box, 500);
		l.append(100);
		l.measure("k1", 300);
		expect(l.top()).toEqual(["k5", 0]);
	});
});

test("the component writes no scroll position of its own: every move is FollowPin's", () => {
	const source = readFileSync(join(import.meta.dir, "VirtualList.tsx"), "utf8");
	expect(source).toContain("new FollowPin()");
	expect(source).not.toMatch(/\.scrollTop\s*(?:[+-]?=)(?!=)/);
	expect(source).not.toMatch(/\.scroll(?:To|By|IntoView)\??\.?\(/);
	for (const call of ["scrolled(", "content(", "pin(", "jumpTo(", "jumpToEnd("])
		expect(source).toContain(`.${call}`);
});
