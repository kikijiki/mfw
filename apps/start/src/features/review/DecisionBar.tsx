import {
	alreadyLandedSentence,
	branchPhrase,
	ENDED_DECISION,
	PLAIN,
} from "@mfw/daemon/lead/plain-errors";
import { cancelSentence } from "@mfw/daemon/merge-approval";
import { Check, CircleSlash, GitMerge, ThumbsDown } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Quoted } from "../../components/Raw";
import type { RouterOutputs } from "../../lib/trpc";
import { changeBlock, type ReviewChange } from "./ChangeState";

/**
 * The bottom of the review screen: what can still be decided. Every sentence
 * here is the host's own, chosen from the task's status and its merge job.
 */

export type ReviewMergeJob = RouterOutputs["review"]["bundle"]["mergeJob"];

export const CANCELS_HINT = "Also cancels the queued merge";

/** The approve button's words when the checks are not the earlier ones. */
export const APPROVE_CHANGED = "Approve changed checks & merge";
/** Said while the box under the new checks is not ticked. */
export const TICK_FIRST =
	"Approve is off until you tick the box below the new checks.";
/** And when the owner has accepted no earlier ones. */
export const APPROVE_UNACCEPTED = "Approve these checks & merge";

type Button_ = "on" | "off" | "none";

export interface Decision {
	approve: Button_;
	reject: Button_;
	/** The approve button's words once an approval is waiting. */
	approved: boolean;
	message: string | null;
	/** What rejecting now also does. */
	hint: string | null;
}

/** Why an approved merge waits while the whole queue is held. */
const pausedLine = (
	pause: NonNullable<NonNullable<ReviewMergeJob>["paused"]>,
	target: string,
): string =>
	pause.by === "checkout"
		? "Approved, but every merge is held: another checkout was in the folder when mfw started. The note on the desk says what answers it."
		: `Approved, but the merge queue is paused (${branchPhrase(pause.branch ?? target)} is red). It waits for that; the note on the desk says what lifts it.`;

/** In place of any word of waiting, while landing the work keeps failing. */
const KEEPS_FAILING = {
	git: "Landing this keeps failing: git refuses each time. The note on the desk says how to let it through.",
	check:
		"Landing this keeps failing: mfw will not run git there. The note on the desk says what to do.",
	error:
		"Landing this keeps failing. mfw keeps trying; see the note on the desk.",
};

const UNACKNOWLEDGED =
	"Approve is off until you acknowledge the files that cannot be shown.";

/** An approval names the checks that would run: with none read, there is no
 *  approval to give. */
export const NO_CHECKS =
	"Approve is off: mfw can’t read which checks would run when this lands.";

/** What each waiting state means to someone deciding whether to reject. */
const WAITING: Partial<Record<NonNullable<ReviewMergeJob>["state"], string>> = {
	queued: "Approved: queued behind the merge lock.",
	rebasing: "Approved: rebasing onto the target branch.",
	reverifying: "Approved: checking the commit again.",
	parked: "Approved: waiting to be tried again.",
	held: "Approved: waiting for your answer about files that run on this machine.",
};

/** A queued merge that waits for more than its turn: why, and what to do. */
export const WAITS_FOR: Record<
	NonNullable<NonNullable<ReviewMergeJob>["waits"]>,
	string
> = {
	never_accepted:
		"Approved, but waiting for you to accept this project’s checks, in the project’s settings. One answer covers every task.",
	prefix_changed:
		"Approved, but waiting for you to accept this project’s new check prefix, in the project’s settings. One answer covers every task.",
	no_accepted_check:
		"Approved, but waiting: no check you accepted would run. Add a check in the project’s settings; that covers every task.",
	kept_failed:
		"Approved, but waiting: a project check you accepted, which is no longer saved, failed on this work. In the project’s settings, accept the saved checks or put it back.",
	held_elsewhere:
		"Approved, but this folder will not take it in: this machine’s records give the run to another repository. Rejecting sends the task back.",
};

/** Said above the picked attempt while the pick stands. */
export const PICKED_NOTE =
	"This is the attempt picked for the task: mfw takes in this one or nothing.";

export function PickNote({
	offers,
}: {
	/** It can be approved now. */
	offers: boolean;
}) {
	return (
		<p
			className="m-0 shrink-0"
			data-testid="pick-note"
			style={{ color: "var(--mfw-fg-muted)" }}
		>
			{PICKED_NOTE}
			{offers ? " Approve it, or reject it to send the task back." : null}
		</p>
	);
}

