import { sanitizeData } from "@mfw/daemon/lead/quote-data";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Panel } from "../../components/Page";
import { noteError } from "../../desk/lead/deskError";
import type { RouterOutputs } from "../../lib/trpc";
import { useTRPC } from "../../lib/trpc";
import { HeldChecksView } from "../tasks/HeldChecksPanel";

/**
 * Where the owner retires a task's check, in the project's settings: for any
 * task with a check that does not pass on the branch, finished or not, and for
 * every epic and parent task held to one, that task and everything under it in
 * one action. A task's title is data, quoted; a check is drawn by the review
 * screen's own lines, whole. Drawn only while there is something to retire.
 */

export type HeldHolders = RouterOutputs["tasks"]["heldCheckHolders"];

export const HOLDERS_TITLE = "Task checks you can retire";
const HOLDERS_SAY =
	"Tasks with a check that does not pass on the integration branch come first, finished ones too, then each recurring definition whose next task would carry one, then each task that hands checks down to tasks under it. A check stays required while anything listed with it holds it: retire it from each. A check taken off a card can still be required: retire it here. Retiring never lifts a red branch: its note does, with “Stop requiring this check”.";
export const moreLine = (n: number) =>
	`${n} more ${n === 1 ? "is" : "are"} not listed. Retire from the ones above first.`;

export function HeldChecksCardView({
	view,
	armed,
	pending,
	failed,
	onArm,
	onRetire,
}: {
	view: HeldHolders;
	/** The task and check whose second press is awaited. */
	armed: { id: string; key: string } | null;
	pending: boolean;
	/** The task a refusal is about, and what the host says of it. */
	failed: { id: string; sentence: string } | null;
	onArm: (id: string, key: string | null) => void;
	onRetire: (id: string, key: string) => void;
}) {
	if (view.holders.length === 0) return null;
	return (
		<Panel id="held-task-checks" title={HOLDERS_TITLE}>
			<div className="flex min-w-0 flex-col gap-2" data-testid="held-holders">
				<p style={{ color: "var(--mfw-fg-muted)" }}>{HOLDERS_SAY}</p>
				{view.holders.map((holder) => (
					<section key={holder.id} className="min-w-0">
						<h3 className="min-w-0 [overflow-wrap:anywhere]">
							{holder.recurring ? "Recurring definition " : "Task "}
							<bdi>“{sanitizeData(holder.title, 200)}”</bdi>
						</h3>
						<HeldChecksView
							recurring={holder.recurring}
							checks={holder.checks}
							armed={armed?.id === holder.id ? armed.key : null}
							pending={pending}
							error={failed?.id === holder.id ? failed.sentence : null}
							onArm={(key) => onArm(holder.id, key)}
							onRetire={(key) => onRetire(holder.id, key)}
						/>
					</section>
				))}
				{view.more > 0 ? <p>{moreLine(view.more)}</p> : null}
			</div>
		</Panel>
	);
}

export function HeldChecksCard({ project }: { project: string }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [armed, setArmed] = useState<{ id: string; key: string } | null>(null);
	const held = useQuery(trpc.tasks.heldCheckHolders.queryOptions({ project }));
	const retire = useMutation(
		trpc.tasks.retireCheck.mutationOptions({
			// Said in place, in the host's words.
			meta: { toast: false },
			onSettled: () => {
				setArmed(null);
				void queryClient.invalidateQueries(trpc.tasks.pathFilter());
				void queryClient.invalidateQueries(trpc.inbox.list.queryFilter());
			},
		}),
	);
	if (!held.data) return null;
	return (
		<HeldChecksCardView
			view={held.data}
			armed={armed}
			pending={retire.isPending}
			failed={
				retire.error && retire.variables
					? { id: retire.variables.id, sentence: noteError(retire.error) }
					: null
			}
			onArm={(id, key) => setArmed(key === null ? null : { id, key })}
			onRetire={(id, key) => retire.mutate({ project, id, key })}
		/>
	);
}
