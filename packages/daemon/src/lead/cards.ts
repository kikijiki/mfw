import { quoted } from "@mfw/board-core";
import type { CodexLoginHolder } from "@mfw/core/events";
import type { ActionClass, Right } from "../brain-runtime/decision-rights.ts";
import type { SpendPause } from "../budgets.ts";
import { envReachStatement } from "../containment/dev-env-card.ts";
import {
	type HostNote,
	type HostNoteKind,
	WHOLE_DATUM,
} from "../host-notes.ts";
import type { InboxItem, InboxKind } from "../inbox.ts";
import type { BlockedBy } from "../landing-block.ts";
import { heldRuns, shownCommand } from "../landing-checks.ts";
import { ownRefusalSaid } from "../merge-approval.ts";
import { TOO_MANY_LINKS, UNFOLLOWED_LINKS } from "../merge-gate.ts";
import type { JobWait, NotNow } from "../merge-queue.ts";
import type { RepairState } from "../new-check-task.ts";
import { branchPhrase, ENDED_DECISION } from "./plain-errors.ts";
import { knownProviderName } from "./provider-names.ts";
import { quoteBlock, quoteData, sliceCodePoints } from "./quote-data.ts";
import {
	agentsSay,
	besideRed,
	HOLDS_NOTHING,
	type HoldFacts,
	type HoldSay,
	holdSay,
	type LandingNow,
	projectSay,
	RED,
} from "./red-hold.ts";
import { lastTried } from "./run-phase.ts";
import { spendPauseBody } from "./spend-pause-card.ts";

/**
 * Decision cards (LEAD-PLAN 3.4 and 3.5): the plain-language form of one inbox
 * item, built from host facts only. `describeCard` is pure and deterministic.
 *
 * Trust rules this file keeps:
 *  - every label, question, reason and consequence is a template over host
 *    facts. Nothing an agent or the lead wrote is ever read as one of them;
 *  - text an agent, the lead or the repository wrote (a question, a task
 *    title, a file path, the lead's stated reason) travels only in `quotes`,
 *    marked with who wrote it, cut to a limit and run through the claim guard.
 *    The UI renders it as plain text and never as the lead's own words;
 *  - no raw id and no provider slug appears in any templated string.
 *
 * The card never decides anything: each option names the procedure the UI
 * already calls (`id`), and the host re-checks it there.
 */

/** What an option does. The UI maps each id to an existing procedure; `open` and `dismiss` are not decisions. */
export const CARD_ACTION_IDS = [
	"approve",
	"decline",
	"approve_run",
	"decline_run",
	"answer",
	"retry_merge",
	"send_to_ready",
	"abandon_merge",
	"reset_breaker",
	"reset_circuit",
	"stop_remote",
	"confirm_gone",
	"raise_cap",
	"continue_once",
	"stop_run",
	"open",
	"dismiss",
	"later",
] as const;
export type CardActionId = (typeof CARD_ACTION_IDS)[number];

/**
 * The notes whose approval the host can refuse. Each can be set aside ("Not
 * now"): nothing is approved or declined, the note leaves the desk and stays
 * among the notes. It is never hidden, and a new request under the same note
 * brings it back.
 */
export const DEFERRABLE_KINDS: ReadonlySet<string> = new Set([
	"brain_decision",
	"approval_pending",
	"needs_answer",
	"merge_parked",
]);

const NOT_NOW: CardOption = {
	id: "later",
	label: "Not now",
	consequence:
		"Sets this note aside. Nothing is approved and nothing is declined, and whatever waits on it keeps waiting. It stays in your notes, marked set aside.",
	done: "Set aside. Nothing was approved or declined. It is in your notes.",
};

export interface CardOption {
	id: CardActionId;
	/** The button: "Yes, go ahead", "Not this time". */
	label: string;
	/** What happens if it is pressed, stated plainly. Shown under "What happens?". */
	consequence: string;
	/** The receipt line once it succeeded, in the past tense. */
	done: string;
	/** The receipt line when the host accepted it but the effect has not run yet. */
	queued?: string;
	/** The yes of the card. At most one option is primary. */
	primary?: boolean;
	/** Worth a deliberate gesture: spend, reach, an approval that runs something. */
	hold?: boolean;
	/** Discards something: asks once more before it goes. */
	confirm?: boolean;
	/** `raise_cap`: how much to add, which the owner may change before pressing. */
	amount?: {
		suggested: number;
		unit: "usd" | "tokens" | "slot_hours";
		/** A budget's limit: the figure in force, which the amount is added to. */
		cap?: number;
		/** The owner's own setting, which a raise never reduces. */
		setting?: number;
		/** The budget's looser limit in the other scope, which a raise does not change. */
		other?: number | null;
	};
}

/** Text someone else wrote. Always shown as a quotation, never as the lead's words. */
export interface CardQuote {
	label: string;
	text: string;
	/** `record`: data copied from a record this machine keeps (an id, a path, a command). */
	by: "agent" | "lead" | "repo" | "host" | "record";
}

/** A fact the host read, as a label and a value. */
export interface CardFact {
	label: string;
	value: string;
	/** The value is a piece of data (a commit, a path), drawn small and in monospace, not a sentence. */
	data?: boolean;
	/** Read before the buttons are used: drawn first, above anything the note's foot can cover. */
	first?: boolean;
}

/** How the note's paper looks: the kind changes the top rule and the buttons, never the shape. */
export type CardLook = "decide" | "clarify" | "env" | "review";

export interface DecisionCard {
	/** True when no template knows this kind: the card says so and quotes the raw note. */
	generic: boolean;
	/** Who is asking, in one short line above the title: "From the lead", "An agent asks". */
	from: string;
	look: CardLook;
	/** The question or headline, in plain words. */
	title: string;
	/** One sentence: why this is in front of you. */
	why: string;
	/** The decision right behind the note: who may decide it. */
	right: Right | null;
	/** The class of the lead's held call, when there is one. */
	actionClass: ActionClass | null;
	critical: boolean;
	options: CardOption[];
	facts: CardFact[];
	quotes: CardQuote[];
	/** The lead's stated reason for a held call, marked unverified. */
	leadReason: string | null;
	/** The commands a held call would put on a task that you have not approved:
	 *  data, drawn character by character in their own frame, each with the
	 *  exit code it expects beside it. `more`: characters left out. */
	commands?: { value: string; whole: boolean; more: number; exit: number }[];
}

// ---------------------------------------------------------------------------
// what the collector knows beyond the item
// ---------------------------------------------------------------------------

/** The held call behind a `brain_decision` item. */
export type HeldCall =
	| {
			flavour: "host_merge";
			args: Record<string, unknown>;
			/** The owner's decision on the run it holds: a no here ends it. */
			choice?: "pick" | "approval";
	  }
	| { flavour: "env_allow"; args: Record<string, unknown> }
	| {
			flavour: "tool";
			tool: string;
			args: Record<string, unknown>;
			effects: Record<string, unknown> | null;
	  };

/** What the notes about the Codex login are built from. */
type LoginFacts =
	| {
			kind: "login_wait";
			waiter: "review" | "lead";
			holder: CodexLoginHolder;
			since: number;
			taskTitle: string | null;
	  }
	| {
			kind: "login_stuck";
			pids: number[];
			from: string;
			since: number;
			fix: string;
			unrecorded: boolean;
	  }
	| {
			kind: "login_record";
			cause: "record" | "link" | "files";
			since: number;
			fix: string;
	  }
	| {
			kind: "login_ended";
			report: string;
			one: boolean;
			survived: boolean;
			times: number;
			at: number;
	  };

/** Structured facts the collector already holds, so the card never parses a sentence. */
export type CardFacts =
	| { kind: "held"; call: HeldCall }
	/** A review the merge queue handed back; `why` is mfw's own words. */
	| { kind: "returned"; why: string }
	/** The owner's pick or approval that failed to land and is not over
	 *  (`failing-choice.ts`). `wait`: what its job does now, parked where not
	 *  given. `refusal`: what refused the last try (`refusalOf`). */
	| {
			kind: "decision_parked";
			decision: "pick" | "approval";
			wait?: ChoiceWait;
			refusal?: BlockedBy;
			after?: AfterStopping;
	  }
	/** Any other parked merge: where giving it up leaves its task. */
	| { kind: "parked"; after: AfterStopping }
	| { kind: "spend_pause"; pause: SpendPause; taskTitle: string | null }
	| { kind: "auth_hold"; provider: string; until: number }
	| {
			kind: "egress";
			scope: "destination" | "total";
			destination: string;
			limitBytes: number;
	  }
	| { kind: "stalled"; cause: "background" | "quiet" }
	| { kind: "failed_run"; mode: "import" | "cleanup" | "failed" }
	| {
			kind: "main_red";
			hold: HoldFacts;
			/** The title of the task the break was traced to: data. Null or absent:
			 *  none, or its card cannot be read. */
			cause?: string | null;
			/** One of what it is red for was stopped by the owner before. */
			stoppedBefore?: boolean;
	  }
	| { kind: "followups"; count: number }
	| { kind: "clarify"; unanswered: number }
	| { kind: "asked"; harness: string | null; taskTitle: string | null }
	| { kind: "ambient_infra"; attempts: number }
	/** Triggers whose saved arming is not trusted: one note for all of them. */
	| { kind: "trigger_rearm"; ids: string[] }
	/** Why the lead's turns stopped, as the host recorded it. */
	| {
			kind: "lead_stuck";
			failures: number;
			waiting: number;
			error: string | null;
			/** What an ordinary merge faces now; absent: nothing is said of it. */
			now?: LandingNow;
	  }
	/** Why the lead's actions are paused, as the host recorded it. */
	| { kind: "lead_paused"; reason: string | null }
	/** What the host holds that mfw will not act on by itself. */
	| { kind: "host_grant"; note: HostNote }
	/** A held start whose words are all mfw's (`AdmissionIssue.ownWords`). */
	| { kind: "mfw_words" }
	/** `red`: whether the branch is marked red, so that what the note says of
	 *  the login is not read of merges (`besideRed`). */
	| (LoginFacts & { red?: boolean })
	| {
			kind: "new_check_failing";
			/** What can be said of mfw's own task for them. */
			repair: RepairState;
			/** Whether any of them is the project's, and any a task's own. */
			project: boolean;
			own: boolean;
			/** What holds merges now, the red branch's included. */
			hold: HoldFacts;
	  }
	| {
			kind: "project_checks";
			state: "accepted" | "changed" | "never" | "unreadable";
			waiting: number;
			/** How many commands the project's cards run are listed beside them. */
			commands?: number;
			/** What an ordinary merge faces now; absent: nothing is said of it. */
			now?: LandingNow;
	  };

