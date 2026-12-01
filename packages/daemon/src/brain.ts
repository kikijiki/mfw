import { createHash } from "node:crypto";
import { join } from "node:path";
import { filesOutsideOwns, writeFileAtomic } from "@mfw/board-core";
import type { ProjectDbHandle } from "@mfw/db/client";
import { appendEvent, type EventBus } from "@mfw/db/eventlog";
import { ulid } from "@mfw/db/ids";
import {
	type DecisionRole,
	type DecisionStatus,
	decisions,
	type RunReasoningEffort,
	type RunState,
	reviewVerdicts,
} from "@mfw/db/schema";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type {
	BrainCallCtx,
	BrainPort,
	CriticResult,
	ReviewHold,
} from "./finalize/step-runner.ts";
import { gitRaw } from "./git.ts";
import { affectedPaths, parseDiffPaths } from "./git-diff-paths.ts";
import { showName } from "./lead/quote-data.ts";
import type { Logger } from "./log.ts";
import type { DiagnoseCtx, DiagnoseResult } from "./maintenance.ts";
import {
	combineParts,
	fileNames,
	judgedAcross,
	markersProblem,
	newMarkers,
	onlyOpenRemains,
	type PartAssessment,
	type PatchPart,
	REVIEW_LIST_BYTES,
	REVIEW_PART_BYTES,
	REVIEW_TOTAL_BYTES,
	relevantFiles,
	shownToReviewer,
	splitPatch,
	withMarkers,
} from "./review-parts.ts";
import {
	AGENT_REVIEW_LABEL,
	DEFAULT_REVIEW_POLICY,
	FindingSchema,
	floorVerdict,
	isIndependent,
	parseAgentReview,
	pickIndependentReviewer,
	REVIEW_NOT_RUN_SPENDING,
	REVIEW_VERDICTS,
	type ReviewFailureCause,
	type ReviewFinding,
	type ReviewMode,
	type ReviewPolicy,
	type ReviewVerdict,
	stricter,
} from "./review-verdict.ts";
import { PLAIN_DIFF, runResultCommit } from "./run-change.ts";
import type { RunRegistry } from "./run-registry.ts";
import type { SpendingGate } from "./spend-gate.ts";
import type { TaskService } from "./task-service.ts";

/**
 * Durable, stoppable, audited LLM decisions. Each is a registry run of kind
 * `brain` (run dir with `prompt.md` + `raw.log`, a `decisions` row, an
 * AbortController, a hard timeout).
 *
 * `BrainPort` methods never throw: every failure resolves `{ status: "failed" }`,
 * never a permissive payload. The machine's fail-closed transitions (T14, T24,
 * I5) turn that into a human gate.
 */

// --- Inference transport ---

export interface InferenceOpts {
	model: string;
	reasoningEffort?: RunReasoningEffort;
	/** Hard budget for THIS call. Transports must honour it. */
	timeoutMs: number;
	signal?: AbortSignal;
}

/** Token/cost counts for one call, in the run-usage vocabulary (`inputTokens`, `costUsd`, ...). */
export type InferenceUsage = Record<string, number>;

/** Model text plus whatever usage the transport could read. */
export interface InferenceReply {
	text: string;
	usage?: InferenceUsage;
}

/** A transport refused a reply that was already paid for. */
export class SpentInferenceError extends Error {
	constructor(
		message: string,
		readonly usage: InferenceUsage,
	) {
		super(message);
		this.name = "SpentInferenceError";
	}
}

/** One prompt in, raw model text (optionally with usage) out. Injectable so tests never touch a CLI. */
export interface InferenceClient {
	complete(
		prompt: string,
		opts: InferenceOpts,
	): Promise<string | InferenceReply>;
}

/** Usage from a `claude -p --output-format json` result envelope. */
export function claudeEnvelopeUsage(
	o: Record<string, unknown>,
): InferenceUsage {
	const u: InferenceUsage = {};
	const put = (key: string, v: unknown) => {
		if (typeof v === "number" && Number.isFinite(v)) u[key] = v;
	};
	const usage =
		typeof o.usage === "object" && o.usage !== null
			? (o.usage as Record<string, unknown>)
			: {};
	put("inputTokens", usage.input_tokens);
	put("outputTokens", usage.output_tokens);
	put("cachedInputTokens", usage.cache_read_input_tokens);
	put("cacheCreationInputTokens", usage.cache_creation_input_tokens);
	put("costUsd", o.total_cost_usd);
	put("turns", o.num_turns);
	return u;
}

/** Sum of two usage records, key by key. */
function addUsage(a: InferenceUsage, b: InferenceUsage): InferenceUsage {
	const out = { ...a };
	for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + v;
	return out;
}

/** A `--output-format json` envelope; anything else is usable raw text. */
export function parseClaudeReply(stdout: string): InferenceReply {
	try {
		const o = JSON.parse(stdout) as Record<string, unknown>;
		if (typeof o.result === "string") {
			const usage = claudeEnvelopeUsage(o);
			return Object.keys(usage).length > 0
				? { text: o.result, usage }
				: { text: o.result };
		}
	} catch {
		// best-effort: a non-JSON envelope is still usable raw text
	}
	return { text: stdout };
}

// --- Prompt inputs ---

export type DecisionPoint = "critic";

export const BRAIN_DEFAULT_TIMEOUT_MS = 120_000;

/** A longer patch takes longer to judge: a minute more per this much. */
const PATCH_BYTES_PER_EXTRA_MINUTE = 64 * 1024;
/**
 * The longest one review runs, however many parts it asks. What passed by then
 * is kept, so asking again goes on from there.
 */
const REVIEW_OVERALL_MS = 2 * 60 * 60_000;
const REPORT_CAP_BYTES = 1024;
const STAT_CAP_BYTES = 4 * 1024;
const COMMITS_CAP_BYTES = 4 * 1024;
const DOD_CAP_BYTES = 2 * 1024;

/** Git facts a decision needs. Injectable so tests need no repo. */
export interface DiffFacts {
	patch: string;
	stat: string;
	commits: string;
	/** Paths the run changed; how the critic sees edits outside `owns`. */
	files: string[];
	/**
	 * A line a changed file, with where a moved one came from: what every part
	 * of a long change is told of the whole of it. Absent = `files`.
	 */
	listing?: string[];
	/** The read stopped before the end of the patch. */
	cut?: boolean;
}

export interface DiffSource {
	collect(ctx: BrainCallCtx, point: DecisionPoint): Promise<DiffFacts>;
}

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The subject run's change, read in the project repo from the run's imported
 * result: the run's workspace is agent-written, so the host never runs git
 * there. A run with no workspace or base has no change; a change that cannot be
 * read throws, so nothing is judged on an empty diff.
 */
export class GitDiffSource implements DiffSource {
	constructor(private readonly projectRoot: string | undefined) {}

	async collect(ctx: BrainCallCtx): Promise<DiffFacts> {
		// Nothing recorded to compare is not a change of nothing.
		if (!ctx.workspacePath) {
			throw new Error(
				"the run has no recorded workspace, so there is no change to judge",
			);
		}
		if (!ctx.baseSha) {
			throw new Error(
				"the run has no recorded base, so there is no change to judge",
			);
		}
		if (!this.projectRoot) {
			throw new Error("no project repo to read the run's change from");
		}
		// One commit for all four reads, so they describe one state of the work.
		const commit = await runResultCommit(this.projectRoot, ctx.runId);
		const range = `${ctx.baseSha}..${commit}`;
		const [patch, stat, commits, names] = await Promise.all([
			// Read just past the limit: enough to know it is over.
			this.read(["diff", ...PLAIN_DIFF, "-M", range, "--"], {
				maxBytes: REVIEW_TOTAL_BYTES + 1024,
			}),
			this.git(["diff", ...PLAIN_DIFF, "-M", "--stat", range, "--"]),
			this.git([
				"log",
				"--oneline",
				"--no-decorate",
				"--no-show-signature",
				range,
				"--",
			]),
			this.git(
				["diff", ...PLAIN_DIFF, "--name-status", "-z", "-M", range, "--"],
				{ whole: true },
			),
		]);
		const changes = parseDiffPaths(names);
		return {
			patch: patch.text,
			stat,
			commits,
			files: affectedPaths(changes),
			listing: changes.map(listed),
			...(patch.cut ? { cut: true } : {}),
		};
	}

	/** `whole`: the output backs the scope fact, so a cut listing is refused. */
	private async git(
		args: string[],
		opts: { whole?: boolean } = {},
	): Promise<string> {
		const r = await this.read(args, opts);
		return r.text;
	}

	private async read(
		args: string[],
		opts: { whole?: boolean; maxBytes?: number },
	): Promise<{ text: string; cut: boolean }> {
		if (!this.projectRoot) {
			throw new Error("no project repo to read the run's change from");
		}
		const r = await gitRaw(args, this.projectRoot, {
			timeoutMs: GIT_TIMEOUT_MS,
			maxOutputBytes: opts.maxBytes ?? GIT_MAX_BYTES,
			// A cut answer says it is cut: `DiffFacts.cut`.
			partial: !opts.whole,
		});
		if (!r.ok || (opts.whole && r.truncated)) {
			throw new Error(
				`the run's change could not be read from the project repo: git ${args[0]} ${
					r.ok ? "listed more than fits" : r.stderr.trim().slice(-300)
				}`,
			);
		}
		return { text: r.stdout, cut: r.truncated };
	}
}

