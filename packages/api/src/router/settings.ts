import { ModelId } from "@mfw/core/model-id";
import {
	actorLabel,
	actorOf,
	contentAuthorOf,
	requireOwner,
} from "@mfw/daemon/auth/actor";
import {
	brainSchema,
	docSourceSchema,
	routingSchema,
	watchdogSchema,
} from "@mfw/daemon/config";
import { recordHumanAction } from "@mfw/daemon/human-actions";
import {
	acceptProject,
	listLeadCommands,
	projectAcceptance,
	withdrawLeadCommand,
} from "@mfw/daemon/lead-commands";
import { splitHoldKey } from "@mfw/daemon/provider-holds";
import {
	RunPodPlacementRequestSchema,
	RunPodProjectPolicySchema,
} from "@mfw/daemon/runpod-policy";
import { VerificationPlanSchema } from "@mfw/daemon/tasks/types";
import { z } from "zod";
import {
	createTRPCRouter,
	projectProcedure,
	publicProcedure,
} from "../trpc.ts";

/**
 * Settings router.
 *
 * `SettingsService` owns persistence (`~/.local/share/mfw/config.json`) and
 * live-apply rules; this file owns the shape of the safe subset. Identity
 * fields (name, root, integrationBranch, taskKey) are excluded from the patch:
 * changing a root at runtime would orphan workspaces, runs and the database.
 *
 * `provider`, `model`, `modelTiers`, `reasoningEffort` and `routing` apply
 * live: each run is routed at prepare and launches with the route persisted
 * on its row, so a switch only affects later runs. The response's
 * `needsRestart` says which changes wait.
 */

const notifyInput = z.object({
	webhook: z.string().url().optional(),
	command: z.string().optional(),
	timeoutMs: z.number().int().positive().optional(),
});

