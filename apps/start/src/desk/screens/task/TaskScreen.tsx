import {
	type DeskPlan,
	type DeskTask,
	type PlanNode,
	TASK_HISTORY_MAX,
	TASK_RUNS_MAX,
} from "@mfw/daemon/lead/types";
import {
	keepPreviousData,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	lazy,
	Suspense,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { useLive } from "../../../lib/live";
import { useTRPC } from "../../../lib/trpc";
import { createIdleEngine } from "../../beats/engine";
import { dataLabel, dataTitle } from "../../plan/data";
import { layoutRoute } from "../../plan/layoutRoute";
import { PhonePath } from "../../plan/PhonePath";
import { planInput } from "../../plan/PlanScreen";
import {
	layoutRank,
	nodeLabel,
	routeOrder,
	STATE_LOOK,
} from "../../plan/planView";
import { RouteSvg } from "../../plan/RouteSvg";
import { DeskLink } from "../../shell/DeskLink";
import { ScreenHeadSlot } from "../../shell/ScreenHead";
import { linkTo } from "../../shell/scaffold-links";
import { useDeskLayout } from "../../shell/useDeskLayout";
import { Button } from "../../ui/Button";
import { CardTitle } from "../../ui/CardTitle";
import {
	CLAIM_CLASSES,
	CLAIM_MARK,
	type ClaimClass,
	ClaimSpan,
} from "../../ui/Chip";
import { useNow } from "../../ui/clock";
import { Cost, RelativeTime } from "../../ui/Format";
import { Empty, ErrorLine, Loading } from "../../ui/States";
import { AskAboutButton } from "./AskAboutButton";
import {
	checkKind,
	checkWord,
	criteriaLine,
	HISTORY_PAGE,
	headTitle,
	historyLine,
	kicker,
	moreHistory,
	moreRuns,
	RUNS_PAGE,
	runLine,
	runToOpen,
	stepResult,
	taskScreenReads,
} from "./taskView";

/** The spec's renderer is loaded only when the owner opens the spec. */
const SpecMarkdown = lazy(() => import("./SpecMarkdown"));

/** The `lead.task` input for a card and how much of its history and runs to ask for. One place, so the screen and its tests ask the same question. */
export function taskInput(
	project: string,
	id: string,
	historyLimit: number = HISTORY_PAGE,
	runsLimit: number = RUNS_PAGE,
) {
	return { project, id, historyLimit, runsLimit };
}

export function taskBodyInput(project: string, id: string) {
	return { project, id };
}

/** The `lead.plan` input for the cards near this one. */
export function nearInput(project: string, id: string) {
	return planInput(project, {
		lens: "around",
		focus: null,
		around: id,
		expand: null,
	});
}

/** A class the server sent that this screen does not know is drawn as the weakest, never as seen. */
const claimOf = (c: string): ClaimClass =>
	(CLAIM_CLASSES as readonly string[]).includes(c)
		? (c as ClaimClass)
		: "inference";

// ---------------------------------------------------------------------------
// the screen
// ---------------------------------------------------------------------------

export interface TaskScreenProps {
	project: string;
	id: string;
	navigate: (to: string) => void;
}

/**
 * The task, read (LEAD-PLAN P1.9). It reads `lead.task` (the facts with the
 * class the server chose, the checks the host ran, both ends of the card's
 * dependencies, its runs, the last steps of the agent's own transcript and its
 * history), `lead.taskBody` when the spec is opened, and `lead.plan` for the
 * cards near it. It has no actions: editing, moving and starting are a later
 * phase. Everything a person or an agent wrote is data, drawn in quotation
 * marks or a quote frame.
 */
export function TaskScreen({ project, id, navigate }: TaskScreenProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const live = useLive();
	const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE);
	const [runsLimit, setRunsLimit] = useState(RUNS_PAGE);
	// Another card starts again from the first page.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the card changing is the trigger
	useEffect(() => {
		setHistoryLimit(HISTORY_PAGE);
		setRunsLimit(RUNS_PAGE);
	}, [id]);

	const query = useQuery({
		...trpc.lead.task.queryOptions(
			taskInput(project, id, historyLimit, runsLimit),
		),
		placeholderData: keepPreviousData,
	});

	// Read again when the host says something about this card or a run, and the map of the cards near it when it says something that moves a map; a burst is one read.
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const { onEnvelope } = live;
	useEffect(() => {
		let due = { card: false, near: false };
		const off = onEnvelope(({ project: p, event }) => {
			if (p !== project) return;
			const reads = taskScreenReads(event, id);
			due = { card: due.card || reads.card, near: due.near || reads.near };
			if (timer.current || !(due.card || due.near)) return;
			timer.current = setTimeout(() => {
				timer.current = null;
				const { card, near } = due;
				due = { card: false, near: false };
				if (card)
					void queryClient.invalidateQueries(trpc.lead.task.pathFilter());
				if (near)
					void queryClient.invalidateQueries(
						trpc.lead.plan.queryFilter(nearInput(project, id)),
					);
			}, 300);
		});
		return () => {
			off();
			if (timer.current) clearTimeout(timer.current);
			timer.current = null;
		};
	}, [onEnvelope, project, id, queryClient, trpc]);

	if (query.isPending)
		return (
			<div className="dk-task">
				<Loading lines={5} label="Reading the card" />
			</div>
		);
	const data = query.data;
	// A card for another id never shows under this one's name while it loads.
	if (!data || data.task.id !== id) {
		const missing =
			(query.error as { data?: { code?: string } } | null)?.data?.code ===
			"NOT_FOUND";
		return (
			<div className="dk-task">
				{missing ? (
					<Empty
						action={
							<DeskLink
								className="dk-btn"
								data-variant="link"
								to={linkTo({ kind: "plan" }, project)}
								navigate={navigate}
							>
								Back to the plan
							</DeskLink>
						}
					>
						<p>I don’t have a card with that number on this desk.</p>
					</Empty>
				) : query.isError ? (
					<ErrorLine
						from="the card could not be read"
						action={
							<>
								{" "}
								<Button
									size="sm"
									variant="link"
									onClick={() => query.refetch()}
								>
									Try again
								</Button>
							</>
						}
					>
						I couldn’t read this card just now.
					</ErrorLine>
				) : (
					<Loading lines={5} label="Reading the card" />
				)}
			</div>
		);
	}
	return (
		<TaskView
			project={project}
			data={data}
			navigate={navigate}
			fetching={query.isFetching}
			onMoreHistory={() =>
				setHistoryLimit((n) => Math.min(TASK_HISTORY_MAX, n + 4 * HISTORY_PAGE))
			}
			onMoreRuns={() =>
				setRunsLimit((n) => Math.min(TASK_RUNS_MAX, n + 3 * RUNS_PAGE))
			}
		/>
	);
}

