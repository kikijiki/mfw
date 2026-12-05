import type { InboxItem } from "@mfw/daemon/inbox";
import type { CardOption } from "@mfw/daemon/lead/cards";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { useTRPC } from "../../lib/trpc";
import type { Screen } from "../shell/screen";
import {
	ANSWER_NOT_PICKED_UP,
	COULD_NOT,
	NO_DAEMON,
	noteError,
	REFRESHED,
} from "./deskError";

// The sentences for a failure live in `deskError.ts`; they are re-exported for the note's own tests.
export { ANSWER_NOT_PICKED_UP, COULD_NOT, NO_DAEMON, noteError, REFRESHED };

/**
 * What answering a note does. The pure half (where "open" goes, what the
 * receipt says, when a note may be answered, the single-flight guard) is
 * tested on its own; the hook at the bottom binds each option to the
 * procedure that already exists for it, so the owner's answer goes through
 * the same audited, idempotent path as it did on Home. No new server
 * mutation.
 *
 * The option's words come from the server card (`lead/cards.ts`), not from
 * this file: the button label and what it says will happen are host-rendered.
 */

// ---------------------------------------------------------------------------
// where "open" goes
// ---------------------------------------------------------------------------

/** The screen a note is about: its run, its task, the changes, the trigger, or the settings that cure it. */
export function screenOfNote(item: InboxItem): Screen {
	switch (item.hostTarget) {
		case "runpod":
		case "resources":
			return { kind: "capacity", tab: item.hostTarget };
		case "desk-settings":
			return { kind: "desk-settings" };
		case "settings":
			return { kind: "settings" };
		case "run":
			if (item.runId) return { kind: "run", id: item.runId };
			break;
	}
	// Never the bare plan: it is the screen a note is usually read on, so "open"
	// would visibly do nothing.
	switch (item.kind) {
		case "review":
			if (item.taskId) return { kind: "review", taskId: item.taskId };
			break;
		case "trigger_disarmed":
		case "trigger_failed":
			return item.defId
				? { kind: "triggers", highlight: item.defId }
				: { kind: "triggers" };
		// Routing and budgets live in this desk's settings.
		case "auth_hold":
		case "budget":
		case "push_refused":
		// Accepting the project's checks is done where they are set.
		case "project_checks":
		case "new_check_failing":
		case "default_check":
			return { kind: "desk-settings" };
		// A lead's message about a task is read beside the task.
		case "brain_notice":
			if (item.taskId) return { kind: "task", id: item.taskId };
			return { kind: "notebook" };
		case "brain_stuck":
		case "brain_breaker":
		case "brain_decision":
			return { kind: "notebook" };
		default:
			break;
	}
	const [kind, ...rest] = item.ref.split(":");
	const id = rest.join(":");
	if (kind === "run" && id) return { kind: "run", id };
	if (kind === "task" && id) return { kind: "task", id };
	if (item.runId) return { kind: "run", id: item.runId };
	if (item.taskId) return { kind: "task", id: item.taskId };
	if (kind === "merge" && id) return { kind: "node", ref: item.ref };
	// The main line's checks, with no task to blame, are set in the desk's settings.
	if (item.kind === "main_red") return { kind: "desk-settings" };
	return { kind: "since" };
}

// ---------------------------------------------------------------------------
// may it be answered
// ---------------------------------------------------------------------------

export interface Freshness {
	/** The live channel: anything but "connected" means the daemon is not being heard. */
	live: "connected" | "reconnecting" | "offline";
	/** The list failed to load or to refresh: what is on screen may be old. */
	listFailed: boolean;
	/** The list is loaded at all. */
	loaded: boolean;
}

export const OFFLINE_LINE = "You can answer when we’re back online.";

/**
 * A note is answerable only while the desk is hearing the daemon and the list
 * is current. A stale note is never answerable: answering something that may
 * already have been settled is how a decision runs twice.
 */
export function answerable(f: Freshness): { ok: boolean; why: string | null } {
	if (f.live !== "connected") return { ok: false, why: OFFLINE_LINE };
	if (!f.loaded || f.listFailed)
		return {
			ok: false,
			why: "I can’t tell if this is still waiting. Try again in a moment.",
		};
	return { ok: true, why: null };
}

// ---------------------------------------------------------------------------
// receipts
// ---------------------------------------------------------------------------

export type ReceiptTone = "done" | "declined" | "failed" | "already";

export interface NoteReceipt {
	id: string;
	project: string;
	itemId: string;
	text: string;
	tone: ReceiptTone;
	at: number;
}

