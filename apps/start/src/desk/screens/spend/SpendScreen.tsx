import type { SpendView as SpendData } from "@mfw/daemon/lead/spend";
import {
	coverWords,
	isEstimate,
	NO_PRICE,
	ofItEstimated,
} from "@mfw/daemon/spend-estimate";
import {
	keepPreviousData,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatCost } from "../../../lib/format";
import { useLive } from "../../../lib/live";
import { useTRPC } from "../../../lib/trpc";
import { dataLabel, dataTitle } from "../../plan/data";
import { DeskLink } from "../../shell/DeskLink";
import { ScreenHeadSlot } from "../../shell/ScreenHead";
import { linkTo } from "../../shell/scaffold-links";
import { Button } from "../../ui/Button";
import { ClaimSpan } from "../../ui/Chip";
import { cx } from "../../ui/cx";
import { Cost } from "../../ui/Format";
import { Menu } from "../../ui/Menu";
import { Empty, ErrorLine, Loading } from "../../ui/States";
import { Tip } from "../../ui/Tip";
import {
	barPath,
	barWidth,
	CHART,
	chartOf,
	estimateClause,
	holdWords,
	PERIODS,
	type Period,
	paceDays,
	SPEND_EVENTS,
	share,
	sharedFigureLine,
	spanClock,
	spendInput,
	spentSoFar,
	stateLine,
	stateOf,
} from "./spendView";

export type SpendScope = { project: string } | { room: true };

const plural = (n: number, one: string, many = `${one}s`) =>
	`${n} ${n === 1 ? one : many}`;

/** A name that is safe to put in a link to a desk: the charset a desk's name is held to. */
const LINKABLE = /^[A-Za-z0-9._-]{1,100}$/;

export interface SpendScreenProps {
	scope: SpendScope;
	navigate: (to: string) => void;
	initialPeriod?: Period;
}

/**
 * The spending screen (LEAD-PLAN P1.10; prototype `viewSpend`): what the desk
 * (or, for the room, every desk) has spent, as bars per day on the owner's
 * clock, the cap, where it went and an honestly labelled projection.
 *
 * Three numbers are kept apart, because they are three kinds of fact: what
 * the ledger has booked (seen), what agents still at work say they have spent
 * (told), and the pace worked out from the booked days (my read). The query
 * is read again when a run starts, changes state or reports its cost.
 */
export function SpendScreen({
	scope,
	navigate,
	initialPeriod = "week",
}: SpendScreenProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const { onEnvelope } = useLive();
	const [period, setPeriod] = useState<Period>(initialPeriod);
	const project = "project" in scope ? scope.project : null;
	// The clock for the question is fixed once the screen is open, so the query key is steady.
	const [asked] = useState(() => Date.now());
	const input = useMemo(
		() =>
			spendInput(
				project === null ? { room: true as const } : { project },
				period,
				asked,
			),
		[project, period, asked],
	);
	const query = useQuery({
		...trpc.lead.spend.queryOptions(input),
		placeholderData: keepPreviousData,
		refetchInterval: 60_000,
	});

	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => {
		const off = onEnvelope(({ project: p, event }) => {
			if (!SPEND_EVENTS.has(event.type) || timer.current) return;
			if (project !== null && p !== project) return;
			timer.current = setTimeout(() => {
				timer.current = null;
				void queryClient.invalidateQueries(trpc.lead.spend.pathFilter());
			}, 5000);
		});
		return () => {
			off();
			if (timer.current) clearTimeout(timer.current);
			timer.current = null;
		};
	}, [onEnvelope, project, queryClient, trpc]);

	const data = query.data;
	if (!data) {
		const missing =
			(query.error as { data?: { code?: string } } | null)?.data?.code ===
			"NOT_FOUND";
		return (
			<div className="dk-spend">
				{missing ? (
					<Empty
						action={
							<DeskLink
								className="dk-btn"
								data-variant="link"
								to={linkTo({ kind: "plan" }, null)}
								navigate={navigate}
							>
								Back to Home
							</DeskLink>
						}
					>
						<p>I don’t have a desk by that name.</p>
					</Empty>
				) : query.isError ? (
					<ErrorLine
						from="the ledger could not be read"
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
						I couldn’t read the spending just now.
					</ErrorLine>
				) : (
					<Loading lines={5} label="Reading the ledger" />
				)}
			</div>
		);
	}
	return (
		<SpendView
			data={data}
			scope={scope}
			period={period}
			onPeriod={setPeriod}
			navigate={navigate}
		/>
	);
}

