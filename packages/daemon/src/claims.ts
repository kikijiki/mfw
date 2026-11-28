/**
 * Typed claims (DESIGN W2 "Typed briefing claims"): nothing the UI states as
 * fact may rest on an agent's say-so.
 *
 * Three classes:
 * - `host-observed`: the host derived it (a verifier exit, a merge, a probe).
 * - `agent-reported`: it came out of a sandbox.
 * - `inference`: the brain wrote it, or it was computed from other statements.
 *
 * A strong word renders as fact only with a `Backing` for that word and
 * subject. A `Backing` has one origin: `HostEvidence.fromEvents`, which folds
 * host-written audit events. It cannot be built from a literal, and it does
 * not survive serialization, so a forged or replayed claim renders weak.
 *
 * Pure: `claims-evidence.ts` reads the rows.
 */

import { approvalFamily } from "./claims-approval-words.ts";
import { INVISIBLE } from "./lead/invisible.ts";

export const CLAIM_CLASSES = [
	"host-observed",
	"agent-reported",
	"inference",
] as const;
export type ClaimClass = (typeof CLAIM_CLASSES)[number];

/** The closed list. A new strong word is added here and in `RECORDS_FOR`. */
export const STRONG_WORDS = [
	"verified",
	"deployed",
	"healthy",
	"passing",
	"merged",
	"fixed",
] as const;
export type StrongWord = (typeof STRONG_WORDS)[number];

/**
 * Other words someone's free text uses to claim the same outcomes, each mapped
 * to the strong word whose records back it. They are not strong words of the
 * typed claims or of the host's labels, where several of them ("done",
 * "completed", "ready") name a board or run status.
 *
 * Marked wherever they are asserted.
 */
const ALWAYS_ALIASES = {
	done: "fixed",
	passed: "passing",
	shipped: "deployed",
	released: "deployed",
	published: "deployed",
	landed: "merged",
	completed: "fixed",
	finished: "fixed",
	resolved: "fixed",
	succeeded: "fixed",
	successful: "fixed",
} as const satisfies Record<string, StrongWord>;

/**
 * Words ordinary talk uses all the time. "pass", "passes", "green" and "safe"
 * are marked only when stated of a piece of work (`statedOfWork`); "ready",
 * "live" and "complete" only when they claim an outcome (`claimsOutcome`),
 * because a board and its runs are all three all day.
 */
const STATED_ALIASES = {
	pass: "passing",
	passes: "passing",
	green: "passing",
	live: "deployed",
	complete: "fixed",
	ready: "fixed",
	safe: "fixed",
} as const satisfies Record<string, StrongWord>;

const GUARD_ALIASES = { ...ALWAYS_ALIASES, ...STATED_ALIASES };

/** Every checked-outcome word the free-text guard looks for. */
export const GUARDED_WORDS = [
	...STRONG_WORDS,
	...(Object.keys(GUARD_ALIASES) as (keyof typeof GUARD_ALIASES)[]),
] as const;
export type GuardedWord = (typeof GUARDED_WORDS)[number];

/**
 * Words that say a PERSON decided something are not words of this list: they
 * are a family of sentences (`claims-approval-words.ts`), which no check or
 * merge backs. These spellings only let one mark cover a run such as "verified
 * and approved".
 */
const JOINED_APPROVALS =
	"approved|approval|accepted|sign(?:s|ed|ing)?[\\s-]?offs?|authori[sz]ed|agreed|okayed|greenlit|endorsed|ratified";

/** One alternation for every spelling a run of claims may hold. */
const WORDS = [...GUARDED_WORDS, JOINED_APPROVALS].join("|");

const isAlias = (word: string): word is keyof typeof GUARD_ALIASES =>
	Object.hasOwn(GUARD_ALIASES, word);
const backedAs = (word: GuardedWord): StrongWord =>
	isAlias(word) ? GUARD_ALIASES[word] : word;

export type HostRecordKind = "verification" | "merge" | "deployment" | "health";

/** The host records a word needs, all of them, for the same subject. */
export const RECORDS_FOR: Record<StrongWord, readonly HostRecordKind[]> = {
	verified: ["verification"],
	passing: ["verification"],
	merged: ["merge"],
	deployed: ["deployment"],
	healthy: ["health"],
	fixed: ["verification", "merge"],
};

export interface ClaimSubject {
	kind: "task" | "run" | "deployment";
	id: string;
}

/** The audit event a claim can be followed to. */
export interface HostRecordRef {
	kind: HostRecordKind;
	seq: number;
}

declare const backedWord: unique symbol;

/** Proof from host records. Invariant in `W`: one word's backing never fits another. */
export type Backing<W extends StrongWord> = Readonly<{
	word: W;
	subject: ClaimSubject;
	records: readonly HostRecordRef[];
	[backedWord]: (w: W) => W;
}>;

/** Only `HostEvidence` adds to this, so a look-alike object is not a backing. */
const MINTED = new WeakSet<object>();

export interface AgentSays {
	from: "agent";
}
export interface Inferred {
	from: "inference";
}
export const agentSays: AgentSays = { from: "agent" };
export const inferred: Inferred = { from: "inference" };

export interface Claim {
	word: StrongWord;
	subject: ClaimSubject;
	backing: Backing<StrongWord> | AgentSays | Inferred;
}

/**
 * The producer API. A strong word stated as fact needs its own `Backing`;
 * without one the caller must say whose word it is.
 */