/** The slice of the held-call resolution a receipt reads (`brain.resolveDecision`). */
export interface Resolution {
	status: string;
	alreadyResolved?: boolean;
	/** The code is read; the message is written by the daemon from the call's own text and is never shown. */
	rejection?: { code?: string; message?: string } | undefined;
	/** A decline that cleared the card but could not be written down. */
	unrecorded?: boolean;
}

/** What the owner reads when a decline cleared the note but the host could not keep a record of it. */
export const DECLINED_UNWRITTEN =
	"Declined. I couldn’t write it down. Runs here stay refused until you allow an environment from the terminal (mfw env allow).";

/**
 * Why the daemon turned a held call down, in the host's own words, by the
 * rejection's code. The daemon's message is built from the call's own text
 * (a task id, an owns pattern, a parent) and is never shown: a code the table
 * does not know gets a plain generic line. Every sentence ends in a full stop
 * and follows "...could not run:" or "It was refused:".
 */
const REASON: Readonly<Record<string, string>> = Object.freeze({
	stale_on_approval: "it is no longer valid as it was shown.",
	effect_failed: "it could not be carried out.",
	task_not_found: "what it was about is gone.",
	run_not_found: "what it was about is gone.",
	group_not_found: "what it was about is gone.",
	no_target: "what it was about is gone.",
	live_run: "a run on it is still open.",
	mid_run: "a run on it is still open.",
	task_claimed: "a run on it is still open.",
	run_not_live: "the agent is not running any more.",
	run_not_settled: "the agent has not finished yet.",
	workspace_live: "a run on it is still open.",
	workspace_unavailable: "its workspace is not available.",
	already_importing: "it is already being brought in.",
	already_planning: "it is already being planned.",
	terminal_task: "that task is already finished or archived.",
	unmerged_work: "that task has work that has not landed yet.",
	not_ready: "that task is not ready for it.",
	not_verified: "that work has not been checked yet.",
	no_open_question: "nobody is waiting on an answer there.",
	invalid_owns: "it no longer fits the board.",
	duplicate_ids: "it no longer fits the board.",
	hierarchy_cycle: "it no longer fits the board.",
	owner_declined: "you declined it.",
	owners_decision: "your own pick or approval of that task still waits.",
	overridden: "it was overridden.",
});
export const REJECTION_CODES: readonly string[] = Object.keys(REASON);

export function reasonSentence(code: string | undefined): string {
	return (
		(code !== undefined && Object.hasOwn(REASON, code)
			? REASON[code]
			: undefined) ?? "it could not be carried out."
	);
}

/**
 * The receipt line, from what the host answered. It never says more than the
 * host did: "applied" is done, "accepted" is only lined up, "failed" says why.
 * There is no undo here: the host offers no inverse for these answers.
 */
export function receiptFor(
	option: Pick<CardOption, "id" | "done" | "queued">,
	resolution?: Resolution,
): { text: string; tone: ReceiptTone } {
	if (!resolution) {
		return {
			text: option.done,
			tone:
				option.id === "decline" || option.id === "decline_run"
					? "declined"
					: option.id === "later"
						? "already"
						: "done",
		};
	}
	if (resolution.alreadyResolved) {
		return { text: "Already answered.", tone: "already" };
	}
	if (resolution.unrecorded) {
		return { text: DECLINED_UNWRITTEN, tone: "declined" };
	}
	if (resolution.status === "failed") {
		const code = resolution.rejection?.code;
		return {
			text: `You approved it, but it could not run${code ? `: ${reasonSentence(code)}` : "."}`,
			tone: "failed",
		};
	}
	if (resolution.status === "rejected") {
		return option.id === "decline"
			? { text: option.done, tone: "declined" }
			: {
					text: `It was refused${resolution.rejection ? `: ${reasonSentence(resolution.rejection.code)}` : "."}`,
					tone: "failed",
				};
	}
	if (resolution.status === "accepted") {
		return {
			text: option.queued ?? "Approved. It is queued.",
			tone: "done",
		};
	}
	return { text: option.done, tone: "done" };
}

let receiptSeq = 0;
export function makeReceipt(
	item: InboxItem,
	text: string,
	tone: ReceiptTone,
	at: number,
): NoteReceipt {
	receiptSeq += 1;
	return {
		id: `r${receiptSeq}`,
		project: item.project,
		itemId: item.id,
		text,
		tone,
		at,
	};
}

// ---------------------------------------------------------------------------
// one answer at a time
// ---------------------------------------------------------------------------

/**
 * Runs `fn` for a key unless one is already in flight for it. A double click,
 * a held Enter that repeats, a tap that arrives twice: one call. The host's
 * own idempotency is the second line; this is the first.
 */
export function singleFlight() {
	const inFlight = new Set<string>();
	return {
		has: (key: string) => inFlight.has(key),
		async run<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
			if (inFlight.has(key)) return undefined;
			inFlight.add(key);
			try {
				return await fn();
			} finally {
				inFlight.delete(key);
			}
		},
	};
}

