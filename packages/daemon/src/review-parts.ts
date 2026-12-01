import { randomBytes } from "node:crypto";
import { showName } from "./lead/quote-data.ts";
import type { ReviewFinding, ReviewVerdict } from "./review-verdict.ts";
import { stricter } from "./review-verdict.ts";

/**
 * A change too long for one reviewer call is reviewed in parts. The parts are
 * exact slices that together are the whole patch; the change merges only if
 * every part passes. This module is the pure half: how a patch is cut, how a
 * reply shows its part arrived, and how the parts' answers become one.
 */

/** The most patch one call is given. */
export const REVIEW_PART_BYTES = 256 * 1024;
/**
 * The longest patch reviewed at all, in parts; past it a person judges. In this
 * project's own history one merged task branch in a hundred is longer, and one
 * in six needs more than one part.
 */
export const REVIEW_TOTAL_BYTES = 2 * 1024 * 1024;
/** The longest list of the change's files that every part can carry. */
export const REVIEW_LIST_BYTES = 64 * 1024;

export interface PatchPart {
	/** An exact slice of the patch: the parts in order are the patch. */
	text: string;
	/**
	 * Set for a part that starts inside a file: the file's header, and the
	 * hunk's first line when it starts inside a hunk, to be said again.
	 */
	continues: string | null;
}

/** A piece the packer never cuts, and what to say if a part starts at it. */
interface Segment {
	text: string;
	continues: string | null;
}

const size = (text: string) => Buffer.byteLength(text);

/*
 * A patch's lines end with a line feed and nothing else. The author writes what
 * is in a line, so every cut and every header is found after a line feed:
 * never with `^` and the `m` flag, which also takes a bare carriage return,
 * U+2028 and U+2029 for the end of a line.
 */
const FILE_START = /(?<=\n)(?=diff --git )/;
const HUNK_START = /(?<=\n)(?=@@ )/;
const LINE_START = /(?<=\n)/;

/** `text` cut at every match of `at`; the pieces together are `text`. */
const cut = (text: string, at: RegExp): string[] =>
	text.split(at).filter((piece) => piece !== "");

const linesOf = (text: string): string[] => cut(text, LINE_START);

/** The lines of a file's header said again; git writes fewer than this. */
const HEADER_LINES_SAID = 12;

/** One file's diff in segments: whole, or by hunk, or by line within a hunk. */
function fileSegments(file: string, limit: number): Segment[] {
	if (size(file) <= limit) return [{ text: file, continues: null }];
	const [header = "", ...hunks] = cut(file, HUNK_START);
	const headed = linesOf(header);
	const out: Segment[] =
		size(header) <= limit
			? [{ text: header, continues: null }]
			: headed.map((text, i) => ({
					text,
					continues: i === 0 ? null : (headed[0] as string),
				}));
	// Said again to a part that starts further in; never the whole of a long one.
	const named = headed.slice(0, HEADER_LINES_SAID).join("");
	for (const hunk of hunks) {
		if (size(hunk) <= limit) {
			out.push({ text: hunk, continues: named });
			continue;
		}
		const [first = "", ...rest] = linesOf(hunk);
		out.push({ text: first, continues: named });
		const inside = `${named}${first}`;
		for (const text of rest) out.push({ text, continues: inside });
	}
	return out;
}

/**
 * `patch` in parts of at most `limit` bytes that put end to end are `patch`:
 * cut between files, between the hunks of a file too long for one part, and
 * between the lines of a hunk too long for one. Null when a single line is
 * longer than a part.
 */
export function splitPatch(
	patch: string,
	limit = REVIEW_PART_BYTES,
): PatchPart[] | null {
	if (size(patch) <= limit) return [{ text: patch, continues: null }];
	const parts: PatchPart[] = [];
	let text = "";
	let used = 0;
	let continues: string | null = null;
	for (const file of cut(patch, FILE_START)) {
		for (const segment of fileSegments(file, limit)) {
			const length = size(segment.text);
			if (length > limit) return null;
			if (used + length > limit) {
				parts.push({ text, continues });
				text = "";
				used = 0;
			}
			if (used === 0) continues = segment.continues;
			text += segment.text;
			used += length;
		}
	}
	if (used > 0) parts.push({ text, continues });
	return parts;
}

