import { type Actor, isOwner } from "./auth/actor.ts";
import { DispatchPreflightError } from "./dispatch-preflight.ts";
import type { ProviderHold } from "./routing.ts";

/**
 * The one chokepoint of spending limits. Everything that makes an agent or a
 * model spend passes it just before it starts: a run at prepare and again at
 * its launch (`RunEngine`), a lead turn (`BrainRuntime`), a review, diagnosis
 * or chat call (`BrainService`, `BrainChat`).
 *
 * It asks the budget service, which counts afresh on every call
 * (`BudgetService.admit`). It never reads a provider hold: another hold on the
 * same account (a rate limit, a failed login) may last longer than the
 * budget's and says nothing about the budget.
 */

/** What is about to spend. */
export interface StartSubject {
	/** The run about to start; null for a call that is not a run of its own. */
	runId: string | null;
	/** `call`: a model call of the host (review, diagnosis, chat). */
	kind: "task" | "repair" | "import" | "plan" | "action" | "brain" | "call";
	/** The provider hold key it spends on (`claude-cli`, `codex-cli@or`). */
	accountKey: string;
	/** The task a run works on: a spending pause of that task holds it. */
	taskId: string | null;
	executionTarget?: string | null;
	hostId?: string | null;
	requiresResources?: readonly (string | { id: string })[] | null;
}

/** One limit that refuses a start. Each is reported: none stands for another. */
export interface SpendBlock {
	/**
	 * `agent`: the account's limit, which the owner may start past after
	 * confirming. `resource`, `lead`, and `task` (a run of the task waits at its
	 * own cap) wait for the owner's answer on the spending note.
	 */
	why: "agent" | "resource" | "lead" | "task";
	key: string;
	/** The end of the budget's window. */
	until: number;
	/** The host's words for logs and for the lead. */
	reason: string;
}

export interface AdmitOptions {
	/**
	 * The owner asked for this start. A spending pause of one of the task's
	 * runs holds only what mfw would start by itself.
	 */
	byOwner?: boolean;
	/** The owner's "Run anyway": past an account's reached limit. */
	ownerConfirmed: boolean;
	record: boolean;
}

export interface SpendingGate {
	/**
	 * Count now and return every limit that refuses `subject`. Empty: it may
	 * start. With `record`, what let it pass (the owner's confirmation, or "one
	 * more run") is written against `subject.runId`, so that the same run passes
	 * again at its launch and no other run does.
	 */
	admit(subject: StartSubject, opts: AdmitOptions): Promise<SpendBlock[]>;
}

/**
 * Who asks for a start. `by` is the actor `actorOf` read from the caller's
 * principal, and only the owner's counts (`isOwner`): a token, the lead and
 * a start mfw makes itself (no `by`: the scheduler, a trigger, recovery, a
 * retry) are all held to the same limits and never start on a reached one.
 */
export interface StartedBy {
	by?: Actor;
	/** The owner's "Run anyway". Means nothing from anyone else. */
	overBudget?: boolean;
}

/**
 * A start refused because its route is rate-limit held, or because mfw would
 * be starting past a spending limit by itself. A preflight refusal (with its
 * fix), so admission turns it into a hold and the scheduler counts the task as
 * held, not as an error.
 */
export class ProviderHeldError extends DispatchPreflightError {
	constructor(
		readonly taskId: string,
		readonly hold: ProviderHold & { key: string },
	) {
		super(
			"provider_held",
			[hold.key],
			`task ${taskId} routes to ${hold.key}, which is held until ${new Date(hold.until).toISOString()}: ${hold.reason}`,
		);
		this.name = "ProviderHeldError";
	}
}

/**
 * The owner's own start on an agent account whose spending limit is reached,
 * not confirmed yet. Nothing was started. The same start with `overBudget`
 * goes ahead.
 */
export class OverBudgetError extends Error {
	constructor() {
		super("This budget is over its limit.");
		this.name = "OverBudgetError";
	}
}

/**
 * mfw would be starting a run on a task the owner paused. No limit and no
 * confirmation is involved: only the owner's resume lifts it.
 */
