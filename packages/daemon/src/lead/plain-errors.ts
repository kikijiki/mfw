import {
	BOARD_CONFIG_SENTENCES,
	REFUSAL_SENTENCES,
} from "@mfw/board-core/refusal-text";
import { quoteData } from "./quote-data.ts";

/**
 * The only 4xx sentences the desk will show as the host's own words. The daemon
 * and the API throw these exact strings (never text built from a call's data),
 * and the web shows a server message only when it is one of them: anything else
 * that comes back, whatever its code says, becomes a generic line. A message can
 * therefore never carry an id, a path or an agent's text into a note.
 */
export const PLAIN = {
	cancelledUnknown: "Landing is cancelled.",
	cardGone: "That note is no longer there. I have refreshed the list.",
	cardStale:
		"That merge is no longer waiting for an answer. I have refreshed the note.",
	cardIncomplete:
		"This note carries an incomplete commit, so it cannot be approved as shown. Ask the lead to raise it again.",
	commitMissing: "That commit doesn’t exist here.",
	changeUnreadable:
		"I can’t read this change, so it can’t be approved. That does not mean it is empty.",
	changeUnshown:
		"Some files in this change cannot be shown. To approve it, name each of those files, and no others.",
	changeMoved:
		"The work changed after you opened it or after it was checked, so I did not approve it. Read it again.",
	historyUnreadable: "I can’t read this project’s history right now.",
	closeUnmerged: "This card has work that never landed, so I did not close it.",
	closeUnreadable:
		"I couldn’t read this card’s last work, so I did not close it. That does not mean there is none.",
	repoUnreadable:
		"I couldn’t read that from the repository. That does not mean there is nothing there.",
	cardUnknown:
		"I don’t know how to carry out what this note asks, so I left it as it is.",
	envProjectGone:
		"I can’t find this project’s folder, so I couldn’t record that answer.",
	envNotRecorded:
		"I couldn’t record that answer for the environment, so nothing new is approved. Look at the project’s environment settings.",
	runGone: "That run is gone.",
	runNotLive: "That agent is not running any more.",
	approvalUnsupported: "This agent can’t take an approval from here.",
	approvalNotWaiting: "That request is no longer waiting.",
	mergeNotWaiting: "That merge is no longer waiting for an answer.",
	mergeJobGone: "That merge job is gone.",
	landingNow: "It's landing right now. Try again in a moment.",
	awaitingLanding:
		"This is already approved and waiting to land. Reject it first to stop it.",
	taskOffBoard: "That task is no longer on the board, so mfw changed nothing.",
	cardUnreadable:
		"This task’s card cannot be read, so mfw changed nothing. Fix its file on disk, then try again.",
	cardUnsettled:
		"This task’s card cannot be read just now, so mfw changed nothing. Try again in a moment.",
	checksMoved: "The checks changed while you were looking. Review them again.",
	checksUnread:
		"You have not accepted these checks. Read them on the review screen and approve there.",
	notInReview:
		"This task is not waiting for review, so there is nothing to approve.",
	nothingToApprove: "This task has no work to approve.",
	otherAttemptPicked:
		"Another attempt was picked for this task: mfw lands that one or none until it is sent back. The review shows the picked one.",
	otherAttemptLanded:
		"Another attempt of this group has already landed, so mfw lands no other.",
	attemptNotPicked: "This attempt has not been picked, so it cannot land.",
	/** To the lead: a call that would end, cancel or go around it. */
	ownersDecision:
		"The owner’s pick or approval of this task waits, and only they end it. Say what you would change with notify_human.",
	/** To the lead, after something else ended it: new tasks made out of it
	 *  would land without the owner's look. */
	heldForOwner:
		"Later results of this task wait for the owner, so you cannot make tasks out of it. Say what you would change with notify_human.",
	/** To the owner, whose yes on an older card of the lead's would end their own decision. */
	cardOverYourDecision:
		"Not run: you picked or approved work of this task, and it still waits. End that first, or decline this card.",
	/** To the owner, after something else ended it: the card would make tasks out of it. */
	cardMakesTasksOverYou:
		"Not run: your choice for this task ended without you, so its later results wait. Decline this card, or close the task.",
	/** The same, to an API token. */
	ownersDecisionToken:
		"The owner’s pick or approval of this task waits, and only they can change or end it.",
	/** A result nobody asked the owner about, held for them. */
	waitsOnYourDecision:
		"You picked or approved work of this task before, so nothing else of it lands until you approve it.",
	approvalOutdated:
		"The task changed after you approved it, so that approval is withdrawn. Check the task, then approve again.",
	awaitingLandingClaimed:
		"This is already approved and waiting to land. Move the task to stop it.",
	branchMoved:
		"Not tried: its branch no longer holds the commit that was checked, so I will not merge it. Redo the task, or stop merging it.",
	taskClaimed: "A run on that task is still open, so I left it alone.",
	taskUnlanded:
		"That task has work that has not landed yet, so I left it alone.",
	taskGone: "That task is gone.",
	notDraft:
		"These questions do not belong to a draft any more, so I left it alone.",
	questionGone: "That question is no longer there.",
	questionChanged:
		"That question changed while you were answering it. Look at it again.",
	questionTaken:
		"The saved answers are already being acted on, so they can’t be changed now.",
	/** A re-plan the spending limit refused, by the continuation's typed reason. */
	replanOverBudget:
		"This budget is over its limit, so planning did not start. Your answers are saved.",
	replanSpendingLimit:
		"A spending limit is holding this, so planning did not start. Answer the spending note first. Your answers are saved.",
	replanFailed: "Planning did not start. Your answers are saved.",
	projectUnknown: "I don’t know that project.",
	raiseAmount: "A raise needs an amount above zero.",
	nothingRunning: "Nothing is running there to stop.",
	budgetGone: "That budget is not set any more.",
	notRedFor:
		"The branch is not red for that check any more, so I left it alone.",
	/** Any call made before the last project has been looked at. */
	stillStarting:
		"I’m still starting up, so I did nothing with that. Try again once the projects are checked and the desk is open.",
} as const;

