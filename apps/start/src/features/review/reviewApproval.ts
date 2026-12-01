import type { KeyBinding } from "../../lib/keyboard";

/**
 * WHAT AN APPROVAL NEEDS, in one place. The button, the `a` key and the call
 * the page makes all ask these two functions, so none of them can approve what
 * the others would not: while the owner has not ticked the box under new or
 * changed checks, nothing is sent, by a click or a key. The page passes its
 * `unread` into both (`reviewApproval.test.tsx` holds it to that).
 */

export interface ApprovalInput {
	project: string;
	id: string;
	commit: string;
	unshown: string[];
	checksHash: string;
}

export interface ApprovalState {
	project: string;
	taskId: string;
	/** The commit on screen; null: none could be read. */
	shown: string | null;
	/** The checks on screen; null: they cannot be read. */
	plan: { hash: string } | null;
	/** The files that cannot be shown. */
	unshown: readonly { key: string }[];
	/** Those files are still to be acknowledged. */
	unacknowledged: boolean;
	/** The box under new or changed checks is still to be ticked. */
	unread: boolean;
}

/** What an approval names, or null while something it must name is unread or unshown. */
export function approvalOf(s: ApprovalState): ApprovalInput | null {
	if (!s.shown || !s.plan || s.unacknowledged || s.unread) return null;
	return {
		project: s.project,
		id: s.taskId,
		commit: s.shown,
		unshown: s.unshown.map((f) => f.key),
		checksHash: s.plan.hash,
	};
}

/** The key that approves: on only where the button is, and never before the tick. */
export function approveKey(s: {
	/** The decision allows an approval now. */
	approvable: boolean;
	pending: boolean;
	rejectOpen: boolean;
	unread: boolean;
	run: () => void;
}): KeyBinding {
	return {
		key: "a",
		label: "Approve & merge",
		group: "Review",
		enabled: s.approvable && !s.pending && !s.rejectOpen && !s.unread,
		run: s.run,
	};
}