/** The note says what went wrong itself, in one place; the app's red toast would say it a second time. */
const NO_TOAST = { toast: false } as const;

// ---------------------------------------------------------------------------
// the hook
// ---------------------------------------------------------------------------

export type NoteResult =
	| { kind: "receipt"; text: string; tone: ReceiptTone }
	| { kind: "open"; screen: Screen }
	| { kind: "error"; message: string };

export interface AnswerInput {
	/** The text of an `answer` option: what the owner wrote or picked. */
	text?: string;
	/** `raise_cap`: how much to add, in the budget's unit. */
	amount?: number;
}

/** What the owner reads for a raise with no usable amount. */
const NO_AMOUNT = "Write how much to add: a number above zero.";

/** What the owner reads once a set-aside note is waiting again. */
export const BROUGHT_BACK = "Brought back. It is waiting for you again.";
/** And when there was nothing to bring back: it was answered, or it changed. */
export const NOTHING_TO_BRING_BACK =
	"That note is not set aside any more. I’ve refreshed your notes.";

export interface NoteActions {
	/** Press an option on a note. Resolves with what to show; a repeat while it is in flight resolves undefined. */
	press: (
		item: InboxItem,
		option: Pick<CardOption, "id" | "done" | "queued">,
		input?: AnswerInput,
	) => Promise<NoteResult | undefined>;
	/** Take back a "Not now": the daemon counts the note as waiting again. */
	bringBack: (item: InboxItem) => Promise<NoteResult | undefined>;
	/** The ids of the notes whose answer is in flight. */
	busy: ReadonlySet<string>;
}

/**
 * Every answer a note can make, bound to the procedure that already does it.
 * Each success refreshes the inbox so the badge, the note and the folded count
 * move together.
 */
