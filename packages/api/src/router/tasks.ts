import {
	actorOf,
	contentAuthorOf,
	type PersonStatusActor,
	requireOwner,
	statusActorOf,
} from "@mfw/daemon/auth/actor";
import {
	latestEventSeq,
	ownerApprovalStamp,
} from "@mfw/daemon/claims-evidence";
import { LIVE_RUN_STATES } from "@mfw/daemon/flow";
import { recordHumanAction } from "@mfw/daemon/human-actions";
import { ChecksUnreadError } from "@mfw/daemon/merge-queue";
import { ownerDecisions } from "@mfw/daemon/owner-decision";
import { isDefinition } from "@mfw/daemon/recurring-checks";
import { RoutingError, resolveProviderRef } from "@mfw/daemon/routing";
import type { ProjectServices } from "@mfw/daemon/services";
import {
	type MovedTask,
	NotInReviewError,
	TaskClaimedError,
	type TokenAuthor,
} from "@mfw/daemon/task-service";
import { TaskGoneError } from "@mfw/daemon/tasks/index";
import {
	LIST_DEFAULT_LIMIT,
	LIST_MAX_LIMIT,
	SEARCH_MAX_LIMIT,
} from "@mfw/daemon/tasks/slim";
import {
	LocalStagingResourceRequirementSchema,
	MODEL_TIERS,
	OwnsSchema,
	ReopenConditionSchema,
	TaskResourceRequirementSchema,
	VerificationPlanSchema,
} from "@mfw/daemon/tasks/types";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	ownerEnds,
	refuseTokenOverOwner,
	stillWaits,
} from "../owner-decision.ts";
import { CommitId, UnshownKeys } from "../shown-change.ts";
import { createTRPCRouter, projectProcedure, tokenAuthor } from "../trpc.ts";

/** Tasks router. Inputs are validated here; the server owns markdown serialization. */

const statusEnum = z.enum([
	"draft",
	"backlog",
	"ready",
	"in_progress",
	"blocked",
	"review",
	"done",
	"archived",
]);
const creatableStatusEnum = z.enum([
	"backlog",
	"ready",
	"in_progress",
	"blocked",
	"review",
	"done",
	"archived",
]);

/** Routing pin: a harness (`claude-cli`, `codex-cli`) or a project endpoint id; null clears. */
const providerPin = z
	.string()
	.regex(/^[A-Za-z0-9_-]+$/)
	.nullish();
/** Routing pin: an exact model id; null clears. */
const modelPin = z.string().trim().min(1).nullish();

/** Refuse a provider pin the project cannot route, with the fix, before anything is written. */
async function assertRoutable(
	svc: ProjectServices,
	provider: string | null | undefined,
): Promise<void> {
	if (!provider) return;
	const { values } = await svc.settings.get();
	try {
		resolveProviderRef(provider, values.routing);
	} catch (e) {
		if (e instanceof RoutingError)
			throw new TRPCError({ code: "BAD_REQUEST", message: e.message });
		throw e;
	}
}

type MoveInput = {
	id: string;
	to: z.infer<typeof statusEnum>;
	reason?: string | undefined;
	cancelRun?: boolean | undefined;
	discard?: boolean | undefined;
};

/** The guarded human move, with the cancel-run escape. */
async function moveTask(
	svc: ProjectServices,
	input: MoveInput,
	actor: PersonStatusActor,
	token?: TokenAuthor,
): Promise<MovedTask> {
	try {
		return await svc.tasks.move(input.id, input.to, actor, input.reason, {
			discard: input.discard,
			...(token ? { token } : {}),
		});
	} catch (e) {
		if (!(e instanceof TaskClaimedError) || !input.cancelRun) throw e;
		// Stopping a run that already committed work and closing its task
		// would strand that work: refuse before killing anything.
		await svc.tasks.assertClosable(input.id, input.to);
		try {
			await svc.engine.stop(e.runId);
		} catch (stopErr) {
			// Best-effort: the run may already be dead; the claim is cleared anyway.
			svc.log.warn(
				{ err: stopErr, runId: e.runId, taskId: input.id },
				"cancelRun: engine.stop failed, releasing the claim anyway",
			);
		}
		svc.supervisor.wake(); // finalize promptly, never inline
		const released = await svc.tasks.release(
			input.id,
			e.runId,
			input.to,
			actor,
			input.reason,
		);
		// Claim was reassigned since the guard (a resume): re-run the guarded
		// move so a live claim surfaces as a conflict.
		return (
			released ??
			(await svc.tasks.move(input.id, input.to, actor, input.reason))
		);
	}
}

