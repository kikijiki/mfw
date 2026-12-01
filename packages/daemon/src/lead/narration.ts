import type { CodexLoginHolder } from "@mfw/core/events";
import {
	type ClaimClass,
	type GuardedWord,
	guardText,
	type HostEvidence,
} from "../claims.ts";
import { withoutLine } from "../outward.ts";
import { knownProviderName } from "./provider-names.ts";
import { fitGuarded, sanitizeData } from "./quote-data.ts";
import { lastTried } from "./run-phase.ts";
import {
	type Narration,
	NODE_REF,
	type OverrideKind,
	type Span,
	type Tone,
} from "./types.ts";

/**
 * The lead's one-to-three-sentence narration (LEAD-PLAN 3.2): deterministic
 * templates over facts the host observed. No model writes any of it, and it is
 * computed on demand, so it cannot go stale or disagree with the lists.
 *
 * Trust rules:
 *  - The claim class of every span is chosen here, by the template. Text that
 *    came from a task, a run or the brain is only ever the `text` of a label
 *    span (class null) and is never parsed.
 *  - An override (red main, an auth hold, an upload stop, a wedged loop, a
 *    failed or stopped lead) is the first sentence and forbids the calm and
 *    quiet tones. They cannot be softened.
 *  - Every span goes through `guardText`; a span the guard had to mark can no
 *    longer be host-observed.
 *  - A template says a word the claim guard reserves only through
 *    `Builder.recorded`: in a span of template words alone, built from the
 *    host's records of that very thing ("landed", counted from merge records).
 *    The word is vouched there and nowhere else.
 */

export interface NarrationFacts {
	/** The branch the red is about; else the one work lands on. Quoted where
	 *  named. */
	branch?: string;
	/** The facts that override. `authHold` is the provider key, `brainFailed` the failed-turn count. */
	mainRed: boolean;
	authHold: string | null;
	egressBudget: boolean;
	healthCritical: boolean;
	brainFailed: number | null;
	breaker: boolean;
	/** The lead is on hold. The host cannot tell who asked, so the words never say. */
	paused: boolean;
	/** No open work and none finished: a blank desk. */
	empty: boolean;
	/** Agents at work: running runs alone. */
	working: number;
	/** Finished runs whose review waits for the Codex login. */
	reviewWaits?: {
		count: number;
		/** Who had the login at the last try; null when they differ. */
		holder: CodexLoginHolder | null;
		/** The one task whose review waits, when only one does. */
		sole: { title: string; taskId: string } | null;
		/** One has waited long enough to have a note of its own. */
		overdue: boolean;
	};
	/** Other runs that are not over and have no agent counted at work. */
	unfinished?: { starting: number; wrapping: number; merging: number };
	/** Agents per area (the parent epic's title), largest first; `name` null = outside any epic. */
	areas: readonly { name: string | null; count: number }[];
	/** The one task being worked, when exactly one agent is at work. */
	sole: { title: string; taskId: string } | null;
	/** Tasks waiting for the work in flight to land. */
	waiting: number;
	/** Pieces of finished work whose landing keeps failing. None of them is
	 *  counted among the runs `unfinished.merging`. */
	stuck?: number;
	landed: {
		count: number;
		first: { title: string; taskId: string } | null;
		/** Every landing was in the owner's small hours, within the last 16 hours. */
		overnight: boolean;
		/** True when the count runs from a real seen cursor; false = "this week". */
		anchored: boolean;
	};
	/** Failed runs in the last day with no later success on their task. */
	failedSince: number;
	needsYou: number;
	/** The note on the desk, and how many act items sit behind it. */
	note: {
		title: string;
		ref: string | null;
		critical: boolean;
		/** A spending pause: it holds work, so it is never called a small thing. */
		pause?: boolean;
		/** It is the note of the stuck work, which then says it. */
		stuck?: boolean;
		/** The note is the item an override sentence already states. */
		duplicatesOverride: boolean;
	} | null;
	folded: number;
}

