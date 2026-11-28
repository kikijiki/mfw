import { describe, expect, test } from "bun:test";
import { judgeMotionCpu } from "../../../../../tools/motion-cpu-budget";

/** Shares of one core, window by window. */
describe("the motion check's CPU budget", () => {
	test("the two runs that failed the old absolute limit pass when the page idles at its share", () => {
		for (const moving of [0.0311, 0.0319]) {
			const r = judgeMotionCpu(
				[0.011, 0.012, 0.0115, 0.0108, 0.0121],
				[moving, moving, moving, moving, moving],
			);
			expect(r.ok).toBe(true);
		}
	});

	test("animation that costs more than the budget over the still page fails", () => {
		const r = judgeMotionCpu(
			[0.01, 0.01, 0.01, 0.01, 0.01],
			[0.045, 0.046, 0.044, 0.047, 0.045],
		);
		expect(r.ok).toBe(false);
		expect(r.detail).toContain("3.50%");
	});

	test("one or two noisy windows decide nothing, either way", () => {
		expect(
			judgeMotionCpu(
				[0.01, 0.01, 0.01, 0.01, 0.01],
				[0.02, 0.02, 0.2, 0.3, 0.02],
			).ok,
		).toBe(true);
		expect(
			judgeMotionCpu(
				[0.2, 0.01, 0.3, 0.01, 0.01],
				[0.06, 0.06, 0.06, 0.06, 0.06],
			).ok,
		).toBe(false);
	});

	test("a busy still page cannot excuse any amount: the total has a ceiling", () => {
		const r = judgeMotionCpu(
			[0.09, 0.09, 0.09, 0.09, 0.09],
			[0.1, 0.1, 0.1, 0.1, 0.1],
		);
		expect(r.ok).toBe(false);
		expect(r.detail).toContain("ceiling");
	});

	test("no measurement is a failure, never a pass", () => {
		expect(judgeMotionCpu([], []).ok).toBe(false);
		expect(judgeMotionCpu([0.01], [0.01]).ok).toBe(false);
		expect(judgeMotionCpu([0, 0, 0, 0, 0], [Number.NaN, 0, 0, 0, 0]).ok).toBe(
			false,
		);
	});
});
