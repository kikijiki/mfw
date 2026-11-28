import {
	alreadyLandedSentence,
	branchPhrase,
	PLAIN,
} from "@mfw/daemon/lead/plain-errors";
import { cancelSentence } from "@mfw/daemon/merge-approval";
import { Check, CircleSlash, GitMerge, ThumbsDown } from "lucide-react";

import { Button } from "~/components/ui/button";
import type { RouterOutputs } from "../../lib/trpc";

/**
 * The bottom of the review screen: what can still be decided. Every sentence
 * here is the host's own, chosen from the task's status and its merge job.
 */

export type ReviewMergeJob = RouterOutputs["review"]["bundle"]["mergeJob"];

export const CANCELS_HINT = "Also cancels the queued merge";

/** The approve button's words when the checks are not the earlier ones. */
export const APPROVE_CHANGED = "Approve changed checks & merge";
/** Said while the new checks have not all been on the screen. */
export const READ_FIRST = "Scroll to the end of the new checks to approve.";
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

/** What each waiting state means to someone deciding whether to reject. */
const WAITING: Partial<Record<NonNullable<ReviewMergeJob>["state"], string>> = {
	queued: "Approved: queued behind the merge lock.",
	rebasing: "Approved: rebasing onto the target branch.",
	reverifying: "Approved: checking the commit again.",
	parked: "Approved: waiting to be tried again.",
	held: "Approved: waiting for your answer about files that run on this machine.",
};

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

	const cancelled =
		job?.state === "cancelled"
			? job.cancelCause
				? cancelSentence(job.cancelCause)
				: PLAIN.cancelledUnknown
			: null;
	if (!open) {
		return none(
			cancelled ??
				`No longer awaiting review (status: ${statusWord(status)}). Read only.`,
		);
	}
	const waiting = job ? WAITING[job.state] : undefined;
	if (waiting) {
		return {
			approve: "off",
			reject: "on",
			approved: true,
			message: job?.paused
				? `Approved, but the merge queue is paused (${branchPhrase(job.target)} is red). Still queued behind the lock.`
				: waiting,
			hint: CANCELS_HINT,
		};
	}
	return {
		approve: "on",
		reject: "on",
		approved: false,
		message: cancelled,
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
}: {
	decision: Decision;
	unresolved: number;
	total: number;
	approving: boolean;
	disabled: boolean;
	/** What would run at landing is something the owner has yet to read. */
	checks?: "changed" | "unaccepted" | null;
	/** The checks that would run have not all been on the screen yet. */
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
			className="sticky bottom-0 flex flex-wrap items-center gap-2 border-t px-3 py-2"
			style={{
				borderColor: "var(--mfw-border)",
				background: "var(--mfw-bg-subtle)",
			}}
		>
			{decision.message ? (
				<span
					className="flex w-full min-w-0 items-center gap-2"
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
					<span style={{ color: "var(--mfw-fg-muted)" }}>
						{decision.message}
					</span>
				</span>
			) : null}
			{decision.approve === "on" && unread ? (
				<span
					id="approve-hint"
					className="w-full"
					data-testid="approve-hint"
					style={{ color: "var(--mfw-warn)" }}
				>
					{READ_FIRST}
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
						// The longer words wrap on a phone rather than leave it.
						className="h-auto min-h-9 min-w-0 flex-1 whitespace-normal sm:flex-none"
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
