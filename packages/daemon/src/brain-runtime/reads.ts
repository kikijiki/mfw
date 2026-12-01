import type { ProjectDbHandle } from "@mfw/db/client";
import {
	listAttemptOutcomes,
	OUTCOME_GROUP_KEYS,
	type OutcomeGroupKey,
	outcomePrior,
	summarizeOutcomes,
} from "@mfw/db/outcomes";
import {
	type DecisionContextRefs,
	decisions,
	engineKv,
	reviewVerdicts,
} from "@mfw/db/schema";
import { spendTotals } from "@mfw/db/spend";
import { and, desc, eq, gte, or } from "drizzle-orm";
import { z } from "zod";
import { parseAgentEvents } from "../agents/events.ts";
import type { Logger } from "../log.ts";
import type { HostExecutedChange } from "../merge-gate.ts";
import type { ProviderHold } from "../routing.ts";
import {
	ChangeUnreadableError,
	changedEntries,
	PLAIN_DIFF,
	readWhole,
	runResultCommit,
} from "../run-change.ts";
import type { RunRegistry, RunRow } from "../run-registry.ts";
import type { TaskService, TaskWithRefs } from "../task-service.ts";
import type { UsageSubscription } from "../usage-monitor.ts";
import { AS_WRITTEN, CLIP, type Clips, FOR_CHAT } from "./clip.ts";
import type { Provenance } from "./decision-rights.ts";
import { taskProvenance } from "./provenance.ts";
import {
	type CardView,
	recordSeen,
	type SeenCard,
	SHORTENED_NOTE,
	type Shortened,
	shortenedFields,
} from "./shortened.ts";

/**
 * The brain's read tools (design §2.2): no audit row, rate-limited. They are
 * the only way a turn sees more than its digest. `refsFor` hands the act
 * tools what a turn looked at, for `decisions.context_refs`.
 */

/** What the read and act tools need to know about the running daemon. */
export interface BrainWorld {
	maxConcurrent(): number;
	/** Most planning runs (`spawn` role `plan`) live at once; default 2. */
	maxPlanRuns?(): number;
	/** Provider holds currently in force, keyed by hold key. */
	providerHolds?(): Promise<Record<string, ProviderHold>>;
	/** Subscription usage windows (`UsageMonitor.snapshot`): report only, holds are in `providerHolds`. */
	subscriptionUsage?(): UsageSubscription[];
	/** Budgets with current spend (`BudgetService.list`), for `capacity`. */
	budgets?(): Promise<
		{
			id: string;
			key: string;
			kind: string;
			unit: string;
			used: number;
			limit: number;
			phase: string;
			windowResetsAt: number;
		}[]
	>;
	/** The exhausted resource budget a task depends on, or null (`BudgetService.holdFor`). */
	budgetHold?(task: {
		requiresResources?: readonly (string | { id: string })[] | null;
		executionTarget?: string | null;
	}): Promise<{ key: string; until: number; reason: string } | null>;
	/** `set_budget` validation against the configured ceiling (`BudgetService.checkBrainLimit`). */
	checkBudget?(input: {
		budget: string;
		limitUsd?: number;
		limitTokens?: number;
		window?: string;
	}): Promise<
		| { ok: true; id: string; limit: number; ceiling: number; unit: string }
		| { ok: false; code: string; message: string; fix: string }
	>;
	/** The route's hold for a task, when its account is held. */
	routeHeld?(
		task: TaskWithRefs,
		/** The brain's own harness / model pick, when the call names one. */
		pick?: { provider?: string; model?: string },
	): Promise<{ key: string; until: number; reason: string } | null>;
	/** Every file a run changed, or null when they cannot be listed (read as protected). */
	changedFiles?(run: RunRow): Promise<string[] | null>;
	/**
	 * The review's own rule for an approval (`ReviewService.assertApprovable`):
	 * the run's change reads whole, is `commit`, and `unshown` names exactly the
	 * files that cannot be shown. Throws otherwise. A person's pick needs it.
	 */
	assertApprovable?(
		run: RunRow & { taskId: string },
		commit: string,
		unshown: readonly string[],
	): Promise<void>;
	/** The run's host-executed content, to bind an approved `select_winner` to it. */
	hostExecutedChange?(run: RunRow): Promise<HostExecutedChange | null>;
	/**
	 * Carry out the owner's answer to a dev environment card
	 * (`containment/dev-env-card.ts`): allow at the card's commit, or deny.
	 */
	envDecision?(
		args: Record<string, unknown>,
		approved: boolean,
	): Promise<{ ok: true } | { ok: false; message: string }>;
	/** Master stop and per-project pause, as a reason. */
	dispatchPaused?():
		| { reason: string }
		| null
		| Promise<{ reason: string } | null>;
}