export interface SpendViewProps {
	data: SpendData;
	scope: SpendScope;
	period: Period;
	onPeriod: (p: Period) => void;
	navigate: (to: string) => void;
}

/** Everything from one reply: what the SSR tests render. */
export function SpendView({
	data,
	scope,
	period,
	onPeriod,
	navigate,
}: SpendViewProps) {
	const state = stateOf(data);
	return (
		<div className="dk-spend" data-state={state} data-scope={data.scope}>
			<Head data={data} period={period} onPeriod={onPeriod} />
			<p className="dk-spend__line">{stateLine(data, period)}</p>
			<Chart data={data} />
			<Figures data={data} />
			<Breakdown data={data} scope={scope} navigate={navigate} />
			<p className="dk-spend__more">
				<DeskLink
					to={linkTo({ kind: "capacity", tab: "overview" }, null)}
					navigate={navigate}
					className="dk-btn"
					data-variant="soft"
				>
					See capacity and budgets
				</DeskLink>
			</p>
		</div>
	);
}

// ---------------------------------------------------------------------------
// the head: the period, and the headline
// ---------------------------------------------------------------------------

function Head({
	data,
	period,
	onPeriod,
}: {
	data: SpendData;
	period: Period;
	onPeriod: (p: Period) => void;
}) {
	const slot = useContext(ScreenHeadSlot);
	const b = data.budget;
	const here = PERIODS.find((p) => p.value === period) ?? PERIODS[0];
	const room = data.scope === "room";
	// The room, as the prototype heads it: "Spending, every desk"; another period keeps its name.
	const kicker = !room
		? here?.kicker
		: period === "week"
			? "Spending, every desk"
			: `${here?.kicker}, every desk`;
	const title = b ? (
		<>
			<Cost usd={spentSoFar(b)} /> <small>of</small> <Cost usd={b.limitUsd} />
		</>
	) : stateOf(data) === "empty" ? (
		"No budget set"
	) : (
		<>
			<Cost usd={data.totals.bookedUsd + data.running.usd} />{" "}
			<small>spent, no budget set</small>
		</>
	);
	// What of the headline's figure is mfw's estimate, said right under it.
	const estimated =
		stateOf(data) === "empty" && !b
			? undefined
			: b
				? b.estimatedUsd
				: data.totals.estimatedUsd;
	const head = (
		<div className="dk-spend__head" data-in-head={slot ? "" : undefined}>
			<Menu
				trigger={
					<button type="button" className="dk-spend__kicker">
						{kicker}
						<ChevronDown size={13} aria-hidden="true" />
					</button>
				}
				items={PERIODS.map((p) => ({
					id: p.value,
					label: p.label,
					current: p.value === period,
					onSelect: () => onPeriod(p.value),
				}))}
			/>
			{slot ? (
				<h1 className="dk-spend__title">{title}</h1>
			) : (
				<h2 className="dk-spend__title">{title}</h2>
			)}
			{isEstimate(estimated) ? (
				<p className="dk-spend__headest">
					<Cost usd={estimated} /> of it is my estimate: {NO_PRICE}.
				</p>
			) : null}
		</div>
	);
	return slot ? createPortal(head, slot) : head;
}

// ---------------------------------------------------------------------------
// the bars
// ---------------------------------------------------------------------------

