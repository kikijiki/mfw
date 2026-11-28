import { policyDigest, stableJson } from "./check-policy.ts";
import type { ProjectChecks } from "./landing-checks.ts";
import type { ContentAuthor } from "./merge-approval.ts";
import type { VerificationPlan } from "./tasks/types.ts";

/**
 * The checks the OWNER accepted. They are a floor: a change that lands without
 * the owner runs every one of them beside whatever is saved now, so nothing
 * anyone else does can leave one out (`automatic-landing.ts`). Only the owner
 * lowers the floor.
 *
 * For a task it is `required`: what the owner accepted for the task or for the
 * tasks it was made from. It moves when the owner writes the task's checks or
 * approves it. For the project it is the set the owner last accepted for every
 * task, which moves only by the owner's own action on the project's checks:
 * adding the project, saving them in its settings on top of accepted ones, or
 * accepting them where they are shown. Approving a task never moves it.
 */

export type Check = VerificationPlan["checks"][number];

export interface CheckChange {
	at: number;
	by: ContentAuthor;
	/** The task's own plan after this change. */
	to: VerificationPlan | null;
}

export type TaskBaseline = {
	required: Check[];
	/**
	 * The keys of those in `required` that the owner never accepted, as far as
	 * mfw knows: found on a card with no record. They are run like the rest,
	 * and none of them is what lets a change land by itself.
	 */
	unvouched: string[];
	/** The latest changes of the task's own checks: who and when. */
	history: CheckChange[];
	/** The stored row could not be read: what was required cannot be told, so
	 *  the task does not land without the owner. */
	unreadable: boolean;
};

const MAX_CHANGES = 20;
const keep = (changes: CheckChange[]) => changes.slice(-MAX_CHANGES);

export const taskBaselineKey = (taskId: string): string =>
	`checks_baseline:task:${taskId}`;

export const checksOf = (plan: VerificationPlan | null | undefined): Check[] =>
	plan?.checks ?? [];

/** A check as one value, with the defaults a caller may leave unwritten. */
export const checkKey = (check: Check): string =>
	stableJson(
		"run" in check ? { ...check, expect_exit: check.expect_exit ?? 0 } : check,
	);

/** Each check once, in the order first seen. */
export const distinct = (checks: readonly Check[]): Check[] => [
	...new Map(checks.map((c) => [checkKey(c), c])).values(),
];

/** The checks of `of` that `among` does not hold. */
export const missing = (
	of: readonly Check[],
	among: readonly Check[],
): Check[] => {
	const have = new Set(among.map(checkKey));
	return of.filter((c) => !have.has(checkKey(c)));
};

export const planOf = (checks: readonly Check[]): VerificationPlan | null =>
	checks.length > 0
		? { verifier: "deterministic", checks: distinct(checks) }
		: null;

export const noTaskBaseline = (): TaskBaseline => ({
	required: [],
	unvouched: [],
	history: [],
	unreadable: false,
});

/** The stored row; one that is there and is not a baseline cannot be trusted. */
export function readTaskBaseline(value: unknown): TaskBaseline {
	const v = value as Partial<TaskBaseline> | null | undefined;
	if (
		!v ||
		!Array.isArray(v.required) ||
		!v.required.every((c) => c !== null && typeof c === "object") ||
		!Array.isArray(v.history) ||
		typeof v.unreadable !== "boolean" ||
		!Array.isArray(v.unvouched)
	)
		return { ...noTaskBaseline(), unreadable: true };
	return v as TaskBaseline;
}

/** Those the owner accepted, for this task or for one it was made from. */
export const vouched = (baseline: TaskBaseline): Check[] =>
	baseline.required.filter((c) => !baseline.unvouched.includes(checkKey(c)));

/**
 * A card found with no row of its own: one from before this was kept, one
 * written outside mfw, or one whose record was lost between the two writes. A
 * missing record means NOT accepted, whoever wrote the card. What it holds
 * when first seen still becomes its floor, so no later weakening of it goes
 * unnoticed; a floor only ever adds checks to a run.
 */
export const seenBaseline = (plan: VerificationPlan | null): TaskBaseline => {
	const required = distinct(checksOf(plan));
	return { ...noTaskBaseline(), required, unvouched: required.map(checkKey) };
};

/** What a new task takes over from the ones it is made from. */
export interface Inherited {
	checks: Check[];
	/** The keys of those no source had accepted (`TaskBaseline.unvouched`). */
	unvouched: string[];
}

export const nothingInherited = (): Inherited => ({
	checks: [],
	unvouched: [],
});

/**
 * A task as it was created. The owner's checks are required as written; of
 * anyone else's task only what it inherits is.
 */