/**
 * The paths to read for one file of a change. A moved file is read under both
 * its names: under the new one alone it looks written from nothing, and what
 * was taken from where it stood is not said.
 */
async function withOldName(
	root: string,
	base: string,
	commit: string,
	path: string,
): Promise<string[]> {
	const key = Buffer.from(path).toString("hex");
	const moved = (await changedEntries(root, base, commit)).find(
		(e) => e.code.startsWith("R") && e.newPath.key === key,
	);
	if (!moved) return [path];
	const bytes = Buffer.from(moved.oldPath.key, "hex");
	const old = bytes.toString("utf8");
	// A name that is not text cannot be passed to git as it is.
	return Buffer.from(old).equals(bytes) ? [old, path] : [path];
}

export class BrainReadError extends Error {
	constructor(
		readonly code:
			| "unknown_tool"
			| "invalid_args"
			| "not_found"
			| "rate_limited",
		message: string,
	) {
		super(message);
		this.name = "BrainReadError";
	}
}

/** What the lead is told of a change it cannot be shown. */
function changeUnreadableForLead(e: unknown): string {
	const why =
		e instanceof ChangeUnreadableError && e.why === "not_imported"
			? "mfw holds no imported work for this run (it is imported when the run ends; a refused or discarded one has none)"
			: "the project repository did not give a complete answer (a very large change can be read one path at a time)";
	return `the run's change cannot be read: ${why}. This is not an empty change.`;
}

export interface BrainReadDeps {
	handle: ProjectDbHandle;
	tasks: TaskService;
	registry: RunRegistry;
	world: BrainWorld;
	projectRoot: string;
	log: Logger;
	now?: () => number;
	/** Reads per turn before `rate_limited`. */
	maxReadsPerTurn?: number;
	/** Record what a turn is about to read; awaited before the content is returned. */
	noteProvenance?: (
		turnRunId: string,
		tags: readonly Provenance[],
	) => Promise<void>;
}

const LIVE_STATES = ["starting", "running", "ended", "finalizing"] as const;

const BoardArgs = z
	.object({
		filter: z
			.object({
				status: z.string().optional(),
				parent: z.string().optional(),
				type: z.string().optional(),
				ids: z.array(z.string()).optional(),
			})
			.optional(),
		limit: z.number().int().positive().max(500).optional(),
	})
	.strict();
const IdArgs = z.object({ id: z.string().min(1) }).strict();
const FrontierArgs = z
	.object({ limit: z.number().int().positive().max(100).optional() })
	.strict();
const RunsArgs = z
	.object({
		filter: z
			.object({
				live: z.boolean().optional(),
				taskId: z.string().optional(),
				role: z.string().optional(),
				groupId: z.string().optional(),
			})
			.optional(),
		limit: z.number().int().positive().max(200).optional(),
	})
	.strict();
const RunArgs = z.object({ runId: z.string().min(1) }).strict();
const RunLogArgs = z
	.object({
		runId: z.string().min(1),
		tail: z.number().int().positive().max(200).optional(),
		grep: z.string().max(200).optional(),
	})
	.strict();
const DiffArgs = z
	.object({
		runId: z.string().min(1),
		path: z.string().optional(),
		maxBytes: z.number().int().positive().max(100_000).optional(),
	})
	.strict();
const OutcomesArgs = z
	.object({
		groupBy: z.array(z.enum(OUTCOME_GROUP_KEYS)).max(4).default([]),
		sinceDays: z.number().int().positive().max(365).optional(),
		filter: z
			.object({
				harness: z.string().optional(),
				model: z.string().optional(),
				tier: z.string().optional(),
				size: z.string().optional(),
			})
			.optional(),
	})
	.strict();
const DecisionsArgs = z
	.object({
		filter: z
			.object({
				taskId: z.string().optional(),
				kind: z.string().optional(),
				since: z.number().optional(),
			})
			.optional(),
		limit: z.number().int().positive().max(100).optional(),
	})
	.strict();

