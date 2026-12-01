/**
 * What holds merges, and what lets go of them: read off the host's live state,
 * and said in one place, so no note about a red branch or a new check can say
 * something another one contradicts. `recovery` is the merge queue's own rule
 * for what a red branch still lets through.
 */

/** The only work a red branch lets merge: the recorded repair run's, else the
 *  work of the task named as what broke it. Null: nothing, as for a red about
 *  another branch than work lands on, which nothing let through could reach. */
export function recovery(
	red: {
		escalated?: boolean;
		repairRunId?: string;
		causeTaskId?: string;
		/** The branch it is about; absent on a record that names none. */
		branch?: string;
	},
	selfRepair: boolean,
	/** The branch work lands on; null when it is not recorded. */
	landsOn: string | null,
): { run: string } | { task: string } | null {
	if (red.escalated || !selfRepair) return null;
	if (red.branch !== undefined && landsOn !== null && red.branch !== landsOn)
		return null;
	if (red.repairRunId) return { run: red.repairRunId };
	return red.causeTaskId ? { task: red.causeTaskId } : null;
}

export interface HoldFacts {
	/** Null while the branch is not marked red. */
	red: {
		escalated: boolean;
		selfRepair: boolean;
		/** Which of `recovery`'s answers holds. */
		admits: "run" | "task" | null;
		/** The checks it is red for, as lines: data. */
		checks: string;
		/** It is red about a branch work no longer lands on. */
		otherBranch: boolean;
	} | null;
	/** The project checks never seen passing, as lines: data. Every merge has
	 *  to pass them. Null: none. */
	newProject: string | null;
	/** Another checkout holds every merge (`checkoutHold`). */
	elsewhere: boolean;
}

export const HOLDS_NOTHING: HoldFacts = {
	red: null,
	newProject: null,
	elsewhere: false,
};

type Red = NonNullable<HoldFacts["red"]>;

/** True after a sweep that was skipped too, and of an earlier version's row
 *  mfw cannot run. */
export const RED =
	"I hold the branch as red: I have not seen what it is red for pass on it since that was found failing.";

/** Said of a hold on every merge, by a note about something else. */
const ELSEWHERE = "Another checkout holds every merge too: see its note.";

const OTHER_BRANCH =
	"It is red about a branch I no longer land on: only a pass there, or Stop, lifts it.";

const admitted = (red: Red): string => {
	if (red.otherBranch) return "I merge nothing while it is red.";
	if (red.admits === "run")
		return "While it is red, the one thing I will merge is the repair run I recorded: if that run does not merge, nothing does.";
	if (red.admits === "task")
		return "While it is red, I will merge only work on the one task I traced it to.";
	if (red.escalated)
		return "They have failed sweep after sweep, so I merge nothing while it is red, a repair included.";
	return red.selfRepair
		? "I could not trace it to one task, so I merge nothing while it is red."
		: "Self-repair is off, so I merge nothing while it is red.";
};

/** The only two things that lift it (`Maintenance`). */
const LIFTS = [
	"It lifts when my sweep sees the checks it is red for pass, after a commit of your own or a merge it lets through.",
	"Or at once, when you press “Stop requiring this check” on this note for every check it is red for: that ends the check everywhere it is required.",
	"Nothing else lifts it: not archiving, editing or deleting a task, nor taking the check off one or out of the settings.",
];

/** Said when something besides the red branch holds merges too. */
const alsoNew = (red: Red): string[] => [
	"Every merge, a repair’s included, also has to pass each project check the branch has never passed.",
	"Taking those never-passed checks out does not lift the pause.",
	red.admits
		? "If one is wrong, take it out all the same: while it stays, a repair that fails it cannot merge."
		: "Nor does it let anything merge here: what the branch is red for has to pass or be stopped as well.",
	"Stopping only what the branch is red for lifts the pause, but every merge still has to pass the never-passed checks.",
];

/** Said by the note about new checks while a task mfw filed for them is open. */
const FILED_WAITS =
	"While the branch is red, the task I filed cannot merge either.";

/**
 * Said last by a note about the Codex login while the branch is red. Such a
 * note says what goes on by itself and when nothing need be done: of the login
 * only, never of merges, which only `holdSay` speaks of.
 */
