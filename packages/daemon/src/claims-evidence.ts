import type { ProjectDb, ProjectDbTx } from "@mfw/db/client";
import { decisions, engineKv, events, mergeJobs, runs } from "@mfw/db/schema";
import { and, asc, desc, eq, inArray, or } from "drizzle-orm";
import { type OwnerActor, requireOwner } from "./auth/actor.ts";
import {
	type ClaimAuthor,
	type ClaimSubject,
	claim,
	EVIDENCE_EVENT_TYPES,
	type GuardResult,
	guardText,
	HostEvidence,
	type OwnerApproval,
	type RenderedClaim,
	renderClaim,
	type StrongWord,
	subjectIdsIn,
} from "./claims.ts";
import { repoWithdrawal } from "./claims-approval-git.ts";
import {
	APPROVAL_EVENT_TYPES,
	type ApprovalRecord,
	judgeApproval,
	latestAnswers,
} from "./claims-approval-validity.ts";
import { HOST_MERGE_TOOL } from "./merge-gate.ts";

/**
 * Reads the host's audit events into `HostEvidence`, and guards text with it.
 * A failed read fails closed: no evidence, so every strong word is marked.
 */

/** Ids looked up per read. A subject past the cap has no evidence, so stays unbacked. */
const MAX_SUBJECTS = 64;

type Db = ProjectDb | ProjectDbTx;

/** The repository each project database speaks of, for what only git can say. */
const REPOS = new WeakMap<object, string>();

/**
 * Tell the guard where a project's repository is. Without it, an approval of
 * work that has landed cannot be shown to stand, so it backs nothing.
 */
export function registerGuardRepo(db: ProjectDb, projectRoot: string): void {
	REPOS.set(db, projectRoot);
}

/** The one actor an owner-only route records. */
const OWNER_ACTOR = "owner";

/**
 * What an approval is OF, to be written into its decision row: who, which
 * commit the merge queue pinned for the run, and the newest audit event the
 * owner's answer came after. Read `seen` with `latestEventSeq` BEFORE the
 * answer takes effect, so nothing that follows it is missed.
 */
export async function ownerApprovalStamp(
	/** Only the owner's own actor (`requireOwner`) gets an approval stamped. */
	by: OwnerActor,
	db: Db,
	runId: string | null | undefined,
	seen: number,
): Promise<Record<string, unknown>> {
	const [job] = runId
		? await db
				.select({ commit: mergeJobs.verifiedSha })
				.from(mergeJobs)
				.where(eq(mergeJobs.runId, runId))
		: [];
	requireOwner(by);
	return {
		actor: OWNER_ACTOR,
		eventSeq: seen,
		...(job?.commit ? { commit: job.commit } : {}),
	};
}

export async function latestEventSeq(db: Db): Promise<number> {
	const [row] = await db
		.select({ seq: events.seq })
		.from(events)
		.orderBy(desc(events.seq))
		.limit(1);
	return row?.seq ?? 0;
}

export async function loadHostEvidence(
	db: Db,
	texts: readonly string[],
	subjects: readonly (ClaimSubject | null | undefined)[] = [],
): Promise<HostEvidence> {
	const ids = [
		...new Set([
			...subjects.flatMap((s) => (s ? [s.id] : [])),
			...texts.flatMap(subjectIdsIn),
		]),
	].slice(0, MAX_SUBJECTS);
	const types = [...EVIDENCE_EVENT_TYPES];
	const global = inArray(events.type, ["main.red", "deployment.probed"]);
	const rows = await db
		.select({
			seq: events.seq,
			type: events.type,
			taskId: events.taskId,
			runId: events.runId,
			payload: events.payload,
		})
		.from(events)
		.where(
			and(
				inArray(events.type, types),
				ids.length > 0
					? or(global, inArray(events.taskId, ids), inArray(events.runId, ids))
					: global,
			),
		)
		.orderBy(asc(events.seq));
	return HostEvidence.fromEvents(rows, await standingApprovals(db, ids));
}

/**
 * The owner's answers about the work of these tasks or runs, from the human
 * decision rows: `tasks.approve` (the review's button) and an answer on the
 * merge queue's own card. Both routes are owner-only; a row that names a token
 * as who did it is left out. An answer on any other card approves an action of
 * the lead's, not a task's work, and a card approval that could no longer be
 * applied (`failed`) approves nothing.
 */