// ---------------------------------------------------------------------------
// the view
// ---------------------------------------------------------------------------

export interface TaskViewProps {
	project: string;
	data: DeskTask;
	navigate: (to: string) => void;
	fetching?: boolean;
	onMoreHistory?: () => void;
	onMoreRuns?: () => void;
}

/** Everything the card shows, from one `lead.task` reply. Presentational: the spec and the neighbourhood read their own queries. */
export function TaskView({
	project,
	data,
	navigate,
	fetching = false,
	onMoreHistory,
	onMoreRuns,
}: TaskViewProps) {
	const { task } = data;
	const run = runToOpen(data);
	const title = headTitle(task.title);
	const slot = useContext(ScreenHeadSlot);
	const head = (
		<div className="dk-task__head">
			<p className="dk-task__kicker">{`${kicker(task)} · card title`}</p>
			{slot ? (
				<h1 className="dk-task__title" data-data="card-title">
					<CardTitle title={title.shown} />
				</h1>
			) : (
				<h2 className="dk-task__title" data-data="card-title">
					<CardTitle title={title.shown} />
				</h2>
			)}
		</div>
	);
	const place = task.place;

	return (
		<div className="dk-task" data-state={task.state} aria-busy={fetching}>
			{slot ? createPortal(head, slot) : head}

			{place.length > 0 ? (
				<nav className="dk-task__place" aria-label="Where it sits">
					{place.map((p, i) => (
						<span key={p.id}>
							{i > 0 ? <span aria-hidden="true"> › </span> : null}
							<DeskLink
								to={linkTo({ kind: "task", id: p.id }, project)}
								navigate={navigate}
								aria-label={`Open “${dataLabel(p.title, 100) || p.id}”`}
							>
								{dataLabel(p.title, 60) ? (
									<q className="dk-said">{dataLabel(p.title, 60)}</q>
								) : (
									p.id
								)}
							</DeskLink>
						</span>
					))}
				</nav>
			) : null}

			{data.line ? (
				<p className="dk-task__lede">
					<ClaimSpan
						claim={claimOf(data.line.claim ?? "host-observed")}
						focusable
					>
						{data.line.text}
					</ClaimSpan>
				</p>
			) : null}

			<div className="dk-task__buttons">
				<AskAboutButton about={`task:${task.id}`} />
				{run ? (
					<DeskLink
						className="dk-btn"
						to={linkTo({ kind: "run", id: run }, project)}
						navigate={navigate}
					>
						Open the run
					</DeskLink>
				) : null}
				<DeskLink
					className="dk-btn"
					data-variant="link"
					to={linkTo(
						{ kind: "board", search: { node: `task:${task.id}` } },
						project,
					)}
					navigate={navigate}
				>
					Show on the board
				</DeskLink>
			</div>

			<div className="dk-task__cols">
				<section className="dk-task__col" aria-labelledby="dk-task-what">
					<h2 id="dk-task-what" className="dk-task__h">
						What it is
					</h2>
					{title.cut ? (
						<p className="dk-task__whole">
							Its whole title:{" "}
							<q className="dk-said">{dataTitle(task.title, 400)}</q>
						</p>
					) : null}
					<Meta task={task} />
					<Spec project={project} id={task.id} has={data.hasBody} />
					<Done data={data} />
					<Checks data={data} />
					<Edges
						project={project}
						navigate={navigate}
						heading="Comes after"
						empty="Nothing."
						edges={data.deps.after}
						total={data.deps.afterTotal}
					/>
					<Edges
						project={project}
						navigate={navigate}
						heading="Comes next"
						empty="Nothing waits on it."
						edges={data.deps.before}
						total={data.deps.beforeTotal}
					/>
				</section>

				<section className="dk-task__col" aria-labelledby="dk-task-know">
					<h2 id="dk-task-know" className="dk-task__h">
						What we know
					</h2>
					<ul className="dk-tfacts">
						{data.facts.map((f, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole
							<Fact key={i} fact={f} />
						))}
						{data.intent ? <Fact fact={data.intent} /> : null}
					</ul>
					<Steps data={data} />
					<Runs
						project={project}
						navigate={navigate}
						data={data}
						onMore={onMoreRuns}
					/>
				</section>

				<section className="dk-task__col" aria-labelledby="dk-task-hist">
					<h2 id="dk-task-hist" className="dk-task__h">
						What happened
					</h2>
					<History history={data.history} onMore={onMoreHistory} />
				</section>
			</div>

			<Near project={project} id={task.id} navigate={navigate} />
		</div>
	);
}

