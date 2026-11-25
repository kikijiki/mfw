/**
 * The only 4xx sentences the desk will show as the host's own words. The daemon
 * and the API throw these exact strings (never text built from a call's data),
 * and the web shows a server message only when it is one of them: anything else
 * that comes back, whatever its code says, becomes a generic line. A message can
 * therefore never carry an id, a path or an agent's text into a note.
 */
export const PLAIN = {
	cardGone: "That note is no longer there. I have refreshed the list.",
	cardStale:
		"That merge is no longer waiting for an answer. I have refreshed the note.",
	cardIncomplete:
		"This note carries an incomplete commit, so it cannot be approved as shown. Ask the lead to raise it again.",
	mergeNotWaiting: "That merge is no longer waiting for an answer.",
	mergeJobGone: "That merge job is gone.",
	branchMoved: "The branch moved since I looked. I’ve refreshed the note.",
	taskClaimed: "An agent is still working on that task, so I left it alone.",
	taskUnlanded:
		"That task has work that has not landed yet, so I left it alone.",
	taskGone: "That task is gone.",
} as const;

export const PLAIN_SENTENCES: ReadonlySet<string> = new Set(
	Object.values(PLAIN),
);