export function claim<W extends StrongWord>(
	word: W,
	subject: ClaimSubject,
	backing: Backing<W> | AgentSays | Inferred,
): Claim {
	return { word, subject, backing: backing as Claim["backing"] };
}

export interface RenderedClaim {
	class: ClaimClass;
	text: string;
	word: StrongWord | null;
	subject: ClaimSubject | null;
	/** The statement was shown in a weaker form than it was made. */
	weakened: boolean;
	records: readonly HostRecordRef[];
}

const sameSubject = (a: ClaimSubject, b: ClaimSubject) =>
	a.kind === b.kind && a.id === b.id;

function isValidBacking(
	c: Claim,
): c is Claim & { backing: Backing<StrongWord> } {
	const b = c.backing as Partial<Backing<StrongWord>>;
	return (
		MINTED.has(c.backing) &&
		b.word === c.word &&
		!!b.subject &&
		sameSubject(b.subject, c.subject)
	);
}

/** The one renderer of a claim. Anything it cannot prove renders weak. */
export function renderClaim(c: Claim): RenderedClaim {
	const base = { word: c.word, subject: c.subject };
	if (isValidBacking(c)) {
		return {
			...base,
			class: "host-observed",
			text: c.word,
			weakened: false,
			records: c.backing.records,
		};
	}
	const from = (c.backing as { from?: unknown } | null)?.from;
	if (from === "agent") {
		return {
			...base,
			class: "agent-reported",
			text: `agent says it is ${c.word}`,
			weakened: true,
			records: [],
		};
	}
	// Inferred, or something that presented itself as a backing and is not one.
	return {
		...base,
		class: "inference",
		text: `unverified: inferred ${c.word}`,
		weakened: true,
		records: [],
	};
}

// ---------- host evidence ----------

/** An audit event row, as `claims-evidence.ts` reads it. */
export interface EvidenceEvent {
	seq: number;
	type: string;
	taskId?: string | null;
	runId?: string | null;
	payload: Record<string, unknown>;
}

/** The only event types that can back a claim. All are written by the host. */
export const EVIDENCE_EVENT_TYPES = [
	"verify.check",
	"merge.completed",
	"merge.parked",
	"main.red",
	"deployment.probed",
] as const;

/**
 * An owner's approval of a task's work that still stands NOW. `claims-evidence.ts`
 * derives these from the host's current state (`claims-approval-validity.ts`):
 * a withdrawn, replaced or reverted approval never gets here.
 */
export interface OwnerApproval {
	taskId?: string | null;
	runId?: string | null;
	/** Who approved. The guard's sentences speak only of "owner". */
	actor: string;
}

interface RunFold {
	taskId: string | null;
	lastCheck: number;
	allPassed: boolean;
	lastMerge: number;
	lastReverifyPark: number;
}

/** What the host's own records establish. Built only by folding events. */
export class HostEvidence {
	private readonly runs = new Map<string, RunFold>();
	/** Task to its run with the newest verification. */
	private readonly latestVerified = new Map<string, string>();
	private readonly mergedRuns = new Map<string, string>();
	private readonly regressedAt = new Map<string, number>();
	private readonly probes = new Map<string, { ok: boolean; seq: number }>();
	readonly deploymentTargets = new Set<string>();
	/** Task and run ids, lower case, whose current work has a standing approval, and by whom. */
	private readonly approvals = new Map<string, string>();

	private constructor() {}

	static empty(): HostEvidence {
		return new HostEvidence();
	}

	/** Fold rows in `seq` order, whatever order they arrive in. */
	static fromEvents(
		rows: readonly EvidenceEvent[],
		approvals: readonly OwnerApproval[] = [],
	): HostEvidence {
		const out = new HostEvidence();
		for (const e of [...rows].sort((a, b) => a.seq - b.seq)) out.add(e);
		for (const a of approvals)
			for (const id of [a.taskId, a.runId])
				if (id) out.approvals.set(id.toLowerCase(), a.actor);
		return out;
	}

	/** Who approved this task's (or run's) current work, or null when nobody's approval stands. */
	approverOf(id: string): string | null {
		return this.approvals.get(id.toLowerCase()) ?? null;
	}

	private run(id: string, taskId: string | null | undefined): RunFold {
		let r = this.runs.get(id);
		if (!r) {
			r = {
				taskId: taskId ?? null,
				lastCheck: 0,
				allPassed: true,
				lastMerge: 0,
				lastReverifyPark: 0,
			};
			this.runs.set(id, r);
		}
		if (taskId && !r.taskId) r.taskId = taskId;
		return r;
	}

	private add(e: EvidenceEvent): void {
		const p = e.payload;
		switch (e.type) {
			case "verify.check": {
				if (!e.runId || typeof p.passed !== "boolean") return;
				const r = this.run(e.runId, e.taskId);
				r.lastCheck = e.seq;
				// A failure anywhere in the run's verification stays a failure.
				r.allPassed &&= p.passed;
				if (e.taskId) this.latestVerified.set(e.taskId, e.runId);
				return;
			}
			case "merge.completed": {
				if (!e.runId || typeof p.sha !== "string" || p.sha === "") return;
				this.run(e.runId, e.taskId).lastMerge = e.seq;
				if (e.taskId) this.mergedRuns.set(e.taskId, e.runId);
				return;
			}
			case "merge.parked": {
				if (!e.runId || p.kind !== "reverify") return;
				this.run(e.runId, e.taskId).lastReverifyPark = e.seq;
				return;
			}
			case "main.red": {
				if (typeof p.causeTaskId === "string") {
					this.regressedAt.set(p.causeTaskId, e.seq);
				}
				return;
			}
			case "deployment.probed": {
				if (typeof p.target !== "string" || typeof p.ok !== "boolean") return;
				if (p.probe !== "deploy" && p.probe !== "health") return;
				this.deploymentTargets.add(p.target);
				this.probes.set(`${p.probe}:${p.target}`, { ok: p.ok, seq: e.seq });
				return;
			}
		}
	}

