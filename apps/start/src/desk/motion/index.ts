/** The desk's motion primitives. Import from here; the files are an implementation detail. See README.md. */
export { AgentMark, type AgentMarkProps } from "./AgentMark";
export { BEAT_WINDOW_MS, MAX_RIPPLES } from "./beat";
export { Face, type FaceProps } from "./Face";
export {
	AGENT_CUE,
	AGENT_STATES,
	AGENT_WORD,
	type AgentState,
	FACE_LOOK,
	FACE_STATES,
	type FaceState,
	harnessLetter,
	isFaceState,
} from "./faces";
export {
	MOTION_CHOICES,
	MOTION_KEY,
	MOTION_LABEL,
	type MotionChoice,
	parseMotionChoice,
	resolveReduced,
} from "./motionPref";
export { Halo, LandRing, Ripple, type RippleProps } from "./Ripple";
export { Sketch, type SketchProps, sketchPath } from "./Sketch";
export { type Beats, useBeat } from "./useBeat";
export {
	type MotionPreference,
	useMotionPreference,
	useReducedMotion,
} from "./useReducedMotion";
export { subscribeHidden } from "./visibility";
export { Waveform, type WaveformProps } from "./Waveform";
export { waveLevels, waveSummary } from "./wave";