/** Said where the card commands of an upgraded project are listed too. */
const listed = (commands: number): string =>
	commands > 0
		? ` With them are listed ${plural(commands, "command", "commands")} your cards run: the same answer can let the lead reuse them.`
		: "";

const NOBODY = " Nobody is working on it now.";
const FILED = "I filed one task to make it pass.";
const NOT_ALL =
	"My open task was not filed for all of these. I file no second one while it is open.";

/** What the note about new checks says of the task mfw files for them. */
const REPAIR_SAY: Record<RepairState, string> = {
	open: FILED,
	waiting: FILED + NOBODY,
	other: NOT_ALL,
	other_waiting: NOT_ALL + NOBODY,
	spent:
		"I filed a task for it before, and that task is no longer open. I file one task for a check, once: I will not file another.",
	none: "I have no open task for it.",
};

/** Whether the task mfw filed for them is open. */
const hasOpen = (repair: RepairState): boolean =>
	repair !== "spent" && repair !== "none";

/** What a check that has never passed holds up, and the way to take it out.
 *  `filed`: mfw has a task to speak of. A red branch's own sentences are
 *  `holdSay`'s. */
function gateSay(
	project: boolean,
	own: boolean,
	filed: boolean,
): [string, string] {
	// Said plainly: the filed task's name suggests the opposite.
	if (project && own)
		return [
			`Every merge runs those that are the project’s, and I refuse any whose result does not pass them. The others are tasks’ own checks: ${
				filed
					? "merging the task I filed does not require those, unless they are put on that task too."
					: "only the tasks that carry them, and work made from them, have to pass them."
			}`,
			"A wrong one can be taken out in the project’s settings.",
		];
	if (project)
		return [
			"I refuse any merge whose result does not pass it.",
			"If the check is wrong, remove it in the project’s settings.",
		];
	return [
		filed
			? "It is a task’s own check. Merging the task I filed does not require it, unless it is put on that task too."
			: "It is a task’s own check: only the tasks that carry it, and work made from them, have to pass it.",
		"If the check is wrong, retire it in the project’s settings, from everything listed with it there.",
	];
}

/** The inbox item without its card, as the collector has it. */
export type CardSource = Omit<InboxItem, "card">;

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

const QUOTE_MAX = 600;

/** Cut at a limit, drop control characters, and mark every strong word that has no host record. */
export function quote(
	label: string,
	raw: unknown,
	by: CardQuote["by"],
	max = QUOTE_MAX,
): CardQuote | null {
	// The shared sanitizer: no bidi or control characters, then the claim guard for who wrote it.
	// A line the host itself wrote (its own template over its own records) is not a claim to check.
	const text = quoteBlock(raw, max, by === "record" ? "repo" : by);
	return text ? { label, text, by } : null;
}

const compact = (qs: (CardQuote | null)[]): CardQuote[] =>
	qs.filter((q): q is CardQuote => q !== null);

const plural = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;

/** A provider's display name; a key that is not a known provider is never echoed. */
export function providerName(key: string): string {
	return knownProviderName(key) ?? "one of your agent accounts";
}

/**
 * A budget's name for a person: the owner's key with the separators opened up,
 * set in quotation marks as the name it is (data, never the lead's wording).
 */
export function budgetName(key: unknown): string {
	const words = quoteData(
		typeof key === "string" ? key.replace(/[-_.]+/g, " ") : "",
		40,
		"lead",
	);
	return words ? `the \u201C${words}\u201D` : "a";
}

const dollars = (n: number) =>
	`$${Number.isInteger(n) ? n.toFixed(0) : n.toFixed(2)}`;

function amount(n: number, unit: "usd" | "tokens" | "slot_hours"): string {
	return unit === "usd"
		? dollars(n)
		: unit === "slot_hours"
			? `${n.toFixed(1)} slot-hours`
			: `${Math.round(n).toLocaleString("en-US")} tokens`;
}

/** A calendar time in UTC, stated as such: the daemon has no idea of the reader's zone. */
const when = (ms: number) =>
	`${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const OPEN = (what: string, label = "Look at it"): CardOption => ({
	id: "open",
	label,
	consequence: `Puts ${what} on the lead's screen. Nothing changes.`,
	done: "Opened.",
});

const DISMISS = (
	label = "Got it",
	consequence = "Hides this note. The problem itself is untouched, and the note comes back if it happens again.",
): CardOption => ({
	id: "dismiss",
	label,
	consequence,
	done: "Hidden. It comes back if it happens again.",
});

// ---------------------------------------------------------------------------
// what the host holds that mfw will not act on by itself (`host-notes.ts`)
// ---------------------------------------------------------------------------

const STOP_REMOTE: CardOption = {
	id: "stop_remote",
	label: "Stop tracking it",
	consequence:
		"mfw does not contact the machine and does not stop it. The run is marked ended, unconfirmed, and what it holds stays counted until you say the machine is gone.",
	done: "Marked ended, unconfirmed. The machine may still be running.",
	confirm: true,
};

const CONFIRM_GONE: CardOption = {
	id: "confirm_gone",
	label: "I removed the machine",
	consequence:
		"Press this only after you have checked that the machine is gone. mfw takes your word for it: the run is closed and what it held is released.",
	done: "Closed on your word. What it held is released.",
	primary: true,
	hold: true,
};

/**
 * A local run that is another folder's: nothing of it is touched from here.
 * It holds something until the owner acts, so neither note can be put away.
 */
const localRunCard = (note: HostNote) =>
	note.remote === "unconfirmed"
		? {
				title: "A held run is no longer tracked, and still holds its place",
				why: "Closing it releases what it holds on this desk, and touches nothing else.",
				options: [
					{
						...CONFIRM_GONE,
						label: "Close it here",
						consequence:
							"This desk's record of the run is closed and what it held here is released. mfw touches nothing in the other folder.",
						done: "Closed here. Nothing else was touched.",
					},
					OPEN("the run", "See the run"),
				],
			}
		: {
				title: "A run here is held: it may be another folder's",
				why: "mfw leaves it alone, and it keeps its place on this desk until you act.",
				options: [
					{
						...STOP_REMOTE,
						primary: true,
						consequence:
							"Only this desk's record is marked ended, unconfirmed. mfw stops nothing and touches nothing in the other folder.",
						done: "Marked ended, unconfirmed. Nothing was stopped.",
					},
					OPEN("the run", "See the run"),
				],
			};

const HOST_NOTE_CARDS: Record<
	HostNoteKind,
	(note: HostNote) => { title: string; why: string; options: CardOption[] }