/** One acceptance criterion; `id` is the checklist item id as read (omit for a new item). */
const criterionInput = z.object({
	id: z.string().min(1).optional(),
	text: z.string().min(1),
	checked: z.boolean().default(false),
});

/** One operation on the acceptance checklist; a selector is an item id or a unique text prefix. */
const criteriaOpInput = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("add"),
		text: z.string().min(1),
		checked: z.boolean().optional(),
	}),
	z.object({ op: z.literal("toggle"), selector: z.string().min(1) }),
	z.object({ op: z.literal("remove"), selector: z.string().min(1) }),
	z.object({
		op: z.literal("set"),
		selector: z.string().min(1),
		checked: z.boolean(),
	}),
	z.object({
		op: z.literal("edit"),
		selector: z.string().min(1),
		text: z.string().min(1),
	}),
]);

/** Shared core schema: the parser, verifier and this endpoint all validate against it. */
const verificationInput = VerificationPlanSchema.nullable();

/** The fields of a patch that change what the task asks for. */
const CONTENT_FIELDS = ["title", "body", "type", "criteria", "verification"];

/** A task closed is one the owner is finished deciding about. */
const closes = (to: z.infer<typeof statusEnum>) =>
	to === "done" || to === "archived";

/** One thing the branch is red for, as `Maintenance.redItems` names it. */
const RedItemKey = z
	.string()
	.regex(/^([0-9a-f]{32}|earlier:[A-Za-z0-9][A-Za-z0-9_.-]{0,100})$/);

