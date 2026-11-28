/**
 * The decision of `desk-motion-check`'s CPU measurement, kept pure so it can be
 * tested. Headless Chrome with software raster spends CPU on an idle page and
 * on the check's own frame loop, and how much depends on the machine; an
 * absolute limit on the total failed by a tenth of a percent on a loaded one.
 * So what is limited is what the ANIMATION costs: the same page, still
 * (`data-motion="reduce"`) and moving, in alternating windows so that drift
 * hits both alike, and the median of each.
 */

/** The most ten animating faces may add to the still page, as a share of one core. */
export const MOTION_BUDGET = 0.03;
/** The most the moving page may take in all, however busy the still one is. */
export const MOTION_CEILING = 0.08;
/** Fewer windows of either kind than this measure nothing. */
export const MIN_WINDOWS = 5;

const median = (xs: readonly number[]): number => {
	const sorted = [...xs].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2
		? (sorted[mid] as number)
		: ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};
const percent = (x: number) => `${(x * 100).toFixed(2)}%`;

export function judgeMotionCpu(
	still: readonly number[],
	moving: readonly number[],
): { ok: boolean; detail: string } {
	if (
		still.length < MIN_WINDOWS ||
		moving.length < MIN_WINDOWS ||
		![...still, ...moving].every(Number.isFinite)
	)
		return {
			ok: false,
			detail: `not measured: ${still.length} still and ${moving.length} moving windows`,
		};
	const base = median(still);
	const total = median(moving);
	const cost = Math.max(0, total - base);
	const under = cost < MOTION_BUDGET;
	const capped = total < MOTION_CEILING;
	return {
		ok: under && capped,
		detail: `animation costs ${percent(cost)} of one core (budget ${percent(MOTION_BUDGET)}): median ${percent(total)} moving, ${percent(base)} still; total ${capped ? "under" : "OVER"} the ${percent(MOTION_CEILING)} ceiling; windows moving ${moving.map(percent).join(", ")}; still ${still.map(percent).join(", ")}`,
	};
}
