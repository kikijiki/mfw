import type { StoredEvent } from "@mfw/db/eventlog";
import { branchPhrase } from "./lead/plain-errors.ts";
import { cancelSentence, isCancelCause } from "./merge-approval.ts";

/** HISTORY digest ("what happened while I was away"): folds the audit stream into a few sentences and drops routine churn. */

/** Machine chatter, never worth a digest line. */
export const NOISE: ReadonlySet<string> = new Set([
	"run.finalize_step",
	"task.claimed",
	"task.claim_released",
	"task.edited",
	// A waiting merge job changing state: its end is told, its steps are not.
	"merge.progress",
	"resource.locked",
	"resource.released",
	// Sampled every 30 s per live run (U2-05): a heartbeat, not an event.
	"run.usage_sampled",
]);

interface DigestEntry {
	kind:
		| "done"
		| "merged"
		| "blocked"
		| "review"
		| "failed"
		| "created"
		| "clarify"
		| "main_red"
		| "rate_limited"
		| "landing_cancelled"
		| "moved_while_landing";
	count: number;
	taskIds: string[];
	detail?: string;
}

/**
 * Activity over the digest's window, for the "Since you left" strip: how many
 * (non-routine) events fell in each equal bucket. A bucket's index maps back
 * to a time with `from + i * bucketMs`.
 */
interface DigestHistogram {
	/** Window start (the first counted event), epoch ms. */
	from: number;
	/** Window end: the last event, or `now` when given. */
	to: number;
	bucketMs: number;
	counts: number[];
}

/** At most this many buckets, and never narrower than a minute. */
export const HISTOGRAM_BUCKETS = 24;
const MIN_BUCKET_MS = 60_000;

export interface Digest {
	project: string;
	sinceSeq: number;
	latestSeq: number;
	/** One-line prose summary, safe to render alone. */
	summary: string;
	entries: DigestEntry[];
	/** Whether anything in here needs the operator to act. */
	needsAttention: boolean;
	/** Event counts over time; null when nothing countable happened. */
	histogram: DigestHistogram | null;
}

/**
 * Kinds asserting a PRESENT-TENSE condition ("3 waiting for review"), checked
 * against the board rather than replayed. The rest ("7 tasks created") stay
 * true forever.
 */
const PRESENT_TENSE: Partial<Record<DigestEntry["kind"], string>> = {
	review: "review",
	blocked: "blocked",
};

/** Task-scoped kinds count tasks, not events (see `reconcile`). */
const TASK_SCOPED = new Set<DigestEntry["kind"]>([
	"done",
	"merged",
	"blocked",
	"review",
	"created",
]);

/**
 * What one audit event means for a digest, or null when it is routine (or not
 * worth a line). The single rule set: the digest folds with it, and the desk's
 * "since you left" screen (`lead/since.ts`) tells its moments with it.
 */
export function classifyEvent(e: {
	type: string;
	taskId?: string | null | undefined;
	payload: unknown;
}): { kind: DigestEntry["kind"]; taskId?: string; detail?: string } | null {
	if (NOISE.has(e.type)) return null;
	const taskId = e.taskId ?? undefined;
	const payload = (e.payload ?? {}) as {
		to?: string;
		reason?: string;
		note?: string;
		cause?: unknown;
	};
	switch (e.type) {
		case "task.created":
			return { kind: "created", ...(taskId ? { taskId } : {}) };
		case "merge.completed":
			return { kind: "merged", ...(taskId ? { taskId } : {}) };
		case "merge.cancelled":
			return {
				kind: "landing_cancelled",
				...(taskId ? { taskId } : {}),
				// From the cause code: the recorded sentence is never read back.
				...(isCancelCause(payload.cause)
					? { detail: cancelSentence(payload.cause) }
					: {}),
			};
		case "merge.moved_while_landing":
			return { kind: "moved_while_landing", ...(taskId ? { taskId } : {}) };
		case "main.red":
			return { kind: "main_red", detail: "merges are paused" };
		case "rate_limit.hit":
			return { kind: "rate_limited", detail: "dispatch was held" };
		case "clarify.raised":
			return { kind: "clarify" };
		case "task.status_changed": {
			const base = taskId ? { taskId } : {};
			if (payload.to === "done") return { kind: "done", ...base };
			if (payload.to === "blocked")
				return {
					kind: "blocked",
					...base,
					...(payload.reason ? { detail: payload.reason } : {}),
				};
			if (payload.to === "review") return { kind: "review", ...base };
			return null;
		}
		case "run.state_changed":
			return payload.to === "failed" || payload.to === "finalize_error"
				? {
						// No task: the digest counts failed runs, not tasks (a caller that wants the task reads the event's own).
						kind: "failed",
						...(payload.note ? { detail: payload.note } : {}),
					}
				: null;
		default:
			return null;
	}
}