export function createdBaseline(
	by: ContentAuthor,
	plan: VerificationPlan | null,
	at: number,
	inherited: Inherited = nothingInherited(),
): TaskBaseline {
	const own = by === "owner";
	return {
		...noTaskBaseline(),
		required: distinct(own ? checksOf(plan) : inherited.checks),
		unvouched: own ? [] : inherited.unvouched,
		history: plan === null ? [] : [{ at, by, to: plan }],
	};
}

/**
 * A change the daemon made. By anyone but the owner it leaves the floor where
 * it was. By the owner, what they took off the card leaves the floor and what
 * the card now holds joins it. A check someone else had already taken off was
 * not on the owner's screen, so their edit does not drop it.
 */
export function changedBaseline(
	baseline: TaskBaseline,
	change: {
		at: number;
		by: ContentAuthor;
		from: VerificationPlan | null;
		to: VerificationPlan | null;
	},
): TaskBaseline {
	const { at, by, from, to } = change;
	if (stableJson(from) === stableJson(to)) return baseline;
	const history = keep([...baseline.history, { at, by, to }]);
	if (by !== "owner") return { ...baseline, history };
	const removed = missing(checksOf(from), checksOf(to));
	// What the owner's own card holds was on their screen: theirs now.
	const written = new Set(checksOf(to).map(checkKey));
	return {
		...baseline,
		history,
		unvouched: baseline.unvouched.filter((key) => !written.has(key)),
		required: distinct([
			...missing(baseline.required, removed),
			...checksOf(to),
		]),
	};
}

/** The owner approved the plan they were shown: it is the floor now. */
export const approvedBaseline = (
	baseline: TaskBaseline,
	plan: VerificationPlan | null,
): TaskBaseline => ({
	required: distinct(checksOf(plan)),
	unvouched: [],
	history: baseline.history,
	unreadable: false,
});

// ---------- lineage ----------

/** One task another is being made from: its card's checks and its floor. */
export interface LineageSource {
	plan: VerificationPlan | null;
	baseline: TaskBaseline;
}

/**
 * What a task made by someone other than the owner from other tasks carries:
 * on its card, every check on any of them beside its own; and as its floor,
 * theirs together. One the owner accepted for any source stays accepted.
 */
export function inheritedChecks(
	own: VerificationPlan | null,
	sources: readonly LineageSource[],
): { plan: VerificationPlan | null; inherited: Inherited } {
	const checks = distinct(sources.flatMap((s) => s.baseline.required));
	const accepted = new Set(
		sources.flatMap((s) => vouched(s.baseline)).map(checkKey),
	);
	const inherited = {
		checks,
		unvouched: checks.map(checkKey).filter((key) => !accepted.has(key)),
	};
	const added = missing(
		distinct([...sources.flatMap((s) => checksOf(s.plan)), ...checks]),
		checksOf(own),
	);
	if (added.length === 0) return { plan: own, inherited };
	return {
		plan: {
			verifier: own?.verifier ?? "deterministic",
			checks: [...checksOf(own), ...added],
		},
		inherited,
	};
}

// ---------- the project's checks ----------

export const PROJECT_BASELINE_KEY = "checks_baseline:project";

export type ProjectBaseline = {
	/** The project's checks as the owner last accepted them. */
	checks: ProjectChecks;
	digest: string;
	/** Changes made through the daemon by anyone else since. */
	changes: { at: number; by: ContentAuthor }[];
};

export function readProjectBaseline(value: unknown): ProjectBaseline | null {
	const v = value as Partial<ProjectBaseline> | null | undefined;
	if (!v?.checks || typeof v.digest !== "string") return null;
	if (!Array.isArray(v.changes)) return null;
	return { checks: v.checks, digest: v.digest, changes: v.changes };
}

export const acceptedProject = (checks: ProjectChecks): ProjectBaseline => ({
	checks,
	digest: policyDigest(checks),
	changes: [],
});

/** The owner accepted what the config file holds now, named by its digest. */
export const projectAccepted = (
	baseline: ProjectBaseline | null,
	file: string,
): boolean => baseline !== null && baseline.digest === file;

/**
 * The owner changed the project's checks in the settings. Accepted as written
 * when what they changed was accepted; with nothing accepted yet, only when
 * they wrote every check that results.
 */
export function ownerSetProject(
	baseline: ProjectBaseline | null,
	change: {
		/** The digest of what the config file held before the write. */
		before: string;
		fileChecks: ProjectChecks;
		wroteAll: boolean;
	},
): ProjectBaseline | null {
	const accepts = baseline
		? projectAccepted(baseline, change.before)
		: change.wroteAll;
	return accepts ? acceptedProject(change.fileChecks) : baseline;
}
