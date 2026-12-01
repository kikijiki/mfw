import {
	isRunActivity,
	type RunActivity,
	type RunActivityDetail,
} from "@mfw/core/activity";
import { ModelId } from "@mfw/core/model-id";
import { parseAgentEvents } from "@mfw/daemon/agents/events";
import { actorOf, requireOwner, statusActorOf } from "@mfw/daemon/auth/actor";
import { recordHumanAction, taskOfRun } from "@mfw/daemon/human-actions";
import { blockedLandings } from "@mfw/daemon/landing-block";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { type ReviewWait, reviewWaits } from "@mfw/daemon/lead/review-waits";
import { rerouteRun } from "@mfw/daemon/reroute";
import { parseRoutingRecord } from "@mfw/daemon/routing";
import { RunNotUnconfirmedError } from "@mfw/daemon/run-engine";
import { pauseRun } from "@mfw/daemon/run-pause";
import { runPipsByTask } from "@mfw/daemon/run-pips";
import type { ProjectServices } from "@mfw/daemon/services";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { refuseTokenOverOwner } from "../owner-decision.ts";
import {
	createTRPCRouter,
	projectProcedure,
	publicProcedure,
	tokenAuthor,
	tokenTaskRunOnly,
} from "../trpc.ts";

/** The engine's refusals of a tool approval, each a plain `Error`, as the typed answer a note can read. */
const APPROVAL_REFUSALS: readonly [RegExp, TRPCError["code"], string][] = [
	[/^unknown run /, "NOT_FOUND", PLAIN.runGone],
	[/^run is not live$/, "CONFLICT", PLAIN.runNotLive],
	[/cannot resolve approvals$/, "BAD_REQUEST", PLAIN.approvalUnsupported],
	[/ is not pending$/, "CONFLICT", PLAIN.approvalNotWaiting],
];

/** A click on an approval that moved on is the owner's to read; any other failure is still a server fault. */
async function answeredApproval(run: () => Promise<void>): Promise<void> {
	try {
		await run();
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		const hit = APPROVAL_REFUSALS.find(([re]) => re.test(message));
		if (hit) throw new TRPCError({ code: hit[1], message: hit[2] });
		throw error;
	}
}

/** A call about a run this project does not record is the caller's mistake, said plainly. */
async function requireRun(svc: ProjectServices, runId: string): Promise<void> {
	if (!(await svc.registry.get(runId)))
		throw new TRPCError({ code: "NOT_FOUND", message: PLAIN.runGone });
}

/** What the UI shows of a run's routing decision: where it ran and why. Null on pre-routing rows. */
function routeOf(row: { routing: Record<string, unknown> | null }): {
	key: string;
	reason: string;
	detail: string;
	endpoint: string | null;
	/** Registry SSH host the run executed on; null = the daemon machine/RunPod. */
	hostId: string | null;
} | null {
	const d = parseRoutingRecord(row.routing);
	if (!d) return null;
	return {
		key: d.holdKey ?? d.provider,
		reason: d.reason,
		detail: d.detail ?? "",
		endpoint: d.endpoint?.id ?? null,
		hostId: d.hostId ?? null,
	};
}

