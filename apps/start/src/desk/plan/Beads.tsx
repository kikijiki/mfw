import type { PlanNode } from "@mfw/daemon/lead/types";
import { countNodes, countsLine } from "./planView";
import { NodeMark } from "./RouteSvg";

/**
 * The plan in one line of beads: one small mark per drawn node, in route
 * order, and the same thing in words beside it. The beads are decoration (the
 * words and the path list carry the meaning), so they are `aria-hidden`.
 */
export function Beads({
	nodes,
	order,
}: {
	nodes: readonly PlanNode[];
	/** Node ids in route order. */
	order: readonly string[];
}) {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const sorted = order.flatMap((id) => {
		const n = byId.get(id);
		return n ? [n] : [];
	});
	const line = countsLine(countNodes(nodes));
	return (
		<div className="dk-beads">
			<span className="dk-beads__row" aria-hidden="true">
				{sorted.slice(0, 40).map((n) => (
					<svg
						key={n.id}
						className="dk-bead"
						viewBox="-24 -24 48 48"
						width={14}
						height={14}
						data-state={n.state}
						focusable="false"
						aria-hidden="true"
					>
						<NodeMark node={n} />
					</svg>
				))}
			</span>
			{line ? <span className="dk-beads__line">{line}</span> : null}
		</div>
	);
}