export const READ_TOOLS = [
	"board",
	"task",
	"frontier",
	"runs",
	"run_report",
	"run_log",
	"diff",
	"capacity",
	"outcomes",
	"decisions",
] as const;
export type ReadTool = (typeof READ_TOOLS)[number];

function taskSummary(t: TaskWithRefs, c: Clips) {
	return {
		id: t.id,
		title: c.title(t.title),
		status: c.text(t.status, CLIP.label) as typeof t.status,
		parent: t.parentId,
		depends_on: c.list(t.dependsOn),
		owns: c.list(t.owns),
		size: t.size,
		type: t.type,
		priority: t.priority,
		labels: c.list(t.labels, CLIP.label),
		rev: t.contentRev,
		claimedByRunId: t.claimedByRunId,
	};
}

/** The part of a card a summary shows. */
const summaryView = (t: TaskWithRefs): CardView => ({
	title: t.title,
	labels: t.labels,
	owns: t.owns,
	dependsOn: t.dependsOn,
});

/** What a run's recorded state does not say: nobody is watching it. */
const HELD =
	"held for the owner: mfw does not watch it, it is not at work, and only the owner moves it on";

function runSummary(r: RunRow, c: Clips, held: boolean) {
	return {
		id: r.id,
		...(held ? { heldForTheOwner: HELD } : {}),
		kind: r.kind,
		taskId: r.taskId,
		label: c.title(r.label),
		parentRunId: r.parentRunId,
		harness: c.deep(r.harness ?? r.providerId, CLIP.label),
		model: c.text(r.model, CLIP.label),
		effort: r.reasoningEffort,
		target: r.executionTarget,
		state: r.state,
		outcome: r.outcome,
		activity: r.activity,
		attempt: r.attempt,
		startedAt: r.startedAt.getTime(),
		finishedAt: r.finishedAt?.getTime() ?? null,
		usage: r.usage,
		nativeSessionId: r.nativeSessionId,
	};
}

export class BrainReadService {
	private readonly now: () => number;
	private readonly reads = new Map<string, number>();
	/** What each turn was shown of each card, for the writes it makes from it. */
	private readonly seen = new Map<string, Map<string, SeenCard>>();
	private readonly refs = new Map<
		string,
		{ events: Set<number>; runs: Set<string>; tasks: Map<string, number> }
	>();

	constructor(private readonly deps: BrainReadDeps) {
		this.now = deps.now ?? (() => Date.now());
	}

	/** What a turn has read so far, for `decisions.context_refs`. */
	refsFor(turnRunId: string): DecisionContextRefs | null {
		const r = this.refs.get(turnRunId);
		if (!r) return null;
		return {
			events: [...r.events].sort((a, b) => a - b),
			runs: [...r.runs],
			tasks: [...r.tasks].map(([id, rev]) => ({ id, rev })),
		};
	}

	/** What this turn's reads showed of a card, and what they shortened (`shortened.ts`). */
	seenBy(turnRunId: string, taskId: string): SeenCard | undefined {
		return this.seen.get(turnRunId)?.get(taskId);
	}

	/**
	 * What a read of a card that acts says it shortened, recorded for the turn.
	 * The chat model writes nothing, so its reads say and record nothing.
	 */
	private shortenedNote(
		view: CardView,
		taskId: string,
		turnRunId: string | undefined,
		c: Clips,
	): { shortened?: Shortened[]; shortenedNote?: string } {
		if (c !== AS_WRITTEN) return {};
		const shortened = shortenedFields(view);
		if (turnRunId) {
			let cards = this.seen.get(turnRunId);
			if (!cards) {
				cards = new Map();
				this.seen.set(turnRunId, cards);
			}
			const card: SeenCard = cards.get(taskId) ?? new Map();
			cards.set(taskId, card);
			recordSeen(card, view, shortened);
		}
		return shortened.length ? { shortened, shortenedNote: SHORTENED_NOTE } : {};
	}

	private summaries(rows: RunRow[], c: Clips) {
		return Promise.all(
			rows.map(async (r) =>
				runSummary(r, c, await this.deps.registry.waits(r)),
			),
		);
	}

