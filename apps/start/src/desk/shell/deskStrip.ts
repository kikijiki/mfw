/**
 * The chrome's desk strip, as a pure model. One tab per attached project, with
 * its lead's state as a face. Replaces the old presence bar model.
 *
 * Every number here is a count of records the host holds (`system.projects`,
 * `brain.states`, `runs.active`, `inbox.list`); no word on the strip claims
 * more than that. The needs total is the inbox's own count, so it is the same
 * figure the Home queue shows by construction.
 */

import { isWaiting } from "@mfw/daemon/lead/note-order";
import { sanitizeData } from "@mfw/daemon/lead/quote-data";

/** What the lead's face shows. The shape of the face, never its colour alone, carries it. */
export type FaceState =
	| "resting"
	| "working"
	| "waiting"
	| "thinking"
	| "paused"
	| "stuck"
	| "off";

/** A row of `brain.states`, what the strip needs of a project's lead. */
export interface StripBrain {
	project: string;
	enabled: boolean;
	state: "off" | "idle" | "turn" | "paused" | "failed";
	failures: number;
	error: string | null;
}

export interface StripRun {
	project: string;
	runId: string;
}

export interface StripNeed {
	project: string;
	/** The owner chose "Not now": the note is among the notes, and waits for nobody. */
	deferred?: boolean;
	kind?: string;
	attention?: string;
}

/** A spending pause that holds work: it rings the notes. */
const isPause = (n: StripNeed) => n.kind === "budget" && n.attention === "act";

export interface DeskTab {
	project: string;
	face: FaceState;
	/** Open inbox items naming this project. */
	needs: number;
	/** Live runs in this project. */
	runs: number;
	/** The face as words, for assistive tech and the tooltip. */
	label: string;
}

export interface DeskStripView {
	tabs: DeskTab[];
	/** Every open inbox item, all desks: the number on the pile. */
	needsTotal: number;
	/** Of those, spending pauses that hold work. */
	pausesTotal: number;
	runsTotal: number;
}

/** More desks than this fold into "N more", their faces still shown. */
export const INLINE_DESKS = 6;

/** What the lead is doing, from the records. A person who is needed outranks everything but a stopped lead. */
export function faceOf(input: {
	brain: StripBrain | undefined;
	needs: number;
	runs: number;
}): FaceState {
	const { brain } = input;
	if (brain && !brain.enabled) return "off";
	if (brain?.state === "off") return "off";
	if (brain?.state === "failed") return "stuck";
	if (brain?.state === "paused") return "paused";
	if (input.needs > 0) return "waiting";
	if (brain?.state === "turn") return "thinking";
	if (input.runs > 0) return "working";
	return "resting";
}

const plural = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;

/** The face as a short phrase: "has a question for you", "2 agents working". */
export function faceLabel(
	face: FaceState,
	counts: { needs: number; runs: number },
): string {
	switch (face) {
		case "off":
			return "No lead is set up here";
		case "stuck":
			return "Stopped, needs you";
		case "paused":
			return "On hold";
		case "waiting":
			return counts.needs === 1
				? "Has a question for you"
				: `${counts.needs} things for you`;
		case "thinking":
			return "Thinking";
		case "working":
			return plural(counts.runs, "agent working", "agents working");
		case "resting":
			return "Resting";
	}
}

export function deskStripView(input: {
	/** Attached projects, in the order the owner keeps them. */
	projects: readonly { name: string }[] | undefined;
	runs: readonly StripRun[] | undefined;
	inbox: readonly StripNeed[] | undefined;
	brains: readonly StripBrain[] | undefined;
}): DeskStripView {
	const waiting = (input.inbox ?? []).filter(isWaiting);
	const needs = new Map<string, number>();
	for (const item of waiting)
		needs.set(item.project, (needs.get(item.project) ?? 0) + 1);
	const runs = new Map<string, number>();
	for (const run of input.runs ?? [])
		runs.set(run.project, (runs.get(run.project) ?? 0) + 1);
	const brains = new Map((input.brains ?? []).map((b) => [b.project, b]));

	const tabs = (input.projects ?? []).map((p): DeskTab => {
		const n = needs.get(p.name) ?? 0;
		const r = runs.get(p.name) ?? 0;
		let face = faceOf({ brain: brains.get(p.name), needs: n, runs: r });
		// The pause may be what put the lead on hold: the desk still waits on you.
		const pause =
			face !== "off" &&
			face !== "stuck" &&
			waiting.some((w) => w.project === p.name && isPause(w));
		if (pause) face = "waiting";
		return {
			project: p.name,
			face,
			needs: n,
			runs: r,
			label: pause
				? "Waiting at a spending limit"
				: faceLabel(face, { needs: n, runs: r }),
		};
	});
	return {
		tabs,
		needsTotal: waiting.length,
		pausesTotal: waiting.filter(isPause).length,
		runsTotal: (input.runs ?? []).length,
	};
}

/**
 * Which desks sit in the strip and which fold into "N more". The current desk
 * is always inline (it is where you are), and a desk whose lead is waiting for
 * you is never hidden behind the fold while an idle one stays inline.
 */
export function splitStrip(
	tabs: readonly DeskTab[],
	current: string | null,
	inline = INLINE_DESKS,
): { shown: DeskTab[]; folded: DeskTab[] } {
	if (tabs.length <= inline) return { shown: [...tabs], folded: [] };
	const rank = (t: DeskTab, i: number) =>
		t.project === current
			? -2
			: t.face === "waiting" || t.face === "stuck"
				? -1
				: i;
	const keep = new Set(
		tabs
			.map((t, i) => ({ t, r: rank(t, i) }))
			.sort((a, b) => a.r - b.r)
			.slice(0, inline)
			.map((x) => x.t.project),
	);
	return {
		shown: tabs.filter((t) => keep.has(t.project)),
		folded: tabs.filter((t) => !keep.has(t.project)),
	};
}

/**
 * The tab title: `(3) Harbor · mfw`, the number being the notes waiting. A
 * browser tab can hold no frame, so the name is plain text, sanitised.
 */
export function tabTitle(needsTotal: number, raw: string | null): string {
	const project = raw === null ? null : sanitizeData(raw, 80) || null;
	const name = project ? `${project} · mfw` : "mfw";
	return needsTotal > 0 ? `(${needsTotal}) ${name}` : name;
}

/**
 * Which edges of the scrolling tab row have more tabs beyond them, so the row
 * can fade there and never hide a desk silently. One pixel of slack absorbs
 * sub-pixel rounding.
 */
export function scrollEdges(
	scrollLeft: number,
	clientWidth: number,
	scrollWidth: number,
): { start: boolean; end: boolean } {
	return {
		start: scrollLeft > 1,
		end: scrollLeft + clientWidth < scrollWidth - 1,
	};
}