async function ownerWorkAnswers(
	db: Db,
	ids: string[],
): Promise<ApprovalRecord[]> {
	if (ids.length === 0) return [];
	const rows = await db
		.select({
			seq: decisions.id,
			ts: decisions.ts,
			taskId: decisions.taskId,
			runId: decisions.subjectRunId,
			action: decisions.action,
			input: decisions.input,
			output: decisions.output,
		})
		.from(decisions)
		.where(
			and(
				eq(decisions.role, "human"),
				inArray(decisions.action, [
					"tasks.approve",
					"brain.approve",
					"brain.decline",
				]),
				or(
					inArray(decisions.taskId, ids),
					inArray(decisions.subjectRunId, ids),
				),
			),
		)
		.orderBy(asc(decisions.id));
	return rows.flatMap((r) => {
		if (r.input.principal !== undefined) return [];
		if (r.action !== "tasks.approve") {
			if (r.input.tool !== HOST_MERGE_TOOL) return [];
			if (r.action === "brain.approve" && r.output.status !== "applied")
				return [];
		}
		const { actor, commit, eventSeq } = r.input;
		return [
			{
				seq: r.seq,
				ts: r.ts.getTime(),
				taskId: r.taskId,
				runId: r.runId,
				approved: r.action !== "brain.decline",
				actor: typeof actor === "string" ? actor : null,
				commit: typeof commit === "string" ? commit : null,
				eventSeq: typeof eventSeq === "number" ? eventSeq : null,
			},
		];
	});
}

/**
 * The approvals that stand right now: each owner answer judged against the
 * task's runs, its merge job, what happened since, and the repository.
 */
async function standingApprovals(
	db: Db,
	ids: string[],
): Promise<OwnerApproval[]> {
	const answers = latestAnswers(await ownerWorkAnswers(db, ids)).filter(
		(a) => a.approved,
	);
	if (answers.length === 0) return [];
	const runIds = answers.flatMap((a) => (a.runId ? [a.runId] : []));
	const answered = await db
		.select({ taskId: runs.taskId })
		.from(runs)
		.where(inArray(runs.id, runIds));
	const taskIds = [
		...new Set(
			[...answers, ...answered].flatMap((a) => (a.taskId ? [a.taskId] : [])),
		),
	];
	const [runRows, jobRows, eventRows, redRows] = await Promise.all([
		db
			.select({
				id: runs.id,
				taskId: runs.taskId,
				kind: runs.kind,
				startedAt: runs.startedAt,
				verifiedSha: runs.verifiedSha,
			})
			.from(runs)
			.where(or(inArray(runs.id, runIds), inArray(runs.taskId, taskIds))),
		db.select().from(mergeJobs).where(inArray(mergeJobs.runId, runIds)),
		db
			.select({
				seq: events.seq,
				type: events.type,
				taskId: events.taskId,
				runId: events.runId,
				payload: events.payload,
			})
			.from(events)
			.where(
				and(
					inArray(events.type, [...APPROVAL_EVENT_TYPES]),
					or(
						inArray(events.taskId, taskIds),
						inArray(events.runId, runIds),
						inArray(events.type, [
							"main.red",
							"main.red_attributed",
							"main.red_escalated",
						]),
					),
				),
			)
			.orderBy(asc(events.seq)),
		db.select().from(engineKv).where(eq(engineKv.key, "main_red")),
	]);
	const red = redRows[0]?.value as
		| { red?: boolean; causeTaskId?: string }
		| undefined;
	const facts = {
		runs: runRows.map((r) => ({ ...r, startedAt: r.startedAt.getTime() })),
		jobs: jobRows,
		events: eventRows,
		mainRed: { red: red?.red === true, causeTaskId: red?.causeTaskId },
	};
	const out: OwnerApproval[] = [];
	for (const answer of answers) {
		const judged = judgeApproval(answer, facts);
		if (!judged.standing) continue;
		const { record } = judged.value;
		if (await repoWithdrawal(REPOS.get(db) ?? null, judged.value)) continue;
		out.push({
			taskId: record.taskId,
			runId: record.runId,
			actor: record.actor as string,
		});
	}
	return out;
}