> = {
	checkout_elsewhere: (note) => {
		const at = note.checkout;
		const lands = at ? branchPhrase(at.branch) : "one branch here";
		const found = at?.found ? branchPhrase(at.found) : null;
		return {
			title: "Merges are on hold: the branch I land on is not checked out",
			why: `I land finished work on ${lands}. When I started, ${found ? `${found} was` : "something else was"} checked out in this folder instead, so I hold every merge until ${lands} is checked out again.`,
			options: [],
		};
	},
	landing_blocked: (note) => {
		const at = note.blocked;
		const branch = at ? branchPhrase(at.branch) : "the branch";
		const why = {
			git: `git refuses each time I try to put it on ${branch}. What git said is below. Clear what it names in your project folder: move, commit or remove your own files, or delete a leftover lock file once no git command is running. Then I land the work. To drop it instead, move its task.`,
			check: `I will not run git where putting it on ${branch} would take it. What my check says is below, with what to do about it. Then I land the work. To drop it instead, move its task.`,
			error: `Each try to put it on ${branch} fails, and the server log says why. I keep trying, and say so until it lands. To drop the work instead, move its task.`,
		};
		return {
			title: "I can’t put work on its branch",
			why: why[at?.by ?? "error"],
			options: [OPEN("the run", "See the run")],
		};
	},
	decision_ended: (note) => ({
		title: ENDED_DECISION[note.decision === "pick" ? "pick" : "approval"],
		why: ENDED_DECISION.why,
		options: [OPEN("the run", "See the run")],
	}),
	held_merge: () => ({
		title: "A finished run's merge is held here",
		why: "This machine's records give the run to another repository, so mfw does not merge or push its work from this one.",
		options: [
			{
				id: "abandon_merge",
				label: "Stop merging it here",
				consequence:
					"Ends this desk's merge job. The commit stays in this repository; nothing merges, nothing is pushed, and nothing in the other repository changes.",
				done: "This desk's merge job was ended.",
				confirm: true,
				primary: true,
			},
			OPEN("the run", "See the run"),
		],
	}),
	remote_run: (note) =>
		note.local
			? localRunCard(note)
			: note.remote === "unconfirmed"
				? {
						title: "A run ended without its machine being checked",
						why: "mfw could not reach the machine. It may still be running and costing money.",
						options: [CONFIRM_GONE, OPEN("the run", "See the run")],
					}
				: {
						title: "A run's remote machine is out of reach",
						why: "It was set up for another project or repository path, so mfw will not touch it. It may be costing money.",
						options: [STOP_REMOTE, OPEN("the run", "See the run")],
					},
	pods: () => ({
		title: "RunPod Pods are left running that no project owns",
		why: "They may be costing money. mfw will not stop, delete or take over a Pod it cannot tie to an attached project and its repository.",
		options: [OPEN("the Pods", "Look at them")],
	}),
	runpod_cap: (note) =>
		note.informs
			? {
					title: "RunPod caps are not enforced against Pods kept for a result",
					why: "mfw may be spending more than you allowed. What is asked of you about such a Pod, if anything, is said in its own note.",
					options: [OPEN("the Pods", "Look at the Pods")],
				}
			: {
					title: "RunPod spend caps need you",
					why: "mfw cannot bring the account within its caps by itself, so it may be spending more than you allowed.",
					options: [OPEN("the Pods", "Look at the Pods")],
				},
	runpod_lock: () => ({
		title: "mfw lost its lock on the RunPod account",
		why: "Until it has it again, two mfw processes could change the account at once, and its caps could be passed.",
		// The note is critical: it is not put away, and goes when a lease renews.
		options: [OPEN("the Pods", "Look at the Pods")],
	}),
	leases: () => ({
		title: "Old resource leases still hold capacity",
		why: "mfw cannot tell whose they are, so it counts each one against every limit it could belong to.",
		options: [OPEN("the leases", "Look at them"), DISMISS()],
	}),
	secret_grants: () => ({
		title: "Some secret grants give nothing right now",
		why: "A grant works only for an attached project with both the id and the repository path it names. No attached project has both for these.",
		options: [DISMISS()],
	}),
	host_file: () => ({
		title: "A file on this machine needs fixing",
		why: "mfw started without what it declares.",
		options: [DISMISS()],
	}),
	grants_file: () => ({
		title: "The secret grant file needs fixing",
		why: "Part or all of it cannot be used, so runs get no secret from that part.",
		options: [DISMISS()],
	}),
	set_aside_database: () => ({
		title: "A database that came with this repository was set aside",
		why: "mfw did not create it for this project and repository, so nothing in it is used. It is kept, and this desk starts fresh.",
		options: [DISMISS()],
	}),
	pod_held: (note) => ({
		title: "mfw is keeping a RunPod Pod for a run's result",
		why:
			note.held === "act"
				? // mfw may still be trying: only what is asked is said.
					"It may be costing money, and mfw asks you to act."
				: note.held === "unsure"
					? "mfw cannot tell how it stands just now. It has not deleted it."
					: "It costs money until it is deleted. mfw is working on bringing the result back.",
		options: [OPEN("the Pods", "Look at the Pods")],
	}),
	pod_lost: (note) => ({
		title: "A RunPod Pod is gone, and a run's result may be with it",
		why: "mfw did not delete it, and had not brought the result back.",
		options: [
			OPEN("the Pods", "Look at the Pods"),
			...(note.dismissable ? [DISMISS()] : []),
		],
	}),
	pod_deleted: () => ({
		title: "mfw deleted a RunPod Pod",
		why: "This was not the end of its run. The note says why, for each Pod.",
		options: [
			OPEN("the Pods", "Look at the Pods"),
			DISMISS(
				"Got it",
				"Hides this note. It comes back if mfw deletes another Pod.",
			),
		],
	}),
	tokens: () => ({
		title: "Some API tokens reach nothing now",
		why: "A token is bound to a project and its repository. These were made for a name only.",
		options: [OPEN("the API tokens", "See the tokens"), DISMISS()],
	}),
};

// ---------------------------------------------------------------------------
// the lead's held calls
// ---------------------------------------------------------------------------

/** One template per decision class: the question, the reason it is reserved, and the line when declined. */
interface ClassTemplate {
	question: string;
	reserved: string;
	/** True for classes whose approval spends money, reaches out, or runs something: held to confirm. */
	hold: boolean;
}

export const CLASS_TEMPLATES: Readonly<Record<ActionClass, ClassTemplate>> = {
	own_memory: {
		question: "Let the lead update its own notes?",
		reserved: "The lead keeps its own notes, and asked first this time.",
		hold: false,
	},
	escalate: {
		question: "Let the lead pass something on to you?",
		reserved: "The lead wants to tell you something.",
		hold: false,
	},
	run_control: {
		question: "Let the lead steer or stop a running agent?",
		reserved: "This changes a run that is already going.",
		hold: false,
	},
	dispatch: {
		question: "Start new agent work?",
		reserved: "This starts work that costs money and time.",
		hold: true,
	},
	board_edit: {
		question: "Change the board?",
		reserved: "This edits the board you own.",
		hold: false,
	},
	merge_select: {
		question: "Choose which attempt lands?",
		reserved: "This decides which finished work goes onto the target branch.",
		hold: false,
	},
	goal_scope: {
		question: "Change what a task is meant to do?",
		reserved: "This changes what you asked for.",
		hold: false,
	},
	verification_change: {
		question: "Change how a task is checked?",
		reserved: "This changes what counts as finished.",
		hold: false,
	},
	checks_after_run: {
		question: "Change how finished work is checked?",
		reserved:
			"A run of this task has work that could land. This changes what it is judged by.",
		hold: false,
	},
	checks_dropped: {
		question: "Archive a task that has checks you accepted?",
		reserved:
			"Its work has not landed. Archiving it leaves its checks behind with it.",
		hold: false,
	},
	budget_lower: {
		question: "Change a spending limit?",
		reserved: "This changes how much may be spent.",
		hold: true,
	},
	nonproduction_deploy: {
		question: "Put a build on a test environment?",
		reserved: "This sends a build somewhere outside this machine.",
		hold: true,
	},
	adr_proposal: {
		question: "Record a proposed decision?",
		reserved: "This writes a decision record for the project.",
		hold: false,
	},
	budget_ceiling: {
		question: "Raise a spending ceiling?",
		reserved: "Only you may raise what can be spent.",
		hold: true,
	},
	sandbox_widening: {
		question: "Give agents more reach?",
		reserved: "Only you may widen what agents are allowed to touch.",
		hold: true,
	},
	arm_trigger: {
		question: "Turn a trigger on?",
		reserved: "A trigger runs by itself later, so only you may turn one on.",
		hold: true,
	},
	production_deploy: {
		question: "Put a build into production?",
		reserved: "Only you may release to production.",
		hold: true,
	},
	adr_acceptance: {
		question: "Accept a decision record?",
		reserved: "Only you may accept a decision for the project.",
		hold: false,
	},
	host_executed_merge: {
		question: "Land files this machine will later run?",
		reserved:
			"These files are read or run by this machine, so only you may let them in.",
		hold: true,
	},
	publish_outward: {
		question: "Send something outside this machine?",
		reserved: "Only you may let work leave this machine.",
		hold: true,
	},
};

/** The states a held `set_status` may name: a word the host owns, never the call's own text. */
const STATUS_WORD: Record<string, string> = {
	backlog: "backlog",
	ready: "ready",
	blocked: "blocked",
	archived: "archived",
	draft: "draft",
};

const str = (v: unknown): string | null =>
	typeof v === "string" && v.trim() ? v : null;
const strings = (v: unknown): string[] =>
	Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const num = (v: unknown): number | null =>
	typeof v === "number" && Number.isFinite(v) ? v : null;

/** What a held call of the lead would do, in words, and the agent-influenced text inside it. */
export function describeCall(
	tool: string,
	args: Record<string, unknown>,
): { what: string; quotes: CardQuote[] } {
	switch (tool) {
		case "create_tasks": {
			const tasks = Array.isArray(args.tasks) ? args.tasks : [];
			return {
				what: `add ${plural(tasks.length, "task", "tasks")} to the board`,
				quotes: compact(
					tasks
						.slice(0, 5)
						.map((t, i) =>
							quote(
								`New task ${i + 1}`,
								(t as { title?: unknown } | null)?.title,
								"lead",
								200,
							),
						),
				),
			};
		}
		case "update_task": {
			const patch = (args.patch ?? {}) as Record<string, unknown>;
			const FIELD: Record<string, string> = {
				title: "the title",
				body: "the description",
				spec: "the plan",
				depends_on: "what it waits for",
				owns: "the files it may change",
				verification: "how it is checked",
				acceptance: "what counts as finished",
				priority: "the priority",
				size: "the size",
				labels: "the labels",
				provider: "which agent runs it",
				model: "which model runs it",
				body_append: "the description",
				body_prepend: "the description",
				acceptance_edit: "what counts as finished",
				checks_edit: "how it is checked",
				labels_edit: "the labels",
				owns_edit: "the files it may change",
				depends_on_edit: "what it waits for",
			};
			const fields = Object.keys(patch)
				.filter((k) => patch[k] !== undefined)
				.map((k) => FIELD[k] ?? "a setting");
			return {
				what: `change ${fields.length ? [...new Set(fields)].join(", ") : "a task"} on one task`,
				quotes: compact([quote("New title", patch.title, "lead", 200)]),
			};
		}
		case "reparent":
			return {
				what:
					args.parent === null
						? "take one task out from under its parent"
						: "move one task under another",
				quotes: [],
			};
		case "split_task": {
			const into = Array.isArray(args.into) ? args.into.length : 0;
			return {
				what: `split one task into ${into || "several"} and ${
					args.keep_original === "epic"
						? "keep the original as their parent"
						: "archive the original"
				}`,
				quotes: [],
			};
		}
		case "merge_tasks":
			return {
				what: `combine ${strings(args.ids).length || "several"} tasks into one new task`,
				quotes: compact([
					quote(
						"New title",
						(args.into as { title?: unknown } | null)?.title,
						"lead",
						200,
					),
				]),
			};
		case "set_status":
			return {
				what: `move one task to ${STATUS_WORD[String(args.to)] ?? "another state"}`,
				quotes: compact([quote("Reason", args.reason, "lead", 300)]),
			};
		case "answer_question":
			return {
				what: "answer a running agent's question for you",
				quotes: compact([quote("The answer", args.answer, "lead", 400)]),
			};
		case "spawn": {
			const max = num(args.maxUsd);
			return {
				what: `start an agent on one task${max !== null ? `, spending up to ${dollars(max)}` : ""}`,
				quotes: compact([quote("Its brief", args.brief, "lead", 400)]),
			};
		}
		case "spawn_attempts": {
			const n = Array.isArray(args.variants) ? args.variants.length : 0;
			return {
				what: `start ${n || "several"} agents on the same task to compare their work`,
				quotes: [],
			};
		}
		case "select_winner":
			return {
				what: "choose one finished attempt and send it to land on the target branch",
				quotes: [],
			};
		case "request_review":
			return { what: "ask for a review of one run", quotes: [] };
		case "steer":
			return {
				what: "send a message to a running agent",
				quotes: compact([quote("The message", args.message, "lead", 400)]),
			};
		case "stop":
			return {
				what: `stop one run${args.keep_workspace === true ? " and keep its files" : ""}`,
				quotes: compact([quote("Reason", args.reason, "lead", 300)]),
			};
		case "pause":
			return { what: "pause some tasks", quotes: [] };
		case "resume":
			return { what: "let some paused tasks go on", quotes: [] };
		case "notify_human":
			return {
				what: "send you a notice",
				quotes: compact([quote("Notice", args.title, "lead", 200)]),
			};
		case "set_budget": {
			const usd = num(args.limitUsd);
			const tokens = num(args.limitTokens);
			const name = budgetName(args.budget);
			return {
				what:
					usd !== null
						? `set ${name} budget's limit to ${dollars(usd)}`
						: tokens !== null
							? `set ${name} budget's limit to ${amount(tokens, "tokens")}`
							: `change ${name} budget's limit`,
				quotes: [],
			};
		}
		case "set_plan":
		case "note":
		case "sleep":
			return { what: "update the lead's own notes", quotes: [] };
		default:
			return { what: "run one action the lead asked for", quotes: [] };
	}
}