/** The server clock's hour picks the greeting; the caller passes it in so tests are time-zone free. */
export function greeting(hour: number): string {
	if (hour >= 5 && hour < 12) return "Morning.";
	if (hour >= 12 && hour < 18) return "Afternoon.";
	if (hour >= 18) return "Evening.";
	return "Night.";
}

const WORDS = [
	"no",
	"one",
	"two",
	"three",
	"four",
	"five",
	"six",
	"seven",
	"eight",
	"nine",
	"ten",
	"eleven",
	"twelve",
];
export const numberWord = (n: number): string => WORDS[n] ?? String(n);
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Titles are data: one line, no control characters, bounded. */
/** The longest a title may be in a sentence, marks included. */
export const LABEL_MAX = 80;

export function cleanTitle(raw: string): string {
	// The shared sanitizer (`quote-data.ts`): a title is set inside “…”, so it carries no quote mark, no bidi or control character, and is capped.
	return sanitizeData(raw, LABEL_MAX) || "a task";
}

/** The sentence's name for a provider: a known one by its display name, anything else "A provider" (the key is never printed). */
export function providerName(key: string): string {
	return knownProviderName(key) ?? "A provider";
}

/** Inbox titles read "blocked: <task title>"; the kind prefix is the item's label, not part of the title. */
const TITLED_KINDS = new Set([
	"review",
	"blocked",
	"brain_notice",
	"draft_failed",
]);
export function noteTitle(kind: string, title: string): string {
	if (!TITLED_KINDS.has(kind)) return title;
	const m = /^[a-z][a-z ]{2,30}:\s+(\S.*)$/s.exec(title);
	const rest = m?.[1] ?? title;
	return kind === "brain_notice" ? withoutLine(rest) : rest;
}

/** Highest first; the first one is the override sentence. */
const OVERRIDE_ORDER: readonly OverrideKind[] = [
	"main_red",
	"auth_hold",
	"egress_budget",
	"health_critical",
	"brain_failed",
	"brain_breaker",
];

export function overridesOf(f: NarrationFacts): OverrideKind[] {
	const on: Record<OverrideKind, boolean> = {
		main_red: f.mainRed,
		auth_hold: f.authHold !== null,
		egress_budget: f.egressBudget,
		health_critical: f.healthCritical,
		brain_failed: f.brainFailed !== null,
		brain_breaker: f.breaker,
	};
	return OVERRIDE_ORDER.filter((k) => on[k]);
}

const unfinishedOf = (f: NarrationFacts): number =>
	f.unfinished
		? f.unfinished.starting + f.unfinished.wrapping + f.unfinished.merging
		: 0;

/** Runs that are not over, with or without an agent at work. */
const openRuns = (f: NarrationFacts): number =>
	f.working + (f.reviewWaits?.count ?? 0) + unfinishedOf(f);

export function toneOf(
	f: NarrationFacts,
	overrides: readonly OverrideKind[],
): Tone {
	if (overrides.length > 0) return "trouble";
	// A failed run nobody has since got through is not a calm day, nor is a
	// review that has waited long, nor finished work that cannot land.
	if (
		f.note?.critical ||
		f.note?.pause ||
		f.failedSince > 0 ||
		f.reviewWaits?.overdue ||
		f.stuck
	)
		return "attention";
	const open = openRuns(f);
	if (f.empty && open === 0 && f.landed.count === 0 && f.needsYou === 0)
		return "empty";
	if (f.working >= 4) return "busy";
	if (open > 0 || f.landed.count > 0 || f.needsYou > 0) return "calm";
	return "quiet";
}

export class Builder {
	constructor(private readonly evidence: HostEvidence) {}

