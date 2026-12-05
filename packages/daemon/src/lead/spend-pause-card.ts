import {
	type BudgetUnit,
	holdsSomething,
	type SpendPause,
} from "../budgets.ts";
import {
	coverWords,
	isEstimate,
	NO_PRICE,
	ofItEstimated,
} from "../spend-estimate.ts";
import type { CardFact, CardOption, CardQuote } from "./cards.ts";

/**
 * The words of a spending pause's note. Templates over the pause's own host
 * records: the only data in them are the owner's budget key (set in quotation
 * marks, `budgetName`) and the task's title, which travels as a quotation.
 * Every amount is formatted here by the host, and the sources of a figure stay
 * apart: what the host measured (seen), what mfw estimated where no price was
 * listed, and what the agents' tools reported (told). Each sentence about what
 * is held says exactly what the daemon holds.
 */

interface PauseCardHelpers {
	amount: (n: number, unit: BudgetUnit) => string;
	when: (ms: number) => string;
	budgetName: (key: unknown) => string;
	quote: (
		label: string,
		raw: unknown,
		by: CardQuote["by"],
		max: number,
	) => CardQuote | null;
}

interface PauseCardBody {
	title: string;
	why: string;
	options: CardOption[];
	facts: CardFact[];
	quotes: CardQuote[];
}

/** What a raise offers to add: half the cap again, in whole units. The owner may change it. */
function suggestedRaise(cap: number): number {
	return Math.max(1, Math.ceil(cap / 2));
}

/** A run's own cap, crossed by a run that is no longer going. */
const ended = (p: SpendPause) => p.target === "run" && p.runIds.length === 0;

/** The note's one-line summary, for surfaces that show an item without its card. */
export function spendPauseDetail(p: SpendPause): string {
	if (!holdsSomething(p))
		return "For reading: a finished run used its share. Nothing is held.";
	const what =
		p.target === "run"
			? p.kind === "brain"
				? "one of the lead’s turns reached its own cap"
				: ended(p)
					? "a finished run used its share, and the next run of its task is held"
					: "one run reached its own cap"
			: p.kind === "brain"
				? "the lead’s spending limit was reached"
				: "a spending limit was reached";
	return `Waiting for you: ${what}.`;
}

const BEYOND_RULE =
	"What is reported past a run’s cap is not counted against the shared limit, so the total reported can pass the limit.";

function shareWords(p: SpendPause, h: PauseCardHelpers): string {
	const s = p.share;
	if (!s) return "";
	const whose = p.kind === "brain" ? "A turn’s cap" : "Its cap";
	const part =
		s.fraction === 0.5
			? "half"
			: `${Math.round((s.fraction ?? 1) * 100)} percent`;
	const rule =
		s.rule === "default"
			? `${whose} is by default ${part} of the shared limit`
			: s.rule === "runShare"
				? `${whose} is ${part} of the shared limit, as this budget’s runShare sets`
				: s.rule === "runLimit"
					? `${whose} is the amount this budget’s runLimit sets`
					: `${whose} is the whole limit`;
	const added =
		s.granted > 0 ? `, plus the ${h.amount(s.granted, p.unit)} you added` : "";
	return `${rule}${added}. To change it, set runShare or runLimit for this budget in Settings → Budgets.`;
}

function limitWords(p: SpendPause, h: PauseCardHelpers): string {
	if (!p.limits.lowered) return "";
	return `This limit is ${h.amount(p.cap, p.unit)} because the lead lowered it from your ${h.amount(p.limits.setting, p.unit)}. `;
}

