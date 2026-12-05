import { filesOutsideOwns } from "@mfw/core/ownership";
import type { ProjectDbHandle } from "@mfw/db/client";
import { listReviewVerdicts, type ReviewVerdictRow } from "@mfw/db/outcomes";
import {
	decisions,
	events,
	type MergeJobState,
	reviewComments,
	runs,
} from "@mfw/db/schema";
import { and, desc, eq } from "drizzle-orm";
import { ChangeNotApprovableError } from "./change-not-approvable.ts";
import { type StandingPick, standingPick } from "./group-pick.ts";
import {
	type BlockedBy,
	blockedBy,
	type LandingBlock,
} from "./landing-block.ts";
import { PLAIN } from "./lead/plain-errors.ts";
import { quoteBlock } from "./lead/quote-data.ts";
import type { QueuePause } from "./lead/red-hold.ts";
import type { Logger } from "./log.ts";
import { type CancelCause, causeOfSentence } from "./merge-approval.ts";
import type { JobWait } from "./merge-queue.ts";
import { ownerDecision } from "./owner-decision.ts";
import {
	changeFacts,
	type FileFacts,
	type ReviewFile,
	type ReviewPage,
	reviewFilePage,
	reviewFiles,
} from "./review-files.ts";
import {
	ChangeUnreadableError,
	type GitName,
	runResultCommit,
	type UnreadableWhy,
} from "./run-change.ts";
import type { CheckPlanView } from "./run-checks.ts";
import type { RunRegistry, RunRow } from "./run-registry.ts";
import type { TaskService } from "./task-service.ts";
import { TaskGoneError } from "./tasks/index.ts";
import { orUnreadable } from "./unreadable-card.ts";

/**
 * Review v2: everything a human needs to judge agent work, in ONE
 * payload.
 *
 * v1 made this the product's weakest screen: a bare hand-rolled diff, with
 * inline comments faked as `[file:line]` text prepended to a body, and no way
 * to see the DoD results, the critic's verdict, the cost, or what the agent
 * said it did without leaving the page. Rejection threw the human's reasoning
 * away entirely and re-ran the agent with no new information.
 */

/** The job states the review screen speaks of. An `abandoned` job has
 *  handed the task back for a new decision, so it is not one. */
type ReviewMergeState = Exclude<MergeJobState, "abandoned">;

export type { ReviewFile, ReviewPage };
export { ChangeNotApprovableError };

/**
 * Whether the change under review could be read. `files` describes it only when
 * it was `read`: an empty list then means the run changed nothing. `unreadable`
 * is never an empty change, and cannot be approved.
 */
export type ReviewChange =
	/** No run of this task has work to review. */
	| { state: "none" }
	| {
			state: "read";
			/** The commit every file here was read from, and the one approval names. */
			commit: string;
			/** The checks passed on another commit, so this one cannot be queued. */
			moved: boolean;
	  }
	| { state: "unreadable"; why: UnreadableWhy };