/** Runs router. The transcript is parsed server-side into typed AgentEvents. */
export const runsRouter = createTRPCRouter({
	/** Cross-project "what is running right now". */
	active: publicProcedure.query(async ({ ctx }) => {
		const out = [];
		for (const svc of ctx.orchestrator.list()) {
			const rows = (
				await svc.registry.list({
					states: ["starting", "running", "ended", "finalizing", "merging"],
					atWork: true,
				})
			).filter((row) => row.kind !== "brain");
			const titles = titlesFor(svc, rows);
			// Only a finalizing run can be waiting for its review.
			const finalizing = rows.filter((r) => r.state === "finalizing");
			const waits =
				finalizing.length > 0
					? await reviewWaits(
							svc.handle.db,
							finalizing.map((r) => r.id),
						)
					: new Map<string, ReviewWait>();
			const stuck = new Set(
				rows.some((r) => r.state === "merging")
					? (await blockedLandings(svc.handle.db)).map((b) => b.runId)
					: [],
			);
			out.push(
				...rows.map((r) => ({
					project: svc.name,
					runId: r.id,
					kind: r.kind,
					state: r.state,
					// Only while its review waits for the Codex login: who had it at the last try.
					...(waits.has(r.id)
						? { reviewWaitsOn: waits.get(r.id)?.holder }
						: {}),
					...(stuck.has(r.id) ? { landingStuck: true } : {}),
					label: r.label,
					model: r.model,
					providerId: r.providerId,
					route: routeOf(r),
					reasoningEffort: r.reasoningEffort,
					taskId: r.taskId,
					taskTitle: r.taskId ? (titles.get(r.taskId) ?? null) : null,
					attempt: r.attempt,
					activity: activityOf(r),
					activityDetail: r.activityDetail as RunActivityDetail | null,
					/** Diff-scope sample once the scope watchdog writes one; null until then. */
					scopeSample: r.scopeSample,
					capabilities: r.capabilities,
					steerable:
						r.state === "running" &&
						r.capabilities.verified &&
						r.capabilities.steer,
					/** The running cost sampled while live (`run.usage_sampled`); null until the first sample. */
					liveCostUsd: r.usageLive?.costUsd ?? null,
					startedAt: r.startedAt.getTime(),
				})),
			);
		}
		out.sort((a, b) => b.startedAt - a.startedAt);
		return out;
	}),

	/**
	 * History pips for board cards: per task, its settled task runs (newest 12,
	 * oldest first) as `{ref, glyph}`. One query for the whole board.
	 */
	pipsByTask: projectProcedure
		.input(
			z.object({
				/** Omitted = every task with a settled run. */
				taskIds: z.array(z.string()).max(5000).optional(),
			}),
		)
		.query(({ ctx, input }) =>
			runPipsByTask(
				ctx.svc.handle.db,
				input.taskIds ? { taskIds: input.taskIds } : {},
			),
		),

	list: projectProcedure
		.input(
			z.object({
				taskId: z.string().optional(),
				limit: z.number().int().positive().max(200).default(50),
				/** Brain decisions are implementation diagnostics, not agent sessions. */
				includeInternal: z.boolean().default(false),
			}),
		)
		.query(async ({ ctx, input }) => {
			const rows = (await ctx.svc.registry.list({ taskId: input.taskId }))
				.filter((row) => input.includeInternal || row.kind !== "brain")
				.filter((row) => ctx.principal.kind !== "token" || row.kind === "task");
			const sorted = rows.sort(activeFirst).slice(0, input.limit);
			const titles = titlesFor(ctx.svc, sorted);
			return sorted.map((row) => ({
				...row,
				taskTitle: row.taskId ? (titles.get(row.taskId) ?? null) : null,
			}));
		}),

	/**
	 * Every project's runs in one call: the global Agents page. Live runs first,
	 * then newest. Rows drop the launch argv and the initial prompt (the run
	 * page reads those through `runs.get`), so a page of a few hundred rows
	 * across projects stays small. One title lookup per project, never per row.
	 */
	listAll: publicProcedure
		.input(
			z
				.object({
					limit: z.number().int().positive().max(500).default(100),
					includeInternal: z.boolean().default(false),
				})
				.default({ limit: 100, includeInternal: false }),
		)
		.query(async ({ ctx, input }) => {
			const perProject = await Promise.all(
				ctx.orchestrator.list().map(async (svc) => {
					// The agents list: a held run is on its desk's note, not here.
					const rows = (await svc.registry.list({ atWork: true }))
						.filter((row) => input.includeInternal || row.kind !== "brain")
						.sort(activeFirst)
						.slice(0, input.limit);
					const titles = titlesFor(svc, rows);
					return rows.map(
						({ argv: _argv, initialPrompt: _prompt, ...row }) => ({
							project: svc.name,
							...row,
							taskTitle: row.taskId ? (titles.get(row.taskId) ?? null) : null,
						}),
					);
				}),
			);
			return perProject.flat().sort(activeFirst).slice(0, input.limit);
		}),

	/**
	 * What the run is doing, separate from its lifecycle state (see
	 * `@mfw/core/activity`). Null activity: a row older than the
	 * classification, or a run the supervisor has not observed yet.
	 */
	activity: projectProcedure
		.input(z.object({ runId: z.string() }))
		.query(async ({ ctx, input }) => {
			const row = await ctx.svc.registry.get(input.runId);
			if (!row) return null;
			return {
				runId: row.id,
				state: row.state,
				activity: activityOf(row),
				detail: row.activityDetail as RunActivityDetail | null,
			};
		}),

	get: projectProcedure
		.input(z.object({ runId: z.string() }))
		.use(tokenTaskRunOnly)
		.query(async ({ ctx, input }) => {
			const row = await ctx.svc.registry.get(input.runId);
			if (!row) return null;
			const titles = titlesFor(ctx.svc, [row]);
			return {
				...row,
				/** The harness's own session handle (Claude session uuid, Codex thread id); null until reported. */
				nativeSessionId: row.nativeSessionId,
				route: routeOf(row),
				taskTitle: row.taskId ? (titles.get(row.taskId) ?? null) : null,
				/** Who vouches for the run's exit: the host, or only the agent. */
				provenance: await ctx.svc.registry.provenance(row.id),
			};
		}),

	/** Parsed transcript entries. Offset-addressed so the client appends. */
	entries: projectProcedure
		.input(
			z.object({
				runId: z.string(),
				offset: z.number().int().nonnegative().default(0),
			}),
		)
		.use(tokenTaskRunOnly)
		.query(async ({ ctx, input }) => {
			const { chunk, size, complete } = await ctx.svc.registry.readOutput(
				input.runId,
				"events.jsonl",
				input.offset,
			);
			return { entries: parseAgentEvents(chunk), offset: size, complete };
		}),

	/** The finalization journal: what the run did and where it stopped. */
	steps: projectProcedure
		.input(z.object({ runId: z.string() }))
		.query(({ ctx, input }) => ctx.svc.registry.steps(input.runId)),

	stop: projectProcedure
		.input(z.object({ runId: z.string() }))
		.use(tokenTaskRunOnly)
		.mutation(async ({ ctx, input }) => {
			await requireRun(ctx.svc, input.runId);
			await ctx.svc.engine.stop(input.runId);
			ctx.svc.supervisor.wake(); // finalize promptly, never inline
			await recordHumanAction(ctx.svc, {
				by: actorOf(ctx.principal),
				action: "runs.stop",
				runId: input.runId,
				taskId: await taskOfRun(ctx.svc, input.runId),
			});
			return { ok: true };
		}),

	/**
	 * Stop tracking a run whose remote machine is out of reach: nothing is
	 * contacted, and a run mfw can reach is refused (`runs.stop` is for those).
	 */
	endRemoteUnconfirmed: projectProcedure
		.input(z.object({ runId: z.string().min(1).max(200) }))
		.mutation(async ({ ctx, input }) => {
			await requireRun(ctx.svc, input.runId);
			try {
				await ctx.svc.engine.endRemoteUnconfirmed(input.runId);
			} catch (error) {
				if (error instanceof RunNotUnconfirmedError)
					throw new TRPCError({
						code: "PRECONDITION_FAILED",
						message: "that run's machine is not out of reach",
					});
				throw error;
			}
			ctx.svc.supervisor.wake();
			await recordHumanAction(ctx.svc, {
				by: actorOf(ctx.principal),
				action: "runs.stop",
				runId: input.runId,
				taskId: await taskOfRun(ctx.svc, input.runId),
			});
			return { ok: true };
		}),

	/**
	 * The owner's word that the machine of a run ended unconfirmed is gone: the
	 * run is finalized and what it holds is released (`RunEngine.confirmRemoteGone`).
	 */
	confirmRemoteGone: projectProcedure
		.input(z.object({ runId: z.string().min(1).max(200) }))
		.mutation(async ({ ctx, input }) => {
			await requireRun(ctx.svc, input.runId);
			try {
				await ctx.svc.engine.confirmRemoteGone(input.runId);
			} catch (error) {
				if (error instanceof RunNotUnconfirmedError)
					throw new TRPCError({
						code: "PRECONDITION_FAILED",
						message: "that run is not waiting for its machine to be confirmed",
					});
				throw error;
			}
			ctx.svc.supervisor.wake();
			await recordHumanAction(ctx.svc, {
				by: actorOf(ctx.principal),
				action: "runs.confirmRemoteGone",
				runId: input.runId,
				taskId: await taskOfRun(ctx.svc, input.runId),
			});
			return { ok: true };
		}),

	/**
	 * The owner's Pause: stop the run, keeping its workspace, and hold its task
	 * until the owner resumes the run or the task. Owner only.
	 */
	pause: projectProcedure
		.input(z.object({ runId: z.string() }))
		.mutation(async ({ ctx, input }) => {
			await requireRun(ctx.svc, input.runId);
			const out = await pauseRun(
				{
					registry: ctx.svc.registry,
					engine: ctx.svc.engine,
					actions: ctx.svc.brainRuntime.actions,
				},
				input.runId,
				actorOf(ctx.principal),
			);
			ctx.svc.supervisor.wake(); // finalize promptly, never inline
			await recordHumanAction(ctx.svc, {
				by: actorOf(ctx.principal),
				action: "runs.stop",
				runId: input.runId,
				taskId: out.taskId,
				input: { pause: true },
			});
			return { ok: true as const, held: out.taskId !== null };
		}),

	/** Saves the run's workspace and branch to `wip/<task>-<run>`, then removes both. PRECONDITION_FAILED (`RunLiveError`) while the run is live. */
	discard: projectProcedure
		.input(z.object({ runId: z.string() }))
		.mutation(async ({ ctx, input }) => {
			await requireRun(ctx.svc, input.runId);
			return ctx.svc.lifecycle.discardRun(
				input.runId,
				statusActorOf(actorOf(ctx.principal)),
			);
		}),

	/** Rejects with PRECONDITION_FAILED unless the run's driver verified it drains the steer channel. */
	steer: projectProcedure
		.input(z.object({ runId: z.string(), message: z.string().min(1) }))
		.mutation(async ({ ctx, input }) => {
			await requireRun(ctx.svc, input.runId);
			await ctx.svc.engine.steer(input.runId, input.message);
			await recordHumanAction(ctx.svc, {
				by: actorOf(ctx.principal),
				action: "runs.steer",
				runId: input.runId,
				taskId: await taskOfRun(ctx.svc, input.runId),
				reason: input.message,
			});
			return { ok: true };
		}),

	respondApproval: projectProcedure
		.input(
			z.object({
				runId: z.string(),
				requestId: z.string().min(1),
				decision: z.enum(["accept", "acceptForSession", "decline", "cancel"]),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await answeredApproval(() =>
				ctx.svc.engine.respondApproval(
					input.runId,
					input.requestId,
					input.decision,
				),
			);
			return { ok: true };
		}),

	/** The Run button, and a token's start: each is recorded and limited as who it is. */
	startTask: projectProcedure
		.input(
			z.object({
				taskId: z.string(),
				model: ModelId.optional(),
				// Not a token's to give: its input check allows `taskId` alone.
				overBudget: z.literal(true).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const by = actorOf(ctx.principal);
			await refuseTokenOverOwner(
				ctx.svc,
				tokenAuthor(ctx.principal),
				input.taskId,
			);
			const started = await ctx.svc.engine.startTask(input.taskId, {
				model: input.model,
				by,
				overBudget: input.overBudget,
			});
			await recordHumanAction(ctx.svc, {
				by,
				action: "runs.start",
				runId: started.runId,
				taskId: input.taskId,
				input: { kind: "task", ...(input.model ? { model: input.model } : {}) },
			});
			return started;
		}),

	startAction: projectProcedure
		.input(
			z.object({
				prompt: z.string().min(1),
				model: ModelId.optional(),
				overBudget: z.literal(true).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const by = requireOwner(actorOf(ctx.principal));
			const started = await ctx.svc.engine.startAction(input.prompt, {
				model: input.model,
				originRef: "human:ui",
				by,
				overBudget: input.overBudget,
			});
			await recordHumanAction(ctx.svc, {
				by,
				action: "runs.start",
				runId: started.runId,
				reason: input.prompt,
				input: { kind: "action" },
			});
			return started;
		}),

	startPlan: projectProcedure
		.input(
			z.object({
				goal: z.string().min(1),
				model: ModelId.optional(),
				overBudget: z.literal(true).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const by = requireOwner(actorOf(ctx.principal));
			const started = await ctx.svc.engine.startPlan(input.goal, {
				model: input.model,
				originRef: "human:ui",
				by,
				overBudget: input.overBudget,
			});
			await recordHumanAction(ctx.svc, {
				by,
				action: "runs.start",
				runId: started.runId,
				reason: input.goal,
				input: { kind: "plan" },
			});
			return started;
		}),

	startImport: projectProcedure
		.input(
			z.object({
				model: ModelId.optional(),
				/** Ids of `docs.suggestions` to record as doc sources along with the survey. */
				docSources: z.array(z.string().min(1)).max(40).optional(),
				overBudget: z.literal(true).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			let docSources: Awaited<ReturnType<typeof ctx.svc.docs.adopt>> = [];
			const by = requireOwner(actorOf(ctx.principal));
			const started = await ctx.svc.engine.startImport({
				model: input.model,
				originRef: "human:ui",
				by,
				overBudget: input.overBudget,
				// Recorded before the run starts (the survey prompt then names
				// them), and only once the start is allowed.
				beforePrompt: async () => {
					docSources = await ctx.svc.docs.adopt(input.docSources ?? []);
				},
			});
			await recordHumanAction(ctx.svc, {
				by,
				action: "runs.start",
				runId: started.runId,
				input: {
					kind: "import",
					...(docSources.length
						? { docSources: docSources.map((d) => d.id) }
						: {}),
				},
			});
			return { ...started, docSources };
		}),

	/**
	 * Move a run's work to another harness, model or host: stop it (the
	 * workspace is kept), then spawn `continue:<runId>` there through the brain's
	 * own launch path. Recorded as a human decision that wakes the brain.
	 * PRECONDITION_FAILED with `data.fix` when it cannot be done.
	 */
	reroute: projectProcedure
		.input(
			z.object({
				runId: z.string().min(1),
				harness: z.string().min(1).optional(),
				model: ModelId.optional(),
				effort: z
					.enum(["none", "low", "medium", "high", "xhigh", "max"])
					.optional(),
				target: z.string().min(1).optional(),
				/** Resume on the run's own route: nothing else needs to change. */
				keepRoute: z.boolean().optional(),
				brief: z.string().max(4000).optional(),
				reason: z.string().max(1000).optional(),
				overBudget: z.literal(true).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const { project: _project, ...rest } = input;
			const out = await rerouteRun(
				{
					handle: ctx.svc.handle,
					bus: ctx.svc.bus,
					registry: ctx.svc.registry,
					engine: ctx.svc.engine,
					holds: {
						executor: ctx.svc.brainRuntime.executor,
						budgets: ctx.svc.budgets,
					},
					wake: () => ctx.svc.supervisor.wake(),
				},
				{ ...rest, by: actorOf(ctx.principal) },
			);
			return { ok: true as const, ...out };
		}),
});

/** The stored activity, narrowed to the vocabulary (an unknown value reads as null). */
function activityOf(row: { activity: string | null }): RunActivity | null {
	return isRunActivity(row.activity) ? row.activity : null;
}

/** One pass over the in-memory task index per project; see `TaskService.titles`. */
function titlesFor(
	svc: ProjectServices,
	rows: readonly { taskId: string | null }[],
): Map<string, string> {
	const ids = new Set<string>();
	for (const row of rows) if (row.taskId) ids.add(row.taskId);
	return svc.tasks.titles(ids);
}

function activeFirst(
	a: { state: string; startedAt: Date },
	b: { state: string; startedAt: Date },
): number {
	const activity = Number(isActive(b.state)) - Number(isActive(a.state));
	return activity || b.startedAt.getTime() - a.startedAt.getTime();
}

function isActive(state: string): boolean {
	return (
		state === "starting" ||
		state === "running" ||
		state === "ended" ||
		state === "finalizing" ||
		state === "merging"
	);
}
