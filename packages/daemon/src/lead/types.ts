import { CODEX_LOGIN_HOLDERS } from "@mfw/core/events";
import { z } from "zod";
import { CLAIM_CLASSES } from "../claims.ts";
import { CANCEL_CAUSES } from "../merge-approval.ts";
import { spendHoldsSchema } from "./spend.ts";

/**
 * Shapes the `lead` router serves (LEAD-PLAN 3.3). Every output is parsed by
 * these schemas before it leaves the API, so a claim class that is not one of
 * the three, or a ref that is not a node ref, cannot reach a screen.
 *
 * The claim class of a span is set by the server's templates only. No text
 * that came from a task, a run or the brain is ever read back as a class.
 */

export const claimClassSchema = z.enum(CLAIM_CLASSES);
export const CLAIM_CLASS_SET: ReadonlySet<string> = new Set(CLAIM_CLASSES);

/** `task:<id>` | `run:<id>` | `decision:<n>` | `group:<id>` | `brain`. */
export const NODE_REF =
	/^(?:brain|(?:task|run|decision|group):[A-Za-z0-9_.-]{1,100})$/;

export const spanSchema = z.object({
	text: z.string().max(400),
	/** Null for a label (a task title) or plain connecting words. */
	claim: claimClassSchema.nullable(),
	ref: z.string().regex(NODE_REF).max(120).optional(),
	/** Words someone else wrote (a title repeated in a chat answer): drawn in a frame, never as the lead's. */
	data: z.literal(true).optional(),
});
export type Span = z.infer<typeof spanSchema>;

export const OVERRIDE_KINDS = [
	"main_red",
	"auth_hold",
	"egress_budget",
	"health_critical",
	"brain_failed",
	"brain_breaker",
] as const;
export const overrideKindSchema = z.enum(OVERRIDE_KINDS);
export type OverrideKind = z.infer<typeof overrideKindSchema>;

export const TONES = [
	"calm",
	"busy",
	"quiet",
	"attention",
	"trouble",
	"empty",
] as const;
export const toneSchema = z.enum(TONES);
export type Tone = z.infer<typeof toneSchema>;

export const narrationSchema = z.object({
	spans: z.array(spanSchema).max(40),
	tone: toneSchema,
	overrides: z.array(overrideKindSchema),
});
export type Narration = z.infer<typeof narrationSchema>;

export const brainSummarySchema = z.object({
	enabled: z.boolean(),
	state: z.enum(["off", "idle", "turn", "paused", "failed"]),
	generation: z.number().nullable(),
	liveTurnRunId: z.string().nullable(),
	failures: z.number(),
	error: z.string().nullable(),
	/** Why the lead is on hold: each is lifted only by whoever placed it. */
	holds: z.array(z.enum(["owner", "budget"])),
	/** A turn is due and another Codex has the one login. */
	waitingForLogin: z
		.object({
			holder: z.enum(CODEX_LOGIN_HOLDERS),
			since: z.number(),
			/** False: the host cannot say what kind of login it is. */
			chatgpt: z.boolean(),
			/** The task of the run that has it, when it is one of this project's. */
			task: z
				.object({ id: z.string().max(100), title: z.string().max(400) })
				.nullable()
				.optional(),
		})
		.nullable()
		.optional(),
});

/** What the client's `presenceOf` reads, minus the live-connection state only the browser knows. */
export const presenceInputSchema = z.object({
	brain: brainSummarySchema,
	/** Runs with an agent at work: running ones alone (`run-phase.ts`). */
	liveRuns: z.number().int().nonnegative(),
	/** Finished runs whose review waits for the Codex login. */
	reviewsWaiting: z.number().int().nonnegative().optional(),
	actItems: z.number().int().nonnegative(),
	chatPending: z.number().int().nonnegative(),
	directionsOpen: z.number().int().nonnegative(),
	breakerOpen: z.boolean(),
	stuckItem: z.boolean(),
	/** A spending pause holds work until the owner answers. */
	spendPause: z.boolean().optional(),
});
export type PresenceInput = z.infer<typeof presenceInputSchema>;

