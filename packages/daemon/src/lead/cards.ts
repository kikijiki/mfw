import type { ActionClass, Right } from "../brain-runtime/decision-rights.ts";
import type { SpendPause } from "../budgets.ts";
import { envReachStatement } from "../containment/dev-env-card.ts";
import type { InboxItem, InboxKind } from "../inbox.ts";
import { branchPhrase } from "./plain-errors.ts";
import { knownProviderName } from "./provider-names.ts";
import { quoteBlock, quoteData, sliceCodePoints } from "./quote-data.ts";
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
	by: "agent" | "lead" | "repo" | "host";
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
}

// ---------------------------------------------------------------------------
// what the collector knows beyond the item
// ---------------------------------------------------------------------------

/** The held call behind a `brain_decision` item. */
export type HeldCall =
	| { flavour: "host_merge"; args: Record<string, unknown> }
	| { flavour: "env_allow"; args: Record<string, unknown> }
	| {
			flavour: "tool";
			tool: string;
			args: Record<string, unknown>;
			effects: Record<string, unknown> | null;
	  };

/** Structured facts the collector already holds, so the card never parses a sentence. */
export type CardFacts =
	| { kind: "held"; call: HeldCall }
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
	| { kind: "main_red"; escalated: boolean }
	| { kind: "followups"; count: number }
	| { kind: "clarify"; unanswered: number }
	| { kind: "asked"; harness: string | null; taskTitle: string | null }
	| { kind: "ambient_infra"; attempts: number }
	| { kind: "new_check_failing"; fixFiled: boolean }
	| {
			kind: "project_checks";
			state: "accepted" | "changed" | "never";
			waiting: number;
	  };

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
	const text = quoteBlock(raw, max, by);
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
	if (call.flavour === "host_merge") return hostMergeCard(call.args);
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
				consequence: `Approving runs exactly this: ${what}. The lead checks it is still valid first.${pushes}`,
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
	};
}

function leadReason(raw: unknown): string | null {
	return quote("", raw, "lead", 400)?.text ?? null;
}

function isClass(v: unknown): v is ActionClass {
	return typeof v === "string" && v in CLASS_TEMPLATES;
}

