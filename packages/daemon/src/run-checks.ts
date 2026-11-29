import { createHash } from "node:crypto";
import type { LandingQuestion } from "./automatic-landing.ts";
import { combinedWith, type Standing, stableJson } from "./check-policy.ts";
import {
	checksOf,
	distinct,
	missing,
	type ProjectBaseline,
	planOf,
	projectAccepted,
	type TaskBaseline,
} from "./checks-baseline.ts";
import {
	CHECK_AUTHORS,
	type LandingChecks,
	revealHidden,
} from "./landing-checks.ts";
import { sanitizeData } from "./lead/quote-data.ts";
import type { ApprovalTask } from "./merge-approval.ts";
import type { VerificationPlan } from "./tasks/types.ts";

/**
 * What a run was judged by, kept with the run, and what a person is shown
 * before approving its work. Whether it may land without a person is
 * `automatic-landing.ts`'s to say.
 */
export type RunChecks = {
	/** When the run started. */
	at: number;
	/** The task's own plan then. */
	task: VerificationPlan | null;
	/** The checks in force then. */
	started: LandingChecks;
	/** What the run's passing verification ran; null until one has. */
	verified: LandingChecks | null;
};

export const runChecksKey = (runId: string): string => `run_checks:${runId}`;

/** A stored record, or null: one that cannot be read says nothing. */
export function readRunChecks(value: unknown): RunChecks | null {
	const v = value as Partial<RunChecks> | null | undefined;
	if (!v?.started || typeof v.at !== "number" || !("task" in v)) return null;
	return {
		at: v.at,
		task: v.task ?? null,
		started: v.started,
		verified: v.verified ?? null,
	};
}

export function startingRunChecks(
	task: Pick<ApprovalTask, "checks" | "taskPlan">,
	at: number,
): RunChecks {
	return { at, task: task.taskPlan, started: task.checks, verified: null };
}

const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);

/** Everything a person's view of a run's checks is built from. */
export interface CheckStanding {
	record: RunChecks | null;
	taskPlan: VerificationPlan | null;
	taskBaseline: TaskBaseline;
	projectBaseline: ProjectBaseline | null;
	/** What the config file holds. */
	policy: Standing;
}

/** One check as it is shown. `value` is data: a command, or a list of paths. */
export interface CheckLine {
	kind: "run" | "files" | "diff" | "prefix";
	value: string;
	/** For `run`: the exit code the command must end with. Never part of
	 *  `value`, where a command could spell it. */
	exit?: number;
}

export function checkLines(checks: LandingChecks): CheckLine[] {
	const lines: CheckLine[] = (checks.plan?.checks ?? []).map((c) =>
		"run" in c
			? { kind: "run", value: c.run, exit: c.expect_exit }
			: "files_exist" in c
				? { kind: "files", value: c.files_exist.join(", ") }
				: { kind: "diff", value: c.diff_against_base ? "yes" : "no" },
	);
	return checks.prefix
		? [{ kind: "prefix", value: checks.prefix }, ...lines]
		: lines;
}

/** Who changed the checks, as the screen names them. */
export type ChangedBy = keyof typeof CHECK_AUTHORS;

/** What a person is shown before approving, and what their approval names. */
export interface CheckPlanView {
	/** Names exactly what is shown: `tasks.approve` takes it back. */
	hash: string;
	/** The saved checks: what runs if this is approved now. */
	willRun: CheckLine[];
	/** The earlier checks, when they are no longer what will run. */
	was: CheckLine[] | null;
	/**
	 * What `was` and `changed` are measured from. `accepted`: approving would
	 * leave out a check the owner accepted. `never`: the owner has accepted no
	 * checks for this project. Otherwise nothing accepted is left out, and the
	 * comparison is with the checks a passing verification ran, or, with none,
	 * those at the start.
	 */
	since: "accepted" | "never" | "verified" | "started";
	changed: boolean;
	/** No record of what the run was verified under exists. */
	unrecorded: boolean;
	/** Whether the project's saved checks are ones the owner accepted. */
	project: "accepted" | "unaccepted";
	/** Who changed them; empty when mfw does not know. */
	changes: { by: ChangedBy; at: number | null }[];
}