export interface ReviewBundle {
	taskId: string;
	acceptanceCriteria: string[];
	change: ReviewChange;
	baseSha: string | null;
	/** Every changed file; see `review-files.ts` for how each is shown. */
	files: ReviewFile[];
	checks: { name: string; ok: boolean; detail?: string }[];
	acceptance: {
		outcome: string;
		detail: string;
		criteria: {
			criterion: string;
			verdict: "met" | "unmet" | "uncertain";
			/** Null for decisions recorded before evidence classes existed. */
			evidenceClass: EvidenceClass | null;
			evidence: string;
		}[];
	} | null;
	/** The task's declared `owns` and the diffed files it does not cover;
	 *  null when the task declares no scope. */
	scope: { owns: string[]; outside: string[] } | null;
	/** Which models built and judged this run, from the critic decision. */
	review: {
		implementerModel: string | null;
		reviewerModel: string | null;
		sameModel: boolean;
		/** Floored verdict; null for decisions that predate verdicts. */
		verdict: "merge" | "fix" | "reject" | null;
		mode: "critic" | "agent" | null;
		/** 1-based review round of this verdict. */
		round: number | null;
		independent: boolean | null;
	} | null;
	/** Why this candidate stopped for a human. This is distinct from the task's
	 * `require_review` preference: a critic can independently flag concerns. */
	reviewCause: ReviewCause | null;
	run: {
		runId: string;
		attempt: number;
		model: string;
		durationMs: number | null;
		usage: Record<string, number> | null;
	} | null;
	/**
	 * The checks that will run if this is approved now, and what changed since
	 * the run was verified. Approving names `hash`. Null when there is no run or
	 * its task cannot be read.
	 */
	checkPlan: CheckPlanView | null;
	/** The branch this work lands on: the job's, else the run's recorded one.
	 *  Data, to be shown through the sanitizer. Null when neither says. */
	target: string | null;
	/** This run's merge job. It decides what the screen offers (MFW-50): while
	 *  one waits, approval is made and a rejection cancels it; once the work is
	 *  landing or has landed, neither. `paused` is set only for `queued`: an
	 *  in-flight state is already past the point where a hold on the queue
	 *  matters. `cancelCause` says why a `cancelled` one was, as a code. */
	mergeJob: {
		state: ReviewMergeState;
		paused: QueuePause | null;
		cancelCause: CancelCause | null;
		/** The branch it lands on, as recorded: data, to be quoted. */
		target: string;
		/** While landing it keeps failing: who refused, the refusal's words
		 *  (data, to be quoted; null for any other failure) and how often in a
		 *  row. */
		blocked: {
			by: BlockedBy;
			said: string | null;
			failures: number;
		} | null;
		/** What the job waits on besides its turn and a hold on the queue
		 *  (`MergeQueue.waitingOn`). */
		waits: JobWait | null;
	} | null;
	/** The task's standing pick of an attempt group: nothing but `runId` may
	 *  be approved or land for it. */
	pick: { runId: string } | null;
	/** The owner's pick or approval of other work of the task, which keeps this
	 *  result from landing by itself (`owner-decision.ts`). `ended`: something
	 *  else ended it; `why` is the record's words, to be quoted. Null: none. */
	held: {
		decision: "pick" | "approval";
		ended: { why: string } | null;
	} | null;
}

export type ReviewCause =
	| "critic_flagged"
	| "critic_unavailable"
	| "human_required"
	/** The finish-time scope check found files outside the task's `owns`. */
	| "scope_outside"
	/** The checks changed after the run was verified. */
	| "checks_changed"
	| "review_rounds_exhausted"
	| "reviewer_not_independent"
	| "reviewer_modified_checkout"
	/** No reviewer could be given all of the change. */
	| "change_not_whole";

/** One reviewer verdict as the review and task pages show it. */
export interface ReviewVerdictView {
	id: string;
	subjectRunId: string;
	mode: "critic" | "agent" | "human";
	verdict: "merge" | "fix" | "reject";
	round: number;
	reviewerModel: string | null;
	reviewerHarness: string | null;
	independent: boolean | null;
	findings: {
		file: string;
		line?: number | null;
		severity: string;
		change: string;
	}[];
	createdAt: number;
}

type EvidenceClass = "reproduced" | "source-confirmed" | "claimed";
const EVIDENCE_CLASSES: readonly unknown[] = [
	"reproduced",
	"source-confirmed",
	"claimed",
];

/** The touched paths outside `owns`: matched by what they are, shown safely. */
function outsideShown(owns: string[], touched: readonly GitName[]): string[] {
	const outside = new Set(
		filesOutsideOwns(
			owns,
			touched.map((name) => name.text),
		),
	);
	return touched.filter((n) => outside.has(n.text)).map((n) => n.shown);
}

