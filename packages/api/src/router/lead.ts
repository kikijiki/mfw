import { budgetedInbox } from "@mfw/daemon/act-budget";
import { collectGlance } from "@mfw/daemon/lead/glance";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { PLAN_LIMIT_DEFAULT, PLAN_LIMIT_MAX } from "@mfw/daemon/lead/plan";
import { collectPlan } from "@mfw/daemon/lead/plan-source";
import {
	PULSE_WINDOW_MINUTES_DEFAULT,
	PULSE_WINDOW_MINUTES_MAX,
	pulseSchema,
} from "@mfw/daemon/lead/pulse";
import { collectPulse } from "@mfw/daemon/lead/pulse-source";
import {
	collectSince,
	markOwnerSeen,
	readSeen,
	SeenBeyondLatestError,
} from "@mfw/daemon/lead/since";
import {
	SPEND_DAYS_MAX,
	spendViewSchema,
	tzSchema,
} from "@mfw/daemon/lead/spend";
import { collectSpend, visibleSources } from "@mfw/daemon/lead/spend-source";
import { collectTask, collectTaskBody } from "@mfw/daemon/lead/task-source";
import {
	deskPlanSchema,
	deskTaskSchema,
	glanceSchema,
	markSeenResultSchema,
	SINCE_LIMIT_DEFAULT,
	SINCE_LIMIT_MAX,
	seenSchema,
	sinceSchema,
	TASK_HISTORY_DEFAULT,
	TASK_HISTORY_MAX,
	TASK_RUNS_DEFAULT,
	TASK_RUNS_MAX,
	taskBodySchema,
} from "@mfw/daemon/lead/types";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	createTRPCRouter,
	projectInput,
	projectProcedure,
	publicProcedure,
} from "../trpc.ts";

/**
 * The desk's backend (LEAD-PLAN 3.3). A thin shell: the reads and the
 * narration live in `daemon/lead/*`. Every procedure here is owner-only
 * (`token-access.ts`) and absent from the brain's paths.
 */