export const countsSchema = z.object({
	/** Agents at work: running runs alone. */
	working: z.number().int().nonnegative(),
	/** Finished runs whose review waits for the Codex login. */
	reviewsWaiting: z.number().int().nonnegative(),
	/** Other runs that are not over and have no agent counted at work: starting, wrapping up or landing. */
	unfinished: z.number().int().nonnegative(),
	needsYou: z.number().int().nonnegative(),
	heldBack: z.number().int().nonnegative(),
	landedSince: z.number().int().nonnegative(),
	failedSince: z.number().int().nonnegative(),
});
export type GlanceCounts = z.infer<typeof countsSchema>;

/** The one note on the desk. Titles and details are data: render as text. */
export const noteSchema = z.object({
	id: z.string().max(200),
	kind: z.string().max(60),
	severity: z.enum(["critical", "attention", "info"]),
	title: z.string().max(400),
	detail: z.string().max(2000),
	ref: z.string().max(200),
	ts: z.number(),
});
export type GlanceNote = z.infer<typeof noteSchema>;

export const spendSchema = z.object({
	/** Spend since local midnight, summed from the usage the agents reported. */
	todayUsd: z.number().nonnegative(),
	/** Of `todayUsd`, mfw's estimate: RunPod listed no price. */
	todayEstimatedUsd: z.number().nonnegative().optional(),
	agentUsd: z.number().nonnegative(),
	brainUsd: z.number().nonnegative(),
	/** The fullest dollar budget, or null when none is configured (never 0%). */
	budget: z
		.object({
			limitUsd: z.number(),
			/** Everything counted against the cap, as enforcement counts it: hostUsd + estimatedUsd + reportedUsd + runningUsd. */
			usedUsd: z.number(),
			hostUsd: z.number().optional(),
			/** Of `usedUsd`, mfw's estimate: not seen, and not the agents'. */
			estimatedUsd: z.number().optional(),
			reportedUsd: z.number().optional(),
			runningUsd: z.number().optional(),
			/** Reported past runs' shares: not counted against this cap. */
			beyondUsd: z.number().optional(),
			fraction: z.number(),
			window: z.string(),
			/** When the count began (ms): the screen says "since ...", from this. */
			windowStart: z.number().optional(),
			/** `machine`: the figure counts every desk on this machine, not this one alone. */
			scope: z.enum(["project", "machine"]).optional(),
		})
		.nullable(),
	/** Spending pauses waiting for the owner on this desk, over every budget. */
	pauses: z.number().int().nonnegative().optional(),
	/** What those pauses hold. */
	holds: spendHoldsSchema.optional(),
	claim: z.literal("agent-reported"),
});
export type GlanceSpend = z.infer<typeof spendSchema>;

export const glanceSchema = z.object({
	asOf: z.number(),
	latestSeq: z.number().int().nonnegative(),
	/** The owner's seen cursor (`engine_kv` `owner_seen_seq`), 0 when absent. */
	cursor: z.number().int().nonnegative(),
	/** When the cursor was written (ms): when the owner last looked. Null when there is no cursor. */
	cursorAt: z.number().nullable(),
	/** "Morning." / "Afternoon." / "Evening." / "Night.", from the hour passed in. */
	greeting: z.string(),
	narration: narrationSchema,
	meeting: narrationSchema,
	counts: countsSchema,
	presence: presenceInputSchema,
	note: noteSchema.nullable(),
	/** Other act items behind the note: "N more for later". */
	folded: z.number().int().nonnegative(),
	spend: spendSchema,
});
export type Glance = z.infer<typeof glanceSchema>;

// ---------------------------------------------------------------------------
// the plan (`lead.plan`, LEAD-PLAN 3.3 DeskPlan)
// ---------------------------------------------------------------------------