function Chart({ data }: { data: SpendData }) {
	const c = useMemo(() => chartOf(data), [data]);
	const bw = barWidth(data);
	const { w, h } = CHART;
	const pace = paceDays(data.budget);
	return (
		<figure className="dk-spend__chart">
			<svg
				viewBox={`0 0 ${w} ${h}`}
				role="img"
				aria-label="Spent per day, one bar for each day on your clock. The same figures are in the table below."
			>
				<line
					className="dk-spend__axis"
					x1="0"
					x2={w}
					y1={c.axisY}
					y2={c.axisY}
				/>
				{c.pace ? (
					<line
						className="dk-spend__pace"
						x1="0"
						x2={w}
						y1={c.pace.y}
						y2={c.pace.y}
					/>
				) : null}
				{c.bars.map((b, i) => (
					<g key={b.date}>
						{b.usd - b.estimatedUsd > 0 ? (
							<Tip
								label={`${b.long}: ${formatCost(b.usd)}${estimateClause(b.estimatedUsd)}`}
							>
								<path className="dk-spend__bar" d={barPath(b, bw, b.split)} />
							</Tip>
						) : null}
						{b.estimatedUsd > 0 ? (
							<Tip
								label={`${b.long}: ${formatCost(b.usd)}${estimateClause(b.estimatedUsd)}`}
							>
								<path
									className="dk-spend__est"
									d={barPath({ ...b, bottom: b.split }, bw)}
								/>
							</Tip>
						) : null}
						{b.runTop !== null ? (
							<Tip label={`${b.long}: still running, as the agents report it`}>
								<path
									className="dk-spend__run"
									d={barPath(
										{ ...b, bottom: b.usd > 0 ? b.top : b.bottom },
										bw,
										b.runTop,
									)}
								/>
							</Tip>
						) : null}
						{i % c.labelEvery === 0 || b.today ? (
							<text
								x={b.x + bw / 2}
								y={h - 8}
								textAnchor="middle"
								className="dk-spend__day"
							>
								{b.label}
							</text>
						) : null}
						{b.today && b.usd > 0 ? (
							<text
								className="dk-spend__val"
								x={b.x + bw / 2}
								y={(b.runTop ?? b.top) - 8}
								textAnchor="middle"
							>
								{formatCost(b.usd)}
							</text>
						) : null}
					</g>
				))}
			</svg>
			{c.bars.some((b) => isEstimate(b.estimatedUsd)) ? (
				<figcaption className="dk-spend__cap">
					{/* the segment's own class: it is whatever a bar draws */}
					<svg className="dk-spend__key" viewBox="0 0 14 10" aria-hidden="true">
						<rect className="dk-spend__est" x="1" y="1" width="12" height="8" />
					</svg>
					My estimate in a bar: {NO_PRICE}.
				</figcaption>
			) : null}
			{c.pace && data.budget && pace ? (
				<figcaption className="dk-spend__cap">
					The dashed line is the cap spread evenly: <Cost usd={c.pace.usd} /> a
					day.
				</figcaption>
			) : null}
			<table className="dk-sr">
				<caption>Spent per day</caption>
				<tbody>
					{data.days.map((d, i) => (
						<tr key={d.date}>
							<th scope="row">{c.bars[i]?.long}</th>
							<td>
								<Cost usd={d.bookedUsd} />
								{estimateClause(d.estimatedUsd)}
							</td>
						</tr>
					))}
					{data.running.usd > 0 ? (
						<tr>
							<th scope="row">Still running today, as the agents report it</th>
							<td>
								<Cost usd={data.running.usd} />
							</td>
						</tr>
					) : null}
				</tbody>
			</table>
		</figure>
	);
}

// ---------------------------------------------------------------------------
// the figures: booked, running, the pace
// ---------------------------------------------------------------------------

