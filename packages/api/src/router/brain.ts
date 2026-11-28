import { ABOUT_MAX_CHARS, isAboutRef, parseAboutRef } from "@mfw/core/node-ref";
import { actorOf } from "@mfw/daemon/auth/actor";
import { HeldCardError } from "@mfw/daemon/brain-runtime/actions";
import type { ChatErrorCode } from "@mfw/daemon/brain-runtime/chat-thread";
import type { DirectionErrorCode } from "@mfw/daemon/brain-runtime/directions";
import { brainIntents, summarizeBrain } from "@mfw/daemon/brain-view";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	brainTurnBound,
	createTRPCRouter,
	projectProcedure,
	publicProcedure,
} from "../trpc.ts";

const HELD_CODES: Record<HeldCardError["code"], TRPCError["code"]> = {
	invalid: "BAD_REQUEST",
	missing: "NOT_FOUND",
	stale: "CONFLICT",
};

const DIRECTION_CODES: Record<DirectionErrorCode, TRPCError["code"]> = {
	invalid: "BAD_REQUEST",
	key_reused: "CONFLICT",
	rate_limited: "TOO_MANY_REQUESTS",
	no_brain: "PRECONDITION_FAILED",
};

const CHAT_CODES: Record<ChatErrorCode, TRPCError["code"]> = {
	invalid: "BAD_REQUEST",
	key_reused: "CONFLICT",
	rate_limited: "TOO_MANY_REQUESTS",
	not_found: "NOT_FOUND",
	no_offer: "PRECONDITION_FAILED",
};

/** What a note to the brain may concern: one record, spelled by the shared grammar. */
function isMessageAbout(ref: string): boolean {
	const kind = parseAboutRef(ref)?.kind;
	return kind === "task" || kind === "run" || kind === "decision";
}

/**
 * A typed refusal by name and code rather than by `instanceof`: the built app
 * bundles the daemon's modules twice (once through this package's import, once
 * through the daemon's own relative imports), so the class the daemon throws is
 * not always the class imported here, and an `instanceof` check would turn the
 * rate limit into a generic server error.
 */
function typed<C extends string>(
	e: unknown,
	name: string,
	codes: Record<C, TRPCError["code"]>,
): { code: C; message: string } | null {
	if (!(e instanceof Error) || e.name !== name) return null;
	const code = (e as { code?: unknown }).code;
	return typeof code === "string" && code in codes
		? { code: code as C, message: e.message }
		: null;
}

/** The typed refusals of chat and of the direction it can hand off to. */
export function chatRefusal(e: unknown): TRPCError {
	const chat = typed(e, "ChatError", CHAT_CODES);
	if (chat) {
		return new TRPCError({
			code: CHAT_CODES[chat.code],
			message: chat.message,
			cause: e,
		});
	}
	const direction = typed(e, "DirectionError", DIRECTION_CODES);
	if (direction) {
		return new TRPCError({
			code: DIRECTION_CODES[direction.code],
			message: direction.message,
			cause: e,
		});
	}
	throw e;
}

/**
 * The project brain. The four plain queries (`session`, `turns`, `decisions`,
 * `plan`) are what the UI reads. `read` and `act` are the transport behind the
 * brain's MCP tools (`@mfw/mcp --brain`): a read tool is a query, an act tool
 * is a mutation that validates, records and executes (or, for a spawn, hands
 * to the scheduler). The
 * daemon attributes an act call to a live turn by `turnRunId`; no credential
 * is involved and the id is not a security boundary.
 */
