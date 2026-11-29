import { lastTried } from "@mfw/daemon/lead/run-phase";
import type { DeskPlan, PlanNode } from "@mfw/daemon/lead/types";
import type { RefObject } from "react";
import { DeskLink } from "../shell/DeskLink";
import { linkTo } from "../shell/scaffold-links";
import { Button } from "../ui/Button";
import { type Anchorable, Peek } from "../ui/Peek";
import { Framed, saidList, shownTitle } from "./data";
import { agentSaid, nodeSub, STATE_LOOK, waitingOn } from "./planView";

/**
 * What a peek says about a card, one plain sentence each, from the host's
 * records. Pure so it can be tested without a browser. Titles and agent labels
 * are data: they are returned as strings and rendered as text.
 */
export function peekLines(
	node: PlanNode,
	plan: Pick<DeskPlan, "nodes" | "edges">,
	now: number,
): string[] {
	const lines: string[] = [];
	switch (node.state) {
		case "live":
			lines.push(
				nodeSub(node, now) === "working"
					? "Working."
					: `${cap(nodeSub(node, now))}.`,
			);
			break;
		case "unfinished":
			lines.push(
				node.note.kind === "review_wait" && node.note.holder
					? `Its run is waiting to be reviewed: ${lastTried(node.note.holder)}.`
					: `${cap(nodeSub(node, now))}.`,
			);
			break;
		case "idle":
			lines.push(
				"The board has it as in progress, but the host knows of no run on it, so nothing is working on it.",
			);
			break;
		case "held":
			lines.push("This one needs you. There is a note for it on your desk.");
			break;
		case "failed":
			lines.push("The last run on it failed, and none is running now.");
			break;
		case "review":
			lines.push("It is in review.");
			break;
		case "blocked":
			lines.push("The board has it as blocked.");
			break;
		case "drafting":
			lines.push("It is still being drafted.");
			break;
		case "done":
			lines.push(`${cap(nodeSub(node, now))}.`);
			break;
		default:
			lines.push(`${cap(nodeSub(node, now))}.`);
	}
	if (node.owner) lines.push(`${agentSaid(node.owner)} is on it.`);
	if (node.state !== "done") {
		const w = waitingOn(plan, node.id);
		if (w.titles.length > 0)
			lines.push(
				`It waits on ${saidList(w.titles.slice(0, 4))}${w.titles.length > 4 ? ` and ${w.titles.length - 4} more` : ""}.`,
			);
		if (w.hidden > 0)
			lines.push(
				`${w.hidden === 1 ? "One more card it waits on is" : `${w.hidden} more cards it waits on are`} not drawn here.`,
			);
	}
	return lines;
}

const cap = (s: string) =>
	s === "" ? s : (s[0] as string).toUpperCase() + s.slice(1);

export interface NodePeekProps {
	plan: DeskPlan;
	node: PlanNode;
	anchor: RefObject<Anchorable>;
	project: string;
	now: number;
	navigate: (to: string) => void;
	onClose: () => void;
	/** Set the about-chip to this card. Absent until the conversation can take it. */
	onAsk?: ((node: PlanNode) => void) | undefined;
	/** Test seam: render in place instead of in a portal. */
	portal?: boolean;
	/** The plan's pane, which the peek stays inside. */
	boundary?: Element | null;
}

/**
 * The peek on a card: its name, its state in plain words, who is working on
 * it, why it waits and on what, and the ways in: the task, the agent's run,
 * the board. Links go through the desk's `linkTo`, so a screen that is not
 * rebuilt yet opens its temporary page in a scaffold build and says so
 * otherwise.
 */
export function NodePeek({
	plan,
	node,
	anchor,
	project,
	now,
	navigate,
	onClose,
	onAsk,
	portal = true,
	boundary,
}: NodePeekProps) {
	const lines = peekLines(node, plan, now);
	const run = node.owner?.runId ?? node.runIds[node.runIds.length - 1] ?? null;
	return (
		<Peek
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			anchor={anchor}
			portal={portal}
			boundary={boundary}
			title={shownTitle(node.title)}
			status={STATE_LOOK[node.state].word}
			closeLabel="Close"
			actions={
				<>
					{onAsk ? (
						<Button size="sm" onClick={() => onAsk(node)}>
							Ask about this
						</Button>
					) : null}
					<DeskLink
						className="dk-btn"
						data-variant="link"
						to={linkTo({ kind: "task", id: node.id }, project)}
						navigate={navigate}
					>
						More
					</DeskLink>
					{run ? (
						<DeskLink
							className="dk-btn"
							data-variant="link"
							to={linkTo({ kind: "run", id: run }, project)}
							navigate={navigate}
						>
							Watch the agent
						</DeskLink>
					) : null}
					<DeskLink
						className="dk-btn"
						data-variant="link"
						to={linkTo(
							{ kind: "board", search: { node: `task:${node.id}` } },
							project,
						)}
						navigate={navigate}
					>
						Open on the board
					</DeskLink>
				</>
			}
		>
			<Framed text={lines.join(" ")} />
		</Peek>
	);
}
