import { runAsTokenActor } from "@mfw/daemon/auth/actor";
import type { Principal } from "@mfw/daemon/auth/service";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { refusalView } from "@mfw/daemon/refusal-view";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { ZodError, z } from "zod";
import { invalidInputSentence } from "./invalid-input.ts";
import { bindTokenPrincipal, tokenRefusal } from "./token-access.ts";

/**
 * The context carries the Orchestrator; `projectProcedure` resolves one
 * project's service bag. Domain errors map to typed tRPC codes in one
 * middleware so the UI can branch on `code`.
 */

export interface Context {
	orchestrator: Orchestrator;
	/** Who is calling. Null means unauthenticated, and every procedure refuses it. */
	principal: Principal | null;
	/** Where a token's actions are recorded. A token call without one is refused. */
	tokenAudit?: TokenAuditSink;
	/** The server's own exposure policy, which lives in the app. For the doctor. */
	exposurePolicy?: (env: Record<string, string | undefined>) => {
		problem: string | null;
		warnings: string[];
	};
}

export interface TokenAuditSink {
	begin(entry: {
		tokenId: string;
		name: string;
		path: string;
		project: string | null;
		kind?: "mutation" | "stream";
		outcome?: string;
	}): Promise<number>;
	finish(id: number, outcome: string): Promise<void>;
	/** Counted, not logged: a flood of refusals must not displace real actions. */
	refuse(entry: { tokenId: string; name: string; path: string }): Promise<void>;
}

function refusalFix(
	cause: unknown,
): { kind: "setting" | "command" | "ui"; text: string } | null {
	const fix = (cause as { fix?: unknown } | undefined)?.fix as
		| { kind?: unknown; text?: unknown }
		| undefined;
	if (!fix || typeof fix.text !== "string" || fix.text.length === 0)
		return null;
	const kind =
		fix.kind === "setting" || fix.kind === "command" ? fix.kind : "ui";
	return { kind, text: fix.text };
}

/** What a screen may say about a refused close: facts, with no id and no path. */
function unmergedFacts(
	cause: unknown,
): { unreadable: boolean; commits: number; target: string } | null {
	const error = cause as
		| {
				name?: unknown;
				unmerged?: {
					unreadable?: unknown;
					ahead?: number;
					integrationBranch?: string;
				};
		  }
		| undefined;
	if (error?.name !== "TaskUnmergedError" || !error.unmerged) return null;
	return {
		unreadable: error.unmerged.unreadable !== undefined,
		commits: error.unmerged.ahead ?? 0,
		target: error.unmerged.integrationBranch ?? "",
	};
}

const t = initTRPC.context<Context>().create({
	transformer: superjson,
	// Not derived from NODE_ENV, which the packaged unit does not set: with it
	// unset every error response would carry a stack with server paths.
	isDev: false,
	errorFormatter({ shape, error }) {
		return {
			...shape,
			...(error.cause instanceof ZodError
				? { message: invalidInputSentence(error.cause) }
				: {}),
			data: {
				...shape.data,
				zodError:
					error.cause instanceof ZodError ? z.flattenError(error.cause) : null,
				// A refusal's exact remedy (`{kind, text}`), when the daemon gave one.
				fix: refusalFix(error.cause),
				// What a path refusal is about. Its message is a fixed sentence; the
				// values a repository chose come only here, to be shown as quotes.
				refusal: refusalView(error.cause),
				// Set for a close refused over work that never landed.
				unmerged: unmergedFacts(error.cause),
				// The daemon error class (e.g. `TaskUnmergedError`), so a screen can
				// offer the matching follow-up action without parsing the message.
				domainError:
					error.cause?.name && error.cause.name in ERROR_CODES
						? error.cause.name
						: null,
			},
		};
	},
});