type HeldBody = Omit<DecisionCard, "critical" | "generic" | "from" | "look"> &
	Partial<Pick<DecisionCard, "look">>;

function heldCard(call: HeldCall): HeldBody {
	if (call.flavour === "host_merge")
		return hostMergeCard(call.args, call.choice);
	if (call.flavour === "env_allow") return envCard(call.args);
	const rights = call.effects?.rights as
		| { actionClass?: string; cause?: string; right?: string }
		| undefined;
	const actionClass = isClass(rights?.actionClass) ? rights.actionClass : null;
	const template = actionClass ? CLASS_TEMPLATES[actionClass] : null;
	const { what, quotes } = describeCall(call.tool, call.args);
	const why =
		rights?.cause === "taint"
			? "The lead read text written by an agent or an outside source in this session, so it may have been steered."
			: (template?.reserved ?? "This kind of call is reserved for you.");
	const pushes =
		actionClass === "host_executed_merge"
			? " Approving also lets this merge be pushed if push after merge is on."
			: "";
	const commands = heldRuns(call.effects).map((c) => ({
		...shownCommand(c.run),
		exit: c.exit,
	}));
	const remembers = commands.some((c) => c.whole)
		? " It also lets the lead use exactly the commands shown again, expecting the same exit codes, without asking you. You can take that back in the project’s settings."
		: "";
	let title = template?.question ?? "Let the lead go ahead?";
	// A spending limit says its number: the question is the thing being decided.
	if (call.tool === "set_budget") {
		const usd = num(call.args.limitUsd);
		if (usd !== null)
			title = `Set ${budgetName(call.args.budget)} spending limit to ${dollars(usd)}?`;
	}
	return {
		title,
		why,
		right: "ask_first",
		actionClass,
		options: [
			{
				id: "approve",
				label: "Yes, go ahead",
				consequence: `Approving runs exactly this: ${what}. The lead checks it is still valid first.${pushes}${remembers}`,
				done: `Done. It went ahead: ${what}.`,
				queued: `Approved. It is lined up: ${what}.`,
				primary: true,
				hold: template?.hold ?? true,
			},
			{
				id: "decline",
				label: "Not this time",
				consequence:
					"Nothing runs. The lead is told you declined and goes on without it.",
				done: "You declined. Nothing ran.",
			},
		],
		facts: [],
		quotes,
		leadReason: leadReason(call.args.rationale),
		...(commands.length > 0 ? { commands } : {}),
	};
}

function leadReason(raw: unknown): string | null {
	return quote("", raw, "lead", 400)?.text ?? null;
}

function isClass(v: unknown): v is ActionClass {
	return typeof v === "string" && v in CLASS_TEMPLATES;
}

function hostMergeCard(
	args: Record<string, unknown>,
	choice?: "pick" | "approval",
): HeldBody {
	const paths = strings(args.paths);
	const count = num(args.pathCount) ?? paths.length;
	const pushes = args.pushes === true;
	const target = str(args.target);
	const held = heldForLinks(args, count);
	return {
		title: CLASS_TEMPLATES.host_executed_merge.question,
		why: held
			? `${held.cause} Nothing has landed yet. ${held.wayOut}`
			: `Landing this work changes ${plural(count, "file", "files")} that this machine later runs or loads. Nothing has landed yet.`,
		right: "ask_first",
		actionClass: "host_executed_merge",
		options: [
			{
				id: "approve",
				label: "Yes, go ahead",
				consequence: `Lets the merge queue land exactly this content${target ? ` on ${branchPhrase(target)}` : ""}${pushes ? " and push it to the remote" : ""}. If the content changes before then, you are asked again.${held ? ` It does not mend what mfw cannot follow${held.named}. ${held.wayOut}` : ""}`,
				done: `Done. It is approved and back in the merge queue${pushes ? ", and will be pushed once it lands" : ""}.`,
				queued: "Approved. It is back in the merge queue.",
				primary: true,
				hold: true,
			},
			{
				id: "decline",
				label: "Not this time",
				consequence: `${
					choice
						? `Ends your ${choice}: nothing of it lands, its branch is kept, and the task goes back to Ready. The desk keeps a note saying why your ${choice} ended; until work of the task lands or you close it, no later result of it lands by itself.`
						: "Nothing lands. The merge is parked and the task is handed back; it comes back as a parked merge you can retry, redo or stop."
				}${held ? ` What mfw cannot follow stays as it is. ${held.wayOut}` : ""}`,
				done: choice
					? `You declined. Nothing landed. Your ${choice} has ended, and the task goes back to Ready.`
					: "You declined. Nothing landed. The merge is parked and the task is handed back.",
			},
		],
		facts: [
			{ label: "Files that change", value: String(count) },
			...(held && held.count > 0
				? [{ label: "Links it cannot follow", value: String(held.count) }]
				: []),
			...(pushes
				? [{ label: "After landing", value: "pushed to the remote" }]
				: []),
		],
		quotes: compact([
			held?.listed
				? quote("What mfw cannot follow", held.listed, "repo", 1_200)
				: null,
			quote("Files", paths.join("\n"), "repo", 900),
			target ? quote("Target branch", target, "repo", 120) : null,
		]),
		leadReason: null,
	};
}

/** How many of the links a merge card lists, and names under "What happens?". */
const LINKS_LISTED = 5;
const LINKS_NAMED = 3;

/** The longest line a card gives one name of the repository, escapes and all. */
const NAME_LINE = 150;

/**
 * A repository's name as a line of a list: what is not plainly readable shown
 * as an escape, inside marks it cannot close, and cut so that a few lines and
 * the count after them always fit.
 */
function listedName(name: string): string {
	const shown = quoted(name, 80);
	return shown.length > NAME_LINE
		? `${shown.slice(0, NAME_LINE)}…\u201D`
		: shown;
}

/**
 * Why a merge holds every file it changes when mfw could not follow its tree's
 * links, which links those are, and how it ends; null for an ordinary hold. A
 * name is the repository's, so it stands inside marks it cannot close, and
 * only so many are shown.
 */
function heldForLinks(args: Record<string, unknown>, changed: number) {
	const links = strings(args.unfollowed);
	const count = num(args.unfollowedCount) ?? links.length;
	const every = `holds ${changed === 1 ? "the 1 changed file" : `all ${changed} changed files`} for you`;
	if (args.tooManyLinks === true) {
		return {
			cause: `This tree has ${TOO_MANY_LINKS.has}, so mfw cannot tell what this machine would run from it, and ${every}.`,
			wayOut: TOO_MANY_LINKS.wayOut,
			count: 0,
			listed: "",
			named: "",
		};
	}
	if (count === 0) return null;
	const lines = links.slice(0, LINKS_LISTED).map(listedName);
	// In a sentence of mfw's own, a name is claim-guarded as well: nothing of a
	// quote block does that there.
	const named = links.slice(0, LINKS_NAMED).map((link) => {
		const escaped = quoted(link, 80).slice(1, -1);
		return `\u201C${quoteData(escaped, 60, "repo")}\u201D`;
	});
	const rest = (of: readonly string[]) =>
		count > of.length ? [`and ${count - of.length} more`] : [];
	return {
		cause: `mfw cannot tell what ${plural(count, "link or path", "links or paths")} in this tree ${count === 1 ? "leads" : "lead"} to (${UNFOLLOWED_LINKS.why}), so it cannot tell what this machine would run from it, and ${every}.`,
		wayOut: UNFOLLOWED_LINKS.wayOut,
		count,
		listed: [...lines, ...rest(lines)].join("\n"),
		named: ` (${[...named, ...rest(named)].join(", ")})`,
	};
}