/** One changed file as a reviewer is told of it. */
function listed(change: ReturnType<typeof parseDiffPaths>[number]): string {
	const { code, oldPath, newPath } = change;
	if (!/^[RC]/.test(code)) return `${code} ${showName(newPath)}`;
	const how = code.startsWith("R") ? "moved" : "copied";
	const same = code.slice(1) === "100" ? ", contents unchanged" : "";
	return `${code.slice(0, 1)} ${showName(oldPath)} -> ${showName(newPath)} (${how}${same})`;
}

const listingOf = (facts: DiffFacts): string[] =>
	facts.listing ?? facts.files.map(showName);

/** Why a change has something no patch shows a reviewer; null when it has not. */
function whyNotShown(facts: DiffFacts): string | null {
	// Headers start a line; a line of a file starts with `+`, `-` or a space.
	// Only a line feed ends one: what else a line holds is the author's.
	const lines = facts.patch.split("\n");
	if (
		lines.some((l) =>
			/^(Binary files [\s\S]+ differ|GIT binary patch)$/.test(l),
		)
	) {
		return "it has a binary file, which a patch does not show";
	}
	if (facts.patch.includes("\uFFFD")) {
		return "it has content that is not text";
	}
	if (lines.some((l) => /^[+-]Subproject commit /.test(l))) {
		return "it moves a submodule, whose files a patch does not show";
	}
	if (facts.files.length > 0 && !facts.patch.trim()) {
		return "files changed and there is no patch for them";
	}
	return null;
}

/**
 * The patch as the calls a reviewer is asked: whole in one, or in parts that
 * put together are the whole of it. A change that cannot be given that way is
 * not reviewed at all, since a verdict on some of it says nothing of the rest.
 */
function reviewParts(facts: DiffFacts): PatchPart[] {
	const tooLong = `its patch is over the ${REVIEW_TOTAL_BYTES / 1024 / 1024} MiB that is reviewed, in parts of ${REVIEW_PART_BYTES / 1024} KiB`;
	if (facts.cut || Buffer.byteLength(facts.patch) > REVIEW_TOTAL_BYTES) {
		throw new ChangeNotWholeError(whyNotShown(facts) ?? tooLong);
	}
	const unshown = whyNotShown(facts);
	if (unshown !== null) throw new ChangeNotWholeError(unshown);
	const parts = splitPatch(facts.patch.trim() ? facts.patch : "(empty)");
	if (!parts) {
		throw new ChangeNotWholeError(
			`it has one line longer than the ${REVIEW_PART_BYTES / 1024} KiB one reviewer call is given`,
		);
	}
	if (
		parts.length > 1 &&
		Buffer.byteLength(listingOf(facts).join("\n")) > REVIEW_LIST_BYTES
	) {
		throw new ChangeNotWholeError(
			"it changes too many files for each part to be told of all of them",
		);
	}
	return parts;
}

/** No reviewer is asked: the cause is `change_not_whole`, and a person judges. */
class ChangeNotWholeError extends Error {
	constructor(why: string) {
		super(
			`a reviewer is given the whole change or none of it: ${why}, so a person has to judge it`,
		);
		this.name = "ChangeNotWholeError";
	}
}

interface SubjectFacts {
	taskId: string;
	title: string;
	body: string;
	criteria: string[];
	attempt: number;
	outcome: string;
	dodSummary: string;
	failedChecks: string;
	report: string;
	/** The task's declared scope; empty means unconstrained. */
	owns: string[];
	/** Changed files no `owns` pattern covers (empty when `owns` is). */
	outsideOwns: string[];
	/** Model the subject run used, when known. */
	implementerModel: string | null;
}

function summarizeVerify(ctx: BrainCallCtx): {
	dodSummary: string;
	failedChecks: string;
} {
	const checks = ctx.verify?.checks ?? [];
	const dodSummary = checks
		.map((c) => `- ${c.ok ? "PASS" : "FAIL"} ${c.check}`)
		.join("\n")
		.slice(0, DOD_CAP_BYTES);
	const failedChecks = checks
		.filter((c) => !c.ok)
		.map(
			(c) =>
				// `c.detail` is already the tail of the output (verifier's `lastLines`);
				// keep its tail, not its head, so the actual failure survives the cap.
				`- [${c.classification ?? "other"}] ${c.check}: ${
					c.detail?.slice(-400) ?? ""
				}`,
		)
		.join("\n");
	return { dodSummary, failedChecks };
}

function reportText(report: unknown): string {
	if (report == null) return "";
	const text =
		typeof report === "string" ? report : JSON.stringify(report, null, "\t");
	return text.slice(0, REPORT_CAP_BYTES);
}

/** What a prompt says of a diff that is one part of a longer one. */
export interface PartContext {
	index: number;
	count: number;
	/** Every file of the whole change. */
	files: string[];
	/** Set for a part that starts inside a file: see `withMarkers`. */
	inside: boolean;
}

const FILES_FIELD = ', "files": ["path, for partial"]';

/** The markers a prompt's diff carries must come back: `withMarkers`. */
const MARKER_RULES =
	'Three lines this review added mark the diff: one just before it, one near its middle and one just after it, each "[review-marker:…]" alone on its line, with no +, - or space before it. Copy all three, in that order, into "markers". Your answer counts only with all three.';

function partSection(part: PartContext | null, agent: boolean): string[] {
	if (!part) return [];
	return [
		"",
		`This is part ${part.index} of ${part.count} of one change. It is too long for one call, so it`,
		"was cut into exact slices, between files or inside a long file. Other calls",
		"get the other parts, and the change merges only if every part passes.",
		'"verdict" (and "accepted") judge the lines of this part: merge when nothing',
		"here needs to change, even if a criterion is partial or uncertain here. Do",
		"not ask for work another part may hold, and never call the change faked only",
		"because the implementation may be in another part. fakeDone and scopeCreep",
		"are about what this part shows.",
		"List every criterion, each with one of:",
		agent
			? "- met: this part's own lines show it is delivered. You may run or read the checkout to confirm them, never to stand in for them."
			: "- met: this part alone shows it is delivered.",
		"- unmet: this part shows it is broken or contradicted.",
		'- partial: this part shows some of what delivers it; the rest would be elsewhere. Name in "files" every file that holds some of it, by its path as listed below: a further call is given those files.',
		"- uncertain: this part shows nothing about it.",
		"",
		"FILES IN THE WHOLE CHANGE:",
		...part.files,
		...(part.inside
			? [
					"",
					"This part starts inside a file. The lines beginning \"> \" just after the first marker are that file's first lines, and its hunk's, said again.",
				]
			: []),
	];
}

export function buildCriticPrompt(
	s: SubjectFacts,
	diff: string,
	commits: string,
	part: PartContext | null = null,
): string {
	return [
		"You are the semantic acceptance reviewer for an autonomous coding orchestrator.",
		"Mechanical checks have already run. Decide whether the committed DIFF actually",
		"delivers the task goal and each acceptance criterion. Be skeptical: a diff that",
		"only edits tests/docs to make checks pass without real implementation is fakeDone;",
		"unrelated sprawling changes are scopeCreep. Missing evidence is uncertain, never met.",
		"",
		"Give every criterion an evidenceClass saying where your evidence comes from:",
		"- reproduced: a mechanical verification result or command output below shows it.",
		"- source-confirmed: you can see it in the DIFF itself.",
		"- claimed: only the agent's report or commit messages say so, or nothing does.",
		"A criterion met only by claimed evidence does not count as met.",
		"",
		`Task: ${s.taskId} - ${s.title}`,
		"",
		"TASK GOAL:",
		s.body || s.title,
		"",
		"ACCEPTANCE CRITERIA:",
		...acceptanceCriteria(s).map((criterion) => `- ${criterion}`),
		...scopeSection(s),
		...(commits
			? [
					"",
					"COMMIT MESSAGES:",
					shownToReviewer(commits.slice(0, COMMITS_CAP_BYTES)),
				]
			: []),
		...(s.dodSummary
			? ["", "MECHANICAL VERIFICATION RESULTS:", shownToReviewer(s.dodSummary)]
			: []),
		...partSection(part, false),
		"",
		part ? "DIFF OF THIS PART:" : "DIFF:",
		diff,
		"",
		...VERDICT_RULES,
		"",
		MARKER_RULES,
		`Respond with ONLY JSON: { "markers": ["…", "…", "…"], "verdict": "merge|fix|reject", "accepted": true, "criteria": [{ "criterion": "exact criterion text", "verdict": "${part ? "met|unmet|partial|uncertain" : "met|unmet|uncertain"}", "evidenceClass": "reproduced|source-confirmed|claimed", "evidence": "short concrete evidence"${part ? FILES_FIELD : ""} }], "findings": [{ "file": "path/in/repo", "line": 12, "severity": "blocker|major|minor|nit", "change": "what must change" }], "fakeDone": false, "scopeCreep": false, "concerns": ["…"] }`,
	].join("\n");
}

/** Shared by both reviewer modes: what each verdict means. */
const VERDICT_RULES = [
	"VERDICT (one of):",
	"- merge: the change delivers the goal and every criterion; it can land as is.",
	"- fix: close, but specific changes are needed; list each one as a finding.",
	"  A repair run receives your findings and the change is reviewed again.",
	"- reject: the approach is wrong or the work is faked; a human decides.",
	"Findings: severity blocker = must change before merge; major = should;",
	"minor/nit = optional. A blocker finding means your verdict cannot be merge.",
];

/**
 * The agent reviewer's brief. It works in a read-only checkout of the
 * candidate (HEAD) and may read files and run commands, but any edit
 * discards its review.
 */