function Figures({ data }: { data: SpendData }) {
	const t = data.totals;
	// The ledger's own rows: a resource charge is the host's measurement, a run's usage is what its tool reported. Never merged under one class.
	const hostUsd = Math.min(t.hostUsd, t.bookedUsd);
	const estimatedUsd = Math.min(t.estimatedUsd ?? 0, t.bookedUsd - hostUsd);
	const toldUsd = Math.max(0, t.bookedUsd - hostUsd - estimatedUsd);
	const proj = data.projection;
	const over = stateOf(data) === "over";
	return (
		<div className="dk-spend__figures">
			{data.budget ? <Counted data={data} budget={data.budget} /> : null}
			{t.rows > 0 ? (
				<p className="dk-spend__booked">
					The ledger holds <Cost usd={t.bookedUsd} /> over{" "}
					{plural(data.days.length, "day")}.
					{hostUsd >= 0.005 ? (
						<>
							{" "}
							<ClaimSpan claim="host-observed" focusable>
								Measured by the host
							</ClaimSpan>
							: <Cost usd={hostUsd} />.
						</>
					) : null}
					{isEstimate(estimatedUsd) ? (
						<>
							{" "}
							<ClaimSpan claim="inference" focusable>
								My estimate
							</ClaimSpan>
							, as {NO_PRICE}: <Cost usd={estimatedUsd} />, at the last price it
							listed for a Pod, or the most its run may pay.
						</>
					) : null}
					{toldUsd >= 0.005 ? (
						<>
							{" "}
							<ClaimSpan claim="agent-reported" focusable>
								Reported by the agents’ tools
							</ClaimSpan>
							: <Cost usd={toldUsd} />, booked as each run ended.
						</>
					) : null}
				</p>
			) : null}
			{t.todayBookedUsd + data.running.usd >= 0.005 ? (
				<p className="dk-spend__today">
					So far today: <Cost usd={t.todayBookedUsd + data.running.usd} />
					{data.running.usd >= 0.005 ? (
						<>
							, of which <Cost usd={data.running.usd} /> is still running
						</>
					) : null}
					.
					{isEstimate(t.todayEstimatedUsd) ? (
						<>
							{" "}
							<Cost usd={t.todayEstimatedUsd} /> of it is my estimate:{" "}
							{NO_PRICE}.
						</>
					) : null}
				</p>
			) : null}
			{data.running.runs > 0 ? (
				<p className="dk-spend__running">
					<ClaimSpan claim="agent-reported" focusable>
						Not booked yet
					</ClaimSpan>
					: <Cost usd={data.running.usd} /> from{" "}
					{plural(data.running.runs, "run")} still open, as the agents report
					it.
				</p>
			) : null}
			{t.unpricedRows > 0 ? (
				<p className="dk-spend__note">
					{plural(t.unpricedRows, "run")} reported tokens but no dollars, so{" "}
					{t.unpricedRows === 1 ? "it is" : "they are"} not counted here.
				</p>
			) : null}
			{proj && !(over && proj.kind === "to_reset") ? (
				<p className="dk-spend__proj">
					At this pace, by simple arithmetic,{" "}
					{proj.kind === "to_reset" && data.budget
						? "this budget period would come to about"
						: "the next seven days would come to about"}{" "}
					<ClaimSpan claim="inference" focusable>
						<Cost usd={proj.projectedUsd} />
					</ClaimSpan>
					.{" "}
					<span className="dk-spend__why">
						My read from {plural(proj.daysOfData, "day")} of bookings, not a
						promise.
						{isEstimate(t.estimatedUsd) || isEstimate(data.budget?.estimatedUsd)
							? " Part of what it rests on is my estimate of a charge."
							: null}
					</span>
				</p>
			) : null}
		</div>
	);
}

/**
 * What the cap's meter includes, in the lead's words: what the host measured
 * (seen), what the agents' tools reported for runs that ended (told) and what
 * is still running (told). The fraction counts all of it; none is left out.
 */