/** The owner's pick or approval that something else ended, as its note on the
 *  desk and the review of each later result both say it. */
export const ENDED_DECISION = {
	pick: "Your pick of an attempt no longer stands",
	approval: "The run you chose to merge no longer stands",
	why: "It was ended without you closing or sending back the task, so mfw now waits for you before it lands anything of it.",
} as const;

export const PLAIN_SENTENCES: ReadonlySet<string> = new Set(
	Object.values(PLAIN),
);

/**
 * How a host sentence names a branch: the name the job or the project's
 * settings give, quoted as data; with none, no name at all. No sentence writes
 * a branch name of its own.
 */
export function branchPhrase(branch: unknown): string {
	const name = quoteData(branch, BRANCH_MAX, "repo");
	return name ? `“${name}”` : "the target branch";
}

/**
 * Fixed words chosen by codes, with nothing from the call in them: a path
 * refusal, or an error about board.yaml. Longer than the short sentences above,
 * because each carries its fix.
 */
const WITH_A_FIX: ReadonlySet<string> = new Set([
	...REFUSAL_SENTENCES,
	...Object.values(BOARD_CONFIG_SENTENCES),
]);

/** The one sentence that names something: the target branch, quoted as data. */
export function alreadyLandedSentence(targetBranch: unknown): string {
	return `This has already landed on ${branchPhrase(targetBranch)}. To undo it, revert it.`;
}

const BRANCH_MAX = 60;
const LANDED_ON =
	/^This has already landed on (?:“([^“”]+)”|the target branch)\. To undo it, revert it\.$/u;

/**
 * Whether `message` is, character for character, a sentence the host wrote: one
 * of the short ones, one that carries its fix, or the landed one. The landed one
 * counts only when what it quotes is already as the sanitiser leaves it.
 */
export function isPlainSentence(message: string): boolean {
	if (PLAIN_SENTENCES.has(message) || WITH_A_FIX.has(message)) return true;
	const landed = LANDED_ON.exec(message);
	return landed !== null && alreadyLandedSentence(landed[1]) === message;
}
