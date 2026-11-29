import { type CSSProperties, useEffect, useRef } from "react";
import { cx } from "../ui/cx";
import { blinkWhileVisible } from "./blink";
import { FACE_LOOK, type FaceState } from "./faces";
import { useReducedMotion } from "./useReducedMotion";
import { isHidden, subscribeHidden, watchOnScreen } from "./visibility";

export interface FaceProps {
	state: FaceState;
	/** Pixels, square. The lead's is 58 (88 big), a desk tab's 19 to 40. */
	size?: number;
	/** `room`: three leads at once ("all your leads"), no eyes. */
	variant?: "lead" | "room";
	/** Where the eyes look, -1..1 on each axis; defaults to the state's own. */
	gaze?: { x: number; y: number };
	/** Raise this number to nod once ("I noticed an event"). */
	nod?: number;
	/** No loops at all (breath, blink): for an agent's mark, whose motion is its real events only. */
	still?: boolean;
	/** The ring that says "this waits for you", on any face. The waiting face always has it. */
	ring?: boolean;
	/** Give it a name for assistive tech. Without one the face is decoration: the state is named in words beside it. */
	label?: string;
	className?: string;
	style?: CSSProperties;
}

/** Eye geometry per state in the 100-unit face: [rx, ry, cy]. */
function eyeShape(state: FaceState): [number, number, number] {
	switch (state) {
		case "asleep":
		case "paused":
			return [7.5, 1.6, 50];
		case "stuck":
			return [5.5, 6, 48];
		default:
			return [5.5, 10.5, 42.5];
	}
}

/**
 * The lead's face, drawn in SVG. Breath, blink and gaze are CSS: the svg
 * element breathes (a composited transform), the eyes translate by `--gx` /
 * `--gy`, and the one JS loop is the blink timer, which stops with the tab and
 * never starts under reduced motion. Status is never colour alone: every state
 * has a shape (see `FACE_LOOK[state].cue`) and a word (`.word`).
 */
export function Face({
	state,
	size = 58,
	variant = "lead",
	gaze,
	nod,
	still = false,
	ring = false,
	label,
	className,
	style,
}: FaceProps) {
	const ref = useRef<HTMLSpanElement>(null);
	const reduced = useReducedMotion();
	const look = FACE_LOOK[state];
	const g = gaze ?? look.gaze;
	const blinks = look.alive && variant === "lead" && !still && !reduced;

	// The loops pause when the tab is hidden (data-hidden) and when the face
	// is scrolled out of view (data-offscreen); the blink timer follows both.
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		let offscreen = false;
		const gates = new Set<(paused: boolean) => void>();
		const unwatch = watchOnScreen(el, (off) => {
			offscreen = off;
			for (const g of gates) g(off || isHidden());
		});
		const stopBlink = blinks
			? blinkWhileVisible(
					(closed) => {
						if (closed) el.setAttribute("data-blink", "");
						else el.removeAttribute("data-blink");
					},
					{
						subscribe: (l) => {
							gates.add(l);
							const off = subscribeHidden((hidden) => l(hidden || offscreen));
							return () => {
								gates.delete(l);
								off();
							};
						},
						isHidden: () => isHidden() || offscreen,
					},
				)
			: undefined;
		return () => {
			stopBlink?.();
			unwatch();
		};
	}, [blinks]);

	useEffect(() => {
		const el = ref.current;
		if (!el || !nod || reduced || still) return;
		el.removeAttribute("data-nod");
		void el.getBoundingClientRect();
		el.setAttribute("data-nod", "");
		const t = setTimeout(() => el.removeAttribute("data-nod"), 450);
		return () => clearTimeout(t);
	}, [nod, reduced, still]);

	const [rx, ry, cy] = eyeShape(state);
	const room = variant === "room";
	const named = label !== undefined && label !== "";
	return (
		<span
			ref={ref}
			className={cx("dk-face", "dk-mo", className)}
			data-state={state}
			data-variant={variant}
			data-still={still ? "" : undefined}
			style={
				{
					"--gx": g.x,
					"--gy": g.y,
					"--fs": `${size}px`,
					width: size,
					height: size,
					...style,
				} as CSSProperties
			}
			{...(named
				? { role: "img", "aria-label": label }
				: { "aria-hidden": true })}
		>
			{/* The art is SVG and still; what loops (the breath on the span, the dots, the ring, the mouth) is composited HTML, so ten faces do not re-lay-out an SVG tree every frame. */}
			<svg
				className="dk-face__art"
				viewBox="0 0 100 100"
				width={size}
				height={size}
				focusable="false"
				aria-hidden="true"
			>
				{room ? (
					<g>
						<circle className="dk-face__body" cx="28" cy="34" r="18" />
						<circle className="dk-face__body" cx="72" cy="34" r="18" />
						<circle
							className="dk-face__body dk-face__body--dim"
							cx="50"
							cy="72"
							r="18"
						/>
					</g>
				) : (
					<>
						<circle className="dk-face__body" cx="50" cy="50" r="50" />
						<g className="dk-face__gaze">
							{[37.5, 62.5].map((x) => (
								<g key={x}>
									<ellipse
										className="dk-face__eye"
										cx={x}
										cy={cy}
										rx={rx}
										ry={ry}
									/>
									{look.alive ? (
										<ellipse
											className="dk-face__lid"
											cx={x}
											cy={cy + 3}
											rx={rx + 1}
											ry="1.4"
										/>
									) : null}
								</g>
							))}
							{state === "stuck" ? (
								<path
									className="dk-face__mouth dk-face__mouth--crooked"
									d="M41 72 Q47 66 53 72 T61 70"
								/>
							) : state === "paused" ? (
								<g className="dk-face__bars">
									<rect x="43" y="64" width="5" height="14" rx="1.5" />
									<rect x="52" y="64" width="5" height="14" rx="1.5" />
								</g>
							) : state === "speaking" ? null : (
								<rect
									className="dk-face__mouth"
									x="42.5"
									y="72"
									width="15"
									height="2.2"
									rx="1.1"
								/>
							)}
						</g>
					</>
				)}
				{state === "waiting" || ring ? (
					<circle className="dk-face__ring" cx="50" cy="50" r="58.6" />
				) : null}
			</svg>
			{state === "speaking" ? <i className="dk-face__speak" /> : null}
			{state === "listening" ? <i className="dk-face__listen" /> : null}
			{state === "thinking" ? (
				<span className="dk-face__dots">
					<i />
					<i />
					<i />
				</span>
			) : null}
		</span>
	);
}