/**
 * Whatever else can pass for the end of a line, or hide what is in one: every
 * control character but a tab, a line feed and the carriage return just before
 * one, and the Unicode line and paragraph separators.
 */
const NOT_A_LINE_END =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what it finds
	/\r(?!\n)|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/g;

/**
 * Text its author wrote, as a reviewer is shown it: each of those written out
 * where it stands, so no line of a prompt is of the author's making.
 */
export const shownToReviewer = (text: string): string =>
	text.replace(
		NOT_A_LINE_END,
		(ch) =>
			`⟨U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟩`,
	);

// ---------- markers ----------

const newMarker = () => `[review-marker:${randomBytes(6).toString("hex")}]`;

/** Three markers of one try: nothing written before it could hold them. */
export const newMarkers = (): string[] => [
	newMarker(),
	newMarker(),
	newMarker(),
];

/**
 * A part as a reviewer is given it, with its markers on lines of their own:
 * before it, at the line break nearest its middle, and after it. The lines said
 * again for a part that starts inside a file stand within them, each after
 * "> ", which no line of a patch begins with: they are the author's too.
 * Taking the marker and "> " lines out gives the part back, as shown, but for
 * the line break added where it had none at its end.
 */
export function withMarkers(
	part: PatchPart,
	markers: readonly string[],
): string {
	const [start, middle, end] = markers;
	const text = shownToReviewer(part.text);
	const body = text.endsWith("\n") ? text : `${text}\n`;
	const half = Math.floor(body.length / 2);
	const before = body.lastIndexOf("\n", half) + 1;
	const after = body.indexOf("\n", half) + 1;
	const at = half - before <= after - half && before > 0 ? before : after;
	const said =
		part.continues === null
			? ""
			: linesOf(shownToReviewer(part.continues))
					.map((line) => `> ${line.replace(/\n$/, "")}\n`)
					.join("");
	return `${start}\n${said}${body.slice(0, at)}${middle}\n${body.slice(at)}${end}\n`;
}

/** Why a reply does not show its part arrived, or null when it does. */
export function markersProblem(
	expected: readonly string[],
	said: readonly string[] | undefined,
): string | null {
	const got = (said ?? []).map((m) => m.trim());
	const same =
		got.length === expected.length &&
		expected.every((marker, i) => got[i] === marker);
	return same
		? null
		: 'the "markers" are not the three in this diff, in order, so it is not shown to have arrived whole';
}

// ---------- one answer from the parts ----------

export type PartCriterionVerdict = "met" | "unmet" | "partial" | "uncertain";
type EvidenceClass = "reproduced" | "source-confirmed" | "claimed";

export interface PartCriterion {
	criterion: string;
	verdict: PartCriterionVerdict;
	evidenceClass?: EvidenceClass;
	evidence: string;
	/** For "partial": the files the reviewer says hold the pieces. */
	files?: string[];
}

/** What one reviewer call said of what it was shown. */
export interface PartAssessment {
	modelVerdict: ReviewVerdict;
	findings: ReviewFinding[];
	criteria: PartCriterion[];
	fakeDone: boolean;
	scopeCreep: boolean;
	concerns: string[];
}

export interface Combined {
	assessment: PartAssessment;
	/**
	 * Criteria no part found met or unmet and some part showed pieces of: they
	 * can only be judged from the parts together.
	 */
	open: { criterion: string; shown: (PartCriterion & { part: number })[] }[];
}

const STRENGTH: Record<EvidenceClass, number> = {
	reproduced: 2,
	"source-confirmed": 1,
	claimed: 0,
};
const strength = (c: PartCriterion) => STRENGTH[c.evidenceClass ?? "claimed"];

/**
 * The parts' answers as one. A criterion is unmet if any part found it unmet;
 * else met if some part found it met, on the strongest evidence given. One a
 * part left out of its answer is left out here, so the review counts as not
 * having assessed every criterion.
 */
