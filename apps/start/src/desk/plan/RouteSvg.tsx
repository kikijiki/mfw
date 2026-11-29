import type { DeskPlan, PlanNode } from "@mfw/daemon/lead/types";
import {
	type KeyboardEvent,
	type ReactNode,
	useId,
	useRef,
	useState,
} from "react";
import type { BeatEngine } from "../beats/engine";
import { useNodeBeat, useNodeLand } from "../beats/useDeskBeats";
import { Halo, harnessLetter, LandRing, Ripple, Sketch } from "../motion";
import { dataLabel } from "./data";
import type { RouteLayout } from "./layoutRoute";
import {
	agentStateOf,
	type FoldOpen,
	nodeLabel,
	nodeSentence,
	routeKey,
	routeOrder,
	STATE_LOOK,
} from "./planView";
import { taskRefOf, usePointing } from "./pointing";

/** More links than this and the ones not pointed at are drawn barely there: a hatch of them says nothing. */
export const DENSE_LINKS = 12;

export interface RouteSvgProps {
	plan: DeskPlan;
	layout: RouteLayout;
	/** Scale of the drawing: 1 is the layout's own units. */
	zoom: number;
	now: number;
	/** Which folds are open (their newest cards are drawn). */
	expanded: { done: FoldOpen; parked: FoldOpen };
	/** The node the arrow keys start from; the first in route order when null. */
	cursor: string | null;
	onCursor: (id: string) => void;
	/** The node whose peek is open. */
	selected: string | null;
	/** The owner pointed at a node: raise `n` to draw the circle. */
	point: { id: string; n: number } | null;
	/** Where ripples and landings come from: one real event each (`useDeskBeats`). Each node reads its own counter, so a beat repaints one node, not the plan. */
	engine: BeatEngine;
	onPick: (node: PlanNode, el: Element) => void;
	onEscape: () => void;
	onAsk?: (node: PlanNode) => void;
}

/** The radius of a node's mark. */
function radiusOf(n: PlanNode): number {
	if (n.kind === "group") return n.type === "epic" ? 17 : 13;
	if (n.kind === "fold") return 11;
	if (n.state === "live") return 14;
	if (n.state === "wait") return 8;
	return 10;
}

/**
 * The route, drawn: edges first, then one `<g>` per node. State is read from
 * the SHAPE of the mark and the words under it, never from colour alone; the
 * colour only helps. A working node wears the agent's face with its harness
 * letter; an `idle` card (marked in progress, nothing running) wears flat eyes
 * and says so in plain text. Motion is a ripple per real event, the warm halo
 * on a node that needs you, and the pointing circle: all `dk-mo`, all off under
 * reduced motion.
 *
 * Titles are DATA and are drawn as SVG text nodes: never HTML, never markdown.
 */
