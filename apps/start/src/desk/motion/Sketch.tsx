import { useEffect, useMemo, useState } from "react";
import { useReducedMotion } from "./useReducedMotion";

/** The pointing circle: a hand-drawn loop that does not quite close. Deterministic, so the same node always gets the same loop. */
export function sketchPath(radius: number): string {
	const pts: string[] = [];
	for (let i = 0; i <= 26; i++) {
		const a = -2 + (i / 24) * Math.PI * 2;
		const r =
			radius + Math.sin(i * 1.3) * (radius * 0.06) + i * (radius * 0.0035);
		pts.push(
			`${(Math.cos(a) * r * 1.12).toFixed(1)} ${(Math.sin(a) * r).toFixed(1)}`,
		);
	}
	return `M${pts.join("L")}`;
}

/** How long it stays: 620 ms draw, then it holds and fades at 3.4 s. */
export const SKETCH_LIFE_MS = 4000;

export interface SketchProps {
	/** Raise this number to draw the circle ("look at this"). 0 draws none. */
	play: number;
	cx?: number;
	cy?: number;
	radius?: number;
	/** Called when it has faded and left the DOM. */
	onDone?: () => void;
}

/**
 * "Look at this": an SVG path drawn around a node when the lead cites it or
 * the owner points at it. `pathLength="1"` makes the draw pure CSS, with no
 * measuring. Under reduced motion a static ring is shown for the same time,
 * without the draw or the fade.
 */
export function Sketch({
	play,
	cx = 0,
	cy = 0,
	radius = 26,
	onDone,
}: SketchProps) {
	const reduced = useReducedMotion();
	const [shown, setShown] = useState<number | null>(null);
	const d = useMemo(() => sketchPath(radius), [radius]);

	useEffect(() => {
		if (play <= 0) return;
		setShown(play);
		const t = setTimeout(() => {
			setShown(null);
			onDone?.();
		}, SKETCH_LIFE_MS);
		return () => clearTimeout(t);
	}, [play, onDone]);

	if (shown === null || shown !== play) return null;
	return (
		<path
			key={shown}
			className="dk-sketch dk-mo"
			data-static={reduced ? "" : undefined}
			d={d}
			pathLength={1}
			transform={`translate(${cx} ${cy})`}
		/>
	);
}