export function buildAgentReviewPrompt(
	s: SubjectFacts,
	baseSha: string | null,
	stat: string,
	commits: string,
	patch: string,
	part: PartContext | null = null,
): string {
	return [
		"You are the code reviewer for an autonomous coding orchestrator.",
		"Your working directory is a checkout of the candidate change at HEAD.",
		baseSha
			? `The change is \`git diff ${baseSha}..HEAD\`; its base is ${baseSha}.`
			: "Inspect the most recent commits for the change.",
		"Mechanical checks have already run. Judge correctness, fit with the",
		"surrounding architecture, scope against the declared paths, and whether",
		"every acceptance criterion is really met. Where it is cheap, prove a",
		"criterion by running a focused test or command.",
		"",
		"Do NOT modify anything: no edits, no new files, no commits, no checkouts.",
		"This checkout and the run's branch are verified after you finish, and any",
		"change discards your review.",
		"",
		`Task: ${s.taskId} - ${s.title}`,
		"",
		"TASK GOAL:",
		s.body || s.title,
		"",
		"ACCEPTANCE CRITERIA:",
		...acceptanceCriteria(s).map((criterion) => `- ${criterion}`),
		...scopeSection(s),
		...(commits
			? [
					"",
					"COMMIT MESSAGES:",
					shownToReviewer(commits.slice(0, COMMITS_CAP_BYTES)),
				]
			: []),
		...(stat
			? ["", "DIFF STAT:", shownToReviewer(stat.slice(0, STAT_CAP_BYTES))]
			: []),
		...partSection(part, true),
		"",
		part
			? "DIFF OF THIS PART, every line of it (the checkout holds the whole change):"
			: "THE WHOLE CHANGE, every line of it (the checkout holds the same):",
		patch,
		"",
		MARKER_RULES,
		...(s.dodSummary
			? ["", "MECHANICAL VERIFICATION RESULTS:", shownToReviewer(s.dodSummary)]
			: []),
		"",
		...VERDICT_RULES,
		"",
		"Give every criterion an evidenceClass: reproduced (you ran something that",
		"shows it), source-confirmed (you read it in the code), or claimed (only",
		"the agent says so). Claimed does not count as met.",
		"",
		"OUTPUT CONTRACT. Your final message must start with exactly one line:",
		"VERDICT: merge|fix|reject",
		"followed by one fenced ```json block:",
		`{ "markers": ["…", "…", "…"], "summary": "…", "findings": [{ "file": "path/in/repo", "line": 12, "severity": "blocker|major|minor|nit", "change": "what must change" }], "criteria": [{ "criterion": "exact criterion text", "verdict": "${part ? "met|unmet|partial|uncertain" : "met|unmet|uncertain"}", "evidenceClass": "reproduced|source-confirmed|claimed", "evidence": "…"${part ? FILES_FIELD : ""} }], "fakeDone": false, "scopeCreep": false }`,
	].join("\n");
}

/**
 * The one question no part could answer: whether a criterion that parts showed
 * pieces of is delivered. It is asked of the code itself, the files the parts
 * named, and of nothing the parts said about it.
 */
function buildAcrossPrompt(
	s: SubjectFacts,
	criteria: string[],
	count: number,
	files: string[],
	diff: string,
	agent: boolean,
): string {
	return [
		"You are the acceptance reviewer for an autonomous coding orchestrator.",
		`A change too long for one call was reviewed in ${count} parts. NO ONE PART COULD JUDGE`,
		"the criteria below: some parts showed pieces of each and no part showed it",
		"whole. Below are the whole diffs of files picked, from what was said of the",
		"parts, as the ones that may hold those pieces; some may hold none, and the",
		"change may have others, which are not here. Judge each criterion from these",
		"lines: met only if they show it is delivered, unmet if they show it broken,",
		"uncertain otherwise.",
		agent
			? "Your working directory is a checkout of the change at HEAD. You may run or read it to confirm what these lines show, never to stand in for them. Do NOT modify anything."
			: "",
		"",
		`Task: ${s.taskId} - ${s.title}`,
		"",
		"TASK GOAL:",
		s.body || s.title,
		"",
		"CRITERIA TO JUDGE:",
		...criteria.map((criterion) => `- ${criterion}`),
		"",
		"FILES IN THE WHOLE CHANGE:",
		...files,
		"",
		"DIFF OF THE FILES SAID TO HOLD THEM:",
		diff,
		"",
		...VERDICT_RULES,
		"",
		MARKER_RULES,
		'Respond with ONLY JSON: { "markers": ["…", "…", "…"], "verdict": "merge|fix|reject", "criteria": [{ "criterion": "exact criterion text", "verdict": "met|unmet|uncertain", "evidenceClass": "reproduced|source-confirmed|claimed", "evidence": "…" }], "findings": [{ "file": "path/in/repo", "line": 12, "severity": "blocker|major|minor|nit", "change": "what must change" }] }',
	].join("\n");
}

/** Declared scope and the files that escaped it; nothing for a task without `owns`. */
function scopeSection(s: SubjectFacts): string[] {
	if (s.owns.length === 0) return [];
	return [
		"",
		"DECLARED SCOPE (owns):",
		...s.owns.map((pattern) => `- ${pattern}`),
		...(s.outsideOwns.length > 0
			? [
					"",
					"CHANGED OUTSIDE THE DECLARED SCOPE:",
					...s.outsideOwns.map((file) => `- ${file}`),
					"Editing outside the declared scope is scopeCreep, unless the change is a",
					"necessary, minimal consequence of the task; then say so in concerns.",
				]
			: []),
	];
}

/** The one criterion of a task that names none. */
const IMPLICIT_ACCEPTANCE =
	"Deliver the task goal described above (implicit criterion).";

function acceptanceCriteria(subject: SubjectFacts): string[] {
	return subject.criteria.length > 0 ? subject.criteria : [IMPLICIT_ACCEPTANCE];
}

/**
 * Only for sweep failures the deterministic classifiers (signal death,
 * green-sha corroboration) cannot place: a check that passed at the last green
 * commit, where a flaky check would look identical to a regression.
 */
export function buildDiagnosePrompt(ctx: DiagnoseCtx): string {
	const outputCap = 16 * 1024;
	const outputTail =
		ctx.outputTail.length <= outputCap
			? ctx.outputTail
			: `(earlier output truncated; showing final ${outputCap} bytes)\n${ctx.outputTail.slice(-outputCap)}`;
	return [
		"You are diagnosing a failed check for an autonomous orchestrator.",
		"A deterministic classifier could not place this failure on its own:",
		"it is not a signal death, and a re-run at the last known-green commit",
		"did not corroborate it as an infrastructure problem. Decide what kind",
		"of failure this actually is.",
		"",
		`Check: ${ctx.check}`,
		`Exit code: ${ctx.exitCode ?? "(unknown)"}`,
		`Environment: ${ctx.environment}`,
		`Same check at the last known-green commit: ${
			ctx.passesAtGreenSha === null
				? "(no green baseline to compare against)"
				: ctx.passesAtGreenSha
					? "passes"
					: "also fails"
		}`,
		...(ctx.taskId ? ["", `Task: ${ctx.taskId}`] : []),
		"",
		"Output tail:",
		outputTail || "(empty)",
		"",
		"Choose:",
		"- regression: a real bug in the code under test",
		"- environment: caused by the environment this check ran in (sandboxing,",
		"  a missing tool, network access), not by the code",
		"- flaky: the check is non-deterministic and this particular failure",
		"  does not reflect the code's real state",
		"",
		'Respond with ONLY JSON: { "verdict": "regression|environment|flaky", "reason": "…" }',
	].join("\n");
}

// --- Validation (zod at the boundary, one feedback retry) ---

/** First JSON object/array in a possibly-fenced, possibly-chatty blob. */
export function extractJson(text: string): unknown {
	const fence = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text);
	const candidate = fence ? (fence[1] as string) : text;
	try {
		return JSON.parse(candidate.trim());
	} catch {
		const m = /[[{][\s\S]*[\]}]/.exec(candidate);
		if (m) return JSON.parse(m[0]);
		throw new Error("no JSON found in model output");
	}
}

export const EVIDENCE_CLASSES = [
	"reproduced",
	"source-confirmed",
	"claimed",
] as const;
export type EvidenceClass = (typeof EVIDENCE_CLASSES)[number];

const CriticSchema = z.object({
	/** Checked against the prompt's: `markersProblem`. */
	markers: z.array(z.string()).optional(),
	accepted: z.boolean(),
	criteria: z.array(
		z.object({
			criterion: z.string().min(1),
			verdict: z.enum(["met", "unmet", "partial", "uncertain"]),
			// Required, so an answer without it takes the feedback retry.
			evidenceClass: z.enum(EVIDENCE_CLASSES),
			evidence: z.string().default(""),
			files: z.array(z.string()).optional(),
		}),
	),
	fakeDone: z.boolean().default(false),
	scopeCreep: z.boolean().default(false),
	concerns: z.array(z.string()).default([]),
	/** Optional for older prompts: derived from `accepted` when absent. */
	verdict: z.enum(REVIEW_VERDICTS).optional(),
	findings: z.array(FindingSchema).default([]),
});

/** The answer to `buildAcrossPrompt`. */
const AcrossSchema = z.object({
	markers: z.array(z.string()).optional(),
	verdict: z.enum(REVIEW_VERDICTS).default("merge"),
	findings: z.array(FindingSchema).default([]),
	criteria: z.array(
		z.object({
			criterion: z.string().min(1),
			verdict: z.enum(["met", "unmet", "uncertain"]),
			evidenceClass: z.enum(EVIDENCE_CLASSES),
			evidence: z.string().default(""),
		}),
	),
});

