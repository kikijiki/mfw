import { runPhase } from "@mfw/daemon/lead/run-phase";
import type { DeskPlan, PlanNode } from "@mfw/daemon/lead/types";
import {
	keepPreviousData,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	type RefObject,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { taskIdOf } from "../../lib/nodeRef";
import { useTRPC } from "../../lib/trpc";
import { useDeskBeats } from "../beats/useDeskBeats";
import { glanceInput } from "../lead/glanceInput";
import { holdWhileResizing } from "../shell/resizing";
import { ScreenHeadSlot } from "../shell/ScreenHead";
import { linkTo } from "../shell/scaffold-links";
import type { Screen } from "../shell/screen";
import { goToTalk, useDeskLayout } from "../shell/useDeskLayout";
import { Button, IconButton } from "../ui/Button";
import { CardTitle } from "../ui/CardTitle";
import { useNow } from "../ui/clock";
import { cx } from "../ui/cx";
import { Segmented } from "../ui/Form";
import type { Anchorable } from "../ui/Peek";
import { Empty, ErrorLine, Loading } from "../ui/States";
import { Beads } from "./Beads";
import { dataTitle, shownTitle } from "./data";
import {
	LAYOUT_DEFAULTS,
	layoutRoute,
	layoutToFit,
	type RouteLayout,
} from "./layoutRoute";
import { NodePeek } from "./NodePeek";
import { NowRow } from "./NowRow";
import { PhonePath } from "./PhonePath";
import { type FoundCard, isOpenStatus, PlanFind } from "./PlanFind";
import { screenOfView, viewOfScreen } from "./planUrl";
import {
	FOLD_PAGE,
	type FoldOpen,
	groupAgents,
	layoutRank,
	nodeLabel,
	pageFolds,
	planFoot,
	type RunLite,
	routeOrder,
	splitLoose,
} from "./planView";
import { FOCUS_TTL_MS, usePointing } from "./pointing";
import { DENSE_LINKS, RouteSvg } from "./RouteSvg";

// ---------------------------------------------------------------------------
// what the screen is looking at
// ---------------------------------------------------------------------------

export interface PlanViewState {
	/** `around` is the card you pointed at and what is near it; it replaces the lens until you go back. */
	lens: "now" | "epics" | "around";
	/** `epics`: the epic or group opened. */
	focus: string | null;
	around: string | null;
	/** A fold that is open: its newest cards are drawn. */
	expand: "done" | "parked" | null;
}

export const NOW_VIEW: PlanViewState = {
	lens: "now",
	focus: null,
	around: null,
	expand: null,
};

/** The `lead.plan` input for a view. One place, so the screen and its tests ask the same question. */
export function planInput(project: string, v: PlanViewState) {
	return {
		project,
		lens: v.lens === "epics" ? ("epics" as const) : ("now" as const),
		limit: 40,
		...(v.lens === "around" && v.around ? { around: v.around } : {}),
		...(v.lens === "epics" && v.focus ? { focus: v.focus } : {}),
		...(v.lens !== "around" && v.expand ? { expand: v.expand } : {}),
	};
}

const LENS_OPTIONS = [
	{ value: "now", label: "What matters now" },
	{ value: "epics", label: "Epics" },
] as const;

const ZOOM_MIN = 0.3;
const ZOOM_MAX = 1.6;
const ZOOM_STEP = 0.15;
const clamp = (n: number, lo: number, hi: number) =>
	Math.min(hi, Math.max(lo, n));

/**
 * The size of an element's box, measured after mount (null before, and always
 * null on the server). While the desk's divider is dragged it holds still and
 * reads once at the end: the route is laid out again once, not every frame.
 */
function useBox(
	ref: RefObject<HTMLElement | null>,
): { w: number; h: number } | null {
	const [box, setBox] = useState<{ w: number; h: number } | null>(null);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const read = () =>
			setBox((b) =>
				b && b.w === el.clientWidth && b.h === el.clientHeight
					? b
					: { w: el.clientWidth, h: el.clientHeight },
			);
		const hold = holdWhileResizing(read);
		hold.measure();
		if (typeof ResizeObserver === "undefined") return hold.stop;
		const ro = new ResizeObserver(hold.measure);
		ro.observe(el);
		return () => {
			ro.disconnect();
			hold.stop();
		};
	}, [ref]);
	return box;
}