/**
 * What a node looks like. Every value is read from a host record (the task's
 * status, a live run's activity, an inbox item); none is guessed. `parked`
 * is only worn by a fold of parked cards, and `goal` / `goaldone` by an epic
 * or group node and the goal.
 */
export const DESK_NODE_STATES = [
	"done",
	"live",
	/** A run is open on it with no agent counted at work: starting, wrapping up, waiting for its review or landing. */
	"unfinished",
	/** Marked in progress, but no run exists: nothing is working on it. */
	"idle",
	"held",
	"failed",
	"blocked",
	"review",
	"wait",
	"drafting",
	"parked",
	"goal",
	"goaldone",
] as const;
export const deskNodeStateSchema = z.enum(DESK_NODE_STATES);
export type DeskNodeState = z.infer<typeof deskNodeStateSchema>;

export const PLAN_LENSES = ["now", "epics", "around"] as const;
export const planLensSchema = z.enum(PLAN_LENSES);
export type PlanLens = z.infer<typeof planLensSchema>;

export const NOTE_KINDS = [
	"landed",
	"running",
	"no_run",
	"failed",
	"needs_you",
	"up_next",
	"later",
	"review",
	"blocked",
	"drafting",
	"finished",
	// The open runs with no agent counted at work (`run-phase.ts`).
	"starting",
	"review_wait",
	"wrapping",
	"merging",
	/** Its landing keeps failing. */
	"stuck",
] as const;

const countSchema = z.number().int().nonnegative();
export const classCountsSchema = z.object({
	done: countSchema,
	working: countSchema,
	ready: countSchema,
	waiting: countSchema,
	needsOwner: countSchema,
	parked: countSchema,
});

export const planNodeSchema = z.object({
	id: z.string().max(120),
	/** `card` is a task; `group` an epic or group with a progress ring; `fold` one node standing for many finished or parked cards. */
	kind: z.enum(["card", "group", "fold"]),
	/** The board's task type for a card or group; null for a fold. */
	type: z.enum(["implementation", "spike", "epic", "maintenance"]).nullable(),
	/** A task title is data: render it as text. */
	title: z.string().max(400),
	state: deskNodeStateSchema,
	parent: z.string().max(100).nullable(),
	note: z.object({
		kind: z.enum(NOTE_KINDS),
		at: z.number().nullable(),
		/** `review_wait`: who had the Codex login when mfw last tried. */
		holder: z.enum(CODEX_LOGIN_HOLDERS).optional(),
	}),
	runIds: z.array(z.string().max(100)).max(20),
	/** The attempt group holding the card, when an agent has claimed it. */
	groupId: z.string().max(100).nullable(),
	/** The inbox item (decision card) waiting on the owner for this card. */
	cardId: z.string().max(200).nullable(),
	/** The agent working on the card right now, from the newest live run. */
	owner: z
		.object({
			runId: z.string().max(100),
			label: z.string().max(200),
			model: z.string().max(100),
			activity: z.string().max(40).nullable(),
		})
		.nullable(),
	/** A group's progress: counts by status class over everything under it. */
	ring: z
		.object({
			total: countSchema,
			open: countSchema,
			live: countSchema,
			counts: classCountsSchema,
		})
		.nullable(),
	/** A fold: how many children it stands for, and how many cards that is with everything inside them. */
	fold: z
		.object({
			class: z.enum(["done", "parked"]),
			count: countSchema,
			cards: countSchema,
		})
		.nullable(),
	/** Open prerequisites that are not drawn (folded, cut or outside the lens). */
	hiddenDeps: countSchema,
	/** `around` only: dependency hops from the card pointed at (0 is the card). */
	hop: z.number().int().min(0).max(2).nullable(),
});
export type PlanNode = z.infer<typeof planNodeSchema>;

export const planGoalSchema = z.object({
	/** A parent card that holds the work, or the project itself. */
	kind: z.enum(["parent", "project"]),
	id: z.string().max(100).nullable(),
	title: z.string().max(400),
	state: z.enum(["goal", "goaldone"]),
	counts: classCountsSchema.nullable(),
});

