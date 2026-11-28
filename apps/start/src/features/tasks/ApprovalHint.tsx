import { useQuery } from "@tanstack/react-query";

import { useTRPC } from "../../lib/trpc";

/** What the owner is told while editing a task whose merge is approved. */
export const EDIT_KEEPS_APPROVAL =
	"Approved and waiting to land. Your edits here keep that approval. A check you add now also has to pass before it lands. One you remove still runs for this merge; reject the work to stop that merge.";

/**
 * One line above the editor of a task in review with a merge waiting: the owner
 * sees what they change, so their own edit does not withdraw the approval.
 */
export function ApprovalHint({
	project,
	taskId,
	status,
}: {
	project: string;
	taskId: string;
	status: string;
}) {
	const trpc = useTRPC();
	const merges = useQuery({
		...trpc.review.activeMerges.queryOptions({ project }),
		enabled: status === "review",
	});
	const waiting =
		status === "review" && merges.data?.some((m) => m.taskId === taskId);
	return waiting ? (
		<p
			className="mx-3 mt-3 shrink-0"
			role="status"
			data-testid="approval-hint"
			style={{ color: "var(--mfw-fg-muted)" }}
		>
			{EDIT_KEEPS_APPROVAL}
		</p>
	) : null;
}