	/** Free a finished turn's bookkeeping. */
	forget(turnRunId: string): void {
		this.reads.delete(turnRunId);
		this.seen.delete(turnRunId);
		this.refs.delete(turnRunId);
	}

	private track(turnRunId: string | undefined) {
		if (!turnRunId) return null;
		let r = this.refs.get(turnRunId);
		if (!r) {
			r = { events: new Set(), runs: new Set(), tasks: new Map() };
			this.refs.set(turnRunId, r);
		}
		return r;
	}

	async read(
		tool: string,
		args: unknown,
		opts: {
			turnRunId?: string;
			/** The chat model's read (`chat-tools.ts`): see `FOR_CHAT`. Every other read gives the text as written. */
			forChat?: boolean;
		} = {},
	): Promise<unknown> {
		const c = opts.forChat ? FOR_CHAT : AS_WRITTEN;
		if (!(READ_TOOLS as readonly string[]).includes(tool)) {
			throw new BrainReadError("unknown_tool", `unknown read tool '${tool}'`);
		}
		if (opts.turnRunId) {
			const n = (this.reads.get(opts.turnRunId) ?? 0) + 1;
			this.reads.set(opts.turnRunId, n);
			if (n > (this.deps.maxReadsPerTurn ?? 200)) {
				throw new BrainReadError(
					"rate_limited",
					"too many read calls in this turn: decide with what you have, or end the turn",
				);
			}
		}
		// Recorded before the content is returned: a read the model saw is never unrecorded.
		if (opts.turnRunId) {
			await this.deps.noteProvenance?.(
				opts.turnRunId,
				await this.provenanceOf(tool as ReadTool, args),
			);
		}
		const refs = this.track(opts.turnRunId);
		const parse = <T extends z.ZodType>(schema: T): z.infer<T> => {
			const r = schema.safeParse(args ?? {});
			if (!r.success) {
				throw new BrainReadError(
					"invalid_args",
					r.error.issues
						.map((i) => `${i.path.join(".")}: ${i.message}`)
						.join("; "),
				);
			}
			return r.data;
		};
		switch (tool as ReadTool) {
			case "board": {
				const a = parse(BoardArgs);
				const all = await this.deps.tasks.list();
				const f = a.filter ?? {};
				const rows = all
					.filter(
						(t) =>
							(!f.status || t.status === f.status) &&
							(!f.parent || t.parentId === f.parent) &&
							(!f.type || t.type === f.type) &&
							(!f.ids || f.ids.includes(t.id)),
					)
					.slice(0, a.limit ?? 200);
				for (const t of rows) refs?.tasks.set(t.id, t.contentRev);
				return {
					tasks: rows.map((t) => ({
						...taskSummary(t, c),
						...this.shortenedNote(summaryView(t), t.id, opts.turnRunId, c),
					})),
					total: all.length,
				};
			}
			case "task": {
				const { id } = parse(IdArgs);
				const t = await this.deps.tasks.get(id);
				if (!t) throw new BrainReadError("not_found", `unknown task ${id}`);
				refs?.tasks.set(t.id, t.contentRev);
				const spec = await this.deps.tasks.getSpec(id).catch(() => null);
				const runs = await this.deps.registry.list({ taskId: id });
				const specText = spec ? JSON.stringify(spec) : null;
				return {
					...taskSummary(t, c),
					...this.shortenedNote(
						{
							...summaryView(t),
							body: t.body,
							spec: specText,
							criteria: t.criteria,
							verification: t.verification,
						},
						t.id,
						opts.turnRunId,
						c,
					),
					body: c.text(t.body, CLIP.body),
					spec: specText === null ? null : c.text(specText, CLIP.body),
					// A check's command and a criterion are written back whole, so they get the body's cap.
					acceptance: c.deep(t.criteria, CLIP.body),
					verification: c.deep(t.verification, CLIP.body),
					claim: {
						claimedByRunId: t.claimedByRunId,
						leaseExpiresAt: t.leaseExpiresAt?.getTime() ?? null,
					},
					runState: {
						attempts: t.attemptCount,
						stalls: t.stallCount,
						resumes: t.resumeCount,
						reviewRound: t.reviewRound,
					},
					runs: await this.summaries(runs.slice(-20), c),
				};
			}
			case "frontier": {
				const { limit } = parse(FrontierArgs);
				return {
					tasks: await this.frontier(limit ?? 20, refs, c, opts.turnRunId),
				};
			}
			case "runs": {
				const a = parse(RunsArgs);
				const f = a.filter ?? {};
				const rows = await this.deps.registry.list({
					...(f.live ? { states: [...LIVE_STATES], atWork: true } : {}),
					...(f.taskId ? { taskId: f.taskId } : {}),
				});
				const out = rows
					.filter((r) => r.kind !== "brain")
					.slice(-(a.limit ?? 50))
					.reverse();
				for (const r of out) refs?.runs.add(r.id);
				return { runs: await this.summaries(out, c) };
			}
			case "run_report": {
				const { runId } = parse(RunArgs);
				refs?.runs.add(runId);
				return this.runReport(runId, c);
			}
			case "run_log": {
				const a = parse(RunLogArgs);
				refs?.runs.add(a.runId);
				return this.runLog(a.runId, a.tail ?? 40, a.grep, c);
			}
			case "diff": {
				const a = parse(DiffArgs);
				refs?.runs.add(a.runId);
				return this.diff(a.runId, a.path, a.maxBytes ?? 20_000, c);
			}
			case "capacity":
				return this.capacity();
			case "outcomes": {
				const a = parse(OutcomesArgs);
				const since = a.sinceDays
					? new Date(this.now() - a.sinceDays * 86_400_000)
					: undefined;
				const rows = await listAttemptOutcomes(
					this.deps.handle.db,
					since ? { since } : {},
				);
				return {
					summaries: summarizeOutcomes(rows, a.groupBy as OutcomeGroupKey[]),
					...(a.filter
						? { prior: outcomePrior(rows, a.filter as never, 10) }
						: {}),
				};
			}
			case "decisions": {
				const a = parse(DecisionsArgs);
				return {
					decisions: await this.decisionRows(a.filter ?? {}, a.limit ?? 30, c),
				};
			}
		}
	}