type Held = NonNullable<RouterOutputs["review"]["bundle"]["held"]>;

/** Why this result waits when nothing about it asked for a review: the owner's
 *  own pick or approval of other work of the task. */
export function HeldNote({ held }: { held: Held }) {
	const muted = { color: "var(--mfw-fg-muted)" };
	return (
		<div
			className="flex min-w-0 shrink-0 flex-col gap-1"
			data-testid="held-note"
		>
			{held.ended ? (
				<>
					<strong style={{ color: "var(--mfw-fg)" }}>
						{ENDED_DECISION[held.decision]}
					</strong>
					<span style={muted}>{ENDED_DECISION.why}</span>
					<span style={muted}>Why it ended, from mfw’s records:</span>
					<Quoted text={held.ended.why} />
				</>
			) : (
				<span style={muted}>{PLAIN.waitsOnYourDecision}</span>
			)}
		</div>
	);
}

/** The board's canonical statuses: anything else is not repeated. */
const STATUSES: ReadonlySet<string> = new Set([
	"draft",
	"backlog",
	"ready",
	"in_progress",
	"blocked",
	"review",
	"done",
	"archived",
]);
const statusWord = (status: string | undefined): string =>
	status && STATUSES.has(status) ? status : "unknown";

export function decisionFor(
	status: string | undefined,
	job: ReviewMergeJob,
	/** The change on screen; one that cannot be approved turns Approve off. */
	change?: ReviewChange,
	/** Files that cannot be shown and have not been acknowledged. */
	unacknowledged = false,
	/** The change was read and the checks that would run were not. */
	noChecks = false,
	/** Another attempt than the one on screen was picked for the task. */
	otherPicked = false,
): Decision {
	const open = status === undefined || status === "review";
	const none = (message: string): Decision => ({
		approve: "none",
		reject: "none",
		approved: false,
		message,
		hint: null,
	});
	const off = (message: string): Decision => ({
		approve: "off",
		reject: "off",
		approved: false,
		message,
		hint: null,
	});
	// The branch is moving, or has moved: neither answer can change that.
	if (job?.state === "merged") return off(alreadyLandedSentence(job.target));
	if (job?.state === "merging") return off(PLAIN.landingNow);
	// Whoever queued it: an automatic merge's task is not in review.
	if (job?.blocked && job.state !== "cancelled") {
		const message = KEEPS_FAILING[job.blocked.by];
		return open
			? {
					approve: "off",
					reject: "on",
					approved: true,
					message,
					hint: CANCELS_HINT,
				}
			: { ...none(message), approved: true };
	}

	const cancelled =
		job?.state === "cancelled"
			? job.cancelCause
				? cancelSentence(job.cancelCause)
				: PLAIN.cancelledUnknown
			: null;
	const waiting = job ? WAITING[job.state] : undefined;
	// What it waits on, when it is more than its turn.
	const held =
		!waiting || !job
			? null
			: job.waits
				? WAITS_FOR[job.waits]
				: job.paused
					? pausedLine(job.paused, job.target)
					: null;
	if (!open) {
		// A picked attempt waits with its task still held by the group, and
		// what it waits on is said there too.
		if (held) return { ...none(held), approved: true };
		return none(
			cancelled ??
				`No longer awaiting review (status: ${statusWord(status)}). Read only.`,
		);
	}
	if (waiting) {
		return {
			approve: "off",
			reject: "on",
			approved: true,
			message: held ?? waiting,
			hint: CANCELS_HINT,
		};
	}
	// Rejecting stays possible: it takes nothing in.
	const blocked =
		(otherPicked ? PLAIN.otherAttemptPicked : null) ??
		changeBlock(change) ??
		(noChecks ? NO_CHECKS : null) ??
		(unacknowledged ? UNACKNOWLEDGED : null);
	return {
		approve: blocked ? "off" : "on",
		reject: "on",
		approved: false,
		message: blocked ?? cancelled,
		hint: null,
	};
}