function Counted({
	data,
	budget,
}: {
	data: SpendData;
	budget: NonNullable<SpendData["budget"]>;
}) {
	const host = budget.hostUsd;
	const estimated = budget.estimatedUsd ?? 0;
	const told = budget.reportedUsd;
	const running = budget.runningUsd;
	const parts = [
		host >= 0.005 ? (
			<>
				<ClaimSpan claim="host-observed" focusable>
					the host measured
				</ClaimSpan>{" "}
				<Cost usd={host} />
			</>
		) : null,
		isEstimate(estimated) ? (
			<>
				<ClaimSpan claim="inference" focusable>
					my estimate
				</ClaimSpan>{" "}
				<Cost usd={estimated} /> ({NO_PRICE})
			</>
		) : null,
		told >= 0.005 ? (
			<>
				<ClaimSpan claim="agent-reported" focusable>
					the agents’ tools reported
				</ClaimSpan>{" "}
				<Cost usd={told} />
			</>
		) : null,
		running >= 0.005 ? (
			<>
				<Cost usd={running} />{" "}
				<ClaimSpan claim="agent-reported" focusable>
					still running
				</ClaimSpan>
			</>
		) : null,
	].filter((p) => p !== null);
	const paused = pausedLine(data);
	const shared = sharedFigureLine(data);
	return (
		<p className="dk-spend__counted">
			Counted against the cap: <Cost usd={spentSoFar(budget)} />
			{parts.length > 0 ? ": " : "."}
			{parts.map((p, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: at most four fixed parts
				<span key={i}>
					{i > 0 ? (i === parts.length - 1 ? ", and " : ", ") : null}
					{p}
				</span>
			))}
			{parts.length > 0 ? "." : null}
			{isEstimate(estimated) && budget.estimateCovers
				? ` ${coverWords(budget.estimateCovers, formatCost(estimated), spanClock(budget.estimateCovers))}`
				: null}
			{shared ? ` ${shared}` : null}
			{told >= 0.005 || running >= 0.005
				? " The agents’ figures are their own reports, not something I measured."
				: null}
			{budget.beyondUsd >= 0.005 ? (
				<>
					{" "}
					<Cost usd={budget.beyondUsd} /> more was reported beyond runs’ shares:
					it counts against each run’s own cap, not this one. Total reported
					including beyond-share: <Cost usd={budget.reportedTotalUsd} />, which
					can pass the cap.
				</>
			) : null}
			{paused ? (
				<>
					{" "}
					<strong className="dk-spend__paused">{paused}</strong>
				</>
			) : null}
		</p>
	);
}

/** The screen's line while spending pauses wait: what is held, and where to answer. */
function pausedLine(data: SpendData): string | null {
	const held = holdWords(data.holds);
	if (held)
		return `${held.line.charAt(0).toUpperCase()}${held.line.slice(1)}. A note on the desk asks what to do.`;
	return data.pauses > 0 ? "A note on the desk is about a spending cap." : null;
}

// ---------------------------------------------------------------------------
// where it went
// ---------------------------------------------------------------------------