// ---------------------------------------------------------------------------
// the parts
// ---------------------------------------------------------------------------

/** Size, priority and type: the board's own fields, in the host's words. */
function Meta({ task }: { task: DeskTask["task"] }) {
	const parts = [
		task.type === "implementation" ? null : task.type,
		task.size ? `size ${task.size}` : null,
		task.priority === "medium" ? null : `${task.priority} priority`,
		...task.labels.map((l) => `“${dataLabel(l, 40)}”`),
	].filter((x): x is string => x !== null && x !== "“”");
	if (parts.length === 0) return null;
	return <p className="dk-task__meta">{parts.join(" · ")}</p>;
}

/** One fact: its class in words (the server's), then the host's sentence, then any data in quotation marks. */
function Fact({ fact }: { fact: DeskTask["facts"][number] }) {
	const claim = claimOf(fact.claim);
	return (
		<li className="dk-fact" data-claim={claim}>
			<ClaimSpan claim={claim} focusable className="dk-fact__class">
				{CLAIM_MARK[claim].label}
			</ClaimSpan>
			<span className="dk-fact__body">
				{fact.text}
				{fact.quote ? (
					<>
						{" "}
						<q className="dk-said">{dataLabel(fact.quote, 400)}</q>
					</>
				) : null}
			</span>
		</li>
	);
}

