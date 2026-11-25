/**
 * The face vocabulary. One table: the states, the words that name them, where
 * the eyes look, and the SHAPE cue each one carries besides colour (the design
 * rule: status is never colour alone; the state is also named in words beside
 * the face, and `FACE_WORD` is those words).
 */

/** The lead's states (design: "9 states"; `room` is a variant, see `Face`). */
export const FACE_STATES = [
	"waiting",
	"working",
	"thinking",
	"listening",
	"speaking",
	"asleep",
	"paused",
	"stuck",
	"offline",
] as const;
export type FaceState = (typeof FACE_STATES)[number];

export function isFaceState(x: unknown): x is FaceState {
	return FACE_STATES.includes(x as FaceState);
}

interface FaceLook {
	/** The state, in words, as the design's `STATE_WORDS` (the count-bearing ones are the caller's). */
	word: string;
	/** The shape that says it without colour. */
	cue: string;
	/** Where the eyes rest: -1..1 on each axis (right and down are positive). */
	gaze: { x: number; y: number };
	/** Only these states blink, breathe and rest as "alive". */
	alive: boolean;
}

export const FACE_LOOK: Record<FaceState, FaceLook> = {
	waiting: {
		word: "has a question for you",
		cue: "a ring around the face",
		gaze: { x: 0, y: 0 },
		alive: true,
	},
	working: {
		word: "watching the agents work",
		cue: "eyes turned to the screen",
		gaze: { x: 1, y: 0.1 },
		alive: true,
	},
	thinking: {
		word: "thinking",
		cue: "eyes up and away, three dots",
		gaze: { x: -0.6, y: -1 },
		alive: true,
	},
	listening: {
		word: "listening",
		cue: "a ring that opens and closes",
		gaze: { x: 0, y: 0.2 },
		alive: true,
	},
	speaking: {
		word: "speaking",
		cue: "a moving mouth",
		gaze: { x: 0, y: 0 },
		alive: true,
	},
	asleep: {
		word: "resting, will wake if anything happens",
		cue: "closed eyes, a paler face",
		gaze: { x: 0, y: 0 },
		alive: false,
	},
	paused: {
		word: "paused by you",
		cue: "closed eyes and two bars",
		gaze: { x: 0, y: 0 },
		alive: false,
	},
	stuck: {
		word: "stuck, needs a hand",
		cue: "flat eyes and a crooked mouth",
		gaze: { x: 0, y: 0 },
		alive: false,
	},
	offline: {
		word: "can't reach the daemon",
		cue: "an empty outline",
		gaze: { x: 0, y: 0 },
		alive: false,
	},
};

/** An agent's small face: the design's four, drawn with the same eyes. */
export const AGENT_STATES = ["working", "asks", "stuck", "finished"] as const;
export type AgentState = (typeof AGENT_STATES)[number];

export const AGENT_WORD: Record<AgentState, string> = {
	working: "working",
	asks: "asking you",
	stuck: "stuck",
	finished: "finished its turn",
};

export const AGENT_CUE: Record<AgentState, string> = {
	working: "open eyes",
	asks: "a ring around the face",
	stuck: "flat eyes",
	finished: "closed eyes",
};

/**
 * The identity cue of an agent: a letter on a small tab, so two agents that
 * differ only by harness are told apart by shape, never by hue. Unknown
 * harnesses get the first letter of their name.
 */
export function harnessLetter(harness: string): string {
	// The first code point, never half of an emoji's surrogate pair.
	const first = Array.from(harness.trim())[0] ?? "";
	return first === "" ? "?" : first.toUpperCase();
}