	/** A span whose text is guarded; the guard can only weaken its class. */
	span(
		claim: ClaimClass | null,
		text: string,
		ref?: string | null,
		vouched?: readonly GuardedWord[],
	): Span {
		const g = guardText(text, this.evidence, {
			author: "records",
			...(vouched ? { vouched } : {}),
		});
		const out: Span = {
			text: g.text,
			claim: g.changed && claim === "host-observed" ? "inference" : claim,
		};
		if (ref && NODE_REF.test(ref)) out.ref = ref;
		return out;
	}
	/** What the host recorded or counted. */
	host = (text: string, ref?: string | null) =>
		this.span("host-observed", text, ref);
	/** What the host recorded, in a reserved word: template words only, never a title. */
	recorded = (text: string, ...words: GuardedWord[]) =>
		this.span("host-observed", text, null, words);
	/** The lead's judgment or a promise: never solid. */
	say = (text: string, ref?: string | null) =>
		this.span("inference", text, ref);
	/** Connecting words and punctuation: no class, never marked, never a stop. */
	plain = (text: string) => this.span(null, text);
	/** A title or name: data, quoted by the template, no class. */
	label = (title: string, ref?: string | null) =>
		this.span(
			null,
			fitGuarded(
				cleanTitle(title),
				LABEL_MAX,
				(t) => guardText(t, this.evidence, { author: "records" }).text,
			),
			ref,
		);
	/**
	 * “Title” as three spans, so the UI can style the label alone. The quote
	 * marks carry the class of the phrase around them (`host` inside a claim,
	 * `plain` in connecting words).
	 */
	quoted = (
		title: string,
		ref?: string | null,
		inClaim: boolean = true,
	): Span[] => [
		inClaim ? this.host("“") : this.plain("“"),
		this.label(title, ref),
		inClaim ? this.host("”") : this.plain("”"),
	];
}

interface Sentence {
	spans: Span[];
	/** Dropped lowest first when there are more than three. */
	priority: number;
}

function overrideSpans(
	b: Builder,
	f: NarrationFacts,
	kind: OverrideKind,
): Span[] {
	switch (kind) {
		case "main_red": {
			const name = sanitizeData(f.branch, 60);
			return [
				...(name
					? [b.host("“"), b.label(name), b.host("” is red")]
					: [b.host("The target branch is red")]),
				// True whatever the queue lets through: that is only the repair.
				b.plain(", so ordinary merges are on hold."),
			];
		}
		case "auth_hold":
			return [
				b.host(`${providerName(f.authHold ?? "")} needs you to sign in again`),
				b.plain("; its agents are on hold."),
			];
		case "egress_budget":
			return [
				b.host("A run was stopped at its upload limit"),
				b.plain(";"),
				b.say(" that needs your eyes."),
			];
		case "health_critical":
			return [
				b.host("The daemon's main loop has stopped checking in"),
				b.plain(","),
				b.say(" so this may be out of date."),
			];
		case "brain_failed": {
			const n = f.brainFailed ?? 1;
			return [
				b.host(
					`I've stopped making decisions after ${numberWord(n)} failed ${n === 1 ? "turn" : "turns"}`,
				),
				b.plain("."),
				b.say(" The agents keep working."),
			];
		}
		case "brain_breaker":
			return [
				b.host("My actions are paused"),
				b.plain("."),
				b.say(" The agents keep working."),
			];
	}
}

const agentsWord = (n: number) => (n === 1 ? "agent" : "agents");
const runsWord = (n: number) => (n === 1 ? "run" : "runs");
const isAre = (n: number) => (n === 1 ? "is" : "are");

/**
 * What stands in for the agents' sentence when none is at work. A run that is
 * not over is named for what the host is doing with it, never "nobody": the
 * host does not count what a wrap-up may start. Null when only reviews wait,
 * which have their own sentence.
 */