export class ReviewService {
	constructor(
		private readonly deps: {
			handle: ProjectDbHandle;
			registry: RunRegistry;
			tasks: TaskService;
			projectRoot: string;
			log?: Logger;
			/** Review `fix` rounds auto-repaired before a human decides. */
			maxReviewRounds?: number;
			mergeQueue?: {
				byRun(runId: string): Promise<{
					state: MergeJobState;
					error: string | null;
					targetBranch: string;
				} | null>;
				paused(): Promise<QueuePause | null>;
				checkPlan?(
					runId: string,
					taskId: string,
				): Promise<CheckPlanView | null>;
				/** Landed and recorded, with its task still being closed. */
				closing?(runId: string): Promise<boolean>;
				blockedLanding?(runId: string): Promise<LandingBlock | null>;
				waitingOn?(runId: string): Promise<JobWait | null>;
			};
			/** Closes the task's attempt groups whose pick is over. */
			closePicks?: (taskId: string) => Promise<void>;
		},
	) {}

	/** The task's standing pick (`group-pick.ts`). */
	private async pickOf(taskId: string): Promise<StandingPick | null> {
		return standingPick(
			this.deps.handle.db,
			taskId,
			await orUnreadable(this.deps.tasks.approvalTask(taskId)),
		);
	}

