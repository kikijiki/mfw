import type { CodexLoginHolder } from "@mfw/core/events";
import type { TaskStatus } from "@mfw/core/types";
import {
	claim,
	type HostEvidence,
	type HostRecordKind,
	RECORDS_FOR,
	renderClaim,
	STRONG_WORDS,
	type StrongWord,
} from "../claims.ts";
import { type CancelCause, cancelSentence } from "../merge-approval.ts";
import type { TaskRecord } from "../tasks/index.ts";
import { isOpen } from "../tasks/slim.ts";
import type { VerificationCheck } from "../tasks/types.ts";
import { clip, deskNodeState, type PlanRun } from "./plan.ts";
import {
	quoteData,
	sanitizeBlock,
	sanitizeData,
	sanitizeLabel,
} from "./quote-data.ts";
import {
	lastTried,
	leadingRun,
	type OpenRunPhase,
	runPhase,
} from "./run-phase.ts";
import {
	type DeskNodeState,
	type DeskTask,
	NODE_REF,
	TASK_BODY_MAX,
	TASK_EDGES_MAX,
	type TaskBody,
	type TaskEdge,
	type TaskFact,
} from "./types.ts";

/**
 * Cut to at most `max` UTF-16 units (what the output schema counts), never
 * leaving half of a surrogate pair. The caps in `quote-data.ts` count code
 * points, so an emoji-heavy line can still be twice as long in units.
 */
function u(text: string, max: number): string {
	if (text.length <= max) return text;
	let cut = text.slice(0, max - 1);
	if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
	return `${cut.trimEnd()}…`;
}

/** The strong word whose only proof is this kind of host record (found by its records, never spelled here). */
const wordFor = (kind: HostRecordKind): StrongWord | undefined =>
	STRONG_WORDS.find(
		(w) => RECORDS_FOR[w].length === 1 && RECORDS_FOR[w][0] === kind,
	);

/**
 * `lead.task` (LEAD-PLAN 3.3): one card, read. A fold over host records the
 * caller has already read; it reads nothing itself and never throws.
 *
 * Who is speaking decides the class of every fact, and the class is set here,
 * by the template, never by the text:
 *  - `host-observed` (seen): the board's own record, the run table, the
 *    verifier's events, the merge record;
 *  - `agent-reported` (told): what an agent said or reported (its question,
 *    its cost, its transcript) and the card's own checklist;
 *  - `inference` (my read): the lead's standing intent, guarded.
 * Text that someone else wrote is only ever a `quote` or a label; it is cleaned
 * by `quote-data.ts`, so it cannot speak in the host's voice.
 */

/** A run of this card, as far as the screen needs it. */
export interface TaskRunInput {
	id: string;
	label: string;
	model: string;
	state: string;
	activity: string | null;
	startedAt: number;
	finishedAt: number | null;
	costUsd: number | null;
	/** The agent's open question, when its activity says it is waiting for an answer. */
	question: string | null;
	/** Who has the Codex login its review waits for; absent when it waits for none. */
	waits?: CodexLoginHolder | null;
	/** Its landing keeps failing. */
	stuck?: boolean;
}

export interface TaskVerifyInput {
	runId: string | null;
	checks: readonly { check: string; passed: boolean; detail?: string }[];
}

export interface TaskStepInput {
	at: number | null;
	name: string;
	detail: string;
	ok: boolean | null;
}

export interface TaskHistoryInput {
	seq: number;
	at: number;
	kind: DeskTask["history"]["rows"][number]["kind"];
	/** Set for a cancelled landing whose cause is one the host knows. */
	cause: CancelCause | null;
	from: string | null;
	to: string | null;
	actor: string | null;
	reason: string | null;
}