function Breakdown({
	data,
	scope,
	navigate,
}: {
	data: SpendData;
	scope: SpendScope;
	navigate: (to: string) => void;
}) {
	const agents = data.byAgent;
	const tasks = data.byTask;
	const total = data.totals.bookedUsd;
	return (
		<div className="dk-spend__lists">
			{data.byProject && data.byProject.length > 0 ? (
				<section aria-labelledby="dk-spend-desks">
					<h3 id="dk-spend-desks">By desk</h3>
					<ol>
						{data.byProject.map((p) => (
							<li key={p.project}>
								<span className="dk-spend__what">
									{LINKABLE.test(p.project) ? (
										<DeskLink
											to={linkTo({ kind: "spend" }, p.project)}
											navigate={navigate}
										>
											<q className="dk-said">{dataLabel(p.project, 60)}</q>
										</DeskLink>
									) : (
										<q className="dk-said">{dataLabel(p.project, 60)}</q>
									)}
								</span>
								<Amount usd={p.usd} of={total} estimated={p.estimatedUsd} />
							</li>
						))}
					</ol>
				</section>
			) : null}

			{agents.items.length > 0 ? (
				<section aria-labelledby="dk-spend-tools">
					<h3 id="dk-spend-tools">By tool</h3>
					<ol>
						{agents.items.map((a) => (
							<li key={`${a.kind}:${a.key}`}>
								<span className="dk-spend__what">
									{a.name ? (
										<>
											{a.name}
											{a.kind === "brain" ? (
												<small> · the lead’s own thinking</small>
											) : null}
										</>
									) : (
										<>
											<q className="dk-said">{dataLabel(a.key, 60)}</q>
											{a.kind === "brain" ? (
												<small> · the lead’s own thinking</small>
											) : null}
										</>
									)}
								</span>
								<Amount usd={a.usd} of={total} estimated={a.estimatedUsd} />
							</li>
						))}
						{agents.othersCount > 0 ? (
							<li className="dk-spend__others">
								<span className="dk-spend__what">
									and {plural(agents.othersCount, "other")}
								</span>
								<Amount
									usd={agents.othersUsd}
									of={total}
									estimated={agents.othersEstimatedUsd}
								/>
							</li>
						) : null}
					</ol>
				</section>
			) : null}

			{tasks.items.length > 0 ? (
				<section aria-labelledby="dk-spend-cards">
					<h3 id="dk-spend-cards">By card</h3>
					<ol>
						{tasks.items.map((t) => {
							const shown = dataTitle(t.title ?? dataLabel(t.taskId, 60));
							const proj = data.scope === "room" ? t.project : projectOf(scope);
							const name = <q className="dk-said">{shown}</q>;
							return (
								<li key={`${t.project}:${t.taskId}`}>
									<span className="dk-spend__what">
										{proj && LINKABLE.test(proj) ? (
											<DeskLink
												to={linkTo({ kind: "task", id: t.taskId }, proj)}
												navigate={navigate}
											>
												{name}
											</DeskLink>
										) : (
											name
										)}
										{data.scope === "room" ? (
											<small>
												{" "}
												on <q className="dk-said">{dataLabel(t.project, 60)}</q>
											</small>
										) : null}
									</span>
									<Amount
										usd={t.usd}
										of={total}
										running={t.runningUsd}
										estimated={t.estimatedUsd}
									/>
								</li>
							);
						})}
						{tasks.othersCount > 0 ? (
							<li className="dk-spend__others">
								<span className="dk-spend__what">
									and {plural(tasks.othersCount, "other card")}
								</span>
								<Amount
									usd={tasks.othersUsd}
									of={total}
									estimated={tasks.othersEstimatedUsd}
								/>
							</li>
						) : null}
						{tasks.untaggedUsd >= 0.005 ? (
							<li className="dk-spend__others">
								<span className="dk-spend__what">
									not tied to a card (the lead’s own thinking, machines)
								</span>
								<Amount
									usd={tasks.untaggedUsd}
									of={total}
									estimated={tasks.untaggedEstimatedUsd}
								/>
							</li>
						) : null}
					</ol>
				</section>
			) : null}

			{data.running.items.length > 0 ? (
				<section aria-labelledby="dk-spend-running">
					<h3 id="dk-spend-running">
						<ClaimSpan claim="agent-reported" focusable>
							Still running
						</ClaimSpan>
					</h3>
					<ol>
						{data.running.items.map((r) => (
							<li key={`${r.project}:${r.runId}`}>
								<span className="dk-spend__what">
									{r.label ? (
										<q className="dk-said">{dataLabel(r.label, 60)}</q>
									) : (
										"an agent"
									)}
									{data.scope === "room" ? (
										<small>
											{" "}
											on <q className="dk-said">{dataLabel(r.project, 60)}</q>
										</small>
									) : null}
								</span>
								<span className="dk-spend__amt">
									<Cost usd={r.usd} />
								</span>
							</li>
						))}
						{data.running.othersCount > 0 ? (
							<li className="dk-spend__others">
								<span className="dk-spend__what">
									and {plural(data.running.othersCount, "other agent")}
								</span>
								<span className="dk-spend__amt">
									<Cost usd={data.running.othersUsd} />
								</span>
							</li>
						) : null}
					</ol>
				</section>
			) : null}
		</div>
	);
}

const projectOf = (scope: SpendScope): string | null =>
	"project" in scope ? scope.project : null;

/** An amount with its share of the total as a thin bar; still-running money is named apart. */
function Amount({
	usd,
	of,
	running,
	estimated,
}: {
	usd: number;
	of: number;
	running?: number;
	/** Of `usd`, mfw's estimate. */
	estimated?: number | undefined;
}) {
	return (
		<span className="dk-spend__amt">
			<Cost usd={usd} />
			{isEstimate(estimated) ? (
				<small className="dk-spend__plus">
					{" "}
					{ofItEstimated(formatCost(estimated), "my")}
				</small>
			) : null}
			{running && running >= 0.005 ? (
				<small className="dk-spend__plus">
					{" "}
					+ <Cost usd={running} /> running
				</small>
			) : null}
			<span
				className={cx("dk-spend__share")}
				aria-hidden="true"
				style={{
					["--share" as string]: `${Math.round(share(usd, of) * 100)}%`,
				}}
			/>
		</span>
	);
}
