/**
 * How mfw says a figure that holds its own estimate, in one place. An estimate
 * is always given apart from what was measured, as mfw's, with the reason, and
 * is never marked as seen. Pure, so the pages use the same words.
 *
 * Every reader of a spend figure that can hold one is listed, with how it says
 * so, in `apps/start/src/server/spend-estimate-printers.test.ts`.
 */

/** The one reason mfw estimates a charge. */
export const NO_PRICE = "RunPod listed no price";

/** An estimate large enough to be said: half a cent. */
export const isEstimate = (usd: number | null | undefined): usd is number =>
	typeof usd === "number" && usd >= 0.005;

/** Said after a figure that holds an estimate of `amount`. */
export const ofItEstimated = (
	amount: string,
	whose: "my" | "mfw’s" = "mfw’s",
): string => `${amount} of it is ${whose} estimate: ${NO_PRICE}`;

/** A budget as the lead is told of it: the estimate in it is named apart. */
export function budgetReading(b: {
	key: string;
	used: number;
	limit: number;
	unit: string;
	estimated?: number;
	phase?: string;
}): string {
	const n = (v: number) => (b.unit === "usd" ? v.toFixed(2) : String(v));
	const notes = [
		...(b.phase ? [b.phase] : []),
		...(isEstimate(b.estimated) ? [ofItEstimated(n(b.estimated))] : []),
	];
	return `${b.key} ${n(b.used)}/${b.limit} ${b.unit}${notes.length ? ` (${notes.join("; ")})` : ""}`;
}

/**
 * The rental time an estimate in a figure was charged for, as recorded at each
 * charge. Not all of the time between the two need be estimated.
 */
export interface EstimateCover {
	from: number;
	to: number;
	/** It starts before the window the estimate is counted in. */
	earlier: boolean;
}

/** Where in rental time an estimate of `amount` lies. Recorded facts, no cause. */
export function coverWords(
	cover: EstimateCover,
	amount: string,
	when: (ms: number) => string,
): string {
	// Times are said to the minute: two ends in one would read as no time at all.
	const minute = (ms: number) => Math.floor(ms / 60_000);
	const span =
		minute(cover.from) === minute(cover.to)
			? `less than a minute of rental time, at ${when(cover.from)}`
			: `rental time between ${when(cover.from)} and ${when(cover.to)}`;
	const placed = `My estimate of ${amount} is for ${span}.`;
	return cover.earlier
		? `${placed} That starts before this period, so time from before the period is in this figure.`
		: placed;
}