export function DecisionBar({
	decision,
	unresolved,
	total,
	approving,
	disabled,
	checks = null,
	unread = false,
	onApprove,
	onReject,
	onShowOwed,
}: {
	/**
	 * Set while something in the page has to be settled before Approve. The bar
	 * only points at it: what is on a fixed bar is taken from the change.
	 */
	onShowOwed?: () => void;
	decision: Decision;
	unresolved: number;
	total: number;
	approving: boolean;
	disabled: boolean;
	/** What would run at landing is something the owner has yet to read. */
	checks?: "changed" | "unaccepted" | null;
	/** The owner has not ticked that they read the new checks. */
	unread?: boolean;
	onApprove: () => void;
	onReject: () => void;
}) {
	const buttons = decision.approve !== "none" || decision.reject !== "none";
	const counts = `${total} comment${total === 1 ? "" : "s"}${
		unresolved > 0 ? ` (${unresolved} unresolved)` : ""
	}`;
	return (
		<div
			className="sticky bottom-0 mfw-decision-bar flex flex-wrap items-center gap-2 border-t px-3 py-2"
			style={{
				borderColor: "var(--mfw-border)",
				background: "var(--mfw-bg-subtle)",
			}}
		>
			{decision.message ? (
				<span
					className="flex w-full min-w-0 flex-wrap items-center gap-2"
					role="status"
					data-testid="decision-message"
				>
					{decision.approve === "none" ? (
						<CircleSlash
							aria-hidden
							className="size-4 shrink-0"
							style={{ color: "var(--mfw-fg-muted)" }}
						/>
					) : (
						<GitMerge
							aria-hidden
							className="size-4 shrink-0"
							style={{ color: "var(--mfw-fg-muted)" }}
						/>
					)}
					<span
						className="min-w-0 max-w-fit grow basis-32"
						style={{ color: "var(--mfw-fg-muted)" }}
					>
						{decision.message}
					</span>
					{onShowOwed ? (
						<Button
							size="xs"
							variant="outline"
							className="shrink-0"
							onClick={onShowOwed}
						>
							Show the files
						</Button>
					) : null}
				</span>
			) : null}
			{decision.approve === "on" && unread ? (
				<span
					id="approve-hint"
					className="w-full min-w-0"
					data-testid="approve-hint"
					style={{ color: "var(--mfw-warn)" }}
				>
					{TICK_FIRST}
				</span>
			) : null}
			<span style={{ color: "var(--mfw-fg-muted)" }}>{counts}</span>
			<span className="flex-1" />
			{decision.hint ? (
				<span id="reject-hint" style={{ color: "var(--mfw-fg-muted)" }}>
					{decision.hint}
				</span>
			) : null}
			{buttons ? (
				// One group, so the pair never splits across two rows on a phone.
				<span className="flex w-full min-w-0 flex-wrap gap-2 sm:w-auto">
					<Button
						className="min-h-9 flex-1 sm:flex-none"
						variant="outline"
						data-testid="reject"
						aria-describedby={decision.hint ? "reject-hint" : undefined}
						disabled={disabled || decision.reject !== "on"}
						onClick={onReject}
					>
						<ThumbsDown aria-hidden /> Reject… <Kbd>r</Kbd>
					</Button>
					<Button
						// Its words stay on one line beside Reject, or it takes a row
						// of its own; only where a whole row is too narrow do they wrap.
						className="h-auto min-h-9 min-w-0 shrink grow basis-auto whitespace-normal sm:flex-none"
						data-testid="approve"
						disabled={
							disabled || approving || unread || decision.approve !== "on"
						}
						aria-describedby={
							decision.approve === "on" && unread ? "approve-hint" : undefined
						}
						onClick={onApprove}
					>
						<Check aria-hidden />
						{approving
							? "Approving…"
							: decision.approved
								? "Approved"
								: checks === "changed"
									? APPROVE_CHANGED
									: checks === "unaccepted"
										? APPROVE_UNACCEPTED
										: "Approve & merge"}{" "}
						<Kbd>a</Kbd>
					</Button>
				</span>
			) : null}
		</div>
	);
}

function Kbd({ children }: { children: string }) {
	return (
		<span
			aria-hidden
			className="mfw-num ml-1 border px-1"
			style={{
				borderColor: "var(--mfw-border)",
				borderRadius: "var(--mfw-radius-sm)",
				fontSize: "var(--mfw-text-2xs)",
				opacity: 0.7,
			}}
		>
			{children}
		</span>
	);
}
