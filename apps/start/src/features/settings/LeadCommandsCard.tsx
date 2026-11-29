import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "~/components/ui/button";
import { Panel } from "../../components/Page";
import { noteError } from "../../desk/lead/deskError";
import type { RouterOutputs } from "../../lib/trpc";
import { useTRPC } from "../../lib/trpc";
import { Lines } from "../review/CheckPlanPanel";

/**
 * The commands the owner let the lead use again without asking, each shown
 * whole in the review screen's own frame, with the one action that takes it
 * back. Drawn only while there is one.
 */

type LeadCommands = RouterOutputs["settings"]["leadCommands"];

export const LEAD_COMMANDS_TITLE = "Commands your lead may reuse";
const LEAD_COMMANDS_SAY =
	"You approved each of these. The lead may put exactly these, expecting the exit code shown, on tasks without asking you again. It adds no required check and lets nothing land by itself.";
export const WITHDRAW_LABEL = "Take it back";
const FROM_WHERE: Record<LeadCommands[number]["via"], string> = {
	card: "You approved it on a note.",
	upgrade: "You approved it with this project’s checks.",
};

export function LeadCommandsView({
	commands,
	pending,
	failed,
	onWithdraw,
}: {
	commands: LeadCommands;
	pending: boolean;
	/** The command a refusal is about, and what the host says of it. */
	failed: { id: string; sentence: string } | null;
	onWithdraw: (id: string) => void;
}) {
	if (commands.length === 0) return null;
	return (
		<Panel id="lead-commands" title={LEAD_COMMANDS_TITLE}>
			<div className="flex min-w-0 flex-col gap-2" data-testid="lead-commands">
				<p style={{ color: "var(--mfw-fg-muted)" }}>{LEAD_COMMANDS_SAY}</p>
				<ul className="flex min-w-0 flex-col gap-3">
					{commands.map((command) => (
						<li key={command.id} className="flex min-w-0 flex-col gap-1">
							<Lines
								lines={[
									{ kind: "run", value: command.value, exit: command.exit },
								]}
							/>
							<div className="flex min-w-0 flex-wrap items-center gap-2">
								<span style={{ color: "var(--mfw-fg-muted)" }}>
									{FROM_WHERE[command.via]}
								</span>
								<Button
									size="sm"
									variant="outline"
									data-testid="withdraw-lead-command"
									disabled={pending}
									onClick={() => onWithdraw(command.id)}
								>
									{WITHDRAW_LABEL}
								</Button>
							</div>
							{failed?.id === command.id ? (
								<p role="alert" style={{ color: "var(--mfw-critical)" }}>
									{failed.sentence}
								</p>
							) : null}
						</li>
					))}
				</ul>
			</div>
		</Panel>
	);
}

export function LeadCommandsCard({ project }: { project: string }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const commands = useQuery(
		trpc.settings.leadCommands.queryOptions({ project }),
	);
	const withdraw = useMutation(
		trpc.settings.withdrawLeadCommand.mutationOptions({
			// Said in place, in the host's words.
			meta: { toast: false },
			onSettled: () => {
				void queryClient.invalidateQueries(
					trpc.settings.leadCommands.queryFilter({ project }),
				);
			},
		}),
	);
	if (!commands.data) return null;
	return (
		<LeadCommandsView
			commands={commands.data}
			pending={withdraw.isPending}
			failed={
				withdraw.error && withdraw.variables
					? { id: withdraw.variables.id, sentence: noteError(withdraw.error) }
					: null
			}
			onWithdraw={(id) => withdraw.mutate({ project, id })}
		/>
	);
}