function envCard(args: Record<string, unknown>): HeldBody {
	const files = Array.isArray(args.files)
		? (args.files as { path?: unknown; sha256?: unknown }[])
		: [];
	const changed = strings(args.changed);
	const setup = strings(args.setup);
	const trusted = strings(args.trustedDependencies);
	// A commit is hex and a source a short lower-case word; anything else is not shown.
	const rawCommit = str(args.commit) ?? "";
	const commit = /^[0-9a-f]{4,64}$/i.test(rawCommit)
		? rawCommit.slice(0, 12)
		: "";
	const rawSource = str(args.source) ?? "";
	const source = /^[a-z][a-z0-9._-]{0,23}$/.test(rawSource)
		? rawSource
		: "unknown";
	const drifted = changed.length > 0;
	const narrower = args.narrower as
		| { paths?: unknown; why?: unknown }
		| undefined;
	const missed = strings(narrower?.paths);
	const facts: CardFact[] = [
		{ label: "Commit", value: commit.slice(0, 8) || "unknown", data: true },
		{ label: "Files it records", value: String(files.length) },
		{
			label: "Install scripts",
			value:
				trusted.length > 0
					? "on, for the packages you listed as trusted"
					: setup.length > 0
						? "off"
						: "none declared",
		},
	];
	return {
		look: "env",
		title: "Allow this project's environment?",
		why: narrower
			? "You allowed this environment before mfw followed its links the way the sandbox does, and that approval covers less than is evaluated, so runs here are refused until you decide once more."
			: drifted
				? "The files that build the environment changed since you last allowed it, so runs here are refused until you decide."
				: "This environment was never allowed, so runs here are refused until you decide.",
		right: "ask_first",
		actionClass: "host_executed_merge",
		options: [
			{
				id: "approve",
				label: "Allow this environment",
				consequence: `Lets mfw build this ${source} environment once, in a sandbox, at this commit, and gives the result to every run. It records exactly the files listed here; if any of them change before you answer, you are asked again. ${narrower ? "The new approval covers the files the earlier one did not, so this is not asked again for them. " : ""}${envReachStatement(source)}`,
				done: "Done. The environment is allowed, and runs here can start again.",
				primary: true,
				hold: true,
			},
			{
				id: "decline",
				label: "Keep refusing",
				consequence:
					"Runs here stay refused until you allow an environment from the terminal (mfw env allow).",
				done: "You declined. Runs here stay refused until you allow an environment.",
			},
		],
		facts,
		quotes: compact([
			quote(
				"Files",
				files
					.map(
						(f) =>
							`${String(f.path)}  ${sliceCodePoints(String(f.sha256), 12)}`,
					)
					.join("\n"),
				"repo",
				1200,
			),
			drifted
				? quote(
						"Changed since you last allowed it",
						changed.join("\n"),
						"repo",
						600,
					)
				: null,
			narrower
				? quote(
						"What the earlier approval did not cover",
						[
							...missed.slice(0, LINKS_LISTED).map(listedName),
							...(missed.length > LINKS_LISTED
								? [`and ${missed.length - LINKS_LISTED} more`]
								: []),
							...(typeof narrower.why === "string" ? [narrower.why] : []),
						].join("\n"),
						"repo",
						1_200,
					)
				: null,
			setup.length
				? quote("Setup commands", setup.join("\n"), "repo", 600)
				: null,
			trusted.length
				? quote("Trusted packages", trusted.join(", "), "repo", 400)
				: null,
		]),
		leadReason: null,
	};
}

// ---------------------------------------------------------------------------
// every other kind
// ---------------------------------------------------------------------------

type Body = Omit<
	DecisionCard,
	"critical" | "generic" | "right" | "actionClass" | "from" | "look"
> &
	Partial<Pick<DecisionCard, "right" | "actionClass" | "look">> & {
		/** This note's own words for "Not now", where the usual ones are not true of it. */
		later?: CardOption;
	};

const base = (b: Partial<Body> & Pick<Body, "title" | "why">): Body => ({
	options: [],
	facts: [],
	quotes: [],
	leadReason: null,
	...b,
});

/** A hold's rows, drawn right under the note's reason. */
const holdRows = (said: HoldSay): CardFact[] =>
	said.rows.map((row) => ({ ...row, first: true }));

/** The checks a hold's sentences speak of, named beside them. */
const heldQuotes = (hold: HoldFacts) => [
	quote("Red for", hold.red?.checks ?? "", "repo", 600),
	quote("Never passed", hold.newProject ?? "", "repo", 600),
];

/** The title of a task or run is data: never part of a template, always a quote. */
const taskQuote = (item: CardSource, label = "Task") =>
	quote(label, item.title.replace(/^[a-z ]+: /, ""), "agent", 200);

type Builder = (item: CardSource, facts: CardFacts | undefined) => Body;

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * "Claude has a question about “Retry queue”". The agent is named by product,
 * never by slug; the task title is data, cut short and set in quotation marks
 * so it reads as a name and not as the lead's words (it is quoted in full below).
 */
function askedTitle(f: CardFacts | undefined): string {
	const a = f?.kind === "asked" ? f : null;
	const who = a?.harness ? providerName(a.harness) : "An agent";
	const who2 = who === "one of your agent accounts" ? "An agent" : who;
	// The title is agent-written: one sanitised, claim-guarded line with no quote mark in it, so it cannot leave its quotes.
	const short = quoteData(a?.taskTitle, 60, "agent");
	return short
		? `${who2} has a question about \u201C${short}\u201D`
		: `${who2} has a question for you`;
}

/** What an answer that gives a parked job up leaves behind. */
interface AfterStopping {
	/** Where Stop leaves its task (`claimGivenBackAs`). Null: not read. */
	task: "ready" | "review" | "unmoved" | null;
	/** Whether a lead is set up on this desk: without one nothing starts a task. */
	lead: boolean;
}

const UNREAD: AfterStopping = { task: null, lead: true };

/** What the lead may do once nothing of the owner's holds the task: the
 *  scheduler starts nothing by itself, and the lead's rights let it spawn. */
const AGAIN =
	"start it again without asking you, and unless the task asks for your review, that new work can merge by itself.";

const NO_LEAD =
	"No lead is set up on this desk, so nothing starts it again by itself.";

const taskAfterStopping = ({ task, lead }: AfterStopping): string =>
	task === "ready"
		? `The task goes back to Ready. ${lead ? `I can then ${AGAIN}` : NO_LEAD}`
		: task === "review"
			? `The task stays in review. ${lead ? `I may move it back to Ready and ${AGAIN}` : NO_LEAD}`
			: task === "unmoved"
				? "The task stays where it is."
				: `A task in progress goes back to Ready; otherwise the task's own status is left where it is. ${lead ? `From Ready I can ${AGAIN}` : NO_LEAD}`;

const stoppedSaid = ({ task }: AfterStopping): string =>
	task === "ready"
		? "The merge job was abandoned. The task is back in Ready."
		: task === "review"
			? "The merge job was abandoned. The task stays in review."
			: "The merge job was abandoned.";

/** The three answers a parked job takes, and a look at what it is about: its
 *  task where it has one, which is where "open" goes (`refOf`). */
const parkedOptions = (
	item: CardSource,
	after: AfterStopping,
	said: { retry: string; redo: string; stop: string },
): CardOption[] => [
	{
		id: "retry_merge",
		label: "Try the merge again",
		consequence: said.retry,
		done: "Back in the queue.",
		primary: true,
	},
	{
		id: "send_to_ready",
		label: "Redo the task",
		consequence: said.redo,
		done: "The old attempt was set aside and the task went back to ready.",
		confirm: true,
	},
	{
		id: "abandon_merge",
		label: "Stop merging it",
		consequence: `${said.stop} ${taskAfterStopping(after)}`,
		done: stoppedSaid(after),
		confirm: true,
	},
	item.taskId
		? OPEN("the task", "See the task")
		: OPEN("the branch", "See the branch"),
];

/** Why a job failed, as recorded: the project's words, except where the record
 *  is the queue's own refusal. */
const whyFailed = (label: string, recorded: string) => {
	const own = ownRefusalSaid(recorded);
	return own
		? quote("Why the last try failed", own, "host")
		: quote(label, recorded, "repo", 500);
};

const parkedCard = (item: CardSource, after: AfterStopping): Body =>
	base({
		title: `A finished task could not be brought onto ${branchPhrase(item.onBranch)}`,
		why: "It conflicted with that branch more than once, and mfw stopped retrying.",
		options: parkedOptions(item, after, {
			retry:
				"Puts the job back in the queue on the same branch. If the branch changed since it was checked, it is refused and says so; a repeat conflict parks it again.",
			redo: "Sets this attempt aside, with its branch left where it is, and moves the task back to ready so it can be done again. Nothing is deleted and nothing lands.",
			stop: "Closes the merge job: the branch is left as it is, will not merge, and the job will not retry.",
		}),
		quotes: compact([whyFailed("What git said", item.detail)]),
	});

/** What the job of the owner's failing pick or approval does now: parked, in
 *  its turn or being tried, else what stops the queue taking it, as the queue
 *  itself answers (`MergeQueue.notRunning`). */
export type ChoiceWait =
	| { at: "parked" | "line" | "merging" | "rebasing" | "reverifying" }
	| Exclude<NotNow, { at: "elsewhere" }>;

const PROJECT_WAIT: Record<Exclude<JobWait, "held_elsewhere">, string> = {
	never_accepted:
		"for you to accept this project’s checks, in the project’s settings.",
	prefix_changed:
		"for you to accept this project’s new check prefix, in the project’s settings.",
	no_accepted_check:
		"because no check you accepted would run: add one in the project’s settings.",
	kept_failed:
		"because a project check you accepted, which is no longer saved, failed on this work: in the project’s settings, accept the saved checks or put it back.",
};