type Box = { w: number; h: number } | null;

/** Labels are never drawn smaller than this unless the owner asks to see it all. */
const READABLE = 0.85;
/** Room above the epics' drawing: its marks need less than a route of cards. */
const EPICS_PAD_Y = 12;
/** Few finished cards are drawn on the route as beads; many are one counted node. */
const BEADS_MAX = 6;

/**
 * The route of a plan. Columns are dependency depth, left to right. A column
 * as tall as the pane wraps beside itself (so ten parallel cards are a block,
 * not a tower), and a route narrower than the pane is spread to fill its width.
 */
function layoutOf(
	plan: DeskPlan,
	now: number,
	fold: { done: FoldOpen; parked: FoldOpen },
	box: Box,
): RouteLayout {
	const nodes = plan.nodes.map((n) => ({
		id: n.id,
		rank: layoutRank(n),
		bottom: nodeLabel(n, now, n.fold ? fold[n.fold.class] : false).bottom,
	}));
	const maxRows =
		box && box.h > 0 ? clamp(Math.floor((box.h - 60) / 100), 4, 8) : 5;
	// The epics are few, large nodes over a tray: their drawing is made to fit the pane (at the smallest readable zoom if it must), with less room above it, so no ring is cut. The route of cards may be taller, scrolls, and fades at the edge with more.
	const epics = plan.lens === "epics" && box !== null && box.h > 0;
	const options = {
		maxRows,
		padY: epics ? EPICS_PAD_Y : LAYOUT_DEFAULTS.padY,
	};
	let used = maxRows;
	let natural: RouteLayout;
	if (epics && box) {
		natural = layoutToFit(nodes, plan.edges, options, {
			width: box.w / READABLE,
			height: box.h / READABLE,
		});
		used = natural.rows;
	} else natural = layoutRoute(nodes, plan.edges, options);
	if (box && natural.cols > 1 && box.w > natural.width)
		return layoutRoute(nodes, plan.edges, {
			...options,
			maxRows: used,
			colWidth: Math.min(
				300,
				(box.w - 2 * LAYOUT_DEFAULTS.padX) / (natural.cols - 1),
			),
		});
	return natural;
}

/** The scale the plan opens at: full size, down to the smallest a label stays readable at when the route is wider than the pane (or, with `tall`, taller). */
function autoZoom(box: Box, layout: RouteLayout | null, tall: boolean): number {
	if (!box || !layout || layout.width <= 0 || box.w === 0) return 1;
	const wide = box.w / layout.width;
	const high =
		tall && box.h > 0 && layout.height > 0 ? box.h / layout.height : 1;
	return clamp(Math.min(wide, high), READABLE, 1);
}

/** "Fit all": the whole route in the pane, however small that makes it. */
function fitAll(box: Box, layout: RouteLayout | null): number {
	if (!box || !layout || layout.width <= 0 || box.h === 0) return 1;
	return clamp(
		Math.min(box.w / layout.width, box.h / layout.height),
		ZOOM_MIN,
		1,
	);
}

// ---------------------------------------------------------------------------
// the screen
// ---------------------------------------------------------------------------

export interface PlanScreenProps {
	project: string;
	navigate: (to: string) => void;
	/**
	 * The screen the URL says. The view (lens, epic opened, card pointed at, open
	 * fold) is read from it and every move navigates, so Back and Forward move
	 * inside the plan. Without it (a test) the view is local state.
	 */
	screen?: Extract<Screen, { kind: "plan" }>;
	/** Where a screen-less plan starts; it opens on what matters now. */
	initialView?: PlanViewState;
}

/**
 * The plan: the lead's screen when the owner looks at it. Reads `lead.plan`
 * (cut on the server, so a board of 1,300 cards never reaches the page),
 * draws it as a route, and keeps three lenses over the same data: what matters
 * now, the epics (open one to drill in; the breadcrumb comes back), and the
 * card you searched for with what is near it.
 *
 * Everything on it is read from host records through `lead.plan`,
 * `runs.active` and `lead.glance`; no status word is written here. Live
 * events ripple the node they belong to, at most once per node per 800 ms, and
 * make the plan read again.
 */
