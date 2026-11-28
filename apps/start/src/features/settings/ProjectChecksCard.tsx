import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "~/components/ui/button";
import { Panel } from "../../components/Page";
import { noteError } from "../../desk/lead/deskError";
import { shown } from "../../lib/shownData";
import type { RouterOutputs } from "../../lib/trpc";
import { useTRPC } from "../../lib/trpc";
import { ChangedBy, Lines } from "../review/CheckPlanPanel";

/**
 * The one place the owner accepts a project's checks. It covers EVERY task of
 * the project, so it says so, shows the accepted checks beside the saved ones
 * and who changed them, and nothing else does it for them. Drawn only while
 * something waits.
 */

export type ProjectChecks = RouterOutputs["settings"]["projectChecks"];

export const PROJECT_CHANGED = "Project checks changed";
export const PROJECT_NEVER = "You have not accepted this project’s checks";
export const PROJECT_WAITING = "Merges wait on this project’s checks";
export const PROJECT_SCOPE = "This affects every task in this project.";
export const KEEPS_RUNNING =
	"Until you accept the new ones, mfw runs the ones you accepted beside them.";
export const ACCEPT_LABEL = "Accept these checks for every task";
export const NO_ACCEPTED_CHECK =
	"No check you accepted would run on some of this work. Add a check in the required checks below.";

const title = (view: ProjectChecks): string =>
	view.state === "changed"
		? PROJECT_CHANGED
		: view.state === "never"
			? PROJECT_NEVER
			: PROJECT_WAITING;

/** How many merges the owner's one answer releases. */
export const waitingLine = (n: number): string =>
	`${n} merge${n === 1 ? " waits" : "s wait"} for this one answer.`;

export function ProjectChecksView({
	project,
	view,
	pending,
	error,
	onAccept,
}: {
	project: string;
	view: ProjectChecks;
	pending: boolean;
	error: string | null;
	onAccept: () => void;
}) {
	if (view.state === "accepted" && view.waiting === 0) return null;
	return (
		<Panel id="project-checks" title={title(view)}>
			<div className="flex min-w-0 flex-col gap-2" data-testid="project-checks">
				<p>
					{PROJECT_SCOPE} Project: <bdi>“{shown(project)}”</bdi>
				</p>
				{view.waiting > 0 ? <p>{waitingLine(view.waiting)}</p> : null}
				<div className="flex min-w-0 flex-col gap-3 md:flex-row">
					<div className="min-w-0 flex-1" data-testid="project-checks-now">
						<h3 className="mb-1">Saved now</h3>
						<Lines lines={view.now} />
					</div>
					{view.was ? (
						<div className="min-w-0 flex-1" data-testid="project-checks-was">
							<h3 className="mb-1">You last accepted</h3>
							<Lines lines={view.was} />
						</div>
					) : null}
				</div>
				{view.changes.length > 0 ? (
					<ul style={{ color: "var(--mfw-fg-muted)" }}>
						{view.changes.map((change, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: an append-only list
							<li key={i}>
								<ChangedBy change={change} />
							</li>
						))}
					</ul>
				) : null}
				{view.state === "changed" ? <p>{KEEPS_RUNNING}</p> : null}
				{view.state === "accepted" ? (
					<p>{NO_ACCEPTED_CHECK}</p>
				) : (
					<div>
						<Button
							size="sm"
							className="h-auto min-h-9 whitespace-normal"
							data-testid="accept-project-checks"
							disabled={pending}
							onClick={onAccept}
						>
							{pending ? "Accepting…" : ACCEPT_LABEL}
						</Button>
					</div>
				)}
				{error ? (
					<p role="alert" style={{ color: "var(--mfw-critical)" }}>
						{error}
					</p>
				) : null}
			</div>
		</Panel>
	);
}

export function ProjectChecksCard({ project }: { project: string }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const checks = useQuery(
		trpc.settings.projectChecks.queryOptions({ project }),
	);
	const accept = useMutation(
		trpc.settings.acceptProjectChecks.mutationOptions({
			// Said in place, in the host's words.
			meta: { toast: false },
			onSettled: () => {
				void queryClient.invalidateQueries(
					trpc.settings.projectChecks.queryFilter({ project }),
				);
				void queryClient.invalidateQueries(trpc.inbox.list.queryFilter());
			},
		}),
	);
	if (!checks.data) return null;
	const hash = checks.data.hash;
	return (
		<ProjectChecksView
			project={project}
			view={checks.data}
			pending={accept.isPending}
			error={accept.error ? noteError(accept.error) : null}
			onAccept={() => accept.mutate({ project, hash })}
		/>
	);
}