export const besideRed = (red: boolean): string[] =>
	red
		? [
				"All of that is about the Codex login alone. The branch is red too: its own note says what holds merges and what lifts it.",
			]
		: [];

/** What holds the whole merge queue, as the review screen says it. */
export type QueuePause =
	| { by: "checkout" }
	/** `branch`: the one the red is about, when its record names it: data. */
	| { by: "red"; branch: string | null };

/** What a merge of ordinary work faces now (`MergeQueue.landingNow`). */
export interface LandingNow {
	/** Another checkout holds every merge. */
	elsewhere: boolean;
	red: boolean;
	/** Why a landing nobody clicked waits for the owner's answer; null: it
	 *  does not. */
	asks: "never_accepted" | "prefix_changed" | "no_accepted_check" | null;
	/** Some finished work keeps failing to land (`landing-block.ts`). */
	stuck: boolean;
}

const ASKS: Record<NonNullable<LandingNow["asks"]>, string> = {
	never_accepted:
		"Until you answer, nothing lands unless you approve it on its review screen.",
	prefix_changed:
		"Until you answer, nothing lands unless you approve it on its review screen.",
	no_accepted_check:
		"Until you answer, work with no accepted check of its own lands only if you approve it on its review screen.",
};

const RED_TOO =
	"The branch is red too: its own note says what holds merges and what lifts it.";

/** Said by a note about something else while a landing keeps failing. */
const STUCK = "Some work keeps failing to land: see its note.";

const GOES_ON =
	"Merges go on meanwhile: mfw runs what you accepted beside what is saved.";

/**
 * Whether work lands, as a note about the project's checks says it. `waiting`:
 * merges already wait for that note's answer.
 */
export function projectSay(now: LandingNow, waiting: boolean): string[] {
	return [
		...(waiting
			? ["Merges wait for your one answer."]
			: now.asks
				? [ASKS[now.asks]]
				: now.red || now.elsewhere || now.stuck
					? []
					: [GOES_ON]),
		...(now.red ? [RED_TOO] : []),
		...(now.elsewhere ? [ELSEWHERE] : []),
		...(now.stuck ? [STUCK] : []),
	];
}

/** Whether finished work keeps landing: nothing holds it, nothing is stuck. */
export const worksLand = (now: LandingNow): boolean =>
	!now.elsewhere && !now.red && !now.asks && !now.stuck;

/** Whether work lands, as a note says it that only the lead is stuck.
 *  `waits`: its own words for what waits on the lead. */
export function agentsSay(now: LandingNow, waits: string): string {
	return worksLand(now)
		? `Agents keep working and finished work keeps landing; ${waits}.`
		: [
				`Agents keep working; ${waits}.`,
				...(now.red ? [RED_TOO] : []),
				...(now.elsewhere ? [ELSEWHERE] : []),
				...(now.stuck ? [STUCK] : []),
				...(now.asks
					? [
							"Merges wait on this project’s checks too: that note says what answers it.",
						]
					: []),
			].join(" ");
}

/** What a note says of a red branch: `says` ends the note's own reason, and
 *  `rows` stand right under it, each short enough to be read at a glance. */
export interface HoldSay {
	says: string[];
	rows: { label: string; value: string }[];
}

/**
 * Why merges wait on a red branch, what it still lets through, and what lifts
 * it. With a never-passed project check too, both are named, and what each way
 * out does. Empty while the branch is not red: then only the checks themselves
 * hold anything, and the note about them says so. `filed`: the note speaks of
 * an open task mfw filed.
 */
export function holdSay(hold: HoldFacts, filed = false): HoldSay {
	const red = hold.red;
	if (!red) return { says: [], rows: [] };
	return {
		says: [
			RED,
			admitted(red),
			...(red.otherBranch ? [OTHER_BRANCH] : []),
			...(hold.elsewhere ? [ELSEWHERE] : []),
			...(filed ? [FILED_WAITS] : []),
		],
		rows: [
			{ label: "To lift the pause", value: LIFTS.join(" ") },
			...(hold.newProject === null
				? []
				: [
						{
							label: "Never-passed project checks",
							value: alsoNew(red).join(" "),
						},
					]),
		],
	};
}