	/** Ready tasks, most unblocking first (the number of tasks that depend on each). */
	/** Who wrote what this read tool returns. */
	async provenanceOf(tool: ReadTool, args: unknown): Promise<Provenance[]> {
		switch (tool) {
			case "capacity":
				return ["host"];
			case "outcomes":
			case "decisions":
				// Decision rows quote rationales, which can repeat what a turn read.
				return ["host", "agent"];
			case "runs":
			case "run_report":
			case "run_log":
			case "diff":
				return ["agent", "external"];
			case "task": {
				const id = (args as { id?: unknown } | null)?.id;
				const t = typeof id === "string" ? await this.deps.tasks.get(id) : null;
				return [t ? taskProvenance(t) : "agent", "host"];
			}
			case "board":
			case "frontier": {
				const all = await this.deps.tasks.list();
				return ["host", ...new Set(all.map(taskProvenance))];
			}
		}
	}

	async frontier(
		limit: number,
		refs?: ReturnType<BrainReadService["track"]>,
		c: Clips = AS_WRITTEN,
		turnRunId?: string,
	): Promise<
		(ReturnType<typeof taskSummary> & {
			unblocks: number;
			held: { key: string; until: number; reason: string } | null;
		})[]
	> {
		const ready = await this.deps.tasks.readySet();
		const graph = await this.deps.tasks.graph();
		const unblocks = new Map<string, number>();
		for (const e of graph.edges) {
			unblocks.set(e.to, (unblocks.get(e.to) ?? 0) + 1);
		}
		const ranked = ready
			.map((t) => ({ t, n: unblocks.get(t.id) ?? 0 }))
			.sort((a, b) => b.n - a.n || a.t.num - b.t.num)
			.slice(0, limit);
		const out = [];
		for (const { t, n } of ranked) {
			refs?.tasks.set(t.id, t.contentRev);
			out.push({
				...taskSummary(t, c),
				...this.shortenedNote(summaryView(t), t.id, turnRunId, c),
				unblocks: n,
				held: c.deep(
					(await this.deps.world.routeHeld?.(t).catch(() => null)) ?? null,
				),
			});
		}
		return out;
	}