export class TaskPausedError extends DispatchPreflightError {
	constructor(taskId: string) {
		super("task_paused", [taskId], `the owner paused ${taskId}`);
		this.name = "TaskPausedError";
	}
}

/** What the chokepoint asks: the owner's pause, then the budget service. */
interface ChokepointDeps {
	spending: SpendingGate;
	/** Whether the owner's own pause is on a task. */
	ownerPaused: (taskId: string) => Promise<boolean>;
}

/**
 * The one question every start asks; it throws the refusal. The owner's pause
 * of the task comes first: it refuses everyone's start but the owner's own.
 */
export async function admitStart(
	deps: ChokepointDeps,
	label: string,
	subject: StartSubject,
	who: StartedBy,
	record: boolean,
): Promise<void> {
	const owner = isOwner(who.by);
	if (!owner && subject.taskId && (await deps.ownerPaused(subject.taskId)))
		throw new TaskPausedError(subject.taskId);
	const blocks = await deps.spending.admit(subject, {
		byOwner: owner,
		ownerConfirmed: owner && who.overBudget === true,
		record,
	});
	const refusal = spendRefusal(label, blocks, who);
	if (refusal) throw refusal;
}

declare const PERMIT: unique symbol;

/**
 * Leave to start one run's process, once. Every sink that starts one
 * (`AgentHost.launch`, the remote targets) requires it in its request and
 * redeems it before doing anything. Only `permitLaunch` makes one, after the
 * question above: a start that skips the question does not type-check, and a
 * look-alike is refused when it runs.
 */
export interface LaunchPermit {
	readonly runId: string;
	readonly [PERMIT]: true;
}

export class LaunchRefusedError extends Error {
	constructor(runId: string) {
		super(`run ${runId} has no permit to start: it did not pass the limits`);
		this.name = "LaunchRefusedError";
	}
}

const PERMITS = Symbol.for("mfw.launchPermits");

/** On `globalThis`: the production bundle can emit this module more than once. */
function unused(): WeakSet<object> {
	const holder = globalThis as unknown as { [PERMITS]?: WeakSet<object> };
	holder[PERMITS] ??= new WeakSet();
	return holder[PERMITS];
}

/** Ask for one run at its launch, recording what let it pass. */
export async function permitLaunch(
	deps: ChokepointDeps,
	label: string,
	subject: StartSubject & { runId: string },
	who: StartedBy,
): Promise<LaunchPermit> {
	await admitStart(deps, label, subject, who, true);
	const permit = Object.freeze({ runId: subject.runId }) as LaunchPermit;
	unused().add(permit);
	return permit;
}

/** Use `permit` up for `runId`, or throw: nothing may start. */
export function redeemLaunchPermit(
	permit: LaunchPermit | undefined,
	runId: string,
): void {
	if (!permit || permit.runId !== runId || !unused().delete(permit))
		throw new LaunchRefusedError(runId);
}

/** The error a refused start throws, or null when nothing refuses it. */
function spendRefusal(
	label: string,
	blocks: readonly SpendBlock[],
	who: StartedBy,
): Error | null {
	if (blocks.length === 0) return null;
	// One that a confirmation cannot answer is said first: asking "run anyway?"
	// would only refuse again.
	const waits = blocks.find((b) => b.why !== "agent");
	const account = blocks.find((b) => b.why === "agent");
	const owner = isOwner(who.by);
	if (!waits && owner) return new OverBudgetError();
	if (account && (!owner || !waits)) {
		return new ProviderHeldError(label, {
			key: account.key,
			until: account.until,
			reason: "budget",
		});
	}
	const first = waits ?? (blocks[0] as SpendBlock);
	return new DispatchPreflightError(
		"budget_exhausted",
		[...new Set(blocks.map((b) => b.key))],
		`${label} waits on a spending limit: ${first.key}: ${first.reason}`,
	);
}

/** Whether `error` is the chokepoint's refusal (not a failure to launch). */
export function isSpendRefusal(error: unknown): boolean {
	return (
		error instanceof OverBudgetError ||
		(error instanceof ProviderHeldError && error.hold.reason === "budget") ||
		(error instanceof DispatchPreflightError &&
			error.code === "budget_exhausted")
	);
}
