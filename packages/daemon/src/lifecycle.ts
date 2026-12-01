import type { ProjectDbHandle } from "@mfw/db/client";
import { appendEvent, type EventBus } from "@mfw/db/eventlog";
import type { PersonStatusActor } from "./auth/actor.ts";
import { git } from "./git.ts";
import { PLAIN } from "./lead/plain-errors.ts";
import type { Logger } from "./log.ts";
import { endedByOwner } from "./owner-decision.ts";
import type { RefusalFix } from "./refusal-fix.ts";
import type { RunRegistry, RunRow } from "./run-registry.ts";
import { createRunWorkspace } from "./run-workspace/factory.ts";
import type { WipArchive } from "./run-workspace/run-workspace.ts";
import {
	isPersonCall,
	runHoldsClaim,
	type StatusActor,
	type TaskService,
} from "./task-service.ts";

/**
 * Lifecycle safety: nothing a human does from the UI
 * destroys run work without first saving it to a `wip/` branch, and a task is
 * not closed while its branch holds work that never landed.
 */

/** Run states in which the run still owns its workspace and branch. */
const LIVE_RUN_STATES = new Set<string>([
	"starting",
	"running",
	"ended",
	"finalizing",
	"merging",
]);

/** The newest run of a task holds commits the integration branch lacks. */
export interface UnmergedBranch {
	runId: string;
	branch: string;
	baseSha: string;
	tip: string;
	workspacePath: string;
	/** Commits on the branch that are not on the integration branch. */
	ahead: number;
	integrationBranch: string;
	/**
	 * Set when the run's work could not be read, so nobody can say whether it
	 * landed: the importer's failure class, or `not_imported`. `tip` and
	 * `ahead` then say nothing, and a discard keeps the clone.
	 */
	unreadable?: string;
}

export type { RefusalFix };

/**
 * A human tried to close (done/archived) a task whose newest branch has work
 * that never merged. Closing would leave that work stranded on a branch no
 * screen points at any more.
 */
export class TaskUnmergedError extends Error {
	readonly fix: RefusalFix;
	constructor(
		readonly taskId: string,
		readonly unmerged: UnmergedBranch,
	) {
		// Screens and tokens are sent these words: no run id and no path of this
		// host. The facts are in `unmerged`.
		super(unmerged.unreadable ? PLAIN.closeUnreadable : PLAIN.closeUnmerged);
		this.name = "TaskUnmergedError";
		this.fix = {
			kind: "ui",
			text: unmerged.unreadable
				? `Closing it again with “discard” closes the card and keeps the run’s clone: nothing is saved to a wip/ branch and nothing is deleted.`
				: `Approve it from Review to land it, or close it again with “discard”, which first saves the work to a wip/ branch.`,
		};
	}
}

/** Discarding a run that still owns its workspace would pull it from under the agent. */
export class RunLiveError extends Error {
	readonly fix: RefusalFix;
	constructor(
		readonly runId: string,
		readonly state: string,
	) {
		super(
			`run ${runId} is ${state}; a live run's workspace cannot be discarded`,
		);
		this.name = "RunLiveError";
		this.fix = {
			kind: "ui",
			text: `Stop run ${runId} (Agents → Stop) and wait for it to finish finalizing, then discard again.`,
		};
	}
}

export interface DiscardResult {
	runId: string;
	archive: WipArchive | null;
	removed: boolean;
	/** The clone is kept: it holds work that could not be saved. */
	unsaved?: true;
}

export class LifecycleService {
	constructor(
		private readonly deps: {
			handle: ProjectDbHandle;
			bus: EventBus;
			registry: RunRegistry;
			tasks: TaskService;
			projectRoot: string;
			integrationBranch: string;
			log: Logger;
		},
	) {}