export function RouteSvg(props: RouteSvgProps) {
	const { plan, layout, zoom, now, expanded, cursor } = props;
	const refs = useRef(new Map<string, SVGGElement>());
	// A card's own links are drawn strong while it is pointed at, focused or open; the rest stay faint.
	const [hover, setHover] = useState<string | null>(null);
	const [focused, setFocused] = useState<string | null>(null);
	// A phrase in an answer that names a card lights it up here, and a card pointed at lights its phrases.
	const pointing = usePointing();
	const linked = (id: string, kind: string) =>
		kind === "card" && pointing.hovered === taskRefOf(id);
	const linkedId = plan.nodes.find((n) => linked(n.id, n.kind))?.id ?? null;
	const hot = hover ?? focused ?? linkedId ?? props.selected;
	// A label never prints outside its column, whatever the title is.
	const clip = `dk-pn-clip-${useId().replace(/[^a-z0-9]/gi, "")}`;
	const byId = new Map(plan.nodes.map((n) => [n.id, n]));
	const placed = new Map(layout.nodes.map((p) => [p.id, p]));
	const order = routeOrder(layout);
	const tabTarget = cursor && placed.has(cursor) ? cursor : (order[0] ?? null);

	const onKeyDown = (e: KeyboardEvent<SVGSVGElement>) => {
		const id = (e.target as Element)
			.closest("[data-id]")
			?.getAttribute("data-id");
		if (!id) return;
		const act = routeKey(layout, id, e.key, props.onAsk !== undefined);
		if (!act) return;
		const node = byId.get(id);
		if (act.kind === "close") return props.onEscape();
		e.preventDefault();
		if (act.kind === "move") {
			props.onCursor(act.to);
			refs.current.get(act.to)?.focus();
		} else if (act.kind === "pick" && node) {
			props.onPick(node, e.target as Element);
		} else if (act.kind === "ask" && node) {
			props.onAsk?.(node);
		}
	};

	return (
		// biome-ignore lint/a11y/useSemanticElements: an SVG has no fieldset; the group names the drawing and hosts its nodes
		<svg
			className="dk-route"
			viewBox={`0 0 ${layout.width} ${layout.height}`}
			width={Math.round(layout.width * zoom)}
			height={Math.round(layout.height * zoom)}
			data-zoom={zoom.toFixed(2)}
			data-dense={layout.edges.length > DENSE_LINKS ? "" : undefined}
			role="group"
			aria-label={`The plan, ${plan.nodes.length} ${plan.nodes.length === 1 ? "step" : "steps"}`}
			onKeyDown={onKeyDown}
		>
			<g className="dk-route__edges">
				{layout.edges.map((e) => {
					const a = placed.get(e.from);
					const b = placed.get(e.to);
					const from = byId.get(e.from);
					const to = byId.get(e.to);
					if (!a || !b) return null;
					const done = from?.state === "done" || from?.state === "goaldone";
					const active = from?.state === "live" && to?.state === "live";
					return (
						<path
							key={`${e.from}>${e.to}`}
							className="dk-route__edge"
							data-done={done ? "" : undefined}
							data-active={active ? "" : undefined}
							data-long={
								(placed.get(e.to)?.layer ?? 0) -
									(placed.get(e.from)?.layer ?? 0) >
								1
									? ""
									: undefined
							}
							data-hot={hot === e.from || hot === e.to ? "" : undefined}
							d={e.d}
						/>
					);
				})}
				{layout.selfLoops.map((id) => {
					const a = placed.get(id);
					return a ? (
						<path
							key={`self:${id}`}
							className="dk-route__edge"
							data-self=""
							d={`M${a.x + 6} ${a.y - 12} c14 -22, 34 -2, 16 12`}
						/>
					) : null;
				})}
			</g>
			<g className="dk-route__nodes">
				{plan.nodes.map((n) => {
					const p = placed.get(n.id);
					if (!p) return null;
					const open = n.fold ? expanded[n.fold.class] : false;
					const look = STATE_LOOK[n.state];
					return (
						// biome-ignore lint/a11y/useSemanticElements: an SVG node cannot be a <button>; role, name, key handling and focus are all given
						<g
							key={n.id}
							ref={(el) => {
								if (el) refs.current.set(n.id, el);
								else refs.current.delete(n.id);
							}}
							className="dk-pn dk-mo"
							data-id={n.id}
							data-kind={n.kind}
							data-state={n.state}
							data-shape={look.shape}
							data-cycle={p.cycle ? "" : undefined}
							data-selected={props.selected === n.id ? "" : undefined}
							data-linked={linked(n.id, n.kind) ? "" : undefined}
							role="button"
							tabIndex={tabTarget === n.id ? 0 : -1}
							aria-label={nodeSentence(n, plan, now, open)}
							aria-haspopup={n.kind === "card" ? "dialog" : undefined}
							style={{ transform: `translate(${p.x}px, ${p.y}px)` }}
							onFocus={() => {
								setFocused(n.id);
								props.onCursor(n.id);
								if (n.kind === "card") pointing.hover(taskRefOf(n.id));
							}}
							onBlur={() => {
								setFocused((f) => (f === n.id ? null : f));
								if (n.kind === "card") pointing.hover(null);
							}}
							onMouseEnter={() => {
								setHover(n.id);
								if (n.kind === "card") pointing.hover(taskRefOf(n.id));
							}}
							onMouseLeave={() => {
								setHover((h) => (h === n.id ? null : h));
								if (n.kind === "card") pointing.hover(null);
							}}
							onClick={(e) => props.onPick(n, e.currentTarget)}
						>
							<rect
								className="dk-pn__hit"
								x={-72}
								y={-26}
								width={144}
								height={p.bottom + 26}
							/>
							<NodeMark node={n} />
							{n.state === "held" ? <Halo r={radiusOf(n) + 4} /> : null}
							{n.state === "live" ? (
								<NodeRipple engine={props.engine} id={n.id} r={radiusOf(n)} />
							) : null}
							<NodeLand engine={props.engine} id={n.id} r={radiusOf(n) + 2} />
							<Sketch
								play={props.point?.id === n.id ? props.point.n : 0}
								radius={46}
								cy={20}
							/>
							<Label node={n} now={now} open={open} clip={clip} />
						</g>
					);
				})}
			</g>
		</svg>
	);
}

function Label({
	node,
	now,
	open,
	clip,
}: {
	node: PlanNode;
	now: number;
	open: FoldOpen;
	clip: string;
}) {
	const { title, sub, subY } = nodeLabel(node, now, open);
	return (
		<g className="dk-pn__label" clipPath={`url(#${clip})`}>
			{title.map((ln, i) => (
				<text
					// biome-ignore lint/suspicious/noArrayIndexKey: two fixed lines
					key={i}
					y={34 + i * 15}
				>
					{ln}
				</text>
			))}
			{sub.map((ln, i) => (
				<text
					className="dk-pn__sub"
					// biome-ignore lint/suspicious/noArrayIndexKey: two fixed lines
					key={i}
					y={subY + i * 14}
				>
					{ln}
				</text>
			))}
		</g>
	);
}