	private async runReport(runId: string, c: Clips) {
		const run = await this.deps.registry.get(runId);
		if (!run) throw new BrainReadError("not_found", `unknown run ${runId}`);
		const steps = await this.deps.registry.steps(runId);
		const stepOf = (name: string) =>
			steps.find((s) => s.step === name && s.status === "done")?.result;
		const verdicts = await this.deps.handle.db
			.select()
			.from(reviewVerdicts)
			.where(eq(reviewVerdicts.subjectRunId, runId));
		let diffStat: string | null = null;
		let diffUnreadable: string | null = null;
		if (run.workspacePath && run.baseSha && run.kind !== "brain") {
			try {
				// Wide, so that a move's two names are not cut short.
				const { text } = await this.runChange(run.id, run.baseSha, [
					"--stat=200",
				]);
				diffStat = c.text(text.trim() || "no files changed", 4000);
			} catch (e) {
				diffUnreadable = changeUnreadableForLead(e);
			}
		}
		return {
			run: runSummary(run, c, await this.deps.registry.waits(run)),
			verify: c.deep(stepOf("verify") ?? null),
			scope: c.deep(stepOf("scope_check") ?? run.scopeSample ?? null),
			report: c.text(JSON.stringify(stepOf("ingest_report") ?? null), 6000),
			critic: c.deep(stepOf("critic") ?? null),
			verdicts: verdicts.map((v) => ({
				mode: v.mode,
				verdict: v.verdict,
				round: v.round,
				reviewer: `${v.reviewerHarness ?? "?"}:${v.reviewerModel ?? "?"}`,
				findings: c.deep(v.findings),
				independent: v.independent,
			})),
			steps: steps.map((s) => ({ step: s.step, status: s.status })),
			diffStat,
			diffUnreadable,
			costUsd: run.usage?.costUsd ?? null,
			nativeSessionId: run.nativeSessionId,
		};
	}

