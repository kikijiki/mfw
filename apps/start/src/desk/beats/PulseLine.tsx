import { Waveform } from "../motion";

/**
 * The pulse of the desks: every host-recorded event, in the same buckets as
 * the agents' strips (`useDeskPulse`). It is what the meeting view's pulse
 * line and the Home strip draw (the meeting view updates it at half rate).
 *
 * Motion only: a count of events, never a word an agent wrote. Quiet is a flat
 * line; with the live channel down it freezes and dims, like every strip.
 */
export function PulseLine({
	counts,
	frozen = false,
	still = false,
	label = "all desks",
	height = 16,
}: {
	counts: readonly number[];
	frozen?: boolean;
	still?: boolean;
	/** Whose pulse this is, for the text equivalent. Host-written words only. */
	label?: string;
	height?: number;
}) {
	return (
		<span className="dk-pulse" data-frozen={frozen ? "" : undefined}>
			<Waveform
				counts={counts}
				unit={`in the last 12 minutes (${label})`}
				frozen={frozen}
				still={still}
				height={height}
			/>
		</span>
	);
}