	private runOf(s: ClaimSubject, kind: "verify" | "merge"): RunFold | null {
		if (s.kind === "run") return this.runs.get(s.id) ?? null;
		if (s.kind !== "task") return null;
		const id = (kind === "verify" ? this.latestVerified : this.mergedRuns).get(
			s.id,
		);
		return id ? (this.runs.get(id) ?? null) : null;
	}

	private verification(s: ClaimSubject): HostRecordRef | null {
		const r = this.runOf(s, "verify");
		if (!r || r.lastCheck === 0 || !r.allPassed) return null;
		// A failed re-verify after the checks outranks them until a merge lands.
		if (r.lastReverifyPark > Math.max(r.lastCheck, r.lastMerge)) return null;
		return { kind: "verification", seq: r.lastCheck };
	}

	private merge(s: ClaimSubject): HostRecordRef | null {
		const r = this.runOf(s, "merge");
		return r && r.lastMerge > 0 ? { kind: "merge", seq: r.lastMerge } : null;
	}

	private probe(
		s: ClaimSubject,
		probe: "deploy" | "health",
	): HostRecordRef | null {
		if (s.kind !== "deployment") return null;
		const p = this.probes.get(`${probe}:${s.id}`);
		return p?.ok
			? { kind: probe === "deploy" ? "deployment" : "health", seq: p.seq }
			: null;
	}

	private fixed(s: ClaimSubject): HostRecordRef[] | null {
		const v = this.verification(s);
		const m = this.merge(s);
		if (!v || !m) return null;
		// The merged run must be the verified one, or the pass is about other code.
		if (this.runOf(s, "verify") !== this.runOf(s, "merge")) return null;
		const taskId = s.kind === "task" ? s.id : this.runs.get(s.id)?.taskId;
		const red = taskId ? this.regressedAt.get(taskId) : undefined;
		return red !== undefined && red > m.seq ? null : [v, m];
	}

	/** The proof for this word and subject, or null when the host has none. */
	backing<W extends StrongWord>(
		word: W,
		subject: ClaimSubject,
	): Backing<W> | null {
		const records = this.recordsFor(word, subject);
		if (!records) return null;
		const b = { word, subject: { ...subject }, records };
		MINTED.add(b);
		return b as unknown as Backing<W>;
	}

	private recordsFor(
		word: StrongWord,
		s: ClaimSubject,
	): HostRecordRef[] | null {
		const one = (r: HostRecordRef | null) => (r ? [r] : null);
		switch (word) {
			case "verified":
			case "passing":
				return one(this.verification(s));
			case "merged":
				return one(this.merge(s));
			case "deployed":
				return one(this.probe(s, "deploy"));
			case "healthy":
				return one(this.probe(s, "health"));
			case "fixed":
				return this.fixed(s);
		}
	}

	/** Whether any subject of any kind with this id backs the word. */
	backsId(word: StrongWord, id: string): boolean {
		return (["task", "run", "deployment"] as const).some(
			(kind) => this.recordsFor(word, { kind, id }) !== null,
		);
	}
}

// ---------- the free-text guard ----------

/** Look-alike letters that NFKD leaves alone, mapped to the Latin they imitate. */
const CONFUSABLES: Readonly<Record<string, string>> = {
	а: "a",
	е: "e",
	о: "o",
	р: "p",
	с: "c",
	у: "y",
	х: "x",
	і: "i",
	ј: "j",
	ѕ: "s",
	һ: "h",
	ԁ: "d",
	ѵ: "v",
	ν: "v",
	ο: "o",
	α: "a",
	ι: "i",
	ρ: "p",
	τ: "t",
	ε: "e",
	ɡ: "g",
	ı: "i",
	"’": "'",
	ʼ: "'",
};

const UNSEEN = new RegExp(`\\p{M}|${INVISIBLE.source}`, "u");
/** Controls that stand between words or lines. */
const SPACING = /[\t\n\v\f\r\u0085]/;
const LINE_SEPARATOR = /[\u2028\u2029]/;

/**
 * Lower-case, compatibility-decomposed text with combining marks and every
 * unseen character (the sanitizer's own set) removed, plus each folded unit's
 * offset in the original. What separates words or lines stays.
 */
export function foldText(text: string): { folded: string; map: number[] } {
	let folded = "";
	const map: number[] = [];
	let i = 0;
	for (const ch of text) {
		// A line or paragraph separator is a line break, as the sanitizer draws it.
		const base = LINE_SEPARATOR.test(ch)
			? "\n"
			: [...ch.normalize("NFKD").toLowerCase()]
					.filter((c) => SPACING.test(c) || !UNSEEN.test(c))
					.join("");
		for (const unit of base) {
			const mapped = CONFUSABLES[unit] ?? unit;
			for (let k = 0; k < mapped.length; k++) map.push(i);
			folded += mapped;
		}
		i += ch.length;
	}
	map.push(text.length);
	return { folded, map };
}