function idleSpans(b: Builder, f: NarrationFacts): Span[] | null {
	const total = unfinishedOf(f);
	if (total === 0)
		return (f.reviewWaits?.count ?? 0) > 0
			? null
			: [b.host("Nobody is working right now"), b.plain(".")];
	const { starting = 0, merging = 0, wrapping = 0 } = f.unfinished ?? {};
	const count = cap(numberWord(total));
	const text =
		starting === total
			? `${count} ${runsWord(total)} ${isAre(total)} starting`
			: merging === total
				? `${count} ${runsWord(total)} ${isAre(total)} in the merge queue`
				: wrapping === total
					? `mfw is wrapping up ${numberWord(total)} ${runsWord(total)}`
					: `${count} runs are still open`;
	return [b.host(text), b.plain(".")];
}

/** "The run on “X” is waiting to be reviewed: when mfw last tried, ... had the Codex login." */
function reviewSpans(b: Builder, f: NarrationFacts): Span[] | null {
	const w = f.reviewWaits;
	if (!w || w.count === 0) return null;
	const why = w.holder
		? lastTried(w.holder)
		: "when mfw last tried, another Codex had the Codex login";
	if (w.count === 1 && w.sole) {
		return [
			b.host("The run on "),
			...b.quoted(w.sole.title, `task:${w.sole.taskId}`),
			b.host(" is waiting to be reviewed"),
			b.plain(": "),
			b.host(why),
			b.plain("."),
		];
	}
	return [
		b.host(
			`${cap(numberWord(w.count))} ${runsWord(w.count)} ${isAre(w.count)} waiting to be reviewed`,
		),
		b.plain(": "),
		b.host(why),
		b.plain("."),
	];
}

/** "Ten agents are working, eight in “X” and two outside any epic." */
function workSpans(b: Builder, f: NarrationFacts): Span[] | null {
	const n = f.working;
	if (n === 0) return idleSpans(b, f);
	if (n === 1) {
		return f.sole
			? [
					b.host("One agent is at work on "),
					...b.quoted(f.sole.title, `task:${f.sole.taskId}`),
					b.plain("."),
				]
			: [b.host("One agent is at work"), b.plain(".")];
	}
	const lead = cap(numberWord(n));
	if (f.areas.length <= 1) {
		const only = f.areas[0]?.name;
		return only
			? [
					b.host(`${lead} ${agentsWord(n)} are at work in `),
					...b.quoted(only),
					b.plain("."),
				]
			: [b.host(`${lead} ${agentsWord(n)} are at work`), b.plain(".")];
	}
	if (f.areas.length > 3) {
		return [
			b.host(`${lead} agents are working`),
			b.plain(` across ${numberWord(f.areas.length)} areas.`),
		];
	}
	// The count is the claim; where the agents are is the plain breakdown after it.
	const out: Span[] = [b.host(`${lead} agents are working`), b.plain(", ")];
	f.areas.forEach((a, i) => {
		const sep = i === 0 ? "" : i === f.areas.length - 1 ? " and " : ", ";
		if (a.name) {
			out.push(
				b.plain(`${sep}${numberWord(a.count)} in `),
				...b.quoted(a.name, null, false),
			);
		} else {
			out.push(b.plain(`${sep}${numberWord(a.count)} outside any epic`));
		}
	});
	out.push(b.plain("."));
	return out;
}

function landedSpans(b: Builder, f: NarrationFacts): Span[] | null {
	const { count, first, overnight, anchored } = f.landed;
	if (count === 0) return null;
	const when = overnight ? " overnight" : anchored ? "" : " this week";
	if (count === 1 && first) {
		return [
			b.recorded(`Landed${when}: `, "landed"),
			...b.quoted(first.title, `task:${first.taskId}`),
			b.plain("."),
		];
	}
	const since = overnight || !anchored ? when : " since you last looked";
	return [
		b.recorded(`${cap(numberWord(count))} tasks landed`, "landed"),
		b.plain(`${since}.`),
	];
}

const stuckWords = (n: number) =>
	n === 1
		? "One piece of work keeps failing to land"
		: `${cap(numberWord(n))} pieces of work keep failing to land`;

const failedWords = (n: number) =>
	`${cap(numberWord(n))} ${n === 1 ? "run" : "runs"} failed`;