export const deskPlanSchema = z.object({
	asOf: z.number(),
	lens: planLensSchema,
	focus: z.string().nullable(),
	around: z.string().nullable(),
	limit: z.number().int(),
	/** The goal's title as a label span (claim null), or null when the goal is the project. */
	title: spanSchema.nullable(),
	goal: planGoalSchema,
	/** The epic or group opened with `focus`, with its ring. */
	scope: z
		.object({
			id: z.string().max(100),
			title: z.string().max(400),
			ring: planNodeSchema.shape.ring,
		})
		.nullable(),
	/** Where the card or scope sits: ancestors outermost first (the scope or card itself is not repeated). */
	place: z.array(z.object({ id: z.string(), title: z.string().max(400) })),
	nodes: z.array(planNodeSchema),
	/** `from` is the prerequisite, `to` the card that waits (the reverse of `tasks.graph`). */
	edges: z.array(z.object({ from: z.string(), to: z.string() })),
	/** Cards the fold nodes stand for. */
	folded: z.object({ done: countSchema, parked: countSchema }),
	/** Open nodes left out to stay inside `limit`. */
	notShown: countSchema,
	truncated: z.boolean(),
});
export type DeskPlan = z.infer<typeof deskPlanSchema>;

// ---------------------------------------------------------------------------
// since you left (`lead.since`, `lead.seen`, `lead.markSeen`, LEAD-PLAN 3.9)
// ---------------------------------------------------------------------------

/** What a moment is about: the digest's kinds, plus what the lead itself did. */
export const MOMENT_KINDS = [
	"done",
	"merged",
	"blocked",
	"review",
	"failed",
	"created",
	"clarify",
	"main_red",
	"rate_limited",
	"landing_cancelled",
	"moved_while_landing",
	"brain_action",
] as const;
export const momentKindSchema = z.enum(MOMENT_KINDS);
export type MomentKind = z.infer<typeof momentKindSchema>;

/** The most moments one `lead.since` page carries. */
export const SINCE_LIMIT_DEFAULT = 30;
export const SINCE_LIMIT_MAX = 60;

/**
 * One line of the story: events of one kind within one hour, folded. The
 * sentence is the host's (`spans`: classes chosen by the template, task titles
 * only as label spans, never parsed).
 */
export const momentSchema = z.object({
	/** The seq of the moment's first event: its identity, and what `before` pages by. */
	seq: z.number().int().nonnegative(),
	/** When the first and the last of its events were recorded (ms). */
	at: z.number(),
	until: z.number(),
	/** The start (ms) of the hour it falls in, in the zone the caller passed (`tzOffsetMin`). */
	hour: z.number(),
	kind: momentKindSchema,
	/** How many tasks, runs or actions it folds. */
	count: z.number().int().positive(),
	spans: z.array(spanSchema).min(1).max(24),
});
export type Moment = z.infer<typeof momentSchema>;

export const sinceSchema = z.object({
	asOf: z.number(),
	/** The owner's cursor this story runs from; 0 with none (then the last seven days). */
	sinceSeq: z.number().int().nonnegative(),
	latestSeq: z.number().int().nonnegative(),
	/** When the cursor was written: when the owner last looked. Null with no cursor. */
	cursorAt: z.number().nullable(),
	/** False when there is no cursor, so the story is "this week" and not "since you left". */
	anchored: z.boolean(),
	summary: narrationSchema,
	/** Oldest first. */
	moments: z.array(momentSchema).max(SINCE_LIMIT_MAX),
	/** Moments older than this page, left out. */
	notShown: z.number().int().nonnegative(),
	/** Pass back as `before` for the next older page; null at the start of the story. */
	nextBefore: z.number().int().nonnegative().nullable(),
	/** The read itself was cut (a flood of events): there is more before the first moment than `notShown` counts. */
	capped: z.boolean(),
});
export type Since = z.infer<typeof sinceSchema>;

