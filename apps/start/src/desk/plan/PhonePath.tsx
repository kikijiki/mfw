import type { DeskPlan, PlanNode } from "@mfw/daemon/lead/types";
import { cx } from "../ui/cx";
import { drawnName, type FoldOpen, nodeSentence, nodeSub } from "./planView";
import { NodeMark } from "./RouteSvg";

/**
 * The plan as a path list, in route order: a prerequisite always before what
 * depends on it. Two uses, one component:
 *
 * - On a phone it is THE plan: a vertical path whose rows open the peek.
 * - Beside the drawing it is the screen-reader list: visually hidden, plain
 *   text items (no second tab stop), each one a whole sentence ("Retry queue.
 *   Working, 38m. Depends on Delivery worker.").
 */
export function PhonePath({
	plan,
	order,
	now,
	visible,
	expanded,
	onPick,
	label,
	tray = false,
}: {
	plan: DeskPlan;
	order: readonly string[];
	now: number;
	/** Drawn on the page (phone) or only for assistive tech. */
	visible: boolean;
	expanded: { done: FoldOpen; parked: FoldOpen };
	onPick?: (node: PlanNode, el: Element) => void;
	/** What the list is called (host words); the default is the whole plan. */
	label?: string;
	/** Drawn under the route as a compact tray (the epics lens's loose cards), not as the phone's path. */
	tray?: boolean;
}) {
	const byId = new Map(plan.nodes.map((n) => [n.id, n]));
	const nodes = order.flatMap((id) => {
		const n = byId.get(id);
		return n ? [n] : [];
	});
	const open = (n: PlanNode) => (n.fold ? expanded[n.fold.class] : false);
	return (
		<ol
			className={cx(visible ? "dk-path" : "dk-sr", tray && "dk-path--tray")}
			aria-label={
				label ??
				`The plan in order, ${nodes.length} ${nodes.length === 1 ? "step" : "steps"}`
			}
		>
			{nodes.map((n) =>
				visible ? (
					<li
						key={n.id}
						className="dk-path__item"
						data-state={n.state}
						data-kind={n.kind}
					>
						<button
							type="button"
							className="dk-path__row"
							aria-label={nodeSentence(n, plan, now, open(n))}
							onClick={(e) => onPick?.(n, e.currentTarget)}
						>
							<svg
								className="dk-path__mark"
								viewBox="-24 -24 48 48"
								width={30}
								height={30}
								aria-hidden="true"
								focusable="false"
								data-state={n.state}
							>
								<NodeMark node={n} />
							</svg>
							<span className="dk-path__text" aria-hidden="true">
								<b>{drawnName(n, open(n))}</b>
								<small>
									{n.kind === "card" ? `${n.id} · ` : ""}
									{nodeSub(n, now, open(n))}
								</small>
							</span>
						</button>
					</li>
				) : (
					<li key={n.id}>{nodeSentence(n, plan, now, open(n))}</li>
				),
			)}
		</ol>
	);
}