/** A part's answer as it is kept in `decisions.output` for a later try. */
const KeptPartSchema = z.object({
	modelVerdict: z.enum(REVIEW_VERDICTS),
	findings: z.array(FindingSchema),
	criteria: z.array(
		z.object({
			criterion: z.string(),
			verdict: z.enum(["met", "unmet", "partial", "uncertain"]),
			evidenceClass: z.enum(EVIDENCE_CLASSES).optional(),
			evidence: z.string(),
			files: z.array(z.string()).optional(),
		}),
	),
	fakeDone: z.boolean(),
	scopeCreep: z.boolean(),
	concerns: z.array(z.string()),
});

const DIAGNOSE_VERDICTS = ["regression", "environment", "flaky"] as const;

const DiagnoseSchema = z.object({
	verdict: z.enum(DIAGNOSE_VERDICTS),
	reason: z.string().default(""),
});

function zodMessage(e: unknown): string {
	if (e instanceof z.ZodError) {
		return e.issues
			.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
			.join("; ");
	}
	return e instanceof Error ? e.message : String(e);
}

// --- Service ---

export interface BrainCounters {
	calls: number;
	failures: number;
	timeouts: number;
	p95Ms: number;
}

export interface BrainServiceDeps {
	registry: RunRegistry;
	handle: ProjectDbHandle;
	bus: EventBus;
	inference: InferenceClient;
	log: Logger;
	model: string;
	/** Model for the critic (semantic change review); unset = `model`. */
	reviewModel?: string;
	providerId: string;
	reasoningEffort: RunReasoningEffort;
	/** Project gate for this explicit assisted decision point. */
	enabled: boolean;
	/** Hard budget per decision, §6.3 default 120 s. */
	timeoutMs?: number;
	/** Where brain runs are rooted when the subject has no workspace. */
	projectRoot?: string;
	diffs?: DiffSource;
	/** Task title/stall count for prompt context; a missing board only degrades the prompt. */
	tasks?: TaskService;
	/** Review mode, independence and fallbacks; absent = `DEFAULT_REVIEW_POLICY`. */
	review?: ReviewPolicy;
	/**
	 * Transport for agent review of one subject (a read-only reviewer in its
	 * own checkout). Absent, or null for this subject (the current harness
	 * has no agent transport) = the critic reviews.
	 */
	/**
	 * The turn an agent reviewer takes for a login that serves one at a time:
	 * claimed under the name its launch will carry, or who has it instead.
	 */
	reviewLogin?: {
		claim(
			reviewerRunId: string,
		): Extract<ReviewHold, { waits: unknown }>["waits"] | null;
		release(reviewerRunId: string): void;
	};
	/** Builds the agent reviewer; null when this harness cannot be one. */
	agentReview?: (
		subject: {
			runId: string;
			baseSha: string | null;
			runWorkspace: string | null;
		},
		reviewerRunId?: string,
	) => InferenceClient | null;
	/** Budget for one agent review (it reads code and may run tests). */
	agentReviewTimeoutMs?: number;
	/** The spending chokepoint (`spend-gate.ts`). Required: every model call asks it. */
	spending: SpendingGate;
	/** The provider hold key these calls spend on; read per call. */
	accountKey: string;
}

/** Default budget for an agent review. */
export const AGENT_REVIEW_DEFAULT_TIMEOUT_MS = 15 * 60_000;

/** One reviewer's assessment, before the floor, in either mode. */
interface ReviewAssessment {
	modelVerdict: ReviewVerdict;
	findings: ReviewFinding[];
	criteria: NonNullable<CriticResult["criteria"]>;
	fakeDone: boolean;
	scopeCreep: boolean;
	concerns: string[];
}

/** Terminal registry state + outcome per decision status (§2.4 row B0). */
const RUN_TERMINAL: Record<
	Exclude<DecisionStatus, "running">,
	{
		state: RunState;
		outcome: "completed" | "killed_watchdog" | "killed_manual";
	}
> = {
	ok: { state: "completed", outcome: "completed" },
	failed: { state: "failed", outcome: "completed" },
	timeout: { state: "killed", outcome: "killed_watchdog" },
	aborted: { state: "interrupted", outcome: "killed_manual" },
};

/** A review that stopped to wait: nobody killed it, and it judged nothing. */
const WAITED = { state: "interrupted", outcome: "completed" } as const;

interface Inflight {
	/** Model this decision was sent to. */
	model: string;
	inference: InferenceClient;
	/** The current question's; `stop` aborts it. */
	controller: AbortController;
	decisionId: number;
	runId: string;
	timedOut: boolean;
	stopped: boolean;
	/** Summed over every attempt; settled into the decision and the brain run. */
	usage: InferenceUsage;
	/** Model calls made so far. */
	calls: number;
	/** The current question's label and time budget, for the reason. */
	label: string | null;
	budgetMs: number;
	/** What a later try may build on: kept in the decision however it ends. */
	kept: Record<string, unknown>;
}

/** One try of a question: its prompt, and how its reply is read. */
interface Try<T> {
	prompt: string;
	/** Throws, saying why, when the reply is not a usable answer. */
	read: (reply: string) => T;
}

/** One question to a model, with its own time budget and tries. */
interface Question<T> {
	/** Starts the reason when it fails: "part 2 of 3". */
	label?: string;
	/** Time it needs beyond the decision's budget. */
	extraMs?: number;
	first: Try<T>;
	again: (invalid: string) => Try<T>;
}

type Ask = <T>(question: Question<T>) => Promise<T>;

/** What a decision settles with. */
interface Settlement<R> {
	action: string;
	reason: string;
	output: Record<string, unknown>;
	value: R;
}

/** What a decision is going to ask, and what it makes of the answers. */
interface Script<R> {
	/** The first prompt that will be sent, for the run's record. */
	opening: { prompt: string; extraMs?: number };
	cwd: string;
	attachTaskId: boolean;
	extraInput?: Record<string, unknown>;
	perform: (
		ask: Ask,
		keep: (more: Record<string, unknown>) => Promise<void>,
	) => Promise<Settlement<R>>;
}

const again = (prompt: string, invalid: string) =>
	`${prompt}\n\nYour previous response was invalid: ${invalid}\nRespond with ONLY valid JSON.`;

/** A question whose every try has the same prompt, but for what was wrong. */
function plainQuestion<T>(
	prompt: string,
	read: (reply: string) => T,
	more: { label?: string; extraMs?: number } = {},
): Question<T> {
	return {
		...more,
		first: { prompt, read },
		again: (invalid) => ({ prompt: again(prompt, invalid), read }),
	};
}

/**
 * A question about a diff. Each try carries new markers, and its answer counts
 * only if it repeats them.
 */
function markedQuestion<T>(
	build: (markers: string[]) => string,
	read: (reply: string, markers: string[]) => T,
	more: { label?: string; extraMs?: number },
): Question<T> {
	const make = (invalid: string | null): Try<T> => {
		const markers = newMarkers();
		const prompt = build(markers);
		return {
			prompt: invalid === null ? prompt : again(prompt, invalid),
			read: (reply) => read(reply, markers),
		};
	};
	return { ...more, first: make(null), again: make };
}

/** What stands for the markers in the name a part's answer is kept under. */
const NO_MARKERS = ["[start]", "[middle]", "[end]"];

/** How one review mode words its question and reads its answer. */
interface ReviewerWords {
	agent: boolean;
	prompt: (diff: string, part: PartContext | null) => string;
	read: (reply: string) => {
		markers: string[] | undefined;
		assessment: PartAssessment;
	};
}

/** One answer's criteria as a whole review's: "partial" proves nothing. */
const asWhole = (a: PartAssessment): ReviewAssessment => ({
	...a,
	criteria: a.criteria.map(({ files: _, ...c }) => ({
		...c,
		verdict: c.verdict === "partial" ? "uncertain" : c.verdict,
	})),
});

interface Outcome<R> {
	status: DecisionStatus;
	reason: string;
	value?: R;
	decisionId?: number;
	brainRunId?: string;
	cause?: ReviewFailureCause;
	/** Set when the decision stopped to wait. */
	waits?: ReviewWaits;
}

/** No try of a question got a usable answer. */
class InvalidReplyError extends Error {}

/** What a review's next call needs, and who has it. */
type ReviewWaits = Extract<ReviewHold, { waits: unknown }>["waits"];

/** A review cannot make its next call yet: no failure, and no verdict. */
class ReviewWaitError extends Error {
	constructor(readonly waits: ReviewWaits) {
		super(`waits for the codex login: ${waits.words}`);
		this.name = "ReviewWaitError";
	}
}

/** The spending chokepoint refused a call a decision still had to make. */
class SpendingRefusedError extends Error {
	constructor(point: string) {
		super(notRunSpending(point));
		this.name = "SpendingRefusedError";
	}
}

/** Per-decision overrides of the spine's defaults. */
interface DecisionOpts {
	/** Overrides the brain's model for this decision point. */
	model?: string;
	/** Overrides the brain's transport (agent review). */
	inference?: InferenceClient;
	timeoutMs?: number;
	/** Tries per question. Default: first try + one feedback retry. */
	maxAttempts?: number;
	/**
	 * Asked before every call but the first, for a transport that has to take
	 * a turn each time: what to call through, or who has the turn.
	 */
	nextTurn?: () => { inference: InferenceClient } | { waits: ReviewWaits };
}

const DISABLED_REASON = "brain disabled for this project";
const notRunSpending = (point: string) =>
	point === "critic"
		? REVIEW_NOT_RUN_SPENDING
		: `${point} not run: spending limit`;
const MAX_ATTEMPTS = 2; // first try + ONE feedback retry
const RAW_LOG_CAP = 256 * 1024;
const P95_WINDOW = 200;