const failedText = (n: number) => `${failedWords(n)} in the last day`;

function askSpans(b: Builder, f: NarrationFacts): Span[] | null {
	const k = f.folded;
	if (f.note?.duplicatesOverride) {
		return k > 0 ? [b.say(`${cap(numberWord(k))} more can wait.`)] : null;
	}
	const more = k > 0 ? `, and ${numberWord(k)} more can wait` : "";
	if (f.note?.critical) {
		return [
			b.host("One thing needs you now", f.note.ref),
			b.plain(": "),
			...b.quoted(f.note.title, f.note.ref, false),
			b.say(`${more}.`),
		];
	}
	if (f.note?.pause) {
		return [
			b.host("A spending limit is holding work until you answer", f.note.ref),
			b.say(`${more}.`),
		];
	}
	if (f.note) {
		return [
			b.say(
				`I need one small thing from you, whenever you have a minute${more}.`,
				f.note.ref,
			),
		];
	}
	if (k > 0) {
		return [
			b.host(
				`${cap(numberWord(k))} ${k === 1 ? "thing is" : "things are"} waiting for you`,
			),
			b.say(", none of them urgent."),
		];
	}
	return null;
}

function sentencesOf(b: Builder, f: NarrationFacts, tone: Tone): Sentence[] {
	const out: Sentence[] = [];
	if (f.paused) {
		out.push({
			priority: 5,
			spans: [
				b.host("I'm on hold"),
				b.plain("."),
				b.say(" The agents keep working."),
			],
		});
	} else if (tone === "calm") {
		out.push({ priority: 3, spans: [b.say("It's a calm one.")] });
	} else if (tone === "busy") {
		out.push({ priority: 3, spans: [b.say("A busy one.")] });
	} else if (tone === "quiet") {
		out.push({ priority: 3, spans: [b.say("Nothing to report.")] });
	} else if (tone === "empty") {
		out.push({
			priority: 4,
			spans: [
				b.host("Nothing here yet"),
				b.plain("."),
				b.say(" The lead is ready when the first task exists."),
			],
		});
	}

	if (tone !== "quiet" && tone !== "empty") {
		const landed = landedSpans(b, f);
		if (landed) out.push({ priority: 4, spans: landed });
		if (f.failedSince > 0)
			out.push({
				priority: 4,
				spans: [
					b.host(failedWords(f.failedSince)),
					b.plain(" in the last day."),
				],
			});
		const work = workSpans(b, f);
		if (work) out.push({ priority: 4, spans: work });
		// Waiting work says so where the owner looks: it outlasts the others.
		const review = reviewSpans(b, f);
		if (review) out.push({ priority: 5, spans: review });
		if (f.working > 0 && f.waiting > 0) {
			out.push({
				priority: 2,
				spans: [
					b.host(
						f.waiting === 1
							? "One is waiting"
							: `${cap(numberWord(f.waiting))} are waiting`,
					),
					b.plain(" for the others to land."),
				],
			});
		}
	}

	// Whatever else is said, this is not left out, unless its own note is.
	if (f.stuck && !f.note?.stuck)
		out.push({
			priority: 5,
			spans: [b.host(stuckWords(f.stuck)), b.plain(": see its note.")],
		});

	const ask = askSpans(b, f);
	if (ask) {
		const entry = { priority: 5, spans: ask };
		// A critical note leads: it is the one thing that cannot wait. So does a
		// spending pause, even on a desk whose lead it put on hold.
		const first = f.note?.pause || (f.note?.critical && !f.paused);
		if (first && !f.note?.duplicatesOverride) out.unshift(entry);
		else out.push(entry);
	}
	return out;
}

/** At most three sentences: the lowest priority goes first, order is kept. */
function trimTo(sentences: Sentence[], max: number): Sentence[] {
	const kept = [...sentences];
	while (kept.length > max) {
		let drop = 0;
		kept.forEach((s, i) => {
			if (s.priority < (kept[drop]?.priority ?? 99)) drop = i;
		});
		kept.splice(drop, 1);
	}
	return kept;
}