export const brainRouter = createTRPCRouter({
	/** The session row, whether the brain is enabled, and 24h turn and spend counters. */
	session: projectProcedure.query(({ ctx }) => ctx.svc.brainRuntime.view()),

	/** Turns, newest first. */
	turns: projectProcedure
		.input(
			z.object({
				limit: z.number().int().positive().max(200).optional(),
				beforeSeq: z.number().int().positive().optional(),
			}),
		)
		.query(({ ctx, input }) => ctx.svc.brainRuntime.turnList(input)),

	/** The brain's audit trail (actions, plans, notes, rollovers), newest first. */
	decisions: projectProcedure
		.input(
			z.object({
				taskId: z.string().optional(),
				kind: z
					.enum([
						"action",
						"plan",
						"note",
						"rollover",
						"escalation",
						"judge",
						"override",
					])
					.optional(),
				turnRunId: z.string().optional(),
				beforeId: z.number().int().positive().optional(),
				limit: z.number().int().positive().max(200).optional(),
			}),
		)
		.query(({ ctx, input }) => ctx.svc.brainRuntime.decisionList(input)),

	/** The latest `set_plan`: the brain's own memory. */
	plan: projectProcedure.query(({ ctx }) => ctx.svc.brainRuntime.latestPlan()),

	/**
	 * What the brain intends for each task: its newest non-rejected action
	 * about it, only while no run has started since. One query for the whole
	 * board, so cards add no observer of their own.
	 */
	intents: projectProcedure.query(({ ctx }) => brainIntents(ctx.svc.handle.db)),

	/**
	 * Every project's brain in one read, for the rail, the presence bar and
	 * headers (they span projects). `enabled: false` means no `brain.routes`.
	 */
	states: publicProcedure.query(async ({ ctx }) =>
		Promise.all(
			ctx.orchestrator.list().map(async (svc) => ({
				project: svc.name,
				...summarizeBrain(await svc.brainRuntime.view()),
			})),
		),
	),

	/**
	 * What overriding one decision would do, before anything is applied: the
	 * inverse operation, step by step. Read-only.
	 */
	overridePreview: projectProcedure
		.input(z.object({ decisionId: z.number().int().positive() }))
		.query(({ ctx, input }) =>
			ctx.svc.brainRuntime.human.preview(input.decisionId),
		),

	/**
	 * Reverse a brain decision by its inverse operation. The reason is
	 * required; the override is audited, marks the original `overridden_by`,
	 * wakes the brain (`human.override`) and shows in its next digest.
	 */
	override: projectProcedure
		.input(
			z.object({
				decisionId: z.number().int().positive(),
				reason: z.string().trim().min(1).max(2000),
				/** The owner's "Run anyway", when the override starts a run. */
				overBudget: z.literal(true).optional(),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.svc.brainRuntime.human.override(input.decisionId, input.reason, {
				by: actorOf(ctx.principal),
				...(input.overBudget ? { overBudget: true } : {}),
			}),
		),

	/**
	 * A durable note to the brain; wakes it. `about` is a node ref
	 * (`task:<id>`, `run:<id>`, `decision:<n>`) when the note concerns one thing.
	 */
	message: projectProcedure
		.input(
			z.object({
				text: z.string().trim().min(1).max(4000),
				about: z
					.string()
					.min(1)
					.max(ABOUT_MAX_CHARS)
					.refine(
						isMessageAbout,
						"about must be task:<id>, run:<id> or decision:<n>",
					)
					.optional(),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.svc.brainRuntime.human.message({
				by: actorOf(ctx.principal),
				text: input.text,
				...(input.about ? { about: input.about } : {}),
			}),
		),

	/**
	 * The owner's one-sentence direction; wakes the brain, which drafts the
	 * work. Authorship is set by the server: the input has no field for it.
	 * `key` makes a double submit one direction.
	 */
	giveDirection: projectProcedure
		.input(
			z.object({
				text: z.string().min(1).max(2000),
				key: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			try {
				return await ctx.svc.brainRuntime.directions.give({
					text: input.text,
					key: input.key,
				});
			} catch (e) {
				throw chatRefusal(e);
			}
		}),

	/** Recent directions, newest first, each with its derived status. */
	directions: projectProcedure.query(({ ctx }) =>
		ctx.svc.brainRuntime.directions.list(),
	),

	/** The chat thread, oldest first, with how many questions are still open. */
	chatThread: projectProcedure.query(({ ctx }) =>
		ctx.svc.brainRuntime.chat.view(),
	),

	/**
	 * Ask the brain a question. Read-only: the answer arrives in `chatThread`.
	 * `key` makes a double submit one question.
	 */
	chatAsk: projectProcedure
		.input(
			z.object({
				text: z.string().min(1).max(2000),
				key: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
				/** One node ref the owner is pointing at (`task:<id>`); anything else is a 400. */
				about: z
					.string()
					.min(1)
					.max(ABOUT_MAX_CHARS)
					.refine(isAboutRef, "not a node the lead can be asked about")
					.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			try {
				return await ctx.svc.brainRuntime.chat.ask({
					text: input.text,
					key: input.key,
					...(input.about !== undefined ? { about: input.about } : {}),
				});
			} catch (e) {
				throw chatRefusal(e);
			}
		}),

	/**
	 * The owner accepts a chat answer's offer. The text is the stored question,
	 * so the input names only the answer; it goes through `giveDirection`'s path.
	 */
	chatGiveDirection: projectProcedure
		.input(z.object({ answerId: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			try {
				return await ctx.svc.brainRuntime.chat.giveOffer(input.answerId);
			} catch (e) {
				throw chatRefusal(e);
			}
		}),

	/** A person fixed the cause of an open circuit and presses retry. */
	resetCircuit: projectProcedure.mutation(async ({ ctx }) => {
		await ctx.svc.brainRuntime.resetCircuit();
		return ctx.svc.brainRuntime.view();
	}),

	/** A human hold: no wake starts a turn while paused (a failed brain is retried, not paused). */
	setPaused: projectProcedure
		.input(z.object({ paused: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			await ctx.svc.brainRuntime.setPaused(input.paused);
			return ctx.svc.brainRuntime.view();
		}),

	/**
	 * The owner's answer on a decision card. Idempotent: answering a card
	 * twice runs the held action at most once.
	 */
	resolveDecision: projectProcedure
		.input(
			z.object({
				actionId: z.string().min(1),
				approve: z.boolean(),
				reason: z.string().trim().max(2000).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			try {
				return await ctx.svc.brainRuntime.actions.resolveHeld({
					by: actorOf(ctx.principal),
					actionId: input.actionId,
					approve: input.approve,
					...(input.reason ? { reason: input.reason } : {}),
				});
			} catch (error) {
				// A card that is gone, stale or unapprovable is the owner's to read, not a server fault.
				// By name as well as by class: the bundled server can hold two copies of the daemon module, and `instanceof` fails across them.
				const held = error as HeldCardError | null;
				if (
					error instanceof HeldCardError ||
					(held?.name === "HeldCardError" && held.code in HELD_CODES)
				)
					throw new TRPCError({
						code: HELD_CODES[(error as HeldCardError).code],
						message: (error as HeldCardError).message,
					});
				throw error;
			}
		}),

	/** The owner closes the act breaker. */
	resetActBreaker: projectProcedure.mutation(async ({ ctx }) => {
		await ctx.svc.brainRuntime.actions.breaker.reset();
		return { ok: true };
	}),

	/** One read tool of the brain's MCP server. */
	read: projectProcedure
		.input(
			z.object({
				tool: z.string().min(1),
				args: z.record(z.string(), z.unknown()).default({}),
				turnRunId: z.string().optional(),
			}),
		)
		.use(brainTurnBound)
		.query(({ ctx, input }) =>
			ctx.svc.brainRuntime.reads.read(input.tool, input.args, {
				...(input.turnRunId ? { turnRunId: input.turnRunId } : {}),
			}),
		),

	/** One act tool call from a live turn. */
	act: projectProcedure
		.input(
			z.object({
				turnRunId: z.string().min(1),
				tool: z.string().min(1),
				args: z.record(z.string(), z.unknown()).default({}),
			}),
		)
		.use(brainTurnBound)
		.mutation(({ ctx, input }) => ctx.svc.brainRuntime.actions.act(input)),
});