/** The card's own checklist: ticked by whoever ticked it, never checked by the host. */
function Done({ data }: { data: DeskTask }) {
	const c = data.criteria;
	if (c.total === 0) return null;
	return (
		<div className="dk-task__block">
			<h3 className="dk-task__sub">Done when</h3>
			<ul className="dk-checks">
				{c.items.map((item, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole
					<li key={i} data-ticked={item.checked ? "" : undefined}>
						<svg
							className="dk-checks__tick"
							viewBox="0 0 16 16"
							width="14"
							height="14"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.6"
							strokeLinecap="round"
							strokeLinejoin="round"
							aria-hidden="true"
							focusable="false"
						>
							{item.checked ? (
								<path d="M3 8.5l3.2 3.2L13 4.8" />
							) : (
								<circle cx="8" cy="8" r="5" />
							)}
						</svg>
						<span className="dk-sr">
							{item.checked ? "Ticked: " : "Not ticked: "}
						</span>
						<q className="dk-said">{dataLabel(item.text, 240)}</q>
					</li>
				))}
			</ul>
			<p className="dk-task__note">{criteriaLine(c)}</p>
		</div>
	);
}

/** The checks the host runs, and what its verifier recorded for the newest run. */
function Checks({ data }: { data: DeskTask }) {
	const { checks } = data;
	if (checks.items.length === 0) return null;
	return (
		<div className="dk-task__block">
			<h3 className="dk-task__sub">Checks the host runs</h3>
			<ul className="dk-checks dk-checks--host">
				{checks.items.map((c, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole
					<li key={i} data-result={c.result}>
						<span className="dk-task__what">{checkKind(c.kind)}</span>
						{c.detail ? (
							<>
								{" "}
								<q className="dk-said dk-said--mono">
									{dataLabel(c.detail, 240)}
								</q>
							</>
						) : null}{" "}
						<ClaimSpan
							claim={c.result === "not_run" ? "inference" : "host-observed"}
							focusable
							className="dk-task__result"
						>
							{checkWord(c.result)}
						</ClaimSpan>
						{c.output ? (
							<blockquote className="dk-frame dk-frame--out">
								{dataLabel(c.output, 400)}
							</blockquote>
						) : null}
					</li>
				))}
			</ul>
			<p className="dk-task__note">
				{checks.runId
					? "What the host's verifier recorded on the newest run."
					: "The host has not run them on this card yet."}
			</p>
		</div>
	);
}

/** Cards at the other end of a dependency: a title (data, in quotes), its state in words, a link to it. */
function Edges({
	project,
	navigate,
	heading,
	empty,
	edges,
	total,
}: {
	project: string;
	navigate: (to: string) => void;
	heading: string;
	empty: string;
	edges: DeskTask["deps"]["after"];
	total: number;
}) {
	return (
		<div className="dk-task__block">
			<h3 className="dk-task__sub">{heading}</h3>
			{edges.length === 0 ? (
				<p className="dk-task__note">{empty}</p>
			) : (
				<ul className="dk-edges">
					{edges.map((e) => (
						<li key={e.id}>
							<DeskLink
								to={linkTo({ kind: "task", id: e.id }, project)}
								navigate={navigate}
								aria-label={`Open “${dataLabel(e.title, 100) || e.id}”`}
							>
								{dataLabel(e.title, 80) ? (
									<q className="dk-said">{dataLabel(e.title, 80)}</q>
								) : (
									e.id
								)}
							</DeskLink>{" "}
							<span className="dk-edges__state">
								{e.state === null ? "not on the board" : stateWord(e.state)}
							</span>
						</li>
					))}
				</ul>
			)}
			{total > edges.length ? (
				<p className="dk-task__note">{`${total - edges.length} more not listed.`}</p>
			) : null}
		</div>
	);
}

const stateWord = (s: keyof typeof STATE_LOOK) => STATE_LOOK[s].word;