/** Domain errors the daemon throws, mapped to transport codes in one place. */
const ERROR_CODES: Record<string, TRPCError["code"]> = {
	ConflictError: "CONFLICT",
	SpecConflictError: "CONFLICT",
	AdrConflictError: "CONFLICT",
	AdrImmutableError: "PRECONDITION_FAILED",
	AdrTransitionError: "PRECONDITION_FAILED",
	AdrNotFoundError: "NOT_FOUND",
	// Refused spec/attachment (too big, bad name).
	ExtrasError: "BAD_REQUEST",
	SteerUnsupportedError: "PRECONDITION_FAILED",
	// PRECONDITION_FAILED, not CONFLICT: not a stale-rev race, the live run must be dealt with first.
	TaskClaimedError: "PRECONDITION_FAILED",
	MalformedTaskFileError: "CONFLICT",
	UnreadableCardError: "CONFLICT",
	TaskGoneError: "CONFLICT",
	HumanInProgressError: "PRECONDITION_FAILED",
	DraftStatusError: "PRECONDITION_FAILED",
	DraftAwaitingAnswersError: "PRECONDITION_FAILED",
	ClarificationContinuationClaimedError: "PRECONDITION_FAILED",
	ClarificationConflictError: "CONFLICT",
	// Run reached the server despite the UI disabling it (e.g. master stop flipped mid-click).
	GlobalStopError: "PRECONDITION_FAILED",
	// The owner's start on a reached spending limit: asked again with `overBudget`.
	OverBudgetError: "PRECONDITION_FAILED",
	// A token's start on a task or project the owner stopped, or past a limit.
	TaskPausedError: "PRECONDITION_FAILED",
	ProviderHeldError: "PRECONDITION_FAILED",
	DispatchStoppedError: "PRECONDITION_FAILED",
	// Any other reason a run cannot start (a run's own cap, memory, the
	// environment): a refusal with its fix in `data.fix`.
	DispatchPreflightError: "PRECONDITION_FAILED",
	// What task admission makes of such a refusal on a grouped start.
	AdmissionHeldError: "PRECONDITION_FAILED",
	// An action that is the owner's alone, asked for by anyone else.
	OwnerOnlyError: "FORBIDDEN",
	RunPodControlPlaneError: "PRECONDITION_FAILED",
	TaskNotClaimableError: "PRECONDITION_FAILED",
	TriggerReviewStaleError: "PRECONDITION_FAILED",
	TriggerPinStaleError: "PRECONDITION_FAILED",
	// The remedy is in `data.fix`: commit the file, or move logic into a script.
	TriggerPinRefusedError: "PRECONDITION_FAILED",
	// The remedy is in `data.fix`: stop the run / merge or discard the branch.
	RunLiveError: "PRECONDITION_FAILED",
	TaskUnmergedError: "PRECONDITION_FAILED",
	// An approval of a change mfw cannot show, or other than the one shown: the
	// message is the sentence the owner reads.
	ChangeNotApprovableError: "PRECONDITION_FAILED",
	// A repository read for a page failed: never shown as an empty answer.
	RepoUnreadableError: "PRECONDITION_FAILED",
	// A board `error` rule refused the write; the message lists each violation.
	RuleViolationError: "PRECONDITION_FAILED",
	// A checklist selector matched nothing or several items, or empty text.
	FieldOpError: "BAD_REQUEST",
	// Settings would pair a reviewer with an equal worker; the message has the fix.
	ReviewIndependenceError: "BAD_REQUEST",
	// A doc source that leaves the repository or board folder, or repeats an id.
	DocSourceError: "BAD_REQUEST",
	NotFoundError: "NOT_FOUND",
	// A ref name or path that cannot be one (leading `-`, control characters, `..`).
	InvalidRefError: "BAD_REQUEST",
	// An act tool outside a live brain turn, or a read the brain may not make.
	BrainActionError: "PRECONDITION_FAILED",
	BrainReadError: "BAD_REQUEST",
	// A person's override of a brain decision that cannot be applied (already overridden, no reason, a step refused).
	OverrideError: "PRECONDITION_FAILED",
	HostNotFoundError: "NOT_FOUND",
	// A person's select_winner / reroute the server's validators refused; the remedy is in `data.fix`.
	GroupActionRefusedError: "PRECONDITION_FAILED",
	RerouteError: "PRECONDITION_FAILED",
	// Path resolved outside the workspace. FORBIDDEN, not NOT_FOUND, so clients can tell them apart.
	PathEscapeError: "FORBIDDEN",
	// A path mfw will not use because a repository leads it elsewhere. The
	// message is one of mfw's fixed sentences, which the desk shows as it is.
	RefusedPathError: "PRECONDITION_FAILED",
	// An API token's write that the task's current state does not allow.
	TokenTaskStateError: "FORBIDDEN",
	// A change to a task whose work is landing, or a rejection of work that
	// already has: the message is the sentence the owner reads.
	LandingNowError: "CONFLICT",
	AlreadyLandedError: "CONFLICT",
	RunAwaitingLandingError: "CONFLICT",
	ApprovalOutdatedError: "CONFLICT",
	ChecksMovedError: "CONFLICT",
	ChecksUnreadError: "CONFLICT",
	NotInReviewError: "CONFLICT",
	NotRedForError: "CONFLICT",
	// Adding back a check the owner stopped requiring is the owner's alone.
	CheckStoppedError: "FORBIDDEN",
};