export function useNoteActions(): NoteActions {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const flight = useRef(singleFlight());
	const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());

	const refresh = useCallback(() => {
		void queryClient.invalidateQueries(trpc.inbox.list.queryFilter());
		void queryClient.invalidateQueries(trpc.lead.glance.queryFilter());
		void queryClient.invalidateQueries(trpc.clarify.open.queryFilter());
		void queryClient.invalidateQueries(trpc.runs.active.queryFilter());
		void queryClient.invalidateQueries(trpc.brain.states.queryFilter());
		void queryClient.invalidateQueries(trpc.lead.spend.queryFilter());
	}, [queryClient, trpc]);

	const resolve = useMutation(
		trpc.brain.resolveDecision.mutationOptions({ meta: NO_TOAST }),
	);
	const respond = useMutation(
		trpc.runs.respondApproval.mutationOptions({ meta: NO_TOAST }),
	);
	const answer = useMutation(
		trpc.clarify.answer.mutationOptions({ meta: NO_TOAST }),
	);
	const retry = useMutation(
		trpc.review.mergeJob.retry.mutationOptions({ meta: NO_TOAST }),
	);
	const abandon = useMutation(
		trpc.review.mergeJob.abandon.mutationOptions({ meta: NO_TOAST }),
	);
	const sendToReady = useMutation(
		trpc.review.mergeJob.sendToReady.mutationOptions({ meta: NO_TOAST }),
	);
	const resetBreaker = useMutation(
		trpc.brain.resetActBreaker.mutationOptions({ meta: NO_TOAST }),
	);
	const resetCircuit = useMutation(
		trpc.brain.resetCircuit.mutationOptions({ meta: NO_TOAST }),
	);
	// Only ever stops tracking: the host refuses a run it can reach.
	const endUnreachable = useMutation(
		trpc.runs.endRemoteUnconfirmed.mutationOptions({ meta: NO_TOAST }),
	);
	const confirmGone = useMutation(
		trpc.runs.confirmRemoteGone.mutationOptions({ meta: NO_TOAST }),
	);
	const resolvePause = useMutation(
		trpc.budgets.resolvePause.mutationOptions({ meta: NO_TOAST }),
	);
	const dismiss = useMutation(
		trpc.inbox.dismiss.mutationOptions({ meta: NO_TOAST }),
	);
	const restore = useMutation(
		trpc.inbox.bringBack.mutationOptions({ meta: NO_TOAST }),
	);

	const perform = useCallback(
		async (
			item: InboxItem,
			option: Pick<CardOption, "id" | "done" | "queued">,
			input?: AnswerInput,
		): Promise<NoteResult> => {
			const project = item.project;
			const done = (): NoteResult => {
				const r = receiptFor(option);
				return { kind: "receipt", ...r };
			};
			switch (option.id) {
				case "open":
					return { kind: "open", screen: screenOfNote(item) };
				case "approve":
				case "decline": {
					if (!item.requestId)
						return {
							kind: "error",
							message: "That note has nothing to answer.",
						};
					const r = await resolve.mutateAsync({
						project,
						actionId: item.requestId,
						approve: option.id === "approve",
					});
					return { kind: "receipt", ...receiptFor(option, r) };
				}
				case "approve_run":
				case "decline_run": {
					if (!item.runId || !item.requestId)
						return {
							kind: "error",
							message: "That request is no longer waiting.",
						};
					await respond.mutateAsync({
						project,
						runId: item.runId,
						requestId: item.requestId,
						decision: option.id === "approve_run" ? "accept" : "decline",
					});
					return done();
				}
				case "answer": {
					const text = input?.text?.trim();
					if (!item.runId || !text)
						return { kind: "error", message: "Write an answer first." };
					const r = await answer.mutateAsync({
						project,
						runId: item.runId,
						answers: [{ index: 0, answer: text }],
						continuePlanning: false,
					});
					// The daemon's own words for a failed continuation carry the agent's text: say it in ours.
					if (r.continuation.status === "failed")
						return { kind: "error", message: ANSWER_NOT_PICKED_UP };
					return done();
				}
				case "retry_merge":
				case "send_to_ready":
				case "abandon_merge": {
					if (item.mergeJobId === undefined)
						return { kind: "error", message: "That merge job is gone." };
					const vars = { project, jobId: item.mergeJobId };
					if (option.id === "retry_merge") await retry.mutateAsync(vars);
					else if (option.id === "send_to_ready")
						await sendToReady.mutateAsync(vars);
					else await abandon.mutateAsync(vars);
					return done();
				}
				case "reset_breaker":
					await resetBreaker.mutateAsync({ project });
					return done();
				case "reset_circuit":
					await resetCircuit.mutateAsync({ project });
					return done();
				case "stop_remote":
				case "confirm_gone": {
					if (!item.runId)
						return { kind: "error", message: "That run is gone." };
					const vars = { project, runId: item.runId };
					if (option.id === "stop_remote")
						await endUnreachable.mutateAsync(vars);
					else await confirmGone.mutateAsync(vars);
					return done();
				}
				case "raise_cap":
				case "continue_once":
				case "stop_run": {
					const amount = input?.amount;
					if (
						option.id === "raise_cap" &&
						!(
							typeof amount === "number" &&
							Number.isFinite(amount) &&
							amount > 0
						)
					)
						return { kind: "error", message: NO_AMOUNT };
					const r = await resolvePause.mutateAsync({
						project,
						pauseId: item.id,
						action:
							option.id === "raise_cap"
								? "raise"
								: option.id === "stop_run"
									? "stop"
									: "continue_once",
						...(option.id === "raise_cap" && amount !== undefined
							? { amount }
							: {}),
					});
					return r.alreadyResolved
						? { kind: "receipt", text: "Already answered.", tone: "already" }
						: done();
				}
				case "dismiss":
				// "Not now" is the same call: the daemon sets an answerable note aside instead of hiding it.
				case "later":
					await dismiss.mutateAsync({ project, itemId: item.id });
					return done();
			}
		},
		[
			resolve,
			respond,
			answer,
			retry,
			abandon,
			sendToReady,
			resetBreaker,
			resetCircuit,
			endUnreachable,
			confirmGone,
			resolvePause,
			dismiss,
		],
	);

	const press: NoteActions["press"] = useCallback(
		async (item, option, input) => {
			if (option.id === "open") return perform(item, option, input);
			setBusy((b) => new Set(b).add(item.id));
			try {
				return await flight.current.run(item.id, async () => {
					try {
						const result = await perform(item, option, input);
						if (result.kind === "receipt") refresh();
						return result;
					} catch (error) {
						// The list may be stale: look again so a note someone else answered goes away.
						refresh();
						return {
							kind: "error",
							message: noteError(error),
						} as NoteResult;
					}
				});
			} finally {
				setBusy((b) => {
					const next = new Set(b);
					next.delete(item.id);
					return next;
				});
			}
		},
		[perform, refresh],
	);

	const bringBack: NoteActions["bringBack"] = useCallback(
		(item) =>
			flight.current.run(item.id, async (): Promise<NoteResult> => {
				try {
					const r = await restore.mutateAsync({
						project: item.project,
						itemId: item.id,
					});
					return r.restored
						? { kind: "receipt", text: BROUGHT_BACK, tone: "done" }
						: { kind: "error", message: NOTHING_TO_BRING_BACK };
				} catch (error) {
					return { kind: "error", message: noteError(error) };
				} finally {
					refresh();
				}
			}),
		[restore, refresh],
	);

	return { press, bringBack, busy };
}