/** The spec, collapsed. Opening it loads the body on its own and the renderer with it. */
function Spec({
	project,
	id,
	has,
}: {
	project: string;
	id: string;
	has: boolean;
}) {
	const trpc = useTRPC();
	const [open, setOpen] = useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: another card starts closed
	useEffect(() => setOpen(false), [id]);
	const body = useQuery({
		...trpc.lead.taskBody.queryOptions(taskBodyInput(project, id)),
		enabled: open && has,
	});
	if (!has)
		return <p className="dk-task__note">This card has no description.</p>;
	const sections = body.data?.sections ?? [];
	return (
		<div className="dk-spec">
			<Button
				size="sm"
				variant="link"
				aria-expanded={open}
				aria-controls="dk-spec-body"
				onClick={() => setOpen((o) => !o)}
			>
				{open ? "Hide the description" : "Read the description"}
			</Button>
			{open ? (
				<div id="dk-spec-body">
					{body.isPending ? (
						<Loading lines={3} label="Reading the description" />
					) : body.isError ? (
						<ErrorLine
							from="the description could not be read"
							action={
								<>
									{" "}
									<Button
										size="sm"
										variant="link"
										onClick={() => body.refetch()}
									>
										Try again
									</Button>
								</>
							}
						>
							I couldn’t read the description just now.
						</ErrorLine>
					) : (
						sections.map((s) => (
							<figure key={s.kind} className="dk-frame dk-spec__frame">
								<figcaption>
									{s.kind === "body"
										? "The card’s own words"
										: "Its spec, in the author’s words"}
								</figcaption>
								<Suspense
									fallback={
										<Loading lines={3} label="Opening the description" />
									}
								>
									<SpecMarkdown text={s.text} />
								</Suspense>
								{s.truncated ? (
									<p className="dk-task__note">
										{`Showing the first part: ${s.chars.toLocaleString("en-US")} characters in all.`}
									</p>
								) : null}
							</figure>
						))
					)}
				</div>
			) : null}
		</div>
	);
}

/** The last tool calls of the live run, from its transcript: the agent's own account, said so. */
function Steps({ data }: { data: DeskTask }) {
	const { steps } = data;
	if (steps.runId === null) return null;
	return (
		<div className="dk-task__block">
			<h3 className="dk-task__sub">Last steps</h3>
			<p className="dk-task__note">
				<ClaimSpan claim="agent-reported" focusable>
					from the agent’s transcript
				</ClaimSpan>
				{": what it says it did."}
			</p>
			{steps.rows.length === 0 ? (
				<p className="dk-task__note">Nothing in its transcript yet.</p>
			) : (
				<ol className="dk-steps">
					{steps.rows.map((s, i) => {
						const bad = stepResult(s.ok);
						return (
							// biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole
							<li key={i} data-ok={s.ok === false ? "false" : undefined}>
								<q className="dk-said">{dataLabel(s.name, 60)}</q>{" "}
								{s.detail ? (
									<q className="dk-said dk-said--mono">
										{dataLabel(s.detail, 160)}
									</q>
								) : null}
								{bad ? (
									<span className="dk-steps__bad">{` (${bad})`}</span>
								) : null}
							</li>
						);
					})}
				</ol>
			)}
		</div>
	);
}

/** The runs on this card, newest first, each with a way into it. */
function Runs({
	project,
	navigate,
	data,
	onMore,
}: {
	project: string;
	navigate: (to: string) => void;
	data: DeskTask;
	onMore?: (() => void) | undefined;
}) {
	const { runs } = data;
	if (runs.total === 0) return null;
	const more = moreRuns(runs);
	return (
		<div className="dk-task__block">
			<h3 className="dk-task__sub">{`Runs (${runs.total.toLocaleString("en-US")})`}</h3>
			<ul className="dk-truns">
				{runs.rows.map((r) => {
					const who = dataLabel(r.label, 60);
					return (
						<li
							key={r.runId}
							className="dk-trun"
							data-live={r.live ? "" : undefined}
						>
							<span className="dk-trun__who">
								{who ? <q className="dk-said">{who}</q> : "A run"}
								{dataLabel(r.model, 40) ? (
									<>
										{" · "}
										<q className="dk-said">{dataLabel(r.model, 40)}</q>
									</>
								) : null}
							</span>
							<span className="dk-trun__meta">
								{runLine(r)} · <RelativeTime value={r.startedAt} />
								{r.costUsd != null && r.costUsd > 0 ? (
									<>
										{" · "}
										<Cost usd={r.costUsd} />
									</>
								) : null}
							</span>
							<DeskLink
								className="dk-btn"
								data-variant="link"
								data-size="sm"
								to={linkTo({ kind: "run", id: r.runId }, project)}
								navigate={navigate}
								aria-label={`Open the run${who ? ` “${who}”` : ""}`}
							>
								Open the run
							</DeskLink>
						</li>
					);
				})}
			</ul>
			<p className="dk-task__note">Costs are what the agents reported.</p>
			{more > 0 && onMore && runs.rows.length < TASK_RUNS_MAX ? (
				<Button size="sm" variant="link" onClick={onMore}>
					{`Show more runs (${more.toLocaleString("en-US")} left)`}
				</Button>
			) : null}
		</div>
	);
}

