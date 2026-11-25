/**
 * The activity waveform's levels. HONEST by construction: a level is a pure
 * function of one real event count, with no smoothing, no interpolation, no
 * noise and no idle animation. A quiet bucket is 0, and an all-quiet series is
 * a flat line. (The prototype drew random heights on a timer; that was a
 * stand-in for exactly the thing this refuses to fake.)
 */

/** The ceiling of a bar's scale: the busiest bucket, but never less than this, so one lone event is not a full-height bar. */
export const WAVE_MIN_CEILING = 4;

export function waveLevels(
	counts: readonly number[],
	ceiling?: number,
): number[] {
	const clean = counts.map((c) =>
		Number.isFinite(c) && c > 0 ? Math.floor(c) : 0,
	);
	const top = Math.max(ceiling ?? 0, WAVE_MIN_CEILING, ...clean);
	return clean.map((c) => (c === 0 ? 0 : c / top));
}

/** The text equivalent: what a screen reader (and the title) says. */
export function waveSummary(counts: readonly number[], unit: string): string {
	const total = counts.reduce((a, c) => a + (c > 0 ? Math.floor(c) : 0), 0);
	if (total === 0) return `No activity ${unit}`;
	return `${total} ${total === 1 ? "event" : "events"} ${unit}`;
}