export const seenSchema = z.object({
	seq: z.number().int().nonnegative(),
	/** When it was written (ms); null with no cursor. */
	at: z.number().nullable(),
	latestSeq: z.number().int().nonnegative(),
});
export type Seen = z.infer<typeof seenSchema>;

const markSchema = z.object({
	project: z.string(),
	seq: z.number().int().nonnegative(),
	at: z.number().nullable(),
	/** False when the cursor was already at or past it and stayed where it was. */
	moved: z.boolean(),
});
export const markSeenResultSchema = z.object({
	/** The cursor now. For `all`, the largest of the projects'. */
	seq: z.number().int().nonnegative(),
	at: z.number().nullable(),
	moved: z.boolean(),
	/** One entry per project marked (one for a single project). */
	projects: z.array(markSchema),
});
export type MarkSeenResult = z.infer<typeof markSeenResultSchema>;

// ---------------------------------------------------------------------------
// the task (`lead.task`, LEAD-PLAN 3.3)
// ---------------------------------------------------------------------------

export const TASK_HISTORY_DEFAULT = 20;
export const TASK_HISTORY_MAX = 300;
export const TASK_RUNS_DEFAULT = 10;
export const TASK_RUNS_MAX = 100;
export const TASK_EDGES_MAX = 40;
export const TASK_STEPS_MAX = 6;
/** The longest body served, in code points. A longer one is cut and says so. */
export const TASK_BODY_MAX = 60_000;

/**
 * One fact. `claim` is chosen by the server's template and is the only source
 * of the class the screen draws: `host-observed` (seen), `agent-reported`
 * (told) or `inference` (my read). `text` is the host's own words; `quote`
 * is data that came from an agent, a card or the lead, and is only ever drawn
 * inside quotation marks.
 */
export const taskFactSchema = z.object({
	claim: claimClassSchema,
	text: z.string().max(240),
	quote: z.string().max(400).nullable(),
	ref: z.string().regex(NODE_REF).max(120).optional(),
});
export type TaskFact = z.infer<typeof taskFactSchema>;

/** A card at the other end of a dependency: its title is a label (data). */
export const taskEdgeSchema = z.object({
	id: z.string().max(100),
	title: z.string().max(400),
	/** Null when no card of that id is on the board. */
	state: deskNodeStateSchema.nullable(),
});
export type TaskEdge = z.infer<typeof taskEdgeSchema>;

export const taskCheckSchema = z.object({
	kind: z.enum(["run", "files", "diff"]),
	/** The command or the file list, as data. Empty for a diff check. */
	detail: z.string().max(400),
	/** What the host's own verifier recorded for the newest run; `not_run` when it has not run. */
	result: z.enum(["passed", "failed", "not_run"]),
	/** The tail of a failed check's output, as data. */
	output: z.string().max(400).nullable(),
});

export const taskRunSchema = z.object({
	runId: z.string().max(100),
	label: z.string().max(200),
	model: z.string().max(100),
	state: z.string().max(40),
	activity: z.string().max(40).nullable(),
	startedAt: z.number(),
	finishedAt: z.number().nullable(),
	/** From the usage the agent reported (the spend ledger); null when none was. */
	costUsd: z.number().nonnegative().nullable(),
	live: z.boolean(),
	/** Its review waits for the Codex login: the kind of holder, which the app words. */
	waits: z.enum(CODEX_LOGIN_HOLDERS).nullable(),
});

export const taskStepSchema = z.object({
	at: z.number().nullable(),
	/** The tool's name, as data. */
	name: z.string().max(60),
	/** One line of what it was given, as data. */
	detail: z.string().max(160),
	/** The matching result in the transcript; null while there is none. */
	ok: z.boolean().nullable(),
});