function choiceWaits(wait: ChoiceWait, branch: string): string {
	switch (wait.at) {
		case "parked":
			return "I put it back in the queue by myself when no agent is running.";
		case "line":
			return "It is back in the queue and waits its turn.";
		case "backoff":
			return "It is back in the queue: I try it again once the project folder changes, and every 15 minutes.";
		case "red":
			return `It is back in the queue and waits while ${branchPhrase(wait.branch)} is red: the note about that says what lifts it.`;
		case "checkout":
			return `It is back in the queue and waits until ${branchPhrase(wait.branch)} is checked out in the project folder again.`;
		case "project":
			return `It is back in the queue and waits ${PROJECT_WAIT[wait.why]}`;
		case "merging":
			return `I am trying again now, putting it onto ${branch}.`;
		case "rebasing":
			return `I am trying again now, rebasing it onto ${branch} as it is now.`;
		case "reverifying":
			return "I am trying again now, running the checks on the rebased work.";
	}
}

/** What refused the last try, and the way out of it. */
const REFUSED: Record<BlockedBy, string> = {
	git: "git refused to move the branch then: to let it through, clear what git names in the project folder.",
	check:
		"mfw would not run git there: what its check says is below, with what to do.",
	error: "It ended in an error mfw did not expect: the server log says why.",
};

const QUOTED_BY: Record<BlockedBy, string> = {
	git: "What git said",
	check: "What mfw’s check says",
	error: "What git said",
};

/** The owner's own pick or approval while it has failed to land and is not
 *  over: what refused the last try, what the job does now, and the answers
 *  that work then. Only a parked job can be tried again or redone; any can be
 *  stopped. A "Not now" lasts until the job changes: a hold that comes or goes
 *  has a note of its own. */
const decisionParkedCard = (
	item: CardSource,
	f: Extract<CardFacts, { kind: "decision_parked" }>,
): Body => {
	const wait = f.wait ?? { at: "parked" };
	const after = f.after ?? UNREAD;
	const branch = branchPhrase(item.onBranch);
	const reason = whyFailed(
		f.refusal ? QUOTED_BY[f.refusal] : "Why the last try failed",
		item.detail,
	);
	const below = reason ? "; what stopped it is below" : "";
	const refused = f.refusal ? ` ${REFUSED[f.refusal]}` : "";
	const tries =
		wait.at === "parked"
			? " If my tries run out, your choice ends, the task goes back to Ready, and nothing more of it merges until you approve it."
			: "";
	const options = parkedOptions(item, after, {
		retry:
			"Puts it back in the queue now instead of waiting for my next try, and uses none of my own tries. Your choice stands. If its branch no longer holds the commit that was checked, it is refused and says so.",
		redo: `Ends your choice: this attempt is set aside, with its branch left where it is, and the task goes back to Ready. ${after.lead ? `I can then ${AGAIN}` : NO_LEAD} Nothing is deleted.`,
		stop: "Ends your choice and the merge job: the branch is left as it is and does not merge.",
	});
	return {
		...base({
			title:
				f.decision === "pick"
					? "Your pick could not go onto its branch yet"
					: "The run you chose to merge could not go onto its branch yet",
			why: `I could not put it onto ${branch} on the last try${below}.${refused} ${choiceWaits(wait, branch)} Your choice stands meanwhile, and I may not end or change it on my own.${tries}`,
			options:
				wait.at === "parked"
					? options
					: options.filter((o) => o.id === "abandon_merge" || o.id === "open"),
			quotes: compact([reason]),
		}),
		later: {
			...NOT_NOW,
			consequence:
				"Sets this note aside until this merge job changes, such as at my next try; then it comes back. Nothing is approved or declined, and your choice keeps waiting.",
			done: "Set aside until this merge job changes. Nothing was approved or declined.",
		},
	};
};

