import type { PresenceInput as ServerPresence } from "@mfw/daemon/lead/types";
import type { FaceState } from "../motion/faces";

/**
 * The lead's mood, from the records (LEAD-PLAN 3.1). A pure function: the
 * server sends the counts (`lead.glance` `presence`), the browser adds the one
 * thing only it knows, whether the live channel is up.
 *
 * Not a claim about work. "Watching 2 agents work" counts runs the host holds;
 * nothing here says a run is going well.
 */
export type LiveState = "connected" | "reconnecting" | "offline";

export type PresenceMood =
	| "offline"
	| "off"
	| "stuck"
	| "paused"
	| "thinking"
	| "watching"
	| "resting";

export interface PresenceInput extends Omit<ServerPresence, "brain"> {
	brain?: ServerPresence["brain"] | undefined;
	live: LiveState;
}

export interface Presence {
	mood: PresenceMood;
	/** A warm ring: something waits for the owner. Orthogonal to the mood. */
	waiting: boolean;
	/** The face to draw. */
	face: FaceState;
	/** The state in words, to sit beside the face: "has a question for you". */
	words: string;
}

const agents = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`;

/**
 * The first match wins: offline, off, stuck, paused, thinking, watching,
 * resting. Offline beats everything: while the channel is down every other
 * count is stale, and the face says so rather than guessing.
 */
export function presenceOf(input: PresenceInput): Presence {
	const waiting = input.actItems > 0;
	const { brain } = input;
	const mood = moodOf(input, brain);
	// A spending pause freezes work, and may have put the lead on hold itself: it is said over every mood but a broken one.
	const pause =
		waiting &&
		input.spendPause === true &&
		mood !== "offline" &&
		mood !== "off" &&
		mood !== "stuck";
	const asks = waiting && (mood === "watching" || mood === "resting");
	return {
		mood,
		waiting,
		face: faceFor(mood, asks || pause),
		words: pause
			? "waiting for you at a spending limit"
			: wordsFor(mood, asks, input),
	};
}

function moodOf(
	input: PresenceInput,
	brain: PresenceInput["brain"],
): PresenceMood {
	if (input.live === "offline") return "offline";
	if (!brain?.enabled) return "off";
	if (brain.state === "failed" || input.breakerOpen || input.stuckItem)
		return "stuck";
	if (brain.state === "paused") return "paused";
	if (
		brain.state === "turn" ||
		input.chatPending > 0 ||
		input.directionsOpen > 0
	)
		return "thinking";
	if (input.liveRuns > 0) return "watching";
	return "resting";
}

function faceFor(mood: PresenceMood, asks: boolean): FaceState {
	if (asks) return "waiting";
	switch (mood) {
		case "offline":
		case "off":
			return "offline";
		case "stuck":
			return "stuck";
		case "paused":
			return "paused";
		case "thinking":
			return "thinking";
		case "watching":
			return "working";
		case "resting":
			return "asleep";
	}
}

function wordsFor(
	mood: PresenceMood,
	asks: boolean,
	input: PresenceInput,
): string {
	if (asks)
		return input.actItems === 1
			? "has a question for you"
			: `has ${input.actItems} things for you`;
	switch (mood) {
		case "offline":
			return "can't reach the daemon";
		case "off":
			return "no lead is set up here";
		case "stuck":
			return "stuck, needs a hand";
		case "paused":
			return "paused by you";
		case "thinking":
			return "thinking…";
		case "watching":
			return `watching ${agents(input.liveRuns)} work`;
		case "resting":
			return "resting, will wake if anything happens";
	}
}