/** What happened to the card, newest first, a page at a time. */
function History({
	history,
	onMore,
}: {
	history: DeskTask["history"];
	onMore?: (() => void) | undefined;
}) {
	const more = moreHistory(history);
	if (history.rows.length === 0)
		return <p className="dk-task__note">Nothing yet.</p>;
	return (
		<>
			<ol className="dk-hist">
				{history.rows.map((h) => {
					const line = historyLine(h);
					return (
						<li key={h.seq}>
							<RelativeTime value={h.at} className="dk-hist__when" />
							<span className="dk-hist__what">
								{line.text}
								{line.reason ? (
									<>
										{" "}
										<q className="dk-said">{line.reason}</q>
									</>
								) : null}
							</span>
						</li>
					);
				})}
			</ol>
			<p className="dk-task__note">
				{`${history.rows.length.toLocaleString("en-US")} of ${history.total.toLocaleString("en-US")}.`}
				{more > 0 && history.rows.length >= TASK_HISTORY_MAX
					? ` The earliest ${more.toLocaleString("en-US")} are not shown here.`
					: ""}
			</p>
			{more > 0 && onMore && history.rows.length < TASK_HISTORY_MAX ? (
				<Button size="sm" variant="link" onClick={onMore}>
					Show earlier
				</Button>
			) : null}
		</>
	);
}

// ---------------------------------------------------------------------------
// the neighbourhood
// ---------------------------------------------------------------------------

/** The task screen's neighbourhood draws no live beats: this engine is never attached, so it stays still. */
const IDLE_ENGINE = createIdleEngine();
const FOLDS = { done: false, parked: false } as const;

/** The route of the cards near this one (two steps out, both ways), drawn with the plan's own components. A card opens its own page. */
function Near({
	project,
	id,
	navigate,
}: {
	project: string;
	id: string;
	navigate: (to: string) => void;
}) {
	const trpc = useTRPC();
	const { phone } = useDeskLayout();
	const query = useQuery(trpc.lead.plan.queryOptions(nearInput(project, id)));
	const clock = useNow();
	const [mounted, setMounted] = useState(false);
	useEffect(() => setMounted(true), []);
	const plan: DeskPlan | undefined = query.data;
	// The first render agrees with the server's; the clock takes over after mount.
	const now = mounted ? clock : (plan?.asOf ?? clock);
	const layout = useMemo(
		() =>
			plan
				? layoutRoute(
						plan.nodes.map((n) => ({
							id: n.id,
							rank: layoutRank(n),
							bottom: nodeLabel(n, now, false).bottom,
						})),
						plan.edges,
						{ maxRows: 4 },
					)
				: null,
		[plan, now],
	);
	const [cursor, setCursor] = useState<string | null>(id);
	if (!plan || !layout || plan.nodes.length < 2) return null;
	const open = (node: PlanNode) => {
		if (node.kind === "card" && node.id !== id)
			navigate(linkTo({ kind: "task", id: node.id }, project));
	};
	return (
		<section className="dk-task__near" aria-labelledby="dk-task-near">
			<h2 id="dk-task-near" className="dk-task__h">
				Near this card
			</h2>
			{phone ? (
				<PhonePath
					plan={plan}
					order={routeOrder(layout)}
					now={now}
					visible
					expanded={FOLDS}
					label="The cards near this one"
					onPick={(n) => open(n)}
				/>
			) : (
				<div className="dk-task__route">
					<RouteSvg
						plan={plan}
						layout={layout}
						zoom={0.9}
						now={now}
						expanded={FOLDS}
						cursor={cursor}
						onCursor={setCursor}
						selected={id}
						point={null}
						engine={IDLE_ENGINE}
						onPick={(n) => open(n)}
						onEscape={() => {}}
					/>
				</div>
			)}
		</section>
	);
}
