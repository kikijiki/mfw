import { sanitizeData } from "@mfw/daemon/lead/quote-data";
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

/** What is listed where the project's existing cards run commands nobody has
 *  approved for the lead (`lead-commands.ts`). */
export const CARD_COMMANDS_TITLE = "Commands your existing cards run";
const CARD_COMMANDS_SAY =
	"If you say yes, your lead may put these exact commands, expecting these exit codes, on tasks without asking you. That is all it allows: it adds no required check and lets nothing land by itself. Read each one: mfw does not know who wrote the cards.";
export const CARD_COMMAND_CUT =
	"Too long to show whole. A yes does not cover it: the lead asks when it uses it.";
/** Said outside a cut command's frame, so no part of it reads as the command. */
export const cutLine = (more: number): string =>
	`${more} more character${more === 1 ? " is" : "s are"} not shown.`;
export const ACCEPT_WITH_COMMANDS =
	"Accept these checks, and let the lead reuse these commands";
export const ACCEPT_CHECKS_ONLY = "Accept the checks only";
export const COMMANDS_ONLY_YES = "Let the lead reuse these commands";
export const COMMANDS_ONLY_NO = "No, let it ask me";

const title = (view: ProjectChecks): string =>
	view.state === "changed"
		? PROJECT_CHANGED
		: view.state === "never"
			? PROJECT_NEVER
			: PROJECT_WAITING;

/** How many merges the owner's one answer releases. */
export const waitingLine = (n: number): string =>
	`${n} merge${n === 1 ? " waits" : "s wait"} for this one answer.`;

type CardCommandView = ProjectChecks["cardCommands"][number];

/** The cards a command is on, named as data; nothing once they are gone. */
function OnCards({ command }: { command: CardCommandView }) {
	if (command.cards.length === 0) return null;
	return (
		// A long title with no space in it must not widen the page.
		<p
			className="min-w-0 [overflow-wrap:anywhere]"
			style={{ color: "var(--mfw-fg-muted)" }}
		>
			On{" "}
			{command.cards.map((card, i) => (
				<span key={card.id}>
					{i > 0 ? ", " : ""}
					<bdi>“{sanitizeData(card.title, 120)}”</bdi>
				</span>
			))}
			{command.moreCards > 0 ? ` and ${command.moreCards} more` : ""}
		</p>
	);
}

function CardCommands({
	commands,
	heading,
}: {
	commands: CardCommandView[];
	/** False where the panel's own title already says what these are. */
	heading: boolean;
}) {
	return (
		<section
			className="flex min-w-0 flex-col gap-2"
			data-testid="card-commands"
		>
			{heading ? <h3>{CARD_COMMANDS_TITLE}</h3> : null}
			<p>{CARD_COMMANDS_SAY}</p>
			<ul className="flex min-w-0 flex-col gap-2">
				{commands.map((command, i) => (
					// The list is read whole and never reordered.
					// biome-ignore lint/suspicious/noArrayIndexKey: two cut ones may read alike
					<li key={i} className="min-w-0" data-testid="card-command">
						<Lines
							lines={[
								{ kind: "run", value: command.value, exit: command.exit },
							]}
						/>
						{command.whole ? null : (
							<p>
								{cutLine(command.more)} {CARD_COMMAND_CUT}
							</p>
						)}
						<OnCards command={command} />
					</li>
				))}
			</ul>
		</section>
	);
}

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
	/** The name of the listed card commands the owner says yes to, or null. */
	onAccept: (approveCommands: string | null) => void;
}) {
	const offered = view.cardCommands.length > 0;
	const settled = view.state === "accepted" && view.waiting === 0;
	if (settled && !offered) return null;
	/** What a yes to the list shown here names. */
	const yes = view.commandsDigest;
	const buttons: { label: string; approve: string | null; testId: string }[] =
		view.state === "accepted"
			? offered
				? [
						{
							label: COMMANDS_ONLY_YES,
							approve: yes,
							testId: "accept-project-checks",
						},
						{
							label: COMMANDS_ONLY_NO,
							approve: null,
							testId: "decline-card-commands",
						},
					]
				: []
			: offered
				? [
						{
							label: ACCEPT_WITH_COMMANDS,
							approve: yes,
							testId: "accept-project-checks",
						},
						{
							label: ACCEPT_CHECKS_ONLY,
							approve: null,
							testId: "decline-card-commands",
						},
					]
				: [
						{
							label: ACCEPT_LABEL,
							approve: null,
							testId: "accept-project-checks",
						},
					];
	return (
		<Panel
			id="project-checks"
			title={settled ? CARD_COMMANDS_TITLE : title(view)}
		>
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
				{view.state === "changed" && !view.prefixChanged ? (
					<p>{KEEPS_RUNNING}</p>
				) : null}
				{view.state === "accepted" && view.waiting > 0 ? (
					<p>{NO_ACCEPTED_CHECK}</p>
				) : null}
				{offered ? (
					<CardCommands commands={view.cardCommands} heading={!settled} />
				) : null}
				{buttons.length > 0 ? (
					<div className="flex min-w-0 flex-wrap gap-2">
						{buttons.map((button, i) => (
							<Button
								key={button.testId}
								size="sm"
								variant={i === 0 ? "default" : "outline"}
								// The shared button never shrinks: this one has a long label.
								className="h-auto min-h-9 max-w-full shrink whitespace-normal py-1"
								data-testid={button.testId}
								disabled={pending}
								onClick={() => onAccept(button.approve)}
							>
								{pending && i === 0 ? "Accepting…" : button.label}
							</Button>
						))}
					</div>
				) : null}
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
			onAccept={(approveCommands) =>
				accept.mutate({ project, hash, approveCommands })
			}
		/>
	);
}