function hostMergeCard(args: Record<string, unknown>): HeldBody {
	const paths = strings(args.paths);
	const count = num(args.pathCount) ?? paths.length;
	const pushes = args.pushes === true;
	const target = str(args.target);
	return {
		title: CLASS_TEMPLATES.host_executed_merge.question,
		why: `Landing this work changes ${plural(count, "file", "files")} that this machine later runs or loads. Nothing has landed yet.`,
		right: "ask_first",
		actionClass: "host_executed_merge",
		options: [
			{
				id: "approve",
				label: "Yes, go ahead",
				consequence: `Lets the merge queue land exactly this content${target ? ` on ${branchPhrase(target)}` : ""}${pushes ? " and push it to the remote" : ""}. If the content changes before then, you are asked again.`,
				done: `Done. It is approved and back in the merge queue${pushes ? ", and will be pushed once it lands" : ""}.`,
				queued: "Approved. It is back in the merge queue.",
				primary: true,
				hold: true,
			},
			{
				id: "decline",
				label: "Not this time",
				consequence:
					"Nothing lands. The merge is parked and the task is handed back; it comes back as a parked merge you can retry, redo or stop.",
				done: "You declined. Nothing landed. The merge is parked and the task is handed back.",
			},
		],
		facts: [
			{ label: "Files that change", value: String(count) },
			...(pushes
				? [{ label: "After landing", value: "pushed to the remote" }]
				: []),
		],
		quotes: compact([
			quote("Files", paths.join("\n"), "repo", 900),
			target ? quote("Target branch", target, "repo", 120) : null,
		]),
		leadReason: null,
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
		why: drifted
			? "The files that build the environment changed since you last allowed it, so runs here are refused until you decide."
			: "This environment was never allowed, so runs here are refused until you decide.",
		right: "ask_first",
		actionClass: "host_executed_merge",
		options: [
			{
				id: "approve",
				label: "Allow this environment",
				consequence: `Lets mfw build this ${source} environment once, in a sandbox, at this commit, and gives the result to every run. It records exactly the files listed here; if any of them change before you answer, you are asked again. ${envReachStatement(source)}`,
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
	Partial<Pick<DecisionCard, "right" | "actionClass" | "look">>;

const base = (b: Partial<Body> & Pick<Body, "title" | "why">): Body => ({
	options: [],
	facts: [],
	quotes: [],
	leadReason: null,
	...b,
});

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

const BUILDERS: Record<InboxKind, Builder> = {
	main_red: (item, f) => {
		const escalated = f?.kind === "main_red" ? f.escalated : false;
		const branch = branchPhrase(item.onBranch);
		return base({
			title: `${capital(branch)} is failing its checks`,
			why: escalated
				? "Landing work is paused. The repair was tried more than once and has not cleared it."
				: "Landing work is paused until the checks pass again, and nothing is repairing it right now.",
			options: [OPEN("the branch's checks", "Look at it")],
			quotes: compact([quote("What mfw saw", item.detail, "host", 400)]),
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
	review: (item) =>
		base({
			title: "Work is ready for your eyes",
			why: "It is finished and waits for you to look before it lands.",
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
	merge_parked: (item) =>
		base({
			title: `A finished task could not be brought onto ${branchPhrase(item.onBranch)}`,
			why: "It conflicted with that branch more than once, and mfw stopped retrying.",
			options: [
				{
					id: "retry_merge",
					label: "Try the merge again",
					consequence:
						"Puts the job back in the queue on the same branch. If the branch changed since it was checked, it is refused and says so; a repeat conflict parks it again.",
					done: "Back in the queue.",
					primary: true,
				},
				{
					id: "send_to_ready",
					label: "Redo the task",
					consequence:
						"Sets this attempt aside, with its branch left where it is, and moves the task back to ready so it can be done again. Nothing is deleted and nothing lands.",
					done: "The old attempt was set aside and the task went back to ready.",
					confirm: true,
				},
				{
					id: "abandon_merge",
					label: "Stop merging it",
					consequence:
						"Closes the merge job: the branch is left as it is, will not merge, and the job will not retry. The task's own status is left where it is.",
					done: "The merge job was abandoned.",
					confirm: true,
				},
				OPEN("the branch", "See the branch"),
			],
			quotes: compact([quote("What git said", item.detail, "repo", 500)]),
		}),
	trigger_disarmed: (item) =>
		base({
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
		}),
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
		const waiting = (facts?.waiting ?? 0) > 0;
		return base({
			title:
				facts?.state === "never"
					? "You have not accepted this project’s checks"
					: facts?.state === "accepted"
						? "Merges wait on this project’s checks"
						: "Project checks changed",
			why: waiting
				? "This affects every task in this project: merges wait for your one answer."
				: "This affects every task in this project. Work still lands: mfw runs what you accepted beside what is saved.",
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
	new_check_failing: (item, f) =>
		base({
			title: "A new check does not pass yet",
			why: `No landed task is to blame: I have never seen this check pass. I have not marked the branch broken or paused anything. Every merge still runs it, so work lands only if its result passes it. ${
				f?.kind === "new_check_failing" && f.fixFiled
					? "I filed one task to make it pass."
					: "Make it pass, or change the check in the settings."
			}`,
			options: [OPEN("the settings", "Review in settings"), DISMISS()],
			quotes: compact([quote("The check", item.detail, "repo", 600)]),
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
			options: [OPEN("the plan", "See the plan")],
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
	admission: (item) =>
		base({
			title: "A task cannot start yet",
			why: "mfw checked this machine before starting it and found something to fix first.",
			options: [OPEN("the task", "See what to fix")],
			// The remedy can carry text from the repository's config: quoted data, not a fact.
			quotes: compact([
				quote("What mfw found", item.detail, "repo", 400),
				quote("What to do", item.fix, "repo", 300),
			]),
		}),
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
	brain_stuck: () =>
		base({
			title: "The lead has stopped making decisions",
			why: "It failed several turns in a row. Agents keep working and finished work keeps landing; tasks waiting on the lead wait.",
			options: [
				{
					id: "reset_circuit",
					label: "Try again",
					consequence:
						"Lets the lead make decisions again, starting with its next turn.",
					done: "Done. The lead will try again.",
					primary: true,
				},
				OPEN("the lead's notebook", "See what happened"),
			],
		}),
	brain_notice: (item) =>
		base({
			title: "The lead asked for you",
			why: "It reached the end of what it may decide alone.",
			options: [OPEN("the lead's notebook", "Open it"), DISMISS()],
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
	brain_breaker: () =>
		base({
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
				OPEN("the lead's notebook", "See why"),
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
	dependency_change: (item) =>
		base({
			title: `Dependencies changed on ${branchPhrase(item.onBranch)}`,
			why: "It landed without asking, because no install script or command changed.",
			options: [OPEN("the task", "See the change"), DISMISS()],
			quotes: compact([quote("What landed", item.detail, "host", 500)]),
		}),
};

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
	// A critical note is never hidden by a click: it clears when it is cured.
	const options = [
		...body.options.filter(
			(o) => o.id !== "dismiss" || (!critical && !NO_DISMISS.has(item.kind)),
		),
		...(DEFERRABLE_KINDS.has(item.kind) ? [NOT_NOW] : []),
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
	};
}