function holdWords(p: SpendPause): string {
	if (p.kind === "brain") {
		return p.target === "run"
			? "The lead starts no new turn until you answer."
			: "The lead starts no new turn until you answer. A turn already going finishes first.";
	}
	if (p.target === "run") {
		if (p.runIds.length > 0)
			return "I asked that run to pause. The current turn finishes first, then it waits for you. Other runs go on.";
		return p.taskId
			? "That run had already ended, so nothing of it is left to pause. What waits is the next run of its task: nothing starts it by itself until you answer. Your own Run button still can. Other work goes on."
			: "That run had already ended and belongs to no task, so nothing is held. This note is for you to read.";
	}
	const hold =
		p.kind === "agent"
			? "Nothing starts by itself on this limit until you answer. A run you start yourself can, after you confirm."
			: "No new run that needs this starts until you answer, one you start yourself included.";
	const n = p.runIds.length;
	if (n === 0) return `${hold} No run that uses it is paused on this desk.`;
	return `${hold} I asked ${n === 1 ? "the run that uses it" : `the ${n} runs that use it`} to pause. The current turn finishes first. I stop nothing unless you ask.`;
}

/** How the estimate in the figures was made, and the rental time it is for. */
function estimateWords(p: SpendPause, h: PauseCardHelpers): string {
	const { estimated, estimateCovers } = p.figures;
	if (!isEstimate(estimated)) return "";
	const how = ` Where ${NO_PRICE} when I charged, I estimated: at the last price it had listed, or, for a Pod it never priced, the most its run may pay.`;
	return estimateCovers
		? `${how} ${coverWords(estimateCovers, h.amount(estimated, "usd"), h.when)}`
		: how;
}

function whyOf(p: SpendPause, h: PauseCardHelpers): string {
	if (p.target === "run")
		return `${holdWords(p)} ${shareWords(p, h)} ${BEYOND_RULE}${estimateWords(p, h)}`;
	const beyond = p.figures.budgetBeyond > 0 ? ` ${BEYOND_RULE}` : "";
	return `${limitWords(p, h)}${holdWords(p)}${beyond}${estimateWords(p, h)}`;
}

function continueOption(p: SpendPause): CardOption {
	const option = (consequence: string): CardOption => ({
		id: "continue_once",
		label: "Continue once",
		consequence,
		done: "Going on, this once.",
	});
	if (!holdsSomething(p))
		return {
			id: "continue_once",
			label: "Got it",
			consequence: "Closes this note. Nothing is held and nothing changes.",
			done: "Noted.",
		};
	if (p.kind === "brain") {
		return option(
			p.target === "run"
				? `The lead goes on. ${BEYOND_RULE}`
				: "The lead takes one more turn, then asks you again.",
		);
	}
	if (p.target === "run") {
		return option(
			p.runIds.length > 0
				? `That run goes on to its end without asking about this cap again. ${BEYOND_RULE}`
				: "Lets the next run of its task start by itself again.",
		);
	}
	const after =
		p.kind === "agent"
			? "nothing else starts by itself on this limit until you raise it or it starts again"
			: "no new run that needs this starts until you raise it or it starts again";
	return option(
		p.runIds.length > 0
			? `The paused runs go on to their end, and ${after}.`
			: `One more run may start. After that, ${after}.`,
	);
}

function raiseOption(p: SpendPause, h: PauseCardHelpers): CardOption {
	const suggested = suggestedRaise(p.cap);
	const base = {
		id: "raise_cap" as const,
		done: "Raised.",
		primary: holdsSomething(p),
		hold: true,
	};
	if (p.target === "run") {
		return {
			...base,
			label: "Raise its cap",
			consequence:
				"Adds your amount to this one run’s cap, so more of what it reports counts against the budget. Your budget settings do not change. If the new cap is reached, I ask again.",
			amount: { suggested, unit: p.unit },
		};
	}
	const { setting, lowered, other } = p.limits;
	const adds = lowered
		? `Adds your amount to the ${h.amount(p.cap, p.unit)} in force. Your own setting of ${h.amount(setting, p.unit)} is never lowered: it goes up only if the new limit passes it.`
		: `Adds your amount to the limit of ${h.amount(p.cap, p.unit)}. Your setting is never lowered: it goes up to the new limit.`;
	const bound =
		other === null
			? ""
			: ` Your other limit of ${h.amount(other, p.unit)} on this budget still applies, and this raise does not change it.`;
	return {
		...base,
		label: "Raise the limit",
		consequence: `${adds}${bound} If the new limit is reached, I ask again.`,
		amount: { suggested, unit: p.unit, cap: p.cap, setting, other },
	};
}

