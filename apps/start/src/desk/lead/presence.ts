import type { PresenceInput as ServerPresence } from "@mfw/daemon/lead/types";
import type { FaceState } from "../motion/faces";

/**
 * The lead's mood, from the records (LEAD-PLAN 3.1). A pure function: the
 * server sends the counts (`lead.glance` `presence`), the browser adds the one
 * thing only it knows, whether the live channel is up.
 *
 * "Watching 2 agents work" counts the runs that are running, and no run that is
 * being started, wrapped up or landed, or whose review waits; nothing here says
 * a run is going well.
 */
export type LiveState = "connected" | "reconnecting" | "offline";

export type PresenceMood =
	| "offline"
	| "off"
	| "stuck"
	| "paused"
	| "queued"
	| "thinking"
	| "watching"
	| "resting";

export interface PresenceInput extends Omit<ServerPresence, "brain"> {
	brain?: ServerPresence["brain"] | undefined;
	live: LiveState;
	/** The server answers meanwhile, and says it is still starting. */
	startingUp?: boolean;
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
 * The first match wins: offline, off, stuck, paused, queued, thinking,
 * watching, resting. Offline beats everything: while the channel is down every other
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
	const asks =
		waiting && (mood === "watching" || mood === "resting" || mood === "queued");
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
	// Before "thinking": an open question or direction is not being worked on.
	if (brain.waitingForLogin) return "queued";
	if (brain.state === "turn") return "thinking";
	// A review that waits is said before an open question or direction reads
	// as thinking.
	if ((input.reviewsWaiting ?? 0) > 0)
		return input.liveRuns > 0 ? "watching" : "queued";
	if (input.chatPending > 0 || input.directionsOpen > 0) return "thinking";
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
		case "queued":
			return "paused";
		case "thinking":
			return "thinking";
		case "watching":
			return "working";
		case "resting":
			return "asleep";
	}
}

/** Whose wait it is: the lead's own turn, or a finished run's review. */
function queuedWords(input: PresenceInput): string {
	const reviews = input.reviewsWaiting ?? 0;
	if (input.brain?.waitingForLogin || reviews === 0)
		return "waiting for the codex login";
	return reviews === 1
		? "a review is waiting for the codex login"
		: `${reviews} reviews are waiting for the codex login`;
}

function watchingWords(input: PresenceInput): string {
	const work = `watching ${agents(input.liveRuns)} work`;
	const reviews = input.reviewsWaiting ?? 0;
	if (reviews === 0) return work;
	return `${work}, and ${reviews === 1 ? "a review waits" : `${reviews} reviews wait`} for the codex login`;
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
			return input.startingUp ? "still starting up" : "can't reach the daemon";
		case "off":
			return "no lead is set up here";
		case "stuck":
			return "stuck, needs a hand";
		case "paused":
			return "paused by you";
		case "queued":
			return queuedWords(input);
		case "thinking":
			return "thinking…";
		case "watching":
			return watchingWords(input);
		case "resting":
			return "resting, will wake if anything happens";
	}
}