export const taskHistorySchema = z.object({
	seq: z.number().int(),
	at: z.number(),
	kind: z.enum([
		"created",
		"moved",
		"landing_cancelled",
		"moved_while_landing",
	]),
	/** Why a landing was cancelled: a code, whose sentence the host writes. */
	cause: z.enum(CANCEL_CAUSES).nullable(),
	/** Board statuses (the card's own words), null for a creation. */
	from: z.string().max(40).nullable(),
	to: z.string().max(40).nullable(),
	/** Who moved it: only `owner`, `lead`, `host` or `other`; never a raw name. */
	by: z.enum(["owner", "lead", "host", "other"]),
	/** The reason given, as data. */
	reason: z.string().max(240).nullable(),
});

const countOnly = z.number().int().nonnegative();

export const deskTaskSchema = z.object({
	asOf: z.number(),
	task: z.object({
		id: z.string().max(100),
		/** A title is data: a label, drawn as text, never in the lead's voice. */
		title: z.string().max(400),
		status: z.string().max(40),
		type: z.enum(["implementation", "spike", "epic", "maintenance"]),
		priority: z.enum(["critical", "high", "medium", "low"]),
		size: z.enum(["xs", "s", "m", "l", "xl"]).nullable(),
		state: deskNodeStateSchema,
		/** The card's parent chain, outermost first (the card itself is not repeated). */
		place: z.array(
			z.object({ id: z.string().max(100), title: z.string().max(400) }),
		),
		labels: z.array(z.string().max(40)).max(10),
		/** The agent at work on it now, from the newest live run. */
		owner: z
			.object({
				runId: z.string().max(100),
				label: z.string().max(200),
				model: z.string().max(100),
				activity: z.string().max(40).nullable(),
			})
			.nullable(),
		/** How many cards sit directly under it (an epic or group). */
		children: countOnly,
	}),
	/** The one plain line, in the host's words. */
	line: spanSchema.nullable(),
	facts: z.array(taskFactSchema).max(24),
	/** The lead's standing intent for the card, when it has one: an inference. */
	intent: taskFactSchema.nullable(),
	/** The card's own checklist: ticked by whoever ticked it, never checked by the host. */
	criteria: z.object({
		total: countOnly,
		met: countOnly,
		items: z
			.array(z.object({ text: z.string().max(400), checked: z.boolean() }))
			.max(40),
	}),
	/** The definition of done: the host's checks and what its verifier recorded. */
	checks: z.object({
		verifier: z.string().max(40).nullable(),
		items: z.array(taskCheckSchema).max(20),
		/** The run the results belong to. */
		runId: z.string().max(100).nullable(),
	}),
	/** Cards it comes after (`after`) and cards that come after it (`before`). */
	deps: z.object({
		after: z.array(taskEdgeSchema).max(TASK_EDGES_MAX),
		afterTotal: countOnly,
		before: z.array(taskEdgeSchema).max(TASK_EDGES_MAX),
		beforeTotal: countOnly,
	}),
	runs: z.object({
		rows: z.array(taskRunSchema).max(TASK_RUNS_MAX),
		total: countOnly,
		failed: countOnly,
	}),
	/** The last tool calls of the newest live run, from its transcript: the agent's own account. */
	steps: z.object({
		runId: z.string().max(100).nullable(),
		rows: z.array(taskStepSchema).max(TASK_STEPS_MAX),
	}),
	history: z.object({
		rows: z.array(taskHistorySchema).max(TASK_HISTORY_MAX),
		total: countOnly,
	}),
	/** Whether a body or a spec exists, so the screen can offer to open it. */
	hasBody: z.boolean(),
});
export type DeskTask = z.infer<typeof deskTaskSchema>;

/** The card's body and spec, served on their own so a long one never rides with the facts. */
export const taskBodySchema = z.object({
	sections: z
		.array(
			z.object({
				kind: z.enum(["body", "spec"]),
				text: z.string().max(TASK_BODY_MAX * 2 + 8),
				/** Length of the original, in code points. */
				chars: countOnly,
				truncated: z.boolean(),
			}),
		)
		.max(2),
});
export type TaskBody = z.infer<typeof taskBodySchema>;
