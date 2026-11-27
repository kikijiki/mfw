import { describe, expect, test } from "bun:test";
import { splitLimits } from "./split";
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
		limits: () => splitLimits(width),
		requestFrame: (run) => {
			frames.set(++ids, run);
			return ids;
		},
		cancelFrame: (id) => void frames.delete(id),
		onFirstChange: () => log.push("first"),
		apply: (px) => log.push(`apply ${px}`),
		onEnd: (px) => log.push(`end ${px}`),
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
		expect(r.log).toEqual(["first", "apply 530", "end 530"]);
		expect(r.pending()).toBe(0);
	});

	test("ending twice, and moving after the end, do nothing", () => {
		const r = rig();
		r.drag.move(1030);
		r.drag.end();
		r.drag.end();
		r.drag.move(1100);
		r.frame();
		expect(r.log).toEqual(["first", "apply 530", "end 530"]);
	});

	test("dragging back to where it started keeps that width", () => {
		const r = rig();
		r.drag.move(1030);
		r.frame();
		r.drag.move(1000);
		r.drag.end();
		expect(r.log.slice(-2)).toEqual(["apply 500", "end 500"]);
	});
});