export function planHash(
	checks: LandingChecks,
	policiesInForce: readonly string[],
): string {
	return createHash("sha256")
		.update(stableJson([checks, [...policiesInForce].sort()]))
		.digest("hex");
}

type Compared = Pick<CheckPlanView, "since" | "was" | "changes" | "changed">;

/** Who changed the task's own checks since the owner last wrote them. */
function taskChanges(s: CheckStanding): CheckPlanView["changes"] {
	const history = s.taskBaseline.history;
	const mine = history.map((c) => c.by).lastIndexOf("owner");
	const since = history.slice(mine + 1);
	const out: CheckPlanView["changes"] = since.map((c) => ({
		by: c.by,
		at: c.at,
	}));
	// What the daemon did not do itself was done to the files.
	const last = history.at(-1);
	if (last && !same(last.to, s.taskPlan)) out.push({ by: "outside", at: null });
	return out;
}

/** Approving would leave out something the owner accepted: that, against what
 *  would run. Null when it would not. */
function againstAccepted(s: CheckStanding): Compared | null {
	const project = s.projectBaseline;
	if (!project)
		return {
			changed: true,
			since: "never",
			was: null,
			changes: taskChanges(s),
		};
	const saved = combinedWith(s.policy.fileChecks, s.taskPlan);
	const floor = distinct([
		...checksOf(project.checks.mergeChecks),
		...s.taskBaseline.required,
	]);
	const dropped = missing(floor, checksOf(saved.plan));
	const prefixed = project.checks.checkPrefix !== saved.prefix;
	if (dropped.length === 0 && !prefixed && !s.taskBaseline.unreadable)
		return null;
	const projectChanged = !projectAccepted(project, s.policy.file);
	const changes = [
		...taskChanges(s),
		...(projectChanged ? project.changes : []),
	];
	if (changes.length === 0) changes.push({ by: "outside", at: null });
	return {
		changed: true,
		since: "accepted",
		was: checkLines({
			plan: planOf(floor),
			prefix: project.checks.checkPrefix,
		}),
		changes,
	};
}

/** Nothing accepted is left out: how this differs from what the run was under. */
function againstRun(s: CheckStanding): Compared {
	const record = s.record;
	const before = record ? (record.verified ?? record.started) : null;
	const now = combinedWith(s.policy.fileChecks, s.taskPlan);
	const changed = record === null || !same(before, now);
	const changes: CheckPlanView["changes"] = [];
	if (changed && record) {
		const since = s.taskBaseline.history.filter((c) => c.at >= record.at);
		changes.push(...since.map((c) => ({ by: c.by, at: c.at })));
		const last = since.at(-1);
		if (!same(last ? last.to : record.task, s.taskPlan))
			changes.push({ by: "outside", at: null });
		// The task's part is as it was, so the project's differs.
		if (changes.length === 0)
			changes.push(
				projectAccepted(s.projectBaseline, s.policy.file)
					? { by: "owner", at: null }
					: { by: "outside", at: null },
			);
	}
	return {
		changed,
		since: record?.verified ? "verified" : "started",
		was: changed && before ? checkLines(before) : null,
		changes,
	};
}

export function checkPlanView(
	s: CheckStanding,
	policiesInForce: readonly string[],
): CheckPlanView {
	const shown = combinedWith(s.policy.fileChecks, s.taskPlan);
	return {
		hash: planHash(shown, policiesInForce),
		willRun: checkLines(shown),
		unrecorded: s.record === null,
		project: projectAccepted(s.projectBaseline, s.policy.file)
			? "accepted"
			: "unaccepted",
		...(againstAccepted(s) ?? againstRun(s)),
	};
}

const LINE_LABEL: Record<CheckLine["kind"], string> = {
	run: "run",
	files: "files must exist",
	diff: "diff against base",
	prefix: "wrapper",
};

const MAX_QUOTED = 120;
const MAX_LINES = 4;

