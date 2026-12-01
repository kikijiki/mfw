import {
	type Check,
	checksOf,
	missing,
	type ProjectBaseline,
	planOf,
	type TaskBaseline,
	vouched,
} from "./checks-baseline.ts";
import type { LandingChecks, ProjectChecks } from "./landing-checks.ts";
import type { VerificationPlan } from "./tasks/types.ts";

/**
 * THE one rule for a change that lands without the owner's click. Every such
 * landing passes it when it is queued, when the queue picks it up and again
 * where the branch moves (`MergeQueue`).
 *
 * A change lands by itself only when all of these hold:
 *
 * (a) it runs and passes every check the owner accepted: the project's, and
 *     the task's floor (`required`: accepted for it or for what it was made
 *     from). Someone removing or weakening one does not take it out of the run;
 * (b) at least one accepted check is among them;
 * (c) it also runs every check saved now, the project's as the config file
 *     holds them and the task's as its card does, so an addition only makes
 *     landing stricter and a replaced set never runs alone.
 *
 * What cannot be run together, or told, goes to the owner. Asking is rare and
 * asked once: a `project` question is answered by one action that covers every
 * waiting merge, a `task` question by approving that task.
 */

export type LandingQuestion =
	/** Nobody has accepted this project's checks yet. */
	| { scope: "project"; why: "never_accepted" }
	/** The saved check prefix is not the accepted one: old and new cannot run
	 *  side by side. */
	| { scope: "project"; why: "prefix_changed" }
	/** No check the owner accepted would run. */
	| { scope: "project"; why: "no_accepted_check" }
	/** What the task requires cannot be read. */
	| { scope: "task"; why: "unreadable" }
	/** The task has a decision of the owner's (`owner-decision.ts`), which
	 *  `MergeQueue.decide` asks before this rule. */
	| { scope: "task"; why: "owners_decision" };

export type LandingDecision =
	| { ask: LandingQuestion }
	| {
			ask: null;
			/** Exactly what the queue runs on the merge commit. */
			run: LandingChecks;
			/**
			 * Accepted checks that are no longer saved, and are run all the same.
			 * One of these failing means the owner has to say whether it still
			 * counts; passing, they cost nobody anything.
			 */
			kept: { project: Check[]; task: Check[] };
	  };

export interface LandingFacts {
	projectBaseline: ProjectBaseline | null;
	/** The project's checks as the config file holds them now. */
	saved: ProjectChecks;
	/** The task's own checks and floor; null for the host's own job. */
	task: { plan: VerificationPlan | null; baseline: TaskBaseline } | null;
}

export function automaticLanding(facts: LandingFacts): LandingDecision {
	const { projectBaseline, saved, task } = facts;
	const ask = (question: LandingQuestion): LandingDecision => ({
		ask: question,
	});
	if (!projectBaseline) return ask({ scope: "project", why: "never_accepted" });
	if (task?.baseline.unreadable)
		return ask({ scope: "task", why: "unreadable" });
	if (projectBaseline.checks.checkPrefix !== saved.checkPrefix)
		return ask({ scope: "project", why: "prefix_changed" });
	const accepted = checksOf(projectBaseline.checks.mergeChecks);
	const required = task?.baseline.required ?? [];
	if (accepted.length + (task ? vouched(task.baseline).length : 0) === 0)
		return ask({ scope: "project", why: "no_accepted_check" });
	const savedProject = checksOf(saved.mergeChecks);
	const own = checksOf(task?.plan);
	return {
		ask: null,
		run: {
			// The saved checks first, in their order, then what is only accepted.
			plan: planOf([...savedProject, ...own, ...accepted, ...required]),
			prefix: saved.checkPrefix,
		},
		kept: {
			project: missing(accepted, savedProject),
			task: missing(required, [...own, ...savedProject]),
		},
	};
}
