/**
 * The chrome's desk strip, as a pure model. One tab per attached project, with
 * its lead's state as a face. Replaces the old presence bar model.
 *
 * An agent counts as at work only while its run is running (`run-phase.ts`).
 *
 * Every number here is a count of records the host holds (`system.projects`,
 * `brain.states`, `runs.active`, `inbox.list`); no word on the strip claims
 * more than that. The needs total is the inbox's own count, so it is the same
 * figure the Home queue shows by construction.
 */

import { isWaiting } from "@mfw/daemon/lead/note-order";
import { sanitizeData } from "@mfw/daemon/lead/quote-data";
import { runPhase } from "@mfw/daemon/lead/run-phase";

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

/** A row of `runs.active`: a run that is not over. */
export interface StripRun {
	project: string;
	runId: string;
	state: string;
	/** Set while its review waits for the Codex login. */
	reviewWaitsOn?: string | null;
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
	/** Runs in this project with an agent at work. */
	runs: number;
	/** Finished runs whose review waits for the Codex login. */
	reviews: number;
	/** Other runs not over: starting, being wrapped up or landing. */
	open: number;
	/** The face as words, for assistive tech and the tooltip. */
	label: string;
}

export interface DeskStripView {
	tabs: DeskTab[];
	/** Have the desks been read? Until then an empty `tabs` says nothing about which desks there are. */
	listed: boolean;
	/** Have the notes been read? Until then `needsTotal` says nothing, and the bar holds the count's room. */
	counted?: boolean;
	/** Every open inbox item, all desks: the number on the pile. */
	needsTotal: number;
	/** Of those, spending pauses that hold work. */
	pausesTotal: number;
	runsTotal: number;
	reviewsTotal: number;
	openTotal: number;
}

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

/**
 * Does this desk wait on the owner: its ring, on its tab, in every list of
 * desks and on More. A note decides it whatever the lead is doing (on hold, not
 * set up, stopped, gone): a note nobody is working on is the one that must not
 * be missed. A stopped lead waits with no note too.
 */
export const deskWaits = (tab: { face: FaceState; needs: number }): boolean =>
	tab.needs > 0 || tab.face === "stuck";

const sum = (counts: ReadonlyMap<string, number>) =>
	[...counts.values()].reduce((a, b) => a + b, 0);

/** The face as a short phrase: "has a question for you", "2 agents working". Notes behind a face that does not itself say "waiting" are counted after it. */
export function faceLabel(
	face: FaceState,
	counts: { needs: number; runs: number; reviews?: number; open?: number },
): string {
	const noted = counts.needs > 0 ? ` · ${counts.needs} waiting` : "";
	const reviews = counts.reviews ?? 0;
	const open = counts.open ?? 0;
	switch (face) {
		case "off":
			return `No lead is set up here${noted}`;
		case "stuck":
			return `Stopped, needs you${noted}`;
		case "paused":
			return `On hold${noted}`;
		case "waiting":
			return counts.needs === 1
				? "Has a question for you"
				: `${counts.needs} things for you`;
		case "thinking":
			return "Thinking";
		case "working": {
			const work = plural(counts.runs, "agent working", "agents working");
			return reviews > 0
				? `${work}, ${plural(reviews, "review waiting", "reviews waiting")}`
				: work;
		}
		case "resting":
			if (reviews > 0)
				return reviews === 1
					? "A review is waiting for the Codex login"
					: `${reviews} reviews are waiting for the Codex login`;
			if (open > 0)
				return open === 1
					? "A run is still open"
					: `${open} runs are still open`;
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
	for (const item of waiting) {
		// A long wait's note asks for nothing: it is on the pile, and is no question on a desk's face.
		if (item.kind === "login_wait" && item.attention !== "act") continue;
		needs.set(item.project, (needs.get(item.project) ?? 0) + 1);
	}
	const runs = new Map<string, number>();
	const reviews = new Map<string, number>();
	const open = new Map<string, number>();
	for (const run of input.runs ?? []) {
		const phase = runPhase({ state: run.state, waits: run.reviewWaitsOn });
		const into =
			phase === "working" ? runs : phase === "review_wait" ? reviews : open;
		into.set(run.project, (into.get(run.project) ?? 0) + 1);
	}
	const brains = new Map((input.brains ?? []).map((b) => [b.project, b]));

	const tabs = (input.projects ?? []).map((p): DeskTab => {
		const n = needs.get(p.name) ?? 0;
		const r = runs.get(p.name) ?? 0;
		const waits = reviews.get(p.name) ?? 0;
		const other = open.get(p.name) ?? 0;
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
			reviews: waits,
			open: other,
			label: pause
				? "Waiting at a spending limit"
				: faceLabel(face, {
						needs: n,
						runs: r,
						reviews: waits,
						open: other,
					}),
		};
	});
	return {
		tabs,
		listed: input.projects !== undefined,
		counted: input.inbox !== undefined,
		needsTotal: waiting.length,
		pausesTotal: waiting.filter(isPause).length,
		runsTotal: sum(runs),
		reviewsTotal: sum(reviews),
		openTotal: sum(open),
	};
}

/** The width of the strip's edge fade on a desktop (`--dk-fade`, shell.css; the phone's is narrower); what is under it is not fully shown. */
const STRIP_FADE = 24;

/**
 * Do the desks fail to fit? Every desk is always in the strip, which scrolls;
 * "More desks" is there only when they do not all fit, and it takes room of its
 * own. So the question is always asked of the room there would be WITHOUT it:
 * what shows it and what takes it away agree, and it cannot flicker.
 */
export function stripOverflows({
	content,
	visible,
	moreSpace,
}: {
	/** The desks' full width. */
	content: number;
	/** The scrolling row's width as drawn. */
	visible: number;
	/** What More takes from the row while it is up (its width and the gap); 0 while it is not. */
	moreSpace: number;
}): boolean {
	return content > visible + moreSpace + 0.5;
}

/** The desks that are not wholly in view and clear of the fades, in the strip's order: what More lists. */
export function desksOutOfView(
	boxes: readonly { project: string; left: number; width: number }[],
	view: { scrollLeft: number; width: number; content: number },
	fade = STRIP_FADE,
): string[] {
	const edges = scrollEdges(view.scrollLeft, view.width, view.content);
	const from = view.scrollLeft + (edges.start ? fade : 0) - 0.5;
	const to = view.scrollLeft + view.width - (edges.end ? fade : 0) + 0.5;
	return boxes
		.filter((b) => b.left < from || b.left + b.width > to)
		.map((b) => b.project);
}

/** The `scrollLeft` that shows a desk clear of the fades, moving no further than that. In a row too narrow for that, the desk is centred. */
export function stripReveal(
	scrollLeft: number,
	width: number,
	left: number,
	deskWidth: number,
	content: number,
	fade = STRIP_FADE,
): number {
	const held = (n: number) =>
		Math.min(Math.max(0, content - width), Math.max(0, n));
	if (deskWidth + 2 * fade > width) return held(left - (width - deskWidth) / 2);
	if (left - fade < scrollLeft) return held(left - fade);
	if (left + deskWidth + fade > scrollLeft + width)
		return held(left + deskWidth + fade - width);
	return scrollLeft;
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