	private async runLog(
		runId: string,
		tail: number,
		grep: string | undefined,
		c: Clips,
	) {
		const run = await this.deps.registry.get(runId);
		if (!run) throw new BrainReadError("not_found", `unknown run ${runId}`);
		const { chunk } = await this.deps.registry.readOutput(
			runId,
			"events.jsonl",
		);
		let entries = parseAgentEvents(chunk)
			.filter((e) => e.type !== "hello" && e.type !== "session")
			.map((e) => {
				const o = e as unknown as Record<string, unknown>;
				const text =
					typeof o.text === "string"
						? o.text
						: typeof o.output === "string"
							? o.output
							: typeof o.message === "string"
								? o.message
								: JSON.stringify(o.input ?? o);
				return { seq: o.seq, type: e.type, text: c.text(String(text), 600) };
			});
		if (grep) {
			const re = new RegExp(grep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
			entries = entries.filter((e) => re.test(e.text));
		}
		return { runId, total: entries.length, entries: entries.slice(-tail) };
	}

	private async diff(
		runId: string,
		path: string | undefined,
		maxBytes: number,
		c: Clips,
	) {
		const run = await this.deps.registry.get(runId);
		if (!run) throw new BrainReadError("not_found", `unknown run ${runId}`);
		if (!run.workspacePath || !run.baseSha || run.kind === "brain") {
			throw new BrainReadError(
				"not_found",
				`run ${runId} has no workspace diff`,
			);
		}
		const { text, commit } = await this.runChange(
			runId,
			run.baseSha,
			[],
			path,
		).catch((e: unknown) => {
			throw new BrainReadError("not_found", changeUnreadableForLead(e));
		});
		return {
			runId,
			commit,
			bytes: text.length,
			truncated: text.length > maxBytes,
			diff: c.text(text, maxBytes),
		};
	}

	/**
	 * The run's change as the host holds it: the imported commit against the
	 * run's base, read in the project repository. The run's workspace is
	 * agent-written, so no git runs there. Throws unless the whole answer came.
	 */
	private async runChange(
		runId: string,
		baseSha: string,
		flags: readonly string[],
		path?: string,
	): Promise<{ text: string; commit: string }> {
		const root = this.deps.projectRoot;
		const commit = await runResultCommit(root, runId);
		const text = await readWhole(root, [
			// A path is a name here, never a pattern.
			"--literal-pathspecs",
			"diff",
			...PLAIN_DIFF,
			"-M",
			...flags,
			baseSha,
			commit,
			"--",
			...(path ? await withOldName(root, baseSha, commit, path) : []),
		]);
		return { text, commit };
	}

	async capacity() {
		const live = (
			await this.deps.registry.list({ states: [...LIVE_STATES], atWork: true })
		).filter((r) => r.kind !== "brain");
		const held = (await this.deps.registry.heldRuns()).filter(
			(r) => r.kind !== "brain",
		);
		const kv = async (key: string) =>
			(
				await this.deps.handle.db
					.select()
					.from(engineKv)
					.where(eq(engineKv.key, key))
			)[0]?.value ?? null;
		const day = new Date(this.now() - 86_400_000);
		const [agent, brain] = await Promise.all([
			spendTotals(this.deps.handle.db, { since: day, kind: "agent" }),
			spendTotals(this.deps.handle.db, { since: day, kind: "brain" }),
		]);
		return {
			maxConcurrent: this.deps.world.maxConcurrent(),
			liveWorkerRuns: live.length,
			// Not at work, and still taking places among the runs.
			heldForTheOwner: held.length,
			providerHolds: (await this.deps.world.providerHolds?.()) ?? {},
			subscriptionUsage: capacityUsage(
				this.deps.world.subscriptionUsage?.() ?? [],
				this.now(),
			),
			budgets: (await this.deps.world.budgets?.()) ?? [],
			mainRed: (await kv("main_red")) as { red?: boolean } | null,
			dispatchHold: await kv("dispatch_hold"),
			dispatchPaused: this.deps.world.dispatchPaused?.() ?? null,
			spendLast24h: {
				agent: { usd: agent.usd, tokensIn: agent.tokensIn },
				brain: { usd: brain.usd, tokensIn: brain.tokensIn },
			},
		};
	}

	private async decisionRows(
		f: { taskId?: string; kind?: string; since?: number },
		limit: number,
		c: Clips,
	) {
		const conds = [
			or(eq(decisions.role, "brain"), eq(decisions.kind, "rollover")),
			f.taskId ? eq(decisions.taskId, f.taskId) : undefined,
			f.kind ? eq(decisions.kind, f.kind as never) : undefined,
			f.since ? gte(decisions.ts, new Date(f.since)) : undefined,
		].filter((x) => x !== undefined);
		const rows = await this.deps.handle.db
			.select()
			.from(decisions)
			.where(and(...conds))
			.orderBy(desc(decisions.id))
			.limit(limit);
		return rows.map((d) => ({
			id: d.id,
			ts: d.ts.getTime(),
			kind: d.kind,
			action: d.action,
			taskId: d.taskId,
			reason: d.reason === null ? null : c.text(d.reason, CLIP.reason),
			confidence: d.confidence,
			status: d.output?.status ?? d.status,
			outcome: c.deep(d.outcome),
			overriddenBy: d.overriddenBy,
		}));
	}
}

/** What the brain sees of a subscription: windows only, the numbers it can route on. */
export interface CapacityUsage {
	provider: string;
	status: string;
	windows: {
		label: string;
		usedPercent: number;
		resetsInMinutes: number | null;
	}[];
}

export function capacityUsage(
	subs: readonly UsageSubscription[],
	now: number,
): CapacityUsage[] {
	return subs.map((s) => ({
		provider: s.provider,
		status: s.status,
		windows: s.windows.map((w) => ({
			label: w.label,
			usedPercent: Math.round(w.usedPercent),
			resetsInMinutes:
				w.resetsAt === null
					? null
					: Math.max(0, Math.round((w.resetsAt - now) / 60_000)),
		})),
	}));
}

/** Digest lines for windows worth a routing decision (80% and up) and for providers whose usage is unknown. */
export function usageDigestLines(usage: readonly CapacityUsage[]): string[] {
	const hot: string[] = [];
	const unknown: string[] = [];
	for (const u of usage) {
		if (u.status === "unavailable") unknown.push(u.provider);
		for (const w of u.windows) {
			if (w.usedPercent < 80) continue;
			const reset =
				w.resetsInMinutes === null ? "" : `, resets in ${w.resetsInMinutes}m`;
			hot.push(
				`${u.provider} ${w.label} ${w.usedPercent}%${reset}${u.status === "stale" ? " (stale)" : ""}`,
			);
		}
	}
	const out: string[] = [];
	if (hot.length)
		out.push(`Subscription windows nearly used: ${hot.join("; ")}.`);
	if (unknown.length)
		out.push(`Subscription usage unknown for: ${unknown.join(", ")}.`);
	return out;
}