function stitch(sentences: readonly Sentence[]): Span[] {
	const spans: Span[] = [];
	sentences.forEach((s, i) => {
		s.spans.forEach((sp, j) => {
			spans.push(i > 0 && j === 0 ? { ...sp, text: ` ${sp.text}` } : sp);
		});
	});
	return spans;
}

function capFirst(spans: Span[]): Span[] {
	const [first, ...rest] = spans;
	if (!first || first.claim === null) return spans;
	return [{ ...first, text: cap(first.text) }, ...rest];
}

/** One sentence for the meeting overlay: an override alone, or tone and the facts that matter. */
function meetingSpans(
	b: Builder,
	f: NarrationFacts,
	tone: Tone,
	first: OverrideKind | undefined,
): Span[] {
	const failed =
		f.failedSince > 0
			? [b.host(failedWords(f.failedSince)), b.plain(" in the last day.")]
			: [];
	if (first) {
		const o = overrideSpans(b, f, first);
		return failed.length > 0 ? [...o, b.plain(" "), ...failed] : o;
	}
	if (tone === "empty") return [b.host("Nothing here yet.")];
	const parts: Span[][] = [];
	if (f.note?.critical)
		parts.push([b.host("one thing needs you now", f.note.ref)]);
	if (f.paused) parts.push([b.host("on hold")]);
	if (f.stuck) parts.push([b.host(stuckWords(f.stuck).toLowerCase())]);
	if (f.failedSince > 0)
		parts.push([b.host(failedText(f.failedSince).toLowerCase())]);
	const reviews = f.reviewWaits?.count ?? 0;
	const unfinished = unfinishedOf(f);
	if (f.working > 0)
		parts.push([
			b.host(`${numberWord(f.working)} ${agentsWord(f.working)} at work`),
		]);
	else if (tone !== "quiet" && reviews === 0 && unfinished === 0)
		parts.push([b.host("nobody is working right now")]);
	if (reviews > 0)
		parts.push([
			b.host(
				`${numberWord(reviews)} ${reviews === 1 ? "review waits" : "reviews wait"} for the Codex login`,
			),
		]);
	if (f.working === 0 && unfinished > 0)
		parts.push([
			b.host(`${numberWord(unfinished)} ${runsWord(unfinished)} still open`),
		]);
	if (f.note?.pause)
		parts.unshift([b.host("a spending limit is holding work", f.note.ref)]);
	else if ((f.note && !f.note.critical) || (!f.note && f.folded > 0))
		parts.push([b.say("one question, when you're free")]);
	const word =
		tone === "busy"
			? "Busy"
			: tone === "quiet"
				? "Quiet"
				: tone === "calm"
					? "Calm"
					: null;
	const body: Span[] = [];
	parts.forEach((p, i) => {
		if (i > 0) body.push(b.plain("; "));
		body.push(...p);
	});
	if (word) {
		return body.length > 0
			? [b.say(word), b.plain(": "), ...body, b.plain(".")]
			: [b.say(`${word}.`)];
	}
	return [...capFirst(body), b.plain(".")];
}

export function buildNarration(
	f: NarrationFacts,
	evidence: HostEvidence,
): { narration: Narration; meeting: Narration } {
	const b = new Builder(evidence);
	const overrides = overridesOf(f);
	const tone = toneOf(f, overrides);
	const first = overrides[0];

	const sentences = trimTo(sentencesOf(b, f, tone), 3);
	const lead: Sentence[] = first
		? [{ priority: 9, spans: overrideSpans(b, f, first) }]
		: [];
	const narration: Narration = {
		spans: stitch([...lead, ...sentences]),
		tone,
		overrides,
	};
	const meeting: Narration = {
		spans: meetingSpans(b, f, tone, first),
		tone,
		overrides,
	};
	return { narration, meeting };
}