export class BrainService implements BrainPort {
	/** Mutable: toggled live via `setEnabled`. */
	enabled: boolean;
	private readonly deps: BrainServiceDeps;
	private readonly log: Logger;
	private readonly timeoutMs: number;
	private readonly diffs: DiffSource;
	private readonly byRun = new Map<string, Inflight>();
	private readonly byDecision = new Map<number, Inflight>();
	private samples: number[] = [];
	private calls = 0;
	private failures = 0;
	private timeouts = 0;

	constructor(deps: BrainServiceDeps) {
		this.deps = deps;
		this.enabled = deps.enabled;
		this.log = deps.log.child({ svc: "brain" });
		this.timeoutMs = deps.timeoutMs ?? BRAIN_DEFAULT_TIMEOUT_MS;
		this.diffs = deps.diffs ?? new GitDiffSource(deps.projectRoot);
	}

	/** In-flight calls are left alone; the gate applies to the next `decide`. */
	setEnabled(on: boolean): void {
		this.enabled = on;
	}

	// ---------- BrainPort ----------

	/**
	 * Change review in either mode. Independence is decided before any model
	 * is called: a reviewer equal to the worker (same model on the same
	 * harness) is replaced by the first independent fallback, else the review
	 * fails closed with cause `reviewer_not_independent`. A usable verdict is
	 * floored (`floorVerdict`) and recorded in `review_verdicts`.
	 */
	/**
	 * Claim the login an agent reviewer would need, before the review step
	 * begins; null when this review launches no agent that takes a turn.
	 */
	async holdReview(ctx: BrainCallCtx): Promise<ReviewHold | null> {
		const login = this.deps.reviewLogin;
		if (!login) return null;
		const { agentInference } = await this.reviewPlan(ctx);
		if (!agentInference) return null;
		const reviewerRunId = `review-${ulid()}`;
		const waits = login.claim(reviewerRunId);
		return waits ? { waits } : { reviewerRunId };
	}

	/** What a review of `ctx` is: the task, and the agent that does it, if one. */
	private async reviewPlan(ctx: BrainCallCtx) {
		const policy = this.deps.review ?? DEFAULT_REVIEW_POLICY;
		const task = ctx.taskId
			? await Promise.resolve(this.deps.tasks?.get(ctx.taskId)).catch(
					() => null,
				)
			: null;
		const wantsAgent =
			policy.mode === "agent" ||
			(task?.labels ?? []).includes(AGENT_REVIEW_LABEL);
		const agentInference =
			wantsAgent && ctx.branch
				? (this.deps.agentReview?.(
						{
							runId: ctx.runId,
							baseSha: ctx.baseSha,
							runWorkspace: ctx.workspacePath,
						},
						ctx.reviewerRunId,
					) ?? null)
				: null;
		return { policy, task, wantsAgent, agentInference };
	}

	async critic(ctx: BrainCallCtx): Promise<CriticResult> {
		try {
			return await this.runReview(ctx);
		} finally {
			// The launch took the claim over; a review that launched none drops it.
			if (ctx.reviewerRunId) this.deps.reviewLogin?.release(ctx.reviewerRunId);
		}
	}

	private async runReview(ctx: BrainCallCtx): Promise<CriticResult> {
		const subjectRun = await this.deps.registry
			.get(ctx.runId)
			.catch(() => null);
		const { policy, task, wantsAgent, agentInference } =
			await this.reviewPlan(ctx);
		const round = (task?.reviewRound ?? 0) + 1;
		const mode: ReviewMode = agentInference ? "agent" : "critic";
		if (wantsAgent && mode !== "agent") {
			this.log.warn(
				{ runId: ctx.runId, taskId: ctx.taskId },
				"agent review unavailable for this run; the critic reviews instead",
			);
		}

		const reviewerHarness = this.deps.providerId;
		const worker = {
			harness: subjectRun?.harness ?? subjectRun?.providerId ?? null,
			model: subjectRun?.model ?? null,
		};
		const primary = this.deps.reviewModel ?? this.deps.model;
		const candidates = [primary, ...policy.fallbackModels];
		const reviewerModel = policy.requireIndependent
			? pickIndependentReviewer(worker, reviewerHarness, candidates)
			: primary;
		if (reviewerModel === null) {
			return {
				status: "failed",
				mode,
				cause: "reviewer_not_independent",
				reason: `reviewer not independent: the work was done by ${worker.model ?? "an unknown model"} on ${worker.harness ?? "an unknown harness"}, and no reviewer candidate (${candidates.join(", ")}) on ${reviewerHarness} differs from it`,
			};
		}
		const independent = isIndependent(worker, {
			harness: reviewerHarness,
			model: reviewerModel,
		});
		const failedChecks = (ctx.verify?.checks ?? []).filter((c) => !c.ok).length;

		const finish = (a: ReviewAssessment, subject: SubjectFacts) => {
			const expected = acceptanceCriteria(subject);
			const covered = new Set(a.criteria.map((item) => item.criterion));
			const complete = expected.every((criterion) => covered.has(criterion));
			// The agent's word alone is not evidence: met + claimed counts as not met.
			const onlyClaimed = a.criteria.filter(
				(item) => item.verdict === "met" && item.evidenceClass === "claimed",
			);
			const floor = floorVerdict({
				verdict: a.modelVerdict,
				findings: a.findings,
				criteria: a.criteria,
				criteriaComplete: complete,
				fakeDone: a.fakeDone,
				scopeCreep: a.scopeCreep,
				failedChecks,
			});
			const accepted = floor.verdict === "merge";
			const flagged = !accepted;
			const concerns = [
				...a.concerns,
				...onlyClaimed.map((item) => {
					const n = expected.indexOf(item.criterion);
					const label = n >= 0 ? `criterion ${n + 1}` : `"${item.criterion}"`;
					return `${label} is met only on the agent's word`;
				}),
				...(complete
					? []
					: ["acceptance criteria were not assessed completely"]),
				...(floor.raisedBy.length > 0
					? [
							`verdict raised from ${floor.modelVerdict} to ${floor.verdict}: ${floor.raisedBy.join(", ")}`,
						]
					: []),
			];
			return {
				action: flagged ? "flagged" : "accepted",
				reason: concerns.join("; "),
				output: {
					criteria: a.criteria,
					findings: a.findings,
					fakeDone: a.fakeDone,
					scopeCreep: a.scopeCreep,
					verdict: floor.verdict,
					modelVerdict: floor.modelVerdict,
					floorReasons: floor.raisedBy,
					mode,
					round,
					accepted,
					flagged,
					concerns,
					implementerModel: subject.implementerModel,
					reviewerModel,
					reviewerHarness,
					sameModel: subject.implementerModel === reviewerModel,
					independent,
				},
				value: {
					flagged,
					accepted,
					criteria: a.criteria,
					verdict: floor.verdict,
					modelVerdict: floor.modelVerdict,
					findings: a.findings,
				},
			};
		};

		const words = (subject: SubjectFacts, facts: DiffFacts): ReviewerWords =>
			agentInference
				? {
						agent: true,
						prompt: (diff, part) =>
							buildAgentReviewPrompt(
								subject,
								ctx.baseSha,
								facts.stat,
								facts.commits,
								diff,
								part,
							),
						read: (reply) => {
							const { verdict, body } = parseAgentReview(reply);
							return {
								markers: body.markers,
								assessment: {
									modelVerdict: verdict,
									findings: body.findings,
									criteria: body.criteria,
									fakeDone: body.fakeDone,
									scopeCreep: body.scopeCreep,
									concerns: body.summary ? [body.summary] : [],
								},
							};
						},
					}
				: {
						agent: false,
						prompt: (diff, part) =>
							buildCriticPrompt(subject, diff, facts.commits, part),
						read: (reply) => {
							const c = CriticSchema.parse(extractJson(reply));
							const said: ReviewVerdict =
								c.verdict ?? (c.accepted ? "merge" : "fix");
							return {
								markers: c.markers,
								assessment: {
									// `accepted: false` with `verdict: merge` is not a merge.
									modelVerdict: c.accepted ? said : stricter(said, "fix"),
									findings: c.findings,
									criteria: c.criteria,
									fakeDone: c.fakeDone,
									scopeCreep: c.scopeCreep,
									concerns: c.concerns,
								},
							};
						},
					};

		// A reviewer on a login that serves one launch at a time claimed it for
		// its first. Every later call is another launch, so it takes a claim of
		// its own, under its own name.
		const claimed: string[] = [];
		const login = this.deps.reviewLogin;
		const nextTurn =
			agentInference && login && ctx.reviewerRunId
				? () => {
						const reviewerRunId = `review-${ulid()}`;
						const waits = login.claim(reviewerRunId);
						if (waits) return { waits };
						claimed.push(reviewerRunId);
						const inference = this.deps.agentReview?.(
							{
								runId: ctx.runId,
								baseSha: ctx.baseSha,
								runWorkspace: ctx.workspacePath,
							},
							reviewerRunId,
						);
						if (!inference) {
							throw new Error("the agent reviewer is no longer available");
						}
						return { inference };
					}
				: undefined;

		const r = await this.decide("critic", ctx, {
			role: "critic",
			model: reviewerModel,
			...(agentInference
				? {
						inference: agentInference,
						timeoutMs:
							this.deps.agentReviewTimeoutMs ?? AGENT_REVIEW_DEFAULT_TIMEOUT_MS,
						// One agent run is expensive; a broken contract goes to a human.
						maxAttempts: 1,
						...(nextTurn ? { nextTurn } : {}),
					}
				: {}),
			script: (subject, facts, parts) =>
				this.reviewScript({
					subjectRunId: ctx.runId,
					key: `${mode}\0${reviewerModel}`,
					subject,
					files: listingOf(facts),
					parts,
					words: words(subject, facts),
					failedChecks,
					finish: (assessment) => finish(assessment, subject),
				}),
		});

		// The launches took these over; one that launched nothing drops its own.
		for (const id of claimed) login?.release(id);
		if (r.waits) {
			return {
				status: "waiting",
				mode,
				reason: r.reason,
				waits: r.waits,
			};
		}
		if (r.status !== "ok" || !r.value) {
			return {
				status: "failed",
				mode,
				reason: r.reason,
				...(r.cause ? { cause: r.cause } : {}),
			};
		}
		const v = r.value;
		await this.recordVerdict({
			taskId: ctx.taskId,
			subjectRunId: ctx.runId,
			reviewerRunId: r.brainRunId ?? null,
			decisionId: r.decisionId ?? null,
			mode,
			reviewerHarness,
			reviewerModel,
			round,
			verdict: v.verdict,
			findings: v.findings,
			criteria: v.criteria,
			independent,
		}).catch((e) => {
			this.log.warn(
				{ runId: ctx.runId, err: String(e) },
				"could not record the review verdict",
			);
		});
		return {
			status: "ok",
			flagged: v.flagged,
			accepted: v.accepted,
			criteria: v.criteria,
			reason: r.reason,
			verdict: v.verdict,
			modelVerdict: v.modelVerdict,
			findings: v.findings,
			mode,
			round,
			reviewer: { harness: reviewerHarness, model: reviewerModel },
			independent,
		};
	}