	/**
	 * The run a review of the task is about: the one named, else the picked
	 * attempt while a pick stands, else the newest with work of its own. A newer
	 * run is never skipped for an older readable one.
	 */
	async reviewedRun(taskId: string, runId?: string): Promise<RunRow | null> {
		const wanted = runId ?? (await this.pickOf(taskId))?.runId;
		const rows = await this.deps.registry.list({ taskId });
		return (
			rows
				.filter(
					(r) => r.kind !== "brain" && r.branch && (!wanted || r.id === wanted),
				)
				.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0] ??
			null
		);
	}

	/** Whether `commit` is what an attempt of the pick's group, not the picked
	 *  one, would land. */
	private async anotherAttemptsCommit(
		pick: StandingPick,
		commit: string,
	): Promise<boolean> {
		for (const run of await this.deps.registry.groupRuns(pick.groupId)) {
			if (run.id === pick.runId) continue;
			const own = await runResultCommit(this.deps.projectRoot, run.id).catch(
				() => null,
			);
			if (own === commit) return true;
		}
		return false;
	}

	/**
	 * The run an approval of `commit` may queue: its change is read again now,
	 * in full, and is the change the owner was shown. `unshown` names the files
	 * the owner acknowledged they were not shown; it must be exactly those.
	 */
	async assertApprovable(
		taskId: string,
		commit: string,
		unshown: readonly string[],
		runId?: string,
	): Promise<RunRow> {
		const pick = await this.pickOf(taskId);
		if (pick && runId && runId !== pick.runId)
			throw new ChangeNotApprovableError(PLAIN.otherAttemptPicked);
		const run = await this.reviewedRun(taskId, runId);
		if (!run) throw new ChangeNotApprovableError(PLAIN.changeUnreadable);
		const read = await this.readFacts(run);
		if (read.change.state !== "read") {
			throw new ChangeNotApprovableError(PLAIN.changeUnreadable);
		}
		if (read.change.commit !== commit || read.change.moved) {
			// A page or a call still on another attempt is told that, not that
			// the work moved.
			throw new ChangeNotApprovableError(
				pick && (await this.anotherAttemptsCommit(pick, commit))
					? PLAIN.otherAttemptPicked
					: PLAIN.changeMoved,
			);
		}
		const hidden = read.facts
			.filter((f) => f.unshown !== null)
			.map((f) => f.entry.newPath.key);
		const named = new Set(unshown);
		if (named.size !== hidden.length || !hidden.every((k) => named.has(k))) {
			throw new ChangeNotApprovableError(PLAIN.changeUnshown);
		}
		return run;
	}

	/** One page of a file too large for one screen, at the commit on screen. */
	async page(
		taskId: string,
		commit: string,
		key: string,
		page: number,
		runId?: string,
	): Promise<ReviewPage> {
		const run = await this.reviewedRun(taskId, runId);
		const read = run ? await this.readFacts(run) : null;
		if (read?.change.state !== "read") {
			throw new ChangeNotApprovableError(PLAIN.changeUnreadable);
		}
		if (read.change.commit !== commit) {
			throw new ChangeNotApprovableError(PLAIN.changeMoved);
		}
		const file = read.facts.find((f) => f.entry.newPath.key === key);
		if (!file || file.unshown !== null) {
			throw new ChangeNotApprovableError(PLAIN.changeUnreadable);
		}
		try {
			return await reviewFilePage(this.deps.projectRoot, file, page);
		} catch (e) {
			this.warnUnreadable(run as RunRow, e);
			throw new ChangeNotApprovableError(PLAIN.changeUnreadable);
		}
	}

	/** The whole judgement payload for a task awaiting review. */
	async bundle(taskId: string, runId?: string): Promise<ReviewBundle> {
		const task = await this.deps.tasks.get(taskId);
		const acceptanceCriteria =
			task?.criteria.map((criterion) => criterion.text) ?? [];
		const run = await this.reviewedRun(taskId, runId);

		if (!run) {
			return {
				taskId,
				acceptanceCriteria,
				change: { state: "none" },
				baseSha: null,
				files: [],
				checks: [],
				acceptance: null,
				scope: null,
				review: null,
				reviewCause: null,
				run: null,
				checkPlan: null,
				target: null,
				mergeJob: null,
				pick: null,
				held: null,
			};
		}
		const pick = await this.pickOf(taskId);

		const read = await this.readChange(run);
		const checks = await this.checksFor(run.id);
		const { acceptance, review } = await this.acceptanceFor(run.id);
		const owns = task?.owns ?? [];
		// No scope fact about a change nobody could read: "nothing outside" would
		// be a claim.
		const scope =
			owns.length > 0 && read.change.state === "read"
				? { owns, outside: outsideShown(owns, read.touched) }
				: null;
		const reviewCause = await this.reviewCauseFor(taskId, acceptance);
		const mergeJob = await this.mergeJobFor(run.id);

		return {
			taskId,
			acceptanceCriteria,
			change: read.change,
			baseSha: run.baseSha,
			files: read.files,
			checks,
			acceptance,
			scope,
			review,
			reviewCause,
			run: {
				runId: run.id,
				attempt: run.attempt,
				model: run.model,
				durationMs: run.finishedAt
					? run.finishedAt.getTime() - run.startedAt.getTime()
					: null,
				usage: run.usage,
			},
			checkPlan:
				(await this.deps.mergeQueue?.checkPlan?.(run.id, taskId)) ?? null,
			target: mergeJob?.target ?? run.integrationBranch ?? null,
			mergeJob,
			pick: pick ? { runId: pick.runId } : null,
			held: await this.heldFor(taskId, run),
		};
	}

	/** Neither the run they decided on nor the host's own repair is held so. */
	private async heldFor(
		taskId: string,
		run: RunRow,
	): Promise<ReviewBundle["held"]> {
		if (run.kind !== "task") return null;
		const decided = await ownerDecision(this.deps.handle.db, taskId);
		if (!decided || decided.runId === run.id) return null;
		return {
			decision: decided.kind,
			ended: decided.ended
				? { why: quoteBlock(decided.ended.why, 2000, "repo") }
				: null,
		};
	}

	/** Read the actual transition that put the task in Review. Guessing from
	 * `require_review` would mislabel critic escalations such as MFW-70. */
	private async reviewCauseFor(
		taskId: string,
		acceptance: ReviewBundle["acceptance"],
	): Promise<ReviewBundle["reviewCause"]> {
		const rows = await this.deps.handle.db
			.select({ payload: events.payload })
			.from(events)
			.where(
				and(eq(events.taskId, taskId), eq(events.type, "task.status_changed")),
			)
			.orderBy(desc(events.seq));
		for (const row of rows) {
			const payload = row.payload as { to?: unknown; reason?: unknown };
			if (payload.to !== "review") continue;
			const reason = typeof payload.reason === "string" ? payload.reason : "";
			for (const cause of [
				"review_rounds_exhausted",
				"reviewer_not_independent",
				"reviewer_modified_checkout",
				"change_not_whole",
			] as const) {
				if (reason.includes(cause)) return cause;
			}
			if (reason.includes("critic gate")) {
				return acceptance?.outcome === "flagged"
					? "critic_flagged"
					: "critic_unavailable";
			}
			if (reason.includes("checks gate")) return "checks_changed";
			// Before "review gate": the scope note says "scope gate → review".
			if (reason.includes("scope gate")) return "scope_outside";
			if (reason.includes("review gate")) return "human_required";
			return null;
		}
		return null;
	}

	private async mergeJobFor(runId: string): Promise<ReviewBundle["mergeJob"]> {
		const job = await this.deps.mergeQueue?.byRun(runId);
		if (!job || job.state === "abandoned") return null;
		// "Landed" waits for the task to be closed, so the screen's answer and the
		// task's status change together.
		const closing =
			job.state === "merged" &&
			((await this.deps.mergeQueue?.closing?.(runId)) ?? false);
		const blocked =
			(await this.deps.mergeQueue?.blockedLanding?.(runId)) ?? null;
		const waits = (await this.deps.mergeQueue?.waitingOn?.(runId)) ?? null;
		return {
			state: closing ? "merging" : job.state,
			waits,
			paused:
				job.state === "queued"
					? ((await this.deps.mergeQueue?.paused()) ?? null)
					: null,
			cancelCause:
				job.state === "cancelled" ? causeOfSentence(job.error) : null,
			target: job.targetBranch,
			blocked: blocked
				? {
						by: blockedBy(blocked),
						said: blocked.said,
						failures: blocked.failures,
					}
				: null,
		};
	}

	/**
	 * What a run's change is, from its imported commit in the project
	 * repository, so nothing the run's workspace does now can skew what the
	 * owner is judging. All of it is listed or the change is unreadable.
	 */
	private async readFacts(run: RunRow): Promise<{
		change: ReviewChange;
		facts: FileFacts[];
	}> {
		const unreadable = (why: UnreadableWhy) => ({
			change: { state: "unreadable" as const, why },
			facts: [],
		});
		if (!run.baseSha) return unreadable("no_base");
		const root = this.deps.projectRoot;
		try {
			const commit = await runResultCommit(root, run.id);
			return {
				change: {
					state: "read",
					commit,
					moved: run.verifiedSha !== null && run.verifiedSha !== commit,
				},
				facts: await changeFacts(root, run.baseSha, commit),
			};
		} catch (e) {
			// Whatever failed, the answer is "unreadable", never "no files".
			this.warnUnreadable(run, e);
			return unreadable(
				e instanceof ChangeUnreadableError ? e.why : "unreadable",
			);
		}
	}

	private warnUnreadable(run: RunRow, e: unknown): void {
		this.deps.log?.warn(
			{ runId: run.id, err: String(e) },
			"a run's change cannot be read for review",
		);
	}

	private async readChange(run: RunRow): Promise<{
		change: ReviewChange;
		files: ReviewFile[];
		touched: GitName[];
	}> {
		const { change, facts } = await this.readFacts(run);
		const none = { files: [], touched: [] };
		if (change.state !== "read") return { change, ...none };
		try {
			return {
				change,
				files: await reviewFiles(this.deps.projectRoot, facts),
				touched: [
					...new Map(
						facts
							.flatMap((f) => [f.entry.oldPath, f.entry.newPath])
							.map((name) => [name.key, name]),
					).values(),
				],
			};
		} catch (e) {
			this.warnUnreadable(run, e);
			return {
				change: { state: "unreadable", why: "unreadable" },
				...none,
			};
		}
	}

	/** DoD results from the run's finalize journal: the evidence, not a claim. */
	private async checksFor(
		runId: string,
	): Promise<{ name: string; ok: boolean; detail?: string }[]> {
		const steps = await this.deps.registry.steps(runId);
		const verify = steps.find((s) => s.step === "verify");
		const result = verify?.result as
			| { checks?: { check?: string; ok?: boolean; detail?: string }[] }
			| undefined;
		return (result?.checks ?? []).map((c) => ({
			name: c.check ?? "check",
			ok: c.ok === true,
			detail: c.detail,
		}));
	}

	private async acceptanceFor(runId: string): Promise<{
		acceptance: ReviewBundle["acceptance"];
		review: ReviewBundle["review"];
	}> {
		const [row] = await this.deps.handle.db
			.select()
			.from(decisions)
			.where(
				and(eq(decisions.subjectRunId, runId), eq(decisions.role, "critic")),
			)
			.orderBy(desc(decisions.ts))
			.limit(1);
		if (!row) return { acceptance: null, review: null };
		const output = row.output as {
			criteria?: {
				criterion?: unknown;
				verdict?: unknown;
				evidenceClass?: unknown;
				evidence?: unknown;
			}[];
			implementerModel?: unknown;
			reviewerModel?: unknown;
			sameModel?: unknown;
			verdict?: unknown;
			mode?: unknown;
			round?: unknown;
			independent?: unknown;
		};
		const criteria = (output.criteria ?? [])
			.filter(
				(item) =>
					typeof item.criterion === "string" &&
					(item.verdict === "met" ||
						item.verdict === "unmet" ||
						item.verdict === "uncertain"),
			)
			.map((item) => ({
				criterion: item.criterion as string,
				verdict: item.verdict as "met" | "unmet" | "uncertain",
				evidenceClass: EVIDENCE_CLASSES.includes(item.evidenceClass)
					? (item.evidenceClass as EvidenceClass)
					: null,
				evidence: typeof item.evidence === "string" ? item.evidence : "",
			}));
		// Older critic decisions predate the model record.
		const review: ReviewBundle["review"] =
			typeof output.reviewerModel === "string"
				? {
						implementerModel:
							typeof output.implementerModel === "string"
								? output.implementerModel
								: null,
						reviewerModel: output.reviewerModel,
						sameModel: output.sameModel === true,
						verdict:
							output.verdict === "merge" ||
							output.verdict === "fix" ||
							output.verdict === "reject"
								? (output.verdict as "merge" | "fix" | "reject")
								: null,
						mode:
							output.mode === "critic" || output.mode === "agent"
								? (output.mode as "critic" | "agent")
								: null,
						round: typeof output.round === "number" ? output.round : null,
						independent:
							typeof output.independent === "boolean"
								? output.independent
								: null,
					}
				: null;
		return {
			acceptance: {
				outcome: row.action ?? row.status,
				detail: row.reason ?? "",
				criteria,
			},
			review,
		};
	}

	// ---------- verdict history ----------

	/** Every verdict on the task (oldest first) and the rounds consumed so far. */
	async verdicts(taskId: string): Promise<{
		round: number;
		maxRounds: number;
		verdicts: ReviewVerdictView[];
	}> {
		const task = await this.deps.tasks.get(taskId);
		const rows = await listReviewVerdicts(this.deps.handle.db, { taskId });
		return {
			round: task?.reviewRound ?? 0,
			maxRounds: this.deps.maxReviewRounds ?? 2,
			verdicts: rows.map(toVerdictView),
		};
	}

	/** The newest verdict per task, for board card chips. */
	async latestVerdicts(): Promise<
		Record<string, { verdict: ReviewVerdictView["verdict"]; round: number }>
	> {
		const rows = await listReviewVerdicts(this.deps.handle.db);
		const out: Record<
			string,
			{ verdict: ReviewVerdictView["verdict"]; round: number }
		> = {};
		for (const r of rows) {
			if (r.taskId) out[r.taskId] = { verdict: r.verdict, round: r.round };
		}
		return out;
	}

	// ---------- structured inline comments ----------

	async listComments(taskId: string) {
		return this.deps.handle.db
			.select()
			.from(reviewComments)
			.where(eq(reviewComments.taskId, taskId))
			.orderBy(reviewComments.createdAt);
	}

	async addComment(input: {
		taskId: string;
		file: string;
		line: number;
		side: "old" | "new";
		body: string;
	}) {
		const [row] = await this.deps.handle.db
			.insert(reviewComments)
			.values({ ...input, createdAt: new Date() })
			.returning();
		return row;
	}

	async resolveComment(id: number, resolved: boolean) {
		await this.deps.handle.db
			.update(reviewComments)
			.set({ resolved })
			.where(eq(reviewComments.id, id));
	}

	async deleteComment(id: number) {
		await this.deps.handle.db
			.delete(reviewComments)
			.where(eq(reviewComments.id, id));
	}

	/**
	 * Human rejection: snapshot the brief (reason plus unresolved comments)
	 * into the task's run-state sidecar, then send the task back to `ready`.
	 * The next run's prompt carries the brief (`buildPrompts`).
	 */
	async reject(taskId: string, reason: string) {
		// Refused while the work is landing; no landing starts until the task
		// has moved and its job is cancelled.
		const rejected = await this.deps.tasks.withdrawing(taskId, () =>
			this.rejectHeld(taskId, reason),
		);
		// A rejected pick is over: its group says so now.
		await this.deps.closePicks?.(taskId);
		return rejected;
	}

	private async rejectHeld(taskId: string, reason: string) {
		const task = await this.deps.tasks.get(taskId);
		if (!task) throw new TaskGoneError(taskId);
		// Before the status check: a landed task is `done`, and the answer the
		// owner needs is that rejecting cannot take the work off the branch.
		await this.deps.tasks.mergeGuard?.assertNotLanded(taskId);
		if (task.status !== "review")
			throw new Error(
				`task ${taskId} is not awaiting review (status: ${task.status})`,
			);
		await this.deps.tasks.setPendingFeedback(
			taskId,
			await this.repairBrief(taskId, reason),
		);
		// The next attempt is a fresh chain with a fresh review budget.
		await this.deps.tasks.clearReviewRound(taskId);
		return this.deps.tasks.move(taskId, "ready", "human", reason, {
			withdrawal: "rejected",
		});
	}

	/**
	 * The rejection feedback the next run receives: the human's reason plus
	 * every unresolved inline comment, addressed to its file and line.
	 * `reject` stores it; the API also exposes it as a preview.
	 */
	async repairBrief(taskId: string, reason: string): Promise<string> {
		const open = (await this.listComments(taskId)).filter((c) => !c.resolved);
		const lines = [
			"## A human rejected the previous attempt",
			"",
			reason.trim(),
		];
		if (open.length > 0) {
			lines.push("", "### Unresolved review comments");
			for (const c of open) {
				lines.push(`- \`${c.file}:${c.line}\`: ${c.body}`);
			}
		}
		lines.push(
			"",
			"Address every point above. Merge and task verification checks run again afterwards, followed by acceptance review.",
		);
		return lines.join("\n");
	}
}

function toVerdictView(r: ReviewVerdictRow): ReviewVerdictView {
	return {
		id: r.id,
		subjectRunId: r.subjectRunId,
		mode: r.mode,
		verdict: r.verdict,
		round: r.round,
		reviewerModel: r.reviewerModel ?? null,
		reviewerHarness: r.reviewerHarness ?? null,
		independent: r.independent ?? null,
		findings: (Array.isArray(r.findings) ? r.findings : []).filter(
			(f): f is ReviewVerdictView["findings"][number] =>
				typeof f === "object" &&
				f !== null &&
				typeof (f as { change?: unknown }).change === "string",
		),
		createdAt: r.createdAt.getTime(),
	};
}

/** Which runs are still awaiting a human decision (for the review queue). */
export async function reviewQueue(
	handle: ProjectDbHandle,
): Promise<{ runId: string; taskId: string | null; label: string }[]> {
	const rows = await handle.db
		.select()
		.from(runs)
		.where(eq(runs.state, "needs_review"))
		.orderBy(desc(runs.startedAt));
	return rows.map((r) => ({
		runId: r.id,
		taskId: r.taskId,
		label: r.label,
	}));
}