export const leadRouter = createTRPCRouter({
	/**
	 * The desk's first screen: narration, counts, presence inputs, the one note,
	 * spend and the owner's seen cursor. Reads no task bodies.
	 */
	glance: projectProcedure
		.input(
			projectInput.extend({
				/** The caller's local hour for the greeting; the server's own when absent. */
				localHour: z.number().int().min(0).max(23).optional(),
				/** The owner's offset (and a clock change in the last day): "today" is their day, as on the spending screen. The server's own day when absent. */
				tzOffsetMinutes: tzSchema.shape.tzOffsetMinutes.optional(),
				before: tzSchema.shape.before,
			}),
		)
		.output(glanceSchema)
		.query(async ({ ctx, input }) => {
			// The act budget is machine-wide, so it is applied over every project's inbox.
			const budget = await budgetedInbox(ctx.orchestrator.list());
			return collectGlance(ctx.svc, {
				items: budget.items,
				now: Date.now(),
				...(input.localHour !== undefined
					? { localHour: input.localHour }
					: {}),
				...(input.tzOffsetMinutes !== undefined
					? {
							tz: {
								tzOffsetMinutes: input.tzOffsetMinutes,
								...(input.before ? { before: input.before } : {}),
							},
						}
					: {}),
			});
		}),

	/**
	 * The plan graph, cut on the server so a board of 1,300 cards never
	 * reaches the screen (see `daemon/lead/plan.ts` for the lens rules).
	 * Reads the task index (no bodies), the live and failed runs and the
	 * inbox items that wait on the owner.
	 */
	plan: projectProcedure
		.input(
			projectInput
				.extend({
					/** `now`: what is not finished. `epics`: the groups, one level. */
					lens: z.enum(["now", "epics"]).default("now"),
					/** `epics`: open this epic or group; `now`: only the work under it. */
					focus: z.string().min(1).max(100).optional(),
					/** The card pointed at or searched for: it and its 2-hop neighbourhood, always including it. */
					around: z.string().min(1).max(100).optional(),
					limit: z
						.number()
						.int()
						.min(1)
						.max(PLAN_LIMIT_MAX)
						.default(PLAN_LIMIT_DEFAULT),
					/** Draw the folded finished or parked cards (newest first, up to `limit`) instead of only counting them. */
					expand: z.enum(["done", "parked"]).optional(),
				})
				.refine((v) => v.around === undefined || v.focus === undefined, {
					message: "around and focus are exclusive",
				}),
		)
		.output(deskPlanSchema)
		.query(async ({ ctx, input }) => {
			const budget = await budgetedInbox(ctx.orchestrator.list());
			const plan = await collectPlan(ctx.svc, input, budget.items, Date.now());
			if (!plan)
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `no card ${input.around ?? input.focus ?? ""} on this board`,
				});
			return plan;
		}),

	/**
	 * What happened after the owner's seen cursor, folded into moments (see
	 * `daemon/lead/since.ts`): newest page first, at most `limit` moments,
	 * `before` pages to older ones. The sentences and claim classes are the
	 * host's; a task's title only ever arrives as a label span.
	 */
	since: projectProcedure
		.input(
			projectInput.extend({
				limit: z
					.number()
					.int()
					.min(1)
					.max(SINCE_LIMIT_MAX)
					.default(SINCE_LIMIT_DEFAULT),
				/** Only moments before this one (a moment's `seq`): the next older page. */
				before: z.number().int().positive().optional(),
				/** Minutes east of UTC, so a moment's hour is the owner's hour. */
				tzOffsetMin: z.number().int().min(-840).max(840).default(0),
			}),
		)
		.output(sinceSchema)
		.query(({ ctx, input }) =>
			collectSince(ctx.svc, {
				now: Date.now(),
				limit: input.limit,
				...(input.before !== undefined ? { before: input.before } : {}),
				tzOffsetMin: input.tzOffsetMin,
			}),
		),

	/**
	 * The owner's seen cursor: ONE per project, kept on the server, so every
	 * device agrees on where "you left here" is. 0 with none.
	 */
	seen: projectProcedure
		.input(projectInput)
		.output(seenSchema)
		.query(({ ctx }) => readSeen(ctx.svc)),

	/**
	 * "I'm caught up." Moves the cursor forward, never back.
	 *
	 *  - `{ project, seq }`: that project's cursor becomes `seq` unless it is
	 *    already past it (then nothing changes: two devices racing, or a
	 *    stale tab, cannot pull it back). A `seq` beyond the project's newest
	 *    event is a 400: nothing can have been seen that has not happened.
	 *  - `{ all: true }`: the fleet. Sequence numbers belong to a project, so
	 *    there is no single `seq`: every attached project is marked at its own
	 *    newest event.
	 *
	 * Only the owner marks (declared in `token-access.ts`); a token is refused.
	 */
	markSeen: publicProcedure
		.input(
			z
				.object({
					project: z.string().min(1).optional(),
					all: z.literal(true).optional(),
					seq: z.number().int().nonnegative().optional(),
				})
				.refine(
					(v) =>
						v.all === true
							? v.project === undefined && v.seq === undefined
							: v.project !== undefined && v.seq !== undefined,
					{
						message: "give a project and a seq, or all: true and nothing else",
					},
				),
		)
		.output(markSeenResultSchema)
		.mutation(async ({ ctx, input }) => {
			const now = Date.now();
			const mark = async (name: string, seq: number | null) => {
				let svc: ReturnType<typeof ctx.orchestrator.get>;
				try {
					svc = ctx.orchestrator.get(name);
				} catch (e) {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: PLAIN.projectUnknown,
						cause: e as Error,
					});
				}
				try {
					const to = seq ?? (await svc.events.latestSeq());
					const result = await markOwnerSeen(svc, to, now);
					// Other devices hear it at once (an owner session's live stream only). A mark that changed nothing, or was refused, says nothing.
					if (result.moved)
						svc.bus.signal({
							name: "owner.seen",
							seq: result.seq,
							at: result.at,
						});
					return { project: name, ...result };
				} catch (e) {
					if (e instanceof SeenBeyondLatestError)
						throw new TRPCError({
							code: "BAD_REQUEST",
							message: e.message,
							cause: e,
						});
					throw e;
				}
			};
			const projects =
				input.all === true
					? await Promise.all(
							ctx.orchestrator.list().map((s) => mark(s.name, null)),
						)
					: [await mark(input.project as string, input.seq as number)];
			const top = projects.reduce(
				(m, p) => (p.seq > m.seq ? p : m),
				projects[0] ?? { project: "", seq: 0, at: null, moved: false },
			);
			return {
				seq: top.seq,
				at: top.at,
				moved: projects.some((p) => p.moved),
				projects,
			};
		}),

	/**
	 * One card, read: its plain line, the facts with a claim class chosen by the
	 * server, the checks the host ran, both ends of its dependencies, its runs,
	 * the last steps of the agent's own transcript and its history. No body: it
	 * is served on its own by `taskBody`.
	 */
	task: projectProcedure
		.input(
			projectInput.extend({
				id: z.string().min(1).max(100),
				/** How many history rows to return, newest first. */
				historyLimit: z
					.number()
					.int()
					.min(1)
					.max(TASK_HISTORY_MAX)
					.default(TASK_HISTORY_DEFAULT),
				runsLimit: z
					.number()
					.int()
					.min(1)
					.max(TASK_RUNS_MAX)
					.default(TASK_RUNS_DEFAULT),
			}),
		)
		.output(deskTaskSchema)
		.query(async ({ ctx, input }) => {
			const budget = await budgetedInbox(ctx.orchestrator.list());
			const task = await collectTask(ctx.svc, input, budget.items, Date.now());
			if (!task)
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `no card ${input.id} on this board`,
				});
			return task;
		}),

	/**
	 * The activity waveform's levels: counts of host-recorded events per run and
	 * per card in fixed buckets (`daemon/lead/pulse.ts`). Reads the audit log's
	 * counted event types and nothing else: no card, no transcript, no text.
	 */
	pulse: projectProcedure
		.input(
			projectInput.extend({
				windowMinutes: z
					.number()
					.int()
					.min(1)
					.max(PULSE_WINDOW_MINUTES_MAX)
					.default(PULSE_WINDOW_MINUTES_DEFAULT),
				buckets: z.number().int().min(4).max(60).optional(),
			}),
		)
		.output(pulseSchema)
		.query(({ ctx, input }) =>
			collectPulse(
				ctx.svc.handle.db,
				{
					windowMinutes: input.windowMinutes,
					...(input.buckets !== undefined ? { buckets: input.buckets } : {}),
				},
				Date.now(),
			),
		),

	/**
	 * What the desk (or, with `room`, every desk this caller may see) has
	 * spent: bars per local day on the owner's clock, who and what it went on,
	 * the budgets and an honestly labelled projection. Three grouped ledger
	 * reads per desk; never a row per event.
	 */
	spend: publicProcedure
		.input(
			tzSchema
				.extend({
					// a desk's name: one attached before names were limited can be long
					project: z.string().min(1).max(4096).optional(),
					room: z.literal(true).optional(),
					days: z.number().int().min(1).max(SPEND_DAYS_MAX).default(7),
				})
				.refine((v) => (v.project === undefined) !== (v.room === undefined), {
					message: "give a project or room, not both",
				}),
		)
		.output(spendViewSchema)
		.query(async ({ ctx, input }) => {
			// The second lock: a caller bound to one desk sees that desk and no other.
			const visible = visibleSources(
				ctx.principal as { kind: string; project?: string | null },
				ctx.orchestrator.list(),
			);
			let sources = visible;
			if (input.project !== undefined) {
				sources = visible.filter((s) => s.name === input.project);
				if (sources.length === 0)
					throw new TRPCError({
						code: "NOT_FOUND",
						message: PLAIN.projectUnknown,
					});
			}
			const { tzOffsetMinutes, before } = input;
			return collectSpend(
				sources,
				input.project !== undefined ? "project" : "room",
				{
					now: Date.now(),
					days: input.days,
					tz: { tzOffsetMinutes, ...(before ? { before } : {}) },
				},
			);
		}),

	/** The card's body and spec, cleaned and cut, separate so a long one never rides with the facts. */
	taskBody: projectProcedure
		.input(projectInput.extend({ id: z.string().min(1).max(100) }))
		.output(taskBodySchema)
		.query(async ({ ctx, input }) => {
			const body = await collectTaskBody(ctx.svc, input.id);
			if (!body)
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `no card ${input.id} on this board`,
				});
			return body;
		}),
});
