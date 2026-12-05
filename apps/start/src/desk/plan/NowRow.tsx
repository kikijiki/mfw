import type { Glance } from "@mfw/daemon/lead/types";
import { isEstimate, NO_PRICE } from "@mfw/daemon/spend-estimate";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BeatEngine } from "../beats/engine";
import { runKey } from "../beats/series";
import { useSeries } from "../beats/useDeskBeats";
import { AgentMark, Waveform } from "../motion";
import { holdWords, sinceWords, soFarWords } from "../screens/spend/spendView";
import { DeskLink } from "../shell/DeskLink";
import { linkTo } from "../shell/scaffold-links";
import { cx } from "../ui/cx";
import { Cost } from "../ui/Format";
import { AskAbout } from "./AskAbout";
import { dataLabel, said, shownTitle } from "./data";
import {
	type AgentGroup,
	agentActivityWord,
	agentStateOf,
	GROUP_FROM,
	groupSummary,
	openRunWords,
	type RunLite,
} from "./planView";

export interface NowRowProps {
	project: string;
	/** The runs with an agent at work. */
	runs: readonly RunLite[];
	/** Runs not over with none: waiting for a review, starting, wrapping up or landing. */
	others?: readonly RunLite[];
	/** Four agents or more: grouped by the epic their card is under. */
	groups: readonly AgentGroup[];
	/** Cards waiting on other cards, when the plan says (null: unknown, so nothing is claimed). */
	waiting: number | null;
	/** Where each row's strip comes from: the host's counts of real events (`lead.pulse`), appended to by each live event. */
	engine: BeatEngine;
	/** The moment the screen reads "now" as (the server render and hydration agree). */
	now?: number;
	spend: Glance["spend"] | null;
	navigate: (to: string) => void;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * The "now" row at the bottom of the plan: the agents that are working, and
 * the spend. With three or fewer, one row each (its card, what it is doing, a
 * strip of real activity). With four or more, one line of overlapped faces and
 * a sentence ("10 agents working, 8 in Architecture, 2 in Performance") that
 * opens to groups, then to the agents.
 *
 * Honest: the strip counts only events the host recorded (`lead.pulse` for the
 * past twelve minutes, the live channel after); a quiet agent is a flat line,
 * and with the channel down the strips freeze and dim. The cost is as the
 * agents' tools report it.
 */
export function NowRow(props: NowRowProps) {
	const { runs, groups } = props;
	const others = props.others ?? [];
	const [all, setAll] = useState(false);
	const [open, setOpen] = useState<Record<string, boolean>>({});
	const grouped = runs.length >= GROUP_FROM;
	// The agents' list is as tall as it needs, up to a cap; past it, it scrolls and fades at the edge with more, so no row is cut in half.
	const list = useRef<HTMLDivElement>(null);
	const [more, setMore] = useState(false);
	const readMore = useCallback(() => {
		const el = list.current;
		if (!el) return;
		setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 4);
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: what is listed changing is the trigger
	useEffect(readMore, [readMore, all, open, runs.length, others.length]);
	return (
		<section className="dk-now" aria-label="Agents at work now">
			<div
				className="dk-now__agents"
				ref={list}
				data-more={more ? "" : undefined}
				onScroll={readMore}
			>
				{runs.length === 0 ? (
					others.length === 0 ? (
						<p className="dk-now__idle">Nobody is working right now.</p>
					) : null
				) : grouped ? (
					<>
						<button
							type="button"
							className="dk-now__head"
							aria-expanded={all}
							onClick={() => setAll((v) => !v)}
						>
							<span className="dk-now__faces" aria-hidden="true">
								{runs.slice(0, 8).map((r) => (
									<AgentMark
										key={r.runId}
										harness={dataLabel(r.model) || dataLabel(r.label)}
										name={agentNameOf(r)}
										state={agentStateOf(r.activity)}
										size={20}
									/>
								))}
								{runs.length > 8 ? (
									<span className="dk-now__more">+{runs.length - 8}</span>
								) : null}
							</span>
							<span className="dk-now__text">
								<b>{plural(runs.length, "agent")} working</b>
								{props.waiting
									? ` · ${plural(props.waiting, "card")} waiting on other cards`
									: ""}
								<em>{groupSummary(groups)}</em>
							</span>
							<span className="dk-now__chev">
								{all ? "Hide who" : "Show who"}
							</span>
						</button>
						{all ? (
							<div className="dk-now__groups">
								{groups.map((g) => {
									const isOpen = open[g.key] ?? groups.length === 1;
									return (
										<div key={g.key} className="dk-now__group">
											<button
												type="button"
												className="dk-now__ghead"
												aria-expanded={isOpen}
												onClick={() =>
													setOpen((o) => ({ ...o, [g.key]: !isOpen }))
												}
											>
												<span className="dk-now__car" aria-hidden="true">
													{isOpen ? (
														<ChevronDown size={14} />
													) : (
														<ChevronRight size={14} />
													)}
												</span>
												<b>{shownTitle(g.name, 60)}</b>
												<span className="dk-now__gcount">
													{plural(g.runs.length, "agent")}
												</span>
											</button>
											{isOpen
												? g.runs.map((r) => (
														<Row key={r.runId} run={r} {...props} />
													))
												: null}
										</div>
									);
								})}
							</div>
						) : null}
					</>
				) : (
					runs.map((r) => <Row key={r.runId} run={r} {...props} />)
				)}
				<OtherRuns
					project={props.project}
					navigate={props.navigate}
					runs={others}
				/>
			</div>
			<Spend
				spend={props.spend}
				now={props.now ?? Date.now()}
				running={runningUsd(runs) + runningUsd(others)}
				project={props.project}
				navigate={props.navigate}
			/>
		</section>
	);
}

/**
 * The runs that are not over and have no agent at work: no face and no strip,
 * only what each is doing or waiting for.
 */
export function OtherRuns({
	project,
	runs,
	navigate,
}: Pick<NowRowProps, "project" | "runs" | "navigate">) {
	return runs.map((run) => (
		<div className="dk-now__row dk-now__row--open" key={run.runId}>
			<span className="dk-now__what">
				<DeskLink
					to={linkTo({ kind: "run", id: run.runId }, project)}
					navigate={navigate}
					className="dk-now__task"
				>
					{said(run.taskTitle ?? run.label)}
				</DeskLink>
				<span className="dk-now__act"> · {openRunWords(run)}</span>
				{run.taskId ? (
					<>
						{" "}
						<AskAbout
							about={`task:${run.taskId}`}
							name={run.taskTitle ?? run.label}
						/>
					</>
				) : null}
			</span>
		</div>
	));
}

/** The agent's name is data: in an accessible name it sits inside quotation marks, never bare ("“label”, working"). */
function agentNameOf(run: RunLite): string {
	const who = dataLabel(run.label) || dataLabel(run.model);
	return who ? said(who) : "An agent";
}

function Row({
	run,
	project,
	engine,
	now,
	navigate,
}: { run: RunLite } & Pick<
	NowRowProps,
	"project" | "engine" | "now" | "navigate"
>) {
	const state = agentStateOf(run.activity);
	const agentName = agentNameOf(run);
	const {
		counts: events,
		frozen,
		still,
	} = useSeries(engine, runKey(run.runId), now);
	return (
		<div className="dk-now__row" data-state={state}>
			<AgentMark
				harness={dataLabel(run.model) || dataLabel(run.label)}
				name={agentName}
				state={state}
				size={20}
			/>
			<span className="dk-now__what">
				<DeskLink
					to={linkTo({ kind: "run", id: run.runId }, project)}
					navigate={navigate}
					className="dk-now__task"
				>
					{said(run.taskTitle ?? run.label)}
				</DeskLink>
				<span className="dk-now__act">
					{" "}
					· {agentActivityWord(run.activity)}
					{run.liveCostUsd !== null ? (
						<>
							{" · "}
							<Cost usd={run.liveCostUsd} />
						</>
					) : null}
				</span>
				{run.taskId ? (
					<>
						{" "}
						<AskAbout
							about={`task:${run.taskId}`}
							name={run.taskTitle ?? run.label}
						/>
					</>
				) : null}
			</span>
			<Waveform
				className="dk-now__wave"
				counts={events}
				unit="in the last 12 minutes"
				frozen={frozen}
				still={still}
				height={18}
			/>
		</div>
	);
}

/** What the agents on screen say they have spent so far and the ledger has not booked: the ledger takes a run's cost when it ends. */
function runningUsd(runs: readonly RunLite[]): number {
	let sum = 0;
	for (const r of runs) sum += r.liveCostUsd ?? 0;
	return sum;
}

/**
 * Said while a spending pause waits for the owner. It sits on the amount's own
 * line: another line under the meter makes the now row taller, and the plan
 * above it is then cut.
 */
function Paused({ mark }: { mark: "paused" | "held" }) {
	return (
		<small className="dk-now__paused">
			{`, ${mark}`}
			<span className="dk-sr"> at a spending cap: a note asks what to do</span>
		</small>
	);
}

/** The spend meter slot: today's spend, and the fullest dollar budget when there is one. */
function Spend({
	spend,
	running,
	project,
	navigate,
	now,
}: {
	now: number;
	spend: Glance["spend"] | null;
	running: number;
	project: string;
	navigate: (to: string) => void;
}) {
	if (!spend) return <div className="dk-now__spend" aria-hidden="true" />;
	const b = spend.budget;
	// The headline is everything spent so far: what the ledger has booked and what running agents say they have spent so far.
	const so = (booked: number) => booked + running;
	// A cap's figure is the one the daemon enforces: it already holds what
	// running agents report (each only up to its share), so nothing is added.
	const pct = b ? Math.max(0, Math.min(1, b.usedUsd / b.limitUsd)) : 0;
	const held = holdWords(spend.holds);
	return (
		// The meter opens the spending screen: the same figures, as bars.
		<DeskLink
			className={cx("dk-now__spend")}
			to={linkTo({ kind: "spend" }, project)}
			navigate={navigate}
		>
			{b ? (
				<>
					<p className="dk-now__amount">
						<Cost usd={b.usedUsd} /> <small>of</small> <Cost usd={b.limitUsd} />
						{held ? <Paused mark={held.mark} /> : null}
					</p>
					{/* biome-ignore lint/a11y/useSemanticElements: a <meter> cannot be drawn in the desk's own style */}
					<div
						className="dk-now__meter"
						role="meter"
						aria-label="Budget used"
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={Math.round(pct * 100)}
						aria-valuetext={`${Math.round(pct * 100)} percent of the budget used${isEstimate(b.estimatedUsd) ? ", part of it my estimate" : ""}`}
					>
						<span style={{ width: `${pct * 100}%` }} />
					</div>
					<p className="dk-now__cap">
						{isEstimate(b.estimatedUsd) ? (
							<EstimateCap
								lead={`${soFarWords(sinceWords(b.windowStart, now))}${b.scope === "machine" ? ", all desks" : ""}`}
								usd={b.estimatedUsd}
							/>
						) : (
							`${soFarWords(sinceWords(b.windowStart, now))}, ${b.scope === "machine" ? "all desks, agents’ figures" : "as the agents report it"}`
						)}
					</p>
					{/* One line under the cap either way: the screen the meter opens has both. */}
					{held ? (
						<p className="dk-now__cap">{held.line}</p>
					) : (b.beyondUsd ?? 0) >= 0.005 ? (
						<p className="dk-now__cap">
							<Cost usd={b.beyondUsd ?? 0} /> more reported beyond runs’ shares
						</p>
					) : (
						<Booked
							booked={Math.max(0, b.usedUsd - (b.runningUsd ?? 0))}
							running={b.runningUsd ?? 0}
						/>
					)}
				</>
			) : (
				<>
					<p className="dk-now__amount">
						<Cost usd={so(spend.todayUsd)} />
						{held ? <Paused mark={held.mark} /> : null}
					</p>
					<p className="dk-now__cap">
						{isEstimate(spend.todayEstimatedUsd) ? (
							<EstimateCap lead="so far today" usd={spend.todayEstimatedUsd} />
						) : (
							"so far today, as the agents report it"
						)}
					</p>
					{held ? (
						<p className="dk-now__cap">{held.line}</p>
					) : (
						<Booked booked={spend.todayUsd} running={running} />
					)}
				</>
			)}
		</DeskLink>
	);
}

/**
 * Under a figure that holds mfw's estimate: how much of it, and why. Nothing
 * here calls the figure the agents'.
 */
function EstimateCap({ lead, usd }: { lead: string; usd: number }) {
	return (
		<>
			{lead}. <Cost usd={usd} /> of it is my estimate: {NO_PRICE}
		</>
	);
}

/**
 * The ledger books a run's cost when it ends, so what running agents have
 * spent so far is not in it yet. Say how the headline splits, so it agrees
 * with the agents' own lines.
 */
function Booked({ booked, running }: { booked: number; running: number }) {
	if (running < 0.005) return null;
	return (
		<p className="dk-now__cap dk-now__running">
			<Cost usd={booked} /> booked, <Cost usd={running} /> from runs still open
		</p>
	);
}