export function combineParts(
	parts: readonly PartAssessment[],
	expected: readonly string[],
): Combined {
	const criteria: PartCriterion[] = [];
	const open: Combined["open"] = [];
	for (const criterion of expected) {
		const shown = parts.flatMap((p, i) =>
			p.criteria
				.filter((c) => c.criterion === criterion)
				.map((c) => ({ ...c, part: i + 1 })),
		);
		const unmet = shown.find((c) => c.verdict === "unmet");
		if (unmet) {
			const { part: _, ...said } = unmet;
			criteria.push(said);
			continue;
		}
		if (
			!parts.every((p) => p.criteria.some((c) => c.criterion === criterion))
		) {
			continue;
		}
		const met = shown
			.filter((c) => c.verdict === "met")
			.sort((a, b) => strength(b) - strength(a))[0];
		if (met) {
			const { part: _, ...said } = met;
			criteria.push(said);
			if (strength(met) > 0) continue;
		}
		const pieces = shown.filter(
			(c) => c.verdict === "partial" && strength(c) > 0,
		);
		if (pieces.length > 0) open.push({ criterion, shown: pieces });
		if (!met) {
			criteria.push({
				criterion,
				verdict: "uncertain",
				evidence:
					pieces.length > 0
						? "no one part shows all of it"
						: "no part shows it is delivered",
			});
		}
	}
	// A criterion worded otherwise that a part found broken is not lost.
	for (const p of parts) {
		for (const c of p.criteria) {
			if (c.verdict === "unmet" && !expected.includes(c.criterion)) {
				criteria.push(c);
			}
		}
	}
	return {
		assessment: {
			modelVerdict: parts.reduce<ReviewVerdict>(
				(verdict, p) => stricter(verdict, p.modelVerdict),
				"merge",
			),
			findings: parts.flatMap((p) => p.findings),
			criteria,
			fakeDone: parts.some((p) => p.fakeDone),
			scopeCreep: parts.some((p) => p.scopeCreep),
			concerns: parts.flatMap((p, i) =>
				p.concerns.map((c) => `part ${i + 1}: ${c}`),
			),
		},
		open,
	};
}

/**
 * Whether asking across the parts can change the result: everything else
 * passes, and every criterion not yet met is one the parts showed pieces of.
 */
export function onlyOpenRemains(combined: Combined): boolean {
	const a = combined.assessment;
	if (combined.open.length === 0) return false;
	if (a.modelVerdict !== "merge" || a.fakeDone || a.scopeCreep) return false;
	if (a.findings.some((f) => f.severity === "blocker")) return false;
	const open = new Set(combined.open.map((o) => o.criterion));
	return a.criteria.every(
		(c) =>
			(c.verdict === "met" && strength(c) > 0) ||
			(c.verdict !== "unmet" && open.has(c.criterion)),
	);
}

/** One file's whole diff within a patch, and the names it goes by there. */
export interface PatchFile {
	text: string;
	start: number;
	names: string[];
}

/** The names a file's header lines give it. A quoted one is left unread. */
function namesIn(file: string): string[] {
	const header = (cut(file, HUNK_START)[0] ?? "").split("\n");
	const names = header.flatMap((line) => {
		const named =
			/^(?:--- a\/|\+\+\+ b\/|rename (?:from|to) |copy (?:from|to) )([^\t]+)\t?$/.exec(
				line,
			) ?? /^diff --git a\/(.+) b\/\1$/.exec(line);
		return named?.[1] ? [named[1]] : [];
	});
	return [...new Set(names)];
}

/** `patch` as its files, in its order: put end to end they are the patch. */
function filesOf(patch: string): PatchFile[] {
	let start = 0;
	return cut(patch, FILE_START).map((text) => {
		const file = { text, start, names: namesIn(text) };
		start += text.length;
		return file;
	});
}

/**
 * A path as a reviewer may write it back: bare, quoted, with a diff's "a/", or
 * as a line of the list it was given ("M path", "R old -> new (moved)").
 */