/** Check lines in a sentence: every value cleaned and inside quotes. */
function quotedLines(lines: readonly CheckLine[]): string {
	if (lines.length === 0) return "no checks";
	const shown = lines.slice(0, MAX_LINES).map((l) => {
		// Outside the quotes, where no command can write it.
		const exit = l.exit === undefined ? "" : ` (must exit ${l.exit})`;
		return `${LINE_LABEL[l.kind]} “${sanitizeData(revealHidden(l.value), MAX_QUOTED)}”${exit}`;
	});
	const more = lines.length - shown.length;
	return `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

const AFTER: Record<CheckPlanView["since"], string> = {
	accepted: "since you last accepted them",
	never: "",
	// "Verified" only where a passing verification is on record.
	verified: "after this run was verified",
	started: "after this run started",
};

/** Every author named once, in the order they first changed the checks. */
function changedBy(changes: readonly { by: ChangedBy }[]): string {
	const who = [...new Set(changes.map((c) => CHECK_AUTHORS[c.by]))];
	return who.length === 0 ? "" : ` Changed by ${who.join(" and ")}.`;
}

/** Said where the project's checks themselves are not accepted as they are. */
const PROJECT_UNACCEPTED =
	"The project’s checks are not ones you accepted. That affects every task in this project: accept them in the project’s settings.";

/** The one sentence a card held for its checks is described by. */
export function checksChangedSentence(view: CheckPlanView): string {
	const said = [
		view.project === "unaccepted" ? PROJECT_UNACCEPTED : null,
		comparedSentence(view),
	];
	return said.filter(Boolean).join(" ");
}

function comparedSentence(view: CheckPlanView): string {
	const now = quotedLines(view.willRun);
	if (view.since === "never")
		return `You have not accepted any checks for this project yet. What would run is ${now}.`;
	if (!view.was)
		return "mfw kept no record of the checks of this run, so read them before you approve.";
	const unchanged = same(view.was, view.willRun);
	if (view.since !== "accepted" && unchanged)
		return view.changed
			? `The checks changed ${AFTER[view.since]}, and changed back: they are ${now}.${changedBy(view.changes)}`
			: `The checks are ${now}.`;
	const was = quotedLines(view.was);
	// A line of prose drops quote marks and cuts long commands.
	const unseen =
		was === now ? " They differ where this line cannot show it." : "";
	return `The checks changed ${AFTER[view.since]}: was ${was}, now ${now}.${unseen}${changedBy(view.changes)}`;
}

/** Why a waiting merge waits for the owner's one answer, in the host's words. */
export const WAITS: Record<
	Extract<LandingQuestion, { scope: "project" }>["why"] | "kept_failed",
	string
> = {
	never_accepted:
		"Waiting for you to accept this project’s checks. One answer covers every task: the project’s settings.",
	prefix_changed:
		"Waiting for you to accept this project’s new check prefix. One answer covers every task: the project’s settings.",
	no_accepted_check:
		"Waiting because no check you accepted would run. Add a check in the project’s settings: that covers every task.",
	kept_failed:
		"Waiting because a project check you accepted, which is no longer saved, did not pass. Accept the saved checks in the project’s settings, or put it back: one answer covers every task.",
};

/** A changed check prefix wraps every check: there is no running both. */
const PREFIX_APART =
	"The check prefix changed, so the old and new checks cannot run side by side.";

/** Said of a task whose own accepted check is gone from it and does not pass. */
export const TASK_CHECK_KEPT_FAILED =
	"A check you accepted for this task is no longer on it, and did not pass on this work, so it waits for you.";

/**
 * The inbox card's sentence for the project's checks: the accepted ones, the
 * saved ones and who changed them.
 */
export function projectChecksSentence(view: {
	state: "accepted" | "changed" | "never";
	now: readonly CheckLine[];
	was: readonly CheckLine[] | null;
	changes: readonly { by: ChangedBy }[];
	waiting: number;
	prefixChanged?: boolean;
}): string {
	const who = changedBy(view.changes);
	const change =
		view.state === "changed"
			? `They were ${quotedLines(view.was ?? [])}, and are now ${quotedLines(view.now)}.${who} ${view.prefixChanged ? PREFIX_APART : "Until you accept the new ones, mfw runs the accepted ones beside them."}`
			: view.state === "never"
				? `You have not accepted them yet. They are ${quotedLines(view.now)}.`
				: `The saved checks are ${quotedLines(view.now)}.`;
	const waiting =
		view.waiting > 0
			? ` ${view.waiting} merge${view.waiting === 1 ? " waits" : "s wait"} for this one answer.`
			: "";
	return `${change}${waiting}`;
}
