import { z } from "zod";
import { CLAIM_CLASSES } from "../claims.ts";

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
});

/** What the client's `presenceOf` reads, minus the live-connection state only the browser knows. */
export const presenceInputSchema = z.object({
	brain: brainSummarySchema,
	liveRuns: z.number().int().nonnegative(),
	actItems: z.number().int().nonnegative(),
	chatPending: z.number().int().nonnegative(),
	directionsOpen: z.number().int().nonnegative(),
	breakerOpen: z.boolean(),
	stuckItem: z.boolean(),
});
export type PresenceInput = z.infer<typeof presenceInputSchema>;

export const countsSchema = z.object({
	working: z.number().int().nonnegative(),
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
	agentUsd: z.number().nonnegative(),
	brainUsd: z.number().nonnegative(),
	/** The fullest dollar budget, or null when none is configured (never 0%). */
	budget: z
		.object({
			limitUsd: z.number(),
			usedUsd: z.number(),
			fraction: z.number(),
			window: z.string(),
		})
		.nullable(),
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
