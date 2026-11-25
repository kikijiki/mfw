import { cx } from "../ui/cx";
import { waveLevels, waveSummary } from "./wave";

export interface WaveformProps {
	/** One REAL event count per bucket, oldest first (a run's buckets from the host). */
	counts: readonly number[];
	/** The time the buckets span, for the text equivalent: "in the last 30 minutes". */
	unit?: string;
	/** Pixel height of the tallest bar. */
	height?: number;
	/** Pixels per bar (the gap is the same). */
	bar?: number;
	className?: string;
}

/**
 * The activity waveform: one bar per bucket, its height the share of the
 * busiest bucket. It moves only when a count changes; with no events it is a
 * flat line, and nothing here ever animates on its own. The text equivalent
 * names the total, so the bars are never the only signal.
 */
export function Waveform({
	counts,
	unit = "recently",
	height = 20,
	bar = 2,
	className,
}: WaveformProps) {
	const levels = waveLevels(counts);
	const summary = waveSummary(counts, unit);
	const quiet = levels.every((l) => l === 0);
	const w = bar * 2;
	return (
		<svg
			className={cx("dk-wave", className)}
			data-quiet={quiet ? "" : undefined}
			width={Math.max(levels.length, 1) * w}
			height={height}
			viewBox={`0 0 ${Math.max(levels.length, 1) * w} ${height}`}
			role="img"
			aria-label={summary}
		>
			{levels.map((l, i) => {
				const h = l === 0 ? 1 : Math.max(2, Math.round(l * height));
				return (
					<rect
						// biome-ignore lint/suspicious/noArrayIndexKey: buckets are positional
						key={i}
						className="dk-wave__bar"
						data-last={i === levels.length - 1 && l > 0 ? "" : undefined}
						data-level={l === 0 ? "0" : undefined}
						x={i * w}
						y={height - h}
						width={bar}
						height={h}
						rx={bar / 2}
					/>
				);
			})}
		</svg>
	);
}