	private async recordVerdict(
		row: Omit<typeof reviewVerdicts.$inferInsert, "id" | "createdAt">,
	): Promise<void> {
		await this.deps.handle.db
			.insert(reviewVerdicts)
			.values({ ...row, id: ulid(), createdAt: new Date() });
	}

	/**
	 * Not part of `BrainPort`; only `Maintenance.regressionSweep` calls it (via
	 * `DiagnosePort`). No diff to gather and no subject run.
	 */
	async diagnose(ctx: DiagnoseCtx): Promise<DiagnoseResult> {
		const r = await this.runDecision<{
			verdict: NonNullable<DiagnoseResult["verdict"]>;
		}>(
			"diagnose",
			"diagnose",
			{ taskId: ctx.taskId, subjectRunId: null },
			async () => {
				const question = plainQuestion(buildDiagnosePrompt(ctx), (reply) => {
					const d = DiagnoseSchema.parse(extractJson(reply));
					return {
						action: d.verdict,
						reason: d.reason,
						output: { ...d },
						value: { verdict: d.verdict },
					};
				});
				return {
					opening: question.first,
					cwd: this.deps.projectRoot ?? process.cwd(),
					attachTaskId: ctx.taskId !== null,
					extraInput: { check: ctx.check },
					perform: (ask) => ask(question),
				};
			},
		);
		return r.status === "ok" && r.value
			? { status: "ok", verdict: r.value.verdict, reason: r.reason }
			: { status: "failed", reason: r.reason };
	}

	// ---------- control surface ----------

	/**
	 * Aborts the in-flight call for a decision id or brain run id (unwinds as
	 * `aborted`). With nothing in flight, parks a stranded `running` row.
	 */
	async stop(ref: string | number): Promise<boolean> {
		const entry =
			typeof ref === "number" ? this.byDecision.get(ref) : this.byRun.get(ref);
		if (entry) {
			entry.stopped = true;
			entry.controller.abort();
			return true;
		}
		const where =
			typeof ref === "number"
				? eq(decisions.id, ref)
				: eq(decisions.brainRunId, ref);
		const rows = await this.deps.handle.db
			.update(decisions)
			.set({ status: "aborted", finishedAt: new Date() })
			.where(and(where, eq(decisions.status, "running")))
			.returning({ id: decisions.id });
		return rows.length > 0;
	}

	/** A re-asked decision points at its replacement (§6.2 reconcile). */
	async markSuperseded(decisionId: number, bySeq: number): Promise<void> {
		await this.deps.handle.db
			.update(decisions)
			.set({ supersededBy: bySeq })
			.where(eq(decisions.id, decisionId));
	}

	/** Boot reconcile: mark `running` rows left by a dead daemon as aborted; finalize re-asks. */
	async reconcileOrphans(): Promise<number> {
		const rows = await this.deps.handle.db
			.update(decisions)
			.set({ status: "aborted", finishedAt: new Date() })
			.where(eq(decisions.status, "running"))
			.returning({ id: decisions.id });
		if (rows.length > 0) {
			this.log.warn(
				{ count: rows.length },
				"aborted orphaned decisions from a previous boot",
			);
		}
		return rows.length;
	}

	/** Health surface (§6.2): brain.calls / brain.failures / brain.p95_ms. */
	counters(): BrainCounters {
		const sorted = [...this.samples].sort((a, b) => a - b);
		const p95Ms =
			sorted.length === 0
				? 0
				: (sorted[
						Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
					] ?? 0);
		return {
			calls: this.calls,
			failures: this.failures,
			timeouts: this.timeouts,
			p95Ms,
		};
	}

	// ---------- the execution path (§6.2) ----------

	/** Gathers subject facts, cuts the patch, then runs the shared spine. */
	private async decide<R>(
		point: DecisionPoint,
		ctx: BrainCallCtx,
		spec: {
			role: DecisionRole;
			script: (
				subject: SubjectFacts,
				facts: DiffFacts,
				parts: PatchPart[],
			) => Promise<Pick<Script<R>, "opening" | "extraInput" | "perform">>;
		} & DecisionOpts,
	): Promise<Outcome<R>> {
		return this.runDecision<R>(
			point,
			spec.role,
			{ taskId: ctx.taskId, subjectRunId: ctx.runId },
			async () => {
				const { facts, subject } = await this.gather(ctx, point);
				// Checked on the very read the prompts are built from.
				const parts = reviewParts(facts);
				const script = await spec.script(subject, facts, parts);
				return {
					...script,
					cwd: ctx.workspacePath ?? this.deps.projectRoot ?? process.cwd(),
					attachTaskId: subject.exists,
					extraInput: {
						diffChars: facts.patch.length,
						parts: parts.length,
						...script.extraInput,
					},
				};
			},
			spec,
		);
	}

	/**
	 * The questions of one review: each part of the patch, then, only for
	 * criteria no part could judge alone and when all else passes, one across
	 * them. A part that was answered is kept and not asked again by a later try
	 * at the same question.
	 */
	private async reviewScript<R>(input: {
		subjectRunId: string;
		/** Whose answers these are: mode and model. */
		key: string;
		subject: SubjectFacts;
		files: string[];
		parts: PatchPart[];
		words: ReviewerWords;
		failedChecks: number;
		finish: (assessment: ReviewAssessment) => Settlement<R>;
	}): Promise<Pick<Script<R>, "opening" | "extraInput" | "perform">> {
		const { subject, files, parts, words, finish } = input;
		const count = parts.length;
		const asked = parts.map((part, i) => {
			const context: PartContext | null =
				count > 1
					? { index: i + 1, count, files, inside: part.continues !== null }
					: null;
			const build = (markers: string[]) =>
				words.prompt(withMarkers(part, markers), context);
			return {
				// Names the very question: any change to it is another one.
				key: createHash("sha256")
					.update(`${input.key}\0${build(NO_MARKERS)}`)
					.digest("hex"),
				question: markedQuestion(
					build,
					(reply, markers) => {
						const said = words.read(reply);
						const problem = markersProblem(markers, said.markers);
						if (problem !== null) throw new Error(problem);
						return said.assessment;
					},
					{
						...(count > 1 ? { label: `part ${i + 1} of ${count}` } : {}),
						extraMs:
							Math.floor(
								Buffer.byteLength(part.text) / PATCH_BYTES_PER_EXTRA_MINUTE,
							) * 60_000,
					},
				),
			};
		});
		const passed =
			count > 1
				? await this.passedParts(input.subjectRunId)
				: new Map<string, PartAssessment>();
		const next = asked.find((a) => !passed.has(a.key))?.question;

		return {
			opening: next
				? {
						prompt: next.first.prompt,
						...(next.extraMs ? { extraMs: next.extraMs } : {}),
					}
				: { prompt: "(every part had been answered)" },
			perform: async (ask, keep) => {
				const answers: PartAssessment[] = [];
				const done: Record<string, PartAssessment> = {};
				for (const { key, question } of asked) {
					const answer = passed.get(key) ?? (await ask(question));
					answers.push(answer);
					if (count === 1) break;
					done[key] = answer;
					await keep({ parts: done });
					// Nothing a later part says can undo a rejection.
					if (answer.modelVerdict === "reject" || answer.fakeDone) break;
				}
				if (count === 1) {
					return finish(asWhole(answers[0] as PartAssessment));
				}
				const expected = acceptanceCriteria(subject);
				const combined = combineParts(answers, expected);
				let assessment = combined.assessment;
				const listed = new Set(assessment.criteria.map((c) => c.criterion));
				if (
					answers.length === count &&
					input.failedChecks === 0 &&
					expected.every((criterion) => listed.has(criterion)) &&
					onlyOpenRemains(combined)
				) {
					const given = relevantFiles(parts, combined.open);
					const code = given.map((f) => f.text).join("");
					const bytes = Buffer.byteLength(code);
					// "met" is only ever said by a call that was given the code.
					if (bytes > REVIEW_PART_BYTES) {
						throw new ChangeNotWholeError(
							`${combined.open.length === 1 ? "a criterion is" : "criteria are"} delivered by files no one part shows whole, and they come to ${Math.ceil(bytes / 1024)} KiB, over the ${REVIEW_PART_BYTES / 1024} KiB one call is given`,
						);
					}
					const said = await ask(
						markedQuestion(
							(markers) =>
								buildAcrossPrompt(
									subject,
									combined.open.map((o) => o.criterion),
									count,
									files,
									withMarkers({ text: code, continues: null }, markers),
									words.agent,
								),
							(reply, markers) => {
								const answer = AcrossSchema.parse(extractJson(reply));
								const problem = markersProblem(markers, answer.markers);
								if (problem !== null) throw new Error(problem);
								return {
									modelVerdict: answer.verdict,
									findings: answer.findings,
									criteria: answer.criteria,
								};
							},
							{
								label: "judging across the parts",
								extraMs:
									Math.floor(bytes / PATCH_BYTES_PER_EXTRA_MINUTE) * 60_000,
							},
						),
					);
					assessment = judgedAcross(combined, said, fileNames(given));
				}
				const settled = finish(
					asWhole({
						...assessment,
						concerns: [
							answers.length < count
								? `reviewed in ${count} parts: part ${answers.length} rejected the change, and the later parts were not reviewed`
								: `reviewed in ${count} parts: no one call was given the whole change`,
							...assessment.concerns,
						],
					}),
				);
				return {
					...settled,
					output: {
						...settled.output,
						partCount: count,
						partsReviewed: answers.length,
					},
				};
			},
		};
	}