const plainName = (said: string) =>
	said
		.trim()
		.replace(/^[ADMT] /, "")
		.replace(/^[RC] .* -> (.*?)(?: \([^()]*\))?$/, "$1")
		.replace(/^["“]|["”]$/g, "")
		.replace(/^[ab]\//, "");

/**
 * The files a call is given to judge the criteria in `open`, each whole. Where
 * every file of the parts that showed pieces of one fits a call, all of those:
 * what a reviewer names then cannot narrow it. Where they do not fit, every
 * file a part named as holding pieces; a part that names no file, one that is
 * no file of the change, or none of its own, brings all the files it showed any
 * of. What was named is then taken on the part reviewers' word. A file named
 * from another part is given either way.
 */
export function relevantFiles(
	parts: readonly PatchPart[],
	open: Combined["open"],
): PatchFile[] {
	const files = filesOf(parts.map((p) => p.text).join(""));
	let at = 0;
	const ranges = parts.map((p) => {
		const range = { from: at, to: at + p.text.length };
		at = range.to;
		return range;
	});
	const chosen = new Set<PatchFile>();
	const showing = new Set<PatchFile>();
	for (const piece of open.flatMap((o) => o.shown)) {
		const range = ranges[piece.part - 1] ?? { from: 0, to: at };
		const own = files.filter(
			(f) => f.start < range.to && f.start + f.text.length > range.from,
		);
		const said = (piece.files ?? []).map(plainName).filter(Boolean);
		let unknown = false;
		let ofOwn = false;
		for (const name of said) {
			const hits = files.filter((f) =>
				f.names.some((n) => n === name || showName(n) === name),
			);
			if (hits.length === 0) unknown = true;
			for (const hit of hits) {
				chosen.add(hit);
				if (own.includes(hit)) ofOwn = true;
			}
		}
		if (unknown || !ofOwn) for (const file of own) chosen.add(file);
		for (const file of own) showing.add(file);
	}
	const whole = files.filter((f) => chosen.has(f) || showing.has(f));
	const wholeBytes = whole.reduce(
		(sum, f) => sum + Buffer.byteLength(f.text),
		0,
	);
	return wholeBytes <= REVIEW_PART_BYTES
		? whole
		: files.filter((f) => chosen.has(f));
}

const NAMED_FILES = 6;

/** "a.ts, b.ts" for a sentence: the first few by name, then how many more. */
export function fileNames(files: readonly PatchFile[]): string {
	const names = files.map((f) => showName(f.names.at(-1) ?? "a file"));
	const more = names.length - NAMED_FILES;
	return more > 0
		? `${names.slice(0, NAMED_FILES).join(", ")} and ${more} more`
		: names.join(", ");
}

/**
 * The parts' answers with what one further call found of the criteria none of
 * them could judge. That call was given the code (`given` names it). Only what
 * it found met on real evidence, or unmet, changes a criterion; anything it
 * found wrong counts like any other finding.
 */
export function judgedAcross(
	combined: Combined,
	said: {
		modelVerdict: ReviewVerdict;
		findings: ReviewFinding[];
		criteria: readonly PartCriterion[];
	},
	given: string,
): PartAssessment {
	const open = new Set(combined.open.map((o) => o.criterion));
	const concerns = [...combined.assessment.concerns];
	const criteria = combined.assessment.criteria.map((current) => {
		if (!open.has(current.criterion)) return current;
		const answers = said.criteria.filter(
			(c) => c.criterion === current.criterion,
		);
		// Answered more than once, anything but "met" wins, whatever the order:
		// "unmet" before the rest.
		const answer =
			answers.find((c) => c.verdict === "unmet") ??
			answers.find((c) => c.verdict !== "met") ??
			answers.sort((a, b) => strength(b) - strength(a))[0];
		// An open criterion is never one that already counts as met.
		if (!answer || answer.verdict === "partial") return current;
		if (answer.verdict === "met" && strength(answer) === 0) return current;
		if (answer.verdict === "met") {
			concerns.push(
				`"${current.criterion}" was judged by one call given ${given}; the rest of the change was not in that call`,
			);
		}
		return answer;
	});
	return {
		...combined.assessment,
		modelVerdict: stricter(combined.assessment.modelVerdict, said.modelVerdict),
		findings: [...combined.assessment.findings, ...said.findings],
		criteria,
		concerns,
	};
}