const WORD_RE = new RegExp(
	`(?<![\\p{L}\\p{N}_])(${GUARDED_WORDS.join("|")})(?![\\p{L}\\p{N}_])`,
	"gu",
);

export type ClaimAuthor = "brain" | "agent" | "records";

const MARKS: Record<ClaimAuthor, string> = {
	brain: "(brain's claim, no host record)",
	agent: "(agent says, no host record)",
	records: "(claimed, no host record)",
};
/**
 * A strong word is covered by a marker straight after it, or by the one marker
 * that closes a run of strong words joined by "and", "or" or commas ("verified
 * and passing (claimed, no host record)"): one marker per run, not per word.
 */
const RUN_JOIN = "\\s*(?:,\\s*(?:(?:and|or)\\s+)?|(?:and|or)\\s+)";
const MARK_AHEAD = new RegExp(
	`^(?:${RUN_JOIN}(?:${WORDS})(?![\\p{L}\\p{N}_]))*\\s*\\((?:brain's claim|agent says|claimed), no host record\\)`,
	"u",
);
const ONLY_JOIN = new RegExp(`^${RUN_JOIN}$`, "u");
/** The guard's marks, as they read in folded text. */
const OWN_MARKS = / \((?:brain's claim|agent says|claimed), no host record\)/g;

const NEGATORS = new Set([
	"not",
	"never",
	"no",
	"none",
	"nothing",
	"neither",
	"nor",
	"cannot",
	"cant",
	"wont",
	"without",
]);
/** Negate only as "failed to ...". */
const FAILED_TO = new Set(["failed", "fails", "fail", "unable"]);
/** The future or a condition: nothing is asserted to be true now. */
const MODALS = new Set([
	"might",
	"may",
	"could",
	"should",
	"would",
	"will",
	"must",
	"shall",
	"can",
	"to",
	"if",
	"once",
	"unless",
	"until",
	"when",
	"whether",
	"after",
	"before",
	"pending",
	"awaiting",
]);
/** May sit between a negator or modal and the word without changing the link. */
const FILLERS = new Set([
	"be",
	"been",
	"being",
	"is",
	"are",
	"was",
	"were",
	"has",
	"have",
	"had",
	"do",
	"does",
	"did",
	"yet",
	"fully",
	"actually",
	"really",
	"currently",
	"properly",
	"successfully",
	"longer",
	"still",
	"ever",
	"it",
	"this",
	"that",
	"get",
	"got",
]);
const ATTRIBUTIONS = new Set(["says", "said", "claims", "claimed"]);
const ATTRIBUTION_ADVERBS = new Set(["reportedly", "allegedly", "supposedly"]);
/** What follows a verb of saying when it really introduces someone's claim. */
const ATTRIBUTED = new Set(["it", "it's", "that", "they", "they're", "to"]);
const INFINITIVE = new Set(["be", "being", "been", "get"]);
const STRONG: ReadonlySet<string> = new Set(GUARDED_WORDS);
const REPORTERS = new Set(["agent", "agents", "worker", "workers", "run"]);
/** "fixed" as an ordinary adjective: "a fixed width". */
const FIXED_NOUNS = new Set([
	"size",
	"width",
	"height",
	"length",
	"point",
	"cost",
	"costs",
	"price",
	"rate",
	"number",
	"order",
	"format",
	"version",
	"schedule",
	"window",
	"string",
	"seed",
	"budget",
	"interval",
	"delay",
	"timeout",
	"port",
	"position",
]);

const tokensOf = (s: string) => s.match(/[\p{L}\p{N}']+/gu) ?? [];

/** "isn't" counts as a negator, and "isn't" alone is not a filler. */
const isNegator = (t: string) =>
	NEGATORS.has(t) ||
	t.endsWith("n't") ||
	/^(?:is|was|are|were|has|have|had|do|does|did|could|would|should)nt$/.test(t);

/**
 * Does the clause before the word stop it from being a plain assertion?
 * With `hearsay` off, saying who said it does not.
 */
function notAsserted(before: string, after: string, hearsay = true): boolean {
	const tokens = tokensOf(before);
	for (let i = 0; hearsay && i < tokens.length; i++) {
		const t = tokens[i] as string;
		const next = tokens[i + 1];
		if (ATTRIBUTION_ADVERBS.has(t)) return true;
		// "says it is", not "the claimed fix" or "claimed task".
		if (ATTRIBUTIONS.has(t) && (!next || ATTRIBUTED.has(next))) return true;
		if (
			(t === "reports" || t === "reported") &&
			REPORTERS.has(tokens[i - 1] ?? "")
		) {
			return true;
		}
	}
	let negators = 0;
	for (let i = tokens.length - 1; i >= 0; i--) {
		const t = tokens[i] as string;
		if (isNegator(t)) {
			negators++;
			continue;
		}
		if (FAILED_TO.has(t) && tokens[i + 1] === "to") {
			negators++;
			continue;
		}
		// "not merged or deployed": the negation carries across the list.
		if (t === "or" && STRONG.has(tokens[i - 1] ?? "")) {
			i--;
			continue;
		}
		// "to be merged" is a future; "moved to merged" is a status.
		if (t === "to" && !INFINITIVE.has(tokens[i + 1] ?? "")) break;
		if (MODALS.has(t)) {
			// "not to be merged" and "to be merged" both assert nothing.
			if (negators === 0 || t !== "to") return true;
			continue;
		}
		if (!FILLERS.has(t)) break;
	}
	// "not not verified" is an assertion again.
	if (negators % 2 === 1) return true;
	return /^\s*(?:yet|pending)\b/.test(after);
}

/** Part of an identifier, a path or a `key=false` pair: not a statement. */
function isIdentifier(word: string, before: string, after: string): boolean {
	// "verified/deployed" is two claims, not a path.
	// Looked for only where a slash is: the pattern walks the whole line.
	const left = before.endsWith("/")
		? before.match(/([\p{L}\p{N}_-]+)\/$/u)?.[1]
		: undefined;
	const right = after.match(/^\/([\p{L}\p{N}_-]+)/u)?.[1];
	const isStrong = (t: string | undefined) =>
		(GUARDED_WORDS as readonly (string | undefined)[]).includes(t);
	if (isStrong(left) || isStrong(right)) return false;
	if (left !== undefined || before.endsWith("/")) return true;
	if (before.endsWith(".") && !/^[.!?]?(\s|$)/.test(after)) return true;
	if (/^[./_][\p{L}\p{N}]/u.test(after)) return true;
	if (/^=\s*(false|0|no)\b/.test(after)) return true;
	if (word === "fixed") {
		if (after.startsWith("-")) return true;
		const next = tokensOf(after)[0];
		if (next && /^\s/.test(after) && FIXED_NOUNS.has(next)) return true;
	}
	return false;
}

// ---------- words that are claims only when stated of work ----------

/** What the work is called when something is said about it. */
const WORK_NOUNS = new Set(
	(
		"task tasks card cards run runs build builds ci pipeline job jobs check checks " +
		"test tests suite deploy deploys deployment deployments release releases rollout " +
		"migration fix fixes change changes patch branch branches commit commits pr merge " +
		"feature features service services server site app application project prod " +
		"production staging main version package"
	).split(" "),
);
const WORK_PRONOUNS = new Set([
	"it",
	"this",
	"that",
	"these",
	"those",
	"they",
	"everything",
	"all",
]);
const BE_WORDS = new Set([
	"is",
	"are",
	"was",
	"were",
	"be",
	"been",
	"being",
	"has",
	"have",
	"had",
	"looks",
	"look",
	"seems",
	"seem",
	"stays",
	"remains",
	"goes",
	"went",
	"gone",
	"turned",
	"marked",
]);
const STATED_ADVERBS = new Set([
	"now",
	"all",
	"already",
	"fully",
	"finally",
	"currently",
	"also",
	"officially",
	"successfully",
	"back",
	"both",
	"again",
	"still",
	"completely",
	"entirely",
	"totally",
	"probably",
	"definitely",
	"perfectly",
	"just",
]);
/** These three need no verb of being: "CI green", "the checks pass". */
const BARE_AFTER_SUBJECT: ReadonlySet<string> = new Set([
	"pass",
	"passes",
	"green",
]);
/** "passes the name to the query": it hands something over. "passes the checks" does not. */
const HANDS_OVER =
	/^\s+(?!(?:all\s+)?(?:(?:the|its)\s+)?(?:checks|tests|suite|review|ci|verification)\b)(?:a|an|the|its|them)\b/;
/** "I passed the flag": an argument handed on. "passed the security audit" is not one. */
const PASSED_ALONG =
	/^\s+(?:a|an|the|its|them|this|that)\s+(?:[\p{L}\p{N}_-]+\s+){0,2}?(?:flag|flags|argument|arguments|option|options|parameter|parameters|value|values|name|path|id|key|variable|callback|string|prop)(?![\p{L}\p{N}_])/u;
/** "safe to delete" is about that step; "safe to merge" says the work is good. */
const NEXT_STEP =
	/^\s+to\s+(?!(?:be\s+)?(?:merge|ship|deploy|release|land|publish)(?:d|ed)?\b)/;
const SENTENCE_REST = /^(?:\s+now)?[\s.!)”"]*$/;

/** What a clause says something of: its subject, and whether a verb joins them. */
function statementOf(clause: string): {
	subject: string | undefined;
	verb: boolean;
	all: boolean;
} {
	const tokens = tokensOf(clause.replace(SUBJECT_ID, " task "));
	let i = tokens.length - 1;
	let verb = false;
	let all = false;
	for (; i >= 0; i--) {
		const t = tokens[i] as string;
		if (BE_WORDS.has(t)) verb = true;
		else if (STATED_ADVERBS.has(t)) all ||= t === "all";
		else break;
	}
	const subject = tokens[i];
	// "it's ready", "CI's green": the subject carries the verb.
	if (subject?.endsWith("'s") || subject?.endsWith("'re")) {
		return {
			subject: subject.slice(0, subject.lastIndexOf("'")),
			verb: true,
			all,
		};
	}
	return { subject, verb, all };
}

/** "live-reload", "go-live": part of a name. */
const inName = (clause: string, after: string) =>
	/^-[\p{L}\p{N}]/u.test(after) || /[\p{L}\p{N}]-$/u.test(clause);

/**
 * Whether "pass", "passes", "green" or "safe" says something about a piece of
 * work: the whole sentence ("All green."), or a task, run or deploy noun, an id,
 * or "it/this/everything" as its subject.
 */
function statedOfWork(
	word: string,
	sentenceBefore: string,
	clause: string,
	after: string,
): boolean {
	if (inName(clause, after)) return false;
	if (word === "pass" || word === "passes") {
		if (HANDS_OVER.test(after)) return false;
	}
	if (word === "safe" && NEXT_STEP.test(after)) return false;
	if (
		tokensOf(sentenceBefore).every((t) => STATED_ADVERBS.has(t)) &&
		SENTENCE_REST.test(after)
	)
		return true;
	const { subject, verb, all } = statementOf(clause);
	const named =
		(subject !== undefined &&
			(WORK_NOUNS.has(subject) || WORK_PRONOUNS.has(subject))) ||
		(subject === undefined && all);
	return named && (verb || BARE_AFTER_SUBJECT.has(word));
}

const OUTCOME_WORDS: ReadonlySet<string> = new Set([
	"ready",
	"live",
	"complete",
]);
/** "ready to merge", "ready for production": says the work is good to go out. */
const READY_FOR_OUTCOME =
	/^\s+(?:to\s+(?:be\s+)?(?:(?:merge|ship|deploy|release|land|publish)(?:d|ed)?\b|go\s+live\b)|for\s+(?:production|prod|merge|merging|release|deploy|deployment|launch|shipping|customers|users)\b)/;
/** "live in production", "live for users". */
const LIVE_OUT_THERE =
	/^\s+(?:(?:in|on|to)\s+(?:production|prod|main|staging|the\s+(?:site|server|store))|for\s+(?:all\s+)?(?:users|customers|everyone))\b/;
/** What was delivered: "live" said of one of these is a deployment. */
const DELIVERED_LIVE: ReadonlySet<string> = new Set(
	(
		"prod production staging site website app application project service services " +
		"server deploy deployment deployments release releases rollout feature features " +
		"version package change changes fix fixes patch it this that everything"
	).split(" "),
);
/** A delivery that is said to be "complete". A task's or run's status is not one. */
const DELIVERED_COMPLETE: ReadonlySet<string> = new Set(
	(
		"fix fixes patch change changes migration deploy deployment deployments release " +
		"releases rollout feature features"
	).split(" "),
);
/** "ready and verified", "complete, tested and merged" (the claim after the word). */
const CLAIM_FOLLOWS = new RegExp(
	`^\\s*(?:,\\s*(?:and\\s+)?|and\\s+|&\\s*)(?:${WORDS})(?![\\p{L}\\p{N}_])`,
	"u",
);
const CONDITION = /\b(?:if|once|unless|until|whether|as soon as)\b/;
/** "I will tell you when …": what comes after "when" has not happened. */
const FUTURE_WHEN =
	/(?:\b(?:will|shall|going to)\b|'ll\b).*\b(?:when|after|before)\b/;

/**
 * Whether "ready", "live" or "complete" claims an outcome. A count, a card's or
 * run's status ("three tasks are ready", "2 runs are live") and anything under
 * a condition or still to come does not.
 */
function claimsOutcome(word: string, clause: string, after: string): boolean {
	if (inName(clause, after)) return false;
	if (CONDITION.test(clause) || FUTURE_WHEN.test(clause)) return false;
	if (CLAIM_FOLLOWS.test(after)) return true;
	if (word === "ready") return READY_FOR_OUTCOME.test(after);
	const { subject, verb } = statementOf(clause);
	if (word === "live" && LIVE_OUT_THERE.test(after)) return true;
	const delivered = word === "live" ? DELIVERED_LIVE : DELIVERED_COMPLETE;
	return verb && subject !== undefined && delivered.has(subject);
}

const NEGATED_PREFIX = /(?:^|[^\p{L}\p{N}])(?:un|non|not)-$/u;
const CLAUSE_BREAK = /[,;:()—–]|\b(?:but|however|although|though)\b/gu;

const ENDED = /[.!?]["'”’)\]]*[ \t]*$/u;
const LIST_ENTRY = /^\s*(?:[-*+•#]|\d+[.)])\s/u;
/** A next line that only goes on with the sentence, whatever stands before it. */
const GOES_ON =
	/^\s*(?:(?:[-*+•#]|\d+[.)])\s+)?(?:and|or|but|plus|also|including|as\s+well|for|to|with|so|then)(?![\p{L}\p{N}_])/u;
const BLANK_LINE = /^[ \t]*\n/u;

/** Whether this line break ends the sentence. Inside one it is only a space. */
function breaksSentence(before: string, after: string): boolean {
	if (ENDED.test(before)) return true;
	if (GOES_ON.test(after)) return false;
	return LIST_ENTRY.test(after) || BLANK_LINE.test(after);
}

/** Sentence spans: a stop counts only before whitespace, so "v1.2" does not split. */
function sentenceSpans(s: string): [number, number][] {
	const out: [number, number][] = [];
	const stop = /\n|[.!?]+(?=\s|$)/g;
	let from = 0;
	for (const m of s.matchAll(stop)) {
		const end = m.index + m[0].length;
		if (m[0] === "\n") {
			const rest = s.slice(end);
			if (!breaksSentence(s.slice(from, m.index), rest)) continue;
		}
		out.push([from, end]);
		from = end;
	}
	if (from < s.length) out.push([from, s.length]);
	return out;
}

/** Task-shaped (`MFW-60`) and run-shaped (ULID) ids a sentence names. */
const SUBJECT_ID = /\b[A-Za-z][A-Za-z0-9]*-\d+\b|\b[0-9A-HJKMNP-TV-Z]{26}\b/g;

export function subjectIdsIn(text: string): string[] {
	return [...new Set(text.match(SUBJECT_ID) ?? [])];
}

export interface GuardFinding {
	/** The word, or "approval" for a sentence of the approval family. */
	word: GuardedWord | "approval";
	/** Offset of the word in the original text. */
	index: number;
	outcome: "backed" | "annotated";
}

export interface GuardResult {
	text: string;
	changed: boolean;
	/** The input, kept whole when the guard changed anything. */
	original?: string;
	findings: GuardFinding[];
}

export interface GuardOptions {
	author: ClaimAuthor;
	/** Who the text is about when a sentence names no id itself. */
	subject?: ClaimSubject | null;
	/**
	 * Words a HOST TEMPLATE writes itself from records it has just read
	 * ("Landed this week", counted from merge records). Only for text that holds
	 * no data: anything someone else wrote is guarded without it.
	 */
	vouched?: readonly GuardedWord[];
}

// ---------- approvals ----------

/**
 * The only sentences the owner's approval of a task's work backs. It is a list
 * of what may be said, not of what may not: another actor, another action or
 * one more clause makes the sentence match none of these, so it stays marked.
 */
const APPROVAL_SENTENCES: readonly RegExp[] = (() => {
	const id =
		"(?:(?:task|card)\\s+)?(?:[a-z][a-z0-9]*-\\d+|[0-9a-hjkmnp-tv-z]{26})";
	const ids = `${id}(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)${id})*`;
	const work = "(?:merge|work|change|changes|diff|branch)";
	const object = `(?:${ids}(?:'s\\s+${work})?|the\\s+${work}(?:\\s+(?:of|on|for|from)\\s+${ids})?)`;
	const paren = `(?:\\s*\\(\\s*${ids}\\s*\\))?`;
	const owner = "(?:the owner|you)";
	const adverb = "(?:(?:already|now|also|just)\\s+)?";
	const done = "(?:approved|accepted|signed[\\s-]?off)";
	// What follows "and" is its own claim, judged on its own records.
	const tail =
		"(?:\\s+and\\s+(?:(?:is|was|has been)\\s+)?(?:merged|landed|verified))?";
	const start = "^\\s*(?:[-*]\\s+)?(?:yes[,.:]\\s*)?";
	const end = "\\s*[.!]*\\s*$";
	return [
		`${owner}(?:\\s+(?:has|have)|'ve|'s)?\\s+${adverb}(?:approved|accepted|signed[\\s-]?off\\s+on)\\s+${object}${paren}${tail}`,
		`${object}${paren}(?:\\s+(?:was|is|has been|have been|were|are)|'s(?:\\s+been)?)?\\s+${adverb}${done}(?:\\s+by\\s+${owner})?${paren}${tail}`,
		`${object}${paren}\\s+(?:has|got|has received|received|carries)\\s+(?:the owner's|your)\\s+(?:approval|sign[\\s-]?off)${paren}`,
	].map((body) => new RegExp(`${start}${body}${end}`, "u"));
})();

/** The one actor those sentences speak of. */
const OWNER = "owner";

/**
 * Whether the owner's record backs this sentence (folded). It has to name every
 * task or run it speaks of: "it" or "the change" may point at anything said
 * before, so a cited task is not enough. Each needs a standing approval whose
 * recorded actor is the one the sentence speaks of.
 */
function approvalBacked(folded: string, evidence: HostEvidence): boolean {
	if (!APPROVAL_SENTENCES.some((re) => re.test(folded))) return false;
	const ids = folded.match(new RegExp(SUBJECT_ID.source, "gi")) ?? [];
	return ids.length > 0 && ids.every((id) => evidence.approverOf(id) === OWNER);
}

function sentenceBacks(
	guarded: GuardedWord,
	sentence: string,
	evidence: HostEvidence,
	subject: ClaimSubject | null | undefined,
): boolean {
	const word = backedAs(guarded);
	const ids = subjectIdsIn(sentence);
	const lower = sentence.toLowerCase();
	for (const target of evidence.deploymentTargets) {
		const at = lower.indexOf(target.toLowerCase());
		if (at < 0) continue;
		const before = lower[at - 1] ?? " ";
		const next = lower[at + target.length] ?? " ";
		if (!/[\p{L}\p{N}_-]/u.test(before) && !/[\p{L}\p{N}_-]/u.test(next)) {
			ids.push(target);
		}
	}
	// Every subject named must be backed: "A and B are merged" needs both.
	if (ids.length > 0) return ids.every((id) => evidence.backsId(word, id));
	return subject ? evidence.backing(word, subject) !== null : false;
}

/**
 * Mark each strong word that is asserted without a host record. The guard only
 * ever inserts a marker after the word: the author's text stays intact, in
 * order, so a negation keeps its meaning and no strong word can appear.
 * Idempotent.
 */
export function guardText(
	text: string,
	evidence: HostEvidence,
	opts: GuardOptions,
): GuardResult {
	const { folded, map } = foldText(text);
	const findings: GuardFinding[] = [];
	/** An unbacked word: where a marker would go after it, and where it starts and ends in the folded text. */
	const unbacked: { at: number; from: number; to: number }[] = [];
	/** The sentence before the one being read, without the guard's marks. */
	let previous = "";
	for (const [start, stop] of sentenceSpans(folded)) {
		const raw = folded.slice(start, stop);
		const question = /\?+\s*$/.test(raw);
		const sentence = text.slice(
			map[start] ?? 0,
			map[start + raw.length] ?? text.length,
		);
		// The family is judged by the sentence, so it gets one mark of its own. Marks
		// already there are blanked in place: a second pass judges the same words.
		const unmarked = raw.replace(OWN_MARKS, (m) => " ".repeat(m.length));
		const family = approvalFamily(unmarked, sentence, previous);
		previous = unmarked;
		// A bare "OK" is the weakest of the family: the mark goes after a plainer
		// word of it when the sentence has one.
		const first =
			family.find((h) => !/^ok(?:ay)?$/.test(unmarked.slice(h.from, h.to))) ??
			family[0];
		if (
			first &&
			!family.some((h) => MARK_AHEAD.test(folded.slice(start + h.to)))
		) {
			const index = map[start + first.from] ?? 0;
			if (approvalBacked(unmarked, evidence)) {
				findings.push({ word: "approval", index, outcome: "backed" });
			} else {
				findings.push({ word: "approval", index, outcome: "annotated" });
				unbacked.push({
					at: map[start + first.to] ?? text.length,
					from: start + first.from,
					to: start + first.to,
				});
			}
		}
		/** Where the last claim of this sentence ended: a word joined to it shares its subject. */
		let claimEnd: number | null = null;
		for (const w of raw.matchAll(WORD_RE)) {
			const word = w[1] as GuardedWord;
			const at = w.index;
			const end = at + word.length;
			const after = raw.slice(end);
			const whole = folded.slice(start + end);
			if (question || MARK_AHEAD.test(whole)) continue;
			// Read as the author wrote it: a mark's brackets would end a clause, and
			// a second pass would then judge a later word another way.
			const before = raw.slice(0, at).replace(OWN_MARKS, "");
			if (isIdentifier(word, before, after)) continue;
			if (NEGATED_PREFIX.test(before)) continue;
			const breaks = [...before.matchAll(CLAUSE_BREAK)];
			const last = breaks.at(-1);
			const clause = last
				? before.slice((last.index ?? 0) + last[0].length)
				: before;
			if (notAsserted(clause, after)) continue;
			if (word === "passed" && PASSED_ALONG.test(after)) continue;
			if (
				Object.hasOwn(STATED_ALIASES, word) &&
				!(claimEnd !== null && ONLY_JOIN.test(raw.slice(claimEnd, at))) &&
				!(OUTCOME_WORDS.has(word)
					? claimsOutcome(word, clause, after)
					: statedOfWork(word, before, clause, after))
			) {
				continue;
			}
			claimEnd = end;
			if (opts.vouched?.includes(word)) continue;
			const index = map[start + at] ?? 0;
			if (sentenceBacks(word, sentence, evidence, opts.subject)) {
				findings.push({ word, index, outcome: "backed" });
			} else {
				findings.push({ word, index, outcome: "annotated" });
				unbacked.push({
					at: map[start + end] ?? text.length,
					from: start + at,
					to: start + end,
				});
			}
		}
	}
	unbacked.sort((a, b) => a.from - b.from);
	findings.sort((a, b) => a.index - b.index);
	// One marker per run: a word whose successor is the next unbacked word, joined only by
	// "and", "or" or a comma, leaves the marker to the last of the run. Every word is still
	// annotated (covered by that marker), so none can read as fact.
	const inserts: number[] = [];
	for (const [i, u] of unbacked.entries()) {
		const next = unbacked[i + 1];
		const joined =
			next !== undefined && ONLY_JOIN.test(folded.slice(u.to, next.from));
		if (!joined) inserts.push(u.at);
	}
	if (inserts.length === 0) return { text, changed: false, findings };
	let out = "";
	let from = 0;
	for (const at of inserts) {
		out += `${text.slice(from, at)} ${MARKS[opts.author]}`;
		from = at;
	}
	out += text.slice(from);
	return { text: out, changed: true, original: text, findings };
}

/** Strong words in `text` as a reader would see them, for tests and audits. */
export function strongWordCount(text: string): number {
	return [...foldText(text).folded.matchAll(WORD_RE)].length;
}

/** Remove the guard's markers, recovering what the author wrote. */
export function stripClaimMarks(text: string): string {
	return text.replace(
		/ \((?:brain's claim|agent says|claimed), no host record\)/g,
		"",
	);
}

/** One short instruction for the brain's prompts. */
export const CLAIM_INSTRUCTION =
	'Say "verified", "deployed", "healthy", "passing", "merged", "fixed", "done" or another word for a checked outcome ("passed", "green", "shipped", "released", "landed", "completed", "ready to merge", "live in production") only when a host record shows it; otherwise write "agent says" or "unverified". Say that something is approved, accepted, signed off, authorized or agreed to ("the owner said yes", "LGTM") only for the owner\'s own recorded decision about a task you name, in a sentence that says only that, such as "The owner approved MFW-12." Any other sentence about approval is marked, including that one is needed or not needed. Unbacked uses are marked.';

/** A statement with no strong word of its own, tagged with its class. */
export function statement(
	cls: ClaimClass,
	text: string,
	evidence: HostEvidence = HostEvidence.empty(),
	subject?: ClaimSubject | null,
): RenderedClaim {
	const author: ClaimAuthor =
		cls === "agent-reported"
			? "agent"
			: cls === "inference"
				? "brain"
				: "records";
	const g = guardText(text, evidence, { author, subject });
	return {
		// Host text that needed a marker was not host-observed after all.
		class: g.changed && cls === "host-observed" ? "inference" : cls,
		text: g.text,
		word: null,
		subject: subject ?? null,
		weakened: g.changed,
		records: [],
	};
}