export const tasksRouter = createTRPCRouter({
	/**
	 * One page of slim cards (no body, no template check) in id order. The
	 * cursor is the last id number returned, so a page does not shift while
	 * cards are created or closed. `total` counts every match, whatever the
	 * page. The document is `get`.
	 */
	list: projectProcedure
		.input(
			z.object({
				status: z.array(statusEnum).max(8).optional(),
				/** A parent id; `null` selects top-level cards only. */
				parent: z.string().min(1).max(100).nullable().optional(),
				kind: z
					.enum(["implementation", "spike", "epic", "maintenance"])
					.optional(),
				/** Every word must occur in the id or the title. */
				q: z.string().max(200).optional(),
				cursor: z
					.string()
					.regex(/^\d{1,15}$/)
					.optional(),
				limit: z
					.number()
					.int()
					.min(1)
					.max(LIST_MAX_LIMIT)
					.default(LIST_DEFAULT_LIMIT),
			}),
		)
		.query(({ ctx, input }) => ctx.svc.tasks.listPage(input)),

	/**
	 * Counts by status class for every card with children under `parent` (the
	 * top level when absent), the childless rest counted together, and the
	 * dependency edges between those siblings. Read from the index; no body.
	 */
	rollup: projectProcedure
		.input(z.object({ parent: z.string().min(1).max(100).optional() }))
		.query(({ ctx, input }) => ctx.svc.tasks.rollup(input.parent)),

	/**
	 * The cards that are not done or archived, each with the dependencies still
	 * holding it and the live run working on it, plus the edges between them.
	 */
	now: projectProcedure.query(async ({ ctx }) => {
		const [set, live] = await Promise.all([
			ctx.svc.tasks.nowSet(),
			ctx.svc.registry.list({ states: [...LIVE_RUN_STATES], atWork: true }),
		]);
		const latest = new Map<string, (typeof live)[number]>();
		for (const run of live) if (run.taskId) latest.set(run.taskId, run); // oldest first: the newest wins
		return {
			items: set.items.map((item) => {
				const run = latest.get(item.id);
				return {
					...item,
					run: run
						? {
								id: run.id,
								state: run.state,
								activity: run.activity ?? null,
								startedAt: run.startedAt,
							}
						: null,
				};
			}),
			edges: set.edges,
		};
	}),

	/** Best matches first, each with where it sits (`Epic › Group`). At most 20. */
	search: projectProcedure
		.input(
			z.object({
				q: z.string().min(1).max(200),
				limit: z
					.number()
					.int()
					.min(1)
					.max(SEARCH_MAX_LIMIT)
					.default(SEARCH_MAX_LIMIT),
			}),
		)
		.query(({ ctx, input }) => ctx.svc.tasks.search(input.q, input.limit)),

	get: projectProcedure
		.input(z.object({ id: z.string() }))
		.query(({ ctx, input }) => ctx.svc.tasks.get(input.id)),

	graph: projectProcedure.query(({ ctx }) => ctx.svc.tasks.graph()),

	/** Unfinished tasks whose `owns` overlap with no dependency ordering them. */
	ownershipConflicts: projectProcedure.query(({ ctx }) =>
		ctx.svc.tasks.ownershipConflicts(),
	),

	/** The template a task of this type is written against, or null. */
	template: projectProcedure
		.input(
			z.object({
				type: z.enum(["implementation", "spike", "epic", "maintenance"]),
			}),
		)
		.query(({ ctx, input }) => ctx.svc.tasks.templateFor(input.type)),

	create: projectProcedure
		.input(
			z.object({
				title: z.string().min(1),
				body: z.string().default(""),
				type: z
					.enum(["implementation", "spike", "epic", "maintenance"])
					.default("implementation"),
				priority: z
					.enum(["critical", "high", "medium", "low"])
					.default("medium"),
				size: z.enum(["xs", "s", "m", "l", "xl"]).nullish(),
				labels: z.array(z.string()).default([]),
				dependsOn: z.array(z.string()).default([]),
				criteria: z.array(criterionInput).default([]),
				verification: verificationInput.optional(),
				requiresResources: z.array(TaskResourceRequirementSchema).default([]),
				executionTarget: z.string().min(1).default("local"),
				localStagingResources: z
					.array(LocalStagingResourceRequirementSchema)
					.default([]),
				requireReview: z.boolean().default(false),
				owns: OwnsSchema.default([]),
				modelTier: z.enum(MODEL_TIERS).nullish(),
				provider: providerPin,
				model: modelPin,
				reopenWhen: z.array(ReopenConditionSchema).default([]),
				/** Usually omitted (backlog, through the DoR gate); lets a human file straight into `ready`. */
				status: creatableStatusEnum.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await assertRoutable(ctx.svc, input.provider);
			const token = tokenAuthor(ctx.principal);
			const by = actorOf(ctx.principal);
			const created = await ctx.svc.tasks.create(
				{
					...input,
					// A token's task never promotes itself: dispatch is a separate scope.
					readyMode:
						input.status === "backlog" || ctx.principal.kind === "token"
							? "manual"
							: "automatic",
				},
				token ? { token } : { by: contentAuthorOf(by) },
			);
			await recordHumanAction(ctx.svc, {
				by,
				action: "tasks.create",
				taskId: created.id,
				input: {
					title: input.title,
					type: input.type,
					...(input.status ? { status: input.status } : {}),
				},
			});
			return created;
		}),

	/** Quick capture: one line in, a `draft` card out with no LLM call. Expansion runs async with bounded retries; the raw text is kept as `draftPrompt`. */
	captureQuick: projectProcedure
		.input(
			z.object({
				text: z.string().min(1),
				afterExpansion: z.enum(["backlog", "ready"]).default("ready"),
				requireReview: z.boolean().default(false),
				/** Stable across retries so a lost mobile response cannot duplicate. */
				requestId: z.string().min(1).max(128).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const by = actorOf(ctx.principal);
			const token = tokenAuthor(ctx.principal);
			const captured = await ctx.svc.tasks.captureQuick(
				input.text,
				input.requestId,
				input.afterExpansion,
				input.requireReview,
				token ? { token } : { by: contentAuthorOf(by) },
			);
			await recordHumanAction(ctx.svc, {
				by,
				action: "tasks.capture",
				taskId: captured.id,
				input: { afterExpansion: input.afterExpansion },
			});
			return captured;
		}),

	/** `baseRev` is the optimistic-concurrency token; omitting it is last-write-wins. The UI always sends it so concurrent edits raise CONFLICT. */
	update: projectProcedure
		.input(
			z.object({
				id: z.string(),
				baseRev: z.number().int().optional(),
				patch: z.object({
					title: z.string().min(1).optional(),
					body: z.string().optional(),
					type: z
						.enum(["implementation", "spike", "epic", "maintenance"])
						.optional(),
					priority: z.enum(["critical", "high", "medium", "low"]).optional(),
					size: z.enum(["xs", "s", "m", "l", "xl"]).nullish(),
					labels: z.array(z.string()).optional(),
					dependsOn: z.array(z.string()).optional(),
					criteria: z.array(criterionInput).optional(),
					verification: verificationInput.optional(),
					requiresResources: z.array(TaskResourceRequirementSchema).optional(),
					executionTarget: z.string().min(1).optional(),
					localStagingResources: z
						.array(LocalStagingResourceRequirementSchema)
						.optional(),
					requireReview: z.boolean().optional(),
					afterExpansion: z.enum(["backlog", "ready"]).optional(),
					owns: OwnsSchema.optional(),
					modelTier: z.enum(MODEL_TIERS).nullish(),
					provider: providerPin,
					model: modelPin,
					reopenWhen: z.array(ReopenConditionSchema).optional(),
				}),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await assertRoutable(ctx.svc, input.patch.provider);
			const token = tokenAuthor(ctx.principal);
			const by = actorOf(ctx.principal);
			if (CONTENT_FIELDS.some((field) => field in input.patch))
				await refuseTokenOverOwner(ctx.svc, token, input.id);
			const edited = await ctx.svc.tasks.edit(input.id, input.patch, {
				baseRev: input.baseRev,
				source: "api",
				...(token ? { token } : { by: contentAuthorOf(by) }),
			});
			await recordHumanAction(ctx.svc, {
				by,
				action: "tasks.update",
				taskId: input.id,
				input: {
					fields: Object.keys(input.patch),
					...(input.baseRev !== undefined ? { baseRev: input.baseRev } : {}),
				},
			});
			return edited;
		}),

	/** The checks a task and the tasks under it are held to. */
	heldChecks: projectProcedure
		.input(z.object({ id: z.string() }))
		.query(({ ctx, input }) => ctx.svc.tasks.heldChecks(input.id)),

	/** Every epic or parent task held to checks, for the project's settings. */
	heldCheckHolders: projectProcedure.query(({ ctx }) =>
		ctx.svc.tasks.heldCheckHolders(),
	),

	/** The owner retires one of them from the task and everything under it. */
	retireCheck: projectProcedure
		.input(
			z.object({ id: z.string(), key: z.string().regex(/^[0-9a-f]{32}$/) }),
		)
		.mutation(async ({ ctx, input }) => {
			const owner = requireOwner(actorOf(ctx.principal));
			const tasks = await ctx.svc.tasks.retireCheck(owner, input.id, input.key);
			const definition = isDefinition(input.id);
			await recordHumanAction(ctx.svc, {
				by: owner,
				action: "tasks.retireCheck",
				// A recurring definition's id names no task.
				...(definition ? {} : { taskId: input.id }),
				input: {
					key: input.key,
					tasks: tasks.length,
					...(definition ? { definition: input.id } : {}),
				},
			});
			return { tasks };
		}),

	/** What "Stop requiring this check", on the red branch's note, would end. */
	stopRequiringPreview: projectProcedure
		.input(z.object({ key: RedItemKey }))
		.query(({ ctx, input }) => {
			requireOwner(actorOf(ctx.principal));
			return ctx.svc.maintenance.stopView(input.key);
		}),

	/** The owner stops requiring it, everywhere (`Maintenance.stopRequiring`). */
	stopRequiring: projectProcedure
		.input(z.object({ key: RedItemKey }))
		.mutation(async ({ ctx, input }) => {
			const owner = requireOwner(actorOf(ctx.principal));
			const ended = await ctx.svc.maintenance.stopRequiring(owner, input.key);
			await recordHumanAction(ctx.svc, {
				by: owner,
				action: "tasks.stopRequiring",
				input: {
					key: input.key,
					project: ended.places?.project ?? false,
					tasks: ended.places?.tasks.length ?? 0,
					unreadable: ended.places?.unreadable.length ?? 0,
					definitions: ended.places?.definitions.length ?? 0,
				},
			});
			return ended;
		}),

	/** One acceptance checklist operation, applied under the task's lock (concurrent toggles both land). A board rule that refuses it is `PRECONDITION_FAILED`, listing the violations. */
	criteria: projectProcedure
		.input(
			z.object({
				id: z.string(),
				baseRev: z.number().int().optional(),
				op: criteriaOpInput,
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const token = tokenAuthor(ctx.principal);
			await refuseTokenOverOwner(ctx.svc, token, input.id);
			return ctx.svc.tasks.editCriteria(input.id, input.op, {
				baseRev: input.baseRev,
				source: "api",
				...(token
					? { token }
					: { by: contentAuthorOf(actorOf(ctx.principal)) }),
			});
		}),

	/** Moving a claimed task fails with `PRECONDITION_FAILED` (`TaskClaimedError`) unless `cancelRun` is set, which kills the run and releases the claim with the status change. */
	move: projectProcedure
		.input(
			z.object({
				id: z.string(),
				to: statusEnum,
				reason: z.string().optional(),
				cancelRun: z.boolean().optional(),
				/** Closing (done/archived) over unmerged work: save it to `wip/` and remove the branch instead of refusing with `TaskUnmergedError`. */
				discard: z.boolean().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const by = actorOf(ctx.principal);
			const token = tokenAuthor(ctx.principal);
			await refuseTokenOverOwner(ctx.svc, token, input.id);
			const move = () => moveTask(ctx.svc, input, statusActorOf(by), token);
			const moved = token
				? await move()
				: await ownerEnds(ctx.svc, [input.id], move, {
						closes: closes(input.to),
						keeps: (decision) => stillWaits(ctx.svc, decision),
					});
			await recordHumanAction(ctx.svc, {
				by,
				action: "tasks.move",
				taskId: input.id,
				reason: input.reason ?? null,
				input: {
					to: input.to,
					...(input.cancelRun ? { cancelRun: true } : {}),
					...(input.discard ? { discard: true } : {}),
				},
			});
			return moved;
		}),

	/** Moves a column's cards through the guarded transition path; `from` stops a stale screen moving cards that changed state. */
	moveMany: projectProcedure
		.input(
			z.object({
				ids: z.array(z.string()).min(1).max(500),
				from: statusEnum,
				to: statusEnum,
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const by = actorOf(ctx.principal);
			const result = await ownerEnds(
				ctx.svc,
				input.ids,
				() =>
					ctx.svc.tasks.moveMany(
						input.ids,
						input.from,
						input.to,
						statusActorOf(by),
					),
				{
					closes: closes(input.to),
					keeps: async (decision, { moved }) =>
						!moved.includes(decision.taskId) ||
						(await stillWaits(ctx.svc, decision)),
				},
			);
			for (const id of result.moved) {
				await recordHumanAction(ctx.svc, {
					by,
					action: "tasks.move",
					taskId: id,
					input: { from: input.from, to: input.to, bulk: true },
				});
			}
			return result;
		}),

	/**
	 * Approval goes through the merge queue, the single serialized path to the
	 * integration branch. It names the commit the review showed: a change mfw
	 * cannot read, or one that is no longer that commit, is refused.
	 */
	approve: projectProcedure
		.input(
			z.object({
				id: z.string(),
				commit: CommitId,
				unshown: UnshownKeys,
				/**
				 * `review.bundle`'s `checkPlan.hash`: the checks the caller saw.
				 * Without it nothing is queued. Optional here only so that its
				 * absence is answered in mfw's own words.
				 */
				checksHash: z.string().max(128).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			// One change at a time per task: a rejection or a move cannot slip
			// between reading `review` and queueing the job.
			let seen = 0;
			// Asked first: everything below carries the owner's approval.
			const owner = requireOwner(actorOf(ctx.principal));
			const run = await ctx.svc.tasks.withdrawing(input.id, async () => {
				const task = await ctx.svc.tasks.get(input.id);
				if (!task) throw new TaskGoneError(input.id);
				if (task.status !== "review") throw new NotInReviewError();
				if (!(await ctx.svc.review.reviewedRun(input.id)))
					throw new NotInReviewError("nothingToApprove");
				// The run the review shows, its change read again in full, and still
				// the commit the owner was shown.
				const run = await ctx.svc.review.assertApprovable(
					input.id,
					input.commit,
					input.unshown,
				);
				if (!run.branch) throw new NotInReviewError("nothingToApprove");
				// An approval names the checks it was shown, or is none.
				const seenChecks = input.checksHash;
				if (!seenChecks) throw new ChecksUnreadError();
				// Read first: whatever happens after this click can take the approval back.
				seen = await latestEventSeq(ctx.svc.handle.db);
				await ctx.svc.mergeQueue.enqueue({
					runId: run.id,
					taskId: input.id,
					branch: run.branch,
					targetBranch: run.integrationBranch ?? ctx.svc.integrationBranch,
					// Owner-only procedure: this click is also the answer to the
					// host-executed merge gate for the same content.
					ownerApproved: "review",
					seenChecks,
					// The job is pinned to what was shown, or not made.
					reviewedCommit: input.commit,
				});
				return run;
			});
			await recordHumanAction(ctx.svc, {
				by: owner,
				action: "tasks.approve",
				taskId: input.id,
				runId: run.id,
				input: await ownerApprovalStamp(owner, ctx.svc.handle.db, run.id, seen),
			});
			return { queued: true };
		}),

	/** The reason is required: it feeds the next run's prompt. */
	reject: projectProcedure
		.input(z.object({ id: z.string(), reason: z.string().min(1) }))
		.mutation(async ({ ctx, input }) => {
			const rejected = await ownerEnds(ctx.svc, [input.id], () =>
				ctx.svc.review.reject(input.id, input.reason),
			);
			await recordHumanAction(ctx.svc, {
				by: actorOf(ctx.principal),
				action: "tasks.reject",
				taskId: input.id,
				reason: input.reason,
			});
			return rejected;
		}),

	/** Archive every finished run of the task to `wip/` and remove its workspaces and branches. PRECONDITION_FAILED (`RunLiveError`) while one is live. */
	discard: projectProcedure
		.input(z.object({ id: z.string() }))
		.mutation(({ ctx, input }) =>
			ownerEnds(ctx.svc, [input.id], () =>
				ctx.svc.lifecycle.discardTask(
					input.id,
					statusActorOf(actorOf(ctx.principal)),
				),
			),
		),

	promoteReady: projectProcedure.mutation(({ ctx }) =>
		ctx.svc.tasks.promoteReady(),
	),

	/** Delete one task. Irreversible here; see `wipe` on the git safety net. */
	remove: projectProcedure
		.input(z.object({ id: z.string() }))
		.mutation(async ({ ctx, input }) => {
			const by = actorOf(ctx.principal);
			const removed = await ownerEnds(
				ctx.svc,
				[input.id],
				() => ctx.svc.tasks.remove(input.id, contentAuthorOf(by)),
				{ closes: true, keeps: (_, gone) => !gone },
			);
			if (removed) {
				await recordHumanAction(ctx.svc, {
					by,
					action: "tasks.remove",
					taskId: input.id,
				});
			}
			return { removed };
		}),

	/**
	 * Delete every task on the board. `confirm` is a typed literal so a default or
	 * stale form value cannot trigger it. The response reports whether the board
	 * is git-tracked, the only recovery path.
	 */
	wipe: projectProcedure
		.input(z.object({ confirm: z.literal("wipe the board") }))
		.mutation(async ({ ctx }) => {
			const decided = await ownerDecisions(ctx.svc.handle.db);
			const { deleted } = await ownerEnds(
				ctx.svc,
				decided.map((d) => d.taskId),
				() => ctx.svc.tasks.wipe(),
				{ closes: true },
			);
			const versioned = ctx.svc.board.isEnabled;
			return {
				deleted: deleted.length,
				ids: deleted,
				versioned,
				recovery: versioned
					? "The board is tracked in git: `git revert` the mfw commit that " +
						"removed these files, or `git checkout <sha> -- tasks`."
					: "This board is NOT in git (not a repository, or tasks/ is " +
						"ignored). Nothing here is recoverable.",
			};
		}),
	// --- spec and attachments ---

	/** The task's `spec.md` (empty when it has none) and the hash to save against. */
	getSpec: projectProcedure
		.input(z.object({ id: z.string() }))
		.query(async ({ ctx, input }) => {
			const doc = await ctx.svc.tasks.getSpec(input.id);
			if (!doc) throw new TRPCError({ code: "NOT_FOUND" });
			return doc;
		}),

	/** `baseHash` is the hash from `getSpec`; a stale one is a CONFLICT. */
	setSpec: projectProcedure
		.input(
			z.object({
				id: z.string(),
				body: z.string(),
				baseHash: z.string().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const doc = await ctx.svc.tasks.setSpec(
				input.id,
				input.body,
				input.baseHash,
				contentAuthorOf(actorOf(ctx.principal)),
			);
			if (!doc) throw new TRPCError({ code: "NOT_FOUND" });
			return doc;
		}),

	listAttachments: projectProcedure
		.input(z.object({ id: z.string() }))
		.query(async ({ ctx, input }) => {
			const list = await ctx.svc.tasks.listTaskAttachments(input.id);
			if (!list) throw new TRPCError({ code: "NOT_FOUND" });
			return list;
		}),

	/** Upload one attachment as base64. Size caps live in the daemon; the zod bound only rejects absurd payloads before decoding (5 MiB is ~7 MiB of base64). */
	addAttachment: projectProcedure
		.input(
			z.object({
				id: z.string(),
				name: z.string().min(1).max(200),
				dataBase64: z
					.string()
					.min(1)
					.max(8 * 1024 * 1024),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const info = await ctx.svc.tasks.addAttachment(
				input.id,
				input.name,
				Buffer.from(input.dataBase64, "base64"),
			);
			if (!info) throw new TRPCError({ code: "NOT_FOUND" });
			return info;
		}),

	removeAttachment: projectProcedure
		.input(z.object({ id: z.string(), name: z.string().min(1).max(200) }))
		.mutation(async ({ ctx, input }) => ({
			removed: await ctx.svc.tasks.removeAttachment(input.id, input.name),
		})),
});