export const settingsRouter = createTRPCRouter({
	get: projectProcedure.query(({ ctx }) => ctx.svc.settings.get()),

	/** The project's saved checks as they stand against what the owner accepted,
	 *  and what the project's existing cards run, while that waits too. */
	projectChecks: projectProcedure.query(({ ctx }) =>
		projectAcceptance(ctx.svc),
	),

	/**
	 * The owner accepts the saved project checks, for EVERY task of the
	 * project, and answers for the card commands listed beside them: with
	 * `approveCommands` naming that list (`projectChecks`'s `commandsDigest`)
	 * the lead may reuse them, with null it may not. A caller has to say one or
	 * the other: there is no default, so one that does not know of the list, an
	 * older open tab among them, is refused. `hash` is `projectChecks`'s: what
	 * the caller was shown. Owner only: no token scope reaches it.
	 */
	acceptProjectChecks: projectProcedure
		.input(
			z.object({
				hash: z.string().min(1).max(128),
				approveCommands: z.string().min(1).max(128).nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const owner = requireOwner(actorOf(ctx.principal));
			await acceptProject(ctx.svc, owner, input.hash, input.approveCommands);
			await recordHumanAction(ctx.svc, {
				by: owner,
				action: "settings.acceptProjectChecks",
				input,
			});
			return { accepted: true };
		}),

	/** The commands the owner lets the lead reuse without asking. */
	leadCommands: projectProcedure.query(({ ctx }) =>
		listLeadCommands(ctx.svc.handle.db),
	),

	/** The owner takes one back: its next use asks again. */
	withdrawLeadCommand: projectProcedure
		.input(z.object({ id: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			const owner = requireOwner(actorOf(ctx.principal));
			const withdrawn = await withdrawLeadCommand(ctx.svc.handle, input.id);
			await recordHumanAction(ctx.svc, {
				by: owner,
				action: "settings.withdrawLeadCommand",
				input: { id: input.id },
			});
			return { withdrawn };
		}),

	update: projectProcedure
		.input(
			z.object({
				patch: z.object({
					/** Curated icon key or a 1-2 character mark; null clears. The daemon validates before persisting. */
					icon: z.string().min(1).max(32).nullish(),
					/** A swatch key; null clears. */
					color: z.string().min(1).max(16).nullish(),
					maxConcurrent: z.number().int().positive().max(64).optional(),
					schedulerAutostart: z.boolean().optional(),
					assistance: z
						.object({
							changeReview: z.enum(["off", "assisted", "human"]),
						})
						.optional(),
					/** Only `id` (+ extra env); `type` comes from the catalogue, and the daemon rejects ids with no adapter before persisting. */
					provider: z
						.object({
							id: z.string().min(1),
							env: z.record(z.string(), z.string()).optional(),
							/** codex-cli only: a `routing.endpoints` id (an OpenAI-compatible server). */
							endpoint: z
								.string()
								.regex(/^[A-Za-z0-9_-]+$/)
								.nullish(),
						})
						.optional(),
					/** Endpoints, fallbacks per tier, repair escalation. Applies live. Keys never: an endpoint names a grant. */
					routing: routingSchema.nullish(),
					/** Free text: the catalogue list is only a suggestion, so newer models stay usable. */
					model: ModelId.optional(),
					/** Model per task `model_tier`. A missing tier falls back to the
					 *  project model for standard, or provider tier default then model for light/strong. */
					modelTiers: z
						.object({
							light: ModelId.optional(),
							standard: ModelId.optional(),
							strong: ModelId.optional(),
						})
						.nullish(),
					/** Model for the semantic change review (critic); unset = the brain's own model. */
					reviewModel: ModelId.nullish(),
					/** Change review policy: mode, independence, fix rounds, fallback reviewer models. */
					review: z
						.object({
							mode: z.enum(["critic", "agent"]).optional(),
							requireIndependent: z.boolean().optional(),
							maxRounds: z.number().int().nonnegative().max(10).optional(),
							fallbackModels: z.array(ModelId).max(10).optional(),
						})
						.optional(),
					reasoningEffort: z
						.enum(["none", "low", "medium", "high", "xhigh", "max"])
						.optional(),
					approvalMode: z.enum(["autonomous", "interactive"]).optional(),
					leaseMs: z.number().int().min(1000).optional(),
					checkPrefix: z.string().nullish(),
					/** Repository-wide checks applied to every merge candidate. */
					mergeChecks: VerificationPlanSchema.nullish(),
					notify: notifyInput.nullish(),
					/** Exempt the task that broke main from the red-main dispatch gate. Default: see `PROJECT_DEFAULTS`. */
					selfRepairMainRed: z.boolean().optional(),
					/** Publish the integration branch after each merge. Default: see `PROJECT_DEFAULTS`. */
					pushOnMerge: z.boolean().optional(),
					/** Project opt-in may only narrow the global account policy. */
					runpod: RunPodProjectPolicySchema.nullish(),
					/** Default shape for tasks selecting execution_target: runpod. */
					runpodTarget: RunPodPlacementRequestSchema.nullish(),
					/** Live-run watchdog, merged field by field; null restores the defaults. Applied live. */
					watchdog: watchdogSchema.nullish(),
					/** The project brain: routes, heartbeat, rollover and caps. `null` turns it off. Applies live. */
					brain: brainSchema.nullish(),
					/** Replaces the documentation directories on the Docs page; paths are vetted by the daemon (inside the repo or board folder). */
					docs: z.array(docSourceSchema).max(40).optional(),
				}),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.svc.settings.update(
				input.patch,
				// The owner's change of the checks keeps a waiting approval.
				contentAuthorOf(actorOf(ctx.principal)),
			),
		),

	/**
	 * Machine-wide per-provider rate-limit holds. A hold covers one provider
	 * account across every project and only tasks routed to it; clearing one
	 * lets those tasks dispatch again on the next tick.
	 */
	providerHolds: createTRPCRouter({
		list: publicProcedure.query(async ({ ctx }) =>
			Object.entries(await ctx.orchestrator.providerHolds.active()).map(
				([key, h]) => {
					const { account, ref } = splitHoldKey(key);
					return {
						...h,
						// `key` names the stored hold, for clearing it. The screen shows the rest.
						key,
						account,
						onlyProject:
							ref === null
								? null
								: (ctx.orchestrator.list().find((p) => p.projectRef === ref)
										?.name ?? "a project that is not attached"),
					};
				},
			),
		),
		clear: publicProcedure
			.input(z.object({ key: z.string().min(1) }))
			.mutation(async ({ ctx, input }) => {
				await ctx.orchestrator.providerHolds.clear(input.key);
				ctx.orchestrator.log.info(
					{ key: input.key, actor: actorLabel(actorOf(ctx.principal)) },
					"provider hold cleared",
				);
				for (const p of ctx.orchestrator.list()) p.scheduler.wake();
				return { key: input.key, cleared: true };
			}),
	}),

	/**
	 * Provider API keys. Process-global (one credentials file per machine), so
	 * public procedures. A stored key is never returned: `ProviderSettings` only
	 * answers `hasKey`, enforced by its return type.
	 */
	providers: createTRPCRouter({
		/**
		 * Known agent CLIs, whether installed here (with version), auth mode and
		 * whether it is satisfied, and accepted models. `drivable` marks those
		 * selectable as a provider; the rest are informational and rejected by `update`.
		 */
		catalogue: publicProcedure.query(({ ctx }) =>
			ctx.orchestrator.providers.catalogue(),
		),

		/** Stored credential keys only. Presence, never the key itself. */
		list: publicProcedure.query(({ ctx }) => ctx.orchestrator.providers.list()),

		set: publicProcedure
			.input(z.object({ id: z.string().min(1), apiKey: z.string().min(1) }))
			.mutation(({ ctx, input }) =>
				ctx.orchestrator.providers.set(input.id, input.apiKey),
			),

		remove: publicProcedure
			.input(z.object({ id: z.string().min(1) }))
			.mutation(({ ctx, input }) =>
				ctx.orchestrator.providers.remove(input.id),
			),
	}),
});
