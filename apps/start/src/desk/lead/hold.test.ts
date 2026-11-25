import { describe, expect, test } from "bun:test";
import { createHold, HOLD_MS, type HoldState } from "./hold";

/** A clock the test turns by hand. */
function rig(durationMs?: number) {
	let now = 0;
	let timers: { at: number; fn: () => void; live: boolean }[] = [];
	const states: HoldState[] = [];
	let completed = 0;
	const hold = createHold({
		...(durationMs ? { durationMs } : {}),
		onChange: (s) => states.push(s),
		onComplete: () => {
			completed += 1;
		},
		schedule: (ms, fn) => {
			const t = { at: now + ms, fn, live: true };
			timers.push(t);
			return () => {
				t.live = false;
			};
		},
	});
	const advance = (ms: number) => {
		now += ms;
		for (const t of timers.filter((x) => x.live && x.at <= now)) {
			t.live = false;
			t.fn();
		}
		timers = timers.filter((t) => t.live);
	};
	return { hold, advance, states, done: () => completed };
}

describe("hold to approve", () => {
	test("a pointer held the whole time completes once", () => {
		const r = rig();
		r.hold.pointerDown();
		expect(r.hold.state().phase).toBe("holding");
		r.advance(HOLD_MS - 1);
		expect(r.done()).toBe(0);
		r.advance(1);
		expect(r.done()).toBe(1);
		expect(r.hold.state().phase).toBe("done");
		r.advance(5000);
		r.hold.pointerEnd();
		expect(r.done()).toBe(1);
	});

	test("letting go early cancels it and offers the plain confirm", () => {
		const r = rig();
		r.hold.pointerDown();
		r.advance(300);
		r.hold.pointerEnd();
		expect(r.hold.state().phase).toBe("hint");
		r.advance(5000);
		expect(r.done()).toBe(0);
		r.hold.confirm();
		expect(r.done()).toBe(1);
	});

	test("Enter held down is the keyboard hold; a key repeat is not a new press", () => {
		const r = rig();
		r.hold.keyDown("Enter", false);
		r.advance(200);
		r.hold.keyDown("Enter", true);
		r.hold.keyDown("Enter", true);
		r.advance(HOLD_MS - 200);
		expect(r.done()).toBe(1);
	});

	test("Space holds too, a tap of Enter only shows the hint", () => {
		const r = rig();
		r.hold.keyDown(" ", false);
		r.advance(HOLD_MS);
		expect(r.done()).toBe(1);

		const t = rig();
		t.hold.keyDown("Enter", false);
		t.advance(80);
		t.hold.keyUp("Enter");
		expect(t.hold.state().phase).toBe("hint");
		expect(t.done()).toBe(0);
	});

	test("other keys do nothing", () => {
		const r = rig();
		r.hold.keyDown("a", false);
		r.hold.keyDown("Tab", false);
		r.advance(HOLD_MS * 2);
		expect(r.hold.state().phase).toBe("idle");
		expect(r.done()).toBe(0);
	});

	test("a key release ends only a hold the key began, and a pointer release only a pointer's", () => {
		const r = rig();
		r.hold.pointerDown();
		r.hold.keyUp("Enter");
		expect(r.hold.state().phase).toBe("holding");
		r.hold.pointerEnd();
		expect(r.hold.state().phase).toBe("hint");

		const k = rig();
		k.hold.keyDown("Enter", false);
		k.hold.pointerEnd();
		expect(k.hold.state().phase).toBe("holding");
	});

	test("a second press while holding does not restart the clock", () => {
		const r = rig();
		r.hold.pointerDown();
		r.advance(500);
		r.hold.pointerDown();
		r.advance(200);
		expect(r.done()).toBe(1);
	});

	test("completing, then confirming, then pressing again fires once until reset", () => {
		const r = rig();
		r.hold.pointerDown();
		r.advance(HOLD_MS);
		r.hold.confirm();
		r.hold.pointerDown();
		r.advance(HOLD_MS * 3);
		expect(r.done()).toBe(1);
		r.hold.reset();
		expect(r.hold.state().phase).toBe("idle");
		r.hold.pointerDown();
		r.advance(HOLD_MS);
		expect(r.done()).toBe(2);
	});

	test("dispose stops a hold in flight", () => {
		const r = rig();
		r.hold.pointerDown();
		r.hold.dispose();
		r.advance(HOLD_MS * 2);
		expect(r.done()).toBe(0);
	});

	test("a custom duration is honoured", () => {
		const r = rig(50);
		r.hold.pointerDown();
		r.advance(50);
		expect(r.done()).toBe(1);
	});
});