export interface TaskInput {
	now: number;
	rec: TaskRecord;
	/** Every card on the board: the ends of its dependency edges and its parents. */
	records: readonly TaskRecord[];
	/** Live runs across the board, for the state of the cards it is tied to. */
	live: readonly PlanRun[];
	failedTaskIds: ReadonlySet<string>;
	held: ReadonlyMap<string, string>;
	/** This card's runs, newest first, one page; with the totals. */
	runs: {
		rows: readonly TaskRunInput[];
		total: number;
		failed: number;
		/** The card's live runs, newest first (all of them, not a page). */
		live: readonly TaskRunInput[];
	};
	verify: TaskVerifyInput;
	evidence: HostEvidence;
	steps: { runId: string | null; rows: readonly TaskStepInput[] };
	history: { rows: readonly TaskHistoryInput[]; total: number };
	intent: { rationale: string; at: number } | null;
	/** Set when the card's newest merge record is a cancellation. A cause code:
	 *  the sentence is written here, never read from the record. */
	cancelledLanding?: { cause: CancelCause; runId: string | null } | null;
	hasBody: boolean;
	historyLimit: number;
	runsLimit: number;
}

const nf = (n: number) => n.toLocaleString("en-US");

const NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six"];
const count = (n: number, one: string, many = `${one}s`) =>
	`${NUMBER_WORDS[n] && n > 0 && n < 7 ? NUMBER_WORDS[n] : nf(n)} ${n === 1 ? one : many}`;

/** The state of a card from the host's own records, the way the plan reads it. */
function stateOf(
	rec: TaskRecord,
	live: readonly PlanRun[],
	failed: ReadonlySet<string>,
	held: ReadonlyMap<string, string>,
): DeskNodeState | null {
	return deskNodeState({
		status: rec.status,
		runs: live.filter((r) => r.taskId === rec.id),
		held: held.has(rec.id),
		latestRunFailed: failed.has(rec.id),
	});
}

function edgeOf(
	id: string,
	rec: TaskRecord | undefined,
	live: readonly PlanRun[],
	failed: ReadonlySet<string>,
	held: ReadonlyMap<string, string>,
): TaskEdge {
	if (!rec) return { id, title: clip(id, 100), state: null };
	return {
		id,
		title: clip(rec.file.frontmatter.title) || id,
		state: stateOf(rec, live, failed, held),
	};
}

const humanMinutes = (ms: number): string => {
	const m = Math.max(0, Math.round(ms / 60_000));
	if (m < 1) return "less than a minute";
	if (m < 60) return count(m, "minute");
	const h = Math.floor(m / 60);
	const rest = m % 60;
	return rest === 0
		? count(h, "hour")
		: `${count(h, "hour")} ${count(rest, "minute")}`;
};

/** Open prerequisites of the card that exist on the board. */
function openAfter(
	rec: TaskRecord,
	byId: ReadonlyMap<string, TaskRecord>,
): number {
	let n = 0;
	for (const id of rec.file.frontmatter.depends_on) {
		const d = byId.get(id);
		if (d && isOpen(d.status)) n++;
	}
	return n;
}

/** The open run a card with no agent at work speaks of. */
interface OpenRunSaid {
	phase: OpenRunPhase;
	/** `review_wait`: who had the Codex login when mfw last tried. */
	holder?: CodexLoginHolder | null;
}

/**
 * A card with an open run and no agent counted at work. Each is true of the
 * host's records as they stand: nothing here says what happens next.
 */
function unfinishedLine(open: OpenRunSaid | null): string {
	if (open?.phase === "review_wait" && open.holder)
		return `Its run is waiting to be reviewed: ${lastTried(open.holder)}.`;
	if (open?.phase === "starting") return "A run on it is starting.";
	if (open?.phase === "merging") return "Its run is in the merge queue.";
	if (open?.phase === "stuck")
		return "Landing its work keeps failing: see the note on the desk.";
	return "mfw is wrapping up its run.";
}

/**
 * The one plain line, in the host's words. `in_progress` with no run says so
 * plainly: the board's status is not the same as work happening.
 */