export function PlanScreen({
	project,
	navigate,
	screen,
	initialView = NOW_VIEW,
}: PlanScreenProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const layoutState = useDeskLayout();
	const clock = useNow();
	const { ask, sketch, focus, report } = usePointing();

	const [localView, setLocalView] = useState<PlanViewState>(initialView);
	const view = screen ? viewOfScreen(screen) : localView;
	const viewRef = useRef(view);
	viewRef.current = view;
	const routed = screen !== undefined;
	// A move to where it already is adds nothing to the history.
	const setView = useCallback(
		(v: PlanViewState) => {
			if (JSON.stringify(v) === JSON.stringify(viewRef.current)) return;
			if (routed) navigate(linkTo(screenOfView(v), project));
			else setLocalView(v);
		},
		[routed, navigate, project],
	);
	const [zoom, setZoom] = useState<number | null>(null);
	const [peekId, setPeekId] = useState<string | null>(null);
	const [cursor, setCursor] = useState<string | null>(null);
	const [point, setPoint] = useState<{ id: string; n: number } | null>(null);
	const [pending, setPending] = useState<string | null>(null);
	const anchor = useRef<Anchorable>({
		getBoundingClientRect: () => new DOMRect(),
	});
	const canvas = useRef<HTMLDivElement>(null);

	// The default lens is also what the agents' groups and the "waiting" count read, whichever lens is on screen.
	const nowQuery = useQuery(
		trpc.lead.plan.queryOptions(planInput(project, NOW_VIEW)),
	);
	// A few finished cards are drawn on the route as beads (the host sends them when asked); many stay one counted node.
	const finished = nowQuery.data?.folded.done ?? 0;
	const beads =
		view.lens === "now" &&
		view.expand === null &&
		finished > 0 &&
		finished <= BEADS_MAX;
	const input = planInput(project, beads ? { ...view, expand: "done" } : view);
	const planQuery = useQuery({
		...trpc.lead.plan.queryOptions(input),
		placeholderData: keepPreviousData,
	});
	const active = useQuery(trpc.runs.active.queryOptions());
	const glance = useQuery(trpc.lead.glance.queryOptions(glanceInput(project)));

	// An open fold is drawn a page at a time; the host sends up to forty of its cards and the screen draws the first 24, then 24 more.
	const openFold = view.lens !== "around" ? view.expand : null;
	const [foldShown, setFoldShown] = useState(FOLD_PAGE);
	// biome-ignore lint/correctness/useExhaustiveDependencies: opening or closing a fold starts it from its first page
	useEffect(() => setFoldShown(FOLD_PAGE), [openFold]);
	const paged = useMemo(
		() =>
			planQuery.data ? pageFolds(planQuery.data, openFold, foldShown) : null,
		[planQuery.data, openFold, foldShown],
	);
	const fullPlan = paged?.plan;
	// Loose cards and folds are a tray under the epics, not nodes among them.
	const split = useMemo(
		() => splitLoose(fullPlan, layoutState.phone),
		[fullPlan, layoutState.phone],
	);
	const plan = split.drawn;
	const moreOfFold = useRef(false);
	moreOfFold.current = paged?.more ?? false;
	// The first render, on the server and again when hydrating, reads "now" as the moment the plan was read, so the two agree; the clock takes over after mount.
	const [mounted, setMounted] = useState(false);
	useEffect(() => setMounted(true), []);
	const now = mounted ? clock : (plan?.asOf ?? clock);

	// --- live: ripples, the activity strip, landing, and reading the plan again ---
	// One listener on the single live channel (see `useDeskBeats`); a beat repaints the one node or row it is for, not this screen.
	const { engine } = useDeskBeats(project, {
		refetch: () =>
			void queryClient.invalidateQueries(trpc.lead.plan.pathFilter()),
	});

	// --- the layout of what is on screen ---
	const foldState = (cls: "done" | "parked"): FoldOpen =>
		openFold === cls ? (paged?.more ? "more" : true) : false;
	const box = useBox(canvas);
	const minute = Math.floor(now / 60_000);
	const foldNow = {
		done: foldState("done"),
		parked: foldState("parked"),
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: the labels only change length by the minute
	const layout = useMemo(
		() => (plan ? layoutOf(plan, now, foldNow, box) : null),
		[plan, minute, foldNow.done, foldNow.parked, box?.w, box?.h],
	);
	const order = useMemo(() => (layout ? routeOrder(layout) : []), [layout]);
	const scale = zoom ?? autoZoom(box, layout, plan?.lens === "epics");

	// A drawing taller than its box scrolls inside it; say so with a fade at the edge that has more.
	const [more, setMore] = useState(false);
	const readMore = useCallback(() => {
		const el = canvas.current;
		if (!el) return;
		setMore(
			el.scrollHeight > el.clientHeight + 4 &&
				el.scrollTop + el.clientHeight < el.scrollHeight - 4,
		);
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the drawing's size changing is the trigger
	useEffect(readMore, [readMore, layout, scale, box?.h]);

	const expanded = foldNow;

	// --- moves ---
	const toLens = (lens: "now" | "epics") => {
		setPeekId(null);
		if (view.lens !== lens) setView({ ...NOW_VIEW, lens });
	};
	const openGroup = useCallback(
		(id: string) => {
			setPeekId(null);
			setView({ lens: "epics", focus: id, around: null, expand: null });
		},
		[setView],
	);
	const toggleFold = useCallback(
		(cls: "done" | "parked") =>
			setView({
				...viewRef.current,
				expand: viewRef.current.expand === cls ? null : cls,
			}),
		[setView],
	);

	const pick = useCallback(
		(node: PlanNode, el: Element) => {
			if (node.kind === "fold" && node.fold) {
				// An open fold with cards left to draw shows the next page; otherwise it opens or closes.
				if (viewRef.current.expand === node.fold.class && moreOfFold.current)
					return setFoldShown((n) => n + FOLD_PAGE);
				return toggleFold(node.fold.class);
			}
			if (node.kind === "group") return openGroup(node.id);
			anchor.current = {
				getBoundingClientRect: () => el.getBoundingClientRect(),
			};
			setCursor(node.id);
			setPeekId((cur) => (cur === node.id ? null : node.id));
		},
		[openGroup, toggleFold],
	);

	const closePeek = () => {
		const id = peekId;
		setPeekId(null);
		if (id)
			requestAnimationFrame(() =>
				canvas.current
					?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)
					?.focus(),
			);
	};

	// --- search and point ---
	const locate = (hit: FoundCard) => {
		setPending(hit.id);
		setPeekId(null);
		if (isOpenStatus(hit.status)) setView(NOW_VIEW);
		else setView({ lens: "around", focus: null, around: hit.id, expand: null });
	};
	useEffect(() => {
		if (!pending || !plan || planQuery.isPlaceholderData) return;
		if (fullPlan?.nodes.some((n) => n.id === pending)) {
			const id = pending;
			setPending(null);
			setCursor(id);
			setPoint((p) => ({ id, n: (p?.n ?? 0) + 1 }));
			requestAnimationFrame(() => {
				const el = canvas.current?.querySelector<HTMLElement>(
					`[data-id="${CSS.escape(id)}"]`,
				);
				el?.scrollIntoView?.({ block: "center", inline: "center" });
			});
		} else if (view.lens !== "around") {
			// Not drawn in this lens (cut, or finished): show it with what is near it.
			setView({ lens: "around", focus: null, around: pending, expand: null });
		} else setPending(null);
	}, [
		pending,
		plan,
		fullPlan,
		planQuery.isPlaceholderData,
		view.lens,
		setView,
	]);

	// --- the talk: what the plan draws, circles from answers, phrases opened ---
	// The screen-turn rule reads what is drawn and whether a peek is open; nothing here moves the plan.
	const drawnIds = useMemo(
		() =>
			fullPlan
				? new Set(
						fullPlan.nodes
							.filter((n) => n.kind === "card" || n.kind === "group")
							.map((n) => n.id),
					)
				: null,
		[fullPlan],
	);
	const peeking = peekId !== null;
	useEffect(() => {
		report({ drawn: drawnIds, peek: peeking });
	}, [report, drawnIds, peeking]);
	useEffect(() => () => report({ drawn: null, peek: false }), [report]);

	// The lead's answer cites a card, or the owner opened a phrase: draw the circle once it is drawn here.
	const sketchN = useRef(0);
	useEffect(() => {
		if (!sketch || sketch.n === sketchN.current) return;
		const id = taskIdOf(sketch.ref);
		if (id === null || !drawnIds?.has(id)) return;
		sketchN.current = sketch.n;
		setPoint((p) => ({ id, n: (p?.n ?? 0) + 1 }));
	}, [sketch, drawnIds]);

	// An opened phrase naming a card shows its peek. Until the card is drawn it waits, but not for long.
	const focusN = useRef(0);
	useEffect(() => {
		if (!focus || focus.n === focusN.current) return;
		if (Date.now() - focus.at > FOCUS_TTL_MS) return;
		const id = taskIdOf(focus.ref);
		if (id === null || !drawnIds?.has(id) || planQuery.isPlaceholderData)
			return;
		focusN.current = focus.n;
		const el = canvas.current?.querySelector<HTMLElement>(
			`[data-id="${CSS.escape(id)}"]`,
		);
		if (el) {
			anchor.current = {
				getBoundingClientRect: () => el.getBoundingClientRect(),
			};
			el.scrollIntoView?.({ block: "center", inline: "center" });
		}
		setCursor(id);
		setPeekId(id);
	}, [focus, drawnIds, planQuery.isPlaceholderData]);

	// --- the agents at work ---
	const openRuns: RunLite[] = useMemo(
		() =>
			(active.data ?? [])
				.filter((r) => r.project === project && r.kind !== "brain")
				.map((r) => ({
					runId: r.runId,
					state: r.state,
					reviewWaitsOn: r.reviewWaitsOn,
					landingStuck: r.landingStuck,
					taskId: r.taskId,
					taskTitle: r.taskTitle,
					label: r.label ?? "",
					model: r.model ?? "",
					activity: r.activity,
					startedAt: r.startedAt,
					liveCostUsd: r.liveCostUsd,
				}))
				.sort((a, b) => a.startedAt - b.startedAt),
		[active.data, project],
	);
	// Only a running run has an agent at work; the rest are listed as what they are.
	const [runs, others] = useMemo(() => {
		const atWork = (r: RunLite) =>
			runPhase({ state: r.state, waits: r.reviewWaitsOn }) === "working";
		return [openRuns.filter(atWork), openRuns.filter((r) => !atWork(r))];
	}, [openRuns]);
	const needNames = runs.length >= 4;
	const epicsQuery = useQuery({
		...trpc.lead.plan.queryOptions(
			planInput(project, { ...NOW_VIEW, lens: "epics" }),
		),
		enabled: needNames,
	});
	const groups = useMemo(() => {
		const parent = new Map<string, string | null>();
		for (const n of nowQuery.data?.nodes ?? []) parent.set(n.id, n.parent);
		const names = new Map<string, string>();
		for (const n of epicsQuery.data?.nodes ?? [])
			if (n.kind === "group") names.set(n.id, n.title);
		const goal = nowQuery.data?.goal;
		if (goal?.id) names.set(goal.id, goal.title);
		return groupAgents(runs, parent, names);
	}, [runs, nowQuery.data, epicsQuery.data]);
	const waiting = nowQuery.data
		? nowQuery.data.nodes.filter(
				(n) => n.kind === "card" && n.note.kind === "later",
			).length
		: null;
	const peekNode =
		peekId && fullPlan
			? fullPlan.nodes.find((n) => n.id === peekId)
			: undefined;
	const phone = layoutState.phone;

	return (
		<div className="dk-plan" data-lens={view.lens}>
			<GoalLine plan={plan} />
			<div className="dk-plan__bar">
				<Segmented
					label="What the plan shows"
					value={view.lens === "around" ? "around" : view.lens}
					options={
						view.lens === "around"
							? [...LENS_OPTIONS, { value: "around", label: "Near this card" }]
							: LENS_OPTIONS
					}
					onValueChange={(v) => {
						if (v === "now" || v === "epics") toLens(v);
					}}
				/>
				<PlanFind project={project} onPick={locate} />
				<span className="dk-plan__spacer" />
				{phone ? null : (
					<fieldset className="dk-plan__zoom">
						<legend className="dk-sr">Zoom</legend>
						<IconButton
							label="Zoom out"
							className="dk-plan__zb"
							size="sm"
							icon={<span aria-hidden="true">−</span>}
							onClick={() =>
								setZoom(clamp(scale - ZOOM_STEP, ZOOM_MIN, ZOOM_MAX))
							}
						/>
						<span className="dk-plan__zv dk-num">
							{`${Math.round(scale * 100)}%`}
						</span>
						<IconButton
							label="Zoom in"
							className="dk-plan__zb"
							size="sm"
							icon={<span aria-hidden="true">+</span>}
							onClick={() =>
								setZoom(clamp(scale + ZOOM_STEP, ZOOM_MIN, ZOOM_MAX))
							}
						/>
						<Button
							size="sm"
							variant="link"
							aria-label="Fit all of the plan in the pane"
							onClick={() =>
								setZoom(zoom === null ? fitAll(box, layout) : null)
							}
						>
							{zoom === null ? "Fit all" : "Reset"}
						</Button>
					</fieldset>
				)}
			</div>
			{plan ? <Crumbs plan={plan} view={view} setView={setView} /> : null}

			<div
				className="dk-plan__canvas"
				ref={canvas}
				data-phone={phone ? "" : undefined}
				data-more={more ? "" : undefined}
				onScroll={readMore}
			>
				{planQuery.isPending ? (
					<Loading lines={4} label="Reading the plan" />
				) : planQuery.isError && !plan ? (
					<ErrorLine
						from="the plan could not be read"
						action={
							<>
								{" "}
								<Button
									size="sm"
									variant="link"
									onClick={() => planQuery.refetch()}
								>
									Try again
								</Button>
								{view.lens !== "now" || view.focus ? (
									<Button
										size="sm"
										variant="link"
										onClick={() => setView(NOW_VIEW)}
									>
										Back to the plan
									</Button>
								) : null}
							</>
						}
					>
						I couldn't read the plan just now.
					</ErrorLine>
				) : plan && layout ? (
					plan.nodes.length === 0 ? (
						<EmptyPlan plan={plan} />
					) : phone ? (
						<>
							<Beads nodes={plan.nodes} order={order} />
							<PhonePath
								plan={plan}
								order={order}
								now={now}
								visible
								expanded={expanded}
								onPick={pick}
							/>
						</>
					) : (
						<RouteSvg
							plan={plan}
							layout={layout}
							zoom={scale}
							now={now}
							expanded={expanded}
							cursor={cursor}
							onCursor={setCursor}
							selected={peekId}
							point={point}
							engine={engine}
							onPick={pick}
							onEscape={closePeek}
							onAsk={
								ask
									? (n) => n.kind === "card" && ask(`task:${n.id}`)
									: undefined
							}
						/>
					)
				) : null}
			</div>

			{fullPlan && split.loose.length > 0 ? (
				<section className="dk-plan__tray" aria-label="Cards not in an epic">
					<h3 className="dk-plan__trayhead">Not in an epic</h3>
					<PhonePath
						plan={fullPlan}
						order={split.loose.map((n) => n.id)}
						now={now}
						visible
						tray
						label="Cards not in an epic"
						expanded={expanded}
						onPick={pick}
					/>
				</section>
			) : null}

			{plan && plan.nodes.length > 0 ? (
				<>
					<p className="dk-plan__foot">
						{planFoot(plan)}
						{layout && layout.edges.length > DENSE_LINKS
							? " Links are faint until you point at a card."
							: ""}
					</p>
					{phone ? null : (
						<PhonePath
							plan={plan}
							order={order}
							now={now}
							visible={false}
							expanded={expanded}
						/>
					)}
				</>
			) : null}

			<NowRow
				project={project}
				runs={runs}
				others={others}
				groups={groups}
				waiting={waiting}
				engine={engine}
				now={now}
				spend={glance.data?.spend ?? null}
				navigate={navigate}
			/>

			{peekNode && fullPlan ? (
				<NodePeek
					plan={fullPlan}
					node={peekNode}
					anchor={anchor}
					boundary={canvas.current?.closest(".dk-plan") ?? null}
					project={project}
					now={now}
					navigate={navigate}
					onClose={closePeek}
					onAsk={
						ask
							? (n) => {
									ask(`task:${n.id}`);
									closePeek();
								}
							: undefined
					}
				/>
			) : null}
		</div>
	);
}

/**
 * The goal: the plan's title. What the plan shows is chosen by the lens control
 * under it. A title is data, never a claim, and nothing here says how it is
 * going: the nodes and their words say that, from the host.
 */
function GoalLine({ plan }: { plan: DeskPlan | undefined }) {
	const slot = useContext(ScreenHeadSlot);
	if (!plan) return null;
	const title = dataTitle(plan.title?.text ?? plan.goal.title);
	// A parent card's title as the heading is a card's words; the project's name is the owner's own.
	const fromCard = plan.title !== null || plan.goal.kind === "parent";
	const heading = fromCard ? <CardTitle title={title} /> : title;
	const mark = fromCard ? "card-title" : undefined;
	// In the shell the goal is the screen's head, directly under the tabs; on its own it sits above the plan.
	const head = (
		<div className="dk-plan__goal" data-in-head={slot ? "" : undefined}>
			{slot ? (
				<h1 className="dk-plan__title" data-data={mark}>
					{heading}
				</h1>
			) : (
				<h2 className="dk-plan__title" data-data={mark}>
					{heading}
				</h2>
			)}
			{fromCard ? <p className="dk-plan__from">card title</p> : null}
		</div>
	);
	return slot ? createPortal(head, slot) : head;
}

/** Where you are: all epics, then each level you opened. In the `around` lens, the card's place and a way back. */
function Crumbs({
	plan,
	view,
	setView,
}: {
	plan: DeskPlan;
	view: PlanViewState;
	setView: (v: PlanViewState) => void;
}) {
	if (view.lens === "now") return null;
	const go = (focus: string | null) =>
		setView({ lens: "epics", focus, around: null, expand: null });
	const centre = plan.nodes.find((n) => n.hop === 0);
	return (
		<nav className="dk-plan__crumbs" aria-label="Where you are">
			{view.lens === "around" ? (
				<button type="button" onClick={() => setView(NOW_VIEW)}>
					Back to the plan
				</button>
			) : (
				<button type="button" onClick={() => go(null)}>
					All epics
				</button>
			)}
			{plan.place.map((p) => (
				<span key={p.id}>
					<span aria-hidden="true"> › </span>
					<button type="button" onClick={() => go(p.id)}>
						{shownTitle(p.title)}
					</button>
				</span>
			))}
			{view.lens === "epics" && plan.scope ? (
				<span aria-current="page">
					<span aria-hidden="true"> › </span>
					{shownTitle(plan.scope.title)}
				</span>
			) : null}
			{view.lens === "around" && centre ? (
				<span aria-current="page">
					<span aria-hidden="true"> › </span>
					{shownTitle(centre.title)}
				</span>
			) : null}
		</nav>
	);
}

/** An empty plan, in the lead's voice. A scope with nothing open says so differently. */
function EmptyPlan({ plan }: { plan: DeskPlan }) {
	const scoped = plan.scope !== null;
	const layout = useDeskLayout();
	return (
		<Empty
			className={cx("dk-plan__empty")}
			action={
				scoped ? undefined : (
					<Button variant="link" onClick={() => goToTalk(layout)}>
						Tell me
					</Button>
				)
			}
		>
			<p>
				{scoped
					? "Nothing is open under this one."
					: "Nothing planned yet. Tell me where we're going."}
			</p>
		</Empty>
	);
}