const mapErrors = t.middleware(async ({ next }) => {
	const result = await next();
	if (result.ok) return result;
	const cause = result.error.cause;
	let code = cause?.name ? ERROR_CODES[cause.name] : undefined;
	if (cause?.name === "ResourceError") {
		const resourceCode = (cause as Error & { code?: string }).code;
		code =
			resourceCode === "NOT_FOUND"
				? "NOT_FOUND"
				: resourceCode === "CONFLICT" ||
						resourceCode === "STALE_FENCE" ||
						resourceCode === "BUSY"
					? "CONFLICT"
					: resourceCode === "INVALID_TRANSITION" ||
							resourceCode === "FORBIDDEN"
						? "PRECONDITION_FAILED"
						: resourceCode === "REFUSED"
							? "BAD_REQUEST"
							: undefined;
	}
	// A value that failed validation inside a procedure is the caller's, as one
	// that failed on the way in is: never a server fault, never the schema's JSON.
	if (!code && cause instanceof ZodError) code = "BAD_REQUEST";
	if (!code) return result;
	return {
		ok: false as const,
		error: new TRPCError({
			code,
			message:
				cause instanceof ZodError
					? invalidInputSentence(cause)
					: cause?.name === "MalformedTaskFileError"
						? PLAIN.cardUnreadable
						: (cause?.message ?? result.error.message),
			cause,
		}),
		marker: result.marker,
	};
});

/** The API token behind a call, in the form the task service enforces on. */
export function tokenAuthor(
	principal: Principal,
): { id: string; mayDispatch: boolean } | undefined {
	return principal.kind === "token"
		? {
				id: principal.tokenId,
				mayDispatch: principal.scopes.includes("runs:act"),
			}
		: undefined;
}

export const createTRPCRouter = t.router;
export const createCallerFactory = t.createCallerFactory;

const BRAIN_PATHS: ReadonlySet<string> = new Set(["brain.read", "brain.act"]);

/**
 * The second lock behind the HTTP guard: a call with no principal fails here
 * even if a route forgot its guard. Every procedure derives from this one, so
 * despite the historical name nothing on the router is anonymous.
 */