	/**
	 * Parts already answered for this run's change by tries that did not finish,
	 * newest first. A finished review ends what may be built on.
	 */
	private async passedParts(
		subjectRunId: string,
	): Promise<Map<string, PartAssessment>> {
		const rows = await this.deps.handle.db
			.select({ status: decisions.status, output: decisions.output })
			.from(decisions)
			.where(
				and(
					eq(decisions.subjectRunId, subjectRunId),
					eq(decisions.role, "critic"),
				),
			)
			.orderBy(desc(decisions.id));
		const out = new Map<string, PartAssessment>();
		for (const row of rows) {
			if (row.status === "ok") break;
			if (row.status === "running") continue;
			const parts = (row.output as { parts?: unknown } | null)?.parts;
			if (!parts || typeof parts !== "object") continue;
			for (const [key, value] of Object.entries(parts)) {
				const read = KeptPartSchema.safeParse(value);
				if (read.success && !out.has(key)) out.set(key, read.data);
			}
		}
		return out;
	}

	/**
	 * Shared spine (§6.2): registry run, `decisions` row, a feedback retry per
	 * question, timeout race, fail-closed settlement on every exit path. What
	 * is asked is `prepare()`'s job.
	 */
	private async runDecision<R>(
		point: string,
		role: DecisionRole,
		linkage: { taskId: string | null; subjectRunId: string | null },
		prepare: () => Promise<Script<R>>,
		opts: DecisionOpts = {},
	): Promise<Outcome<R>> {
		const model = opts.model ?? this.deps.model;
		const baseMs = opts.timeoutMs ?? this.timeoutMs;
		const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
		// Disabled: record nothing, return a non-permissive status.
		if (!this.enabled) return { status: "failed", reason: DISABLED_REASON };
		// Over a spending limit no model is asked, and nothing passes: the
		// result is a failed call, never a verdict.
		if (await this.spendingRefuses()) {
			this.log.warn({ point, runId: linkage.subjectRunId }, "spending limit");
			return {
				status: "failed",
				reason: notRunSpending(point),
				cause: "spending_limit",
			};
		}

		const startedAt = Date.now();
		this.calls++;
		let entry: Inflight | null = null;

		try {
			const script = await prepare();
			const openingMs = baseMs + (script.opening.extraMs ?? 0);

			const run = await this.deps.registry.create({
				kind: "brain",
				label: `${point}:${linkage.subjectRunId ?? linkage.taskId ?? point}`,
				model,
				providerId: this.deps.providerId,
				reasoningEffort: this.deps.reasoningEffort,
				cwd: script.cwd,
				...(script.attachTaskId && linkage.taskId
					? { taskId: linkage.taskId }
					: {}),
				...(linkage.subjectRunId ? { parentRunId: linkage.subjectRunId } : {}),
				initialPrompt: script.opening.prompt,
			});
			const dir = this.deps.registry.runDir(run.id);
			await this.writePrompt(dir, point, model, linkage, [
				{ heading: "attempt 1", prompt: script.opening.prompt },
			]);

			const decisionId = await this.insertDecision(
				role,
				model,
				linkage,
				run.id,
				{
					point,
					promptChars: script.opening.prompt.length,
					timeoutMs: openingMs,
					...script.extraInput,
				},
			);

			entry = {
				model,
				inference: opts.inference ?? this.deps.inference,
				controller: new AbortController(),
				decisionId,
				runId: run.id,
				timedOut: false,
				stopped: false,
				usage: {},
				calls: 0,
				label: null,
				budgetMs: openingMs,
				kept: {},
			};
			this.byRun.set(run.id, entry);
			this.byDecision.set(decisionId, entry);
			await this.deps.registry.transition(run.id, "running", {
				from: "starting",
			});

			const live = entry;
			const overall = startedAt + Math.max(REVIEW_OVERALL_MS, openingMs);
			const prompts: { heading: string; prompt: string }[] = [];
			const transcript: string[] = [];
			const ask: Ask = async <T>(question: Question<T>): Promise<T> => {
				if (live.stopped) throw new Error("aborted");
				const opening = live.calls === 0;
				const budget = baseMs + (question.extraMs ?? 0);
				const from = opening ? startedAt : Date.now();
				const deadline = Math.min(from + budget, overall);
				live.label = question.label ?? null;
				// What it is really given: less when the whole review is running out.
				live.budgetMs = Math.max(0, deadline - from);
				live.controller = new AbortController();
				const timer = setTimeout(
					() => {
						live.timedOut = true;
						live.controller.abort();
					},
					Math.max(0, deadline - Date.now()),
				);
				try {
					let invalid = "";
					let next = question.first;
					for (let attempt = 0; attempt < maxAttempts; attempt++) {
						if (attempt > 0) next = question.again(invalid);
						const heading = `${question.label ? `${question.label}, ` : ""}attempt ${attempt + 1}`;
						prompts.push({ heading, prompt: next.prompt });
						await this.writePrompt(dir, point, model, linkage, prompts);
						// Each call after the first asks the chokepoint again: what
						// was spent so far may have reached the limit.
						if (live.calls > 0 && (await this.spendingRefuses()))
							throw new SpendingRefusedError(point);
						if (live.calls > 0 && opts.nextTurn) {
							const turn = opts.nextTurn();
							if ("waits" in turn) throw new ReviewWaitError(turn.waits);
							live.inference = turn.inference;
						}
						const remaining = deadline - Date.now();
						if (remaining <= 0) {
							live.timedOut = true;
							throw new Error("brain call exceeded its budget");
						}
						live.calls++;
						const text = await this.infer(next.prompt, remaining, live);
						transcript.push(`### ${heading}\n${text}`);
						await this.writeRaw(dir, transcript);
						try {
							return next.read(text);
						} catch (e) {
							invalid = zodMessage(e);
							this.log.warn(
								{
									point,
									runId: linkage.subjectRunId,
									attempt: attempt + 1,
									...(question.label ? { question: question.label } : {}),
									err: invalid,
								},
								"brain response rejected",
							);
						}
					}
					throw new InvalidReplyError(
						`invalid response after ${maxAttempts} attempts: ${invalid}`,
					);
				} finally {
					clearTimeout(timer);
				}
			};
			const keep = (more: Record<string, unknown>) => this.keep(live, more);

			const settled = await script.perform(ask, keep);
			await this.settle(live, "ok", settled.action, settled.reason, {
				...settled.output,
				attempts: live.calls,
			});
			this.sample(Date.now() - startedAt);
			return {
				status: "ok",
				reason: settled.reason,
				value: settled.value,
				decisionId,
				brainRunId: run.id,
			};
		} catch (e) {
			if (e instanceof ReviewWaitError && entry) {
				// Stopped, not failed: what was answered is kept for the next try.
				const reason = entry.label ? `${entry.label}: ${e.message}` : e.message;
				this.log.info(
					{ point, runId: linkage.subjectRunId, holder: e.waits.holder },
					"review waits",
				);
				await this.settle(entry, "aborted", null, reason, entry.kept, WAITED);
				this.sample(Date.now() - startedAt);
				return { status: "aborted", reason, waits: e.waits };
			}
			// The port never throws: classify, record, fail closed.
			const status: DecisionStatus = entry?.timedOut
				? "timeout"
				: entry?.stopped
					? "aborted"
					: "failed";
			const what =
				status === "timeout"
					? `brain call timed out after ${entry?.budgetMs ?? baseMs}ms`
					: status === "aborted"
						? "brain call aborted"
						: e instanceof Error
							? e.message
							: String(e);
			// A change that cannot be judged whole is no one question's failure.
			const reason =
				entry?.label && !(e instanceof ChangeNotWholeError)
					? `${entry.label}: ${what}`
					: what;
			this.failures++;
			if (status === "timeout") this.timeouts++;
			this.log.error(
				{ point, runId: linkage.subjectRunId, status, err: reason },
				"brain call failed",
			);
			if (entry) {
				await this.settle(entry, status, null, reason, {
					...entry.kept,
					...(e instanceof InvalidReplyError ? { attempts: entry.calls } : {}),
				}).catch((err) => {
					this.log.error({ err: String(err) }, "failed to settle decision");
				});
			}
			this.sample(Date.now() - startedAt);
			// A reviewer that changed what it judged: its verdict is discarded.
			const cause: ReviewFailureCause | undefined =
				e instanceof Error && e.name === "ReviewerModifiedError"
					? "reviewer_modified_checkout"
					: e instanceof ChangeNotWholeError
						? "change_not_whole"
						: e instanceof SpendingRefusedError
							? "spending_limit"
							: undefined;
			return { status, reason, ...(cause ? { cause } : {}) };
		} finally {
			if (entry) {
				this.byRun.delete(entry.runId);
				this.byDecision.delete(entry.decisionId);
			}
		}
	}