	/**
	 * The task's newest run with a branch, if that branch has commits beyond
	 * its base which the integration branch does not contain. Older runs are
	 * superseded attempts and never block a close.
	 */
	async unmergedBranch(taskId: string): Promise<UnmergedBranch | null> {
		// Only task runs produce the task's mergeable code: a draft's plan runs
		// and regression repairs do not decide whether the task can close.
		const runs = await this.deps.registry.list({ taskId, kinds: ["task"] });
		const newest = runs
			.filter((run) => run.branch && run.baseSha)
			.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];
		if (!newest?.branch || !newest.baseSha) return null;
		const root = this.deps.projectRoot;
		const integration = newest.integrationBranch ?? this.deps.integrationBranch;
		// The run's work is what the host imported from its clone.
		const workspace = createRunWorkspace(root);
		const path = this.workspacePathOf(newest);
		const fetched = await workspace.fetchResult({
			path,
			branch: newest.branch,
			baseSha: newest.baseSha,
		});
		const sha = fetched.sha;
		// With no clone, or one whose record says no work is missing from the
		// project, there is nothing to strand. Otherwise "the host holds
		// nothing" (or an older result of it) is not "there is nothing".
		const untaken = await workspace.untakenWork({ path });
		if (untaken !== null) {
			return {
				runId: newest.id,
				branch: newest.branch,
				baseSha: newest.baseSha,
				tip: "",
				workspacePath: path,
				ahead: 0,
				integrationBranch: integration,
				unreadable: fetched.failure ?? untaken,
			};
		}
		if (!sha) return null;
		if (sha === newest.baseSha) return null; // nothing to strand
		const merged = await git(
			["merge-base", "--is-ancestor", sha, `refs/heads/${integration}`],
			root,
		);
		if (merged.exitCode === 0) return null;
		if (merged.exitCode !== 1) {
			// Fail closed: an unanswerable question is not proof the work landed.
			throw new Error(
				`could not tell whether ${newest.branch} is merged: ${merged.stderr || merged.stdout}`,
			);
		}
		const count = await git(
			["rev-list", "--count", `refs/heads/${integration}..${sha}`],
			root,
		);
		return {
			runId: newest.id,
			branch: newest.branch,
			baseSha: newest.baseSha,
			tip: sha,
			workspacePath: this.workspacePathOf(newest),
			ahead: Number.parseInt(count.stdout, 10) || 1,
			integrationBranch: integration,
		};
	}

	/**
	 * Save a non-live run's work to `wip/<task>-<run>`, then remove its
	 * workspace and quarantine refs. Refuses a live run, and a run whose cleanup is still pending
	 * (it still owns its writers).
	 */
	async discardRun(
		runId: string,
		actor: StatusActor,
		reason = "discarded",
	): Promise<DiscardResult> {
		const run = await this.deps.registry.get(runId);
		if (!run) throw new Error(`unknown run ${runId}`);
		// The owner discarding the work they decided on ends the decision
		// (`owner-decision.ts`); another run's work is not what it is about.
		return endedByOwner(
			this.deps.handle,
			actor === "human" && run.taskId ? [run.taskId] : [],
			() => this.discardRunHeld(run, actor, reason),
			{ keeps: (decision) => decision.runId !== runId },
		);
	}

	private async discardRunHeld(
		run: RunRow,
		actor: StatusActor,
		reason: string,
	): Promise<DiscardResult> {
		const runId = run.id;
		if (LIVE_RUN_STATES.has(run.state))
			throw new RunLiveError(runId, run.state);
		if (await this.deps.registry.hasPendingCleanup(runId)) {
			throw new RunLiveError(runId, "still cleaning up");
		}
		if (run.taskId) {
			const task = await this.deps.tasks.get(run.taskId);
			if (runHoldsClaim(task, run)) {
				throw new RunLiveError(runId, "still holding its task claim");
			}
		}
		// Discarded work is withdrawn work: refused while it is landing.
		await this.deps.tasks.mergeGuard?.cancelForRun(
			runId,
			"discarded",
			isPersonCall(actor) ? actor : "host",
		);
		if (!run.branch || !run.baseSha) {
			return { runId, archive: null, removed: false };
		}
		const { archive, removed, unsaved } = await createRunWorkspace(
			this.deps.projectRoot,
		).discard(
			{
				path: this.workspacePathOf(run),
				branch: run.branch,
				baseSha: run.baseSha,
			},
			{ runId, taskId: run.taskId },
		);
		if (unsaved) {
			// Nothing was saved and nothing removed: the pointer to the clone
			// stays, and no event claims an archive.
			this.deps.log.warn(
				{ runId, taskId: run.taskId, actor },
				"run workspace kept: its work could not be saved",
			);
			return { runId, archive: null, removed: false, unsaved: true };
		}
		if (run.taskId) {
			const task = await this.deps.tasks.get(run.taskId);
			if (task?.preservedBranch === run.branch) {
				await this.deps.tasks.clearPreservedWorkspace(run.taskId);
			}
		}
		const event = await this.deps.handle.withTx((tx) =>
			appendEvent(tx, {
				type: "run.wip_archived",
				runId,
				...(run.taskId ? { taskId: run.taskId } : {}),
				payload: {
					ref: archive?.ref ?? null,
					sha: archive?.sha ?? null,
					actor,
					reason,
				},
			}),
		);
		this.deps.bus.publish([event]);
		this.deps.log.info(
			{ runId, taskId: run.taskId, wip: archive?.ref ?? null, actor },
			"run workspace discarded",
		);
		return { runId, archive, removed };
	}

	/**
	 * Discard every non-live run of a task that still has a branch. Refuses
	 * (before touching anything) while any of its runs is live.
	 */
	async discardTask(
		taskId: string,
		actor: PersonStatusActor,
	): Promise<DiscardResult[]> {
		return this.deps.tasks.withdrawing(taskId, () =>
			this.discardTaskHeld(taskId, actor),
		);
	}

	private async discardTaskHeld(
		taskId: string,
		actor: PersonStatusActor,
	): Promise<DiscardResult[]> {
		const runs = (await this.deps.registry.list({ taskId })).filter(
			(run) => run.branch,
		);
		for (const run of runs) {
			if (LIVE_RUN_STATES.has(run.state)) {
				throw new RunLiveError(run.id, run.state);
			}
		}
		await this.deps.tasks.refuseIfJustLanded(taskId);
		await this.deps.tasks.mergeGuard?.cancelForTask(taskId, "discarded", actor);
		const results: DiscardResult[] = [];
		for (const run of runs) {
			const path = this.workspacePathOf(run);
			const workspace = createRunWorkspace(this.deps.projectRoot);
			const result = await workspace.fetchResult({
				path,
				branch: run.branch as string,
				baseSha: run.baseSha ?? "",
			});
			const registered = (await workspace.list()).includes(path);
			if (result.sha === null && !registered) continue;
			results.push(await this.discardRun(run.id, actor, "task discarded"));
		}
		return results;
	}

	private workspacePathOf(run: RunRow): string {
		return (
			run.workspacePath ??
			createRunWorkspace(this.deps.projectRoot).paths(run.id).workPath
		);
	}
}