const requirePrincipal = t.middleware(
	async ({ ctx, path, type, getRawInput, next }) => {
		// A project token's name is resolved here, once, from what it was issued for.
		const principal =
			ctx.principal?.kind === "token"
				? bindTokenPrincipal(ctx.principal, ctx.orchestrator)
				: ctx.principal;
		if (!principal)
			throw new TRPCError({
				code: "UNAUTHORIZED",
				message: "sign in to use the mfw API",
			});
		if (principal.kind === "brain" && !BRAIN_PATHS.has(path))
			throw new TRPCError({
				code: "FORBIDDEN",
				message: `'${path}' is not available to a brain turn`,
			});
		// Widened: narrowing here would drop `token` from every procedure's context.
		const authed = { ...ctx, principal: principal as Principal };
		if (principal.kind !== "token") return next({ ctx: authed });

		const audit = ctx.tokenAudit;
		if (!audit)
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "this transport cannot audit API tokens",
			});
		// After the transformer: exactly what the input parsers will receive.
		const input = await getRawInput();
		const claimed = (input as { project?: unknown } | null | undefined)
			?.project;
		const entry = {
			tokenId: principal.tokenId,
			name: principal.name,
			path,
			project: typeof claimed === "string" ? claimed.slice(0, 128) : null,
		};
		const refusal = tokenRefusal(principal, path, input);
		if (refusal) {
			await audit.refuse(entry).catch(() => {});
			throw new TRPCError({ code: "FORBIDDEN", message: refusal });
		}
		const actor = {
			kind: "token" as const,
			id: principal.id,
			name: principal.name,
		};
		const proceed = () => runAsTokenActor(actor, () => next({ ctx: authed }));
		if (type === "subscription") {
			await audit.begin({ ...entry, kind: "stream", outcome: "opened" });
			return proceed();
		}
		if (type !== "mutation") return proceed();
		// Written first: a mutation that cannot be attributed does not happen.
		const auditId = await audit.begin(entry);
		const result = await proceed();
		await audit
			.finish(auditId, result.ok ? "ok" : "error")
			.catch((e: Error) =>
				console.error("[mfw] token audit update failed:", e.message),
			);
		return result;
	},
);

export const publicProcedure = t.procedure.use(requirePrincipal).use(mapErrors);

/**
 * `runs:act` means task runs. The one check for every procedure taking a
 * `runId`: a token gets the same answer for a brain run, any other internal
 * run and a run that does not exist. Owner calls are unaffected.
 */
export const tokenTaskRunOnly = t.middleware(async ({ ctx, input, next }) => {
	if (ctx.principal?.kind === "token") {
		const { svc } = ctx as unknown as { svc: ProjectServices };
		const runId = (input as { runId?: unknown }).runId;
		const run =
			typeof runId === "string" ? await svc.registry.get(runId) : null;
		if (run?.kind !== "task")
			throw new TRPCError({ code: "NOT_FOUND", message: "no such task run" });
	}
	return next();
});

/** Input shared by every project-scoped procedure. */
export const projectInput = z.object({ project: z.string().min(1) });

/** Resolves the project's service bag once (`const { tasks } = ctx.svc`). */
export const projectProcedure = publicProcedure
	.input(projectInput)
	.use(({ ctx, input, next }) => {
		if (
			ctx.principal.kind === "brain" &&
			ctx.principal.project !== input.project
		)
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "the token was not issued for that project and turn",
			});
		// The second lock on a restricted token, on the parsed input.
		if (
			ctx.principal.kind === "token" &&
			ctx.principal.project !== null &&
			ctx.principal.project !== input.project
		)
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "the token was not issued for that project",
			});
		let svc: ProjectServices;
		try {
			svc = ctx.orchestrator.get(input.project);
		} catch (e) {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: PLAIN.projectUnknown,
				cause: e as Error,
			});
		}
		return next({ ctx: { ...ctx, svc } });
	});

/**
 * A brain token is good for one project and turn. This runs on the PARSED
 * input, after the transformer, so nothing in the raw body can differ from
 * what the procedure then receives. Owner calls are unaffected.
 */
export const brainTurnBound = t.middleware(({ ctx, input, next }) => {
	const p = ctx.principal;
	if (p?.kind === "brain") {
		const i = input as { project?: unknown; turnRunId?: unknown };
		if (i.project !== p.project || i.turnRunId !== p.runId)
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "the token was not issued for that project and turn",
			});
	}
	return next();
});
