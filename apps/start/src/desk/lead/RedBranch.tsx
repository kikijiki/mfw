import type { InboxItem } from "@mfw/daemon/inbox";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useLive } from "../../lib/live";
import { useTRPC } from "../../lib/trpc";
import { answerable } from "./noteActions";
import { StopRequiring } from "./StopRequiring";

/**
 * The red branch on the desk's settings, where its note's "Look at it" goes
 * when no task is to blame: the note's own words, with the same Stop. Nothing
 * while the branch is not red.
 */
export function RedBranchView({
	note,
	stop,
}: {
	note: InboxItem;
	stop: ReactNode;
}) {
	return (
		// Paper: it sits on the old view inside the dark screen, whose colours
		// would leave its controls faint.
		<section
			className="dk-redbranch dk-paper"
			aria-labelledby="red-branch-title"
		>
			<h2 id="red-branch-title">{note.card?.title}</h2>
			<p>{note.card?.why}</p>
			{stop}
		</section>
	);
}

export function RedBranch({ project }: { project: string }) {
	const trpc = useTRPC();
	const live = useLive();
	const list = useQuery(trpc.inbox.list.queryOptions());
	// Only the red branch's note says what the branch is red for.
	const note = list.data?.items.find(
		(i) => i.project === project && i.redFor !== undefined,
	);
	if (!note) return null;
	const canAnswer = answerable({
		live: live.status,
		listFailed: list.isError || list.isRefetchError,
		loaded: true,
	});
	return (
		<RedBranchView
			note={note}
			stop={<StopRequiring item={note} offline={!canAnswer.ok} />}
		/>
	);
}
