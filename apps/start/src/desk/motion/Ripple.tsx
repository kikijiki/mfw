import { useCallback, useEffect, useRef, useState } from "react";
import { rippleBudget } from "./beat";
import { useReducedMotion } from "./useReducedMotion";

export interface RippleProps {
	/** The beat counter from `useBeat()` (`beats[key]`). Each rise plays one ripple; 0 plays none. */
	beat: number;
	/** Where, in the parent SVG's units. */
	cx?: number;
	cy?: number;
	/** Starting radius; the ripple grows to about 3.5 times it. */
	r?: number;
}

/**
 * One ring that opens from a node when ONE real agent event happened (a beat).
 * It is an SVG `<circle>`: put it inside the node's `<g>`. It never plays on
 * a timer, plays at most `MAX_RIPPLES` (6) at once on the page, and under
 * reduced motion it draws nothing (the trail tick and the words carry it).
 */
export function Ripple({ beat, cx = 0, cy = 0, r = 11 }: RippleProps) {
	const reduced = useReducedMotion();
	const [playing, setPlaying] = useState<number | null>(null);
	const held = useRef(false);
	const release = useCallback(() => {
		if (held.current) rippleBudget.release();
		held.current = false;
	}, []);

	useEffect(() => {
		if (beat <= 0 || reduced) return;
		release();
		if (!rippleBudget.acquire()) {
			setPlaying(null);
			return;
		}
		held.current = true;
		setPlaying(beat);
	}, [beat, reduced, release]);
	useEffect(() => release, [release]);

	if (playing === null || playing !== beat) return null;
	return (
		<circle
			key={playing}
			className="dk-ripple dk-mo"
			cx={cx}
			cy={cy}
			r={r}
			onAnimationEnd={() => {
				release();
				setPlaying(null);
			}}
		/>
	);
}

/** The landing ring: a thing got done on host evidence, once, 900 ms. Needs that evidence: the caller's rule. */
export function LandRing({
	play,
	cx = 0,
	cy = 0,
	r = 12,
}: {
	play: number;
	cx?: number;
	cy?: number;
	r?: number;
}) {
	const reduced = useReducedMotion();
	const [shown, setShown] = useState<number | null>(null);
	useEffect(() => {
		if (play > 0 && !reduced) setShown(play);
	}, [play, reduced]);
	if (shown === null || shown !== play) return null;
	return (
		<circle
			key={shown}
			className="dk-land dk-mo"
			cx={cx}
			cy={cy}
			r={r}
			onAnimationEnd={() => setShown(null)}
		/>
	);
}

/** The warm halo on a node that waits for you. Static under reduced motion (a faint ring). */
export function Halo({
	cx = 0,
	cy = 0,
	r = 14,
}: {
	cx?: number;
	cy?: number;
	r?: number;
}) {
	return <circle className="dk-halo dk-mo" cx={cx} cy={cy} r={r} />;
}