	/** Records on a running decision what a later try may build on. */
	private async keep(
		entry: Inflight,
		more: Record<string, unknown>,
	): Promise<void> {
		entry.kept = { ...entry.kept, ...more };
		await this.deps.handle.db
			.update(decisions)
			.set({ output: entry.kept })
			.where(
				and(
					eq(decisions.id, entry.decisionId),
					eq(decisions.status, "running"),
				),
			);
	}

	/** The chokepoint's answer for one model call; a count that fails refuses. */
	private async spendingRefuses(): Promise<boolean> {
		try {
			const blocks = await this.deps.spending.admit(
				{
					runId: null,
					kind: "call",
					accountKey: this.deps.accountKey,
					taskId: null,
				},
				{ ownerConfirmed: false, record: false },
			);
			return blocks.length > 0;
		} catch (e) {
			this.log.warn({ err: String(e) }, "budget evaluation failed: no call");
			return true;
		}
	}

	/** Races the transport against our abort signal so a transport ignoring it can't outlive the budget. */
	private async infer(
		prompt: string,
		timeoutMs: number,
		entry: Inflight,
	): Promise<string> {
		const signal = entry.controller.signal;
		const aborted = new Promise<never>((_, reject) => {
			const fire = () =>
				reject(new Error(entry.timedOut ? "timeout" : "aborted"));
			if (signal.aborted) fire();
			else signal.addEventListener("abort", fire, { once: true });
		});
		let reply: string | InferenceReply;
		try {
			reply = await Promise.race([
				entry.inference.complete(prompt, {
					model: entry.model,
					reasoningEffort: this.deps.reasoningEffort,
					timeoutMs,
					signal,
				}),
				aborted,
			]);
		} catch (e) {
			if (e instanceof SpentInferenceError) await this.spent(entry, e.usage);
			throw e;
		}
		if (typeof reply === "string") return reply;
		if (reply.usage) await this.spent(entry, reply.usage);
		return reply.text;
	}

	/**
	 * Counted now, not when the decision ends: the next call asks the spending
	 * limit, and a daemon that stops must not forget it.
	 */
	private async spent(entry: Inflight, usage: InferenceUsage): Promise<void> {
		entry.usage = addUsage(entry.usage, usage);
		await this.deps.registry.recordBrainSpend(entry.runId, entry.usage);
	}

	// ---------- persistence helpers ----------

	private async gather(
		ctx: BrainCallCtx,
		point: DecisionPoint,
	): Promise<{
		facts: DiffFacts;
		subject: SubjectFacts & { exists: boolean };
	}> {
		// A throw fails the decision: no verdict on a change nobody could read.
		const facts = await this.diffs.collect(ctx, point);

		const row = ctx.taskId ? await this.taskRow(ctx.taskId) : null;
		const subjectRun = await this.deps.registry
			.get(ctx.runId)
			.catch(() => null);
		const { dodSummary, failedChecks } = summarizeVerify(ctx);
		const owns = row?.owns ?? [];
		return {
			facts,
			subject: {
				exists: row !== null,
				taskId: ctx.taskId ?? "",
				title: row?.title ?? "(unknown task)",
				body: row?.body ?? "",
				criteria: row?.criteria ?? [],
				attempt: subjectRun?.attempt ?? 1,
				outcome: subjectRun?.outcome ?? "unknown",
				dodSummary,
				failedChecks,
				report: reportText(ctx.report),
				owns,
				outsideOwns: filesOutsideOwns(owns, facts.files),
				implementerModel: subjectRun?.model ?? null,
			},
		};
	}

	private async taskRow(taskId: string): Promise<{
		title: string;
		body: string;
		criteria: string[];
		owns: string[];
	} | null> {
		try {
			const task = await this.deps.tasks?.get(taskId);
			return task
				? {
						title: task.title,
						body: task.body,
						criteria: task.criteria.map((criterion) => criterion.text),
						owns: task.owns,
					}
				: null;
		} catch {
			// best-effort: prompt context degrades, the decision still runs
			return null;
		}
	}

	/** Audit trail: every prompt the model saw, in order. */
	private async writePrompt(
		dir: string,
		point: string,
		model: string,
		linkage: { taskId: string | null; subjectRunId: string | null },
		prompts: { heading: string; prompt: string }[],
	): Promise<void> {
		const header = [
			`# brain decision: ${point}`,
			"",
			`- subject run: ${linkage.subjectRunId ?? "(none)"}`,
			`- task: ${linkage.taskId ?? "(none)"}`,
			`- model: ${model}`,
			`- timeout: ${this.timeoutMs}ms`,
			"",
		].join("\n");
		const body = prompts
			.map((p) => `## ${p.heading}\n\n${p.prompt}\n`)
			.join("\n");
		await writeFileAtomic(join(dir, "prompt.md"), `${header}${body}`);
	}

	private async writeRaw(dir: string, transcript: string[]): Promise<void> {
		const text = transcript.join("\n\n");
		await writeFileAtomic(
			join(dir, "raw.log"),
			`${text.length > RAW_LOG_CAP ? `${text.slice(0, RAW_LOG_CAP)}\n…(truncated)` : text}\n`,
		);
	}

	private async insertDecision(
		role: DecisionRole,
		model: string,
		linkage: { taskId: string | null; subjectRunId: string | null },
		brainRunId: string,
		input: Record<string, unknown>,
	): Promise<number> {
		// The `decision.recorded` event commits with the row.
		const stored = await this.deps.handle.withTx(async (tx) => {
			const [row] = await tx
				.insert(decisions)
				.values({
					ts: new Date(),
					role,
					taskId: linkage.taskId,
					subjectRunId: linkage.subjectRunId,
					brainRunId,
					model,
					status: "running",
					input,
					output: {},
				})
				.returning({ id: decisions.id });
			if (!row) throw new Error("decision insert returned no row");
			const event = await appendEvent(tx, {
				type: "decision.recorded",
				...(linkage.taskId ? { taskId: linkage.taskId } : {}),
				...(linkage.subjectRunId ? { runId: linkage.subjectRunId } : {}),
				payload: {
					id: row.id,
					role,
					phase: "inserted",
					status: "running",
					taskId: linkage.taskId,
					subjectRunId: linkage.subjectRunId,
				},
			});
			return { id: row.id, event };
		});
		this.deps.bus.publish([stored.event]);
		return stored.id;
	}

	/** Decision row + registry run reach their terminal state together (§6.2). */
	private async settle(
		entry: Inflight,
		status: Exclude<DecisionStatus, "running">,
		action: string | null,
		reason: string,
		output: Record<string, unknown>,
		/** How the brain run ended, when the status alone would say it wrong. */
		ended: (typeof RUN_TERMINAL)[keyof typeof RUN_TERMINAL] | null = null,
	): Promise<void> {
		const finishedAt = new Date();
		const startedTs = await this.decisionStartedAt(entry.decisionId);
		const usage = Object.keys(entry.usage).length > 0 ? entry.usage : null;
		const settledEvent = await this.deps.handle.withTx(async (tx) => {
			const [row] = await tx
				.update(decisions)
				.set({
					status,
					action,
					reason: reason || null,
					output,
					usage,
					durationMs:
						startedTs === null ? null : finishedAt.getTime() - startedTs,
					finishedAt,
				})
				.where(eq(decisions.id, entry.decisionId))
				.returning({
					role: decisions.role,
					taskId: decisions.taskId,
					subjectRunId: decisions.subjectRunId,
					kind: decisions.kind,
				});
			if (!row) return null;
			return appendEvent(tx, {
				type: "decision.recorded",
				...(row.taskId ? { taskId: row.taskId } : {}),
				...(row.subjectRunId ? { runId: row.subjectRunId } : {}),
				payload: {
					id: entry.decisionId,
					role: row.role,
					phase: "settled",
					status,
					kind: row.kind,
					action,
					taskId: row.taskId,
					subjectRunId: row.subjectRunId,
				},
			});
		});
		if (settledEvent) this.deps.bus.publish([settledEvent]);

		const term = ended ?? RUN_TERMINAL[status];
		await this.deps.registry.transition(entry.runId, term.state, {
			outcome: term.outcome,
			// The host ran this call and timed or aborted it itself.
			evidence: { provenance: "host-observed", source: "brain-call" },
			...(status === "timeout" ? { killReason: "watchdog-wall" as const } : {}),
			...(status === "aborted" && !ended
				? { killReason: "manual" as const }
				: {}),
			note: reason.slice(0, 400) || status,
			finishedAt,
			...(usage ? { usage } : {}),
		});
	}

	private async decisionStartedAt(id: number): Promise<number | null> {
		const [row] = await this.deps.handle.db
			.select({ ts: decisions.ts })
			.from(decisions)
			.where(eq(decisions.id, id));
		return row?.ts ? row.ts.getTime() : null;
	}

	private sample(ms: number): void {
		this.samples.push(ms);
		if (this.samples.length > P95_WINDOW)
			this.samples = this.samples.slice(-P95_WINDOW);
	}
}