export function taskLine(
	state: DeskNodeState,
	status: TaskStatus,
	openDeps: number,
	failedRuns: number,
	open: OpenRunSaid | null = null,
): string {
	switch (state) {
		case "held":
			return "It is waiting for you.";
		case "live":
			return "An agent is at work on it.";
		case "unfinished":
			return unfinishedLine(open);
		case "idle":
			return "Marked in progress, nothing running.";
		case "failed":
			return failedRuns > 1
				? "The latest run failed, and so did earlier ones."
				: "The latest run failed.";
		case "blocked":
			return "It is blocked.";
		case "review":
			return "It is waiting for a review.";
		case "done":
			return "It is finished.";
		case "drafting":
			return "It is still being drafted.";
		case "wait":
			if (openDeps > 0) return `Waiting on ${count(openDeps, "card")}.`;
			return status === "backlog"
				? "Parked in the backlog."
				: "Ready. Nothing is working on it yet.";
		default:
			return "It is on the board.";
	}
}

const fact = (
	claimClass: TaskFact["claim"],
	text: string,
	quote: string | null = null,
	ref?: string,
): TaskFact => ({
	claim: claimClass,
	text: u(text, 240),
	quote: quote ? u(quote, 400) : null,
	...(ref && NODE_REF.test(ref) ? { ref } : {}),
});

/** Who moved a card, in four words, never a raw name. */
export function moverOf(
	actor: string | null,
): "owner" | "lead" | "host" | "other" {
	if (actor === "human") return "owner";
	if (actor === "brain") return "lead";
	if (
		actor === "scheduler" ||
		actor === "verifier" ||
		actor === "watchdog" ||
		actor === "boot"
	)
		return "host";
	return "other";
}

/** The label of a check, as the verifier records it. */
function describeCheck(check: VerificationCheck): string {
	if ("run" in check) return `run: ${check.run}`;
	if ("files_exist" in check)
		return `files_exist: ${check.files_exist.join(", ")}`;
	return `diff_against_base: ${check.diff_against_base}`;
}

function checkRows(
	rec: TaskRecord,
	verify: TaskVerifyInput,
): DeskTask["checks"]["items"] {
	const plan = rec.file.frontmatter.verification;
	if (!plan) return [];
	const byLabel = new Map(verify.checks.map((c) => [c.check, c]));
	return plan.checks.slice(0, 20).map((c) => {
		const seen = byLabel.get(describeCheck(c));
		const kind = "run" in c ? "run" : "files_exist" in c ? "files" : "diff";
		const raw =
			"run" in c ? c.run : "files_exist" in c ? c.files_exist.join(", ") : "";
		return {
			kind,
			detail: u(sanitizeData(raw, 400), 400),
			result: seen ? (seen.passed ? "passed" : "failed") : "not_run",
			output:
				seen && !seen.passed && seen.detail
					? u(sanitizeBlock(seen.detail, 400), 400) || null
					: null,
		};
	});
}

/** A strong word the host can vouch for on this card, as a fact; none when it has no record. */
function backed(
	evidence: HostEvidence,
	word: StrongWord,
	id: string,
	lead: string,
): TaskFact | null {
	const subject = { kind: "task" as const, id };
	const backing = evidence.backing(word, subject);
	if (!backing) return null;
	const rc = renderClaim(claim(word, subject, backing));
	return fact(rc.class, `${lead} ${rc.text}`);
}

