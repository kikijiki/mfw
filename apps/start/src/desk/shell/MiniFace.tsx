import { Face } from "../motion";
import type { FaceState as MotionFace } from "../motion/faces";
import { cx } from "../ui/cx";
import type { FaceState } from "./deskStrip";

/** The strip's states, drawn by the real face. */
export const DRAWN: Record<FaceState, MotionFace> = {
	resting: "asleep",
	working: "working",
	waiting: "waiting",
	thinking: "thinking",
	paused: "paused",
	stuck: "stuck",
	// A desk with no lead set up is not a lost connection: it is a face at rest, its tab says "no lead".
	off: "asleep",
};

const PX = { s: 20, m: 28, l: 58 } as const;

/**
 * A lead's face in the chrome, drawn by the motion step's `<Face>` with its
 * loops off (a row of tabs must not breathe). The state is in its SHAPE (eyes
 * open, closed, dropped, a ring when it waits on you), and the words for it
 * travel beside it. Decorative: `aria-hidden`.
 */
export function MiniFace({
	state,
	size = "s",
	ring = false,
	className,
}: {
	state: FaceState;
	size?: "s" | "m" | "l";
	/** Notes wait here: the ring, whatever the face's own shape says. */
	ring?: boolean;
	className?: string;
}) {
	return (
		<span
			aria-hidden="true"
			className={cx("dk-miniface", className)}
			data-s={state}
			data-size={size}
			data-ring={ring ? "" : undefined}
		>
			<Face state={DRAWN[state]} size={PX[size]} ring={ring} still />
		</span>
	);
}

/**
 * Home's mark: three solid dots, the prototype's "room" glyph. It is a logo for
 * the place, not a readout: each lead's own state is on its own tab, in its
 * face, and the notes count is on the pile.
 */
export function RoomDots() {
	return (
		<span className="dk-roomdots" aria-hidden="true">
			<i />
			<i />
			<i />
		</span>
	);
}
