import { quoteData, sanitizeData } from "@mfw/daemon/lead/quote-data";

import { ConfirmDialog } from "../../components/ConfirmDialog";
import type { ToastInput } from "../../lib/toast";

/**
 * What a person is asked when the server will not close a card over work that
 * never landed. Every sentence is written here from the server's typed facts;
 * its message is not shown. A close over work that could not be read saves
 * nothing and deletes nothing, and says exactly that.
 */

interface UnmergedFacts {
	/** The run's work could not be read, so a discard keeps its clone. */
	unreadable: boolean;
	/** Commits not on `target`; says nothing when unreadable. */
	commits: number;
	/** The integration branch's name: repository data. */
	target: string;
}

export interface UnmergedClose {
	id: string;
	to: string;
	facts: UnmergedFacts;
}

/** The facts of a refused close, or null when `error` is something else. */
export function unmergedFacts(error: unknown): UnmergedFacts | null {
	const data = (
		error as {
			data?: { domainError?: unknown; unmerged?: UnmergedFacts | null };
		} | null
	)?.data;
	return data?.domainError === "TaskUnmergedError"
		? (data.unmerged ?? null)
		: null;
}

export function closeUnmergedWords(
	taskId: string,
	to: string,
	facts: UnmergedFacts,
): { title: string; lines: string[]; confirm: string } {
	const card = sanitizeData(taskId, 60);
	const as = to === "archived" ? "archived" : "done";
	if (facts.unreadable) {
		return {
			title: `mfw could not read the last work on ${card}`,
			lines: [
				"So it cannot tell whether that work landed. That is not the same as there being none.",
				`If you close the card as ${as}, nothing is saved to a wip/ branch and nothing is deleted: the run’s clone stays on this machine with whatever the agent wrote, and mfw will not remove it. Settings → Health counts the clones it keeps and says how to free one.`,
			],
			confirm: "Close and keep the clone",
		};
	}
	const target = quoteData(facts.target, 60, "repo");
	const where = target ? `“${target}”` : "the target branch";
	return {
		title: `${card} has work that never landed`,
		lines: [
			`Its last run has ${facts.commits} commit${
				facts.commits === 1 ? " that is" : "s that are"
			} not on ${where}. To land that work instead, approve it from Review.`,
			`Closing the card as ${as} saves that work to a wip/ branch first, then removes the run’s clone.`,
		],
		confirm: "Save to wip/ and close",
	};
}

/** Said after a close that could save nothing. */
export const KEPT_CLONE_TOAST: ToastInput = {
	tone: "warning",
	title: "Closed, and the run’s clone is kept",
	description:
		"mfw could not read the work, so nothing was saved to a wip/ branch and nothing was deleted. Settings → Health counts the clones it keeps.",
	duration: 0,
};

export function CloseUnmergedBody({
	taskId,
	to,
	facts,
}: {
	taskId: string;
	to: string;
	facts: UnmergedFacts;
}) {
	return (
		<span className="flex flex-col gap-2">
			{closeUnmergedWords(taskId, to, facts).lines.map((line) => (
				<span key={line}>{line}</span>
			))}
		</span>
	);
}

export function CloseUnmergedDialog({
	close,
	pending,
	onConfirm,
	onCancel,
}: {
	close: UnmergedClose | null;
	pending: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const words = close
		? closeUnmergedWords(close.id, close.to, close.facts)
		: null;
	return (
		<ConfirmDialog
			open={close !== null}
			onOpenChange={(open) => {
				if (!open) onCancel();
			}}
			title={words?.title ?? ""}
			description={
				close ? (
					<CloseUnmergedBody
						taskId={close.id}
						to={close.to}
						facts={close.facts}
					/>
				) : null
			}
			confirmLabel={words?.confirm ?? ""}
			pending={pending}
			onConfirm={onConfirm}
		/>
	);
}
