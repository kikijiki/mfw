import { describe, expect, test } from "bun:test";
import { startSplitDrag } from "./splitDrag";

/** A drag with frames run by hand, logging every call out of the controller. */
function rig(start = 500, windowWidth = 1440) {
	const log: string[] = [];
	const frames = new Map<number, () => void>();
	let ids = 0;
	let width = windowWidth;
	const drag = startSplitDrag({
		startX: 1000,
		startWidth: start,
		windowWidth: () => width,
		requestFrame: (run) => {
			frames.set(++ids, run);
			return ids;
		},
		cancelFrame: (id) => void frames.delete(id),
		onFirstChange: () => log.push("first"),
		apply: (px) => log.push(`apply ${px}`),
		onEnd: (kept) =>
			log.push(
				kept === null ? "end null" : `end ${kept.px} of ${kept.windowWidth}`,
			),
	});
	return {
		drag,
		log,
		pending: () => frames.size,
		frame: () => {
			for (const [id, run] of [...frames]) {
				frames.delete(id);
				run();
			}
		},
		resizeWindow: (w: number) => {
			width = w;
		},
	};
}

describe("a drag of the divider", () => {
	test("many moves in one frame are one write, of the newest position", () => {
		const r = rig();
		for (let x = 1001; x <= 1040; x++) r.drag.move(x);
		expect(r.log).toEqual([]);
		expect(r.pending()).toBe(1);
		r.frame();
		expect(r.log).toEqual(["first", "apply 540"]);
	});

	test("the first change is announced once; a frame with the same width writes nothing", () => {
		const r = rig();
		r.drag.move(1010);
		r.frame();
		r.drag.move(1010);
		r.frame();
		r.drag.move(1020);
		r.frame();
		expect(r.log).toEqual(["first", "apply 510", "apply 520"]);
	});

	test("it is held inside the limits, at both ends", () => {
		const r = rig();
		r.drag.move(-4000);
		r.frame();
		r.drag.move(9000);
		r.frame();
		expect(r.log).toEqual(["first", "apply 300", "apply 864"]);
	});

	test("the limits are read again each frame (the window can change mid-drag)", () => {
		const r = rig();
		r.drag.move(9000);
		r.frame();
		r.resizeWindow(1280);
		r.drag.move(9001);
		r.frame();
		expect(r.log.at(-1)).toBe("apply 710");
	});

	test("a press with no change ends with nothing to keep (so a click or double-click resizes nothing)", () => {
		const still = rig();
		still.drag.end();
		expect(still.log).toEqual(["end null"]);
		// at the narrowest already, pushing further changes nothing: leaning in stays
		const pinned = rig(300);
		pinned.drag.move(900);
		pinned.frame();
		pinned.drag.end();
		expect(pinned.log).toEqual(["end null"]);
	});

	test("the end uses the last position even if its frame has not run", () => {
		const r = rig();
		r.drag.move(1030);
		r.drag.end();
		expect(r.log).toEqual(["first", "apply 530", "end 530 of 1440"]);
		expect(r.pending()).toBe(0);
	});

	test("a window resized under the drag: the width is kept against the window of the last drawn frame", () => {
		// dragged to 755px at 1440, then the window became 1000, 850 or a phone's 390 before the drag ended
		for (const now of [1000, 850, 390, 2560]) {
			const r = rig(455);
			r.drag.move(1300);
			r.frame();
			r.resizeWindow(now);
			// a last move whose frame never ran belongs to no drawn window: it is dropped
			r.drag.move(1320);
			r.drag.end();
			expect(r.log).toEqual(["first", "apply 755", "end 755 of 1440"]);
			expect(r.pending()).toBe(0);
		}
	});

	test("a resize before anything was drawn keeps nothing", () => {
		const r = rig();
		r.drag.move(1300);
		r.resizeWindow(390);
		r.drag.end();
		expect(r.log).toEqual(["end null"]);
	});

	test("the kept width is clamped again to what that window allows", () => {
		const r = rig(500);
		r.drag.move(9000);
		r.frame();
		r.drag.end();
		expect(r.log.at(-1)).toBe("end 864 of 1440");
		// a start width that no longer fits, dragged back to itself
		const over = rig(900);
		over.drag.move(1010);
		over.frame();
		over.drag.move(1000);
		over.drag.end();
		expect(over.log.at(-1)).toBe("end 864 of 1440");
	});

	test("ending twice, and moving after the end, do nothing", () => {
		const r = rig();
		r.drag.move(1030);
		r.drag.end();
		r.drag.end();
		r.drag.move(1100);
		r.frame();
		expect(r.log).toEqual(["first", "apply 530", "end 530 of 1440"]);
	});

	test("dragging back to where it started keeps that width", () => {
		const r = rig();
		r.drag.move(1030);
		r.frame();
		r.drag.move(1000);
		r.drag.end();
		expect(r.log.slice(-2)).toEqual(["apply 500", "end 500 of 1440"]);
	});
});