/** One node's ripple: re-renders only when THIS card's counter rises. */
function NodeRipple(p: { engine: BeatEngine; id: string; r: number }) {
	return <Ripple beat={useNodeBeat(p.engine, p.id)} r={p.r} />;
}

function NodeLand(p: { engine: BeatEngine; id: string; r: number }) {
	return <LandRing play={useNodeLand(p.engine, p.id)} r={p.r} />;
}

/** The mark: a distinct shape per state, so colour is never the only signal. */
export function NodeMark({ node }: { node: PlanNode }): ReactNode {
	const shape = STATE_LOOK[node.state].shape;
	const r = radiusOf(node);
	if (node.kind === "fold") {
		return (
			<g className="dk-pn__mark" data-fold={node.fold?.class}>
				{[
					[6, -5],
					[-6, -5],
					[0, 0],
				].map(([x, y]) => (
					<circle
						key={`${x}:${y}`}
						className="dk-pn__fdot"
						r={11}
						cx={x}
						cy={y}
					/>
				))}
			</g>
		);
	}
	const ring = node.kind === "group" ? progressRing(node, r) : null;
	return (
		<g className="dk-pn__mark" key={node.state}>
			<circle className="dk-pn__dot" r={r} />
			{ring}
			{shape === "face" ? <Eyes node={node} /> : null}
			{shape === "flat" ? <FlatEyes /> : null}
			{shape === "ring" ? <circle className="dk-pn__inner" r={3.5} /> : null}
			{shape === "glass" ? (
				<path className="dk-pn__glass" d="M-5 0 Q0 -5 5 0 Q0 5 -5 0Z" />
			) : null}
			{shape === "cross" ? (
				<>
					<path className="dk-pn__cross" d="M-3.5 -3.5L3.5 3.5" />
					<path className="dk-pn__cross" d="M3.5 -3.5L-3.5 3.5" />
				</>
			) : null}
			{shape === "bar" ? <path className="dk-pn__cross" d="M-5 0L5 0" /> : null}
			{shape === "half" ? (
				<path
					className="dk-pn__half"
					d={`M0 ${3 - r} A ${r - 3} ${r - 3} 0 0 1 0 ${r - 3} Z`}
				/>
			) : null}
			{shape === "solid" ? (
				<path className="dk-pn__tick" d="M-4 0.5 L-1 3.5 L4.5 -3" />
			) : null}
			{node.state === "live" && node.runIds.length > 1 ? (
				<g className="dk-pn__badge" transform={`translate(${r - 2} ${-r + 2})`}>
					<circle r={7.5} />
					<text y={3.6}>{node.runIds.length}</text>
				</g>
			) : null}
		</g>
	);
}

/** Eyes by what the host says the agent is doing; the harness letter rides on a tab. */
function Eyes({ node }: { node: PlanNode }) {
	const agent = agentStateOf(node.owner?.activity ?? null);
	const harness =
		dataLabel(node.owner?.model) || dataLabel(node.owner?.label) || "";
	return (
		<>
			{agent === "stuck" || agent === "finished" ? (
				<FlatEyes />
			) : (
				[-3.6, 3.6].map((x) => (
					<ellipse
						key={x}
						className="dk-pn__eye"
						cx={x}
						cy={-1}
						rx={1.5}
						ry={2.9}
					/>
				))
			)}
			{agent === "asks" ? <circle className="dk-pn__ask" r={18} /> : null}
			<g className="dk-pn__tab" transform="translate(10 10)">
				<rect x={-6.5} y={-6.5} width={13} height={13} rx={3.5} />
				<text y={3.6}>{harnessLetter(harness)}</text>
			</g>
		</>
	);
}

function FlatEyes() {
	return (
		<>
			<path className="dk-pn__flat" d="M-6 -1 h4.4" />
			<path className="dk-pn__flat" d="M1.6 -1 h4.4" />
		</>
	);
}

/** A group's ring: how much of it has landed. */
function progressRing(node: PlanNode, r: number): ReactNode {
	const total = Math.max(node.ring?.total ?? 0, 1);
	const done = node.ring?.counts.done ?? 0;
	const R = r + 6;
	const C = 2 * Math.PI * R;
	return (
		<>
			<circle className="dk-pn__ring" r={R} />
			<circle
				className="dk-pn__ringp"
				r={R}
				strokeDasharray={`${(done / total) * C} ${C}`}
			/>
		</>
	);
}