export function buildDigest(
	project: string,
	sinceSeq: number,
	events: StoredEvent[],
	/** Each task's current board status, or undefined if deleted. Optional to keep this pure; omitted means history only. */
	currentStatus?: (taskId: string) => string | undefined,
	/** `now` extends the histogram to the present, so a bucket click past the last event is live. */
	opts: { now?: number; buckets?: number; branch?: string } = {},
): Digest {
	const buckets = new Map<DigestEntry["kind"], DigestEntry>();
	const add = (kind: DigestEntry["kind"], taskId?: string, detail?: string) => {
		const entry = buckets.get(kind) ?? { kind, count: 0, taskIds: [] };
		entry.count++;
		if (taskId && !entry.taskIds.includes(taskId)) entry.taskIds.push(taskId);
		if (detail && !entry.detail) entry.detail = detail;
		buckets.set(kind, entry);
	};

	for (const e of events) {
		const c = classifyEvent(e);
		if (c) add(c.kind, c.taskId, c.detail);
	}

	const entries = reconcile([...buckets.values()], currentStatus).sort(
		(a, b) => b.count - a.count,
	);
	const latestSeq = events.at(-1)?.seq ?? sinceSeq;
	const needsAttention = entries.some((e) =>
		["blocked", "review", "clarify", "main_red"].includes(e.kind),
	);

	return {
		project,
		sinceSeq,
		latestSeq,
		summary: summarize(entries, opts.branch),
		entries,
		needsAttention,
		histogram: histogramOf(events, opts.now, opts.buckets ?? HISTOGRAM_BUCKETS),
	};
}

/** Event counts in equal buckets over `[first event, max(last event, now)]`. */
export function histogramOf(
	events: readonly { type: string; ts: number }[],
	now?: number,
	buckets = HISTOGRAM_BUCKETS,
): DigestHistogram | null {
	const counted = events.filter((e) => !NOISE.has(e.type));
	if (counted.length === 0) return null;
	let from = Number.POSITIVE_INFINITY;
	let to = 0;
	for (const e of counted) {
		if (e.ts < from) from = e.ts;
		if (e.ts > to) to = e.ts;
	}
	if (now !== undefined && now > to) to = now;
	const bucketMs = Math.max(
		MIN_BUCKET_MS,
		Math.ceil((to - from) / Math.max(1, buckets)),
	);
	const n = Math.floor((to - from) / bucketMs) + 1;
	const counts = new Array<number>(n).fill(0);
	for (const e of counted) {
		const i = Math.min(n - 1, Math.floor((e.ts - from) / bucketMs));
		counts[i] = (counts[i] ?? 0) + 1;
	}
	return { from, to, bucketMs, counts };
}

/**
 * Drops present-tense entries that are no longer true (else a review badge for
 * deleted or merged tasks could never clear), and counts tasks rather than
 * events (a task can emit two `task.created` events, inflating the count).
 * Without `currentStatus` only the counting fix applies.
 */
function reconcile(
	entries: DigestEntry[],
	currentStatus?: (taskId: string) => string | undefined,
): DigestEntry[] {
	const out: DigestEntry[] = [];
	for (const entry of entries) {
		const wanted = PRESENT_TENSE[entry.kind];
		if (wanted && currentStatus) {
			const still = entry.taskIds.filter((id) => currentStatus(id) === wanted);
			// Every task moved on or was deleted: the condition is over.
			if (still.length === 0) continue;
			out.push({ ...entry, taskIds: still, count: still.length });
			continue;
		}
		out.push(
			TASK_SCOPED.has(entry.kind) && entry.taskIds.length > 0
				? { ...entry, count: entry.taskIds.length }
				: entry,
		);
	}
	return out;
}

const PHRASE: Record<DigestEntry["kind"], (n: number) => string> = {
	done: (n) => `${n} task${n === 1 ? "" : "s"} completed`,
	merged: (n) => `${n} merge${n === 1 ? "" : "s"} landed`,
	blocked: (n) => `${n} blocked`,
	review: (n) => `${n} waiting for review`,
	failed: (n) => `${n} run${n === 1 ? "" : "s"} failed`,
	created: (n) => `${n} task${n === 1 ? "" : "s"} created`,
	clarify: (n) => `${n} question${n === 1 ? "" : "s"} raised`,
	// The branch is named in front of it.
	main_red: () => " went red",
	rate_limited: () => "dispatch was rate-limited",
	landing_cancelled: (n) => `${n} landing${n === 1 ? "" : "s"} cancelled`,
	moved_while_landing: (n) =>
		`${n} task${n === 1 ? "" : "s"} moved while landing`,
};

function summarize(entries: DigestEntry[], branch: unknown): string {
	if (entries.length === 0) return "Nothing happened.";
	const parts = entries.slice(0, 4).map((e) => {
		const phrase = PHRASE[e.kind](e.count);
		return e.kind === "main_red" ? `${branchPhrase(branch)}${phrase}` : phrase;
	});
	const rest = entries.length - parts.length;
	const tail =
		rest > 0
			? `, and ${rest} other kind${rest === 1 ? "" : "s"} of activity`
			: "";
	return `${parts.join(", ")}${tail}.`;
}