export function buildTask(i: TaskInput): DeskTask {
	const { rec, now } = i;
	const fm = rec.file.frontmatter;
	const byId = new Map(i.records.map((r) => [r.id, r]));
	const state = stateOf(rec, i.live, i.failedTaskIds, i.held) ?? "wait";
	const openDeps = openAfter(rec, byId);

	// Its place: the parent chain, outermost first, never looping.
	const place: DeskTask["task"]["place"] = [];
	const seen = new Set([rec.id]);
	for (
		let p = fm.parent ? byId.get(fm.parent) : undefined;
		p && !seen.has(p.id) && place.length < 6;
		p = p.file.frontmatter.parent
			? byId.get(p.file.frontmatter.parent)
			: undefined
	) {
		seen.add(p.id);
		place.unshift({ id: p.id, title: clip(p.file.frontmatter.title) || p.id });
	}

	// Both ends of the dependency edges, newest id order, capped.
	const after = fm.depends_on.map((id) =>
		edgeOf(id, byId.get(id), i.live, i.failedTaskIds, i.held),
	);
	const dependents = i.records
		.filter((r) => r.file.frontmatter.depends_on.includes(rec.id))
		.sort((a, b) => a.num - b.num);
	const before = dependents.map((r) =>
		edgeOf(r.id, r, i.live, i.failedTaskIds, i.held),
	);

	const liveHere = i.runs.live;
	const newestLive = liveHere[0] ?? null;
	// Who is on it now: the newest run with an agent at work, if any.
	const atWork = liveHere.find((r) => runPhase(r) === "working") ?? null;
	const speaksOf = leadingRun(liveHere);
	const facts: TaskFact[] = [];

	// seen: the host's own records.
	if (newestLive) {
		facts.push(
			fact(
				"host-observed",
				`A run started ${humanMinutes(now - newestLive.startedAt)} ago and is still open`,
				null,
				`run:${newestLive.id}`,
			),
		);
	}
	if (i.runs.total > 0) {
		facts.push(
			fact(
				"host-observed",
				i.runs.failed > 0
					? `${count(i.runs.total, "run")} so far, ${nf(i.runs.failed)} of them failed`
					: `${count(i.runs.total, "run")} so far, none of them failed`,
			),
		);
	} else if (state === "idle") {
		facts.push(
			fact(
				"host-observed",
				"No run exists for it. The board says in progress.",
			),
		);
	} else {
		facts.push(fact("host-observed", "No run has been started for it."));
	}
	if (fm.status === "blocked" && fm.blocked_reason) {
		facts.push(
			fact(
				"agent-reported",
				"The reason given for blocking it",
				quoteData(fm.blocked_reason, 240),
			),
		);
	}
	if (i.verify.checks.length > 0) {
		const ok = i.verify.checks.filter((c) => c.passed).length;
		facts.push(
			fact(
				"host-observed",
				`The host ran ${count(i.verify.checks.length, "check")} on the latest run: ${nf(ok)} passed`,
				null,
				i.verify.runId ? `run:${i.verify.runId}` : undefined,
			),
		);
	}
	for (const kind of ["verification", "merge"] as const) {
		const word = wordFor(kind);
		const f = word
			? backed(i.evidence, word, rec.id, "The host's records have it as")
			: null;
		if (f) facts.push(f);
	}

	if (i.cancelledLanding) {
		facts.push(
			fact(
				"host-observed",
				cancelSentence(i.cancelledLanding.cause),
				null,
				i.cancelledLanding.runId
					? `run:${i.cancelledLanding.runId}`
					: undefined,
			),
		);
	}

	// told: what an agent said.
	for (const r of liveHere) {
		if (!r.question) continue;
		facts.push(
			fact(
				"agent-reported",
				"The agent is asking",
				quoteData(r.question, 400),
				`run:${r.id}`,
			),
		);
		break;
	}
	const spent = [
		...i.runs.rows,
		...liveHere.filter((l) => !i.runs.rows.some((r) => r.id === l.id)),
	]
		.map((r) => r.costUsd ?? 0)
		.reduce((a, b) => a + b, 0);
	if (spent > 0) {
		facts.push(
			fact(
				"agent-reported",
				`The agents report $${spent.toFixed(2)} spent on its runs`,
			),
		);
	}
	const criteria = rec.file.criteria;
	const met = criteria.filter((c) => c.checked).length;
	if (criteria.length > 0) {
		facts.push(
			fact(
				"agent-reported",
				`Its checklist has ${nf(met)} of ${nf(criteria.length)} ticked, by whoever ticked them`,
			),
		);
	}

	// my read: the lead's standing intent.
	const intent = i.intent
		? fact(
				"inference",
				"My read",
				quoteData(i.intent.rationale, 300, "lead") || null,
			)
		: null;

	const stepsRows = i.steps.rows.slice(-6);
	return {
		asOf: now,
		task: {
			id: rec.id,
			title: clip(fm.title) || rec.id,
			status: fm.status,
			type: fm.type,
			priority: fm.priority,
			size: fm.size,
			state,
			place,
			labels: fm.labels
				.slice(0, 10)
				.map((l) => u(sanitizeLabel(l), 40))
				.filter((l) => l !== ""),
			owner: atWork
				? {
						runId: atWork.id,
						label: u(sanitizeLabel(atWork.label), 200),
						model: u(sanitizeLabel(atWork.model), 100),
						activity: atWork.activity
							? u(sanitizeLabel(atWork.activity), 40)
							: null,
					}
				: null,
			children: i.records.filter((r) => r.file.frontmatter.parent === rec.id)
				.length,
		},
		line: {
			text: taskLine(
				state,
				fm.status,
				openDeps,
				i.runs.failed,
				speaksOf
					? { phase: speaksOf.phase, holder: speaksOf.run.waits ?? null }
					: null,
			),
			claim: "host-observed",
		},
		facts: facts.slice(0, 24),
		intent: intent?.quote ? intent : null,
		criteria: {
			total: criteria.length,
			met,
			items: criteria.slice(0, 40).map((c) => ({
				text: u(sanitizeLabel(c.text), 400),
				checked: c.checked,
			})),
		},
		checks: {
			verifier: fm.verification
				? u(sanitizeLabel(fm.verification.verifier), 40)
				: null,
			items: checkRows(rec, i.verify),
			runId: i.verify.runId,
		},
		deps: {
			after: after.slice(0, TASK_EDGES_MAX),
			afterTotal: after.length,
			before: before.slice(0, TASK_EDGES_MAX),
			beforeTotal: before.length,
		},
		runs: {
			rows: i.runs.rows.slice(0, i.runsLimit).map((r) => ({
				runId: r.id,
				label: u(sanitizeLabel(r.label), 200),
				model: u(sanitizeLabel(r.model), 100),
				state: u(sanitizeLabel(r.state), 40),
				activity: r.activity ? u(sanitizeLabel(r.activity), 40) : null,
				startedAt: r.startedAt,
				finishedAt: r.finishedAt,
				costUsd: r.costUsd,
				live: liveHere.some((l) => l.id === r.id),
				waits: r.waits ?? null,
			})),
			total: i.runs.total,
			failed: i.runs.failed,
		},
		steps: {
			runId: i.steps.runId,
			rows: stepsRows.map((s) => ({
				at: s.at,
				name: u(quoteData(s.name, 60), 60),
				detail: u(quoteData(s.detail, 160), 160),
				ok: s.ok,
			})),
		},
		history: {
			rows: i.history.rows.slice(0, i.historyLimit).map((h) => ({
				seq: h.seq,
				at: h.at,
				kind: h.kind,
				cause: h.cause,
				from: h.from ? u(sanitizeLabel(h.from), 40) : null,
				to: h.to ? u(sanitizeLabel(h.to), 40) : null,
				by: moverOf(h.actor),
				reason: h.reason ? u(quoteData(h.reason, 240), 240) || null : null,
			})),
			total: i.history.total,
		},
		hasBody: i.hasBody,
	};
}

/** The body and the spec, cleaned and cut. A longer text says so instead of arriving whole. */
export function buildBody(texts: { body: string; spec: string }): TaskBody {
	const section = (kind: "body" | "spec", raw: string) => {
		const chars = Array.from(raw).length;
		const cleaned = sanitizeBlock(raw, TASK_BODY_MAX);
		return {
			kind,
			text: cleaned,
			chars,
			truncated: chars > TASK_BODY_MAX || cleaned.endsWith("…"),
		};
	};
	return {
		sections: [section("body", texts.body), section("spec", texts.spec)].filter(
			(s) => s.text !== "",
		),
	};
}