export function spendPauseBody(
	p: SpendPause,
	taskTitle: string | null,
	h: PauseCardHelpers,
): PauseCardBody {
	const n = (v: number) => h.amount(v, p.unit);
	const named = p.kind === "brain" ? null : h.budgetName(p.key);
	const title =
		p.target === "run"
			? p.kind === "brain"
				? "One of the lead’s turns reached its share of a spending limit"
				: !holdsSomething(p)
					? "A finished run used its share of a spending limit"
					: "One run reached its own spending cap"
			: p.kind === "brain"
				? "The lead’s spending limit is reached"
				: `A spending limit is reached: ${named} budget`;

	// Where the figure came from is read first, above the buttons.
	// A machine budget's figures hold every desk's spending, on a note one desk
	// shows. The figures say so themselves: the room above the buttons holds
	// them and the amount field, and no further row. A run's figures are its own.
	const over =
		p.scope === "machine" && p.target === "shared" ? " across all desks" : "";
	const facts: CardFact[] = [
		{
			label: "The host measured",
			value: `${n(p.figures.measured)}${over}`,
			first: true,
		},
		// A figure of its own, and mfw's: never part of what was measured.
		...(isEstimate(p.figures.estimated)
			? [
					{
						label: `My estimate: ${NO_PRICE}`,
						value: `${n(p.figures.estimated)}${over}`,
						first: true as const,
					},
				]
			: []),
		{
			label: "The agents’ tools reported",
			value: `${n(p.figures.told)}${over}`,
			first: true,
		},
	];
	if (p.scope === "machine")
		facts.push({
			label: "This budget counts",
			value: "every desk on this machine",
		});
	if (p.figures.beyond > 0 || p.figures.budgetBeyond > 0) {
		facts.push({
			label: "Total reported including beyond-share",
			value: n(p.figures.reportedTotal),
			first: true,
		});
	}
	if (p.target === "run") {
		facts.push({
			label: p.kind === "brain" ? "That turn’s cap" : "That run’s cap",
			value: n(p.cap),
		});
		if (named) facts.push({ label: "Budget", value: `${named} budget` });
	} else facts.push({ label: "Limit", value: n(p.cap) });
	if (p.figures.beyond > 0) {
		facts.push({
			label: "Reported beyond this run’s share, not counted in the budget",
			value: n(p.figures.beyond),
		});
	}
	facts.push(
		{
			label: "Counted against the budget now",
			value: `${n(p.figures.budgetUsed)} of ${n(p.figures.budgetLimit)}${
				isEstimate(p.figures.budgetEstimated)
					? `; ${ofItEstimated(n(p.figures.budgetEstimated), "my")}`
					: ""
			}`,
		},
		{ label: "The count starts again", value: h.when(p.resetsAt) },
	);

	const options: CardOption[] = [raiseOption(p, h), continueOption(p)];
	if (p.runIds.length > 0) {
		const many = p.runIds.length > 1;
		options.push({
			id: "stop_run",
			label: many ? `Stop the ${p.runIds.length} runs` : "Stop the run",
			consequence: `Stops ${many ? "them" : "it"} now, even in the middle of a step. What ${many ? "they" : "it"} did is kept the way any stopped run’s work is.`,
			done: "I asked for the stop.",
			confirm: true,
		});
	}
	options.push({
		id: "open",
		label: "See the budgets",
		consequence: "Puts the budgets on the lead's screen. Nothing changes.",
		done: "Opened.",
	});

	const task = taskTitle ? h.quote("Task", taskTitle, "agent", 200) : null;
	return {
		title,
		why: whyOf(p, h),
		options,
		facts,
		quotes: task ? [task] : [],
	};
}
