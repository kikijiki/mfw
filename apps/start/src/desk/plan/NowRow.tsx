import type { Glance } from "@mfw/daemon/lead/types";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentMark, Waveform } from "../motion";
import { DeskLink } from "../shell/DeskLink";
import { linkTo } from "../shell/scaffold-links";
import { cx } from "../ui/cx";
import { Cost } from "../ui/Format";
import { dataLabel, dataTitle } from "./data";
import {
	type AgentGroup,
	agentActivityWord,
	agentStateOf,
	GROUP_FROM,
	groupSummary,
	type RunLite,
} from "./planView";

export interface NowRowProps {
	project: string;
	runs: readonly RunLite[];
	/** Four agents or more: grouped by the epic their card is under. */
	groups: readonly AgentGroup[];
	/** Cards waiting on other cards, when the plan says (null: unknown, so nothing is claimed). */
	waiting: number | null;
	/** Real events seen per run, oldest first (`ActivityLedger.counts`). */
	counts: (runId: string) => number[];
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
 * Honest: the strip counts only events this screen saw from the live channel;
 * a quiet agent is a flat line. The cost is as the agents' tools report it.
 */
export function NowRow(props: NowRowProps) {
	const { runs, groups } = props;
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
	useEffect(readMore, [readMore, all, open, runs.length]);
	return (
		<section className="dk-now" aria-label="Agents at work now">
			<div
				className="dk-now__agents"
				ref={list}
				data-more={more ? "" : undefined}
				onScroll={readMore}
			>
				{runs.length === 0 ? (
					<p className="dk-now__idle">Nobody is working right now.</p>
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
												<b>{dataTitle(g.name, 60)}</b>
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
			</div>
			<Spend spend={props.spend} running={runningUsd(runs)} />
		</section>
	);
}

function Row({
	run,
	project,
	counts,
	navigate,
}: { run: RunLite } & Pick<NowRowProps, "project" | "counts" | "navigate">) {
	const state = agentStateOf(run.activity);
	const events = counts(run.runId);
	return (
		<div className="dk-now__row" data-state={state}>
			<AgentMark
				harness={dataLabel(run.model) || dataLabel(run.label)}
				name={dataLabel(run.label)}
				state={state}
				size={20}
			/>
			<span className="dk-now__what">
				<DeskLink
					to={linkTo({ kind: "run", id: run.runId }, project)}
					navigate={navigate}
					className="dk-now__task"
				>
					{dataTitle(run.taskTitle ?? run.label)}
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
			</span>
			<Waveform
				className="dk-now__wave"
				counts={events}
				unit="since you opened the plan"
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

const WINDOWS = new Set(["hour", "day", "week", "month"]);

/** The spend meter slot: today's spend, and the fullest dollar budget when there is one. */
function Spend({
	spend,
	running,
}: {
	spend: Glance["spend"] | null;
	running: number;
}) {
	if (!spend) return <div className="dk-now__spend" aria-hidden="true" />;
	const b = spend.budget;
	// The headline is everything spent so far: what the ledger has booked and what running agents say they have spent so far.
	const so = (booked: number) => booked + running;
	const pct = b ? Math.max(0, Math.min(1, so(b.usedUsd) / b.limitUsd)) : 0;
	return (
		<div className={cx("dk-now__spend")}>
			{b ? (
				<>
					<p className="dk-now__amount">
						<Cost usd={so(b.usedUsd)} /> <small>of</small>{" "}
						<Cost usd={b.limitUsd} />
					</p>
					{/* biome-ignore lint/a11y/useSemanticElements: a <meter> cannot be drawn in the desk's own style */}
					<div
						className="dk-now__meter"
						role="meter"
						aria-label="Budget used"
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={Math.round(pct * 100)}
						aria-valuetext={`${Math.round(pct * 100)} percent of the budget used`}
					>
						<span style={{ width: `${pct * 100}%` }} />
					</div>
					<p className="dk-now__cap">
						so far{" "}
						{WINDOWS.has(b.window) ? `this ${b.window}` : `per ${b.window}`}, as
						the agents report it
					</p>
					<Booked booked={b.usedUsd} running={running} />
				</>
			) : (
				<>
					<p className="dk-now__amount">
						<Cost usd={so(spend.todayUsd)} />
					</p>
					<p className="dk-now__cap">so far today, as the agents report it</p>
					<Booked booked={spend.todayUsd} running={running} />
				</>
			)}
		</div>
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
			<Cost usd={booked} /> booked, <Cost usd={running} /> from agents still
			running
		</p>
	);
}