const BUILDERS: Record<InboxKind, Builder> = {
	main_red: (item, f) => {
		const facts = f?.kind === "main_red" ? f : null;
		const hold = facts?.hold ?? HOLDS_NOTHING;
		const branch = branchPhrase(item.onBranch);
		const said = holdSay(hold);
		return base({
			title: `${capital(branch)} is red`,
			why: said.says.join(" ") || RED,
			facts: [
				...holdRows(said),
				...(facts?.stoppedBefore
					? [
							{
								label: "You had stopped one of these",
								value:
									"Something other than you has listed it again since. Stopping it again takes it out again.",
								first: true,
							},
						]
					: []),
			],
			options: [OPEN("the branch's checks", "Look at it")],
			quotes: compact([
				quote("Traced to the task", facts?.cause ?? "", "agent", 200),
				...heldQuotes(hold),
			]),
		});
	},
	clarify: (item, f) => {
		const n = f?.kind === "clarify" ? f.unanswered : 0;
		return base({
			title:
				n > 0
					? `Planning needs ${plural(n, "answer", "answers")} from you`
					: "Planning has your answers, but needs a push to go on",
			why: "The plan stops here until it is answered.",
			options: [
				{
					id: "open",
					label: n > 0 ? "Answer them" : "Take a look",
					consequence:
						"Puts the questions on the lead's screen. Your answers go to the planner and it carries on.",
					done: "Opened.",
					primary: true,
				},
			],
			quotes: compact([quote("The goal", item.detail, "agent", 300)]),
		});
	},
	review: (item, f) =>
		base({
			title: "Work is ready for your eyes",
			why:
				f?.kind === "returned"
					? f.why
					: "It is finished and waits for you to look before it lands.",
			options: [
				{
					...OPEN("the changes", "Look at the changes"),
					primary: true,
				},
			],
			quotes: compact([taskQuote(item)]),
		}),
	blocked: (item) =>
		base({
			title: "A task is stuck",
			why: "mfw ran out of ways to fix it on its own, so it needs you.",
			options: [OPEN("the task")],
			quotes: compact([
				taskQuote(item),
				quote("Why", item.detail, "agent", 400),
			]),
		}),
	failed_run: (item, f) => {
		const mode = f?.kind === "failed_run" ? f.mode : "failed";
		return base({
			title:
				mode === "import"
					? "An import needs your approval"
					: mode === "cleanup"
						? "Leftover processes need attention"
						: "A run ended with an error",
			why:
				mode === "import"
					? "The agent finished, but its changes are held until you say they may come in."
					: mode === "cleanup"
						? "Cleanup did not finish, so the task keeps its claim on its files."
						: "It was handled and nothing is waiting on you.",
			options: [OPEN("the run"), DISMISS()],
			quotes: compact([
				quote("Run", item.title.replace(/^[a-z ]+: /, ""), "agent", 200),
				quote("What it said", item.detail, "agent", 400),
			]),
		});
	},
	merge_parked: (item, f) =>
		f?.kind === "decision_parked"
			? decisionParkedCard(item, f)
			: parkedCard(item, f?.kind === "parked" ? f.after : UNREAD),
	host_grant: (item, f) => {
		const note = f?.kind === "host_grant" ? f.note : null;
		if (!note) return genericCard(item);
		const own = HOST_NOTE_CARDS[note.what](note);
		return base({
			title: own.title,
			why: own.why,
			options: own.options,
			// mfw's own words first, then each piece of data in a frame of its own.
			quotes: compact([
				quote("What to do", note.sentence, "host", 900),
				// A command is shown exactly as built: the quote rules would write
				// into it. It is printable ASCII, checked part by part, and short
				// enough to show whole (`host-notes.ts`).
				...note.data.map((d) =>
					d.command
						? { label: d.label, text: d.text, by: d.by }
						: quote(d.label, d.text, d.by, d.whole ? WHOLE_DATUM : 500),
				),
			]),
		});
	},
	trigger_disarmed: (item, f) => {
		if (f?.kind === "trigger_rearm")
			return base({
				title: "Triggers need to be armed again",
				why: "Saved arming that cannot be tied to this project is no longer used. Each of these stays off until you review it and arm it.",
				options: [OPEN("the triggers", "Review them"), DISMISS()],
				quotes: compact([quote("Triggers", f.ids.join(", "), "repo", 400)]),
			});
		return base({
			title: "A trigger switched itself off",
			why: "It will not run again until someone reviews it and turns it on.",
			options: [OPEN("the trigger", "Review it")],
			quotes: compact([
				quote(
					"Trigger",
					item.title.replace(/^trigger disarmed: /, ""),
					"repo",
					120,
				),
				quote("What changed", item.detail, "repo", 400),
			]),
		});
	},
	trigger_failed: (item) =>
		base({
			title: "A trigger's last run failed",
			why:
				item.severity === "critical"
					? "New work is held until it succeeds again."
					: "It tries again at its next turn, and the note clears when it works.",
			options: [OPEN("the trigger", "Look at it"), DISMISS()],
			quotes: compact([
				quote(
					"Trigger",
					item.title.replace(/^trigger failed: /, ""),
					"repo",
					120,
				),
				quote("What happened", item.detail, "repo", 400),
			]),
		}),
	project_checks: (item, f) => {
		const facts = f?.kind === "project_checks" ? f : null;
		if (facts?.state === "unreadable")
			return base({
				title: "I cannot read this project’s saved checks",
				why: "This affects every task in this project: without them I cannot tell what a merge must pass, so none goes through by itself. Repair the settings file; this note then goes.",
				options: [OPEN("the settings", "Review in settings")],
				quotes: compact([quote("Project", item.project, "repo", 80)]),
			});
		const waiting = (facts?.waiting ?? 0) > 0;
		return base({
			title:
				facts?.state === "never"
					? "You have not accepted this project’s checks"
					: facts?.state === "accepted"
						? "Merges wait on this project’s checks"
						: "Project checks changed",
			why: `${[
				"This affects every task in this project.",
				...(facts?.now ? projectSay(facts.now, waiting) : []),
			].join(" ")}${listed(facts?.commands ?? 0)}`,
			options: [OPEN("the settings", "Review in settings")],
			facts: waiting
				? [{ label: "Merges waiting", value: String(facts?.waiting) }]
				: [],
			quotes: compact([
				quote("Project", item.project, "repo", 80),
				quote("The checks", item.detail, "host", 600),
			]),
		});
	},
	new_check_failing: (item, f) => {
		const facts = f?.kind === "new_check_failing" ? f : null;
		const hold = facts?.hold ?? HOLDS_NOTHING;
		const project = facts?.project ?? true;
		const own = facts?.own ?? false;
		const repair = facts?.repair ?? "none";
		const [gate, wayOut] = gateSay(project, own, repair !== "none");
		const said = holdSay(hold, hasOpen(repair));
		return base({
			title: "A new check does not pass yet",
			why: [
				"No landed task is to blame: I have never seen this check pass.",
				...(hold.red ? [] : ["I have not marked the branch red for it."]),
				// On a red branch the hold's sentences say what the project's own holds.
				...(hold.red && project && !own ? [] : [gate]),
				REPAIR_SAY[repair],
				wayOut,
				...said.says,
			].join(" "),
			facts: holdRows(said),
			options: [OPEN("the settings", "Review in settings"), DISMISS()],
			quotes: compact([
				quote("The check", item.detail, "repo", 600),
				...heldQuotes({ ...hold, newProject: null }),
			]),
		});
	},
	repair_task_idle: (item) =>
		base({
			title: "A task I filed may have nothing left to do",
			why: "Each check I filed it for has since been seen to pass, or nothing requires it any more. I have not changed the task, and an agent may still be started on it. Archive it if you do not want that.",
			options: [
				OPEN("the task", "See the task"),
				DISMISS("Got it", "Hides this note. The task stays as it is."),
			],
			quotes: compact([quote("The task", item.detail, "repo", 200)]),
		}),
	default_check: () =>
		base({
			title: "Only “something changed” is checked",
			why: "Add your test command so unattended merges are protected.",
			options: [
				OPEN("the settings", "Add a check"),
				DISMISS("Got it", "Hides this note for this project."),
			],
		}),
	checks_kept: (item) =>
		base({
			title: "A check you accepted was taken off a task",
			why: "mfw ran it all the same before landing, and it passed. Nothing waits for you.",
			options: [OPEN("the task", "See the task"), DISMISS()],
			quotes: compact([quote("The check", item.detail, "repo", 300)]),
		}),
	unreadable_card: (item) =>
		base({
			title: "I can’t read one of your task cards",
			why: "It is on no list, nothing lands for it, and any approval it had is withdrawn. Fix its file on disk.",
			options: [OPEN("what has happened here")],
			quotes: compact([quote("File", item.detail, "repo", 160)]),
		}),
	push_refused: (item) =>
		base({
			title: "mfw would not push to your remote",
			why: "The repository's own git settings could run a program on this machine, so the push was refused. The remote falls behind until that is cleared.",
			options: [OPEN("the repository")],
			quotes: compact([quote("Reason", item.detail, "repo", 500)]),
		}),
	sweep_infra: (item, f) =>
		base({
			title: "The regression checks cannot give a reliable answer",
			why: "The same checks fail the same way at the last known good commit, so this looks like a problem with the machine and not with a task.",
			options: [
				OPEN("the details"),
				...(item.severity === "critical" ? [] : [DISMISS()]),
			],
			facts:
				f?.kind === "ambient_infra" && f.attempts > 0
					? [{ label: "Attempts so far", value: String(f.attempts) }]
					: [],
			quotes: compact([quote("What mfw saw", item.detail, "repo", 400)]),
		}),
	verify_infra: (item, f) =>
		base({
			title: "A completion check keeps crashing",
			why: "It is killed by a signal rather than failing, which points at the toolchain and not at the code.",
			options: [
				OPEN("the details"),
				...(item.severity === "critical" ? [] : [DISMISS()]),
			],
			facts:
				f?.kind === "ambient_infra" && f.attempts > 0
					? [{ label: "Attempts so far", value: String(f.attempts) }]
					: [],
			quotes: compact([quote("What mfw saw", item.detail, "repo", 400)]),
		}),
	admission: (item, f) => {
		// Otherwise the words can carry text from the repository's config:
		// quoted data, not a fact.
		const by = f?.kind === "mfw_words" ? "host" : "repo";
		return base({
			title: "A task cannot start yet",
			why: "mfw checked this machine before starting it and found something to fix first.",
			options: [OPEN("the task", "See what to fix")],
			quotes: compact([
				quote("What mfw found", item.detail, by, 400),
				quote("What to do", item.fix, by, 300),
			]),
		});
	},
	draft_failed: (item) =>
		base({
			title: "A draft could not be turned into a task",
			why: "Several attempts failed. Editing and saving the draft tries again.",
			options: [OPEN("the draft", "Open the draft")],
			quotes: compact([taskQuote(item, "Draft")]),
		}),
	ownership_conflict: (item) =>
		base({
			title: "Two tasks want the same files",
			why: "They will run one after the other, in priority order, unless a dependency orders them. Nothing is lost.",
			options: [OPEN("the first task", "Look at them"), DISMISS()],
			quotes: compact([quote("Which files", item.detail, "agent", 500)]),
		}),
	followups: (item, f) => {
		const n = f?.kind === "followups" ? f.count : 1;
		return base({
			title:
				n === 1
					? "An agent left one follow-up to sort"
					: `An agent left ${n} follow-ups to sort`,
			why: "They sit in the backlog and nothing starts until someone looks.",
			options: [OPEN("the task they came from", "Sort them"), DISMISS()],
			quotes: compact([quote("What they are", item.detail, "agent", 500)]),
		});
	},
	needs_answer: (item, f) =>
		base({
			title: askedTitle(f),
			why: "It stopped to ask, and its task waits until you answer.",
			options: [
				{
					id: "answer",
					label: "Send my answer",
					consequence:
						"Your answer goes to the agent and it carries on from where it stopped.",
					done: "Done. Your answer went to the agent and it is carrying on.",
					primary: true,
				},
				OPEN("the run", "See the run"),
			],
			// The answers it offered travel on the item (`answer.options`); the desk draws them as its own chips.
			quotes: compact([quote("The question", item.detail, "agent", 900)]),
		}),
	approval_pending: (item) =>
		base({
			title: "An agent wants to run something",
			why: "It is paused on a request only you can approve.",
			options: [
				{
					id: "approve_run",
					label: "Yes, go ahead",
					consequence:
						"That one request runs and the agent carries on. Its next request asks again.",
					done: "Done. The agent is carrying on.",
					primary: true,
					hold: true,
				},
				{
					id: "decline_run",
					label: "Not this time",
					consequence:
						"That request does not run. The agent is told it was refused.",
					done: "You declined. That request did not run.",
				},
				OPEN("the run", "See the run"),
			],
			// With no request summary the line is mfw's own, and nobody's claim.
			quotes: compact([
				quote(
					"It wants to",
					item.detail,
					item.hostText?.detail ? "host" : "agent",
					700,
				),
			]),
		}),
	stalled: (item, f) => {
		const background = f?.kind === "stalled" && f.cause === "background";
		return base({
			title: background
				? "An agent stopped on background work"
				: "An agent has gone quiet",
			why: background
				? "Its background jobs end when the session closes, so it will be resumed."
				: "It has written nothing for a while. mfw stops it if this goes on.",
			options: [OPEN("the run", "See the run")],
			quotes: compact([taskQuote(item, "Run")]),
		});
	},
	budget: (_item, f) =>
		f?.kind === "spend_pause"
			? base(
					spendPauseBody(f.pause, f.taskTitle, {
						amount,
						when,
						budgetName,
						quote,
					}),
				)
			: base({
					title: "A spending limit was reached",
					why: "What it covers waits until the limit is raised or starts again.",
					options: [OPEN("the budgets", "See the budgets")],
				}),
	auth_hold: (_item, f) => {
		const a = f?.kind === "auth_hold" ? f : null;
		const who = a ? providerName(a.provider) : "one of your agent accounts";
		return base({
			title: `${who} needs you to log in again`,
			why: `A run could not log in. Every task for ${who} waits, in every project, and nothing retries until you log in.`,
			options: [
				{
					...OPEN("the routing settings", "Open the settings"),
					consequence:
						"Opens the routing settings. Log in with the vendor's own login, then clear the hold there.",
				},
			],
			facts: a ? [{ label: "The hold lapses", value: when(a.until) }] : [],
		});
	},
	// No way to the lead's notebook until it exists: the reason is on the note.
	brain_stuck: (_item, f) => {
		const stuck = f?.kind === "lead_stuck" ? f : null;
		const waits = stuck
			? `${plural(stuck.waiting, "task waits", "tasks wait")} on the lead`
			: "tasks waiting on the lead wait";
		return base({
			title: "The lead has stopped making decisions",
			why: `It failed ${stuck ? plural(stuck.failures, "turn", "turns") : "several turns"} in a row. ${
				stuck?.now
					? agentsSay(stuck.now, waits)
					: `${waits.charAt(0).toUpperCase()}${waits.slice(1)}.`
			}`,
			options: [
				{
					id: "reset_circuit",
					label: "Try again",
					consequence:
						"Lets the lead make decisions again, starting with its next turn.",
					done: "Done. The lead will try again.",
					primary: true,
				},
			],
			quotes: compact([
				quote("What the last turn failed with", stuck?.error, "agent", 300),
			]),
		});
	},
	brain_notice: (item) =>
		base({
			title: "The lead asked for you",
			why: "It reached the end of what it may decide alone.",
			// While the owner's decision on its task waits, the task is not moved
			// to blocked, so this note is the only way to it.
			options: [...(item.taskId ? [OPEN("the task")] : []), DISMISS()],
			quotes: compact([
				quote("The lead says", item.title.replace(/^brain: /, ""), "lead", 300),
				quote("Details", item.detail, "lead", 700),
			]),
		}),
	brain_decision: (_item, f) => {
		if (f?.kind === "held") return heldCard(f.call);
		return base({
			title: "Let the lead go ahead?",
			why: "This kind of call is reserved for you.",
			right: "ask_first",
			options: [
				{
					id: "approve",
					label: "Yes, go ahead",
					consequence:
						"The held call runs once, after the lead checks it is still valid.",
					done: "Done.",
					primary: true,
				},
				{
					id: "decline",
					label: "Not this time",
					consequence: "Nothing runs. The lead is told you declined.",
					done: "You declined. Nothing ran.",
				},
			],
		});
	},
	brain_breaker: (_item, f) =>
		base({
			quotes: compact([
				quote(
					"Why it stopped",
					f?.kind === "lead_paused" ? f.reason : null,
					"agent",
					300,
				),
			]),
			title: "The lead's actions are paused",
			why: "It tripped its own safety stop. It can still read; running work continues.",
			options: [
				{
					id: "reset_breaker",
					label: "Let it act again",
					consequence:
						"Closes the stop. The lead may make changes again from its next turn.",
					done: "Done. The lead can act again.",
					primary: true,
				},
			],
		}),
	egress_budget: (_item, f) => {
		const e = f?.kind === "egress" ? f : null;
		const limit = e
			? `${Math.round(e.limitBytes / 1024 ** 2)} MiB`
			: "its limit";
		return base({
			title: "A run was stopped for sending too much out",
			why: "mfw's proxy closed its connections and refuses new ones. This could be a sign of data leaving the machine, so it waits for you.",
			options: [OPEN("the run", "Check the run")],
			facts: e
				? [
						{
							label: "Limit hit",
							value:
								e.scope === "total"
									? `${limit} in total`
									: `${limit} to one place`,
						},
					]
				: [],
			quotes: e
				? compact([quote("Last sent to", e.destination, "agent", 200)])
				: [],
		});
	},
	login_wait: (_item, f) => {
		const card = loginWaitCard(f);
		const beside = besideRed(!!f && "red" in f && f.red === true);
		return beside.length > 0
			? { ...card, why: [card.why, ...beside].join(" ") }
			: card;
	},
	dependency_change: (item) =>
		base({
			title: `Dependencies changed on ${branchPhrase(item.onBranch)}`,
			why: "It landed without asking, because no install script or command changed.",
			options: [OPEN("the task", "See the change"), DISMISS()],
			quotes: compact([quote("What landed", item.detail, "host", 500)]),
		}),
};

