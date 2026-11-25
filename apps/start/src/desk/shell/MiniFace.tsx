import { cx } from "../ui/cx";
import type { FaceState } from "./deskStrip";

/**
 * The lead's face, small. A plain stand-in for the motion step's `<Face>`:
 * a circle with two eyes whose SHAPE carries the state (round eyes working or
 * waiting, closed lines resting or on hold, dropped eyes stopped, an outline
 * with no eyes when there is no lead), so the state never rests on colour
 * alone. The words for it travel beside it (`aria-label` on the tab).
 * Decorative: `aria-hidden`.
 */
export function MiniFace({
	state,
	size = "s",
	className,
}: {
	state: FaceState;
	size?: "s" | "m" | "l";
	className?: string;
}) {
	return (
		<span
			aria-hidden="true"
			className={cx("dk-face", className)}
			data-s={state}
			data-size={size}
		/>
	);
}
