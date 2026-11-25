import { cx } from "../ui/cx";
import { Face } from "./Face";
import {
	AGENT_WORD,
	type AgentState,
	type FaceState,
	harnessLetter,
} from "./faces";

/** An agent's state drawn with the lead's eyes: it works, asks, is stuck, or finished. */
const AGENT_FACE: Record<AgentState, FaceState> = {
	working: "working",
	asks: "waiting",
	stuck: "stuck",
	finished: "asleep",
};

export interface AgentMarkProps {
	/** The harness (or any identity word): its first letter rides on the mark. */
	harness: string;
	/** The agent's display name, for the accessible name and the optional visible text. */
	name?: string;
	state?: AgentState;
	size?: number;
	/** Print the name and the state in words beside the mark. */
	showName?: boolean;
	className?: string;
}

/**
 * An agent's small face. Never colour alone: the eyes and ring give the state,
 * the letter tab gives WHO (two agents of different harnesses differ by that
 * letter, not by hue), and the accessible name says both in words. It has no
 * loop of its own: an agent's motion is its real events, which a `Ripple` on
 * its task or a `Waveform` shows.
 */
export function AgentMark({
	harness,
	name,
	state = "working",
	size = 18,
	showName = false,
	className,
}: AgentMarkProps) {
	const who = name && name !== "" ? name : harness;
	const sentence = `${who}, ${AGENT_WORD[state]}`;
	const face = AGENT_FACE[state];
	return (
		<span
			className={cx("dk-amark", className)}
			data-state={state}
			data-harness={harness}
			role="img"
			aria-label={sentence}
		>
			<span className="dk-amark__face" aria-hidden="true">
				<Face state={face} size={size} still gaze={{ x: 0, y: 0 }} />
				<span
					className="dk-amark__tab"
					style={{ fontSize: Math.max(7, Math.round(size * 0.46)) }}
				>
					{harnessLetter(harness)}
				</span>
			</span>
			{showName ? (
				<span className="dk-amark__text" aria-hidden="true">
					{who} <i>{AGENT_WORD[state]}</i>
				</span>
			) : null}
		</span>
	);
}