/** The commands the owner runs at a terminal: only they can finish one. */
const AT_TERMINAL: ReadonlySet<CodexLoginHolder> = new Set([
	"login",
	"migrate",
	"refresh",
]);

/** What keeps the login from everyone until the owner acts, by its cause. */
const LOGIN_BLOCKED = {
	record: {
		title: "mfw cannot tell who has the Codex login",
		why: "Its record of that is damaged, so it ends, moves and removes nothing.",
	},
	link: {
		title: "mfw cannot move the Codex login past a link",
		why: "A link stands where mfw needs a real folder of its own, and it moves and removes nothing past a link.",
	},
	files: {
		title: "mfw cannot work with its files for the Codex login",
		why: "Something stops it each time it tries.",
	},
} as const;

/** How a wait for the login ends, said of who had it. */
function waitEnds(holder: CodexLoginHolder): string {
	if (AT_TERMINAL.has(holder))
		return "Finish or close that command, and this goes on by itself.";
	if (holder === "leftover")
		return "mfw ends what a run leaves behind. If it cannot, a second note says what to do.";
	if (holder === "record")
		return "mfw cannot get past this by itself: another note says how to fix it.";
	return "This goes on by itself once the login is free, so there is nothing you need to do.";
}

function loginWaitCard(facts: CardFacts | undefined): Body {
	if (facts?.kind === "login_record") {
		const said = LOGIN_BLOCKED[facts.cause];
		return base({
			title: said.title,
			why: `${said.why} Until you fix it, nothing that needs this login starts, on any desk of this machine.`,
			options: [OPEN("what has happened here")],
			facts: [{ label: "Since", value: when(facts.since) }],
			// Whole: it names up to three paths, and its way out may come last.
			quotes: compact([quote("What you can do", facts.fix, "host", 2000)]),
		});
	}
	if (facts?.kind === "login_ended") {
		const what = facts.one ? "a process" : "processes";
		return base({
			title: facts.survived
				? `mfw tried to end ${what} still holding the Codex login`
				: `mfw ended ${what} that still had the Codex login`,
			why: facts.survived
				? "A run that is over left this behind. mfw tries again by itself, keeping a record of each time, and a second note says what to do if this does not end."
				: "A run that was over left this behind. mfw ends what a run leaves behind by itself and keeps a record of each time. There is nothing you need to do.",
			options: [OPEN("what has happened here"), DISMISS()],
			facts: [
				{ label: "Last", value: when(facts.at) },
				{ label: "Times in the last day", value: String(facts.times) },
			],
			quotes: compact([quote("What mfw ended", facts.report, "host", 600)]),
		});
	}
	if (facts?.kind === "login_stuck") {
		return base({
			title: "A process left behind is keeping the Codex login",
			why: facts.unrecorded
				? "mfw signals nothing now, because it cannot write its record of what it ends. Until it is gone, nothing that needs this login starts, on any desk of this machine."
				: "mfw tried to end it and could not. Until it is gone, nothing that needs this login starts, on any desk of this machine.",
			options: [OPEN("what has happened here")],
			facts: [{ label: "Since", value: when(facts.since) }],
			quotes: compact([
				quote("What you can do", facts.fix, "host", 600),
				quote(
					"What is left",
					`processes ${facts.pids.join(", ")}, from ${facts.from}`,
					"host",
					300,
				),
			]),
		});
	}
	const w = facts?.kind === "login_wait" ? facts : null;
	return base({
		title:
			w?.waiter === "lead"
				? "Your lead has been waiting a long while"
				: "A review has been waiting a long while",
		why: w
			? `It waits for the Codex login: ${lastTried(w.holder)}. ${waitEnds(w.holder)}`
			: "It waits for the Codex login, and goes on once that is free.",
		options: [
			OPEN("what it is about", "Take a look"),
			DISMISS(
				"Got it",
				"Hides this note. The wait goes on, and the note goes when it does.",
			),
		],
		facts: w ? [{ label: "Waiting since", value: when(w.since) }] : [],
		// From the board's files: the owner or an agent may have written it.
		quotes: compact([quote("Task", w?.taskTitle, "repo", 200)]),
	});
}

/** What every card says when no template knows the kind: honest, and with the raw note quoted. */
function genericCard(item: CardSource): Body {
	return base({
		title: "Something needs a look",
		why: "mfw raised a note that has no plain description yet.",
		options: [OPEN("it"), DISMISS()],
		quotes: compact([
			quote("What mfw said", item.title, "repo", 200),
			quote("Details", item.detail, "repo", 500),
		]),
	});
}

/** The one line above the title: who is asking. A template, never text from the item. */
const FROM_BY_KIND: Partial<Record<InboxKind, string>> = {
	brain_decision: "From the lead",
	brain_notice: "From the lead",
	brain_stuck: "The lead",
	brain_breaker: "The lead",
	needs_answer: "An agent asks",
	approval_pending: "An agent asks",
	stalled: "An agent",
	clarify: "The planner asks",
	review: "An agent finished",
	trigger_disarmed: "A trigger",
	trigger_failed: "A trigger",
};

const LOOK_BY_KIND: Partial<Record<InboxKind, CardLook>> = {
	needs_answer: "clarify",
	approval_pending: "clarify",
	clarify: "clarify",
	review: "review",
};

const RIGHT_OF_ATTENTION: Record<InboxItem["attention"], Right> = {
	act: "ask_first",
	know: "notify_after",
	ambient: "autonomous",
};

/** Items only an answer clears: no "got it" on them. */
const NO_DISMISS: ReadonlySet<string> = new Set([
	"brain_decision",
	"brain_breaker",
	"budget",
]);

/**
 * The card of one inbox item. `facts` is what the collector already knows in
 * structured form; without it the card falls back to the item's own fields.
 * An unknown kind gets an honest generic card.
 */
export function describeCard(
	item: CardSource,
	facts?: CardFacts,
): DecisionCard {
	const builder = (BUILDERS as Partial<Record<string, Builder>>)[item.kind];
	const body = builder ? builder(item, facts) : genericCard(item);
	const critical = item.severity === "critical";
	// A critical note, and a hold's way out, are never hidden by a click: each
	// clears when what it is about is cured.
	const options = [
		...body.options.filter(
			(o) =>
				o.id !== "dismiss" ||
				(!critical && !item.holds && !NO_DISMISS.has(item.kind)),
		),
		...(DEFERRABLE_KINDS.has(item.kind) ? [body.later ?? NOT_NOW] : []),
	];
	// Exactly one primary, and at most one.
	let seen = false;
	const normalized = options.map((o) => {
		if (!o.primary) return o;
		if (seen) return { ...o, primary: false };
		seen = true;
		return o;
	});
	return {
		generic: !builder,
		from:
			body.look === "env"
				? "Environment"
				: (FROM_BY_KIND[item.kind as InboxKind] ?? "From mfw"),
		look: body.look ?? LOOK_BY_KIND[item.kind as InboxKind] ?? "decide",
		critical,
		right: body.right ?? RIGHT_OF_ATTENTION[item.attention],
		actionClass: body.actionClass ?? null,
		title: body.title,
		why: body.why,
		options: normalized,
		facts: body.facts,
		quotes: body.quotes,
		leadReason: body.leadReason,
		...(body.commands ? { commands: body.commands } : {}),
	};
}