/** The evidence for these texts; a failed read gives none, so every claim is marked. */
export async function evidenceOrNone(
	db: Db,
	texts: readonly string[],
	subjects: readonly (ClaimSubject | null | undefined)[],
): Promise<HostEvidence> {
	try {
		return await loadHostEvidence(db, texts, subjects);
	} catch {
		return HostEvidence.empty();
	}
}

/** Guard one text before it is stored or shown. */
export async function guardWithRecords(
	db: Db,
	text: string,
	opts: { author: ClaimAuthor; subject?: ClaimSubject | null },
): Promise<GuardResult> {
	const evidence = await evidenceOrNone(db, [text], [opts.subject]);
	return guardText(text, evidence, opts);
}

const taskSubject = (id: string | null | undefined): ClaimSubject | null =>
	id ? { kind: "task", id } : null;

/**
 * Guard brain-authored rows as they are read, so a row stored before this
 * guard, or whose evidence has since been withdrawn, still reads honestly.
 * The original stays in the row's `input`.
 */
export async function guardBrainRows<T extends object, K extends keyof T>(
	db: Db,
	rows: readonly T[],
	field: K,
): Promise<T[]> {
	const textOf = (r: T) => r[field] as unknown;
	const subjectOf = (r: T) =>
		taskSubject((r as { taskId?: string | null }).taskId);
	const texts = rows.flatMap((r) => {
		const v = textOf(r);
		return typeof v === "string" ? [v] : [];
	});
	const evidence = await evidenceOrNone(db, texts, rows.map(subjectOf));
	return rows.map((r) => {
		const v = textOf(r);
		if (typeof v !== "string") return r;
		const g = guardText(v, evidence, {
			author: "brain",
			subject: subjectOf(r),
		});
		return g.changed ? { ...r, [field]: g.text } : r;
	});
}

interface DecisionRowLike {
	role: string;
	kind?: string | null;
	action?: string | null;
	taskId?: string | null;
	reason: string | null;
	input: unknown;
}

/** The owner's own words are never marked: only model-written rows are. */
const isOwnerRow = (d: DecisionRowLike) =>
	// A row a token made is marked like any model's words, however it is filed.
	!isTokenRow(d) &&
	(d.role === "human" || d.kind === "override" || d.action === "brain.message");

/** Rows written before tokens had a role of their own name them in `input`. */
const isTokenRow = (d: DecisionRowLike) =>
	d.role === "token" ||
	(typeof d.input === "object" &&
		d.input !== null &&
		(d.input as { principal?: unknown }).principal !== undefined);

/**
 * Decision rows as a view shows them: the reason, and a page's title and body,
 * guarded. The stored row keeps what was written.
 */
export async function guardDecisionRows<T extends DecisionRowLike>(
	db: Db,
	rows: readonly T[],
): Promise<T[]> {
	const pageOf = (d: T) =>
		d.action === "notify_human" && typeof d.input === "object" && d.input
			? (d.input as Record<string, unknown>)
			: null;
	const model = rows.filter((d) => !isOwnerRow(d));
	const evidence = await evidenceOrNone(
		db,
		model.flatMap((d) => {
			const page = pageOf(d);
			return [d.reason, page?.title, page?.body].filter(
				(t): t is string => typeof t === "string",
			);
		}),
		model.map((d) => taskSubject(d.taskId)),
	);
	return rows.map((d) => {
		if (isOwnerRow(d)) return d;
		const opts = {
			author: d.role === "brain" ? ("brain" as const) : ("agent" as const),
			subject: taskSubject(d.taskId),
		};
		const guard = (v: unknown) =>
			typeof v === "string" ? guardText(v, evidence, opts).text : v;
		const page = pageOf(d);
		return {
			...d,
			reason: d.reason === null ? null : (guard(d.reason) as string),
			...(page
				? {
						input: {
							...page,
							title: guard(page.title),
							body: guard(page.body),
						},
					}
				: {}),
		};
	});
}

/** The strong words the host can vouch for on one run, as chips for the run view. */
export async function hostClaimsForRun(
	db: Db,
	runId: string,
): Promise<RenderedClaim[]> {
	const subject: ClaimSubject = { kind: "run", id: runId };
	const evidence = await evidenceOrNone(db, [], [subject]);
	const words: StrongWord[] = ["verified", "merged", "fixed"];
	return words.flatMap((word) => {
		const backing = evidence.backing(word, subject);
		return backing ? [renderClaim(claim(word, subject, backing))] : [];
	});
}
